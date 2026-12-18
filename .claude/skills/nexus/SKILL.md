---
name: nexus
description: >-
  Operate Nexus threads and pylons via the Mac `nexus` CLI, Herdr (`hc`/`herdr-app`),
  or the webview dashboard. Use when inspecting, attaching to, starting, steering,
  reviewing, or troubleshooting Nexus work, when asked to move or hand off the
  work in the current checkout to Nexus, or when asked to bring a thread's work
  back to this machine.
---

# Nexus

Nexus runs coding agents in microVMs (**pylons**, checkout `/home/user/workspace/repo`, each running its own Herdr Core) managed by a tailnet control plane. Each thread pairs one pylon with a **worker** (an agent inside a pylon terminal: `--claude` for Claude Code, `--agent <harness> --message` for Codex, Pi, Antigravity or one `control.json` defines) or the **Nexus harness agent** (`--message` / `--plan`, pi-durable conversation on the control plane). `--message` alone starts the builder seat's agent, the Nexus agent unless `roles.builder` in `control.json` names another, and a shared install takes `--claude` alone.

On the Mac, `nexus` (`src/cli/`, `~/.local/bin/nexus`) talks to the control plane. Inside a pylon, `nexus` (`images/pylon/nexus`) talks only to that pylon's local probe.

## Operating Loop

1. **Triage silently.** Inspect state with **silent** commands (`threads`, `show`, `conversation`) before waking a pylon. Resolve the webview base URL from `NEXUS_URL` or `~/.config/nexus/cli.json` (or `$XDG_CONFIG_HOME/nexus/cli.json`) whenever linking to the dashboard.
   _Done when you have the live context needed to act (for an existing thread: ID, worker kind, pylon state, and `attention`; for dashboard links: resolved base URL)._
2. **Pick the surface.** Match the user's goal to one surface below.
   _Done when one surface is chosen (including `nexus wake <thread>` first if targeting a paused pylon with Herdr or `nexus exec`)._
3. **Execute or hand off.** Run non-interactive CLI commands directly (`--json` when parsing). For **human-gated** or interactive actions, report the inspected facts with the exact command and/or direct `<url>/threads/<thread>` link.
   _Done when every CLI mutation is verified by command output, or the user has every concrete command/URL needed to act._

## Surfaces

| Goal | Surface |
|---|---|
| Status, triage, transcripts, diffs, previews, starting/steering/archiving, scripting | **`nexus` CLI** |
| One live terminal (Claude TUI, prompts, `/login`, `/model` picker, stalled launch, shell) | **`nexus attach <thread>`** |
| **All** terminals in a pylon side-by-side in a native desktop UI | **Herdr (`hc` + `herdr-app`)** |
| Visual triage ("Needs you"), highlighted diffs with inline review comments, multi-part `AskUserQuestion`, Review/Land/Approve cards, previews, or browser terminal | **Webview Dashboard** |

## Core Rules

- **Silent vs waking**:
  - **Silent** (leaves paused pylons asleep): `threads`, `show`, `conversation`, `ports`, `events`, `seen`, `nodes`, `node`, `doctor`, `usage`, `projects`, `items`, `release`, `images`, `config show`, `logins`, `own`, `people`, `setup show`.
  - **Waking** (records human activity and boots paused pylons): `attach`, `wake`, `send` (Claude worker), `files`, `cat`, `changes`, `diff`, `preview`, `unpreview`, `session open`, and opening an open thread or preview in the webview.
  - **`exec`** requires a running pylon (exits 5 / HTTP 409 when paused) and records human presence only once a Herdr viewer attaches.
- **Human-gated actions** (require a real human TTY or browser click): `nexus attach <thread>`, `nexus answer <question|thread> <option>` (confirms `yes`), `nexus land <thread> --waive` (confirms `yes`), and Claude's `AskUserQuestion` (webview card or `nexus attach`). Inspect read-only (`nexus show`, `nexus answer <id>`), then hand off the exact command or `<url>/threads/<thread>`.
- **CLI shortcuts**: Global `--json`, `--url`, `--socks`, `--timeout` go before or after the command. `<thread>` accepts a full ID, an unambiguous prefix (with or without `th-`), or `@last`. `start` and `item add` infer `--project` from `git remote get-url origin`.

## Moving Your Own Work to Nexus: `nexus handoff`

When the user asks you to move, hand off, or continue **the work you are doing in this checkout** on Nexus, and you are a Claude Code, Codex, Antigravity or Pi session:

```sh
nexus handoff --message "<what to do next, in the user's words>"   # from anywhere in the checkout; allow 10 minutes
```

1. **Run it once, from your own Bash tool**, so it finds your session (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, `ANTIGRAVITY_CONVERSATION_ID`, or `PI_SESSION_ID`, which only Pi's built-in `bash` tool sets). Do not commit, push or stash first: it carries the branch, its unpushed commits, staged and unstaged changes, and untracked files that are not ignored. Leave out `--message` to continue where you left off.
   _Done when it exits 0 and prints `Handed off to <thread>` (or `already has this handoff`)._
2. **If it fails**, read the message: exit 64 names what to fix (finish or abort a merge/rebase, `git switch -c <branch>` for a detached `HEAD`, `--project`, `--session`). If it was cut off or timed out, run the same command again: it finds the same thread and finishes. Never pass `--new` unless the user asks for a second thread.
3. **Then stop working locally.** The conversation continues in the thread's pylon with your history, so do not edit, commit, or run anything more for the task in this checkout. Report the thread ID, `nexus watch <thread>`, and what was not carried (ignored files such as `node_modules` and `.env`, stashes, other branches, the local environment), then end your turn.

Only Claude Code, Codex, Antigravity and Pi sessions move with their conversation, and a Codex session only when Codex's interactive terminal made it, not `codex exec`. From another harness, say so and offer `nexus handoff --agent <agent> --message "<brief>"`, which moves the checkout alone to a new worker that starts on the brief.

## Bringing a Thread's Work Back: `nexus handback`

When the user asks to bring a thread's work back to this machine ("bring this thread back to my laptop", "hand it back", "continue it here"):

```sh
nexus handback <thread>   # in a checkout of the thread's project; allow 10 minutes
```

1. **Check first, silently.** `nexus show <thread>` names the worker. Only a Claude Code worker's thread can be handed back. Another agent's worker is refused with exit 5, and a thread with no worker with exit 64. The checkout must have nothing new in it: clean, the one the thread was handed off from, unchanged, or as the last handback of the thread left it. Otherwise add `--worktree <new folder>` rather than commit or stash the user's changes.
   _Done when you know the thread ID and the folder the work lands in._
2. **Run it once, from your own Bash tool.** It stops the thread's worker, brings back the branch with its unpushed commits, staged and unstaged changes, untracked files that are not ignored, and the Claude Code conversation, lands them, and archives the thread. Add `--keep` only when the user wants the thread to go on, and `--message "<next step>"` when the user named one.
   _Done when it exits 0 and prints `Handed back <thread> to <host>:<path>`, or says the work was there or handed back already._
3. **If it fails**, read the message, which says what to do: exit 64 names a fix here (`--worktree DIR`, `--branch NAME`, a path to move aside), and exit 1 from the pylon's snapshot names a fix there, or `--path P` when no single pylon worktree differs from origin. If it was cut off, run the same command again: it finishes where it stopped. If the user gives up, `nexus handback --cancel <thread>` lets the worker go on.
4. **Hand the resume to the user.** Inside an agent it prints `cd <folder> && claude --resume <id> '<prompt>'` instead of starting Claude Code. Give the user that command to run in a terminal. When it printed `conversation not carried: <why>` instead, only the checkout came, so report that. Say what stayed in the pylon: ignored files such as `node_modules` and `.env`, untracked links that point outside the worktree, services, previews and processes. Do not resume that conversation yourself or go on with its task in this session.

## Inspecting & Attaching to Threads

### Silent Triage
```sh
nexus threads --needs-me             # threads waiting on you
nexus threads --open                 # active and idle threads
nexus show <thread>                  # status, attention, pylon, sessions, PRs, questions, failures
nexus conversation <thread> --last   # latest reply (or --last N)
nexus watch <thread>                 # stream transcript + pylon/port state
```
`attention` priority (highest first): `failed` → `decision` → `died` → `parked` → `limited` → `boot-held` → `reply` → `working` → `waiting` → `none`.

### Single Terminal: `nexus attach <thread>`
- Routes over WebSocket through the control plane using your saved URL/proxy (requires a TTY).
- **Landing order**: Claude worker's live terminal → first Nexus-opened session → any live terminal → Herdr Core picker (`Enter` starts a shell in `~`, `Esc` exits).
- Auto-reconnects across transient drops or deploys (8 retries, ~2 min); Herdr Core keeps sessions alive. Keeps the pylon awake while attached—detach when done so the pylon can pause once idle, 10 minutes after the last human activity and 5 after the agent's.
- Extra sessions: `nexus session open <thread> [--harness claude-code|pi|codex|antigravity|shell] [--title T]` and `nexus session close <thread> <terminal|id>` (re-read `nexus show <thread>` after a pause/wake, since terminal addresses can move).

### Multi-Terminal: Herdr (`hc` + `herdr-app`) & `nexus exec`
```sh
nexus wake <thread>                                         # when pylon is paused
hc machine add --via 'nexus exec <thread>' --name <thread>  # exposes every terminal in hc & herdr-app
```
- Include global flags inside `--via` when using a non-saved endpoint/proxy (e.g. `'nexus --socks localhost:1055 exec <thread>'`).
- Terminals opened in `herdr-app` appear automatically in `nexus show <thread>` and the webview's Pylon inspector. Remove stale machines after archiving/deleting a thread (`hc machine --help`).
- One-off non-interactive inspection in a running pylon — pass the whole shell line as **one quoted argument**:
  ```sh
  nexus exec <thread> 'git status --short && nexus info'
  ```

### Webview Dashboard (`<url>/`)
- **`/`**: **Needs you** cards + work in flight by phase.
- **`/threads/<thread>`**:
  - **Tabs**: Conversation (live-streaming), **Timeline** (builder lifecycle), **Terminal** (xterm.js over `/attach`; stays attached across tab switches and keeps the pylon awake until **Detach** or tab close).
  - **Inspector**: **Changes** (boot / uncommitted / latest turn, highlighted diffs with inline line comments routed into the composer), **Previews** (open, publish port, unpublish linked port), **Pylon** (state, tokens, PRs/review, **Sessions** with **Show in terminal** to jump to a specific terminal address, **Close**, and **New shell / New pi / New Claude**).
  - **Cards**: Questions (including multi-part `AskUserQuestion`), review hold waivers/landing, failure judgments, planning proposals. (`⌘K` switches threads; `?` lists shortcuts.)
- **`/cluster`**, **`/health`**, **`/usage`**: Node metrics & cleanup cards, doctor history, token spend.

## Disclosed Reference

- **Commands, flags, config, exit/error codes, and in-pylon CLI**: Read [`references/commands.md`](references/commands.md) before running any command outside `threads`/`show`/`conversation`/`watch`/`attach`/`exec`/`wake`/`session`, when interpreting non-zero exit or API error codes, or when running commands inside a pylon.
- **Troubleshooting & Claude worker edge cases**: Read [`references/troubleshooting.md`](references/troubleshooting.md) when a thread has `failed`, `decision`, `died`, `parked`, `limited`, `boot-held`, or `waiting` attention, when `connect`/`exec`/`send`/`abort` fails, or when setting up Claude `/login` or interactive slash commands.
