# Plug and play: roles, harness definitions and an install for strangers

This page plans how Nexus becomes a product that another person installs and runs with their own agents. It covers three things. The operator's own choices become configuration. A new agent, such as the Antigravity CLI on Gemini 4 Neon, is added as a definition and can be a thread's worker. A stranger reaches a first reply from a tagged release.

Written on 2026-12-05 against Nexus at `3c30b165`. It is a plan of 36 pull requests in landing order, each with its own check. On 2026-12-06, 35 of them are landed. The owner skipped I5 on 2026-12-06, and it was not run, so the plan ends at 35 of 36.

Three reviewers attacked the first draft the same day and ran probes against the code and against `agy`. They found 16 faults. This version folds in all 16, and [Interrogation on 2026-12-05](#interrogation-on-2026-12-05) says where each one landed.

## Decided on 2026-12-05

The person made three calls before this page was written.

- A new agent goes all the way to a thread worker. It can build, and it can review. A terminal session alone is not enough.
- The first outside user is a solo developer with a Linux machine that has KVM, and Tailscale. Both stay requirements.
- This page is the deliverable. Execution starts when the person says so.

The person made six more calls after reading the first draft.

- Antigravity ships as a built-in definition (H7).
- The product denies no model. The operator's install names its own denied models (R3, S6).
- Releases are tags, and `nexus deploy latest` follows them (I2).
- `claude` becomes `worker` on the wire and in the registry, once, before the first tag (W8).
- The ACP bridge allows every permission request an agent makes (W4).
- A builder runs at the effort its owner synced when its seat names none. Reviewers stay at `high` (R3).

The person made three more calls after W0 ran.

- Antigravity signs in with the person's Google subscription login, not a Gemini API key.
- The login follows the exact pattern of the Claude and ChatGPT logins (H8). The control plane holds the login and refreshes it. It hands the current access token to every probe. A pylon sees a placeholder. A boot script writes `agy`'s token file with the placeholder as the access token, no refresh token and an expiry in 2100. The host swaps the placeholder in request headers toward the grant's hosts. The real login never enters a pylon.
- The control plane signs in and refreshes with `agy`'s own OAuth client, as Nexus does for ChatGPT with Codex's client. The operator chose this knowing that it is open whether Google's terms allow that client outside `agy`. The client ID and the client secret are not in the repository. `control.json` takes a new key, `antigravityClientFile`, which names a file with mode `600` that holds both. The operator reads them from their own `agy` binary.

## What the code says today

Each claim was read from the code at `3c30b165`, unless it says a survey reported it. The last four were read at `52af2dd0`, after the interrogation.

- **Configuration is spread out.** A survey counted 10 places a user configures Nexus and at least 7 separate parsers. Three parties own them: the install's admin (`/etc/nexus/control.json`), the person (`nexus setup sync`) and the project (`nexus project edit`).
- **Who reviews whom is a function.** `reviewerFor` in `src/control/review.ts` gives a Claude builder the Nexus agent as reviewer, and gives a Nexus agent builder a Claude reviewer. `secondReviewerFor` always answers Claude on `defaultClaudeModel`. A shared install's reviewer is the constant `ownersReviewer`, and a shared install runs no second reviewer.
- **Every Claude launch overwrites two settings, on purpose.** The seed script in `src/probe/guest/launchers.ts` sets `state.model` and `state.effortLevel = 'high'` in `~/.claude/settings.json`. A value the person synced for either key is lost. Commit `fc2d1806` (#624) made it so, to run second reviewers on Opus 5.5 at high effort, and a test in `src/probe/guest/sessions.test.ts` holds it. A worker's model reaches Claude through `--model`. Its effort reaches Claude through this seed only.
- **Personal leave-outs sit in shared code.** `leaveOuts` in `src/setup-rules.ts` names `anki-cards`, `voxcraft-remote`, `macmini-handoff`, `atuin.ts` and two Herdr entries.
- **The pylon guide assumes one person's plugin.** `src/control/overlay.ts` tells every pylon's Claude to spawn a shepherdr `reviewer` before it opens a pull request. One paragraph of that section differs per pylon, in three variants by the pylon's ChatGPT grant.
- **Pins have no override.** `images/pylon/pins.json` fixes Claude Code 2.1.337, pi 1.5.0 and Codex 0.172.0. Codex has three pins: its version and two tarball digests.
- **Session kinds have a registry.** `agentKinds` in `src/protocol/agent-kinds.ts` and the table in `src/probe/guest/launchers.ts` describe `claude-code`, `pi`, `codex` and `shell`. The launcher's type is derived from the registry entry, so the compiler keeps them in step.
- **The registry leaks.** Image installs, login kinds, setup sync and usage parsing are written per tool. A survey counted about 22 files that Codex touched when it was added.
- **Thread workers are a closed pair.** `ThreadAgent` in `src/control/thread-store.ts` is a harness conversation, a Claude worker, or none. `rg -n '\.kind (===|!==) "(claude|harness)"|worker (===|!==) "(claude|harness)"' src --glob '!*.test.*' | rg -v "login|credentials" | wc -l` counts 46 places that branch on that kind. A sample of 20 shows they tell a worker in a pylon from the Nexus agent in the control plane.
- **Updates follow one repository.** `repository` in `src/deploy/install.ts` is `https://github.com/ramtinJ95/nexus.git`, and `resolveMain` in `src/control/releases.ts` resolves `nexus deploy main` against it. There are no tags.
- **The control plane needs an OpenAI login to start.** `main` in `src/control/main.ts` calls `requireModel` before `startControlPlane`. The default model is `gpt-6-astra` in `src/protocol/models.ts`.
- **A fresh pylon's first Claude launch rides the spawn job.** The control loop puts `initialSession` on the job (`src/control/loop.ts`, `src/control/tick.ts`, `src/protocol/jobs.ts`), and the probe starts it in `src/probe/run.ts`. An `open-session` command follows and joins that launch.
- **Harness IDs are a closed set on the wire.** `sessionHarnessSchema` in `src/protocol/agent-kinds.ts` is an enum of the four built-in names. The session, command, observation and paused-session schemas use it.
- **The repository's managed settings are an allowlist too.** `images/pylon/claude-managed-settings.json` is `{"availableModels": ["opus", "sonnet", "haiku"], "deniedModels": ["fable"], "enforceAvailableModels": true}`. The control plane's own refusal is the pattern `fableModel` in `src/contract/threads-parse.ts`, which matches `fable`, `claude-fable-5-2` and `Fable[1m]`.
- **`control.json` refuses a key it does not know.** `configSchema` in `src/control/main.ts` is a strict object. The control plane's overlay (`src/control/overlay.ts`) writes each pylon's `~/.nexus/pylon.json`.

## The target shape

Two structures carry the plan. Each replaces branches in code with data.

### Roles

A role names a job in the pipeline. A seat says which agent does the job.

```ts
type Role = "builder" | "reviewer" | "secondReviewer";

/** "nexus" is the Nexus agent, a conversation in the control plane. Any other ID names a harness definition. */
interface Seat {
	agent: "nexus" | HarnessId;
	model?: string;
	effort?: "low" | "medium" | "high" | "xhigh" | "max";
}

/** "other-family" is today's rule: the reviewer runs on another model family than the builder. */
type ReviewerSeat = Seat | { rule: "other-family" };

/** A null second seat means that no second reviewer runs. */
interface Roles { builder: Seat; reviewer: ReviewerSeat; secondReviewer: Seat | null }

/** What the resolver returns for one seat. `why` says why the seat's agent cannot run. */
type ResolvedSeat = Seat | { why: string } | null;
```

One pure function resolves the table. The start request wins over the project, and the project wins over the install's `control.json`. With nothing set, the function returns what `reviewerFor`, `secondReviewerFor` and `ownersReviewer` return today.

Today's behaviour needs two default tables, chosen by the install's mode.

| Seat | Solo install | Shared install |
| --- | --- | --- |
| `builder` | the Nexus agent | the Nexus agent |
| `reviewer` | `{ rule: "other-family" }` | Claude Code, on the owner's login |
| `secondReviewer` | Claude Code on `defaultClaudeModel` at `high` | null |

The builder row is this page's reading of what `--message` starts today. R0 records it for both modes before any code relies on it.

`other-family` picks the first of the Nexus agent and Claude Code whose model family differs from the builder's and that can run. That order is today's rule, written down.

A seat that cannot run does not always refuse. A reviewer seat that cannot run, such as one with no login, refuses the review with the reason, as `reviewerFor` does today. A second reviewer seat that cannot run does not refuse. The review starts without it and holds its landing for the person to waive, as today.

Effort has one more layer, because a person can sync `effortLevel` in their Claude settings. A seat's effort wins. Without one, the synced value applies, and without that, `high`. The solo table gives its second reviewer `high`, so a second reviewer still runs at high effort whatever its owner synced, as the merge policy says.

A seat's model and effort apply only when the seat's agent is the one that runs. A start with `--claude` uses the Claude Code definition's defaults unless the builder seat names `claude-code`.

A judgment and a planning thread stay on the Nexus agent. They run in the control plane with no pylon, so no other agent can hold those seats.

The first-prompt prefix stays where it is, in the person's setup (`nexus setup sync --claude-prefix`). It is the person's taste, not the install's.

The operator's `control.json` sets no `roles`, because the defaults are today's behaviour. It gains only the keys that carry the operator's own choices out of the code:

```json
{
	"imageBuildNode": "infra-testbench",
	"guideFile": "/etc/nexus/pylon-guide.md",
	"claudeManagedSettingsFile": "/etc/nexus/claude-managed-settings.json"
}
```

A stranger with a Claude credential only sets every seat they use to Claude Code:

```json
{
	"roles": {
		"builder": { "agent": "claude-code" },
		"reviewer": { "agent": "claude-code" },
		"secondReviewer": null
	}
}
```

Setting `roles.builder.agent` changes what `nexus start --message` starts. That is the seat's purpose. The first draft's example set the operator's builder to Claude Code, which would have turned each of the operator's `--message` starts into a Claude worker.

### Harness definitions

A harness definition is everything Nexus knows about one agent program, as data.

```ts
interface HarnessDefinition {
	label: string;
	command: string;
	install:
		/** Built-in only. `pin` names a version in `images/pylon/pins.json`. */
		| { kind: "npm"; package: string; pin: string }
		| { kind: "npm"; package: string; version: string; sha256: string }
		| { kind: "archive"; url: string; sha256: string; bin: string }
		/** Built-in only. A hand-written Dockerfile step, which Codex's two tarballs need. */
		| { kind: "recipe"; name: string }
		/** The image already holds the command. */
		| { kind: "none" };
	/** Null for a shell. `login` names a built-in sign-in flow, such as "chatgpt". Absent, the grant is an environment variable. */
	signIn: { grants: readonly SecretGrant[]; held: boolean; hosts: readonly string[]; login?: string } | null;
	/** How a terminal session starts and resumes. Null means it has none. */
	session: {
		/** Argument templates. `{uuid}` is a new ID, and `{session}` is the stored one. */
		fresh: readonly string[];
		resume: readonly string[];
		flags: readonly string[];
		modelFlag?: string;
		/** The flags that name the session's ID on the command line. Without them the session cannot resume. */
		sessionFlags?: readonly string[];
		/** The terminal label that holds the running session's ID. */
		sessionLabel?: string;
		/** A session runs in one terminal only, so a relaunch never starts it twice. */
		oneTerminal: boolean;
		/** Whether a launch takes a first prompt. The receipt needs hooks, which are code, so only a built-in says true. */
		prompt: boolean;
		activity: "herdr" | "hooks";
	} | null;
	/** How a thread's worker is driven. Null means it cannot be a worker. */
	worker: { driver: "terminal" } | { driver: "acp"; args: readonly string[]; authMethod?: string } | null;
	models: { default: string | null; family: string };
	setup: { files: readonly { path: string; what: string; folder?: true }[]; skillsDir?: string };
	shared: boolean;
}
```

The built-in definitions live in one module. A definition in `control.json` uses the same schema with data fields only. Some behaviour cannot be data: a transcript parser, a sign-in flow that opens a browser, a seed script, a prompt receipt. Those stay functions in the repository, keyed by the definition's ID. So a definition in `control.json` can use the `acp` driver, cannot use the `terminal` driver, and cannot say `prompt: true`. Its session resumes only when `sessionFlags` names the ID on the command line.

Codex is the reason for the `recipe` variant. Its install is two tarballs checked against two digests, and no data variant describes that without becoming a script. It stays a hand-written Dockerfile step that the definition names.

A harness ID is an open string on the wire, checked by a pattern. The set of known IDs is checked where the definitions are known. The control plane's API refuses an unknown ID and names the known ones. The probe refuses a command for an ID that its pylon has no definition for. A stored record with an unknown ID lists as it is and is not relaunched, so one record cannot fail a node's whole list.

The probe does not only launch from its table. It names a running terminal's harness from the table (`harnessOf` in `src/probe/guest/sessions.ts`), relaunches sessions after a wake (`src/probe/guest/session-wake.ts`), and runs each kind's sign-in at boot (`src/backends/pylon-boot.ts`). So a pylon's definitions travel in its `BootInputs` (`src/protocol/spawn.ts`). That is not enough. A list and a wake after a probe restart have no `BootInputs`. So the backend also stores the definitions beside the pylon's paused-session file at spawn, and reads them at wake.

### Workers and drivers

A thread's agent is the Nexus agent, a worker in its pylon, or none.

```ts
type ThreadAgent =
	| { kind: "nexus"; conversationId: string }
	| { kind: "worker"; harness: HarnessId; worker: Worker }
	| { kind: "none" };
```

A driver is how the probe reaches a worker. There are two.

- **`terminal`** is today's Claude worker. The probe types into Claude Code's terminal, and the control plane reads Claude's transcript file by byte offset.
- **`acp`** is new. A bridge process in the pylon runs the agent's Agent Client Protocol server over stdio. The bridge writes entries as JSON lines to a log that Nexus owns. The control plane reads that log with the reader it already has.

Both drivers produce the same entries. `ClaudeEntry` in `src/control/claude-transcript.ts` already has the right kinds: `prompt`, `reply`, `tool`, `result`, `notice`, `turn` and `record`. It becomes `WorkerEntry`. The kinds `task` and `pull-request` stay, and only the `terminal` driver writes them. Both drivers write `queue`.

Three things the Claude worker has stay with the `terminal` driver. Asks come from Claude's hook. The usage-limit resume reads Claude's `usage_limit_reached` record, so an ACP worker that hits its limit looks like a turn that died. Nexus resumes it three times, then asks the person. Images in a transcript are read from Claude's record shape.

A fresh pylon's first launch is a `terminal` matter too. `initialSession` on a spawn job starts a prompted Claude launch. An ACP worker's spawn carries none, and its first launch starts the bridge.

The bridge reports turns through the session events that exist: `session.turn-started`, `session.turn-ended` and `session.ended` in `images/pylon/nexus-contract.ts`.

### What the bridge must do, from what `agy` does

The interrogation ran `agy acp` and found three behaviours that an echo test would never show. Each sets a rule for the bridge.

**One prompt in flight.** `agy` answers a running `session/prompt` with `end_turn` the moment a second `session/prompt` arrives, and the first prompt's work continues. In the recorded run the second prompt was sent at 8776 ms, the first was answered at 8782 ms, and the first prompt's command finished at 19803 ms. A bridge that trusted that answer would report a turn's end 11 s early, and a reviewer's verdict could be read from a half-finished turn. So the bridge keeps at most one `session/prompt` in flight. It holds a send that arrives during a turn, logs it as a `queue` entry, and sends it when the running prompt answers. A turn starts when the bridge sends a prompt and ends when that prompt answers. With a send held, the next turn starts at once. Both message modes queue.

**The bridge builds entries.** A `session/update` carries no message ID and no timestamp. A reply arrives as many `agent_message_chunk` updates. One tool call arrives as one `tool_call` and three `tool_call_update` updates. So the bridge does not write one line per update. It joins consecutive chunks into one `reply` entry, written at the next update that is not a chunk or at the prompt's answer. It writes a `tool_call` as `tool`, the `tool_call_update` with a terminal status as `result`, and drops the others. It writes the `prompt` entry itself when it sends. It stamps each entry's `at` from the pylon's clock, and writes a `usage` entry from the prompt answer's `usage`.

**A load replays.** `session/load` sends the whole earlier conversation again as updates, before the load's answer. The bridge drops every update it receives before a load answers. Without that rule each restart would append the conversation to the log again.

**The model is set after the session exists.** `agy acp` has no `--model`. The bridge calls `session/set_model` after `session/new` or `session/load` when the worker names a model. It checks the model against the session's `availableModels` first, and fails the start with that list when the model is not in it.

**A session without models is a failed sign-in.** In W0, with a token that Google refuses, `session/new` answers without `models`. The prompt that follows answers `end_turn` after 51 ms, with an error text as its reply. So the bridge fails the start when `session/new` answers without `models`, and reports no turn.

### Why ACP, and what the spike showed

The Antigravity CLI is installed on the machine this page was written on. `agy` was 1.5.20 at the first spike and 1.5.25 at the interrogation. Three observations decided the transport.

It stores each conversation as a SQLite file under `~/.gemini/antigravity-cli/conversations/`. The Claude worker reads an append-only JSON-lines file from a byte offset. That reader cannot follow a SQLite file.

`agy acp` starts an Agent Client Protocol server on stdio. A throwaway script sent it `initialize`, `session/new`, `session/prompt`, and in a second process `session/load`. The output, cut:

```
   154ms initialize -> {"protocolVersion":1,"agentCapabilities":{"loadSession":true, ...},
                        "authMethods":[{"id":"oauth-personal"},{"id":"oauth-business"},{"id":"gemini-api-key"},{"id":"agent-platform"}]}
  1294ms session/new -> {"sessionId":"b05377ba-...","models":{"availableModels":[{"modelId":"gemini-4-neon-high"}, ...]}}
  4492ms NOTIFY session/update agent_message_chunk {"content":{"type":"text","text":"ok"}}
  4684ms NOTIFY session/update usage_update {"used":11294,"size":1048576}
  4903ms session/prompt -> {"stopReason":"end_turn","usage":{"inputTokens":11259,"outputTokens":35, ...}}
```

The second process loaded the session, received the first turn again as `user_message_chunk` and `agent_message_chunk`, and the agent recalled its earlier reply.

So the protocol gives a worker driver what the Claude worker gets from hooks and a transcript parser: an explicit turn end, streamed replies, token counts, a model list and a resume. No code is specific to Antigravity.

The first spike ran a one-word prompt with no tool call. It was throwaway and is deleted. The interrogation went further on the same laptop, with a Google login, and kept its probes and recorded logs.

These held:

- A turn that runs a tool, with every permission request allowed, ends with `end_turn`.
- `session/cancel` during a command answers the prompt with `cancelled`, and the session takes the next prompt.
- A command that runs for 12 s holds its turn open for that time.
- After the agent is killed, `session/load` in a new process recalls the turn.
- The byte-offset reader follows a log that a process appends to.

These broke, and the section above gives the bridge's rule for each: overlapping prompts, chunked updates with a replay on load, and the missing `--model`.

All of that ran on a laptop. [What this page could not check](#what-this-page-could-not-check) lists what stays open, and W0 is the pull request that closes it in a pylon.

"Neon agents" on this page means the Antigravity CLI on a `gemini-4-neon-*` model, which `agy models` lists. That reading is a guess at the person's words.

### Shapes rejected

- **A third agent kind beside the Nexus agent and the Claude worker.** It gets its own tables, wire shape and renderers, and each of the 46 branch sites gains a third arm.
- **The `terminal` driver for Antigravity.** Its conversations are SQLite files, as above.
- **Every worker over ACP, Claude included.** It would delete the `terminal` driver. Claude Code offers no ACP server of its own, so it needs a third-party adapter, and the person loses the terminal they attach to. It may be worth a look once the `acp` driver has run for a while. It is not in this plan.
- **A configuration file that defines everything.** A transcript parser is code. The goal is one definition and, at most, one module in one folder.
- **One log line per ACP update.** The updates have no IDs, so the control plane could not join a reply's chunks or drop a replay. The bridge is the one place that sees their order.

## Definition of done

Each line is a check that can fail.

- **Personal.** `rg -n "anki-cards|voxcraft|macmini-handoff|poteto" src images deploy docs/cli.md --glob '!*.test.*'` prints nothing. A `control.json` with no `imageBuildNode` builds images on the control plane's own node. `images/pylon/claude-managed-settings.json` is `{}`. With the operator's `control.json`, the launch-plan snapshots from R0 differ from trunk's in two named ways only: the place of one paragraph in `PYLON.md` (S4), and a builder's effort (R3).
  - Status on 2026-12-06: the `rg` printed nothing on main at `5569413a`, and the managed settings file is `{}`. A real build on the control node with no `imageBuildNode`, and the snapshot comparison with the operator's `control.json`, are not shown. W8's rename is a third snapshot difference.
- **Harness.** A harness that exists only in `control.json` runs as a builder on the local stack. The pull request that adds Antigravity changes one definition entry, its pins and their schema, docs and snapshots, by `git diff --stat`.
  - Status on 2026-12-06: `fake-acp`, defined only in the local stack's `control.json`, ran as a thread's worker in the builder seat, but it builds nothing. The Antigravity pull request (#866) also changed `launchers.ts` and `HarnessLogin`, and no pins.
- **Worker.** On a VM host, an Antigravity builder on a Neon model that is not its account's default opens a pull request, and a Claude reviewer reaches a verdict on it. Then the two swap seats.
  - Status on 2026-12-06: shown on the real install in `docs/verification/plug-and-play/W9.md`, both ways, on `gemini-4-neon-xhigh`. No line from Google's side names the model.
- **Install.** A fresh Debian 12 machine and a client reach a first reply from a tagged release, with a Claude credential only. Every command typed is in the quickstart or was printed by the installer.
  - Status on 2026-12-06: not shown, and this plan will not show it. The owner skipped I5 on 2026-12-06, and it was not run.

## Landing order and dependencies

The riskiest unknown goes first, beside the baseline that every later check compares against. "Person" marks a pull request that changes what a user types or sees. It waits for the person's review before it merges.

| ID | Change | Depends on | Person |
| --- | --- | --- | --- |
| W0 | Spike: Antigravity over ACP in a VM pylon | none | |
| R0 | Launch-plan snapshots | none | |
| S1 | Docs match the code | none | |
| S2 | Personal leave-outs move to the person's CLI config | none | yes |
| S3 | Nexus's own reserved cases apply to the release repository only | none | |
| S4 | `guideFile` can replace the pre-pull-request review section | R0 | yes |
| S5 | The built-in review section goes | S4, and the operator's `guideFile` | yes |
| S6 | The repository's managed settings are empty | R3, and the operator's `claudeManagedSettingsFile` | yes |
| S7 | `imageBuildNode` defaults to the control plane's own node | the operator's `imageBuildNode` | yes |
| R1 | Seats and one resolver, defaults only | R0 | |
| R2 | `roles` in `control.json` and the project record | R1 | yes |
| R3 | Model and effort come from the seat, and denied models from the install | R1, H1 | yes |
| R4 | `imagePins` overrides a tool's pins | none | |
| R5 | `nexus config show` | R2 | yes |
| H1 | One registry of harness definitions | R0 | |
| H2 | The image installs from definitions | H1, R4 | |
| H3 | Setup sync reads its file list from definitions | H1 | yes |
| H4 | Logins come from definitions | H1 | |
| H5 | Harness IDs are open strings on the wire | H1 | |
| H6 | `harnesses` in `control.json` | H2, H4, H5 | yes |
| H7 | Antigravity as a built-in definition, sessions only | H6, H8, W0 | |
| H8 | Sign in with Google for Antigravity, held outside the pylon | H4, W0 | yes |
| W1 | `WorkerEntry` | none | |
| W2 | The worker row names its harness | W1, H1 | |
| W3 | The probe's driver interface, with `terminal` behind it | W2 | |
| W4 | The ACP bridge in the pylon image | W0, W3 | |
| W5 | The control plane starts, messages and reads an ACP worker | W1, W4, H6 | |
| W6 | The CLI, the dashboard, roles and reviews take any worker harness | W5, R2 | yes |
| W7 | The dashboard and the CLI show any worker | W5 | yes |
| W8 | Rename `claude` to `worker` on the wire and in the registry | W6, W7 | yes |
| W9 | Acceptance: Antigravity and Claude in both seats | W6, W7, H7 | |
| I1 | The release repository is configuration | none | |
| I2 | Tags, and `nexus deploy latest` | I1, W8 | yes |
| I3 | The control plane starts without a Nexus agent login | R2, W6 | yes |
| I4 | First-run fixes | none | |
| I5 | A real fresh install from a tag | I2, I3, I4 | |

W0, R0, S1, S2, S3, S7, R4, W1, I1 and I4 branch from trunk. Expect two rebases among them. R4, I1 and S7 each edit `configSchema` in `src/control/main.ts`, and S1 and S2 both edit `docs/cli.md`. H1 and W3 both edit `src/probe/guest/launchers.ts` and `src/probe/guest/sessions.ts`, so W3 waits for H1 through W2.

The merge policy's own holds still apply, whatever the "Person" column says. A change under `images/`, to `src/control/schema.ts`, or to logins, secrets or egress holds for the person. H8 changes logins, secrets and egress, so it holds for the person. A check of the first draft against the policy put R1, S3, S4, W2, H1, H2, H4, W4, I1 and I4 in that set. That check has not run on this version. S5 came from S4, S6 from R3, S7 from I4, and H5 and H6 from the first draft's H5. Treat each of those five as held until the check runs again. A registry migration cannot be rolled back past, so W2 and W8 are one-way.

`src/contracts.snapshot.json` pins which reserved cases each file can hold for. It does not pin the wire. A pull request that adds a file under `images/` or `src/` updates it with `NEXUS_UPDATE_CONTRACTS=1`.

### Configuration keys are one-way

`configSchema` is strict, so a control plane refuses to start on a `control.json` that holds a key it does not know. Seven pull requests add a key.

| Key | Added by |
| --- | --- |
| `guideFile` | S4 |
| `roles` | R2 |
| `claudeManagedSettingsFile` | R3 |
| `imagePins` | R4 |
| `harnesses` | H6 |
| `antigravityClientFile` | H8 |
| `releaseRepository` | I1 |

Set a key only after its pull request is deployed. Remove the key before a rollback past that pull request, or the control plane will not start.

Two keys replace behaviour that is in the code today. Each takes two pull requests, so that the operator's install never runs without the behaviour. S4 adds `guideFile` while the built-in section stays, the operator sets the key, and S5 deletes the section. R3 adds `claudeManagedSettingsFile` while the repository's file stays, the operator sets the key, and S6 empties the file. S7 uses a key that exists today, so the operator sets it before S7 lands.

### Rigs

Live checks use one of two rigs. The local stack is the one `.claude/skills/verify-nexus` starts: a real control plane and probe, Docker pylons and a scripted model. The VM host is a real install with VM pylons and real logins.

A fake ACP agent is the worker on the local stack from W4 on. It replays logs recorded from `agy`, and it answers a running prompt early when a second prompt arrives, as `agy` does. A fake that only echoes would pass a bridge that reports turns wrong.

A perf check names a number only where the pull request touches a timed path. Measure the trunk baseline first.

## Phase 0: the unknown and the baseline

### W0: Antigravity over ACP in a VM pylon

Landed as #840 (29e704eb).

- [x] Depends on: nothing.
- [x] Files: `interrogate/acp-worker/`, new, which holds the probes, their recorded logs and a `README.md`. Nothing under `src/`. Start from the interrogation's probes in `.claude/worktrees/agent-ac501c7ca71d2b79e/tmp-acp/`. Copy that folder before the worktree is removed. `node tmp-acp/feed.ts` replays its logs.
- [ ] Change: run `agy acp` as `user` in a VM pylon. Sign in with the `gemini-api-key` method from a secret grant whose value is a placeholder. Run a turn that edits a file and runs a command. Send `session/cancel` during a second turn. Pause and wake the pylon, then `session/load`. Then run six probes: two overlapping prompts, the chunking of a long reply, the replay on a load, a turn after `session/set_model`, a usage limit if one can be reached, and a `session/new` that asks for a conversation ID of the caller's choice.
  - Departs: the spike signed in with the person's Google login, not `gemini-api-key`, and the README says the usage limit was "Not attempted".
- [x] Result: the README lists each call's outcome, the hosts the turns reached, whether an API key reaches the Neon models, and the install artifact with its SHA-256. It says whether a turn after `session/set_model` ran on the model that was set, and how that was read.
- [x] Unit: none. A spike has no unit.
- [ ] Live: VM host. It passes when the tool turn ends with `stopReason: "end_turn"`, the egress log shows no refused host, the loaded session recalls the first turn, and a turn runs on a model that `session/set_model` set.
  - Owed: an egress log with no refused host. The README records two refused hosts, which no turn needs.
  - Ran: the rest, in `interrogate/acp-worker/README.md`.
- [x] Perf: record the `initialize` latency and the time to the first `agent_message_chunk`. The laptop measured 154 ms and 4.5 s. A spike records and does not fail on a number.
- [x] If it fails: stop W4 to W9 and bring the README to the person. H7 does not need ACP.
- [ ] Ran on 2026-12-05 with the person's Google login instead of an API key. It passed its Live box. The record is `interrogate/acp-worker/README.md`.
  - Departs: two hosts were refused, so the Live box above stays open.

### R0: launch-plan snapshots

Landed as #833 (3dbcf8d5).

The first draft had one test that started threads through the API's test kit. That kit runs no control loop, and the launch arguments and the seed are built in probe code. So the test could not have recorded a launch. R0 is two tests, joined by the commands that one records and the other reads.

- [x] Depends on: nothing.
- [x] Files: `src/control/launch-plan.test.ts`, `src/control/launch-plan.snapshot.json`, `src/probe/guest/launch-plan.test.ts` and `src/probe/guest/launch-plan.snapshot.json`, all new.
- [x] Change, control plane: `src/control/launch-plan.test.ts` runs the control plane's loop against a fake probe, as `src/control/loop.test.ts` does. For each row of the matrix it records the spawn job's boot inputs with the full text of `PYLON.md` and `pylon.json`, the job's `initialSession`, each `open-session` command, and the reviewer's and second reviewer's starts.
- [x] Change, probe: `src/probe/guest/launch-plan.test.ts` feeds those `initialSession` and `open-session` entries to the real probe, with the fake guest and the fake Herdr Core of `src/probe/guest/sessions.test.ts`. It records the `terminal.run` arguments, and what the seed does to a `settings.json` in a temporary folder.
- [x] Matrix: builder (Nexus agent, Claude worker), Claude grant (yes, no), install (solo, shared), prefix (set, unset), second review (on, off). Plus four starts that name no agent: `--message` alone and `--title` alone, each on a solo and a shared install.
- [x] Result: a later refactor shows an empty snapshot diff. A behaviour change shows only its intended lines.
- [x] Unit: both tests pass on trunk. The first fails when `defaultClaudeModel` is edited by hand. The second fails when a flag is added to the launcher table.
- [x] Live: none. It adds tests only.
- [ ] Perf: the two tests add under 5 s to `npm test`, by `node --test` on the files.
  - Owed: every run under 5 s. The median is 4.2 s, and one of 7 runs took 5.3 s.
  - Ran: #833's description.

## Phase S: subtract the personal residue

### S1: docs match the code

Landed as #828 (4c8f50b0).

- [x] Depends on: nothing.
- [ ] Files: `docs/cli.md` (the `/poteto-mode` example near line 1298, the harness list near line 152, the `anki-cards` example at line 250), `.claude/skills/nexus/references/commands.md`, `docs/data-model.md` (harness list near line 51), `docs/design.md` (lines 13 to 33 and 216, a survey's reading).
  - Departs: `docs/design.md` line 216 is unchanged, and its lines 36 and 730 changed too.
- [ ] Change: the examples use a neutral prefix and a neutral skill name, the harness lists name Codex, and the design says a thread has a Nexus agent, a worker or neither.
  - Departs: the `anki-cards` sentence names the rule's source, not a neutral skill, since the entry stayed until S2.
- [x] Result: no doc says a prefix is the default.
- [x] Unit: `node --test src/docs.test.ts`.
- [x] Live: none. Text only.
- [x] Perf: none. No code path changes.

### S2: personal leave-outs move to the person's CLI config

Landed as #839 (99f1264a).

- [x] Depends on: nothing.
- [ ] Files: `src/setup-rules.ts`, `src/cli/config.ts`, `src/cli/setup-capture.ts`, `src/cli/commands/setup.ts`, `src/image/agent-setup.ts`, `docs/cli.md`.
  - Departs: `docs/contracts/usage.md` changed too, outside the box, because a review asked for it.
- [x] Change: `leaveOuts` keeps the two Nexus clients, which recurse inside a pylon. `~/.config/nexus/cli.json` gains `leaveOut`, a list of `{ kind, name, why }`. `nexus setup sync` and `node src/image/agent-setup.ts` both read it. The operator moves their six entries there.
- [x] Result: on a machine with no `leaveOut`, `nexus setup sync` uploads a skill named `anki-cards`. With the entry, the command lists the skill as left out, with its reason.
- [x] Unit: `node --test src/cli/setup-capture.test.ts src/cli/nexus-setup.test.ts`.
- [x] Live: local stack as `bob`. Sync a home folder that holds a skill named `anki-cards`, with and without the entry, and read `nexus setup show`.
- [x] Perf: none. One more file read on a command a person runs by hand.

### S3: Nexus's own reserved cases apply to the release repository only

Landed as #831 (582f0ddb).

- [x] Depends on: nothing. Confirm the survey's reading first: `reservedCases` in `src/contract/reserved.ts` reaches every project's reviewer.
- [ ] Files: `src/contract/reserved.ts`, `src/control/prompts.ts`, `src/control/policy.ts`, `docs/merge-policy.md`.
  - Departs: `src/control/policy.ts` is unchanged, since the code already applies path holds to the release repository only.
- [x] Change: a reviewer of another project is told about `secrets`, `egress`, `auth`, `destructive-migration` and `irreversible`. `tailnet`, `image-rebuild` and `cli-breaking` are named for the release repository only.
- [x] Result: a review of project `spoon` no longer holds a change for a pylon image rebuild.
- [x] Unit: `node --test src/control/review.test.ts src/docs.test.ts`.
- [x] Live: local stack with `NEXUS_VERIFY_REVIEWS=1`. The reviewer's brief for `verify/spoon#1` names five cases.
- [x] Perf: none.

### S4: `guideFile` can replace the pre-pull-request review section

Landed as #845 (ce10bb54).

The "Review before a pull request" section is not all static. One paragraph says how the pylon's logins bear on the review, in three variants by the pylon's ChatGPT grant. A file cannot hold a paragraph that differs per pylon, so the section splits.

- [x] Depends on: R0.
- [x] Files: `src/control/overlay.ts`, `src/control/main.ts`, `deploy/control.example.json`, `deploy/README.md`, the R0 snapshots.
- [x] Change: the per-pylon paragraph moves to the guide's Logins section, reworded so that it names no reviewer tool. `control.json` gains `guideFile`, a Markdown file. When the key is set, the file's text takes the built-in section's place, after Logins. When the key is unset, the built-in section stays. The operator's file holds the section's static instructions.
- [x] Result: the operator's `PYLON.md` changes in exactly one way, which is where that paragraph sits. An install without the key sees the same change and nothing else.
- [x] Unit: the overlay's tests. R0 records the full text of `PYLON.md`, so its diff shows the moved paragraph and nothing else. This pull request adds a snapshot row with `guideFile` set.
- [ ] Live: local stack. `nexus exec <thread> -- cat ~/.nexus/PYLON.md` with and without `guideFile`.
  - Owed: the read without `guideFile` on S4's code. S5 removed that state, so it cannot run on main now.
  - Ran: the read with `guideFile` set, on the local stack, in #861's description.
- [x] Perf: none.

### S5: the built-in review section goes

Landed as #861 (4499e2ca).

- [x] Depends on: S4, deployed, and the operator's `control.json` with `guideFile` set.
- [x] Files: `src/control/overlay.ts`, `deploy/README.md`, the R0 snapshots.
- [x] Change: delete the built-in "Review before a pull request" section. With no `guideFile`, the guide has no such section.
- [x] Result: a new install's `PYLON.md` names no reviewer tool.
- [x] Unit: the overlay's tests. The snapshot rows with no `guideFile` lose the section. The row with `guideFile` set is unchanged.
- [x] Live: local stack. `nexus exec <thread> -- cat ~/.nexus/PYLON.md` with no `guideFile` shows no review section.
- [x] Perf: none.

### S6: the repository's managed settings are empty

Landed as #863 (3997a436).

- [x] Depends on: R3, deployed, and the operator's `control.json` with `claudeManagedSettingsFile` set to a file with today's content.
- [ ] Files: `images/pylon/claude-managed-settings.json`, `deploy/README.md`.
  - Departs: `docs/cli.md` changed too, outside the box, at round 1 of review.
- [x] Change: the repository's file becomes `{}`. Removing `deniedModels` alone is not enough, because `availableModels` with `enforceAvailableModels` is an allowlist that Claude Code enforces in the pylon.
- [x] Result: a new install can start a worker on any model its Claude Code offers. The operator's install is unchanged.
- [x] Unit: `node --test src/image/`, and the start's test from R3 with no file set.
- [ ] Live: build node. Build and roll out an image with no `claudeManagedSettingsFile`. A start with `--model` set to a model the old file refused is accepted, and Claude Code in the pylon runs on it.
  - Owed: the whole box, on an install without `claudeManagedSettingsFile`. Not run, since the owner skipped I5.
- [x] Perf: none.
- [x] The change is under `images/`, so it holds for the person and needs an image build and rollout.

### S7: `imageBuildNode` defaults to the control plane's own node

Landed as #837 (b51fa0a3).

The installer already writes `imageBuildNode` into a new `control.json` (`src/deploy/setup.ts`, near line 399). So a new install never meets the default. The default matters for one group: an existing `control.json` that lacks the key. The operator's is one of them.

- [ ] Depends on: the operator adds `"imageBuildNode": "infra-testbench"` to their `control.json` first. The key exists today, so no pull request comes before this one.
  - Not met first: the first image build after S7 failed on `rj-firebat` until the operator set the key (the orchestrator's log).
- [x] Files: `src/control/main.ts`, `src/deploy/setup.test.ts`, `deploy/README.md`.
- [x] Change: `imageBuildNode` defaults to the control plane's own node, which `self` in `control.json` names. `defaultImageBuildNode` goes. `deploy/README.md` says that an install whose `control.json` lacks the key now builds on its control node.
- [x] Result: no install builds on a node named after the operator's machine unless its config says so.
- [x] Unit: the config default's test. Rewrite the case "a rerun over a config without imageBuildNode leaves image builds on the default node" in `src/deploy/setup.test.ts` for the new default.
- [ ] Live: local stack. `nexus image build` with no `imageBuildNode` builds on the control node.
  - Owed: a real image build on the control node of an install whose `control.json` lacks the key.
  - Ran: the routing, with fake probes, in #837's description.
- [x] Perf: none.

## Phase R: roles

### R1: seats and one resolver, defaults only

Landed as #843 (c5195525).

- [x] Depends on: R0.
- [x] Files: `src/protocol/roles.ts`, new. `src/control/review.ts`.
- [ ] Change: add `Seat`, `Roles`, the two default tables and `resolveRoles`, which returns a `ResolvedSeat` for each role. `reviewerFor`, `secondReviewerFor` and `ownersReviewer` call the resolver with the default table of the install's mode.
  - Departs: `ResolvedSeat` always has a model and only the second seat can be null, and `Agent` is `"nexus" | "claude-code"` until H1.
- [x] Result: nothing a user can see.
- [x] Unit: a table test over the R0 matrix. The R0 snapshot diff is empty. Three tests in `src/control/review.test.ts` pass with no edit: "a review whose rule asks for a second reviewer that no other model can run", "on a shared install the person's review runs one Claude worker", and "a solo install with the same project still reviews". Each name is the start of the test's full name.
- [x] Live: local stack with `NEXUS_VERIFY_REVIEWS=1`. A review of `verify/spoon#1` starts the same reviewer as trunk.
- [x] Perf: none. The resolver runs once per start.

### R2: `roles` in `control.json` and the project record

Landed as #853 (ef57c70e).

- [x] Depends on: R1.
- [ ] Files: `src/control/main.ts`, `src/contract/projects-parse.ts`, `src/control/project.ts`, `src/cli/commands/projects.ts`, `deploy/control.example.json`, `deploy/README.md`, `docs/cli.md`, `docs/merge-policy.md`.
  - Departs: `docs/design.md` changed too, outside the box, because a review asked for it (`f1143dc0`).
- [ ] Change: `control.json` and a project each take an optional `roles`, and `secondReviewer` may be null. `nexus project edit --reviewer-agent <agent>[:<model>]` and `--second-reviewer-agent` set a project's seats. `--second-reviewer` keeps its meaning, which is when a second reviewer runs. A reviewer seat whose agent cannot run, such as one with no login, refuses the review with the reason. A second reviewer seat whose agent cannot run does not refuse. The review starts without it and holds its landing for the person to waive.
  - Departs: a layer holds `reviewer` and `secondReviewer` only, and `control.json` refuses `roles.builder`.
- [x] Result: a project can keep its reviewer on Claude whatever its builder is.
- [x] Unit: the parsers' tests, and resolver cases for each layer and for each kind of seat that cannot run.
- [x] Live: local stack with reviews on. Set the project's reviewer, request a review, and read the reviewer thread's agent and model from `nexus show --json`.
- [x] Perf: none.

### R3: model and effort come from the seat, and denied models from the install

Landed as #851 (8dceb2cd).

- [x] Depends on: R1, H1.
- [ ] Files: `src/protocol/models.ts`, `images/pylon/nexus-contract.ts` (`PylonInfo`), `src/probe/pylon-api.ts` (`pylonInfoSchema`), `src/control/overlay.ts` (it writes `pylon.json`), `src/control/claude-launch.ts`, `src/probe/guest/launchers.ts`, `src/probe/guest/sessions.test.ts`, `src/contract/threads-parse.ts`, `src/control/threads.ts`, `src/control/main.ts`, `src/image/recipe.ts`, `src/control/doctor.ts`, `deploy/README.md`, `docs/merge-policy.md`, `docs/design.md`.
  - Departs: `src/control/claude-launch.ts` is unchanged, since it already sends the model.
- [x] Change, effort: a pylon's effort is fixed when its thread starts, so it travels in `pylon.json`, which the control plane writes. The seed in `launchers.ts` reads it there. `open-session` gains no field. One place then covers all three launch paths: the spawn job's `initialSession`, an `open-session` command, and a relaunch after a wake. The seed writes the seat's effort when the seat names one. Without one, it keeps a synced `effortLevel`, and writes `high` when there is none.
- [x] Change, denied models: `control.json` takes `claudeManagedSettingsFile`, which an image build reads in place of the repository's file, as `agentSetupFile` replaces the manifest. The `fableModel` pattern leaves `threads-parse.ts`. The control plane's start refuses a model by the `deniedModels` of the file the install uses, and its message names the file. The repository's file stays as it is until S6, so an install without the key refuses what it refuses today.
- [x] Matching rule: a model is denied when its ID, less a leading `claude-`, starts with a `deniedModels` entry that is followed by the ID's end, `-` or `[`. Case does not count. That is today's pattern with the entry as a variable. A lookup of the exact ID would let `claude-fable-5-2` through.
- [ ] The seed keeps a synced `model` unless that file denies it.
  - Departs: a reviewer's seed writes the seat's model over a synced one.
- [x] Result: `roles.builder.effort` of `xhigh` reaches Claude's settings in the pylon. A builder with no seat effort runs at the effort its owner synced. A second reviewer still runs at `high`.
- [x] Unit: `fable`, `claude-fable-5-2` and `Fable[1m]` each refuse under the operator's file, and none refuses under `{}`. The seed's test is rewritten for the three layers. The R0 snapshots change in `pylon.json` and in the builder's seed only.
- [ ] Live: local stack. Sync a `settings.json` with `"effortLevel": "low"`. Read `~/.claude/settings.json` in a builder's pylon and in a second reviewer's, once on a fresh pylon and once after a pause and wake. Start with `--model` set to a denied model, with and without `claudeManagedSettingsFile`.
  - Owed: the synced `effortLevel` read in a builder's and a second reviewer's pylon, fresh and after a wake, and the denied start without the key.
  - Ran: the denied start with the key, on the real install, in a #851 comment.
- [x] Perf: none.
- [ ] The image holds the managed settings, so a changed file needs an image build and rollout before a pylon follows it. Until then the control plane refuses by the new file while pylons still run the old one. `nexus doctor` says when the two differ.
  - Departs: `nexus doctor` compares recipe IDs, so it warns on any image drift, not only on the managed settings.

### R4: `imagePins` overrides a tool's pins

Landed as #829 (283c2ffa).

- [x] Depends on: nothing.
- [ ] Files: `src/control/main.ts`, `src/image/recipe.ts`, `src/image/build.ts`, `src/protocol/images.ts`, `src/control/doctor.ts`, `deploy/README.md`.
  - Departs: `src/image/build.ts` is unchanged, since `buildImage` already re-parses the job's pins.
- [x] Change: `control.json` takes `imagePins`, merged over `images/pylon/pins.json` at build time. `src/protocol/images.ts` declares each tool's group of pins. Codex's group is `codex`, `codexSha256` and `codexLinuxX64Sha256`. An override that names one pin of a group must give every pin of that group. `nexus doctor` names each override, and says that the transcript parser was written against the release's Claude Code.
- [x] Result: an install moves to a newer Claude Code without a commit to the repository.
- [x] Unit: `node --test src/image/` for the merge. An override of `codex` and `codexSha256` without `codexLinuxX64Sha256` refuses and names the missing pin.
- [ ] Live: build node. `nexus image build --wait` with `imagePins.claudeCode` set, roll out, then `claude --version` in a pylon.
  - Owed: a build with `imagePins.claudeCode` set, then `claude --version` in a pylon.
- [ ] Perf: image build wall time, by `time nexus image build --wait`, twice on trunk and twice on the branch. It fails above 10% over trunk.
  - Owed: two timed builds on trunk and two on the branch.

### R5: `nexus config show`

Landed as #860 (c3c968dc).

- [x] Depends on: R2.
- [ ] Files: `src/cli/commands/config.ts`, new. A route under `src/control/api/`, `src/contract/`, `src/control/api/auth-matrix.txt`, `src/cli/completion.ts`, `docs/cli.md`.
  - Departs: `src/cli/completion.ts` is unchanged, since completion comes from the command registry.
- [x] Change: one read-only command prints the resolved roles, pins and harnesses, and where each value came from: the default, `control.json`, or the project.
- [x] Result: a person can see why a thread ran on a model.
- [x] Unit: the route's test and the docs test for the command table.
- [ ] Live: local stack. A value set in `control.json` shows `control.json` as its source, with `--project` and without.
  - Owed: the same read on the local stack.
  - Ran: the real control plane and CLI with no probe, in #860's description.
- [x] Perf: none.

## Phase H: harness definitions

### H1: one registry of harness definitions

Landed as #842 (e56b6da0).

- [x] Depends on: R0.
- [ ] Files: `src/protocol/harnesses.ts`, new, which absorbs `agentKinds`. `src/probe/guest/launchers.ts`, `src/probe/guest/sessions.ts`, `src/control/project.ts`, `src/contract/projects-parse.ts`, `src/probe/pylon-api.ts`, `src/contract/logins.ts`, `src/control/dashboard/thread-page.ts`, `src/cli/commands/threads.ts`, `src/control/agent-usage.ts`, `images/pylon/agent-setup/manifest.ts`, and every other file that imports `agent-kinds.ts` (`rg -l agent-kinds src`).
  - Departs: `agent-kinds.ts` stays, and `src/contract/logins.ts`, `src/control/agent-usage.ts` and the setup manifest are unchanged.
- [ ] Change: the data of each built-in moves into one `HarnessDefinition`. That includes `sessionFlags`, `sessionLabel`, `oneTerminal` and whether a launch takes a prompt, which the first draft's schema had no place for. Function slots stay in `launchers.ts`, keyed by ID. Every parallel list is derived: the three `LoginKind` copies, `newSessions`, the CLI's help string.
  - Departs: `command` sits in `session`, a `menu` field is added, and `install`, `worker`, `models` and `setup` wait for later sections.
- [x] Result: nothing a user can see.
- [x] Unit: `npm test` and `npm run typecheck`. The R0 snapshots are unchanged. One new test walks every data field of each built-in's old `agentKinds` entry and launcher row, and fails when a field has no place in the definition. The interrogation's `tmp-probe/h1-fields.ts` in `.claude/worktrees/agent-a0336d5b95c610293/` is that walk as a script.
- [ ] Live: local stack. `nexus session open <thread> --harness shell` and the thread page's new-session menu behave as on trunk.
  - Owed: the thread page's new-session menu clicked in a browser, against trunk.
  - Ran: `shell` on the local stack in `docs/verification/plug-and-play/H1.md`, and each harness on the real install in a #842 comment.
- [x] Perf: none.

### H2: the image installs from definitions

Landed as #854 (b9c47bce).

- [x] Depends on: H1, R4.
- [ ] Files: `images/pylon/Dockerfile`, `images/pylon/pins.json`, `src/protocol/images.ts`, `src/image/build.ts`, `src/image/recipe.ts`.
  - Departs: `images/pylon/pins.json` is unchanged, and `src/protocol/harnesses.ts` gains the `install` field.
- [x] Change: the build writes the definitions' `install` entries into its context. One Dockerfile step installs each `npm` and `archive` entry, and checks each digest. The hand-written steps for Claude Code and pi go. Codex's step stays, and its definition names it as a `recipe`.
- [x] Result: a new definition with an `npm` or `archive` install needs no Dockerfile edit.
- [x] Unit: `node --test src/image/`.
- [x] Live: build node. `claude --version`, `pi --version` and `codex --version` in a pylon print the pins.
- [ ] Perf: build wall time and image size against trunk. It fails above 10% on time or 2% on size.
  - Owed: build wall time and image size against trunk.

### H3: setup sync reads its file list from definitions

Landed as #852 (b613121a).

- [x] Depends on: H1.
- [ ] Files: `src/contract/setup.ts`, `src/cli/setup-capture.ts`, `src/setup-bundle.ts`, `src/control/api/setup-routes.ts`, `src/backends/owner-setup.ts`, `src/setup-scrub.ts`, `src/cli/commands/setup.ts`, `src/version.ts`, `docs/cli.md`.
  - Departs: `setupFiles` lives in a new `src/setup-files.ts`, since a contract module may not load it.
- [x] Change: `setupFiles` is built from each definition's `setup.files`. The bundle's `codexSkills` field becomes `skills`, keyed by harness. The wire changes, so the contract version moves and the CLI and the control plane deploy together.
- [x] Result: a new definition's config folder syncs with no edit to the sync.
- [x] Unit: `node --test src/cli/nexus-setup.test.ts src/control/api/setup-routes.test.ts src/setup-scrub.test.ts`.
- [ ] Live: local stack as `bob`. Sync, start, and find each file in the pylon.
  - Owed: the box on the local stack as `bob`: sync, start, and find each file in the pylon.
  - Ran: one synced file in a real-install pylon, in a #874 comment.
- [x] Perf: `nexus setup sync` wall time on the same home folder. It fails above 10% over trunk.

### H4: logins come from definitions

Landed as #848 (5b782949).

- [x] Depends on: H1.
- [ ] Files: `src/protocol/secret-grants.ts`, `src/control/login-flows.ts`, `src/control/logins.ts`, `src/control/api/login-routes.ts`, `src/control/owner-logins.ts`, `src/cli/commands/logins.ts`.
  - Departs: `src/control/logins.ts`, `owner-logins.ts` and `login-flows.ts` are unchanged.
- [ ] Change: a sign-in that is a key in an environment variable is data: the grant, the variable and the hosts. `nexus login <harness>` stores one. The ChatGPT and Claude flows stay code, named by `signIn.login`.
  - Departs: a key is stored as the person's own secret, and key logins exist only on a shared install.
- [x] Result: a harness that signs in with an API key needs no login code.
- [x] Unit: the logins' tests, with a definition made in the test.
- [x] Live: local stack with `NEXUS_VERIFY_PEOPLE=1`. `nexus login` for a key-based definition, then `nexus logins` lists it.
- [x] Perf: none.

### H5: harness IDs are open strings on the wire

Landed as #850 (d17eff5d).

The first draft's live check for `harnesses` could not have passed. `sessionHarnessSchema` is an enum of four names, so every schema that uses it refuses `node-repl`. This pull request opens the ID first, with no new harness.

- [x] Depends on: H1.
- [ ] Files: `src/protocol/harnesses.ts`, `src/contract/pylon-parse.ts` (`sessionSchema`), `src/protocol/commands.ts` (`open-session`), `src/protocol/observations.ts`, the paused-session schema that `list()` reads in `src/backends/pylon-vm/pylon-vm-backend.ts` (near lines 466 to 474) and in `src/backends/docker-backend.ts`, `src/cli/commands/threads.ts` (the `--harness` help), `src/probe/guest/sessions.ts`, `src/control/api/`.
  - Departs: `agent-kinds.ts`, `docs/cli.md` and `docs/design.md` changed, and the backends and `threads.ts` did not.
- [x] Change: each of those schemas checks a harness ID by a pattern, not by the enum. The known-set check moves to where the definitions are known. The control plane's API refuses an unknown ID and names the known ones. The probe refuses a command for an ID that its pylon has no definition for. A stored record with an unknown ID lists as it is and is not relaunched.
- [x] Result: nothing a user can see, except the refusal's wording.
- [x] Unit: the API refuses `--harness nope` and lists the four names. A paused-session file that holds one unknown ID lists every session, and the node's list does not fail. The R0 snapshots are unchanged.
- [x] Live: local stack. `nexus session open <thread> --harness nope` refuses with the known names. `nexus session open <thread> --harness shell` works as on trunk.
- [x] Perf: none.

### H6: `harnesses` in `control.json`

Landed as #857 (34f2cd05).

- [x] Depends on: H2, H4, H5.
- [ ] Files: `src/control/main.ts`, `src/protocol/harnesses.ts`, `src/protocol/spawn.ts` (`BootInputs`), `src/protocol/jobs.ts`, `src/backends/pylon-boot.ts`, `src/backends/pylon-vm/pylon-vm-backend.ts`, `src/backends/docker-backend.ts`, `src/probe/guest/sessions.ts`, `src/probe/guest/session-wake.ts`, `src/image/recipe.ts`, `src/control/doctor.ts`, `deploy/README.md`.
  - Departs: `src/backends/pylon-boot.ts` and `src/probe/guest/session-wake.ts` are unchanged.
- [ ] Change: `control.json` takes `harnesses`, parsed with the built-ins' schema, data fields only. A pylon's definitions travel in its `BootInputs`, so no node needs its own copy. The backend also stores them beside the pylon's paused-session file at spawn, and reads them at wake, because `list()` and a wake after a probe restart have no `BootInputs`. `harnessOf`, the relaunch after a wake and the boot sign-in read them. The image recipe installs each one. `nexus doctor` names a definition that the current image does not hold, and lists the hosts each definition's `signIn.hosts` adds to egress. `shared` defaults to false.
  - Departs: the shape follows the code, with hosts in `signIn.grants[].hosts`, and the boot sign-in stays per built-in.
- [x] Result: an admin adds an agent by editing one file and rebuilding the image.
- [x] Unit: the schema's refusals: a `terminal` driver, `prompt: true`, a `recipe` or a pinned `npm` install, an unknown `signIn.login`, and an `npm` install with no digest.
- [x] Live: local stack. Define `node-repl` in the stack's `control.json` only, with `command` `node` and `install.kind` `none`. Open it with `nexus session open <thread> --harness node-repl`. Pause the pylon, restart the probe, then wake the pylon. It passes when the session comes back as `node-repl`, not as a shell, and the repository's diff is empty.
- [x] Perf: none.
- [x] Hosts in a definition widen egress with no pull request, so no review holds them. On a solo install the admin is the person. A shared install needs a rule for it before it uses `harnesses`.

### H7: Antigravity as a built-in definition, sessions only

Landed as #866 (e51b0b43).

- [x] Depends on: H6, H8, W0.
- [ ] Files: `src/protocol/harnesses.ts` for one entry, `images/pylon/pins.json`, `src/protocol/images.ts` (the pins schema is strict, so a new pin needs a line there), `docs/cli.md`, `docs/data-model.md`, snapshots.
  - Departs: `src/probe/guest/launchers.ts` and `HarnessLogin` changed, and the pins and their schema did not.
- [ ] Change: add the `antigravity` definition with W0's install artifact, the `antigravity` sign-in that H8 built, its grant and its hosts.
  - Departs: the entry names the held grant and no `login: "antigravity"`, and its command is `antigravity`, not `agy`.
- [x] Result: `nexus session open <thread> --harness antigravity` runs `agy` in the pylon.
- [ ] Unit: `npm test`. `git diff --stat` lists only the files above.
  - Owed: a `git diff --stat` that lists only the box's files.
  - Ran: `npm test`, in #866's description.
- [ ] Live: VM host. The session signs in through the placeholder. The pylon's token file holds the placeholder and no refresh token. The dashboard shows the session working and idle.
  - Owed: the dashboard showing the session working and idle. The run read both from `nexus show --json`.
  - Ran: the rest, on the real install, in a #866 comment.
- [x] Perf: none.

### H8: Sign in with Google for Antigravity, held outside the pylon

Landed as #858 (e5e91b72).

- [x] Depends on: H4, W0.
- [x] Files: `src/control/antigravity-login.ts`, new. `src/control/chatgpt-token.ts`, which hands a held login's token to every probe and takes a second login. `src/protocol/secret-grants.ts`, `src/contract/logins.ts`, `src/control/login-flows.ts`, `src/control/api/login-routes.ts`, `src/cli/commands/logins.ts`, `src/probe/guest/launchers.ts` for the boot script, `src/control/main.ts` (`configSchema`), `src/control/doctor.ts`, `src/deploy/credentials.ts` (`heldNames`), `deploy/control.example.json`, `docs/cli.md`, `deploy/README.md`.
- [x] Change, client: `control.json` takes `antigravityClientFile`. It names a file with mode `600` that holds the client ID and the client secret of `agy`'s own OAuth client, which ship in its public binary. Neither is in the repository. `deploy/README.md` says how the operator reads both from their `agy`. Without the key, `nexus login antigravity` refuses and names the key.
- [x] Change, sign-in: `nexus login antigravity` prints Google's sign-in link with a PKCE challenge. The person opens it, signs in, and pastes the code from the callback page. The control plane exchanges the code and stores the login in a file of its own, with mode `600`.
- [x] Change, refresh and handoff: the control plane refreshes the login with ten minutes left and hands the access token to every probe, under the grant `NEXUS_ANTIGRAVITY_TOKEN`. The grant's hosts are `daily-cloudcode-pa.googleapis.com`, `aicode.googleapis.com`, `www.googleapis.com` and `play.googleapis.com`. A refresh that Google refuses for good marks the login signed out, and `nexus doctor` says so.
- [x] Change, pylon: a boot script writes `~/.gemini/antigravity-cli/antigravity-oauth-token` with mode `600`. It holds the placeholder as the access token, the token type, an expiry in 2100 and `auth_method`, and no refresh token. So `agy` never refreshes.
- [x] Change, limits: a solo install only. A shared install refuses the login and says why.
- [x] Result: the Google login never enters a pylon, and `agy` in a pylon reaches Google through the placeholder.
- [x] Unit: the link's parameters. The exchange and the refresh against a stand-in for the token endpoint. A refresh refused for good signs the login out and is not tried again. No error and no log line holds a token or the endpoint's answer. The boot script's file, key by key. A probe that starts after a refresh gets the current token.
- [x] Live: VM host. Set `antigravityClientFile` after the deploy. Sign in with `nexus login antigravity`. Grant `NEXUS_ANTIGRAVITY_TOKEN` to the spike's project. In its pylon, run the boot script, then `agy models` and one ACP turn. It passes when the token file holds the placeholder, `agy models` lists the models, the turn ends with `end_turn`, and a turn that starts after the next refresh ends the same way.
- [x] Perf: none.
- [ ] Known gaps: what a turn does when the token changes during it is unread. A refresh token's life was watched for six hours only. A new `agy` release may change the client. Whether Google's terms allow this client outside `agy` is open, and the operator chose it.
  - Owed: none of the four is closed.

## Phase W: workers

### W1: `WorkerEntry`

Landed as #832 (3621ff49).

- [x] Depends on: nothing.
- [x] Files: `src/contract/worker-entry.ts`, new. `src/control/claude-transcript.ts`, `src/control/agent-conversation.ts`, `src/cli/conversation-text.ts` (`claudeEntryText` switches over every entry kind, near line 49), and every other exhaustive switch over the kinds, which the compiler names.
- [x] Change: the entry model moves to the contract as `WorkerEntry`, with a new `usage` kind. Each exhaustive switch gains an arm for it. `ClaudeEntry` stays as an alias until W8.
- [x] Result: nothing a user can see.
- [x] Unit: `npm run typecheck`, which fails on a switch that lacks the arm. `node --test src/control/claude-transcript.test.ts src/docs.test.ts`. The declarations that `docs/cli.md` shows are unchanged.
- [x] Live: none. Types only.
- [x] Perf: none.

### W2: the worker row names its harness

Landed as #856 (df4c3791).

- [x] Depends on: W1, H1.
- [ ] Files: `src/control/schema.ts`, `src/control/thread-store.ts`, `src/control/claude-worker.ts`, `docs/data-model.md`.
  - Departs: `src/control/thread-store.ts` is unchanged, since the worker type moved to `claude-worker.ts`.
- [x] Change: one migration adds `harness TEXT NOT NULL DEFAULT 'claude-code'` to `claude_workers`. The driver is read from the definition, never stored. Every registry migration holds for the person as irreversible, and a deploy cannot roll back past it.
- [x] Result: `nexus show --json` names a worker's harness.
- [x] Unit: `node --test src/control/registry.test.ts`, with an upgrade from the schema before it.
- [x] Live: VM host. Deploy, then an existing Claude worker thread lists, wakes and takes a message.
- [x] Perf: none.

### W3: the probe's driver interface, with `terminal` behind it

Landed as #859 (f7e937a8).

- [x] Depends on: W2.
- [ ] Files: `src/probe/run.ts`, `src/probe/guest/sessions.ts`, `src/probe/commands-route.ts`, `src/protocol/commands.ts`.
  - Departs: `src/probe/guest/sessions.ts` is unchanged.
- [x] Change: add `WorkerDriver { send, outcome, interrupt }`. `sendToClaude` and `interruptClaude` become its `terminal` implementation. The commands gain an optional `harness`.
- [x] Result: nothing a user can see.
- [x] Unit: `node --test src/probe/` passes with no test edited.
- [x] Live: VM host. Message and interrupt a Claude worker.
- [x] Perf: the round trip of `nexus message` to an idle Claude worker, 20 runs, median. It fails above 10% over trunk.

### W4: the ACP bridge in the pylon image

Landed as #864 (b034ccf2).

[What the bridge must do](#what-the-bridge-must-do-from-what-agy-does) gives the reason for each rule below.

- [x] Depends on: W0, W3.
- [x] Files: `images/pylon/nexus-acp-bridge.mjs`, new. `images/pylon/nexus-contract.ts`, `images/pylon/Dockerfile`, `src/probe/guest/acp-driver.ts`, new. `src/test-support/fake-acp-agent.mjs`, new. `src/test-support/acp-fixtures/`, new, which holds the `agy` logs that W0 kept. `src/contracts.snapshot.json`.
- [x] Change, session: the bridge runs one agent's ACP server. It calls `initialize`, then `session/new` or `session/load`. It drops every update that arrives before a load answers. When the worker names a model, it calls `session/set_model`, and fails the start with the session's `availableModels` when the model is not among them. It answers a permission request with allow, since the pylon is the sandbox.
- [x] Change, turns: the bridge keeps at most one `session/prompt` in flight. A send that arrives during a turn is held, logged as a `queue` entry, and sent when the running prompt answers. A turn starts when the bridge sends a prompt and ends when that prompt answers. Both message modes queue. A send carries its request ID, and a repeat of the ID sends nothing. The bridge reports turns through `nexus-outbox.ts`.
- [x] Change, entries: the bridge appends `WorkerEntry` lines to `~/.nexus/workers/<session>.jsonl`. It writes the `prompt` entry when it sends. It joins consecutive `agent_message_chunk` updates into one `reply`. It writes a `tool_call` as `tool` and the `tool_call_update` with a terminal status as `result`, and drops other updates. It stamps `at` from the pylon's clock and writes a `usage` entry from each prompt's answer.
- [ ] Change, driver: the `acp` driver starts the bridge, sends through its socket, and interrupts with `session/cancel`.
  - Departs: the driver runs the bridge's `send` and `cancel` modes, since the probe cannot open a socket in the guest.
- [x] Fake agent: `fake-acp-agent.mjs` replays the fixtures, update by update. It answers a running prompt with `end_turn` when a second prompt arrives and keeps sending the first prompt's updates, as `agy` does.
- [x] Result: the probe can start, message and interrupt the fake ACP agent in a pylon.
- [x] Unit, turns: a send writes a prompt, a reply and a turn. A repeated request ID writes nothing. A second send during a turn writes a `queue` entry, the agent receives one prompt at a time, and each turn's end follows its own prompt's last update. A killed agent reports `session.ended`, and a restart loads the session.
- [x] Unit, entries: a verdict block that is split over chunks yields one `reply` entry, and `tokenBlocks` finds one answer in it. A load adds no entry to the log, and `personWrote` stays false. A start with a model outside `availableModels` fails and lists them.
- [x] Live: local stack. After a probe command, `nexus exec <thread> -- tail ~/.nexus/workers/*.jsonl` shows the entries.
- [ ] Perf: the time from a send to its prompt line in the log, 20 runs, against the `terminal` driver's median from W3. It fails when it is slower.
  - Owed: the time from a send to its prompt line in the log.
  - Ran: the wall time of `nexus send`, on the real install, in a #864 comment.

### W5: the control plane starts, messages and reads an ACP worker

Landed as #867 (fc38c35e).

- [x] Depends on: W1, W4, H6.
- [ ] Files: `src/control/worker-log.ts`, new. `src/contract/threads.ts` and `src/control/start-request.ts` (an explicit `agent` on a start), `src/control/loop.ts`, `src/control/tick.ts` and `src/protocol/jobs.ts` (`initialSession`), `src/control/claude-launch.ts` (it sends `harness: "claude-code"` today), `src/control/inbox.ts` (it sends `send-claude`), `src/control/thread-agent.ts` (it sends `interrupt-claude`), `src/control/claude-conversation.ts`, `src/guest-contract.ts`, `src/control/agent-usage.ts`, `src/control/agent-usage.py`, `src/contract/usage.ts`, `src/control/questions.ts`.
  - Departs: `src/control/tick.ts`, `src/protocol/jobs.ts`, `src/contract/usage.ts` and `src/control/questions.ts` are unchanged.
- [x] Change: a start request may name an `agent`. Without one, the API starts what it starts today, so the review loop's own starts, check threads, planning proposals and queued items do not change. The launch, the send and the interrupt go through the worker's driver. `initialSession` stays with the `terminal` driver. A spawn job for an ACP worker carries none, and the worker's first launch starts the bridge. The conversation reader picks its file, its session ID check and its parser by driver, since `onClaudeTranscript` and `claudeSessionId` fit Claude Code's layout only. `worker-log.ts` checks each line, since a pylon's output is untrusted. Token counts for an ACP worker come from its log's `usage` entries. The usage script scans Claude's and pi's folders only. `pullAsks` runs for the `terminal` driver only.
- [x] Result: a start through the API with `agent` set to the fake agent runs it, and `nexus conversation <thread>` prints its prompts and replies.
- [x] Unit: a recorded log gives the expected entries, a replaced file resets the cursor, and a bad line becomes a `record` entry. A spawn job for an ACP worker has no `initialSession`. A start with no `agent` starts what trunk starts, by the R0 snapshots.
- [x] Live: local stack, with the fake agent defined in `control.json`. Start it through the API, message it twice in a row, and interrupt it. The conversation survives a restart of the control plane and shows while the pylon is paused.
- [x] Perf: time and bytes for one read of a 5 MB log, against a 5 MB Claude transcript on trunk. It fails above 10%.
- [ ] Known gap: an ACP worker that hits its usage limit gets the dead-turn resume, three times, then the person. Whether the pull request watch needs the `pull-request` entry that only Claude writes is unread. Check `src/control/pr-watch.ts` first.
  - Owed: a live run of an ACP worker's pull request through the watch, and of the usage-limit resume.
  - Ran: a read of `src/control/pr-watch.ts`, in #867's description.

### W6: the CLI, the dashboard, roles and reviews take any worker harness

Landed as #875 (3501d5ed).

- [x] Depends on: W5, R2.
- [ ] Files: `src/contract/threads-parse.ts`, `src/cli/commands/start.ts`, `src/cli/commands/items.ts`, `src/control/dashboard/start-form.js`, `src/control/dashboard/dialogs.js`, `src/control/threads.ts`, `src/control/pipeline.ts`, `src/control/review.ts`, `src/control/review-model.ts`, `src/control/api/access.ts`, `src/control/policy.ts`, `src/control/prompts.ts`, `src/control/resume.ts`, `docs/cli.md`.
  - Departs: `start-form.js`, `access.ts`, `policy.ts`, `prompts.ts` and `resume.ts` are unchanged.
- [ ] Change: `nexus start --agent <id> --message <brief> [--model M]` starts any worker. `--claude P` stays, as short for `--agent claude-code --message P`. When a person names no agent, the CLI and the dashboard send `agent: "default"`, and the API resolves it from the builder seat. The default seat is the Nexus agent, so `--message` alone starts what it starts today, and an install that sets `roles.builder.agent` changes it on purpose. A request with no `agent` keeps its meaning at the API. A reviewer seat may name any worker harness, and `other-family` compares the definitions' `models.family`. A pipeline item carries its agent.
  - Departs: the dashboard still preselects Claude Code, and sends `default` only when a person picks "Another agent" and names none.
- [x] Result: a thread's worker can be any defined agent, as builder or reviewer.
- [x] Unit: `startRules`, the resolver, and the review loop with the fake agent as reviewer. The R0 rows that name no agent are unchanged with no `roles` set.
- [ ] Live: local stack with reviews on. The fake agent, scripted to approve, reviews `verify/spoon#1`, and `nexus show --json` gives the verdict and the reviewer's harness. `nexus start --message` with the default table starts a Nexus agent thread.
  - Owed: `nexus show --json` giving the verdict. It has no such field, so the run read the phase and the conversation.
  - Ran: the rest on the local stack, in #875's description.
- [x] Perf: none.

### W7: the dashboard and the CLI show any worker

Landed as #872 (a1e90d1e).

- [x] Depends on: W5.
- [x] Files: `src/control/api/dashboard-routes.ts`, `src/control/dashboard/` (`live-frames.ts`, `conversation.ts`, `cards.ts`, `flight.ts`, `thread-page.ts`, `timeline.ts`), `src/cli/commands/watch.ts`, `src/cli/thread-text.ts`, `src/cli/commands/items.ts`.
- [ ] Change: each place that prints "Claude worker" or "Claude Code" prints the definition's label. The transcript views render `WorkerEntry` for any worker.
  - Departs: `nexus send` still prints "Sent to Claude", and the CLI names a `control.json` worker by its ID.
- [x] Result: an Antigravity thread's page shows its conversation, its model and a working composer.
- [x] Unit: `node --test src/control/dashboard/dashboard.test.ts src/cli/nexus-watch.test.ts`.
- [x] Live: local stack. Screenshots of a fake-agent worker's thread page, a sent message, and `nexus watch`.
- [x] Perf: time to the first render of a 500-entry worker conversation in headless Chromium. It fails above 10% over trunk.

### W8: rename `claude` to `worker` on the wire and in the registry

Landed as #882 (66d871fe).

- [x] Depends on: W6, W7.
- [ ] Files: `scripts/rename-claude-worker.ts`, new, a codemod that is safe to run again. `src/control/schema.ts`, `src/contract/`, `src/protocol/commands.ts`, `src/version.ts`, `docs/merge-policy.md`, the docs.
  - Departs: the migration sits in the arc list, not the main list, since an arc migration indexes `claude_workers`.
- [x] Change: tables `claude_*` become `worker_*`. `claudeWorker`, `/claude/events`, `send-claude` and `interrupt-claude` take worker names. `claudePromptPrefix` becomes `promptPrefix`, keyed by harness, and `--claude-prefix` becomes `--prompt-prefix <harness>=<text>`. The old names are deleted in the same change. Stored records change too: `reviews.record` holds `second.kind: "claude"`. Rewriting stored values is a destructive migration under the merge policy, so this pull request holds for the person and cannot be rolled back. The deploy backs up the registry first.
- [x] Result: no name says Claude where any worker fits.
- [x] Unit: `npm test`, and an upgrade test from the schema before it.
- [ ] Live: VM host. Deploy over a registry with Claude worker threads. Each lists, shows its conversation and takes a message.
  - Owed: the other Claude worker threads. Two were tried.
  - Ran: a #882 comment.
- [x] Perf: none.
- [x] Before it merges: the Claude Code mod in `claude-mods` and the `pi-nexus` extension read this wire. Their changes land the same day.
  - Done: claude-mods#63 and ramtin-pi-stuff#6 merged about 2.5 hours after W8's deploy. pi-nexus 0.14.0 is not on npm yet, and the person's other machine still runs the old mod and extension.

### W9: acceptance, Antigravity and Claude in both seats

Landed as #881 (5c2aef26).

- [x] Depends on: W6, W7, H7.
- [ ] Files: a scenario under `.claude/skills/verify-nexus/features/` for the fake-agent worker, and a record of the VM host run.
  - Departs: `features/README.md` gets one index line, outside the box.
- [x] Change: none to the product.
- [x] Result: the run's commands and output, kept where the review can read them.
- [x] Unit: none.
- [x] Live: VM host, in a scratch project. An Antigravity builder opens a pull request and a Claude reviewer reaches a verdict. Then a Claude builder, and an Antigravity reviewer. The Antigravity worker runs on a model that is not its account's default, such as `gemini-4-neon-xhigh`, so a model that was never set cannot pass. It passes when both reviews reach a verdict, the run's record shows that model for the Antigravity worker's turns, and `nexus show` counts its tokens.
- [x] Perf: the time from start to the first turn's end, for each worker. Record both. It fails when Antigravity takes more than twice Claude's time.
  - Passed: the builder seat, 1.90 times, with Antigravity at `xhigh`.
  - Passed: the same prompt, 0.92 times, with Antigravity at `xhigh`.
  - Passed: the reviewer seat, 1.36 times, with Antigravity at `high`, like for like on one pull request: a median of 53.5 s against a mean of 39.3 s.
  - Failed at `xhigh`: the reviewer seat took 3.56 times like for like. The owner's rule keeps a reviewer at `high` at most. Nothing in the product refuses a reviewer above `high`: `roles.reviewer.effort` takes `xhigh` and `max`, and an Antigravity model carries its effort in its name.
  - Ran: `docs/verification/plug-and-play/W9.md` (3.64 times on unequal work), and the like-for-like reruns at `xhigh` and at `high` in two #881 comments.

## Phase I: an install for strangers

### I1: the release repository is configuration

Landed as #836 (e89c354b).

- [x] Depends on: nothing.
- [ ] Files: `src/deploy/install.ts`, `src/deploy/worker.ts`, `src/deploy/setup.ts` (it writes `control.json` and each deployer's config), `src/control/releases.ts`, `src/control/main.ts`, `src/protocol/deploy.ts`, `deploy/install.sh`, `images/pylon/build.sh`.
  - Departs: `deploy/install.sh` and `images/pylon/build.sh` are unchanged, since neither names the repository.
- [ ] Change: the installer records the clone's `origin` as `releaseRepository` in `control.json` and in each deployer's config. `resolveMain` and the deployer's ancestor check read it. The constant goes.
  - Departs: the URL stays as `defaultReleaseRepository`, for a config from before the key.
- [x] Result: a fork deploys from itself.
- [x] Unit: `resolveMain` against a local bare repository.
- [ ] Live: the fresh-install rig, from a fork's URL. `nexus deploy main` resolves the fork's tip.
  - Owed: the whole box, from a fork's URL on the fresh-install rig. Not run, since the owner skipped I5.
- [x] Perf: none.

### I2: tags, and `nexus deploy latest`

Landed as #883 (5569413a).

- [x] Depends on: I1, W8. The first tag fixes the wire for strangers, so the rename lands before it.
- [ ] Files: `src/control/releases.ts`, `src/deploy/install.ts`, `deploy/install.sh`, `README.md`, `deploy/README.md`, `docs/cli.md`.
  - Departs: `src/deploy/install.ts` and `deploy/install.sh` are unchanged.
- [x] Change: `nexus deploy latest` resolves the newest `v*` tag on `releaseBranch` to its commit. `git ls-remote` gives an annotated tag's own object ID, which is not a commit, and gives the commit on a second line that ends in `^{}`. The resolver uses that line when the tag has one. The quickstart clones at a tag. The operator tags `v1.0.0`.
- [x] Result: a stranger's deploy moves from one tag to the next, not to the tip of `main`.
- [x] Unit: tag resolution against a local repository with one annotated tag, one lightweight tag and a newer untagged commit. Each tag resolves to a commit that `git cat-file -t` calls `commit`.
- [ ] Live: VM host. `nexus deploy latest --wait` lands the tag, and `nexus release` names it.
  - Owed: a deploy that moves from one tag to the next. The deploys of `v1.0.0` and `v1.0.1` each resolved to the commit already deployed. `nexus release` shows the tag's commit, not its name.
  - Ran: `v1.0.0` landed on the second try on the real install, in a #883 comment. After #885, `deploy latest` passed 5 of 5, in a #885 comment.
- [x] Perf: none.

### I3: the control plane starts without a Nexus agent login

Landed as #880 (807f9fad).

- [x] Depends on: R2, W6.
- [ ] Files: `src/control/main.ts`, `src/control/harness/credentials.ts` (`requireModel`), `src/control/threads.ts`, `src/control/judgment.ts`, `src/deploy/credentials.ts`, `src/deploy/setup.ts`, `src/control/doctor.ts`, `src/cli/commands/connect.ts`.
  - Departs: `deploy/README.md` changed too, outside the box, because a review asked for it.
- [x] Change: with no model login, the control plane starts and the Nexus agent is off. A start of a Nexus agent thread refuses with the reason. Judgments and planning threads say that they are off, as the pull request watch does without a token. The same login gives pylons the ChatGPT token that pi and Codex sessions sign in with, so those sessions are off too, and `nexus doctor` says so. The installer lets the person skip the login, says what turns off, and writes `roles` with Claude Code as builder and reviewer and a null second reviewer.
- [x] Result: a person with a Claude credential only gets a working install.
- [x] Unit: the control plane's start with no credentials file, and the refusals of each feature that needs the Nexus agent.
- [ ] Live: the fresh-install rig with a Claude token only. `nexus start --project hello --message "Say hello"` starts a Claude worker.
  - Owed: the whole box, on the fresh-install rig with a Claude token only. Not run, since the owner skipped I5.
- [x] Perf: none.

### I4: first-run fixes

Landed as #830 (ff375625).

- [x] Depends on: nothing.
- [x] Files: `deploy/mac/install`, `README.md`.
- [x] Change: `deploy/mac/install` prints the `PATH` line when `~/.local/bin` is not on it. The quickstart reads the first reply with `--watch`. The `imageBuildNode` default left this pull request for S7, since the installer already writes the key for a new install.
- [x] Result: two fewer places where a new person stalls.
- [x] Unit: none. A script's output and a doc.
- [ ] Live: the fresh-install rig. On a client with no `~/.local/bin` on `PATH`, the installer prints the line.
  - Owed: the box on the fresh-install rig. Not run, since the owner skipped I5.
  - Ran: `deploy/mac/install` with a fresh `HOME` in the builder's pylon, in #830's description.
- [x] Perf: none.

### I5: a real fresh install from a tag

Skipped by the owner on 2026-12-06, not run. Setting up the machine, the tailnet join and the credentials was not worth it to them. The Live boxes of S6, I1, I3 and I4, which I5 carried, are not run either.

A partial run before the skip, on a Debian 12 generic cloud image in a VM with nested KVM, stopped at `sudo tailscale up`, before the tailnet join. It showed three things, and no record file of it is kept:

- The quickstart's first command failed. `sudo apt-get install -y git` printed `E: Unable to locate package git`, because a fresh cloud image has empty package lists. `sudo apt-get update` fixed it. The quickstart now runs it first, and so does the installer's printed fix for a missing git.
- The quickstart's checkout line picked `v1.0.1`.
- The installer's first run named four missing prerequisites (Node 26, QEMU, Tailscale and the tailscaled certificate drop-in), printed a fix for each and changed nothing. Its printed fixes for Node 26, QEMU and Tailscale's install ran clean.

- [ ] Depends on: I2, I3, I4.
- [ ] Files: `docs/verification/fresh-install/`, which exists only in history at `2c88196`, and the README's link to it.
- [ ] Change: none to the product.
- [ ] Result: a record of every command typed and its output.
- [ ] Unit: none.
- [ ] Live: a new Debian 12 machine with KVM, a real tailnet, and a client that never ran Nexus, with a Claude credential only. It passes when `nexus conversation` shows the first reply and every command typed is in the quickstart or was printed by the installer.
- [ ] Perf: record the wall time from `git clone` to the first reply. This run sets the baseline.

## Interrogation on 2026-12-05

Three reviewers each tried to break the first draft. Their probes are in three worktrees under `.claude/worktrees/`: `agent-a7412b9b4e1d01f87` (`repro/`), `agent-a0336d5b95c610293` (`tmp-probe/`) and `agent-ac501c7ca71d2b79e` (`tmp-acp/`). All 16 findings are folded in.

| # | Finding | Folded into |
| --- | --- | --- |
| 1 | `agy` answers a running prompt with `end_turn` when a second prompt arrives, and the work goes on | W4, W0, the fake agent |
| 2 | Updates carry no ID or timestamp, replies arrive in chunks, and a load replays the conversation | W4 |
| 3 | The API's test kit runs no control loop, so R0 could not record a launch | R0 |
| 4 | The example `roles` changed what the operator's `--message` starts | Roles, R0, W6 |
| 5 | One default table cannot hold a shared install, which has no second reviewer, and a second seat that cannot run is not a refusal | Roles, R1, R2 |
| 6 | Harness IDs are a closed enum on the wire and in stored records, and a wake has no `BootInputs` | H5, H6 |
| 7 | The definition had no place for `sessionFlags`, `sessionLabel`, `oneTerminal` or the prompt | Harness definitions, H1 |
| 8 | A fresh pylon's first launch comes from `initialSession`, not from `open-session` | R0, R3, W5 |
| 9 | Denied models are matched by a pattern, and the repository's file is also an allowlist | R3, S6 |
| 10 | The review section holds a paragraph that differs per pylon | S4, S5 |
| 11 | Codex installs from two tarballs under three pins, which no `install` variant described | Harness definitions, H2, R4, H7 |
| 12 | `git ls-remote` gives an annotated tag's own ID, not its commit | I2 |
| 13 | `agy acp` has no `--model` | W4, W0, W9 |
| 14 | A strict `configSchema` refuses a new key after a rollback | Configuration keys are one-way |
| 15 | The installer already writes `imageBuildNode`, and a new default moves existing installs | S7, I4 |
| 16 | `src/cli/conversation-text.ts` switches over every entry kind | W1 |

## Out of scope

- Docker as a backend for real work. Its containers get no secrets and no egress rules.
- An identity other than Tailscale.
- A prebuilt pylon image. Each install builds its own.
- The Claude worker over ACP.
- Roles that a person overrides on a shared install.
- A forge other than GitHub.

## What this page could not check

- Whether the host's swap puts the real access token into `agy`'s requests, with the real login held outside the pylon. H8's Live box checks it.
- What a turn does when the real access token changes during the turn.
- The exchange of a sign-in code by the control plane, which the spike inferred from the link and from standard OAuth and did not run.
- Whether a refresh token survives for weeks, past the six hours for which the spike watched one.
- Whether `session/set_model` takes effect for every model. W0 settled it for one model, `claude-sonnet-5-5-low`. W9 checks it on a Neon model.
- Whether the early `end_turn` on an overlapping prompt is intended. It was seen on `agy` 1.5.25 only. The bridge's one-prompt rule holds either way.
- How Antigravity reports a usage limit, and whether a worker can resume after one.
- Whether a person can watch an ACP worker's session from a terminal. `agy --conversation <id>` may show it.
- Whether Codex or pi can use the `acp` driver. The installed `codex` offers `app-server` and `pi` offers `--mode rpc`, and neither help text names ACP.
- That a shared install's `--message` starts the Nexus agent. The Roles table assumes it, and R0 records it.
- The interrogation's citations that this page did not read again: `src/control/review.ts:1319`, `src/control/gate.ts:191`, `src/control/planning.ts:178` and `src/control/pipeline.ts:177`.
- Which pull requests the merge policy holds, on this version's list of 36.
- The surveys' counts: 10 configuration places, 7 parsers, 22 files for Codex, and the 13 steps of today's install. Each came from one read of the code and was not counted twice.
- The line numbers that S1 and S3 cite from a survey.
- Every perf baseline. None is measured yet.
