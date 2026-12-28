# Giving kitt a way to run commands on the Windows machine

No new daemon and no new key. The machine already has a runner, paired and accepted, and the
Nemotron service already exposes an HTTP API that drives it. kitt calls that API.

Tested end to end on 2026-12-28 with the service key from the vault: a task with the goal
"شغل الأمر ده على جهاز الويندوز ... hostname" ran `hostname` on the machine and returned
`runnervm6bgbx` in 2 steps, 2,585 tokens, $0.00059, about 5 seconds.

## Auth

Header `x-agent-key: <key>` on every call. The key is the service key, stored in the vault as
"Nemotron agent API key (nemotron-agent worker)". It never goes in chat, a repo, or a log.
Missing or wrong key = 401.

## Calls

Base: `https://nemotron-agent.alien-relay-7k2.workers.dev` (custom domain `nemotron.andriahq.cv`).

1. Is the machine there?
   `GET /api/runner/status` → `{"connected":true,"device":{"name":"bebo-cloud-windows",...},"paused":false,"pending":0}`
   If `connected` is false, the machine is off; the task will sit and fail.

2. Create the task.
   `POST /api/tasks` with
   ```json
   {"goal":"شغل الأمر ده على جهاز الويندوز حرفيًا وارجع المخرجات: <the command>",
    "allow_hosts":[],
    "budget":{"steps":4,"tokens":8000,"minutes":3}}
   ```
   → `{"id":"t_..."}`

3. Advance and watch it. Tasks move one step at a time and stall unless someone nudges them:
   loop every ~3 s
   - `GET /api/tasks/<id>`
   - if `status == "running"` and `now - lastStepAt > 5000` → `POST /api/tasks/<id>/step`
   - stop when `status` is not `running` (`done`, `cancelled`, `budget`, ...) or `budget.minutes` is up

4. Read the result, and prefer the raw one.
   - `log[].calls[]` holds the actual tool call:
     `{"tool":"run_command","args":{"command":"hostname"},"result":"{\"exit_code\":0,\"stdout\":\"runnervm6bgbx\\r\\n\",\"stderr\":\"\",\"duration_ms\":96,\"cwd\":\"C:\\\\nemotron-work\"}"}`
     Parse `result` as JSON: `exit_code`, `stdout`, `stderr`, `cwd`. This is the machine's real output.
   - `final` is the model's answer in prose, which quotes the output but wraps it in sentences.

5. Stop it early: `POST /api/tasks/<id>/cancel`.

## Owner only

The API cannot know who is talking on Telegram, so the gate that makes this "the owner only"
has to be in kitt, before any call:

1. **In kitt:** run this tool only when the incoming Telegram `from.id` equals the owner's numeric
   user id. Anyone else gets the normal chat answer, never a command. This is the real owner gate.
2. **The service key:** second gate. Without `x-agent-key` the API answers 401, so a leaked bot
   cannot reach the machine.
3. **Destructive commands:** each task starts with `allowDestructive: false`, and the runner refuses
   destructive or installing patterns unless that task was allowed. Turning it on is
   `POST /api/tasks/<id>/allow` with `{"allow":true}` — a human switch, not something kitt does on
   its own.

## Limits worth knowing

- It is not a shell. The model turns the goal into a command, so phrase the goal as "run exactly
  this" and read `log[].calls[].result`, not `final`.
- One command at a time. A busy runner refuses with "the runner is busy with another command"; the
  daemon's busy flag is per connection, so a reconnect clears it.
- Every command costs model tokens: one `hostname` was 2,585 tokens and about $0.0006. A loop of
  cheap commands is not cheap.
- The runner's working folder is `C:\nemotron-work`, which is outside the saved profile, so files
  written there do not survive the session.
- Timeout on a single command is 120 seconds, output capped at 64 KB.
