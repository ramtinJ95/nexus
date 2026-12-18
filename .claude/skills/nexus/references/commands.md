# Nexus CLI Reference

Authoritative source: `src/cli/commands/` and `docs/cli.md`. Run `nexus <command> --help` or `nexus help <group>` (such as `project`, `image`, `item` or `session`) for installed usage.

## Global Flags & Config

Global flags work before or after any command name. Precedence per setting is Flag → Env → Config file → Default:

| Setting | Flag | Env | Config key | Default |
|---|---|---|---|---|
| Control plane URL (`http://` or `https://`) | `--url URL` | `NEXUS_URL` | `"url"` | Required (exits 64; run `nexus connect <host>`) |
| SOCKS5 proxy (`HOST:PORT` or `none`) | `--socks VALUE` | `NEXUS_SOCKS` | `"socks"` | Direct |
| Idle timeout (whole seconds, `1`–`3600`) | `--timeout SEC` | `NEXUS_TIMEOUT` | `"timeout"` | `30` (120s for pylon waits; ≥30s for streams/terminals) |
| Structured JSON output | `--json` | — | — | Plain text (`cat` writes raw bytes only) |

- **Config file**: `$XDG_CONFIG_HOME/nexus/cli.json` (when absolute and present, or when `~/.config/nexus/cli.json` is absent), else `~/.config/nexus/cli.json` (mode `0600`). Accepts only `url`, `socks`, `timeout` and `leaveOut` (what of this machine's setup `setup sync` leaves out); extra keys exit 64.
- **Auth**: Tailscale identity (no token header). Roles: `allowed` (read), `person` (thread/project mutations, attach/exec), `deployer` (`deploy`, `land`, `image *`, `node`, `nodes --project`, `usage backfill`, `--auto-review land|yolo`). A shared install also gives each person the role `admin` or `engineer`: `people` is an admin's, and `threads` lists only your own unless `--everyone`.

## Commands

### Setup & Diagnostics
- `nexus connect <host> [--socks HOST:PORT|none]` — probes `https://<host>:7443` then `http://<host>:7470`, saves URL/proxy, reports versions and tailnet roles.
- `nexus doctor` — checks control plane and every node; prints report on stdout and exits 1 if any check fails. Runs against older control planes.
- `nexus config show [--project P]` — the resolved roles, image pins and harnesses, and where each came from (default, `control.json` or the project).
- `nexus completion zsh|bash|fish` — prints shell completion script (completes live thread and project IDs).

### Your Own Logins, Hosts, Secrets & Setup
- `nexus login claude|github|HARNESS` — stores your own token or key for your pylons, read from stdin (never a terminal's): `claude setup-token | nexus login claude`. `nexus login github` with no stdin token signs in by browser device flow on an install with a GitHub App. `nexus login chatgpt`, `nexus login chatgpt-codex` (a one-person install's Codex login, for pylons' pi `openai-codex` provider and the Codex tools) and `nexus login antigravity` print a sign-in URL and then read what the browser gives back, so hand them to the user.
- `nexus logout claude|github|chatgpt|chatgpt-codex|HARNESS` / `nexus logins` — removes one, or lists which the control plane holds, never a value.
- `nexus own` / `nexus host add <host>` / `nexus host remove <host>` / `nexus secret set <NAME> <host>...` (value on stdin) / `nexus secret remove <NAME>` — hosts and secrets for your own pylons, from their next start. Shared installs only: a solo install answers 409 `solo-install` (exit 5), where `project edit --allow-host` and `--secret` do this.
- `nexus people` — each person's role and what they added (admin only; exit 3 otherwise).
- `nexus setup sync [--prompt-prefix HARNESS=PREFIX]...` — uploads your own agent config files (its `--help` lists them, never a credentials file) and a bundle of your enabled Claude Code plugins and skills, which each pylon of yours gets from its start. `--prompt-prefix` replaces the stored first-prompt prefixes; `""` clears them.
- `nexus setup show [<person>]` — the stored setup's files by path, size and time (an admin may name any person).

### Threads, Inspection & Previews
- `nexus threads [--project P] [--all] [--open] [--active] [--needs-me] [--limit N] [--queued] [--everyone]` — lists threads then queued threads (`--all` includes deleted/cancelled; `--open` active+idle; `--active` active only; `--needs-me` waiting on person; `--queued` only queued ones; on a shared install only your own unless `--everyone`).
- `nexus show <thread>` (alias `nexus thread show <thread>`) — status, attention, token totals, pylon, sessions, previews, ports, PRs, review, questions, judgments, attach hint. Works for queued threads.
- `nexus conversation <thread> [--last [N]]` — harness or Claude worker transcript (`--last` newest reply; `--last N` newest N printable entries).
- `nexus watch <thread> [--interval MS] [--until-idle]` — streams transcript + polls state/ports (default 2000 ms). `--json` emits NDJSON (`reset`, `entry`, `worker-reset`, `worker-entry`, `state`, `live`, `error`).
- `nexus files <thread> [path]` — lists a checkout directory (waking).
- `nexus cat <thread> <path>` — writes raw file bytes to stdout (waking).
- `nexus changes <thread> [--uncommitted | --turn]` — files changed since boot (`refs/nexus/base`), `HEAD`, or latest turn (`refs/nexus/turn`) (waking).
- `nexus diff <thread> [path...] [--uncommitted | --turn]` — unified diff for whole tree or literal paths (4 MiB cap; waking).
- `nexus ports <thread>` — listening loopback TCP ports and previews (silent).
- `nexus preview <thread> <port> [--wait]` — publishes a port as a tailnet HTTPS preview (`--wait` polls up to 120s until ready; waking).
- `nexus unpreview <thread> <port>` — unpublishes a linked port (waking; declared/ad-hoc service previews require editing their declaration).

### Sessions, Attach & Exec
- `nexus session open <thread> [--harness claude-code|pi|codex|antigravity|shell|H] [--title T]` — opens a Herdr Core terminal in the checkout (default `claude-code`; `H` is a harness `control.json` defines; waits up to 120s; waking).
- `nexus session close <thread> <terminal|id>` — closes a running terminal or clears a failed session record.
- `nexus attach <thread>` — interactive WebSocket terminal to the pylon's Herdr Core (human-gated TTY; waking).
- `nexus exec <thread> <line>` — pipes stdin/stdout to `sh -c <line>` in a running pylon and exits with its code (`<line>` is one argument).

### Starting, Messaging & Lifecycle
- `nexus start [--project P] [--title T] [--message M | --message-file PATH|- [--agent ID] | --claude PROMPT | --claude-file PATH|-] [--model ID] [--node N|auto] [--branch B] [--commit C] [--cpus n] [--memory GiB] [--disk GiB] [--after THREAD[,THREAD...]] [--request-id ID] [--plan] [--watch [--interval MS]]`
  - `--message` starts the builder seat's agent, the Nexus agent unless `roles.builder` in `control.json` names another. `--agent ID` starts that harness's worker (`claude-code`, `codex`, `pi`, `antigravity` or one `control.json` defines) with the message as its first prompt, and `--claude P` is short for `--agent claude-code --message P`. A shared install takes `--claude` alone.
  - `--claude` runs `claude-opus-5-5` unless `--model` names another. A model the install's Claude Code managed settings deny is refused (exit 64), and so is `--model` without `--claude`, `--agent` or a message. It puts the owner's first-prompt prefix, set for `claude-code` with `nexus setup sync --prompt-prefix claude-code=PREFIX`, in front of the prompt when one is set and the prompt does not already start with it.
  - `--plan` creates a harness planning thread (pair with `--message`, standalone without `--claude` or `--after`).
  - `--after` queues start until predecessors' PRs merge (standalone without `--watch`).
  - `--request-id` makes retries idempotent.
- `nexus handoff [--harness H] [--session ID] [--agent A] [--project P] [--message M | --message-file PATH|-] [--title T] [--model ID] [--node N|auto] [--new]`
  - Run in a checkout: starts a thread whose pylon gets the same branch, unpushed commits, index and working tree (untracked files that are not ignored included), and resumes the agent's conversation there. A conversation moves only for a harness whose definition names its files: Claude Code, Codex, Antigravity and Pi today, as `nexus config show` lists.
  - The agent is the one whose session variable (`sessionEnv` in `GET /v1/harnesses`, such as `CLAUDE_CODE_SESSION_ID` in Claude Code's Bash tool) is set, or `--harness H`. The session is `--session ID`, else that variable. Several variables set (one agent started inside another) or none set is refused, and so is a harness whose conversation cannot move. So is an agent whose mark (`markEnv`, such as `PI_CODING_AGENT`) is set without its own session variable, as Pi's tools other than `bash` are: name its session with `--harness H --session ID`, or move the checkout alone with `--agent A --message M`.
  - `--agent A --message M` moves the checkout alone to a new worker of agent A, which starts fresh on M. It takes neither `--harness` nor `--session`.
  - Not carried: ignored files (`node_modules`, `.env`, build output), anything outside the repository, stashes, other local branches, submodule working trees, the session's `tool-results` and `subagents` folders, the machine's environment.
  - Safe to run again: it finishes a handoff that stopped halfway, and says so if it was already done. `--new` starts another thread from the same state.
  - Exit 64 names what to fix first: not a git checkout, a merge/rebase/cherry-pick/revert/bisect in progress, detached `HEAD`, no project for the checkout's `origin`, no agent session or several, a harness whose conversation cannot move (use `--agent`).
- `nexus handback <thread> [--path P] [--worktree DIR] [--branch NAME] [--keep] [--message M] [--cancel]`
  - Run in a checkout of the thread's project: fences and stops the worker, brings back the branch with its unpushed commits, the index, and the working tree with untracked files that are not ignored, lands them, then archives the thread. `--keep` leaves it running and its worker resumes.
  - Lands in a clean checkout, one in the state the thread was handed off with or the last handback fetched, or with `--worktree DIR` in a new worktree. `--branch NAME` lands on another branch. `--path P` names the pylon worktree when it has several.
  - Only a Claude Code worker's thread is handed back. Another agent's worker is refused with exit 5, and a thread with no worker with exit 64. Its conversation comes too, and resumes with `claude --resume`, told M or to continue. Inside an agent, or with `--json`, it prints that command instead of running it. With no transcript in the pylon it prints `conversation not carried: <why>`, and only the checkout comes.
  - Not carried: ignored files, untracked links that point outside the worktree, the pylon's other worktrees, submodule working trees, services, previews, processes.
  - Exit 64 names what to fix here first: changes in the landing checkout (commit, stash or `--worktree DIR`), a detached `HEAD`, a branch checked out elsewhere or diverged (`--branch NAME`), an ignored path the work would overwrite. Exit 1 carries the pylon's refusal: no single worktree that differs from origin (`--path P`), a detached `HEAD`, a dirty submodule or a nested repository there.
  - Safe to run again: it finishes a landing that stopped halfway, and once the thread is archived it says so and offers the resume again. `--cancel` lifts the fence a dead run left, and the worker's session reopens if its pylon runs, or on the next message.
- `nexus start-queued <thread>` — starts a queued thread immediately.
- `nexus send <thread> (<text...> | - | --file PATH) [--steer] [--request-id ID] [--watch [--interval MS]]`
  - Joins words with spaces; place `--` before text starting with `-`, or use `-` (stdin) / `--file PATH`.
  - `--steer` joins a running harness turn after its current tool round (Claude workers queue input automatically).
  - For Claude workers, wakes a paused pylon and retries retryable 409s up to 120s.
- `nexus answer <question|thread> [option]` — read-only without `option`; with `option`, requires a human TTY confirming `yes`.
- `nexus seen <thread...> [--unread | --last-reply-at MS]` — updates shared seen marker across CLI and webview (silent).
- `nexus abort <thread>` — interrupts a harness run, or sends `Esc` to a working Claude worker (requires running pylon + working state).
- `nexus retry <thread>` — retries parked harness tasks.
- `nexus retry-pylon <thread>` — clears failure state and reboots a failed pylon.
- `nexus wake <thread>` — records human activity to wake a paused pylon or keep a running one awake.
- `nexus archive <thread...>` / `nexus unarchive <thread...>` / `nexus delete <thread...>` — accepts one or multiple threads. Archiving a queued thread cancels it; unarchiving queues it again. An archived disk purges once its usage settles and backs up, at the earliest 24h after the archive for a thread a person started and 1h for a reviewer, check or verify thread; archived threads delete after 7 inactive days.

### Pipeline & Projects
- `nexus items [--project P] [--all]` — lists pipeline items and phases (`planned`, `queued`, `building`, `reviewing`, `landing`, `landed`, `held`, `archived`, `cancelled`).
- `nexus item add [--project P] [--title T] (--message M | --message-file PATH|- [--agent ID] | --claude PROMPT | --claude-file PATH|-) [--model ID] [--after ITEM[,ITEM...]] [--node N|auto] [--branch B] [--commit C] [--cpus n] [--memory GiB] [--disk GiB]`
- `nexus item show <item>` / `nexus item approve <item>` / `nexus item cancel <item>`
- `nexus projects [--all]` / `nexus project show <id>` / `nexus project remove <id>`
- `nexus project add <id> (<repo-url> | --scratch) [--node N|auto] [--branch B] [--cpus n] [--memory GiB] [--disk GiB] [--allow-host HOST]... [--login claude|chatgpt]... [--secret NAME:HOST[,HOST]...]... [--rules-file PATH|-] [--auto-review off|review|land|yolo] [--review-rounds N|default]`
- `nexus project edit <id> [--node N|auto] [--branch B] [--cpus n] [--memory GiB] [--disk GiB] [--allow-host HOST]... [--login claude|chatgpt]... [--secret NAME:HOST[,HOST]...]... [--clear-hosts] [--clear-logins] [--clear-secrets] [--git-name NAME --git-email EMAIL | --clear-git-identity] [--template-input PATH]... [--clear-template-inputs] [--auto-review off|review|land|yolo] [--review-rounds N|default] [--pipeline off|approve|start] [--second-reviewer off|on|always|reserved,lines=N] [--reviewer-agent nexus|AGENT[:MODEL]|other-family|default] [--second-reviewer-agent claude-code[:MODEL]|none|default] [--rules-file PATH|- | --clear-rules]`
  - List flags (`--allow-host`, `--login`, `--secret`, `--template-input`) replace the entire list. Edits apply to newly started threads.
  - `--reviewer-agent` names who reviews the project's PRs, any harness whose worker can run, and `--second-reviewer-agent` the second reviewer (`none` seats none); `default` takes the install's seat.

### Review, Release, Images, Nodes, Events & Usage
- `nexus review <thread> [--pr N] [--rounds N] [--land] [--replace]` / `nexus review --cancel <thread>`
- `nexus land <thread> [--waive]` — `--waive` requires human TTY confirming `yes` (or webview Land button).
- `nexus deploy <commit|main|latest> [--wait]` / `nexus release` (deployer; run against older control planes).
- `nexus image build [--wait]` / `nexus image rollout <image> [--wait]` / `nexus image rollback [--wait]` / `nexus image list` (alias `nexus images`) / `nexus image current` (build/rollout/rollback: deployer).
- `nexus nodes [--project <id>]` — node reservations; `--project` checks auto-placement (deployer).
- `nexus node <name>` (alias `nexus node show <name>`) — live CPU load, memory, swap, disk, temps, pylon processes (deployer).
- `nexus events [--follow] [--since ID] [--thread T] [--project P] [--kind K]...` — event history or SSE follow (`--json` prints one `NexusEvent` per line; stale `--since` exits 5).
- `nexus usage [--since today|7d|30d|all|DATE] [--project P] [--by owner|model|project|kind|role|day]` — UTC token usage (default `7d`; `--by owner` on a shared install only).
- `nexus usage backfill [--dry-run | --stop]` — reads archived pylons' transcripts one at a time (deployer).

## Exit Codes & API Error Codes

| Exit | Kind | Meaning |
|---|---|---|
| `0` | — | Success, or `watch --until-idle` / `--watch` replied |
| `1` | `failed` | 5xx, 422, timeout, `doctor` check failed, or unconfirmed TTY prompt |
| `2` | `unreachable` | Control plane/proxy unreachable or silent past `--timeout` |
| `3` | `refused` | 403/415 — device not admitted, or missing `person` / `deployer` role |
| `4` | `not-found` | 404 — unknown thread, project, question, file, or session |
| `5` | `conflict` | 409 — state conflict (archived, paused pylon for `exec`/`abort`, `blocked` Claude dialog, stale `--since`, etc.) |
| `10` | — | `watch --until-idle` / `--watch`: the restart limit ended the run (`nexus retry` continues it) |
| `11` | — | `watch --until-idle` / `--watch`: failed/archived/deleted, or unresumed dead turn |
| `12` | — | `watch --until-idle` / `--watch`: waits on person (question, Claude prompt, decision, usage limit, unresumed death) |
| `64` | `invalid` | Bad flags/args, bad config, non-TTY on human-gated command, or 400/413 |

With `--json`, stderr emits `{"error": string, "kind": string, "status": number | null, "code": string | null}`.
- Retryable `code` (`retryable: true`): `not-running`, `not-ready`, `moved`, `draining`.
- Non-retryable `code`: `blocked`, `queued`, `landing-off`, `pylon-agents-only`, `no-route`, `no-branch`, `too-long`, `probe-too-old`, `probe-unreachable`, `probe-forbidden`, `no-login`, `solo-install`, `no-github-app`, `send-uncertain`, `question-closed`, `upgrade-required`, `handing-back`.

## In-Pylon `nexus` CLI (`images/pylon/nexus`)

Available inside a pylon (via `attach`, Herdr, or `exec`); talks only to the local probe:
- `nexus info` — thread, project, node, allowed hosts, logins, previews
- `nexus services [list|ensure|restart|stop]` / `nexus service logs|start|restart|stop`
- `nexus preview <port> [--title T] [--wait]` / `nexus unpreview <port>`
- `nexus output add file <path> | diff` / `nexus output list`
- `nexus event <kind> [--session ID] [--message TEXT]`
