# MCP host

One HTTP endpoint in front of a catalog of stdio MCP servers. A single dependency-free
Node file (`host.js`) plus a JSON list of servers (`servers.json`). Each server is a child
process, started on demand, so an idle host costs almost nothing.

## Run it anywhere

```
docker build -t mcp-host .
docker run -p 8765:8765 -e MCP_TOKEN=<token> mcp-host
```

No Docker? `MCP_TOKEN=<token> node host.js servers.json` on any box with Node 18+ and,
for the Python servers, `uvx`.

## Configuration

Everything comes from the config file or the environment, so one image serves a laptop, a
Windows box and a hosted free tier:

| Variable | What it does |
| --- | --- |
| `MCP_CONFIG` | path to `servers.json` |
| `MCP_PORT` / `PORT` | port to listen on (a platform-injected `PORT` is honoured) |
| `MCP_HOST` | bind address; defaults to `0.0.0.0` when `PORT` is set, else `127.0.0.1` |
| `MCP_TOKEN` | bearer token every route requires; empty leaves the host open on loopback |
| `MCP_WORKSPACE` | root the file tools may touch, expanded into `servers.json` as `${MCP_WORKSPACE}` |
| `MCP_AUTOSTART` | `none`, or a comma list of server names to start at boot, overriding the config |

`${VAR}` anywhere in `servers.json` expands from the environment, which is how one file
works on every machine.

## Routes

`GET /` health probe, `GET /health`, `GET /catalog`, `GET /servers`,
`POST /servers/<n>/start|stop|restart`, `GET /servers/<n>/tools`,
`GET /servers/<n>/logs?tail=100`, `POST /servers/<n>/call` with
`{"name","arguments","timeout_ms"}`, and `POST /rpc/<n>` for raw JSON-RPC.

## Catalog

Thirty servers. Ten start by themselves on a big machine: filesystem, everything, memory,
sequential-thinking, git, fetch, time, sqlite, desktop-commander, playwright. Twenty more
are listed and start on request once their environment is present; `GET /catalog` shows each
one's `needs`.

On a 512 MB free tier, set `MCP_AUTOSTART=filesystem,everything` and start the rest on
demand; the host is idle-cheap by design.

## Free hosting, verified 2026-12-28

Hugging Face Docker Spaces now require a paid plan (PRO, $9/month); only static Spaces are
free there. Render's free web service needs no card, gives 512 MB, and sleeps after 15
minutes without traffic, waking on the next request. That is what `render.yaml` targets.
