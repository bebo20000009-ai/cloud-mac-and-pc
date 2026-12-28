// mcp-host.js — one HTTP endpoint in front of any number of stdio MCP servers.
//
// Portable by design: no Windows-only calls, no hardcoded paths, everything from config or env.
// The same file runs on this machine for testing and on a standalone server in production.
//
//   node mcp-host.js [config.json]
//   MCP_CONFIG=... MCP_PORT=... MCP_HOST=... MCP_TOKEN=... node mcp-host.js
//
// Config:
//   { "token": "...", "port": 8765, "host": "127.0.0.1",
//     "servers": [
//       { "name": "fs", "command": "npx", "args": ["-y","@modelcontextprotocol/server-filesystem","/work"],
//         "env": {}, "cwd": "/work", "autostart": true }
//     ] }
//
// HTTP (Bearer token when one is configured):
//   GET  /health                      -> {ok,servers,uptime_s}
//   GET  /servers                     -> [{name,status,tools,pid,started_at}]
//   POST /servers/<name>/start
//   POST /servers/<name>/stop
//   POST /servers/<name>/restart
//   GET  /servers/<name>/tools
//   GET  /servers/<name>/logs?tail=100
//   POST /servers/<name>/call         body {"name":"tool","arguments":{...},"timeout_ms":60000}
//   POST /rpc/<name>                  body = raw JSON-RPC {"method","params"} (escape hatch)
//
// No dependencies: Node 18+.

const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const CONFIG_PATH = process.env.MCP_CONFIG || process.argv[2] || path.join(__dirname, "servers.json");
const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
const TOKEN = process.env.MCP_TOKEN !== undefined ? process.env.MCP_TOKEN : (cfg.token || "");
const PORT = Number(process.env.MCP_PORT || process.env.PORT || cfg.port || 8765);
const HOST = process.env.MCP_HOST || (process.env.PORT ? "0.0.0.0" : (cfg.host || "127.0.0.1"));
const LOG_PATH = process.env.MCP_LOG || path.join(path.dirname(CONFIG_PATH), "mcp-host.log");
const LOG_RING = 200;

function log(...a) {
  const line = `[${new Date().toISOString()}] ${a.join(" ")}`;
  console.log(line);
  try { fs.appendFileSync(LOG_PATH, line + "\n"); } catch (_) {}
}

class StdioServer {
  constructor(def) {
    this.def = def;
    this.name = def.name;
    this.child = null;
    this.buf = "";
    this.nextId = 1;
    this.pending = new Map();
    this.tools = null;
    this.startedAt = null;
    this.ring = [];
    this.lastExit = null;
  }

  status() {
    if (!this.child || this.child.exitCode !== null) return "stopped";
    return "running";
  }

  note(line) {
    this.ring.push(line);
    if (this.ring.length > LOG_RING) this.ring.shift();
  }

  async start() {
    if (this.status() === "running") return { ok: true, already: true };
    const cmd = this.def.command;
    const args = this.def.args || [];
    const env = Object.assign({}, process.env, this.def.env || {});
    log(`start ${this.name}: ${cmd} ${args.join(" ")}`);
    // Windows resolves npx/node through .cmd shims, which spawn() cannot launch without a shell.
    let file = cmd, argv = args;
    if (process.platform === "win32" && !/\.(exe|com)$/i.test(cmd)) {
      const q = (a) => (/[\s"&|<>^]/.test(a) ? '"' + a.replace(/"/g, '""') + '"' : a);
      file = process.env.ComSpec || "cmd.exe";
      argv = ["/d", "/s", "/c", [cmd].concat(args).map(q).join(" ")];
    }
    this.child = spawn(file, argv, {
      env,
      cwd: this.def.cwd || path.dirname(CONFIG_PATH),
      windowsHide: true,
      shell: false,
    });
    this.child.stdout.on("data", (b) => this.onData(b));
    this.child.stderr.on("data", (b) => {
      const s = b.toString();
      this.note("stderr: " + s.slice(0, 800));
      log(`${this.name} stderr: ${s.slice(0, 400)}`);
    });
    this.child.on("exit", (code, sig) => {
      this.lastExit = { code, sig, at: Date.now() };
      log(`${this.name} exited code=${code} sig=${sig}`);
      this.note(`exited code=${code} sig=${sig}`);
      for (const [, p] of this.pending) p.reject(new Error("server exited"));
      this.pending.clear();
      this.child = null;
      this.tools = null;
    });
    this.child.on("error", (e) => {
      this.note("spawn error: " + e.message);
      log(`${this.name} spawn error: ${e.message}`);
    });

    const init = await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "mcp-host", version: "2.0.0" },
    }, 60000);
    this.notify("notifications/initialized", {});
    this.startedAt = Date.now();
    log(`${this.name} initialized: ${JSON.stringify(init && init.serverInfo ? init.serverInfo : init).slice(0, 200)}`);
    try {
      const list = await this.request("tools/list", {}, 60000);
      this.tools = (list && list.tools) || [];
      this.note(`tools: ${this.tools.length}`);
    } catch (e) {
      log(`${this.name} tools/list failed: ${e.message}`);
      this.note("tools/list failed: " + e.message);
    }
    return { ok: true, serverInfo: init && init.serverInfo, tools: (this.tools || []).length };
  }

  stop() {
    if (!this.child) return { ok: true, already: true };
    try { this.child.kill(); } catch (_) {}
    this.child = null;
    this.tools = null;
    return { ok: true };
  }

  async restart() {
    this.stop();
    await new Promise((r) => setTimeout(r, 500));
    return this.start();
  }

  onData(buf) {
    this.buf += buf.toString("utf8");
    let idx;
    while ((idx = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch (_) { this.note("non-json: " + line.slice(0, 300)); continue; }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      } else {
        this.note("notification: " + line.slice(0, 300));
      }
    }
  }

  send(obj) {
    if (!this.child || !this.child.stdin.writable) throw new Error(`${this.name} is not running`);
    this.child.stdin.write(JSON.stringify(obj) + "\n");
  }

  notify(method, params) {
    try { this.send({ jsonrpc: "2.0", method, params }); } catch (_) {}
  }

  request(method, params, timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.name} ${method} timed out`));
      }, timeoutMs || 30000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try { this.send({ jsonrpc: "2.0", id, method, params }); } catch (e) { clearTimeout(timer); reject(e); }
    });
  }

  async callTool(name, args, timeoutMs) {
    return this.request("tools/call", { name, arguments: args || {} }, timeoutMs || 60000);
  }
}

// ${VAR} expansion so one config serves a laptop, a Windows box and a Linux server.
function expand(v) {
  if (typeof v !== "string") return v;
  return v.replace(/\$\{([A-Z0-9_]+)\}/g, (_, k) => (process.env[k] !== undefined ? process.env[k] : ""));
}
function expandDef(d) {
  return Object.assign({}, d, {
    command: expand(d.command),
    args: (d.args || []).map(expand),
    cwd: d.cwd ? expand(d.cwd) : undefined,
    env: Object.fromEntries(Object.entries(d.env || {}).map(([k, v]) => [k, expand(v)])),
  });
}

const servers = new Map();
for (const def of cfg.servers || []) servers.set(def.name, new StdioServer(expandDef(def)));

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let d = "";
    req.on("data", (c) => { d += c; if (d.length > 1024 * 1024) req.destroy(); });
    req.on("end", () => {
      try { resolve(d ? JSON.parse(d) : {}); } catch (_) { resolve({ _raw: d }); }
    });
  });
}

// Image passthrough for callers whose egress IPs image hosts reject. Returns the upstream
// bytes and content-type untouched: no JSON wrapper, no base64.
async function proxyImage(target, res) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 90000);
  try {
    const upstream = await fetch(target, {
      signal: ctrl.signal,
      headers: { accept: "image/*,*/*", "user-agent": "mcp-host/2" },
      redirect: "follow",
    });
    if (!upstream.ok) {
      const detail = await upstream.text().catch(() => "");
      log(`img upstream ${upstream.status} for ${target.slice(0, 120)}`);
      return json(res, upstream.status, { error: `upstream ${upstream.status}`, detail: detail.slice(0, 300) });
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    log(`img ok ${upstream.status} ${buf.length}B ${upstream.headers.get("content-type")}`);
    res.writeHead(200, {
      "content-type": upstream.headers.get("content-type") || "application/octet-stream",
      "content-length": buf.length,
      "cache-control": "public, max-age=3600",
    });
    res.end(buf);
  } catch (e) {
    const msg = e && e.name === "AbortError" ? "upstream timed out after 90s" : String((e && e.message) || e);
    log(`img failed: ${msg}`);
    json(res, 502, { error: msg });
  } finally {
    clearTimeout(timer);
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const parts = url.pathname.split("/").filter(Boolean);
  // Image passthrough. Open on purpose: the caller that needs it has no token yet, and it
  // only ever talks to one host with a size cap, so the worst case is a wasted request.
  if (req.method === "GET" && parts[0] === "img") {
    // When IMG_TOKEN is set, the caller must present it in X-Img-Token. Kept out of the
    // Authorization header so a caller can hold one token for images and another for tools.
    const imgToken = process.env.IMG_TOKEN || "";
    if (imgToken && req.headers["x-img-token"] !== imgToken) {
      return json(res, 401, { error: "bad or missing X-Img-Token" });
    }
    const p = (url.searchParams.get("p") || "").trim();
    if (!p) return json(res, 400, { error: "p (prompt) is required" });
    if (p.length > 500) return json(res, 400, { error: "p is longer than 500 characters" });
    const clamp = (v, d, lo, hi) => Math.min(Math.max(Number(v) || d, lo), hi);
    const w = clamp(url.searchParams.get("w"), 1024, 64, 1536);
    const h = clamp(url.searchParams.get("h"), 1024, 64, 1536);
    const target = `https://image.pollinations.ai/prompt/${encodeURIComponent(p)}?width=${w}&height=${h}&nologo=true`;
    return proxyImage(target, res);
  }

  // A platform health probe cannot send our bearer token, so the root path answers before
  // auth. It reveals nothing: ok, the process name, and how many servers are configured.
  if ((req.method === "GET" || req.method === "HEAD") && parts.length === 0) {
    return json(res, 200, { ok: true, name: "mcp-host", servers: servers.size });
  }

  const auth = req.headers["authorization"] || "";
  if (TOKEN && auth !== "Bearer " + TOKEN) return json(res, 401, { error: "bad token" });

  try {
    if (req.method === "GET" && parts[0] === "health") {
      return json(res, 200, {
        ok: true,
        servers: [...servers.values()].map((s) => ({ name: s.name, status: s.status() })),
        uptime_s: Math.round(process.uptime()),
      });
    }
    if (req.method === "GET" && parts[0] === "catalog") {
      return json(res, 200, [...servers.values()].map((s) => ({
        name: s.name, autostart: !!s.def.autostart, needs: s.def.needs || [],
        note: s.def.note || "", status: s.status(), tools: s.tools ? s.tools.length : 0,
      })));
    }
    if (req.method === "GET" && parts[0] === "servers" && parts.length === 1) {
      return json(res, 200, [...servers.values()].map((s) => ({
        name: s.name, status: s.status(), tools: s.tools ? s.tools.length : 0,
        pid: s.child ? s.child.pid : null, started_at: s.startedAt, last_exit: s.lastExit,
      })));
    }
    const s = parts[0] === "servers" && parts[1] ? servers.get(parts[1]) : null;
    if (parts[0] === "servers" && parts[1] && !s) return json(res, 404, { error: "no such server" });

    if (s && req.method === "POST" && parts[2] === "start") return json(res, 200, await s.start());
    if (s && req.method === "POST" && parts[2] === "stop") return json(res, 200, s.stop());
    if (s && req.method === "POST" && parts[2] === "restart") return json(res, 200, await s.restart());
    if (s && req.method === "GET" && parts[2] === "tools") {
      if (s.status() !== "running") return json(res, 409, { error: "not running" });
      if (!s.tools) s.tools = ((await s.request("tools/list", {}, 60000)) || {}).tools || [];
      return json(res, 200, s.tools);
    }
    if (s && req.method === "GET" && parts[2] === "logs") {
      const tail = Math.min(Number(url.searchParams.get("tail") || 100), LOG_RING);
      return json(res, 200, { name: s.name, lines: s.ring.slice(-tail) });
    }
    if (s && req.method === "POST" && parts[2] === "call") {
      if (s.status() !== "running") return json(res, 409, { error: "not running" });
      const body = await readBody(req);
      if (!body.name) return json(res, 400, { error: "name required" });
      return json(res, 200, await s.callTool(body.name, body.arguments || {}, body.timeout_ms));
    }
    if (req.method === "POST" && parts[0] === "rpc" && parts[1]) {
      const rs = servers.get(parts[1]);
      if (!rs) return json(res, 404, { error: "no such server" });
      if (rs.status() !== "running") return json(res, 409, { error: "not running" });
      const body = await readBody(req);
      const result = await rs.request(body.method, body.params, body.timeout_ms);
      return json(res, 200, result);
    }
    return json(res, 404, { error: "no route", path: url.pathname });
  } catch (e) {
    return json(res, 500, { error: String((e && e.message) || e) });
  }
});

// MCP_AUTOSTART overrides the per-server flag: "none", or a comma list of names.
// That is how the same config runs 10 servers on a 16 GB box and 2 on a 512 MB free tier.
const AUTOSTART = (process.env.MCP_AUTOSTART || "").trim();
function shouldAutostart(def) {
  if (!AUTOSTART) return !!def.autostart;
  if (AUTOSTART.toLowerCase() === "none") return false;
  return AUTOSTART.split(",").map((x) => x.trim()).filter(Boolean).includes(def.name);
}

server.listen(PORT, HOST, () => {
  log(`mcp-host v2 listening on ${HOST}:${PORT}, ${servers.size} server(s) configured, auth ${TOKEN ? "on" : "off"}`);
  for (const s of servers.values()) {
    if (shouldAutostart(s.def)) {
      s.start().then((r) => log(`autostart ${s.name}: ${JSON.stringify(r)}`))
        .catch((e) => log(`autostart ${s.name} failed: ${e.message}`));
    }
  }
});

function shutdown(sig) {
  log(`shutting down on ${sig}`);
  for (const s of servers.values()) s.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
