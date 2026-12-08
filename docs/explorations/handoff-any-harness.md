# Handoff for any harness

This page plans how `nexus handoff` moves a session of any agent from a person's machine to a pylon, and what has to change so that Nexus treats every harness the same way when it does. It covers Claude Code, Antigravity, Pi and Codex, and a harness that exists only in `control.json`.

Written on 2026-12-06 against Nexus at `fb475e7e`, and revised on 2026-12-07. Nothing on this page is built. It is a plan of 11 pull requests in landing order, each with its own check. Execution starts when the person says so.

Three reviewers attacked the first draft and ran probes against the code and the agents. They found 8 faults, and all 8 held when rerun. This version folds in all 8, and [Interrogation on 2026-12-06](#interrogation-on-2026-12-06) says where each one landed.

The goal in one sentence: a person or their agent runs `nexus handoff` inside any agent session, and that agent continues in a pylon with its conversation, its branch and its uncommitted changes, and adding the next agent is one definition entry.

## What the code and the agents say today

Each claim is labelled. "Read" means read from the code at `fb475e7e` by a survey, with file and line in `interrogate/handoff/survey-main.md`. "Measured" means a prototype or a reviewer ran it on this laptop. The prototypes' commands and output are in `interrogate/handoff/pi.md`, `agy.md` and `codex.md`. "Inferred" means neither.

### Nexus

- **A handoff exists for Claude Code only, and it is not on main.** Branch `feat/handoff` at `db040dc4` sits on `6bd80656`. `git merge-tree origin/main feat/handoff` reports 17 conflicted files (measured). Main renamed `claude` to `worker` on the wire and in the registry after the branch was cut.
- **Workers are uniform above the probe.** One worker row, one state machine, one set of session events and one transcript cursor serve both drivers (read).
- **Two drivers reach a worker.** `terminal` is Claude Code, written in code. `acp` runs any agent's Agent Client Protocol server through `images/pylon/nexus-acp-bridge.mjs`, and a definition in `control.json` can use it with data only (read).
- **Antigravity is a worker. Pi and Codex are not.** Their definitions have no `worker`, no turn events and no transcript reader (read).
- **Nothing tells an ACP worker to load an existing conversation.** The bridge calls `session/load` only when its own state file already holds `agentSession` (read, `nexus-acp-bridge.mjs:243-250`).
- **A loaded conversation's earlier turns are not shown.** The bridge drops the replay that `session/load` sends, so a restart never appends the conversation twice (read).
- **The CLI knows the built-in definitions only.** `GET /v1/config` returns `{id, label, source}` per harness. No route serves a full definition (read).
- **A pylon and the local stack differ.** A pylon's user is `user`, with passwordless `sudo` and the home `/home/user` (read). The local stack's image has no `sudo`, and the Docker backend runs each command as root with the home `/root` (measured).
- **The branch moves the wrong conversation when agents nest.** Run from Pi inside Claude Code, the branch's finder returns the Claude Code session, since it reads `CLAUDE_CODE_SESSION_ID` first and refuses only `CODEX_THREAD_ID` (measured).

### The four agents

All measured on this laptop unless marked.

| | Claude Code 2.1.337 | Pi 1.8.0 and 1.5.0 | Codex 0.174.0 | Antigravity 1.5.25 |
| --- | --- | --- | --- | --- |
| A conversation is | one file, `projects/<slug>/<id>.jsonl` under `.claude` | one file, `agent/sessions/<slug>/<time>_<id>.jsonl` under `.pi` | one file, `sessions/Y/M/D/rollout-<time>-<id>.jsonl` under `.codex` | one file, `conversations/<id>.db` under `.gemini/antigravity-cli` |
| A variable moves that folder | `CLAUDE_CONFIG_DIR` | not checked | `CODEX_HOME` | none found |
| Format | append-only JSON lines | append-only JSON lines | append-only JSON lines | SQLite with a write-ahead log |
| A safe copy while it runs | the bytes up to the last line break | the same | the same | a SQLite backup. The `.db` alone loads with no history and reports success |
| What names the session to a command the agent runs | `CLAUDE_CODE_SESSION_ID` | `PI_SESSION_ID` | `CODEX_THREAD_ID` | `ANTIGRAVITY_CONVERSATION_ID` |
| Working directory after a resume | the one it is launched in | the one it started in. It refuses when that folder is missing | the one it started in. Commands fail when it is missing | the one it started in. Commands fail when it is missing |
| A symbolic link at that folder | not needed | works, and `pwd` prints the link's target | inferred to work | works, and `pwd` prints the link's target |
| Resumes in a fresh home from that one file | yes, renamed and cut during a tool call | yes, against a scripted model | yes | yes, a 50 MB conversation in 1.3 s |
| Can be a worker today | yes, `terminal` | no. It has `--mode rpc` and three third-party ACP adapters | no. `@agentclientprotocol/codex-acp` 2.13.0 exists | yes, `acp` |
| Extra obstacle | large tool outputs are files beside the transcript | laptop sessions name the provider `openai-codex`, and a pylon's login writes `openai` (inferred) | resume refuses a changed model provider. Rewriting two fields in the file fixes it | none |

Five facts shape the design.

- **Every agent stores a conversation as one file, named by its ID.** A definition can say where that file is.
- **Every agent names its session in an environment variable.** A definition can say which one. Variables of an outer agent reach an inner one, so more than one can be set at once (measured, Pi inside Claude Code).
- **Three of four agents resume in the folder they started in.** That folder is not always the checkout that is handed off. An agent started in the main checkout that works in a git worktree records the main checkout (measured with Pi). The person's repository has 21 worktrees.
- **An ACP server can say which folder a conversation recorded.** `session/list` over `agy acp` returns `{sessionId, cwd, title, updatedAt}` per conversation. It does so in a fresh home that holds only the copied `.db` and a placeholder token (measured).
- **A symbolic link at a recorded path satisfies an agent** with no change to its conversation file (measured for Pi and Antigravity).

## The target shape

### A session's variable and a conversation's files are fields of the definition

```ts
interface HarnessSession {
	// ...the fields it has today
	/** The variable its agent sets in the commands it runs, which holds the ID of the session that runs them. */
	sessionEnv?: string;
}

interface HarnessDefinition {
	// ...the fields it has today
	/** How a conversation of this harness is found on a person's machine and carried into a pylon. Without one, a handoff moves the checkout only. */
	conversation?: HarnessConversation;
}

interface HarnessConversation {
	/** The folder under the home that holds its files, and the variable that moves that folder on a person's machine when it has one. */
	store: { path: string; env?: string };
	/**
	 * The session's files, as paths under the store. `{id}` is the session's ID and `*` is one path segment.
	 * Each lands at the same path under the store in the pylon.
	 */
	files: readonly [ConversationFile, ...ConversationFile[]];
}

/** `lines` is carried up to its last line break. `sqlite` is carried as a backup taken through SQLite. */
interface ConversationFile { path: string; snapshot: "lines" | "sqlite" }
```

Every built-in names its `sessionEnv` from the start, whether or not its conversation can move yet. The four `conversation` entries, from the table above:

```ts
"claude-code": { store: { path: ".claude", env: "CLAUDE_CONFIG_DIR" },  files: [{ path: "projects/*/{id}.jsonl", snapshot: "lines" }] },
antigravity:   { store: { path: ".gemini/antigravity-cli" },             files: [{ path: "conversations/{id}.db", snapshot: "sqlite" }] },
pi:            { store: { path: ".pi" },                                 files: [{ path: "agent/sessions/*/*_{id}.jsonl", snapshot: "lines" }] },
codex:         { store: { path: ".codex", env: "CODEX_HOME" },           files: [{ path: "sessions/*/*/*/rollout-*-{id}.jsonl", snapshot: "lines" }] },
```

A definition in `control.json` takes both fields. It takes `conversation` only together with a `worker` and a `sessionEnv`. So a person's own agent hands off when its definition names a variable and a file, and it speaks ACP.

One built-in keeps code. Claude Code resumes in the folder it is launched in and by the file's name, so its file lands under the pylon checkout's folder, named by the session ID that Nexus picked. That placement stays a function keyed by `claude-code`, beside the `terminal` driver's other code. The branch has it already.

### The paths the agent used resolve in the pylon

Two folders matter, and they can differ.

- **The handoff folder** is the top of the checkout that `nexus handoff` runs in. It is the checkout that moves. The CLI knows it.
- **The recorded folder** is where the agent started, which is where three of four agents resume. Only the agent knows it.

The seed's script makes the pylon look like this:

1. A symbolic link at the handoff folder points to the pylon's checkout. With a worktree at `/home/ramtin/personal/nexus/.claude/worktrees/x` on the laptop, the pylon gets that path as a link to `/home/user/workspace/repo`.
2. For a conversation of an ACP worker, the script asks the agent for the recorded folder. A new bridge subcommand, `recorded`, runs the agent's ACP server, calls `session/list` and prints the `cwd` of the session the seed placed. When the agent lists no such session, the seed fails there, while the person's CLI is still attached to read why. The agent is signed in before it is asked, since a pylon granted one of the harness's sign-in grants runs the harness's login at boot, before it runs. For Antigravity the seed runs that same login again before it changes anything, so a failed login stops the seed with the login's own words. Antigravity answers `session/list` only once signed in, so its handoff is refused before a thread is made when its pylon would boot granted no `NEXUS_ANTIGRAVITY_TOKEN` (FIX5).
3. When the recorded folder does not resolve after step 1, the script makes it as an empty folder.

So the checkout is at its old path, and the folder the agent starts in exists. Paths under the checkout that the earlier conversation used still resolve. The first prompt names the checkout's path, and says so when the agent's starting folder is not the checkout.

The rules for making a path:

- The script makes it directly, and uses `sudo -n` only when that is refused. A pylon needs `sudo`. The local stack runs as root and has none.
- It makes nothing when the path already is what it should be, so a second run changes nothing.
- It fails the seed, with the reason, when the handoff folder exists and is not that link.
- It writes each conversation file under the home of the user that runs it, which is the user the agent runs as. That is `/home/user` in a pylon and `/root` on the local stack.

An agent whose ACP server does not offer `session/list` gets the link only. S0 asks each adapter.

The alternative is one rewrite function per agent. Pi needs its header's `cwd` changed. Antigravity needs paths changed inside protobuf blobs with their length prefixes, which worked on one small conversation and would break without notice when `agy` changes its format. A `control.json` harness could not hand off at all, since a rewrite is code.

### A worker resumes what the seed placed

The handoff says which session the files hold. Each driver uses it its own way, and this is the one place where the driver matters.

- **`terminal`.** The launch names the session and `history: "imported"`, and Claude Code starts with `--resume`. The branch has this.
- **`acp`.** The launch carries the agent's session ID. On a session's first start the bridge calls `session/load` with it and stores it as `agentSession`, as it stores one from `session/new`. The bridge still drops the replay, and it fails the start when the load replayed nothing, since that is how a conversation that did not arrive looks.

The Nexus conversation of a handed-off thread starts with one notice that says where the session came from. Its earlier turns stay in the agent's own history and are not counted as this thread's usage. That is what the branch does for Claude Code, and it holds for every harness.

### The CLI asks the control plane what a harness is

`GET /v1/harnesses` returns each definition's ID, label, whether it can be a worker, its `sessionEnv` and its `conversation`. The CLI reads built-ins and `control.json` harnesses from that one answer, so the two sides cannot disagree.

Finding the session, in order:

1. `--harness H` names the agent. `--session ID` names the session, and without it H's variable does.
2. With no `--harness`, the CLI looks at every definition's `sessionEnv`. Exactly one set names the harness and the session.
3. Several set is a refusal that lists them and names `--harness`. None set is a refusal that names `--harness` and `--session`.

A harness that is found and has no `conversation` is a refusal too. It says that this agent's conversation cannot move, and that `--agent A --message M` moves the checkout.

The branch's rule "the newest transcript of this folder" goes, and so does its refusal by `CODEX_THREAD_ID`, which rule 3 covers for every agent that names a variable.

One case stays wrong. An agent that no definition names a variable for, run from inside a known agent, looks like that known agent. Nexus cannot tell them apart without reading the process tree, which a sandbox hides.

### What a person types

```
nexus handoff [--harness H] [--session ID] [--agent A] [--message M | --message-file PATH|-] [--project P] [--title T] [--model ID] [--node N|auto] [--new]
```

- `nexus handoff` inside an agent moves that agent's conversation, and the same harness is the thread's worker.
- `--agent A` names another worker. The conversation stays behind, the checkout moves, and `--message` is required as the worker's first prompt. This also serves a harness whose definition has no `conversation`.

### Pi and Codex become workers through ACP

A handed-off session needs a worker to continue it. Pi and Codex get one the way a stranger's agent would: a `worker` with the `acp` driver. If a built-in needed a driver of its own, so would every agent a person adds.

The prototype that would have chosen each agent's adapter did not run. It installs third-party packages and runs them with the person's logins, and the session's permission check refused it. S0 is that prototype, and it waits for the person's go.

### Shapes rejected

- **One handoff module per harness, in code.** Each new agent would need code in the CLI, the control plane and the probe, and a `control.json` harness could never hand off.
- **A rewrite of each conversation's paths.** See above.
- **A link at the recorded folder that points to the checkout.** The agent would start inside the checkout. But a worktree inside the recorded folder could then not resolve, and those are the paths the agent used. An agent started in the home folder would see the checkout as its home.
- **The recorded folder read on the laptop.** Each agent stores it differently, and Antigravity stores it inside protobuf. The agent's own ACP server already answers the question in the pylon.
- **The process tree, to tell a nested agent.** It needs `/proc` or `ps` on each system, and Antigravity's sandbox runs commands in a process namespace of their own.
- **A neutral transcript carried into a fresh session of any agent.** The agent would get a text summary, not its conversation. `--agent A --message M` covers a move to another agent with the person's own words.
- **A third driver for Pi over `--mode rpc`.** It would be a second transport beside ACP with the same job. If no ACP adapter is good enough, Nexus owns a thin one that speaks ACP to the bridge and RPC to Pi, and the driver set stays at two.
- **Claude Code over ACP.** `@agentclientprotocol/claude-agent-acp` exists. The person ruled this out on 2026-12-05, since asks, images and the usage-limit resume come from the `terminal` driver. It stays out. Nothing here depends on the driver except the resume step.

## Definition of done

Each line is a check that can fail.

- **Any built-in.** On a VM host, a fact planted in a laptop session of Claude Code, of Antigravity and of Pi is recalled by that thread's worker after `nexus handoff`, and `git status` and `git rev-parse HEAD` in the pylon equal the laptop's.
- **A worktree.** The same for an Antigravity session that started in the main checkout and ran `nexus handoff` in a worktree inside it. The worker's next command lists a file that only the worktree holds.
- **A custom harness.** On the local stack, an agent defined only in the stack's `control.json` hands off a session and answers with a word that the session holds and the question does not. `git diff --stat` on the repository is empty.
- **One entry.** `git diff --stat` of A1 lists `src/protocol/harnesses.ts` with one entry added, docs, snapshots and the run's record.
- **No wrong session.** `nexus handoff` run by Pi inside Claude Code refuses and moves nothing, at every point of the landing order from L1 on. The same with two definitions' variables set by hand.
- **No literal.** `rg -n '"claude-code"' src/cli/handoff*.ts src/cli/commands/handoff.ts src/contract/handoff.ts` prints nothing.

## Landing order and dependencies

"Person" marks a pull request that changes what a user types or sees, or that the merge policy holds. It waits for the person's review before it merges.

| ID | Change | Depends on | Person |
| --- | --- | --- | --- |
| S0 | Spike: Pi and Codex over ACP, with an imported session | none | yes |
| L1 | The Claude Code handoff lands on main | none | yes |
| L2 | Definitions carry `sessionEnv` and `conversation`, and the control plane serves definitions | none | yes |
| L3 | The handoff names any harness on the wire and in the CLI | L1, L2 | yes |
| L4 | The handoff folder resolves in the pylon | L3 | |
| L5 | An ACP worker loads an imported session in the folder it recorded | L4 | |
| A1 | Antigravity hands off | L5 | yes |
| P1 | Pi is a worker | S0 | yes |
| P2 | Pi hands off | P1, L5 | yes |
| C1 | Codex is a worker | S0 | yes |
| C2 | Codex hands off | C1, L5 | yes |

S0, L1 and L2 branch from trunk. L1 and L2 both edit `docs/cli.md`, so expect one rebase. L4 and L5 each extend the seed's script that L3 rewrites, so they land in that order. P1 and C1 are independent of the L series and of each other. A1 is the first point at which the person's stated case, an Antigravity session moved to a pylon, works.

`src/control/api/` carries the `reserved-path:auth` hold, so L1, L2 and L3 hold for the person whatever else is true. L1 adds a registry migration, which cannot be rolled back past.

### Rigs

The local stack is the one `.claude/skills/verify-nexus` starts, with Docker pylons and the fake ACP agent. Its pylons run every command as root, with the home `/root` and no `sudo`. The VM host is the person's install with real logins. A Docker pylon gets no secrets, so every check that needs a real agent runs on the VM host and needs a deploy, which waits for the person.

## Phase 0: the unknown

### S0: Pi and Codex over ACP, with an imported session

- [ ] Depends on: the person's go, given on 2026-12-07 for a run in a VM pylon. It installs npm packages from third parties into a scratch prefix in the pylon and runs them with the pylon's own Pi and Codex sign-in, which is the held ChatGPT login's placeholder. No login of the person's enters the pylon, and the laptop's expired Pi login does not matter.
- [ ] Files: `interrogate/handoff/acp-adapters/`, new, with probes, recorded logs and a `README.md`. Nothing under `src/`. Start from the probes in `interrogate/acp-worker/`.
- [ ] Change: for `pi-acp` 0.0.35, `@geohar/pi-acp` 0.5.0 and `@agentclientprotocol/codex-acp` 2.13.0, run [the bridge's rules](https://github.com/ramtinJ95/nexus/blob/5d4d63bf2685ddcda05e5599b1f34db2bd12f0b3/docs/explorations/plug-and-play.md#what-the-bridge-must-do-from-what-agy-does): a tool turn, a cancel, two overlapping prompts, a kill and a load, and a model set. Then the handoff's own questions. Plant a fact with the agent's own CLI, copy its session file into a scratch home with a link at the old path, and resume it through the adapter. Call `session/list` in that home.
- [ ] Result: the README says, per agent, which session ID `session/load` takes for a file the adapter did not create, what state of the adapter's own must exist, whether `session/list` returns that session with its `cwd`, whether the bridge's rules hold, and what the adapter needs installed. It ends with one verdict per agent: the adapter as it is, or a thin adapter of Nexus's own over `pi --mode rpc` or `codex app-server`.
- [ ] Unit: none. A spike has no unit.
- [ ] Live: a VM pylon. It passes when each verdict rests on a recalled fact or a recorded refusal.
- [ ] Perf: record `initialize` latency and the time to the first reply chunk beside Antigravity's 154 ms and 4.5 s. A spike records and does not fail on a number.
- [ ] If it fails for an agent: that agent's two pull requests stop, and the README goes to the person. The L series and A1 do not depend on it.

## Phase L: the handoff, for any harness

### L1: the Claude Code handoff lands on main

- [ ] Depends on: nothing.
- [ ] Files: the branch's files, rebased. `src/control/handoff.ts`, `src/contract/handoff.ts`, `src/cli/commands/handoff.ts`, `src/cli/handoff-git.ts`, `src/cli/handoff-session.ts`, `src/control/api/server.ts`, `src/control/schema.ts`, `src/control/claude-worker.ts`, `src/control/claude-launch.ts`, `src/control/threads.ts`, `src/contract/threads-parse.ts`, `docs/cli.md`, `docs/data-model.md`, `.claude/skills/verify-nexus/scripts/handoff-check`.
- [ ] Change: the branch as built, on main's names. The `handoff` column is added to `workers` in `arcMigrations`, after the rename. The CLI reads `.worker`. The start rule takes `agent: "claude-code"` with the handoff.
- [ ] Change, one addition: the finder refuses when `PI_SESSION_ID` or `ANTIGRAVITY_CONVERSATION_ID` is set, as it refuses `CODEX_THREAD_ID`. Without it, main would move a Claude Code conversation for a Pi session until L3 lands. L3 deletes all three.
- [ ] Result: `nexus handoff` inside Claude Code moves the session to a pylon.
- [ ] Unit: `npm run typecheck` and `npm test`. The branch's tests pass unchanged except for names. An upgrade test from the schema before the migration. The finder refuses with each of the three variables set beside `CLAUDE_CODE_SESSION_ID`.
- [ ] Live, local stack: `handoff-check` exits 0. The pylon's branch, commit, index, status and file contents equal the laptop's, and the transcript is byte-identical.
- [ ] Live, VM host: plant a fact in a Claude Code session on the laptop and run `nexus handoff`. It passes when the thread's worker answers with the fact. This is the step the branch never proved in a pylon. On the laptop, Claude Code 2.1.337 resumed a copied, renamed and cut transcript (measured).
- [ ] Perf: wall time of `nexus handoff` to "session started" for a 5 MB transcript and a 50 MB pack on the VM host. This run sets the baseline.

### L2: definitions carry `sessionEnv` and `conversation`, and the control plane serves definitions

- [ ] Depends on: nothing.
- [ ] Files: `src/protocol/harnesses.ts`, `src/protocol/agent-kinds.ts`, `src/contract/config.ts` or a new `src/contract/harnesses.ts`, `src/control/api/config-routes.ts`, `src/control/api/auth-matrix.txt`, `src/cli/commands/config.ts`, `docs/cli.md`, `deploy/README.md`.
- [ ] Change: `HarnessSession` gains `sessionEnv`, and all four built-ins name theirs. `HarnessDefinition` gains `conversation`, and Claude Code gets its entry, which L3 needs. The `control.json` schema takes both. It refuses a `conversation` with no `worker` or no `sessionEnv`, and a path that is absolute, holds `..`, or lacks `{id}`. `GET /v1/harnesses` returns each definition's ID, label, whether it has a worker, its `sessionEnv` and its `conversation`.
- [ ] Result: `nexus config show` lists which harnesses can hand off a conversation. Nothing else a user can see.
- [ ] Unit: the schema's refusals. The route's answer for a built-in and for a `control.json` harness. The launch-plan snapshots are unchanged.
- [ ] Live, local stack: with a harness defined in the stack's `control.json`, `nexus config show` prints its `conversation`.
- [ ] Perf: none.

### L3: the handoff names any harness on the wire and in the CLI

- [ ] Depends on: L1, L2.
- [ ] Files: `src/contract/handoff.ts`, `src/cli/handoff-session.ts`, `src/cli/commands/handoff.ts`, `src/control/handoff.ts`, `src/control/api/server.ts`, `src/contract/threads-parse.ts`, `src/control/threads.ts`, `src/control/claude-worker.ts`, `src/version.ts`, `docs/cli.md`.
- [ ] Change, CLI: the session is found by the three rules above, from the definitions that `GET /v1/harnesses` returns. The store is the folder its `env` names when that variable is set, and its `path` under the home otherwise. Each file is located by its pattern and copied by its `snapshot`. A `sqlite` copy is a backup through `node:sqlite`, written to a temporary file. `--harness` and `--agent` are new. The newest-transcript rule and the three refusals by variable are deleted.
- [ ] Change, wire: a handoff's `conversation` is optional and is `{ harness, session, files: [{ path }] }`, each path under the store. The control plane refuses a `path` that does not match the definition's pattern for that session, and a `harness` that is not the start's `agent`. The seed names each file's bytes when it opens, as `?transcript=N` does today. The script takes each file's destination and bytes as arguments of their own and writes each beside its place until all have come whole.
- [ ] Change, control plane: a file's destination is its path under the store, under the home of the user the script runs as, except where a built-in's function places it, which Claude Code's does. Every message that says "Claude Code" takes the definition's label. The request ID that makes a rerun find its thread includes the harness.
- [ ] Change, checkout only: a handoff with no `conversation` seeds the checkout, and the worker starts fresh on `--message`.
- [ ] Result: `nexus handoff` works as in L1 for Claude Code, with `CLAUDE_CONFIG_DIR` set or not. `nexus handoff --agent antigravity --message M` moves the checkout to an Antigravity worker.
- [ ] Unit: the three rules, with one variable set, two set and none. A found harness with no `conversation` refuses and names `--agent`. A store moved by its variable is searched there and not under the home. A `lines` copy ends at a line break. A `sqlite` copy of a database whose rows are only in its write-ahead log holds them. The start refuses a path outside the pattern. The script applied twice gives the same state.
- [ ] Live, local stack: `handoff-check` passes for Claude Code, which sets `CLAUDE_CONFIG_DIR`. A checkout-only handoff to the fake ACP agent starts it on the message, with the pylon's checkout equal to the laptop's.
- [ ] Live, this laptop: start Pi from a Claude Code session and have it run `nexus handoff`. It passes when the command refuses, lists both agents and starts no thread.
- [ ] Perf: the L1 number again. It fails above 10% over L1.

### L4: the handoff folder resolves in the pylon

- [ ] Depends on: L3, which rewrites the script this edits.
- [ ] Files: `src/control/handoff.ts`, `src/contract/handoff.ts`, `docs/cli.md`.
- [ ] Change: after the checkout is applied, the script makes the link at the handoff folder, by the rules in [The paths the agent used resolve in the pylon](#the-paths-the-agent-used-resolve-in-the-pylon). The start refuses a `from.path` that is not absolute and normal. The first prompt says that paths under the old checkout still resolve and names the checkout's own path.
- [ ] Result: `cd <handoff folder>` works in a handed-off pylon.
- [ ] Unit: the script against a scratch repository, with every path under a temporary folder, so it needs no `sudo`. The link is made, a second run changes nothing, an existing folder at the path fails the seed with its reason, and a `from.path` equal to the checkout makes nothing. With a stub `sudo` on `PATH`, a refused `mkdir` goes through it.
- [ ] Live, local stack: after a handoff, `nexus exec <thread> -- git -C <handoff folder> status` prints the laptop's status. Pause and wake the pylon, and the link is still there. The stack has no `sudo`, so this also shows the direct path.
- [ ] Live, VM host: the same `git -C` line, which shows the `sudo -n` path. It runs with A1's deploy.
- [ ] Perf: none.
- [ ] Known gap: a tool that compares a path with its resolved form may treat the two as different folders. Each agent's own pull request checks it for that agent.

### L5: an ACP worker loads an imported session in the folder it recorded

- [ ] Depends on: L4.
- [ ] Files: `images/pylon/nexus-acp-bridge.mjs`, `src/control/handoff.ts`, `src/probe/guest/acp-driver.ts`, `src/protocol/commands.ts`, `src/control/claude-launch.ts`, `src/control/loop.ts`, `src/test-support/fake-acp-agent.mjs`, `.claude/skills/verify-nexus/`, `src/contracts.snapshot.json`.
- [ ] Change, bridge: a new subcommand, `recorded <agent session> -- <argv>`, runs the agent's ACP server, and prints the `cwd` that `session/list` gives for that session. It prints nothing when the agent does not offer `session/list`, and fails when the agent lists no such session. `send` takes `--load <agent session>`. On a session's first start, with no `agentSession` in its state, the bridge calls `session/load` with it, counts the updates it drops, and fails the start when the count is zero. Then it stores `agentSession`. A later start ignores `--load`.
- [ ] Change, seed: for a conversation of an ACP worker, the script runs `recorded` after it places the files, and makes the recorded folder when it does not resolve. The first prompt says so when that folder is not the checkout.
- [ ] Change, control plane: the ACP launch of a worker with a handoff's conversation waits for the seed, sends `--load`, and writes the notice that the terminal path writes.
- [ ] Change, fake agent: it already keeps each session in a file under its home. It gains `session/list`, which gives each session's `cwd`, and it answers the prompt `recall` with the first prompt of the session it loaded.
- [ ] Result: a harness with the `acp` driver and a `conversation` hands off, built-in or not, from a worktree or not.
- [ ] Unit: a load that replays writes no entry and reports no turn. A load that replays nothing fails the start and names the session. A restart after an import loads the same session and adds no entry. A repeated launch request sends nothing. `recorded` prints the folder, prints nothing without `session/list`, and fails for a session the agent does not list.
- [ ] Live, local stack: define the fake agent in the stack's `control.json` only, with a `conversation`. Create one of its sessions on the host with a first prompt that holds a made-up word, from a folder that is not the checkout. Run `nexus handoff --harness <id> --session <id>` in a worktree, and send the thread `recall`. It passes when the reply holds the word, the recorded folder exists in the pylon, `nexus conversation` starts with the notice, and the repository's diff is empty. This is the definition of done's custom-harness line.
- [ ] Perf: the time from the seed's end to the first turn's start, 10 runs, against a fresh ACP start on trunk. It fails above 2 s over trunk's median.

## Phase A: Antigravity

### A1: Antigravity hands off

- [ ] Depends on: L5.
- [ ] Files: `src/protocol/harnesses.ts` for the one `conversation` entry, `docs/cli.md`, `docs/data-model.md`, snapshots, and a record under `docs/verification/`.
- [ ] Change: the entry from [the four entries](#a-sessions-variable-and-a-conversations-files-are-fields-of-the-definition). Anything else this pull request has to add is a fault in the design, and its description says so.
- [ ] Result: `nexus handoff` inside `agy` moves the conversation.
- [ ] Unit: `npm test`. `git diff --stat` lists only the files above.
- [ ] Live, VM host: in a repository on the laptop, add a file that is not committed, plant a fact in an `agy` conversation, and run `nexus handoff` from inside it. It passes when the worker answers with the fact, its next command lists that file, and `git -C <handoff folder> status` in the pylon equals the laptop's.
- [ ] Live, a worktree: start `agy` in the main checkout, make a worktree inside it with a file of its own, and run `nexus handoff` in the worktree. It passes when the worker answers with the fact and lists that file by the path it used on the laptop.
- [ ] Live, the copy: run the handoff during a turn. It passes when the loaded conversation holds the turns before it.
- [ ] Live, the terminal: `nexus exec <thread> -- antigravity --conversation <id>` opens the conversation. Record whether it asks to trust the folder. If it does, the boot login adds the folder to `trustedWorkspaces`.
- [ ] Live, the sandbox: run `nexus handoff` from the `agy` terminal in its Auto mode, where commands have no network. Record what the person sees. `docs/cli.md` says to run it with the sandbox off, or from a plain shell with `--harness antigravity --session ID`.
- [ ] Perf: the L1 measure for a 50 MB conversation, which is this laptop's largest. Record it.

## Phase P: Pi

### P1: Pi is a worker

- [ ] Depends on: S0.
- [ ] Files: `src/protocol/harnesses.ts`, `images/pylon/pins.json` and `src/protocol/images.ts` for the adapter's pin, or `images/pylon/` for an adapter of Nexus's own, `src/control/agent-usage.py`, `docs/cli.md`, `docs/data-model.md`, snapshots.
- [ ] Change: Pi's definition gains `worker: { driver: "acp", argv }` with the adapter S0 chose, and `models.family`. Usage is counted once, from the bridge's `usage` entries or from Pi's own file, not both.
- [ ] Result: `nexus start --agent pi --message M` runs a Pi worker, and a reviewer seat can name Pi.
- [ ] Unit: `npm test`. The fake agent's tests pass with no edit, since the bridge does not change.
- [ ] Live, VM host: start a Pi worker, message it twice in a row, interrupt it, pause and wake the pylon, and message it again. It passes when each turn ends, the conversation shows each prompt and reply once, and `nexus show` counts its tokens once.
- [ ] Perf: the time from start to the first turn's end beside Antigravity's on the same host. It fails above twice Antigravity's.

### P2: Pi hands off

- [ ] Depends on: P1, L5.
- [ ] Files: `src/protocol/harnesses.ts` for the `conversation` entry, `src/control/usage-counter.ts`, docs, snapshots, a record under `docs/verification/`.
- [ ] Change: the entry, with whatever S0 found the adapter needs to load a file it did not create. Pi's usage reader starts after the imported bytes, as Claude Code's does, since Pi's parser reads that same file.
- [ ] Result: `nexus handoff` inside Pi moves the conversation.
- [ ] Unit: the usage cursor of an imported file starts at its end.
- [ ] Live, VM host: as A1's first and second boxes, with Pi. Then check the provider. A laptop session names `openai-codex` and the pylon's login writes `openai`. It passes when the first turn runs on a model. If it does not, the boot login writes the entry Pi asks for.
- [ ] Perf: none beyond L1's.

## Phase C: Codex

Codex is not in the person's request. It is here because it is the fourth built-in, and a plan that left it out would leave one agent that Nexus treats differently.

### C1: Codex is a worker

- [ ] Depends on: S0.
- [ ] Files: as P1, for Codex. `@agentclientprotocol/codex-acp` depends on `@openai/codex` `^0.172.0`, and the image pins Codex by two tarballs, so the pull request says which Codex the adapter runs.
- [ ] Change, result, unit, live and perf: as P1, for Codex.

### C2: Codex hands off

- [ ] Depends on: C1, L5.
- [ ] Files: as P2, for Codex, and `src/probe/guest/launchers.ts` if the provider changes.
- [ ] Change: the `conversation` entry. Codex refuses to resume a session under another model provider, and the laptop records `openai` where a pylon runs `nexus-chatgpt`. S0's README says which of two fixes holds through the adapter. One is a function keyed by `codex` that rewrites the two provider fields as the file lands. The other is a pylon whose provider is named `openai`.
- [ ] Result: `nexus handoff` inside Codex moves the conversation.
- [ ] Live, VM host: as A1's first and second boxes, with Codex.

## Decisions for the person

Each has a recommendation. None blocks L1.

1. **S0 runs third-party adapters.** Decided on 2026-12-07: yes, in a VM pylon, with the pylon's own sign-in.
2. **Claude Code stays on the `terminal` driver.** Recommended: yes, as you decided on 2026-12-05.
3. **The newest-transcript rule goes.** Outside an agent, a person names `--harness` and `--session`. Recommended: yes.
4. **An agent that started outside the handed-off checkout resumes in an empty folder.** The checkout is at its old path below or beside it, and the first prompt says so. The other choice starts the agent inside the checkout and breaks the worktree's old paths. Recommended: the empty folder. This is the case you hit when an agent starts in the main checkout and works in a worktree.
5. **A handed-off thread shows one notice, not the earlier turns.** Recommended: yes for now. Showing them means the bridge writes a load's replay as entries, which is a change of its own.
6. **Codex is in this plan.** Recommended: yes, last.
7. **The link is made for every handoff.** Recommended: yes. The cost is that the pylon holds a link named after your laptop's path, user name included.

## Out of scope

- A handoff from a pylon back to a laptop.
- A conversation moved from one agent to another agent.
- Claude Code's saved tool outputs. When a tool's output is large, Claude Code keeps it in `projects/<slug>/<id>/tool-results/` and shows the model a 2 KB preview. Those files are not carried, so the agent runs the command again. On this laptop 14 of 72 transcripts point at 21 such files (measured).
- A path in the earlier conversation that is outside the handed-off checkout.
- A link for Claude Code's own starting folder. It resumes in the folder it is launched in.
- An agent that names no session variable, run from inside an agent that does.
- Antigravity's `brain/<id>/` folder and its title file. A conversation loads without them (measured).
- A terminal session of Antigravity that resumes after a wake. `--conversation <id>` exists, and the definition could name it.
- The seal before a settle's last usage read, which covers Claude Code's and Pi's folders and not `~/.nexus/workers` (read, `src/control/agent-seal.py:20`).

## Interrogation on 2026-12-06

Three reviewers each tried to break the first draft. Their reports are `interrogate/handoff/interrogation-adv-1.md`, `-adv-2.md` and `-adv-3.md`, and their probes are under `/tmp/interrogate-handoff/`. All 8 findings held when rerun and are folded in. `interrogate/handoff/list-probe.mjs` is the probe that measured `session/list`.

| # | Finding | Folded into |
| --- | --- | --- |
| 1 | The link went at the handoff folder, and an agent resumes in the folder it started in, which a worktree makes different | The paths the agent used resolve in the pylon, L5, A1, decision 4 |
| 2 | An agent with no entry, run inside Claude Code, moved the Claude Code conversation, and the branch does the same | `sessionEnv` on every definition, the three rules, L1's addition, L3 |
| 3 | The local stack has no `sudo`, runs as root and has the home `/root` | The rules for making a path, Rigs, L3, L4 |
| 4 | The file rule under the home lost a session under `CLAUDE_CONFIG_DIR`, which `handoff-check` sets | `conversation.store`, L3 |
| 5 | A check asked for `pwd` to print the laptop's path, and it prints the link's target | A1, P2, C2 |
| 6 | The fake agent echoes its prompt, so it could not show a recalled conversation | L5 |
| 7 | "One entry" named a pull request that added no entry | L2, A1, Definition of done |
| 8 | "Every absolute path still resolves" was false for Claude Code's saved tool outputs | The paths the agent used resolve in the pylon, Out of scope |

## What this page could not check

- Whether any ACP adapter for Pi or Codex holds the bridge's rules, loads a file it did not create, or lists sessions with their folders. S0.
- Whether a real Claude Code resumes in a real pylon. L1's VM host box.
- Whether Pi recalls a conversation on a real model. Every Pi turn ran against a scripted model, since the laptop's Pi login is expired.
- Whether Antigravity works well when it resumes in an empty folder with the checkout below or beside it. The link at the recorded folder was measured. This layout was not.
- Whether a link satisfies Codex. It was measured for Pi and Antigravity.
- Whether the Docker backend gives the bridge's agent the home `/root`. A reviewer ran the stack's image by hand, not the stack.
- Whether Antigravity or Pi asks to trust a linked folder when opened in a terminal.
- What `nexus handoff` does from `agy`'s Auto mode sandbox.
- What Google's side does when two machines continue one conversation ID. Both continued without an error on one laptop.
- Whether a Codex session resumes under another ChatGPT account.
- Which pull requests the merge policy holds, beyond the `src/control/api/` hold.
- Every perf baseline. None is measured yet.
- This revision has not been attacked. The reviewers saw the first draft only.
