# MCP host

One HTTP endpoint in front of a catalog of stdio MCP servers. A single dependency-free
Node file (`host.js`) plus a JSON list of servers (`servers.json`). Each server is a child
process started on demand, so an idle host costs almost nothing.

Live example: `https://mcp-host-ksda.onrender.com` (Render free tier).

## Commands

```
curl -s https://HOST/                      # health probe, no token needed
curl -s -H "Authorization: Bearer $TOKEN" https://HOST/health
curl -s -H "Authorization: Bearer $TOKEN" https://HOST/catalog
curl -s -X POST -H "Authorization: Bearer $TOKEN" https://HOST/servers/filesystem/start
curl -s -H "Authorization: Bearer $TOKEN" https://HOST/servers/filesystem/tools
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
     -d '{"name":"list_directory","arguments":{"path":"/work"}}' \
     https://HOST/servers/filesystem/call
curl -s -X POST -H "Authorization: Bearer $TOKEN" https://HOST/servers/filesystem/stop
```

Run it yourself:

```
docker build -t mcp-host .
docker run -p 8765:8765 -e MCP_TOKEN=<token> -e MCP_AUTOSTART=none mcp-host
```

No Docker? `MCP_TOKEN=<token> node host.js servers.json` on any box with Node 18+, plus
`uvx` for the Python servers.

## Routes

| Route | What it does |
| --- | --- |
| `GET /` | platform health probe, answered before auth |
| `GET /health` | ok, uptime, per-server status |
| `GET /catalog` | every server with `needs` and status |
| `GET /servers` | running state, pid, tool count |
| `POST /servers/<n>/start` | start, initialize, return server info and tool count |
| `POST /servers/<n>/stop` | stop |
| `POST /servers/<n>/restart` | stop then start |
| `GET /servers/<n>/tools` | tool list |
| `GET /servers/<n>/logs?tail=100` | that server's stderr ring |
| `POST /servers/<n>/call` | `{"name":"tool","arguments":{...},"timeout_ms":60000}` |
| `POST /rpc/<n>` | raw JSON-RPC `{"method","params"}` escape hatch |

## Configuration

| Variable | What it does |
| --- | --- |
| `MCP_CONFIG` | path to `servers.json` |
| `MCP_PORT` / `PORT` | port to listen on (a platform-injected `PORT` is honoured) |
| `MCP_HOST` | bind address; `0.0.0.0` when `PORT` is set, else `127.0.0.1` |
| `MCP_TOKEN` | bearer token every route but `/` requires |
| `MCP_WORKSPACE` | root the file tools may touch, expanded as `${MCP_WORKSPACE}` in the config |
| `MCP_AUTOSTART` | `none`, or a comma list of names to start at boot, overriding the config |

`${VAR}` anywhere in `servers.json` expands from the environment, so one file serves a
laptop, a Windows box and a hosted tier.

## The catalog

Thirty-one servers. Nine start by themselves on a machine with room: filesystem, everything,
memory, sequential-thinking, git, fetch, time, sqlite, desktop-commander. Playwright and
puppeteer are listed but start on request and need a browser in the image (`--build-arg
WITH_BROWSER=1`) plus about 400 MB of RAM each.

Twenty more start on request once their environment is present: github, slack, notion,
sentry, stripe, supabase, cloudflare, elasticsearch, browserbase, exa, tavily, firecrawl,
brave-search, google-maps, postgres, redis, gitlab, figma, magic, context7. `GET /catalog`
shows each one's `needs`.

## Add a server

1. Append an entry to `servers.json`:

```json
{ "name": "mytool", "command": "npx", "args": ["-y", "some-mcp-server"],
  "env": {"API_KEY": "${MYTOOL_API_KEY}"}, "autostart": false, "needs": ["MYTOOL_API_KEY"] }
```

`command` is anything on PATH: `npx` for Node servers, `uvx` for Python ones, a plain binary.

2. If it needs environment, put the value in the host's environment (a platform secret, not
   the file) and add the name to `needs` so `/catalog` reports it.

3. Push, redeploy, then `POST /servers/mytool/start`. If it fails, `GET /servers/mytool/logs`
   shows the server's own stderr, which is where a missing key or a bad argument shows up.

4. To bake it into the image, add its package to the warm-cache loop in the `Dockerfile`.

Servers that need `npm install` cannot run here: the launcher uses `npx -y`, which needs no
install step.

## What the free tier really runs

Render's free plan is 0.1 CPU and 512 MB, sleeps after 15 idle minutes, and needs about 50
seconds to wake. Measured on this deployment:

- Two servers running together is comfortable. Five running together killed the instance
  (it restarted with an empty process table).
- First start of a server after a cold boot takes 20 to 90 seconds; calls after that return
  in under a second.
- Anything browser-shaped (playwright, puppeteer) does not fit.

So the pattern is: start the server you need, call it, stop it. The catalog can stay big
without the memory bill.

## Move to a bigger machine

Nothing in `host.js` or `servers.json` changes. The host is one process that reads a JSON
list and listens on one port.

1. Run the same image on a bigger instance (2 GB is enough for ten servers at once) or on
   your own box under systemd: `ExecStart=/usr/bin/node /app/host.js /app/servers.json`,
   `Restart=always`.
2. Set `MCP_AUTOSTART` to the list you want warm, and `MCP_TOKEN` from the platform's secret
   store.
3. Keep the port private and put TLS in front (Caddy, Cloudflare, a load balancer).
4. For several tenants, run one host per tenant so a runaway server cannot reach another
   tenant's processes or `/work`, and give each its own token.
