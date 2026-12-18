# Troubleshooting & Claude Worker Edge Cases

## Symptom Matrix

| Symptom / Attention | Inspect First (Silent) | Resolution |
|---|---|---|
| No control plane configured (exit 64) or unreachable (exit 2) | Check `~/.config/nexus/cli.json` and `NEXUS_URL` / `NEXUS_SOCKS` | Run `nexus connect <magicdns-host>` (add `--socks localhost:1055` for userspace tailscaled). |
| Refused (exit 3 / HTTP 403) | `nexus connect <host>` prints current node ID and roles | Run the printed `sudo deploy/install.sh --admit <node-id>` on the control-plane host. |
| CLI version skew notice on stderr | `nexus doctor` | Newer control plane: `git pull && deploy/mac/install` in the `nexus` repo. Older control plane: `nexus deploy main --wait`. |
| `nexus exec` fails with exit 5 (`not-running`) | `nexus show <thread>` | Run `nexus wake <thread>` and wait until `pylon` reports `running`, then re-run `exec` or connect Herdr. |
| `attention: failed` + `Claude worker: stalled` | `nexus show <thread>` (includes last 8 KiB of terminal screen) | Attach (`nexus attach <thread>` or webview Terminal tab) to inspect the open terminal before starting anything new. |
| `attention: failed` + `pylon.failed` | `nexus show <thread>` (tail of `controller.log`) and `nexus node <node>` | Fix any node/grant issue, then run `nexus retry-pylon <thread>`. |
| `guest: not answering` / attach hangs 8s | `nexus show <thread>` | Pylon may be OOM or wedged. Recycle into a fresh VM via `nexus archive <thread> && nexus unarchive <thread>`. |
| `attention: waiting` or `send`/`abort` exits 5 (`blocked`) | `nexus show <thread>` / `nexus answer <thread>` | Claude is waiting at a terminal dialog or `AskUserQuestion`. Answer on `<url>/threads/<thread>` or via `nexus attach <thread>`. |
| `attention: decision` | `nexus show <thread>` / `nexus answer <thread>` | Hand off the open question, planning proposal, or review hold to the user (`nexus answer <id> "<opt>"`, `nexus land <thread> --waive`, or `<url>/threads/<thread>`). |
| `attention: limited` | `nexus show <thread>` (shows UTC reset time) | After reset, run `nexus send <thread> continue` (unless control plane enables `resumeAfterUsageLimit`). |
| `attention: died` | `nexus show <thread>` | Builder turn deaths auto-resume unless `resume.state` is `person`; send a follow-up (`nexus send <thread> ...`) to resume. |
| `attention: parked` | `nexus show <thread>` | Run `nexus retry <thread>` to restart parked harness tasks. |
| `attention: boot-held` | `nexus show <thread>` (says why the planner holds the boot) and `nexus nodes` | The planner has held the pylon's boot or wake for a while, such as for memory its node is short of. Nexus boots it once the hold ends; archive the thread to stop it waiting, or free the room it waits for. |
| `send` fails with `code: "moved"` | `nexus show <thread>` | Retry `nexus send <thread> ...`; Nexus resumes the tracked Claude session in a fresh terminal. |
| `send` exits 5 with `code: "handing-back"` | `nexus show <thread>` (prints `handing back: until <time>`) | A handback is moving the thread's work. Let it finish. If no handback runs any more, `nexus handback --cancel <thread>` lifts the fence and the worker's session reopens; the fence also lifts 30 minutes after its last renewal. |

## Claude Worker Specifics

### Logging Claude Code In (Without `CLAUDE_CODE_OAUTH_TOKEN` Secret Grant)
Without a terminal: `claude setup-token` prints a token, and `nexus login claude` stores it from stdin as your own for your pylons (`nexus logins` shows it is set). Otherwise, inside the pylon:
1. Confirm `claude` is in the project's logins (`nexus project show <id>`). Add it with `nexus project edit <id> --login claude` (include all desired logins; `--login` replaces the list; applies to new threads).
2. Open a session if needed (`nexus session open <thread>`), then attach (`nexus attach <thread>` or webview Terminal tab).
3. Run `/login` and choose the **device-code or paste** flow (browser callbacks stay on your Mac and cannot reach inside the pylon). The login persists on the pylon's disk across pauses.

### Slash Commands Requiring `nexus attach` (or Webview Terminal)
- **Use an attached terminal** for key-driven pickers (`/model` without args, `/config`) and session-replacing commands (`/clear`, `/resume`, `/exit`); the webview composer blocks them to protect session tracking.
- **Direct from webview composer or `nexus send`**: `/model <name>` and `/effort <level>` execute immediately.

### Answering `AskUserQuestion`
- `AskUserQuestion` requires one choice per asked question, so `nexus answer <id> <option>` lists it read-only.
- Direct the user to the interactive card on `<url>/threads/<thread>` or to `nexus attach <thread>` (whichever answers first wins).
