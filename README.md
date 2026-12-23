# cloud-mac-and-pc

Two GitHub-hosted machines you can start on demand and drive from a
phone or tablet over a private Tailscale network:

- **mac-desktop** - a real Apple Silicon Mac running macOS, served over VNC.
- **win-desktop** - a real Windows Server 2022 machine, served over Remote Desktop.

Both run on GitHub Actions runners. On a public repository those minutes
are free, which is the whole point of this repo: it holds nothing but the
two workflows below.

## Start a machine

1. Open the **Actions** tab.
2. Pick **mac-desktop** or **win-desktop** on the left.
3. Press **Run workflow**, set how many minutes you want (5-350), and start it.
4. Wait for the job to reach "Keep the session open". The machine is now
   on your tailnet as `mac-desktop` or `win-desktop`.
5. Cancel the run when you are done. Nothing survives the job: every
   session starts from a clean machine.

## What it needs

Two repository secrets:

| Secret | What it is |
| --- | --- |
| `TS_AUTHKEY` | An ephemeral, reusable Tailscale auth key, so each runner joins the tailnet for the length of one job. |
| `VNC_PASSWORD` | The password for the Mac's VNC server. |
| `RDP_PASSWORD` | The password for the Windows account `desk`. |

## Why Vine Server on the Mac

Apple's own Screen Sharing authenticates on these hosted images and then
sends frames that are 100% black: its capture path does not see the
console display. Vine Server (OSXvnc) runs as an ordinary process inside
the console session and captures the display a screenshot sees. Before
the session opens, the workflow logs in over VNC, counts the colours in
the frame, and types into the machine to prove the picture is live.
