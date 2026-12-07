# W0: Antigravity over ACP in a VM pylon

This folder holds spike W0 of [the plug-and-play plan](https://github.com/ramtinJ95/nexus/blob/5d4d63bf2685ddcda05e5599b1f34db2bd12f0b3/docs/explorations/plug-and-play.md). The spike ran the official `agy acp` as `user` in a Nexus VM pylon on 2026-12-05 and recorded every ACP message. Nothing under `src/` changed.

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

The operator dropped this design after the test below. A pylon now gets the sign-in by placeholder, as in [Sign-in by placeholder](#sign-in-by-placeholder).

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

The placeholder design replaces these options. See [Sign-in by placeholder](#sign-in-by-placeholder). The table stays as the record of what was weighed.

A pylon that was never signed in has these options. None of them was tried in a way that moves a credential out of this pylon.

| Option | What it takes | Cost |
|---|---|---|
| The person signs in on each pylon | `~/.local/bin/agy acp --login` and a pasted code, once per pylon | About one minute of the person's time per pylon. Each sign-in creates a new refresh token. Google's OAuth documentation limits live refresh tokens per account and client, and a sign-in past the limit silently invalidates the oldest one. This limit is from Google's documentation and was not tested. |
| Nexus holds one token file and places it at boot | The test in [Keeping one sign-in for every pylon](#keeping-one-sign-in-for-every-pylon) | One sign-in for every pylon. Nexus stores a long-lived credential and has to protect it like the Claude and ChatGPT logins. One revocation signs every pylon out. |
| A Gemini API key | The `gemini-api-key` auth method and a pylon secret whose value the host swaps in | The plan's first design. Billing is per token, not the subscription. The changelog says the key reaches Neon. Not tested. |
| Application Default Credentials | `AGY_ADC_AUTH` and a Google Cloud project | Pay-as-you-go billing in a Google Cloud project. The ADC file is also a credential to place. Not tested. |

## Sign-in by placeholder

The operator chose the sign-in that the Claude and ChatGPT logins use. The control plane holds the Google login and refreshes it. Each pylon sees a placeholder in an environment variable. A boot script writes `agy`'s token file with the placeholder as the access token, no refresh token, and an expiry in 2100. The host swaps the placeholder for the real access token in requests to the grant's hosts. `piChatgptLogin` in `src/probe/guest/launchers.ts`, `src/control/chatgpt-token.ts`, and `networkOptions` in `src/pylon-vm/network.ts` do this for ChatGPT.

The pattern can work for `agy`. Everything a pylon can show holds:

- `agy` runs a turn from a file that holds only an access token, `token_type`, an expiry in 2100, and `auth_method`.
- `agy` never refreshes that file, never rewrites it, and never deletes it.
- `agy` sends the access token only in `Authorization: Bearer` headers, to four Google hosts.
- `agy` sends a placeholder-shaped token unchanged, so nothing in `agy` checks the token before Google does.
- A script outside `agy` can refresh the login with `agy`'s public OAuth client. The refresh returns no new refresh token.

The swap itself is unproven. It needs the real token outside the pylon, and that cannot run here. A later pull request runs it on the real install.

The design refreshes the login with `agy`'s OAuth client outside `agy`. The brief for W0 said that Google's terms forbid the use of `agy`'s OAuth credentials outside `agy`. Whether this design fits Google's terms is for the operator to decide. The spike made one such refresh, because the operator asked for it.

### How the spike looked at the requests

A local `mitmproxy` 8.1.1 sat between `agy` and Google. `agy` reached it through `HTTPS_PROXY`, and trusted its certificate authority through `AGY_CA_CERT` and `SSL_CERT_FILE`. The telemetry client needs `SSL_CERT_FILE`, because it ignores `AGY_CA_CERT`. The proxy ran in this pylon and stored no request. An addon read the token values from the token files and printed only the host, the method, the path without its query, the status, and where a known token appeared. Its output went through a filter that masks any run of 40 or more token characters. During the `agy models` runs, `strace -e trace=connect` showed that every TCP connection `agy` made went to the proxy. The ACP turn ran without `strace`, and it reached the same hosts that the DNS trace of Stage B found.

The scripts are in `placeholder/`. The proxy labels a token by the file it came from. `real` is the signed-in home, `test` is `/tmp/agy-d/home-b`, and `made-up` is `/tmp/agy-d/home-c`, which held the made-up and the placeholder-shaped tokens.

### 1. The token file, and what `agy` accepts

`node placeholder/shape.mjs ~/.gemini/antigravity-cli/antigravity-oauth-token` describes the real file without its values:

```
577 bytes, first byte '{', printable ASCII
(root): object with 3 keys
token: object with 5 keys
token.access_token: string, length 258, chars a-z A-Z 0-9 other:"-._"
token.token_type: string, length 6, chars a-z A-Z
token.refresh_token: string, length 127, chars a-z A-Z 0-9 other:"-/_"
token.expiry: string, length 30, chars A-Z 0-9 other:"-.:" time, past by 2.6 h
token.expires_in: number, 4 digits
auth_method: string, length 8, chars a-z
id_token_email: string, length 17, chars a-z 0-9 other:".@"
format: JSON
```

The expiry is an RFC 3339 time with nanoseconds. It was 2.6 hours in the past when the spike read it, so the access token had expired. `id_token_email` holds the account's email address. After a refresh, the access token was 260 characters long.

`auth_method` is `"consumer"`. `node placeholder/sign-in-kind.mjs` prints the value only because it is a literal of the binary, which holds it 168 times. So the value names the kind of sign-in, not the account. A boot script has to write it.

`placeholder/write-test-file.mjs <home> <shape> <source>` writes a test file into a fresh home and prints only its key names. `placeholder/models.sh <home> <label>` runs `agy models` there through the proxy. These are the shapes the spike tried, each with the real file's current access token:

| Shape | Keys | `agy models` |
|---|---|---|
| `minimal` | `token.access_token`, `token.token_type`, `token.expiry` | Fails with `Please sign in to view available models`. `agy` sends no request and logs `Unknown auth method:`. |
| `auth-method` | `minimal` and `auth_method` | Works. Exit 0 and 20 models. |
| `no-refresh` | every key of the real file except `token.refresh_token`, with the expiry in 2100 | Works. Exit 0 and 20 models. |

The `empty-refresh` shape, with an empty `refresh_token`, did not run, because `no-refresh` already works without the key.

So the smallest file is the following. A boot script writes it with the placeholder as `access_token`, and mode `600`:

```json
{"token":{"access_token":"<placeholder>","token_type":"Bearer","expiry":"2100-01-01T00:00:00Z"},"auth_method":"consumer"}
```

One ACP turn ran from the `auth-method` file with the real token. `out/hello-2026-12-05T18-49-12-878Z.jsonl` holds it:

```
    205ms initialize answered {"latencyMs":198}
   1742ms session/new answered {"latencyMs":1536,"sessionId":"438fcd41-…","currentModelId":"gemini-4-neon-high",…}
   4657ms prompt hello answered {"stopReason":"end_turn","turnMs":2915,"firstChunkMs":2899,…}
file unchanged
```

Then the same `auth-method` file held a made-up access token of the same length and alphabet:

```
agy models rc=1 output lines=2
Error: Eligibility check failed: UNAUTHENTICATED (code 401): Request had invalid authentication credentials. …
   2 GET www.googleapis.com/oauth2/v2/userinfo -> 401
   4 POST daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist -> 401
   2 POST play.googleapis.com/log -> 401
   1 GET <masked>.us-central1.run.app/manifests/linux_amd64.json -> 200
token file: unchanged
```

Every request to the three Google hosts carried the made-up token in `Authorization: Bearer`, and Google answered 401 to each. `agy` made no request to `oauth2.googleapis.com`, so it tried no refresh. It did not ask for a sign-in, and it neither rewrote nor deleted the file. This is how a pylon looks before the host swaps the token.

Over ACP, the same file opens a session. `session/new` answers without `models`. The prompt answers `stopReason: "end_turn"` after 51 ms, with the reply `⚠ failed to construct executor: plan model not specified; you must specify a valid model`. `out/hello-2026-12-05T18-49-42-740Z.jsonl` holds it. A bridge has to treat a `session/new` without `models` as a failed sign-in, because the turn that follows reports `end_turn`.

Then the file held a value in the shape of a Gondolin placeholder, `<48 hex characters>.antigravity_token`, 66 characters long. This pylon's own placeholders have that shape, for example `<hex>.gh_token`. `agy` sent the value unchanged in `Authorization: Bearer` in all 9 requests, and Google answered 401 as before.

Apart from Google, nothing checks the token:

- `agy` does not decode the token. A made-up value and a placeholder-shaped value of another length both reached the header unchanged.
- The calls that need the account's identity go to Google with the token. They are `www.googleapis.com/oauth2/v2/userinfo` and `fetchUserInfo` on `daily-cloudcode-pa.googleapis.com`. The email in the file is not needed.
- The binary names `https://www.googleapis.com/oauth2/v3/tokeninfo`, but no run called it.

### 2. Where the token goes

The access token goes only into `Authorization: Bearer` request headers. The proxy found it in no URL path, no query, no form, and no body. No answer echoed it back. A turn sent it to these hosts:

| Host | Requests that carried the token |
|---|---|
| `daily-cloudcode-pa.googleapis.com` | `loadCodeAssist`, `fetchUserInfo`, `fetchAdminControls`, `listExperiments`, `retrieveUserQuotaSummary`, `fetchAvailableModels`, `writeTrajectoryAcls`, `streamGenerateContent` |
| `aicode.googleapis.com` | `v1alpha:fetchConfig`, `v1alpha:fetchLicenses` |
| `www.googleapis.com` | `oauth2/v2/userinfo` |
| `play.googleapis.com` | `log`, which is telemetry |

`lh3.googleusercontent.com` (the profile picture) and the update manifest on `antigravity-cli-auto-updater-974169037036.us-central1.run.app` get no token.

The refresh token goes in a form body to `oauth2.googleapis.com/token`, and only when `agy` refreshes. A placeholder file has no refresh token and an expiry in 2100, so `agy` never makes that request.

Gondolin swaps a placeholder in request headers, Basic auth included, toward the grant's hosts. Nexus does not set `replaceSecretsInQuery`, and Gondolin never swaps a body. Because `agy` puts the token only in headers, the swap covers every request that needs it. The grant needs the first three hosts. `play.googleapis.com` gets the placeholder unswapped and answers 401, unless the grant includes it or `agy acp` runs with `--disable-telemetry`.

### 3. Sign-in and refresh without `agy`

`node placeholder/sign-in-link.mjs` starts `agy acp --login` in an empty home, reads the link, and stops it:

```
endpoint: https://accounts.google.com/o/oauth2/auth
access_type: offline
client_id: 1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com
code_challenge: <masked, length 43>
code_challenge_method: S256
prompt: consent
redirect_uri: https://antigravity.google/oauth-callback
response_type: code
scope:
  https://www.googleapis.com/auth/cloud-platform
  https://www.googleapis.com/auth/userinfo.email
  https://www.googleapis.com/auth/userinfo.profile
  https://www.googleapis.com/auth/cclog
  https://www.googleapis.com/auth/experimentsandconfigs
  https://www.googleapis.com/auth/aicode
  openid
state: <masked, length 22>
waits for a pasted code: true
```

The sign-in uses PKCE with S256. The person pastes the code from `https://antigravity.google/oauth-callback`.

The token endpoint is `https://oauth2.googleapis.com/token`, the one URL of that form among the binary's strings. A refresh sends a client secret. The proxy recorded `agy`'s own refresh in the signed-in home:

```
POST oauth2.googleapis.com/token -> 200
    client secret #2 in form field client_secret
    refresh token of real in form field refresh_token
    form fields: client_id, client_secret, grant_type, refresh_token
    answer keys: access_token, expires_in, id_token, scope, token_type
    expires_in: 3599
```

The binary holds three OAuth client IDs and three `GOCSPX-` client secrets. Their places in the binary do not pair them. The client ID comes from the sign-in link. The secret is the one the proxy saw `agy` send, the second of the three in byte order, which starts with `GOCSPX-K58F`. Plain `sort` orders by the locale, and under `en_US.UTF-8` another secret comes second, so the command sets `LC_ALL=C`. This page does not spell out the whole secret, so that a push does not trip a secret scanner. Get it from the binary:

```sh
strings -n 8 ~/.local/bin/agy | grep -o -E 'GOCSPX-[A-Za-z0-9_-]{28}' | LC_ALL=C sort -u | sed -n 2p
```

`node placeholder/refresh.mjs <client_id> <client_secret>` made one refresh by hand from this pylon, with the real file's refresh token:

```
HTTP 200
answer keys: access_token, expires_in, id_token, scope, token_type
expires_in: 3599
new refresh token in answer: no
real file unchanged
real home agy models rc=0 lines=21
```

To sign in and refresh without `agy`, a control plane needs these:

- The refresh token from one sign-in. To sign in, the control plane builds the link above with its own PKCE verifier and state. The person pastes the code back. The control plane then exchanges the code at `https://oauth2.googleapis.com/token` with the client ID, the client secret, the verifier, and the `redirect_uri`. The exchange is inferred from the link and from standard OAuth. The spike did not run it, because a second sign-in would make a new refresh token.
- The client ID and the client secret, which ship in the public binary. A new `agy` release may change them.
- A refresh before each access token expires. `expires_in` is 3599 seconds, so refresh about every 50 minutes and hand the new token to every probe.
- Egress to `oauth2.googleapis.com` for the refresh. The person's browser reaches `accounts.google.com` and `antigravity.google`.

No refresh in Stage B or Stage D returned a new refresh token. So the control plane keeps one refresh token until Google invalidates it. A sign-out from `agy`, a revocation in the Google account, or a password change would invalidate it. Those causes are inferred and not tested.

### What is still unproven

- The swap with the real token outside the pylon, where Gondolin puts the real token into `agy`'s requests. A later pull request runs it on the real install.
- What a turn does when the real token changes during the turn. The control plane hands out a new token about every 50 minutes.
- The code exchange by a control plane, described in the previous section.
- Whether a refresh token survives for weeks. The spike watched one refresh token for about six hours.

All test files and fresh homes were deleted when Stage D ended. The real token file stayed in place, and only `agy`'s own refresh rewrote it.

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
| `placeholder/` | The scripts of [Sign-in by placeholder](#sign-in-by-placeholder): the token file shape, the test files, the recording proxy, the sign-in link, and one refresh by hand |

Only `p0-session.mjs` and `reader.ts` ran in the pylon. `probe.mjs` covers the same scenarios as `p1`, `p4`, `p5`, and `p8`. Nothing here repeats the kill test of `p6`.

A line in a `probe.mjs` log is `{t, dir, msg}` for a JSON-RPC message, where `dir` is `>` for sent and `<` for received. A `{t, note, data}` line records what the probe measured or decided. `agy`'s own logs went to `/tmp/acp-agy-logs` and are not committed, because they name the account.

To rerun a scenario, run this from the repository root in a signed-in pylon:

```sh
interrogate/acp-worker/run.sh tool
node interrogate/acp-worker/check-logs.mjs
```

`run.sh` needs `tcpdump` and passwordless `sudo`. The spike installed `tcpdump` and `strace` with `apt-get install --no-install-recommends`. Neither package is needed for the sign-in.
