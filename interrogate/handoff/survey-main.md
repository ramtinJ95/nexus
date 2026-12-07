# Survey: how Nexus runs a worker today, and what `nexus handoff` would sit on

Goal of the run: any agent session moves from a laptop to a pylon with `nexus handoff`, and Nexus runs every harness through one contract. This file reports what the code does now. It proposes no design.

Sources. `M:` is `/tmp/nexus-main-ro` (origin/main `fb475e7e`). `H:` is the feat/handoff worktree (`db040dc4`, base `6bd80656`). Labels: **read** means I read it in that file at that line. **inferred** means I put two read facts together, or reasoned from them, without running anything. Nothing was run but `rg`, `git diff`, `git log` and `git merge-tree`.

---

## A. Worker lifecycle per driver

### Shared part (both drivers)

| Step | Where | Label |
|---|---|---|
| Start request: `claude` is the first prompt, `agent` the harness (absent means Claude Code) | M:src/control/start-request.ts:14-17 | read |
| `--agent X --message M` is turned into `claude: M` by a transform | M:src/contract/threads-parse.ts (`withAgent`, `startSchema = ... .transform(withAgent)`) | read |
| Harness must have `worker` in its definition, else refused | M:src/control/threads.ts:60-66, `notWorker` M:src/protocol/harnesses.ts:180-184 | read |
| Non-Claude first prompt must pass `claudeTextProblem` | M:src/control/threads.ts:93-95 | read |
| Worker row inserted, state `pending`, `session` null, model null for non-Claude without one | M:src/control/thread-store.ts:853-854, `addWorker` M:src/control/claude-worker.ts:214-216 | read |
| State machine `pending -> starting -> started/stalled/failed` | M:src/control/claude-worker.ts:19-33, `moveClaudeWorker` 263-277 | read |
| **Nexus session ID** picked by the control plane with `randomUUID()` when the launch step runs, and stored in `workers.session` by the move to `starting` | M:src/control/claude-launch.ts:69-71, M:src/control/claude-worker.ts:267-268 | read |
| Driver chosen from the definitions the pylon's boot carried | `workerDriver` M:src/control/claude-launch.ts:30-34 | read |
| Launch retried under the same session across a probe loss | `launchClaude` M:src/control/claude-launch.ts:107-118 | read |

### `terminal` driver (Claude Code only)

| Step | Function, file:line | Label |
|---|---|---|
| Spawn job may carry `initialSession`, built only for a `terminal` worker, and its `harness` is the literal `"claude-code"` | M:src/control/loop.ts:267-277 (skip non-terminal at 273), schema M:src/protocol/jobs.ts:177-183 (`z.literal("claude-code")`) | read |
| Probe starts that launch beside the boot | `createInitialLaunches` M:src/probe/run.ts:32-54, called at run.ts:91 | read |
| Otherwise the control plane sends `open-session` with `harness: "claude-code"`, `resume: session`, `prompt`, model | M:src/control/claude-launch.ts:89-91 | read |
| `open-session` with a prompt and a launcher with `hooks` goes to `promptedLaunch` | `openSession` M:src/probe/guest/sessions.ts:123-129 | read |
| Session naming: launcher `resume` slot runs `claudeResume`, which checks `~/.claude/projects/*/<id>.jsonl`; present gives `--resume <id>` and `hasHistory: true`, absent gives `--session-id <id>` | M:src/probe/guest/launchers.ts:325-333 | read |
| A prompted launch refuses `hasHistory` ("already has a transcript") | M:src/probe/guest/sessions.ts:300-301 | read |
| First prompt is the last command-line argument (or a pointer to a file when long) | `inlinePrompt` M:src/probe/guest/sessions.ts:304, 318-323 | read |
| First-prompt receipt: `--settings` hooks add `UserPromptSubmit` that touches `~/.nexus/claude-launches/<id>/submitted`; launch waits up to 30 s for it | launcher `hooks` M:src/probe/guest/launchers.ts:274; `awaitSubmission` M:src/probe/guest/sessions.ts:340-349 | read |
| Seed before start (`~/.claude.json` onboarding and trust, `~/.claude/settings.json` model and effort) | `seedClaude`/`seedClaudeState` M:src/probe/guest/launchers.ts:335-418 | read |
| Terminal labelled with `claude.session_id` by the `SessionStart` hook | `labelClaudeSession` M:src/probe/guest/launchers.ts:263 | read |
| Send: `sendToClaude` finds a live terminal running `"claude-code"` session, resumes it (in place or new terminal) if none, types with `terminal.send` | M:src/probe/guest/sessions.ts:413-444, `resumeOf` 462-467, `resumeClaude` 473-482 | read |
| Interrupt: Esc via `terminal.keys`, only while working | `interruptClaude` M:src/probe/guest/sessions.ts:500-511 | read |
| Probe-side mapping | `terminal = { send: sendToClaude, interrupt: interruptClaude }` M:src/probe/run.ts:247 | read |
| Turn start/end: Claude hooks `UserPromptSubmit`, `PostToolUse`, `Stop`, `StopFailure`, `Notification`, `SessionEnd`, written into `~/.claude/settings.json` at image build, run `nexus-claude-hook` which enqueues `session.*` events to the outbox with Claude's own `session_id` | M:images/pylon/agent-setup/install.ts:97-118; M:images/pylon/nexus-claude-hook.mjs:17-43 | read |
| Control plane applies events | `reportSession` M:src/control/thread-store.ts:748-821; worker turn columns M:src/control/claude-worker.ts:225-247 | read |
| Conversation read: `readTranscript` over a raw pipe, `onClaudeTranscript` globs `~/.claude/projects/*/<session>.jsonl`; cursor `{offset, skipping, before}` stored in `worker_transcripts`, entries in `worker_entries` | M:src/control/claude-conversation.ts:138-178; M:src/control/claude-transcript.ts:54-59, 108-126; M:src/guest-contract.ts (`onClaudeTranscript`); `appendClaudeRead` M:src/control/claude-worker.ts:319-353 | read |
| Reads are triggered by session events, by a watch, and every 2 s while a watched turn runs | M:src/control/claude-conversation.ts:121-136, 230-238 | read |
| Usage: `agent-usage.py` parses every `*.jsonl` under `~/.claude/projects` (assistant `message.usage`), from per-file cursors | M:src/control/agent-usage.ts:25, 46-53; M:src/control/agent-usage.py (claude parser, loop at 120) | read |
| Asks: after a read reaches the end, `nexus-claude-hook asks` is run through the probe | `pullAsks` M:src/control/claude-conversation.ts:175, 187-206 | read |
| Resume after a pylon wake: the pause records terminal sessions, the wake relaunches them (`--resume`) under the session lock; a send that finds none resumes it | `recordSessions`/`relaunchSessions` M:src/probe/guest/sessions.ts:577, 618-700; M:src/probe/guest/session-wake.ts:21-31, 53-57 | read |
| Resume after a probe restart: launch resent under the same session; `promptedLaunch` finds the earlier terminal by `launchName` and waits for its receipt; the probe's in-memory send record is lost, so `send-worker-outcome` answers `unknown` | M:src/control/claude-launch.ts:100-118; M:src/probe/guest/sessions.ts:284-298; M:src/probe/commands-route.ts:11-15; M:src/probe/run.ts:236-244 | read |

### `acp` driver (Antigravity, and any control.json worker)

| Step | Function, file:line | Label |
|---|---|---|
| No `initialSession`; the first launch is a `send-worker` with `requestId: launch:<session>` | M:src/control/loop.ts:272-273; M:src/control/claude-launch.ts:89-90 | read |
| Probe: `driverOf` builds `acpDriver(worker.argv)` | M:src/probe/run.ts:250-254, 284-289 | read |
| Send: driver writes the text to `~/.nexus/workers/send-<uuid>.txt` and runs `node nexus-acp-bridge.mjs send <session> <file> --workers <dir> [--request] [--model] -- <argv>` | `acpDriver().send` M:src/probe/guest/acp-driver.ts:28-39 | read |
| Bridge `send`: ask the session's abstract socket; if no bridge answers, start `serve` detached and ask again; prints `{outcome, resumed}` | M:images/pylon/nexus-acp-bridge.mjs:370-379, `startAndAsk` 330-352 | read |
| Bridge `serve`: one per Nexus session, lock is the abstract socket | M:images/pylon/nexus-acp-bridge.mjs:95-105, address 40 | read |
| **Agent session ID**: picked by the agent in `session/new`; kept in `~/.nexus/workers/<session>.json` as `agentSession`; every later start calls `session/load` with it | `start` M:images/pylon/nexus-acp-bridge.mjs:239-264; state file 38, 74-93 | read |
| Model set after open with `session/set_model`, checked against `availableModels`; no models means failed sign-in | M:images/pylon/nexus-acp-bridge.mjs:251-259 | read |
| First prompt and every later one: `prompt()` writes a `prompt` entry, reports `session.turn-started` with `promptSha256`, calls `session/prompt`; one prompt in flight, others held in state and logged as `queue` | M:images/pylon/nexus-acp-bridge.mjs:186-192, 208-231 | read |
| Duplicate request IDs answered from `state.requests` (last 200) | M:images/pylon/nexus-acp-bridge.mjs:218-230 | read |
| Turn end: on the prompt's answer, writes `usage`, a `notice` if not `end_turn`, a `turn` entry, reports `session.turn-ended` | `ended` M:images/pylon/nexus-acp-bridge.mjs:194-206 | read |
| Agent exit reports `session.ended` | M:images/pylon/nexus-acp-bridge.mjs:268-277 | read |
| Events go through the same outbox as Claude's hooks, with `session` = the Nexus session | M:images/pylon/nexus-acp-bridge.mjs:108 | read |
| Interrupt: bridge `cancel` sends `session/cancel` when a prompt runs | M:src/probe/guest/acp-driver.ts:40-45; M:images/pylon/nexus-acp-bridge.mjs:233-237, 380-382 | read |
| Permission requests are all allowed | `onRequest` M:images/pylon/nexus-acp-bridge.mjs:152-159 | read |
| Conversation read: `readWorkerLog` reuses `readTranscript` with `onWorkerLog` (`~/.nexus/workers/<session>.jsonl`) and a zod line check | M:src/control/worker-log.ts:44-71; switch at M:src/control/claude-conversation.ts:145, 157 | read |
| Usage: `agent-usage.py` reads `usage` entries in `~/.nexus/workers/*.jsonl` as agent `acp`, model from `<session>.json` | M:src/control/agent-usage.py:75-87, 120 | read |
| Asks: none (`pullAsks` skipped for acp) | M:src/control/claude-conversation.ts:175 | read |
| After a pylon wake: no relaunch (the bridge is not a Core terminal, so `recordSessions` does not see it); the next send finds no socket, starts the bridge, which `session/load`s, `resumed: true` | inferred from M:src/probe/guest/sessions.ts:577 (records terminals) and M:images/pylon/nexus-acp-bridge.mjs:376-378 | inferred |
| After a probe restart: the bridge is a detached guest process and keeps running; a resent launch is answered from `state.requests` | M:images/pylon/nexus-acp-bridge.mjs:336-340, 218-220 | read (survival across a probe restart is inferred) |

---

## B. Where the code still branches on a driver or a literal harness ID

Commands, run in `M:`, excluding tests, `.check.ts`, snapshots, fixtures and test-support (`X='--glob=!*.test.ts --glob=!*.check.ts --glob=!*.snapshot* --glob=!src/fixtures/** --glob=!src/test-support/**'`):

| Command | Count |
|---|---|
| `rg -n $X '\.driver\b\|workerDriver\(\|driver: "(terminal\|acp)"\|=== "acp"\|!== "terminal"' src images` | 10 lines |
| `rg -n $X '"claude-code"' src images` | 63 lines in 32 files |
| `rg -n $X 'harnesses\["claude-code"\]\|\bclaudeCode\.' src` | 4 lines |
| `rg -n $X 'isHarness\(' src` | 4 lines (built-in-only lookups) |
| `rg -n 'harnessNamed\(' src` (built-in-only lookup) | 4 callers |

Most of the 63 `"claude-code"` lines are roles, reviews, setup sync, skills and pins, which are about Claude Code as a product, not about running a worker. The table keeps the sites on the worker path.

Essential means the two transports really differ. Incidental means one path could read a definition field.

| Site (M:) | What differs | Essential or incidental |
|---|---|---|
| src/probe/run.ts:253 | `terminal` object vs `acpDriver(argv)` | Essential (the dispatch point itself) |
| src/probe/run.ts:250 | `harness` defaults to `"claude-code"` when a command names none | Incidental (wire compatibility, commands.ts:19-20) |
| src/control/claude-launch.ts:30-34 | `workerDriver` returns the closed union `"terminal" \| "acp"` | Essential as a type, but a third driver must widen it |
| src/control/claude-launch.ts:89-91 | ACP launches with `send-worker`; terminal with `open-session` + prompt | Essential (prompted launch vs first send). The `harness: "claude-code"` literal at :91 is incidental |
| src/control/claude-launch.ts:37 | `harnessField` omits `harness` for Claude | Incidental (wire compatibility) |
| src/control/loop.ts:273, 277 | `initialSession` only for terminal, and its `harness` is the literal `"claude-code"` | Essential for the skip; the literal is incidental, but jobs.ts:178 pins it in the schema |
| src/protocol/jobs.ts:31, 178 | `InitialSession.harness` is `"claude-code"` and `resume` must match `claudeSessionId` | Incidental (a schema literal) |
| src/control/claude-conversation.ts:145, 157 | reader `readWorkerLog` vs `readTranscript` | Essential (different files and formats) |
| src/control/claude-conversation.ts:175 | asks pulled only for terminal | Essential today (only Claude's hook reports asks); keyed on driver, not on a capability |
| src/control/api/dashboard-routes.ts:150 | `terminal: driver === "terminal"` drives wording, file shots, "asked" parsing (dashboard/items.ts:178-233, conversation.ts:59, 114) | Mostly incidental UI wording keyed on driver |
| src/control/thread-store.ts:784 | a turn start of a worker whose `harness !== "claude-code"` is never human activity | Incidental: the real test is "no terminal a person can type into", which is the driver |
| src/control/inbox.ts:87-88 | sender hash is of `typedForm` (pointer for long text) for Claude, of `cut(text)` otherwise | Essential to the transports (terminal types a pointer file), keyed on harness ID instead of driver |
| src/control/api/server.ts:342 | `agentTerminal` matches sessions with `harness === "claude-code"` | Incidental (a terminal worker of another harness would miss) |
| src/control/dashboard/thread-page.ts:293 | "own session" marking only for `"claude-code"` | Incidental |
| src/probe/guest/sessions.ts:347, 415, 427, 464-466, 474, 515 | `sendToClaude`, `resumeOf`, `resumeClaude`, `interruptClaude`, `claudeTerminal`, `awaitSubmission` hard-code `"claude-code"` and `claudeCode.sessionLabel` | Incidental to the terminal transport, but it makes the `terminal` driver Claude-only in code |
| src/probe/guest/sessions.ts:269, 281 | `launchName` is `claude-<id>`; prompted launch requires `claudeSessionId` regex | Incidental |
| src/probe/guest/sessions.ts:488 | `dialogs` regexes are Claude's own screen text, used to say `blocked` | Per-harness data in code |
| src/control/threads.ts:69, 94, 138, 286 | Claude gets default model, owner prefix, effort and denied-model check; others get `claudeTextProblem` on the first prompt | Mixed: model defaults are per-harness data; the text check is the terminal's typing rule applied to ACP |
| src/control/thread-store.ts:854 | default model only for Claude | Per-harness data in code |
| src/protocol/agent-kinds.ts:53 | control.json may declare only `acp` | Essential today (terminal driver is code) |
| src/control/agent-usage.py:120, agent-seal.py:20 | usage parsers by directory (`claude`, `pi`, `workers`); the seal covers only `claude` and `pi`, not `workers` | Per-harness code; the seal gap is a fact, its exposure untested |
| src/protocol/harnesses.ts:196 `harnessNamed` | built-ins only; used in reconcile.ts:517 (activity), thread-page.ts:288, 310 (labels) | Incidental: a control.json harness's session shows no label |

How far "every harness is treated the same" holds, inferred from the table. It holds for the worker row, the state machine, session events and turn bookkeeping, the stored transcript cursor and entries, the resume logic (resume.ts goes through the inbox), sends and interrupts on the control side, and the ACP driver for any harness with an `acp` definition. It does not hold for the `terminal` driver. That driver is Claude Code in code: the probe's send and interrupt, the prompted launch, `initialSession`, hooks, transcript reader, asks and dialog detection.

---

## C. What stands between Pi and Codex and being a thread worker

### Per-harness code slots in M:src/probe/guest/launchers.ts

Slot type `Slots`, lines 16-29: `resume(guest, id)`, `fresh()`, `hooks?(receipt)`, `seed?(guest)`, `login?`. The type forces `hooks` exactly when `session.prompt` is true (lines 33-36). (read)

| Harness | resume | fresh | hooks | seed | login | Def. `prompt` | `worker` |
|---|---|---|---|---|---|---|---|
| claude-code (268-276) | `claudeResume`: transcript check, `--resume` or `--session-id` | `--session-id <uuid>` | SessionStart label + UserPromptSubmit receipt via `--settings` | `seedClaude` | none (env grant) | true | `{driver: "terminal"}` |
| pi (280-284) | `--session <file>`, always `hasHistory: true` | `--session ~/.pi/agent/sessions/nexus-<uuid>.jsonl` | none | none | `piChatgptLogin` (auth.json + trust.json) | false | none |
| codex (287-291) | `resume <id>`, `hasHistory: true` | none | none (label hook written by login into config.toml) | none | `codexLogin` | false | none |
| antigravity (292) | none, `hasHistory: false` | none | none | none | `agyLogin` | false | `{driver: "acp", argv: ["antigravity","acp"]}` |
| shell (293) | null | | | | | | |
| control.json (308-311 `addedLauncher`) | `[sessionFlags[0], id]` or nothing | none | none | none | none (no boot login, pylon-boot.ts:84-87 iterates built-ins) | must be false | `acp` only |

### What the `terminal` driver needs that only Claude Code has

| Need | Where Claude has it | Pi | Codex | Label |
|---|---|---|---|---|
| `prompt: true` and a receipt hook (`UserPromptSubmit`) | harnesses.ts:95, launchers.ts:274 | `prompt: false` (harnesses.ts:113) | `prompt: false` (128) | read |
| Session label set by the agent | Claude SessionStart hook, launchers.ts:263 | `pi.session_file`, set by pi-shepherdr (launchers.ts:279, sessions.ts:88), a person's pi package from the agent-setup manifest, not guaranteed | `codex.session_id` set by a SessionStart hook in config.toml, only once a session takes its first prompt (launchers.ts:138-142, 233, 285-286) | read (that pi-shepherdr is not guaranteed is inferred) |
| Turn events (`session.*`) | hooks in `~/.claude/settings.json` (agent-setup/install.ts:97-118) | none; `activity: "herdr"` | none; `activity: "herdr"` | read |
| Transcript parser to `WorkerEntry` | claude-transcript.ts | none | none | read |
| Transcript locator (`on...` shell) | `onClaudeTranscript` guest-contract.ts | none | none | read |
| Usage reader | agent-usage.py claude parser | agent-usage.py pi parser exists (pi sessions dir) | none (`agentLogs` has no codex dir, agent-usage.ts:25) | read |
| Asks | `nexus-claude-hook asks` | none | none | read |
| Seed (trust, onboarding) | `seedClaude` | trust in boot login | trust in boot login | read |
| Typing rules and blocked-dialog text | `claudeTextProblem` (agent-kinds.ts:87-96), `dialogs` (sessions.ts:488) | none | none | read |
| Probe send/interrupt naming its harness | hard-coded `"claude-code"` (sessions.ts:415, 427, 515) | | | read |
| `initialSession` | schema literal (jobs.ts:178) | | | read |

### What a third driver must implement

Inferred as a checklist from the read sites:

1. Probe: the `WorkerDriver` interface, `send(guest, {session, text, model?, requestId?}) -> {outcome, terminal, resumed}` and `interrupt(guest, session) -> InterruptWorkerOutcome` (M:src/probe/run.ts:230-233). `outcome` is one of `sent queued blocked starting moved`, and an interrupt one of `interrupted idle blocked unknown not-running` (M:src/protocol/commands.ts:55-58). A branch in `driverOf` (run.ts:253).
2. Types: a new member of `WorkerDefinition` (harnesses.ts:78), of `workerDriver`'s return type (claude-launch.ts:30), and the control.json schema's `z.literal("acp")` (agent-kinds.ts:52-55).
3. Launch: a branch at claude-launch.ts:89-91 (first prompt as `send-worker` or `open-session`), and a decision at loop.ts:273 for `initialSession`.
4. Idempotent first send under `launch:<session>`. The control plane resends it after a probe loss (claude-launch.ts:100-118).
5. Conversation: either write `WorkerEntry` lines to `~/.nexus/workers/<session>.jsonl`, which `readWorkerLog` accepts (worker-log.ts:31-41), or a new reader at claude-conversation.ts:145-157.
6. Turn events: `session.turn-started` (with `promptSha256`), `session.turn-ended`, `session.ended` through the outbox, under the Nexus session ID. reportSession and the worker's turn columns key on that session (thread-store.ts:758-818, claude-worker.ts:225-247).
7. Usage: `usage` entries in the workers log are counted as `acp` (agent-usage.py:75-87). Anything else needs a parser.
8. UI: dashboard-routes.ts:150 reduces the driver to `terminal: boolean`.

### What a control.json harness can and cannot do (M:src/protocol/agent-kinds.ts:30-80)

Can: `label`, `menu`, `signIn` with grants and `held` and optionally a code sign-in flow (`claude`, `chatgpt`, `antigravity`), `session` with `command`, `flags`, `modelFlag`, `sessionFlags`, `sessionLabel`, `oneTerminal`, a `worker` of `{driver: "acp", argv}`, `shared`, `models.family`, and `install` as npm with an exact version and sha256, an https archive with sha256, or `none`. (read)

Refused, with the schema's own words:
- `activity: "hooks"`: "only a built-in reads its activity from hooks, which are code" (33).
- `session.prompt: true`: "only a built-in takes a first prompt, as its receipt needs hooks, which are code" (49).
- No `session`: "expected a session with the command it runs" (50).
- `setup.files`: "nexus setup sync runs on the person's machine, which never reads control.json" (51).
- `worker.driver: "terminal"`: "the terminal driver is Claude Code's own code" (53).
- npm `pin`: only a built-in takes a pin of pins.json (23, 62-63).
- `install.kind: "recipe"`: only a built-in has one (72).
- A built-in's ID (77), and `nexus` or `default` (79).

Also no boot login runs for it (pylon-boot.ts:84-87 iterates `harnessIds`) (read). Its sessions have no label on the thread page (`harnessNamed`, thread-page.ts:288) (read).

---

## D. Importing an existing conversation into a worker

### ACP path

- Can a start load an existing session instead of `session/new`? Not through any argument. The bridge decides at M:images/pylon/nexus-acp-bridge.mjs:243-250: `session/new` when the state file has no `agentSession`, else `session/load` with it. The state file is `<workers>/<session>.json` (38, 74-93). Neither the bridge CLI (`send` flags at 5-11, 370-375) nor the driver (M:src/probe/guest/acp-driver.ts:31-32) nor the `send-worker` command (M:src/protocol/commands.ts:38) carries an agent session ID. So the only path that reaches `session/load` is a state file that already holds `agentSession` before the bridge's first start. (read for the code; the "only path" claim is inferred from those sites)
- Replay on load: the bridge sets `loading` to the load call's ID (125) and `onUpdate` returns at once while `loading !== null` (135). Every replayed update is dropped and nothing is written to the log. plug-and-play.md:212 gives the reason: a restart must not append the conversation again. (read)
- What the Nexus conversation view would show for an imported conversation: none of the earlier turns. The log starts with the first `prompt` entry the bridge writes after the load (186-190). The control plane reads from `transcriptStart` because no stored transcript row exists (M:src/control/claude-conversation.ts:153). (inferred from the read code)
- Usage: only `usage` entries the bridge writes after the load are counted, so imported turns are not counted again (agent-usage.py:84-87). (inferred)
- Where the agent's own history lives for Antigravity: a SQLite file per conversation under `~/.gemini/antigravity-cli/conversations/` (M:docs/explorations/plug-and-play.md:222). Moving it into a pylon is outside any code on main. (read from the doc)
- The log `~/.nexus/workers/<session>.jsonl` (M:images/pylon/nexus-contract.ts:21-22). The bridge creates the folder (`mkdirSync`, bridge:96, 331) and the file on its first entry (`appendFileSync`, 107). The driver writes `send-<uuid>.txt` there first through `guest.writeFiles` (acp-driver.ts:29-30). The bridge's stderr goes to `<session>.bridge.log` (bridge:38, 332-336). The control plane reads the folder the driver names, whatever the bridge's home (commit b764103b, bridge:29). (read)

### Terminal path on main

- Every Claude worker launch names `resume: <session>` (claude-launch.ts:91, loop.ts:277). The launcher's `claudeResume` turns that into `--resume <id>` when `~/.claude/projects/*/<id>.jsonl` exists, else `--session-id <id>` (launchers.ts:325-333). `fresh()` (`--session-id <uuid>`, 273) is used only by an open with no `resume`. (read)
- A prompted launch refuses an existing transcript: "already has a transcript, so its first prompt went in before this launch" (sessions.ts:300-301). (read)
- Where "resume an imported transcript" would hook in: (1) that `hasHistory` check, which the handoff branch changes under `history: "imported"`; (2) the session choice at claude-launch.ts:70, which must use the imported transcript's file name; (3) `initialSession` at loop.ts:267-277, which would launch before the transcript arrives; (4) the reader's and usage's starting cursors, which would otherwise read and count the imported bytes as this thread's (claude-conversation.ts:153, usage-counter.ts:96). (read sites; the hook points are inferred, and they match what H: changed, see E)

---

## E. The handoff branch against main

`git merge-tree --write-tree --name-only origin/main feat/handoff` reports 17 conflicted files, not 15 (read). They are docs/changelog.md, docs/cli.md, docs/data-model.md, src/cli/thread-text.ts, src/contract/projects-parse.ts, src/contract/threads-parse.ts, src/control/claude-launch.ts, src/control/claude-worker.ts, src/control/dashboard/thread-page.ts, src/control/registry.test.ts, src/control/schema.ts, src/control/start-request.ts, src/control/thread-agent.ts, src/control/thread-store.ts, src/control/threads.ts, src/control/wire.ts and src/version.ts.

What main changed underneath. Commits are from `git log 6bd80656..origin/main -- <file>`. W8 is 66d871fe, "agent" is fc38c35e/3501d5ed.

| File | Main's change | Port |
|---|---|---|
| src/control/claude-worker.ts | W8: tables `claude_workers/claude_entries/claude_transcripts` became `workers/worker_entries/worker_transcripts`, failure cause `claude-worker` became `worker`; fc38c35e: `addWorker(thread, prompt, harness, model: string\|null)` | Mechanical for names. H's `addWorker(thread, prompt, model, handoff?)` and `seedClaudeWorker` SQL must use the new tables and the 4-argument shape |
| src/control/schema.ts | W8 rename is an `arcMigrations` entry; fb475e7e adds `cleanup_deletes` to `migrations` | Rethink placement: H adds `ALTER TABLE claude_workers ADD COLUMN handoff` to the main list, but main's comment says a migration naming these tables must come after the rename in `arcMigrations`, against `workers` |
| src/control/claude-launch.ts | fc38c35e: `workerDriver`, `harnessField`, ACP launch branch with `send-worker` | Mechanical: H's `history: "imported"` and `handoff.session` go in the terminal branch. A non-Claude handoff has no counterpart in the ACP branch (rethink) |
| src/control/thread-agent.ts | W8: `detail()` returns `worker` not `claudeWorker`, `Sent` is `{worker}`; `abort` uses `interrupt-worker` with `harnessField`. `ThreadAgent` type is unchanged (M:src/control/thread-store.ts:67 = H) | Mechanical: H's seeding refusal and `handoff` in `detail` move onto `worker` |
| src/control/wire.ts | W8 `ThreadDetail.worker`; f6f66666 `ShownThread`; fb475e7e `keptPastHold` | Mechanical |
| src/control/start-request.ts | fc38c35e adds `agent?: HarnessId` | Mechanical to merge; semantically `handoff.conversation.harness` duplicates `agent` |
| src/contract/threads-parse.ts | 3501d5ed/fc38c35e: `agent` with `message` as the first prompt, `withAgent` transform; memory floor removed (61907ce5) | Rethink: H's rule requires `claude` with `handoff`, but an `--agent X` start gives `message`, and rules run before the transform. `conversation.harness` is `z.literal("claude-code")` |
| src/contract/projects-parse.ts | `itemSchema` gained `agentField` and `.transform(withAgent)` | Mechanical (add `handoff: true` to the omit) |
| src/control/threads.ts | `claudeCode()` gate, `prefixFor` per harness, `createThread(... harness: request.agent)`, Nexus-agent-off refusals (807f9fad) | Mostly mechanical; H's `claudePromptOf` override and `importedHistory` probe check slot in. Claude-only wording |
| src/control/thread-store.ts | W8 names; `createThread`'s `claude` gained `harness`; fb475e7e | Mechanical (add `handoff` beside `harness`) |
| src/cli/thread-text.ts, src/control/dashboard/thread-page.ts | a1e90d1e: worker shown by its definition's label; W8 `claudeWorker` became `worker` | Mechanical |
| src/control/registry.test.ts, docs/*, src/version.ts | renames, docs, version bump | Mechanical |

H files that auto-merged but depend on renamed things: src/cli/commands/handoff.ts reads `.claudeWorker` from `GET /v1/threads/<id>` (105), which main serves as `.worker`. src/control/api/server.ts `seedable` calls `registry.threads.claudeWorker` (still the name on main) (read). src/control/usage-counter.ts `imported()` is compatible, since main still names it `claudeWorker` and `agentLogs.claude` (inferred). The probe-side files (sessions.ts, run.ts, commands.ts, observations.ts, server.ts) auto-merge (read from merge-tree).

### Claude-specific places in H, and where each belongs

The "belongs" column is my classification, asked for by the brief. It is judgment, inferred from the read facts beside it.

| Place in H | What it is | Belongs |
|---|---|---|
| contract/handoff.ts `claudeProjectSlug`, control/handoff.ts:25-28 `transcriptIn` | the pylon path the transcript is written to, `~/.claude/projects/<slug(checkout)>/<session>.jsonl` | Per-harness code slot. The slug is computed, and other agents store history differently: pi a file under `~/.pi/agent/sessions`, agy SQLite per plug-and-play.md:222 |
| cli/handoff-session.ts:47-84 `claudeSessionOf` | laptop detection: `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_SESSION_ID`, newest `*.jsonl` in the slug folder, whole-line cut | Per-harness code slot on the CLI side. The env var name alone could be a definition field |
| cli/handoff-session.ts:67-68 `CODEX_THREAD_ID` refusal | detects "I run inside Codex", so the newest Claude transcript is not the caller's | Harness-neutral detection over a per-harness definition field (the env var each harness sets) |
| control/handoff.ts:38-60 apply script | git part neutral; the transcript part writes one file into `$file` | Git part neutral; the transcript destination per-harness |
| `history: "imported"` (H:src/protocol/commands.ts, sessions.ts promptedLaunch, claude-launch.ts) | flips the `hasHistory` refusal and checks the `submitted` receipt | Field on the wire neutral. Meaning is terminal-driver code that relies on the launcher's `resume` slot reporting `hasHistory` |
| `seedClaudeWorker` (H:src/control/claude-worker.ts) | stores the cursor after the imported bytes and a `notice` entry, moves `seeding -> pending` | Harness-neutral. On main the cursor and entry tables serve both drivers |
| usage-counter.ts `imported()` | starts usage cursors after the imported bytes of `transcriptIn(logs.claude, …)` | Neutral mechanism, per-harness path. For an ACP worker nothing is imported into its log (D), so nothing to skip |
| `seeding` state (H:claude-worker.ts `claudeMoves`) | worker waits for its seed | Harness-neutral (one state machine for all workers on main) |
| loop.ts skip of `initialSession` for a handoff | stops a launch racing the seed | Neutral (it is the terminal path's early launch) |
| claude-launch.ts uses `handoff.session` | launch resumes the session the seed wrote | Neutral |
| `importedHistory` probe flag and its refusal in threads.ts | capability gate | Neutral |
| `handoffSchema.conversation.harness = z.literal("claude-code")`; `Handoff.conversation: {harness: "claude-code"}` | which harness moves | Neutral, from the definitions (main's `agent`) |
| Wording: `continuesFrom`, `waitsForSeed`, `handoffLine`, `handoffPrompt`, CLI messages ("Claude Code session", "Claude resumed") | text | Definition field (`label`/`shortLabel`, as `workerNames` gives) |
| `maxTranscriptBytes`, `maxSeedBytes` | bounds | Neutral |
| Session ID chosen by Nexus (`randomUUID()`, H:src/control/threads.ts createThread) and the laptop file renamed to it | Claude resumes by file name | Neutral for the ID. That a renamed file resumes is a Claude Code fact the branch relies on (not verified here) |

---

## F. Pylon layout facts

| Fact | Where written | Label |
|---|---|---|
| User `user`, uid 1000, passwordless sudo, home `/home/user` | M:images/pylon/Dockerfile:36-39, 201-202; M:images/pylon/nexus-contract.ts:10 | read |
| Checkout `/home/user/workspace/repo` | nexus-contract.ts:11-13; created by `repoInitCommand`/`templateCheckout` M:src/backends/pylon-boot.ts:118-170 | read |
| Secret placeholders in `/etc/profile.d/nexus-secrets.sh`, read by login shells; Claude signs in by `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` there | M:src/pylon-vm/runtime.ts:523-529; M:src/protocol/secret-grants.ts:47-48 | read |
| Boot order: dotfiles pull, owner setup, built-in harness logins (when granted), git identity, Herdr Core | `bootHooks` M:src/backends/pylon-boot.ts:71-92 | read |
| `~/.claude/projects` (transcripts) | nexus-contract.ts:28 | read |
| `~/.claude/settings.json`: Nexus hooks merged at image build; model, effort, theme, attribution, `skipDangerousModePermissionPrompt` merged by the seed before each start | agent-setup/install.ts:108-118; launchers.ts:406-417 | read |
| `~/.claude.json`: `hasCompletedOnboarding`, `projects[<checkout>].hasTrustDialogAccepted`, autocompact-notice lists | launchers.ts:395-405 | read |
| `~/.claude/CLAUDE.md` = `@~/.nexus/PYLON.md` | Dockerfile:218 | read |
| `/etc/claude-code/managed-settings.json` (root's) | Dockerfile:193; nexus-contract.ts:49 | read |
| `~/.nexus/claude-launches/<id>/` (receipt `submitted`, `prompt.md`, message files) | nexus-contract.ts:20; sessions.ts:282, 300, 450-455 | read |
| `~/.nexus/heartbeats`, `~/.nexus/asks`, `~/.nexus/holds` (Claude hook state) | nexus-claude-hook.mjs:14, 30, 58; nexus-claude-hook (sh) | read |
| `~/.pi/agent/auth.json` (`openai` oauth placeholder), `~/.pi/agent/trust.json` (checkout trusted) | `piChatgptLogin` launchers.ts:44-83, run at boot when granted | read |
| `~/.pi/agent/sessions` (Nexus-started pi sessions as `nexus-<uuid>.jsonl`), `~/.pi/agent/AGENTS.md` link, extensions, shepherdr profiles | nexus-contract.ts:29; launchers.ts:282; Dockerfile:213-219; agent-setup/install.ts:21-25, 63-65 | read |
| `~/.codex/config.toml` with a Nexus block: model, provider `nexus-chatgpt`, project trust for the checkout, SessionStart label hook | `codexLogin` launchers.ts:153-257 | read |
| Codex's session store in a pylon: no code names it | `agentLogs` has no codex entry (agent-usage.ts:25) | read (absence) |
| `~/.gemini/antigravity-cli/antigravity-oauth-token` (placeholder, expiry 2100), `settings.json` `trustedWorkspaces` += checkout | `agyLoginScript` launchers.ts:91-125 | read |
| `~/.gemini/antigravity-cli/cache/onboarding.json` (synced by `setup sync`) | harnesses.ts:140 | read |
| `~/.gemini/antigravity-cli/conversations/*.sqlite` (agy's history) | plug-and-play.md:222 (doc, not code) | read (doc) |
| `~/.nexus/workers/` (ACP logs and bridge state) | nexus-contract.ts:22 | read |
| `~/.nexus/sessions.json` (terminal sessions a wake relaunches) | nexus-contract.ts:19 | read |

---

## G. The laptop CLI and harness definitions

- The CLI imports the built-ins only. M:src/protocol/harnesses.ts loads no zod so the CLI can name the harnesses (1-5). It uses `harnessIds` for `session open --harness` help (M:src/cli/commands/threads.ts:257), `workerNames` for display, which shows a control.json worker by its ID (M:src/cli/thread-text.ts:73, M:src/cli/commands/watch.ts:400, M:src/cli/commands/items.ts:16), and `setupFiles` built from built-ins for `setup sync` (M:src/setup-files.ts:12). (read)
- `nexus config show` calls `GET /v1/config` and gets `harnesses: [{id, label, source}]`, built-ins as `default` and control.json's as `control.json`. No session, command, sessionFlags, worker or setup fields are returned (M:src/contract/config.ts:17-20; M:src/control/api/config-routes.ts:19-22). (read)
- No other route returns a full custom definition. The control plane passes them to routes for checks only: projectRoutes, threadRoutes, pipelineRoutes and loginRoutes (M:src/control/api/server.ts:166-177). `nexus login <harness>` asks `GET` logins for a name it does not know (M:src/cli/commands/logins.ts:11-19). (read)
- The schema states the design premise: "nexus setup sync runs on the person's machine, which never reads control.json" (M:src/protocol/agent-kinds.ts:51). (read)
- So today a laptop CLI can find a session only for a harness whose detection code ships in the CLI. For a control.json harness it knows the ID and label (from `config show`) and nothing about where its sessions live. (inferred)

---

## Notes outside the questions

- The seal before a settle's final usage read binds only the `claude` and `pi` dirs read-only, not `workers` (M:src/control/agent-seal.py:20). It does kill every user process, the bridge included, so how exposed this is remains untested. (read, exposure inferred)
- H's `sessionId` regex for a laptop session (`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`, handoff-session.ts:19) differs from main's `claudeSessionId` (`^[A-Za-z0-9-]{1,200}$`, agent-kinds.ts:10). The pylon side uses a fresh UUID, so the two never meet. (read)
