# Handback: moving a thread's work from Nexus back to a laptop

B1, the fence, landed in #968. B2, `nexus handback` for the checkout alone, landed in #975. B3, the Claude Code conversation and its resume, landed in #978. B4, the docs, landed in the pull request that changes this line (branch `docs/handback`). Where the code differs from this plan, [Handing work back](../cli.md#handing-work-back) describes what shipped. One difference is that the control plane refuses a handback of any worker but Claude Code's, where step 5 planned to carry the checkout alone.

Written on 2026-12-17 against Nexus at `89adb036`, then revised the same day after an interrogation by three adversaries. Nothing here is built. Labels: **read** is from the code at that commit. **Measured** is a probe run on 2026-12-17 against the live control plane (nexus 0.108.0) and thread `th-2eb3e24fb059`, or a local git repro. **Inferred** is neither.

## Goal

`nexus handoff` moves a laptop checkout and its agent conversation into a new thread. `nexus handback <thread>` does the reverse. Run in a laptop checkout of the same repository, it brings back the thread's branch, its unpushed commits, its staged, unstaged and untracked files, and its Claude Code conversation. Then it stops the thread, so the work lives in one place.

## What the forward path does (read)

- `src/cli/handoff-git.ts` writes the index and the working tree as trees into a scratch object folder that borrows the repository's objects. It packs `HEAD`, both trees, minus `base`.
- `src/cli/handoff-session.ts` finds the session from the harness definitions and measures each `lines` file to its last line break.
- The thread's worker waits in state `seeding`, and messages are refused (`src/control/thread-agent.ts:131`).
- The CLI streams files and the pack over `WS /v1/threads/<t>/seed`. A control-plane script in the pylon (`applyScript` in `src/control/handoff.ts`) unpacks, checks out, places files, and links the laptop path to the checkout.
- The worker launches with `--resume` and a first prompt that says where it came from.

## What the reverse path faces

| Fact | Label | Consequence |
| --- | --- | --- |
| `nexus exec <thread> <line>` pipes stdin and stdout raw, like `ssh host <line>`. stderr goes to the probe's log | read | git's own transport runs over it. Errors from the pylon side do not reach the person unless the script folds stderr into stdout |
| `GIT_SSH_COMMAND="nexus exec" GIT_SSH_VARIANT=simple git fetch th-…:/tmp/x.git refs/handback` fetched a scratch repo in the pylon, with negotiation. 12 KB crossed for a checkout the laptop already had | measured | no custom pack protocol is needed |
| `nexus exec` moved 30 MB in 15.2 s | measured | about 2 MB/s. A 1 GiB transcript takes about 9 minutes |
| Exec and seed have the same access row. The owner is allowed, and everyone else gets 403 (`auth-matrix.txt:112-113,187-188`) | read | a handback over exec gives no one a new power |
| Exec is not human activity. The pylon paused 10 minutes after a wake with an exec stream still open (`idlePolicy.humanIdleMs`, `src/control/reconcile.ts:36`) | read, measured 3 times | something must hold the pylon up for the whole handback |
| The pylon Claude transcript is `/home/user/.claude/projects/-home-user-workspace-repo/<session>.jsonl`, for started and handed-off threads alike (`transcriptIn`, `placeFiles`) | read, measured | one known path per Claude worker |
| A 2.7 MB pylon transcript, renamed to a fresh UUID under `~/.claude/projects/<slug of a laptop worktree>/`, resumed with `claude -p --resume` and recalled its task | measured | the conversation half works for Claude Code with no rewrite |
| A relaunch on wake changed the transcript's mtime but not its size (2,699,311 bytes across two boots) | measured | a rerun measures the same bytes |
| The worker of `th-2eb3e24fb059` worked in a second worktree, `/home/user/workspace/fix1`. The checkout was clean on `main`. The transcript's `cwd` stays `/home/user/workspace/repo` | measured | "the checkout" is the wrong default, and the transcript cannot name the right worktree |
| The only untracked path in `fix1` is `node_modules`, a symlink to `/home/user/workspace/repo/node_modules`. `.gitignore`'s `node_modules/` matches directories, not links, so `git add -A` carries it | measured | without a rule, the link both picks the worktree and lands on the laptop |
| Claude Code started 5 turns in that thread with no send, each on a `<task-notification>` up to 17 minutes after the turn before ended | measured | gating sends cannot stop every turn |
| A send already at the probe when a gate closes is still typed (`agentInbox` with a gate prototype, `/tmp/interrogate-handback/adv-1/f3/fence.test.ts`) | measured | the fence must drain sends in flight |
| A send to a stopped Claude worker resumes it (`WorkerSent.resumed`, `src/control/inbox.ts:108`) | read | while fenced, no path may send to the worker |
| A laptop cannot get a `/home/user/workspace/repo` link. macOS `/home` is autofs | inferred | old pylon paths do not resolve on the laptop. The first prompt says where they went |
| Pi, Codex and Antigravity workers run behind the ACP bridge, with the agent's session in `~/.nexus/workers/<session>/state.json`. Pi's file sits in a folder named after the pylon cwd. Codex's file records the pylon provider. Antigravity's is SQLite | read | each needs its own reverse placement or rewrite. Out of v1 |

## Design

### Data shape

```ts
// src/contract/threads.ts
type WorkerState = "seeding" | "pending" | "starting" | "started" | "stalled" | "failed" | "handing-back";

// src/contract/handoff.ts: the view gains the state the forward handoff carried, so a laptop can tell it still holds exactly that.
interface HandoffView { from: Handoff["from"]; git: Handoff["git"] }

// src/contract/handback.ts
/** The route's answer. `stopped` is true once no session process runs and no send is in flight. */
interface HandbackFence { thread: ThreadId; stopped: boolean; until: number }

/** What the pylon's snapshot prints as its last line. */
interface HandbackSnapshot {
  path: string;                       // the pylon worktree the work is in
  branch: string;                     // a detached HEAD is refused
  git: { head: string; index: string; worktree: string };  // commit, index tree, worktree tree
  dropped: string[];                  // untracked links that point outside the worktree, which stay behind
  scratch: string;                    // /tmp/nexus-handback-<thread>/x.git, which upload-pack serves
  conversation: { file: string; bytes: number; sha256: string } | null;  // Claude workers only in v1
}
```

### Command

```
nexus handback <thread> [--path P] [--worktree DIR] [--branch NAME] [--keep] [--message M]
nexus handback --cancel <thread>
```

- `--path P` picks the pylon worktree when the rule in step 4 cannot.
- `--worktree DIR` lands in a new laptop worktree at `DIR`.
- `--branch NAME` lands under another branch name, for a branch that is checked out elsewhere on the laptop or has diverged.
- `--keep` copies. The thread runs on after the landing.
- `--message M` is what the resumed session is told after the note that it moved. Without it, `Continue where you left off.`
- `--cancel` lifts a fence that a dead run left, and the worker relaunches.

### Steps

1. **Refuse on the laptop first.** The refusals of `checkoutOf`: not a checkout, an operation in progress, no `origin`, or an `origin` that no project matches. A thread of another project, a thread with no disk, and a thread with no worker are refused too. The landing target must be one of three things. It can be a clean checkout. It can be a checkout whose state, computed as `handoff-git.ts` computes it, equals the thread's `worker.handoff.git`, which is the round trip with nothing changed since. Or it can be `--worktree DIR`. Anything else is refused here, before the thread is touched.
2. **Fence.** `POST /v1/threads/<t>/handback` with `{"phase":"begin"}` sets the worker state to `handing-back` with a deadline of 30 minutes, renewed by each call. While it holds:
   - Every send is refused with 409, code `handing-back`. That covers the person, the inbox, resumes, PR watch and reviews, since all of them reach `sendToWorker`.
   - The planner keeps the pylon running, as `awaitedUntil` does. No idle pause happens.
   - A wake does not relaunch the worker, and a death is not resumed.

   The begin waits for every `sending` row of the thread to settle. Then it interrupts any running turn, closes the worker's terminal, and answers `stopped: true` once no `claude` process runs in the pylon. The CLI polls the route until `stopped` is true. Begin on a fenced thread renews the deadline. A deadline that runs out lifts the fence, as `cancel` does.
3. **Snapshot in the pylon.** A shell script ships with the CLI and runs over the exec route. It runs `exec 2>&1`, so git's words reach the person. It removes any `/tmp/nexus-handback-<thread>` left by an earlier run. It refuses, and lists the paths, when the worktree has a dirty submodule, a submodule at a commit other than `HEAD`'s, or an untracked nested repository. It picks the worktree from `git worktree list`, in this order:
   1. `--path`.
   2. The only worktree.
   3. Of several worktrees, the one that differs from origin, by dirty files or unpushed commits, not counting untracked links that point outside the worktree.

   None or more than one is a refusal that lists each worktree with its branch, dirty count and unpushed count. An operation in progress or a detached `HEAD` is refused.

   The script writes the index and worktree trees as `handoff-git.ts` does. Untracked links that point outside the worktree are left out and listed in `dropped`. It wraps the trees in commits with a fixed author, committer and date (`GIT_COMMITTER_DATE=1970-01-01T00:00:00Z`), so the same state always gives the same commits (measured). For a Claude worker, it measures the transcript to its last line break and hashes those bytes. It prints one `HandbackSnapshot` line.
4. **Fetch.** Run `git fetch --no-recurse-submodules --no-tags` in the laptop repository. Set `GIT_SSH_COMMAND` to this CLI's own `exec`, with its `--url` and `--socks`, and `GIT_SSH_VARIANT=simple`. Fetch `+refs/handback/*` into `refs/nexus/handback/<thread>/*`. Nothing in a checkout changes yet.
5. **Conversation.** For a Claude worker, copy `head -c <bytes> <file>` over exec into `<store>/projects/<slug of the landing dir>/<id>.jsonl.part`, check its size and SHA-256, and rename it. `<store>` comes from the Claude Code harness definition, which is `CLAUDE_CONFIG_DIR` or `~/.claude`. `<id>` is a UUID derived from the thread and the pylon session, so a rerun finds the same file. A forward-then-back round trip never overwrites the laptop's original session. Any other harness prints `conversation not carried: <label> handback is not built yet` and carries the checkout alone.
6. **Land.** First write `refs/nexus/handback/<thread>/landing`, a ref that marks a landing in progress. Then apply the branch rules:
   - A branch that does not exist is created at `head`.
   - A branch whose tip is an ancestor of `head` moves to `head`, but only when it is checked out nowhere, or only in the landing target.
   - A branch checked out in another laptop worktree is refused. The refusal names that worktree and `--branch NAME`.
   - A diverged branch is refused, and the refusal names `--branch NAME`.

   Before any file changes, refuse when a path that the worktree tree adds, and that `HEAD` does not track, already exists on the laptop, as an ignored `node_modules/` does. Then make the moves `applyScript` makes: `git checkout --force -B <branch> <head>`, `git read-tree --reset -u <worktree tree>`, `git clean -fdq`, which leaves ignored files alone, and `git read-tree <index tree>`. On a round-trip checkout, with the branch checked out there, a laptop at `M a`, `?? u` came out at `M a`, `A s`, `?? v`, the same as the pylon. The pylon's deletion landed, and an ignored `node_modules/` was kept (measured, local repro). Delete the `landing` ref last. With `--worktree DIR`, run `git worktree add --detach DIR <head>` first, then the same moves in `DIR`.
7. **Stop the thread.** `{"phase":"end"}` archives the thread and records a notice, `Handed back to <host>:<path>`. With `--keep`, `{"phase":"cancel"}` lifts the fence, and the worker relaunches with `--resume`.
8. **Resume.** When stdin and stdout are a terminal and no agent's `markEnv` is set, run `claude --resume <id> "<first prompt>"` in the landing dir. Otherwise print that command.

A refusal or failure after step 2 lifts the fence with `cancel` before the CLI exits, unless the landing ref exists. A crash leaves the fence up until its deadline or `nexus handback --cancel`.

The first prompt names the thread, the pylon path the work came from and that the path does not exist here, the landing dir, what came along, and what stayed behind. What stayed behind is the `dropped` links, ignored files, other pylon worktrees, submodule working trees, the pylon's services, ports and previews, and background processes.

### Rerun

Each step reads the state that exists and applies only the difference.

- A fenced thread is fenced again, which renews the deadline.
- The snapshot replaces its scratch, and the same pylon state gives the same commits, so the forced fetch is a no-op.
- A transcript already in place with the right hash is kept.
- With the `landing` ref present and `HEAD` at `head`, the landing redoes the two `read-tree` moves. Those moves converge from any point after the checkout.
- A target already at the fetched trees, with no `landing` ref, is left alone.
- An archived thread whose refs are under `refs/nexus/handback/<thread>/` skips to step 8. An archived thread with no refs is refused, and the refusal names `nexus unarchive`.

## Alternatives weighed

| Option | For | Against | Verdict |
| --- | --- | --- | --- |
| git fetch over the exec route (this plan) | git negotiates, so only missing objects cross. No new route. Measured working | the snapshot script is the CLI's, not the control plane's | chosen. Exec already runs any line for the owner, so the script grants nothing new |
| A new `WS /v1/threads/<t>/unseed` that mirrors the seed route | the control plane owns every script in the pylon, as the forward path chose | a second pack protocol, and a `^base` guess where git negotiates | rejected for v1 |
| Push the branch to origin and `git fetch origin` | no new code | no index, no worktree, no conversation, and WIP is published | rejected |
| A fence that gates `sendToWorker` and nothing else | a small control-plane change | turns start from task notifications and from sends already at the probe (measured) | rejected |
| No fence. Refuse while `working`, and check again after the fetch | no control-plane change | the same self-started turns strand work in an archived pylon | rejected |

## Pull requests in landing order

| # | Change | Check |
| --- | --- | --- |
| B1 | The `handing-back` state and the `handback` route with `begin`, `end` and `cancel`. Covers the send gate, the drain of `sending` rows, the stop of the session, no relaunch or resume while fenced, the pylon held up until the deadline, and the dashboard line. `HandoffView` gains `git` | Unit tests. A send in each of the five paths gets 409. A send in flight at begin is typed before `stopped`. A death while fenced is not resumed. Live, local stack: begin, wait for `stopped`, see no `claude` process, see the pylon still running after 11 minutes, cancel, and the worker relaunches |
| B2 | `nexus handback` for the checkout alone: steps 1 to 4, 6, 7 | Unit tests with a fake exec in `handoff-kit.ts`, including a crash after each step and a rerun. Live, local stack: a thread with an unpushed commit, a staged file, an unstaged file, an untracked file and a `node_modules` link lands with `git rev-parse HEAD`, `git diff --cached` and `git status` equal to the pylon's, and the laptop's `node_modules/` intact. A forward handoff followed by a handback lands in the original checkout |
| B3 | The Claude Code conversation: steps 5 and 8, the first prompt | Live, VM host: plant a made-up word in a thread's worker, hand the thread back, and the local `claude` answers with it |
| B4 | `docs/cli.md`, the `nexus` skill, the changelog | `src/docs.test.ts` |

## Decisions for the person

1. **The name.** `nexus handback <thread>` is recommended. The alternatives are `nexus handoff --from <thread>` and `nexus pull <thread>`. `handback` reads as the inverse and keeps `handoff`'s flags from meaning two things.
2. **The thread's fate.** Archive by default, and copy with `--keep`. Recommended. A move that leaves a live agent on the same branch invites two copies that diverge.
3. **Overwriting the round-trip checkout.** A checkout whose state equals what it handed off is overwritten without `--worktree`. Recommended, since nothing in it is newer than what the thread already has.
4. **Launching the agent.** In the foreground when interactive, and printed otherwise. Recommended.
5. **Scope.** v1 covers Claude Code conversations, plus the checkout of every worker. Recommended. Pi, Codex and Antigravity each need a reverse placement, and Codex needs its provider rewritten back.
6. **Stopping the session at begin.** The fence closes the worker's terminal. Recommended. It is the only measured way to stop self-started turns. The cost is that `--keep` and `cancel` relaunch the worker, which shows in its conversation as a resume.

## Out of scope

- Pi, Codex and Antigravity conversations.
- More than one pylon worktree in one handback.
- Submodule working trees and nested repositories. They are refused, not carried.
- Ignored files, links that point out of the worktree, services, previews and processes.
- Claude Code's `tool-results` and `subagents` folders, as in the forward direction.
- Threads with no worker, such as a reviewer with no session.

## Interrogation on 2026-12-17

Three adversaries tried to break the first draft. Their repros are under `/tmp/interrogate-handback/adv-1/`, `adv-2/` and `adv-3/`. Each finding below held when rerun and is folded in.

| # | Finding | Found by | Folded into |
| --- | --- | --- | --- |
| 1 | Claude Code starts turns on its own, and a send already at the probe is typed after the gate closes | 1, 2, 3 | step 2 drains and stops the session |
| 2 | An untracked `node_modules` link picks the worktree and replaces the laptop's ignored `node_modules/` | 1, 2, 3 | step 3 drops outward links, and step 6 refuses collisions |
| 3 | After a forward handoff, neither the checkout nor `--worktree` can land, and a fast-forward rewrites the checkout the person left | 1, 2, 3 | step 1's round-trip rule, step 6's branch rules, `--branch` |
| 4 | A branch checked out in another laptop worktree has no rule, and `update-ref` corrupts that worktree | 2 | step 6 refuses and names the worktree |
| 5 | A rerun's fetch is rejected as non-fast-forward | 2, 3 | fixed commit dates and a forced refspec |
| 6 | A crash between the two `read-tree` moves leaves a state that the rerun refuses | 1, 2 | the `landing` ref |
| 7 | The pylon pauses 10 minutes after the wake with an exec stream still open | 1, 2 | the fence holds the pylon |
| 8 | A submodule fails the fetch, and its commit, its edit and an untracked nested clone are lost | 3 | step 3 refuses them, and the fetch skips submodules |
| 9 | Errors from the pylon side never reach the person | 3 | `exec 2>&1` in the snapshot script |

Dropped after the rerun: a session ID derived from the byte count would change after a relaunch. The size stayed at 2,699,311 bytes across two boots. The ID now comes from the thread and the pylon session alone.
