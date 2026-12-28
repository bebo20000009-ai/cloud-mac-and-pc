# Notes for whoever works on this machine next

Facts learned the hard way. Keep them current; they save a wasted session.

## What an agent can and cannot do

- **There is no command channel into a live session.** Ports 3389, 445, 135 and 5985 all answer on the tailnet, but logging in needs the `desk` password, which lives in the repository secret `RDP_PASSWORD`. An agent cannot read repository secrets. So an agent can start a session, watch it, measure it and end it, but cannot run a command inside it.
- Consequence: anything that needs installing is either done by the person sitting at the machine, or by a workflow step at start. Do not promise an install an agent cannot reach.
- The password is also why nothing can be copied out of a live session at the end. Only the saved profile comes back.

## The image

- `windows-11-arm`, ARM64 (`PROCESSOR_ARCHITECTURE=ARM64`).
- **`winget` is absent.** Every save step logs "winget is not on this machine". Any instruction that starts with `winget install` fails here.
- **Node.js is installed**; confirm the version with `node -v` before relying on Node 20 features.
- 425 programs are installed, none of them music software. There is no VST folder at all until something creates one.
- No sound device on the bare machine. Audio, if any, arrives through the RDP connection.

## Music software on ARM

- FL Studio does not support it. Image-Line's download page says "Compatible with Intel and AMD CPUs; ARM is not supported."
- REAPER ships a Windows 11 arm64ec beta, 13.1 MB, free 60-day evaluation, and it loads x64 plugins in-process: <https://www.reaper.fm/files/7.x/reaper786_win11_arm64ec_beta-install.exe>
- Bitwig 5.3 and later run natively on Windows on Arm, but it is paid.

## Persistence

- Only `C:\Users\desk` is saved. `C:\Program Files` and everything else is lost when the session ends. Anything worth keeping goes inside the profile.
- The save runs 60 minutes before the end, packs the profile with 7-Zip at `-mx=1`, splits it into 1.7 GB volumes, and uploads the volumes to the private repo `bebo20000009-ai/desk-work`, release `snapshot`.
- Parts go up under a `new-` prefix first. The previous snapshot is deleted only after every part is stored, so a failed upload leaves the old restore point alone.
- Restore downloads every part and unpacks the first one.
- A profile of about 5 GB becomes about 2.5 GB compressed, which is why the split exists: GitHub rejects any release file over 2 GB.
- The first real snapshot of the user's own data is from run 52012015726, 628.7 MB, restored and verified on another machine.

## Timings

- Boot to "Machine is ready": 115 to 172 seconds measured. ARM was slower than the x64 image (172 s against 116 s).
- Save of a 2 GB profile: about 100 s. Save of a 5 GB profile: about 360 to 440 s.
- Restore of 629 MB: 40 s. Restore of 2.9 GB in two parts: 133 s.

## Traps

- **The worker's `/api` endpoint dispatches a start when the machine is off.** Do not call it to read state. Use the GitHub API (`/actions/runs`) if you only want to look.
- Maximum session is 350 minutes; GitHub kills the job at 360 minutes from job start, which includes about 2 minutes of setup.
- The runner sets `$ErrorActionPreference` to `Stop` in every `pwsh` step. A non-fatal PowerShell error will kill a step that `continue-on-error` then reports green. Set `$ErrorActionPreference='Continue'` at the top of each step.
- Windows will not adopt a pre-created `C:\Users\desk`. It creates `desk.<machinename>`, so resolve the profile through `ProfileList`, never assume the path.
- A runner has no visible desktop, so screenshots and UI automation have to come from the person's own session.
- Tailscale name collisions: the workflow frees the name before joining, and verification should compare the short hostname, not the FQDN.

## The Nemotron runner (installed 2026-12-28)

- Lives at `C:\Users\desk\nemotron-runner` (inside the profile, so the snapshot keeps it), with a junction at `C:\nemotron-runner` for the path the service expects. A logon task named `NemotronRunner` starts it for the desk user.
- The pairing code comes from the Actions secret `NEMOTRON_CODE`; the workflow writes `config.json` from it at start. The code is single use, so once paired the token in `token.txt` is what reconnects.
- **Its busy flag lives inside the connection.** A command whose child survives the 2-minute kill keeps the daemon answering "busy with another command" forever, and one WebSocket reconnect clears it, because the daemon re-runs `connect()` and starts with `busy = false`. A worker redeploy is enough; no machine restart needed.
- Stale tasks showing `running` with 0 steps live in the service's own task store, not on the runner. Only the service can cancel them.
- The device token is inside the profile snapshot, so anyone who can read the private `desk-work` repo can use that device.
- Do not restart the machine to clear a wedge until a save has captured `token.txt`, or the pairing is lost and a fresh code is needed.

## The MCP host (installed 2026-12-28)

- `tools/mcp-host.js` puts one HTTP endpoint in front of any number of stdio MCP servers. Zero dependencies, Node 18+. Runs on Windows and Linux from the same file.
- Everything comes from config or env: `MCP_CONFIG`, `MCP_PORT`, `MCP_HOST`, `MCP_TOKEN`, `MCP_WORKSPACE`. No Windows-only calls, no hardcoded paths, and `${VAR}` in the config expands from the environment so one config file serves every machine.
- Routes: `GET /health`, `GET /servers`, `POST /servers/<n>/start|stop|restart`, `GET /servers/<n>/tools`, `GET /servers/<n>/logs?tail=N`, `POST /servers/<n>/call` with `{"name","arguments","timeout_ms"}`, and `POST /rpc/<n>` as the raw JSON-RPC escape hatch. Bearer token when `token` is set; open on loopback when it is empty.
- Each server keeps a 200-line stderr ring, so a remote caller can diagnose a server that will not start without logging into the machine.
- On Windows, `spawn` cannot launch `npx` or `node` shims directly, so commands without a `.exe` suffix go through `cmd.exe /d /s /c` with quoted arguments.
- Never `start /b` it from the runner: that holds the runner's stdout pipe and wedges the daemon. Start it from a scheduled task (the workflow registers `McpHost`) or with `start "" /b cmd /c "node host.js servers.json > host.out 2>&1"`.
- npm is refused by the runner even with `allowDestructive` (the service never sends `confirmed`), so servers are launched with `npx -y`, which needs no install step. Servers that genuinely need `npm install` have to be listed separately.

### Moving it off this machine

The shape is already the production shape: one process, a JSON list of servers, one port, one token. To serve customers instead of this machine:

1. Run the same file on a Linux box with a supervisor that restarts it (systemd `Restart=always`).
2. Put a TLS terminator in front (Caddy or Cloudflare) and keep the host itself bound to `127.0.0.1`; never expose the port directly.
3. One token per customer, checked per request, and an allowlist of which servers that token may start or call. The current single `token` is the trial shape; per-token scoping is the only code change.
4. One host process per tenant keeps a customer's servers in their own process group; a single shared host is cheaper but a runaway server then belongs to everyone.
5. Workspace roots come from `MCP_WORKSPACE` per tenant, so the filesystem server can never reach another tenant's files.
