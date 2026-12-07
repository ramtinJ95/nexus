# S0: Pi and Codex over ACP, with an imported session

This folder holds spike S0 of [the plan for handoff in any harness](../../../docs/explorations/handoff-any-harness.md). On 2026-12-07 the spike ran three third-party ACP adapters in a Nexus VM pylon, with the pylon's own Pi and Codex sign-in. It ran each one against the ACP bridge's rules and against the handoff's own questions, and it recorded every ACP message. Nothing under `src/` or `images/` changed.

| Adapter | Version | Agent it runs |
| --- | --- | --- |
| `pi-acp` | 0.0.35 | the pylon's `pi` 1.5.0, as `pi --mode rpc` |
| `@geohar/pi-acp` | 0.5.0 | the same |
| `@agentclientprotocol/codex-acp` | 2.13.0 | its own `@openai/codex` 0.172.0, as `codex app-server` |

The verdicts are at the end. In short, Codex can use its adapter as it is. Pi needs a thin adapter of Nexus's own, because both Pi adapters fail the bridge's model rule and report a failed model call as a successful empty turn.

## How to read the logs

Each run wrote `out/<adapter>-<scenario>.jsonl` and its console as `out/<adapter>-<scenario>.txt`. A line is `{ms, dir, msg}`. `ms` counts from the spawn of the adapter. `dir` is `out` for a message the probe sent, `in` for one it received, `stderr` and `exit` for the adapter's process, and `note` for what the probe measured. A citation such as `pi-acp-handoff.jsonl:66` names a line in `out/`.

Every UUID in `out/` is cut to its first 8 characters, such as `01a24fe9…`. `check-logs.mjs` prints `clean` for the folder. Paths under `/tmp/s0` are the spike's scratch folders, which this repository does not hold.

## Install

Each adapter went into its own prefix with `npm install --prefix /tmp/s0/<name> <package>@<version>`, from registry.npmjs.org. Nothing went into `package.json` or the image.

| Adapter | Packages | What it needs at run time |
| --- | --- | --- |
| `pi-acp` 0.0.35 | 9: `@agentclientprotocol/sdk` 0.26.0, `cross-spawn`, `zod` and theirs | Node 22 or later and `pi` on `PATH`. `PI_ACP_PI_COMMAND` names another `pi`. It writes `~/.pi/pi-acp/session-map.json`. |
| `@geohar/pi-acp` 0.5.0 | 9, the same set | The same. It also writes a default `~/.pi/agent/extensions/pi-acp.json` (`geohar-pi-acp-handoff.jsonl:19`). |
| `codex-acp` 2.13.0 | 25, among them `@agentclientprotocol/sdk` 2.12.1 and `@openai/codex` 0.172.0 with its Linux binary | A `config.toml` under `CODEX_HOME` that names a provider. No `auth.json`. `CODEX_PATH` names another Codex. |

`codex-acp` runs its bundled binary `node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex`, as `codex app-server` (`codex-acp-kill.jsonl:31`). That binary prints `codex-cli 0.172.0`. Its SHA-256 is `ad83b94c093f0cdd8176a6bc8005a461bdf23a759863e157d40f562b8a9d664d`, the same as the image's own Codex at `/usr/local/lib/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/bin/codex`.

Every scratch home started with only the sign-in. A Pi home held a link to the pylon's `~/.pi/agent/auth.json`. A Codex home held the `nexus-chatgpt` provider block that Nexus writes into `~/.codex/config.toml`, with `approval_policy = "never"` and `sandbox_mode = "danger-full-access"`, and nothing else. `probe.mjs` holds that text.

No install or turn needed a host outside the pylon's list. No log holds `403` or `blocked by policy`. Codex's app server ran `git ls-remote https://github.com/openai/plugins.git` and cloned that repository into `$CODEX_HOME/.tmp`, and `github.com` is on the list.

## The handoff's questions

The probe planted a codeword with the agent's own CLI in home A, from the folder `/tmp/s0/work/<adapter>-laptop/proj`. It copied the one session file to the same path under a fresh home. It then moved that folder to `/tmp/s0/work/<adapter>-pylon/checkout`, as a pylon would hold the checkout elsewhere. Each case started a new adapter process, called `session/list`, then `session/load` with the recorded folder as `cwd`, then asked for the codeword and for `pwd`.

| | `pi-acp` | `@geohar/pi-acp` | `codex-acp` |
| --- | --- | --- | --- |
| Planted with | `pi -p` | `pi -p` | `codex exec`, provider `nexus-chatgpt` in both fields (`codex-acp-handoff.jsonl:1`) |
| The ID `session/load` takes | Pi's session ID, from line 1 of the file. The file name ends in the same ID (`pi-acp-handoff.jsonl:2`). | the same (`geohar-pi-acp-handoff.jsonl:2`) | the thread ID, the UUID at the end of `rollout-<time>-<id>.jsonl` (`codex-acp-handoff.jsonl:2`) |
| Adapter state that must exist first | None. The load writes `session-map.json` itself (`pi-acp-handoff.jsonl:73`). | None (`geohar-pi-acp-handoff.jsonl:19`) | None. Codex builds `state_5.sqlite` and its other files at start. |
| No link at the recorded folder | Refused. `Internal error: Could not start pi: executable not found (command: pi)` with `ENOENT` (`pi-acp-handoff.jsonl:15`). `pi` was on `PATH`. The missing working folder is the cause (inferred). | Refused the same way (`geohar-pi-acp-handoff.jsonl:15`) | Loads and recalls, and `pwd` fails with `No such file or directory` (`codex-acp-handoff.jsonl:63`) |
| A link at the recorded folder | Recalls the codeword. `pwd` prints the checkout (`pi-acp-handoff.jsonl:66`). | Recalls. `pwd` prints the checkout (`geohar-pi-acp-handoff.jsonl:70`). | Recalls. `pwd` prints the checkout (`codex-acp-handoff.jsonl:203`). |
| `session/list` returns the session with its `cwd` | Yes, before any load, with the recorded folder (`pi-acp-handoff.jsonl:8`). `{cwd: <recorded>}` finds it too (`:11`). | Yes (`geohar-pi-acp-handoff.jsonl:8`, `:11`) | Not for a `codex exec` session (`codex-acp-handoff.jsonl:10`, `:206`). See below. |
| The provider fields name `openai` | n/a | n/a | Refused with ``Cannot change this thread's model provider from `openai` to `nexus-chatgpt` on resume.`` (`codex-acp-handoff.jsonl:224`) |

Codex's `session/list` needs two more facts.

- **The adapter lists only some sources.** `codex-acp` asks Codex for the sources `cli`, `vscode`, `appServer` and `unknown`, and `codex exec` records `source: "exec"`. A copy whose header says `"source": "cli"`, with no other change, is listed before any load with the recorded folder as `cwd` (`codex-acp-handoff.jsonl:78`). `{cwd: <recorded>}` finds it too (`:81`). That an interactive laptop session records `cli` is inferred. No interactive session ran here.
- **With the link in place, Codex lists the link's target.** The same `cli` copy lists `/tmp/s0/work/codex-acp-pylon/checkout` (`codex-acp-handoff.jsonl:236`), and `{cwd: <recorded>}` then finds nothing (`:239`). So a seed that asks for the recorded folder after it made the link reads the checkout's path.

## The bridge's rules

The rules come from [What the bridge must do](https://github.com/ramtinJ95/nexus/blob/5d4d63bf2685ddcda05e5599b1f34db2bd12f0b3/docs/explorations/plug-and-play.md#what-the-bridge-must-do-from-what-agy-does). The probe checked each rule twice: once through its own client, and once through the real bridge, `images/pylon/nexus-acp-bridge.mjs`, which ran unchanged with its turn events sent to a local recorder (the `bridge` and `bridgemodel` runs).

| Rule | `pi-acp` | `@geohar/pi-acp` | `codex-acp` |
| --- | --- | --- | --- |
| A tool turn ends `end_turn`, with `tool_call` and a terminal `tool_call_update` | Holds (`pi-acp-tool.jsonl:46`) | Holds (`geohar-pi-acp-tool.jsonl:46`) | Holds (`codex-acp-tool.jsonl:56`) |
| The bridge's `tool` and `result` entries carry the command and its output | No. A command's `tool` has `input: {}` and its `result` has `output: ""` (`pi-acp-bridge.jsonl:19`). | Yes, `input.command` and `output: "alpha\n"` (`geohar-pi-acp-bridge.jsonl:18`) | The input yes, the output no, `output: ""` (`codex-acp-bridge.jsonl:19`) |
| The prompt's answer carries `usage`, which becomes a `usage` entry | No. The answer is `{"stopReason":"end_turn"}` only (`pi-acp-tool.jsonl:46`). | No (`geohar-pi-acp-tool.jsonl:46`) | Yes (`codex-acp-bridge.jsonl:19`) |
| `session/cancel` answers the prompt `cancelled` and stops the command | Holds. 7 ms, the tool ends `failed`, no `sleep` is left (`pi-acp-cancel.jsonl:22`, `:23`). | Holds. 6 ms (`geohar-pi-acp-cancel.jsonl:22`, `:23`). | Half. `cancelled` in 12 ms (`codex-acp-cancel.jsonl:32`), but the command runs to its end, 38.5 s later (`:35`). The same in mode `agent-full-access` (`codex-acp-cancel-full-access.jsonl:35`). The command's last update comes after the turn ended, marked `completed` with exit code 0 (`codex-acp-cancel.jsonl:34`). |
| A second prompt during a turn does not end the first early | Holds. The adapter queues it, and the first answers 1.9 s after its command ends (`pi-acp-overlap.jsonl:36`). | Holds (`geohar-pi-acp-overlap.jsonl:36`) | Holds. The first answers 2.4 s after its command ends (`codex-acp-overlap.jsonl:45`). |
| After SIGKILL, a new process loads the session and recalls | Holds. Nothing is left running (`pi-acp-kill.jsonl:25`). The load replays before its answer (`:35`), and the turn recalls `KILN-7731` (`:57`). | Holds (`geohar-pi-acp-kill.jsonl:25`, `:35`, `:57`) | Holds (`codex-acp-kill.jsonl:34`, `:51`, `:72`) |
| The load's answer has `models`, which the bridge requires | Yes (`pi-acp-kill.jsonl:35`) | Yes (`geohar-pi-acp-kill.jsonl:35`) | Yes (`codex-acp-kill.jsonl:51`) |
| The bridge's own kill and restart | Holds. The restart loads and recalls `ready` (`pi-acp-bridge.jsonl:17`, `:19`). | Holds (`geohar-pi-acp-bridge.jsonl:17`, `:18`) | Holds (`codex-acp-bridge.jsonl:17`, `:19`). The adapter's `node` process still ran 2 s after the bridge died (`:16`). |
| `session/set_model` sets the model | Fails. `-32601 "Method not found": session/set_model` (`pi-acp-setmodel.jsonl:11`). `session/set_config_option` with `configId: "model"` works (`:19`, `:28`), and the model holds after a load (`:39`). | Fails the same way (`geohar-pi-acp-setmodel.jsonl:10`, `:19`, `:28`, `:39`) | Holds. The next turn runs on the model set (`codex-acp-setmodel.jsonl:21`). A load comes back on the default model (`:36`), as with `agy`. |
| The bridge starts a worker that names a model | Refused. `nexus-acp-bridge: the agent answered session/set_model with an error` (`pi-acp-bridgemodel.jsonl:1`) | Refused (`geohar-pi-acp-bridgemodel.jsonl:1`) | Holds (`codex-acp-bridgemodel.jsonl:3`) |
| Without a sign-in, `session/new` fails | Holds. `-32000 Authentication required` (`pi-acp-nosignin.jsonl:7`). | Holds (`geohar-pi-acp-nosignin.jsonl:7`) | Holds (`codex-acp-nosignin.jsonl:6`) |

Four more facts bear on the verdicts.

- **A failed model call looks like an empty successful turn on Pi.** The `unserved` runs set `openai/gpt-4.1-mini`, which this login does not serve. Both adapters answered `{"stopReason":"end_turn"}` with no reply text (`pi-acp-setmodel-unserved.jsonl:26`, `geohar-pi-acp-setmodel-unserved.jsonl:26`). Pi's own file recorded `stopReason=error` and `model_not_found` (`:27` in each). No ACP message in that turn carried the error.
- **Pi's startup banner becomes a reply.** Both adapters send `pi v1.5.0`, a line about the newer version 1.8.0 and the update command as the first `agent_message_chunk`. The bridge wrote that text as a `reply` entry before the first answer (`pi-acp-bridge.jsonl:19`, `geohar-pi-acp-bridge.jsonl:18`). The pinned Pi 1.5.0 is older than 1.8.0, so the banner comes on every start.
- **Codex runs commands in its own sandbox by default.** Its default mode `agent` wraps each command in `codex-linux-sandbox` and bubblewrap, with writes allowed in the working folder and `/tmp` only (`codex-acp-cancel.jsonl:26`). `INITIAL_AGENT_MODE=agent-full-access` runs the command bare (`codex-acp-cancel-full-access.jsonl:26`).
- **The pylon's login hit `429 Too Many Requests` on Codex turns.** Codex retried and went on (`codex-acp-overlap.jsonl:11`). The first overlap run took 4 minutes while three adapters ran at once. The overlap, cancel, handoff and bridge runs in `out/` were rerun alone.

## Latency

Spread over every run in `out/`, one pylon, one login. A one-word turn is any prompt that asks for one word, including the `Say ok.` that follows a cancel. Each `initialize` time starts at the spawn, so it includes the adapter's start. These numbers show the order of magnitude. They are not a benchmark.

| | `initialize` | `session/new` | `session/load` | First chunk of a one-word turn |
| --- | --- | --- | --- | --- |
| `pi-acp` | 100 to 252 ms, median 105, 13 runs | 926 to 1526 ms, 7 runs | 270 to 288 ms, 2 runs | 1.4 to 2.0 s, 4 turns |
| `@geohar/pi-acp` | 98 to 271 ms, median 103, 13 runs | 918 to 1419 ms, 7 runs | 260 to 288 ms, 2 runs | 1.9 to 6.7 s, 5 turns |
| `codex-acp` | 180 to 541 ms, median 234, 16 runs | 33 to 60 ms, 7 runs | 54 to 70 ms, 5 runs | 2.0 to 4.1 s, 6 turns |
| Antigravity, W0 | 154 ms on the laptop, median 240 in a pylon | 963 to 1355 ms | 1136 ms | 4.5 s on the laptop, 2.7 to 3.8 s in a pylon |

A Pi adapter starts `pi` at `session/new`, which is where its second goes (read from the adapters' source). That `codex-acp` starts the app server during `initialize` is inferred from the times. The first-chunk column leaves out Pi's first turn, whose first chunk is the banner. The slowest turn of each of `@geohar/pi-acp` and `codex-acp` is the `Say ok.` right after a cancel (`geohar-pi-acp-cancel.jsonl:30`, `codex-acp-cancel.jsonl:42`).

## Verdicts

**Pi: a thin adapter of Nexus's own over `pi --mode rpc`.** Both adapters failed a bridge rule. The bridge refused to start a Pi worker that names a model (`pi-acp-bridgemodel.jsonl:1`, `geohar-pi-acp-bridgemodel.jsonl:1`). Both adapters also reported a turn whose model call failed as a successful empty turn (`*-setmodel-unserved.jsonl:26` against `:27`). An unattended worker that hits a provider error or a usage limit would then end its turn with no reply and no error. The model failure has a fix in the bridge that works for any agent. Every adapter here advertises a config option with category `model` (`pi-acp-init.jsonl:17`, `geohar-pi-acp-init.jsonl:17`, `codex-acp-init.jsonl:21`), so the bridge can fall back from `session/set_model` to `session/set_config_option`. The lost error has no such fix, because no ACP message in the turn carries it.

`pi --mode rpc` carries what the adapters drop. `pi.md` measured its `message_end` with `stopReason` and `errorMessage` on an abort, and its per-message `usage`. That it reports a provider error the same way is inferred. Both adapters set Pi's model over that same RPC when asked with `session/set_config_option` (`pi-acp-setmodel.jsonl:28`). The thin adapter can keep what the spike measured here: a load by Pi's session ID, which is `pi --mode rpc --session <file>` in the recorded folder through the link (`geohar-pi-acp-handoff.jsonl:70`), and a `session/list` that reads each file's first line.

This verdict is a judgment for the person. If P1 changes the bridge to set models with `session/set_config_option`, and accepts lost errors, no `usage` entries and the banner, then `@geohar/pi-acp` 0.5.0 as it is answers every handoff question (`geohar-pi-acp-handoff.jsonl:8`, `:70`). It also keeps the command input and output that `pi-acp` drops (`geohar-pi-acp-bridge.jsonl:18`). If an adapter is used as it is, choose that one over `pi-acp`.

**Codex: `@agentclientprotocol/codex-acp` 2.13.0 as it is.** It loads a session file it did not create by the thread ID and recalls the planted fact through the link (`codex-acp-handoff.jsonl:203`). It refuses a file whose two provider fields name `openai` (`:224`). The copy must rewrite both fields to the pylon's provider, as `codex.md` found. That refusal comes from Codex itself, so a thin adapter over `codex app-server` would get it too (inferred from the same text in `codex.md`). Two bridge rules fail. A cancel leaves the running command to finish (`codex-acp-cancel.jsonl:35`). The bridge's `result` entry for a command has `output: ""` (`codex-acp-bridge.jsonl:19`), because `codex-acp` sends the output in `_meta.terminal_output_delta` (`codex-acp-tool.jsonl:49`) and the bridge reads only text `content`. Neither failure loses the turn or its reply, so the verdict stands, and the missing output is a bridge change for C1.

C1 and C2 must handle these:

- Give the provider rewrite to the handoff, both fields.
- Start `codex-acp` with `INITIAL_AGENT_MODE=agent-full-access`, since the pylon is the sandbox.
- Read the recorded folder before the seed makes the link, because Codex lists a link's target (`codex-acp-handoff.jsonl:236`).
- A laptop session made by `codex exec` is not listed at all (`codex-acp-handoff.jsonl:10`).
- A cancelled command reports `completed` with exit code 0 after its turn ended (`codex-acp-cancel.jsonl:34`). What the bridge does with that update was not recorded.
- `codex-acp` was still running 2 s after the bridge's SIGKILL, where both Pi adapters were gone (`codex-acp-bridge.jsonl:16`). Whether it exits later was not measured.

## The probes

| File | What it does |
| --- | --- |
| `acp.mjs` | The ACP client, grown from `../../acp-worker/acp.mjs`. It logs every message, allows every permission request, and cuts each UUID and masks tokens before a line reaches disk. |
| `probe.mjs <adapter> <scenario>` | The scenarios `init`, `tool`, `cancel`, `overlap`, `kill`, `setmodel`, `nosignin`, `handoff`, `bridge` and `bridgemodel`. `S0_MODEL` picks the model of `setmodel`. `S0_RUN` names a second run, as in `setmodel-unserved` and `cancel-full-access`. |
| `run.sh <adapter> <scenario> [seconds]` | Runs one scenario under `timeout`, writes its console to `out/`, and lists any adapter, agent or `sleep` still running afterwards |
| `check-logs.mjs` | Fails when `out/` holds an email address, a token, the git identity, an account ID field, a secret placeholder or a full UUID |
| `rescrub.mjs` | Runs the scrub of `acp.mjs` over `out/` again. It fixed `pi-acp-handoff.*`, written before the scrub cut a UUID that follows `_`. |

To rerun a scenario in a pylon, install the adapters as above, then run this from the repository root:

```sh
interrogate/handoff/acp-adapters/run.sh codex-acp handoff
S0_RUN=unserved S0_MODEL=openai/gpt-4.1-mini interrogate/handoff/acp-adapters/run.sh pi-acp setmodel
node interrogate/handoff/acp-adapters/check-logs.mjs
```

Each sleep a probe asks for carries the adapter in its fraction, such as `sleep 41.1` for `pi-acp`, so two adapters can run at once without reading each other's processes. No run hit its timeout, and no `out/*.txt` holds a `HANG` line. A `left-behind` note names what a probe killed after an adapter closed. One earlier `codex-acp bridge` run crashed in the probe and left its bridge, adapter and outbox sender running. The spike killed them by PID and reran the scenario, so the log in `out/` is from the rerun. After the last run, no adapter, agent, bridge or probe sleep was running.
