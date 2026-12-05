# W0: Antigravity over ACP in a VM pylon

This folder holds spike W0 of [the plug-and-play plan](https://github.com/ramtinJ95/nexus/blob/docs/plug-and-play-plan/docs/explorations/plug-and-play.md), which lives on the `docs/plug-and-play-plan` branch. The spike ran the official `agy acp` as `user` in a Nexus VM pylon on 2026-12-05 and recorded every ACP message. Nothing under `src/` changed.

The spike passes the plan's Live box:

- The tool turn ends with `stopReason: "end_turn"`.
- No host that a turn needs is refused. The policy refuses one host, the profile-picture host `lh3.googleusercontent.com`, and the turn passes without it.
- After a pause and wake of the pylon, a new process loads the first session, and the agent recalls the first turn.
- A turn after `session/set_model` runs on the model that was set.

The sign-in is the operator's Google subscription login, not a Gemini API key. The spike ran only the unmodified `agy`. Every turn went through `agy acp`.

## Install

`curl -fsSL https://antigravity.google/cli/install.sh | bash` installed `agy` 1.5.25 at `~/.local/bin/agy`.

| Item | Value |
|---|---|
| Manifest | `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json` |
| Artifact | `https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.25-4542227695927296/linux-x64/cli_linux_x64.tar.gz`, 108905425 bytes |
| Manifest SHA-512 | `b14aeb6be86ba4111ed327e18c6b7b624bb17d34dbf9d72b9e3abb77af7caf1108a45fe6f480764f1e95adeb684bc4112642bc0ce4d5a7637a6eef74edf85e0a`, which matches the archive |
| Archive SHA-256 | `1b46028b579c9e14ddff352caa5d921a4e9c6bd81cdfa936ab4c48ec5c217210` |
| Binary SHA-256 | `f3eb9b40b736feb411c086e41f2bb314af91470c60d4fe1973125482f983e449`, 318768104 bytes |

Every `agy` launch starts a background self-update process. The binary kept the same hash through all three stages. An image that pins a version has to expect `agy` to replace itself when Google publishes a new release.

## How the sign-in is stored

On Linux, `agy` uses the OS keyring only when a D-Bus session bus exists. A pylon has no D-Bus, because PID 1 is `tini` and no `dbus` package is installed. Without a bus, `agy` logs `Using file-based token storage because no D-Bus session bus detected` and keeps the sign-in in one file:

| File | Size | Mode | Written at sign-in |
|---|---|---|---|
| `~/.gemini/antigravity-cli/antigravity-oauth-token` | 577 bytes | `600` | yes, and again at each token refresh |
| `~/.gemini/antigravity-cli/cache/acp-auth-state.json` | 29 bytes | `600` | yes, but `agy` works without it |
| `~/.gemini/antigravity-cli/log/acp-login-<stamp>.log` | 1737 bytes | `644` | yes, a log |

`~/.gemini/antigravity-cli/installation_id` existed before the sign-in. A home without it gets a new one, and the sign-in still works. No keyring entry exists.

The spike never read, printed, or decoded these files. It compared their hashes, sizes, and modification times only.

## What a pylon needs

- The `agy` binary at `~/.local/bin/agy`. The install needs `antigravity-cli-auto-updater-974169037036.us-central1.run.app` and `storage.googleapis.com`.
- No keyring and no D-Bus. Adding a D-Bus session bus would make `agy` move the sign-in into a keyring, and a keyring would need a daemon and an unlock at every boot.
- A persistent home. The token file is on the pylon's disk, so it survives a pause.
- Egress to the four hosts in [Hosts](#hosts).
- A sign-in, with one of the options in [A second pylon](#a-second-pylon).

To sign in, the person runs this in a terminal of the pylon:

```sh
~/.local/bin/agy acp --login
```

The command prints an `accounts.google.com` link whose redirect is `https://antigravity.google/oauth-callback`. The person opens the link on any device and signs in. Then they paste the code from the callback page, or the full URL of that page, and press Enter. The command first tries `xdg-open`, which a pylon lacks, and then waits for the pasted code. It behaves the same with and without a TTY. No local callback listener is involved.

## Sign-in across a pause and a reboot

The pylon paused after Stage B and woke for Stage C. The wake was a cold boot, with an uptime of 18 s at the first check. The token file kept its hash and modification time across the pause. `agy models` listed all 20 models, and `agy usage` answered. That run refreshed the expired access token, which rewrote the file.

No keyring process exists, so the pause could not have stopped one. The cold boot is the reboot test, and the sign-in survived it.

## Outcome of each call

Each row names its log in `out/`. The `t` field counts milliseconds from the spawn of `agy acp`.

| Call | Outcome | Log |
|---|---|---|
| `initialize`, no sign-in | Answers in 194 ms. It lists the auth methods `oauth-personal`, `oauth-business`, `gemini-api-key`, and `agent-platform`. | `init-…12-20-40…` |
| `session/new`, no sign-in | Error `-32000 Authentication required`. | `init-…12-20-40…` |
| `session/new`, signed in | Answers in 963 to 1355 ms over 12 runs. It returns `models`, `modes`, `configOptions`, and `_meta`. The default model is `gemini-4-neon-high`. 20 models are available. | `init-…13-09-13…` |
| `session/prompt`, file edit and command | `end_turn` in 12.0 s. Two `session/request_permission` requests were answered `allow_once`. The agent wrote `w0-note.txt` and ran `wc -c w0-note.txt`. | `tool-…` |
| `session/cancel` during `sleep 30` | The prompt answers `cancelled` 9 ms after the cancel. The tool call ends `failed` with "Command was terminated by signal or canceled". No `sleep` process is left. | `tool-…` |
| `session/prompt` after the cancel | `end_turn` in 3.1 s. The session takes the next prompt. | `tool-…` |
| Two prompts in flight | The first prompt answers `end_turn` 7 ms after the second is sent, while its `sleep 10` still runs. The second prompt answers 18.6 s later. Its reply text is "second", then "first-done", so the first prompt's late output lands inside the second turn. | `overlap-…` |
| A long reply | 150 numbers arrive as 19 `agent_message_chunk` updates. The first arrives at 6.3 s. | `chunk-…` |
| `session/set_model` to `claude-sonnet-5-5-low` | Answers `{}` in 17 ms, then sends a `config_option_update` with `currentValue: "claude-sonnet-5-5"`. The next turn ends `end_turn`. | `setmodel-…` |
| `session/set_config_option`, `configId: "model"` | Answers with the updated `configOptions`. It is a second way to set the model. | `p0.jsonl` |
| `session/load` in a new process | Replays the earlier turns as updates before it answers. The session comes back on the default model, even when a different model was set before. | `load-…13-05-13…` |
| `session/load` of the first session after the pause | Answers in 1136 ms. It replays 3 user messages, 3 tool calls, 2 agent replies, and 2 thoughts. The recall turn answers that the agent created `w0-note.txt` with the line `pylon-w0` and ran `wc -c`. | `load-…15-11-21…` |
| `session/new` with a session ID of the caller's choice | The ID is ignored, both as `sessionId` and in `_meta`. No error is returned. `agy` makes its own UUID. | `newid-…` |
| `session/load` of an unknown ID | Error `-32002 Session not found`. | `newid-…` |
| Usage limit | Not attempted. Reaching a limit would spend the operator's quota. `agy usage` reports separate weekly and five-hour limits for Gemini models and for Claude and GPT models. | none |

## How the spike read the model after `session/set_model`

The turn after `session/set_model` ran on Claude Sonnet 5.5 (Low). Five signals agree:

- `agy`'s log says `Switching model in session 2fc7ab31-… to: Claude Sonnet 5.5 (Low)`.
- A `config_option_update` arrives with `currentValue: "claude-sonnet-5-5"`.
- The `usage_update` context size changes from 1048576 to 1000000.
- Before the turn, `agy usage` showed `1970-01-01` as the reset time for Claude and GPT models, which means unused. After the turn, the reset times are 13:01:28 plus five hours and plus seven days. 13:01:28 is the second the turn ran.
- The model names itself "Claude". This signal is the weakest of the five.

A bridge has to call `session/set_model` again after every `session/load`, because a loaded session returns to the default model.

## Whether an API key reaches the Neon models

The spike did not test it, because the sign-in is a Google login. The `agy` changelog for 1.5.12 says "Added Gemini 4 Neon (Low, Medium, High, and XHigh) to `/model` and `--model` when you connect with a `GEMINI_API_KEY`." The Google login reaches the Neon, Carbon, Hydrogen, and Orchestrator models and six Claude models.

## Hosts

`run.sh` records the DNS lookups of the whole pylon, which include those of the Claude Code session that drove the spike. To attribute each host, `strace` recorded `agy`'s own DNS queries during a Neon turn and during a Claude turn. Both turns reached these four hosts, and the egress policy allows all four:

- `daily-cloudcode-pa.googleapis.com`
- `aicode.googleapis.com`
- `www.googleapis.com`
- `play.googleapis.com`

Claude models in `agy` also go through these hosts, not through `api.anthropic.com`.

The policy refused two hosts during the turns:

- `lh3.googleusercontent.com`. `agy` asks it for the account's profile picture and logs `Failed to get profile picture: 403 Forbidden`. No turn needs it. Add it to the project's hosts to silence the log line.
- `http-intake.logs.us5.datadoghq.com`. Claude Code asks for it, not `agy`. The `agy` binary does not contain the name.

Each run's `*.hosts.txt` in `out/` lists its lookups.

## Latency

These are single-run numbers from one pylon. They show the order of magnitude and are not a benchmark.

- `initialize` answered in 194 to 385 ms over 15 runs, with a median of 240 ms. The laptop measured 154 ms. The time starts when the probe sends the request right after the spawn, so it includes the start of `agy`.
- The first `agent_message_chunk` of a one-word Neon turn arrived after 2.7 to 3.8 s over 5 turns with a valid access token. The laptop measured 4.5 s. A Claude turn took 1.6 s.
- Two turns that first refreshed an expired access token took 4.8 s and 11.6 s to their first chunk.

## Keeping one sign-in for every pylon

The operator wants a one-time sign-in that Nexus keeps and places in each pylon at boot, as it does for the Claude and ChatGPT logins. For this test only, the spike copied the token file as an opaque file. It never read, printed, or decoded the file and never sent it anywhere. All copies were deleted at 13:54 UTC, and a search of the disk found only the original file.

1. A fresh home that held only `antigravity-oauth-token`, mode `600`, ran `agy models` and an ACP turn to `end_turn`.
2. Two `agy acp` processes ran at the same time, each on its own copy. Both turns ended `end_turn`.
3. At 13:43, the access token from the 12:42 sign-in had expired.
   - A turn on copy A refreshed it and rewrote copy A, which changed hash and went from 577 to 576 bytes.
   - Copy B still held the original bytes. It worked after copy A had refreshed, and it rewrote itself to a third hash.
   - The original file had never been refreshed. It worked at 13:52 after both copies had refreshed.
   So every copy refreshes independently from the same refresh token, and no refresh replaced that token during the 70 minutes of the test.

What this means for Nexus:

- Hold `antigravity-oauth-token` alone. `acp-auth-state.json` and `installation_id` are not needed.
- Place it at `~/.gemini/antigravity-cli/antigravity-oauth-token` with mode `600` before `agy` starts.
- A pylon does not need to write a refreshed file back. Each pylon refreshes on its own.
- The held copy goes stale only when Google invalidates the refresh token. The spike did not see that happen. Revocation in the Google account, a password change, and a sign-out from `agy` would be the likely causes. These are inferred and not tested.
- One held token signs in every pylon. So a single revocation signs every pylon out at once, and the person signs in again once.
- Whether placing one sign-in in many pylons stays within Google's terms is for the operator to decide. In this scheme, only `agy` reads the file.

## A second pylon

A pylon that was never signed in has these options. None of them was tried in a way that moves a credential out of this pylon.

| Option | What it takes | Cost |
|---|---|---|
| The person signs in on each pylon | `~/.local/bin/agy acp --login` and a pasted code, once per pylon | About one minute of the person's time per pylon. Each sign-in creates a new refresh token. Google's OAuth documentation limits live refresh tokens per account and client, and a sign-in past the limit silently invalidates the oldest one. This limit is from Google's documentation and was not tested. |
| Nexus holds one token file and places it at boot | The test in [Keeping one sign-in for every pylon](#keeping-one-sign-in-for-every-pylon) | One sign-in for every pylon. Nexus stores a long-lived credential and has to protect it like the Claude and ChatGPT logins. One revocation signs every pylon out. |
| A Gemini API key | The `gemini-api-key` auth method and a pylon secret whose value the host swaps in | The plan's first design. Billing is per token, not the subscription. The changelog says the key reaches Neon. Not tested. |
| Application Default Credentials | `AGY_ADC_AUTH` and a Google Cloud project | Pay-as-you-go billing in a Google Cloud project. The ADC file is also a credential to place. Not tested. |

## The probes

Two sets of probes live here. `probe.mjs` and its helpers were written for this spike. The other files are the interrogation's probes from the laptop, copied from `~/acp-probes`.

| File | Covers |
|---|---|
| `probe.mjs init` | `initialize` and `session/new`, with no prompt |
| `probe.mjs hello` | One turn with a one-word reply, used for the sign-in copies |
| `probe.mjs tool` | A turn that edits a file and runs a command, a `session/cancel` during a second turn, and a third turn |
| `probe.mjs overlap` | A second prompt sent while the first prompt runs a command |
| `probe.mjs chunk` | The chunking of a long reply |
| `probe.mjs load [key]` | `session/load` in a new process, the replay count, and a recall turn. `key` names an entry in `out/sessions.json`. The default is `first`. |
| `probe.mjs setmodel [model]` | `session/set_model` to a model that is not the default, then a turn |
| `probe.mjs newid` | `session/new` with a session ID of the caller's choice, and `session/load` of that ID |
| `run.sh <scenario>` | Runs one `probe.mjs` scenario under `tcpdump` and writes `out/<run>.hosts.txt` |
| `hosts.mjs` | Sorts a DNS capture against `egress-allowlist.txt` and the `agy` binary, and counts refusals in `agy`'s log |
| `check-logs.mjs` | Fails when a log in `out/` holds an email address, a Google token, the git identity of the machine, or an unmasked subscription tier |
| `redact.mjs` | Masks `_meta.antigravity.tier`, which names the account's plan. `probe.mjs` applies it as it records. |
| `acp.mjs` | The interrogation's shared ACP client |
| `p0-session.mjs` | `session/new` fields, `session/set_model`, and `session/set_config_option`, with no prompt. It ran here and wrote `out/p0.jsonl`. |
| `p1-tool.mjs` | One tool turn. `prompt2.txt` is a prompt for it that asks for a verdict block. |
| `p4-cancel.mjs` | `session/cancel` during a command, then the next turn |
| `p5-overlap.mjs` | A second prompt during a command |
| `p6-kill.mjs` | `agy` killed with SIGKILL during a turn, then `session/load` in a new process |
| `p8-overlap-text.mjs` | A second prompt during a streamed reply |
| `feed.ts` | Feeds the laptop's recorded logs through the control plane's code. The laptop logs `out/p2.jsonl`, `p5`, `p6a`, `p6b`, and `p8` were not copied, so `feed.ts` cannot run here. The logs from this spike use a different line shape. |
| `reader.ts` | Shows that the byte-offset transcript reader follows an appended log. It runs here. |
| `paths.mjs` | Checks the repository paths that the plan names. Run it from the repository root on the plan's branch. |
| `w1-usage.sh` | The W1 prototype that adds a `usage` entry kind and typechecks. |

Only `p0-session.mjs` and `reader.ts` ran in the pylon. `probe.mjs` covers the same scenarios as `p1`, `p4`, `p5`, and `p8`. Nothing here repeats the kill test of `p6`.

A line in a `probe.mjs` log is `{t, dir, msg}` for a JSON-RPC message, where `dir` is `>` for sent and `<` for received. A `{t, note, data}` line records what the probe measured or decided. `agy`'s own logs went to `/tmp/acp-agy-logs` and are not committed, because they name the account.

To rerun a scenario, run this from the repository root in a signed-in pylon:

```sh
interrogate/acp-worker/run.sh tool
node interrogate/acp-worker/check-logs.mjs
```

`run.sh` needs `tcpdump` and passwordless `sudo`. The spike installed `tcpdump` and `strace` with `apt-get install --no-install-recommends`. Neither package is needed for the sign-in.
