// mcp-host.js — one HTTP endpoint in front of any number of stdio MCP servers.
//
//   node mcp-host.js [path\to\servers.json]
//
// Config shape (servers.json):
//   { "token": "...", "port": 8765,
//     "servers": [ { "name": "fs", "command": "npx", "args": ["-y","@modelcontextprotocol/server-filesystem","C:\\work"], "env": {} } ] }
//
// HTTP (all routes need the Bearer token):
//   GET  /servers                      -> [{name,status,tools,pid}]
//   POST /servers/<name>/start
//   POST /servers/<name>/stop
//   GET  /servers/<name>/tools
//   POST /servers/<name>/call          body {"name":"tool","arguments":{...}} -> raw JSON-RPC result
//   POST /rpc/<name>                   body = raw JSON-RPC object (escape hatch)
//
// No dependencies: Node 18+ only.

const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const CONFIG_PATH = process.argv[2] || path.join(__dirname, "servers.json");
const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
const TOKEN = cfg.token || "";
const PORT = cfg.port || 8765;
const LOG = path.join(__dirname, "mcp-host.log");

function log(...a) {
  const line = `[${new Date().toISOString()}] ${a.join(" ")}`;
  console.log(line);
  try { fs.appendFileSync(LOG, line + "\n"); } catch (_) {}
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
  }

  status() {
    if (!this.child || this.child.exitCode !== null) return "stopped";
    return "running";
  }

  async start() {
    if (this.status() === "running") return { ok: true, already: true };
    const cmd = this.def.command;
    const args = this.def.args || [];
    const env = Object.assign({}, process.env, this.def.env || {});
    log(`start ${this.name}: ${cmd} ${args.join(" ")}`);
    this.child = spawn(cmd, args, { env, cwd: this.def.cwd || __dirname, windowsHide: true, shell: false });
    this.child.stdout.on("data", (b) => this.onData(b));
    this.child.stderr.on("data", (b) => log(`${this.name} stderr: ${b.toString().slice(0, 400)}`));
    this.child.on("exit", (code, sig) => {
      log(`${this.name} exited code=${code} sig=${sig}`);
      for (const [, p] of this.pending) p.reject(new Error("server exited"));
      this.pending.clear();
      this.child = null;
      this.tools = null;
    });
    this.child.on("error", (e) => log(`${this.name} spawn error: ${e.message}`));

    const init = await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "mcp-host", version: "1.0.0" },
    }, 30000);
    this.notify("notifications/initialized", {});
    this.startedAt = Date.now();
    log(`${this.name} initialized: ${JSON.stringify(init && init.serverInfo ? init.serverInfo : init).slice(0, 200)}`);
    try {
      const list = await this.request("tools/list", {}, 30000);
      this.tools = (list && list.tools) || [];
    } catch (e) {
      log(`${this.name} tools/list failed: ${e.message}`);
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

  onData(buf) {
    this.buf += buf.toString("utf8");
    let idx;
    while ((idx = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch (_) { log(`${this.name} non-json: ${line.slice(0, 200)}`); continue; }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      } else {
        log(`${this.name} notification: ${line.slice(0, 200)}`);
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

const servers = new Map();
for (const def of cfg.servers || []) servers.set(def.name, new StdioServer(def));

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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const parts = url.pathname.split("/").filter(Boolean);
  const auth = req.headers["authorization"] || "";
  if (TOKEN && auth !== "Bearer " + TOKEN) return json(res, 401, { error: "bad token" });

  try {
    if (req.method === "GET" && parts[0] === "servers" && parts.length === 1) {
      return json(res, 200, [...servers.values()].map((s) => ({
        name: s.name, status: s.status(), tools: s.tools ? s.tools.length : 0,
        pid: s.child ? s.child.pid : null, started_at: s.startedAt,
      })));
    }
    if (parts[0] === "servers" && parts[2] === "start" && req.method === "POST") {
      const s = servers.get(parts[1]);
      if (!s) return json(res, 404, { error: "no such server" });
      return json(res, 200, await s.start());
    }
    if (parts[0] === "servers" && parts[2] === "stop" && req.method === "POST") {
      const s = servers.get(parts[1]);
      if (!s) return json(res, 404, { error: "no such server" });
      return json(res, 200, s.stop());
    }
    if (req.method === "GET" && parts[0] === "servers" && parts[2] === "tools") {
      const s = servers.get(parts[1]);
      if (!s) return json(res, 404, { error: "no such server" });
      if (s.status() !== "running") return json(res, 409, { error: "not running" });
      if (!s.tools) s.tools = ((await s.request("tools/list", {}, 30000)) || {}).tools || [];
      return json(res, 200, s.tools);
    }
    if (req.method === "POST" && parts[0] === "servers" && parts[2] === "call") {
      const s = servers.get(parts[1]);
      if (!s) return json(res, 404, { error: "no such server" });
      if (s.status() !== "running") return json(res, 409, { error: "not running" });
      const body = await readBody(req);
      if (!body.name) return json(res, 400, { error: "name required" });
      return json(res, 200, await s.callTool(body.name, body.arguments || {}, body.timeout_ms));
    }
    if (req.method === "POST" && parts[0] === "rpc") {
      const s = servers.get(parts[1]);
      if (!s) return json(res, 404, { error: "no such server" });
      if (s.status() !== "running") return json(res, 409, { error: "not running" });
      const body = await readBody(req);
      const result = await s.request(body.method, body.params, body.timeout_ms);
      return json(res, 200, result);
    }
    if (req.method === "GET" && parts[0] === "health") {
      return json(res, 200, { ok: true, servers: servers.size, uptime_s: Math.round(process.uptime()) });
    }
    return json(res, 404, { error: "no route", path: url.pathname });
  } catch (e) {
    return json(res, 500, { error: String((e && e.message) || e) });
  }
});

server.listen(PORT, "127.0.0.1", () => log(`mcp-host listening on 127.0.0.1:${PORT}, ${servers.size} server(s) configured`));

process.on("SIGTERM", () => { for (const s of servers.values()) s.stop(); process.exit(0); });
