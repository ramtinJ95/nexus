# Codex in a pylon, the prototype of mp-13

This page reports the "Prototype first" box of [`mp-13`](multiplayer-plan.md#mp-13-codex-inside-a-pylon) and sets out the design that the rest of the slice would follow. It is written for the operator. Two decisions on it are yours. One is how an engineer signs in. The other is whether pi sessions on a shared install use the same login.

The prototype ran on 2026-11-30 in one pylon of the `nexus-mp` project, at `multiplayer` `288186fa`. That pylon is granted the `chatgpt` login. The control plane holds the harness's Sign in with ChatGPT and hands its access token to the probe, and the guest sees only the placeholder in `NEXUS_CHATGPT_TOKEN`. The edge swaps that placeholder on requests to `api.openai.com` and nowhere else. No sign-in ran, and no refresh token or real access token was read. Two requests reached the model. Every command below ran in that guest, and every credential is left out of the output.

## Half 1 passed, and Codex answers on the placeholder

### Codex takes the token as an API key, not as a ChatGPT login

The harness's token is not the kind that Codex's own `codex login` makes. pi-ai's Sign in with ChatGPT (`node_modules/@earendil-works/pi-ai/dist/auth/oauth/openai-chatgpt.js`) registers a client of its own at each login and asks for the scope `chatgpt.tokens.use.direct` with the resource `https://api.openai.com/v1`. Its access token is a bearer key for `api.openai.com/v1/responses`. pi uses it that way today. Codex's ChatGPT mode instead sends a token from Codex's own client to `chatgpt.com/backend-api/codex`, and the edge does not swap anything there.

So Codex gets the token the way it gets an API key. A model provider in `config.toml` names the environment variable that holds the key:

```toml
model = "gpt-6-astra"
model_provider = "nexus-chatgpt"
check_for_update_on_startup = false

[model_providers.nexus-chatgpt]
name = "ChatGPT via the Nexus edge"
base_url = "https://api.openai.com/v1"
env_key = "NEXUS_CHATGPT_TOKEN"
wire_api = "responses"
requires_openai_auth = false
```

Codex reads the raw placeholder from `NEXUS_CHATGPT_TOKEN` and sends it as `Authorization: Bearer`. It does not decode the value, and it keeps no expiry and no refresh token for it. No file that Codex writes holds the placeholder. The placeholder is 68 characters with one dot, so it is not a JWT.

### The run

```sh
npm install --prefix "$S/codex-npm" @openai/codex        # 0.172.0, from registry.npmjs.org only
CODEX_HOME="$S/codex-home-a" RUST_LOG=info,reqwest=debug \
  codex exec --skip-git-repo-check -s read-only 'Reply with the single word: pong' </dev/null
```

```text
model: gpt-6-astra
provider: nexus-chatgpt
...
codex
pong
tokens used
11,409
```

It exited 0. Then the interactive TUI, which a Nexus session would run, opened in a pty with no sign-in screen and no trust prompt. It answered the same question, and its rollout file under `$CODEX_HOME/sessions/` records the answer `pong`. Those two runs are the only requests that carried the placeholder.

### What Codex called

From `RUST_LOG` in the guest, the passing run made two connections:

| Host | Path | Result |
|---|---|---|
| `api.openai.com` | `POST /v1/responses`, over HTTPS and not a websocket, because a custom provider does not use websockets | 200, streamed |
| `ab.chatgpt.com` | `/otlp/v1/metrics`, a metrics flush at exit | `403 blocked by policy`, and Codex still exited 0 |

The npm install needed only `registry.npmjs.org`, because the platform binary comes as the npm package `@openai/codex-linux-x64`. Codex printed one warning that is not about auth, `could not find bubblewrap on PATH ... Codex will use the bundled bubblewrap`.

### Nothing readable in the guest is a real token

A scan looked for JWT-shaped strings in `/home`, `/root`, `/etc`, `/run`, `/var`, `/opt`, `/tmp`, `/usr/local`, and every process's `/proc/<pid>/environ`, both as `user` and as root. It printed only paths and JWT headers. There were six matches, and none is a credential:

- Three are test fixtures. Two are zod's, and one is `src/control/chatgpt-token.test.ts`'s.
- One is `~/.claude/policy-limits.json.signature.json`, a policy signature that Claude Code writes.
- One is in Codex's `logs_2.sqlite`. Codex logs response headers, and this is the `__oailb` load-balancer cookie that `api.openai.com` set. Its claims are `aud`, `exp`, `host`, `iat`, and `iss=edge-gateway`.
- One is the fake `alg: none` token this prototype wrote for the expired-token test below.

`grep -rlF "$NEXUS_CHATGPT_TOKEN"` over the Codex home and both work directories found nothing. The only file that holds the placeholder is `~/.pi/agent/auth.json`, which the pi launcher writes on purpose.

### A token Codex cannot decode, or one it thinks has expired

Those two cases belong to Codex's own ChatGPT mode, which keeps `~/.codex/auth.json`. Both tests used values made up for the test, never the placeholder. Both pointed `chatgpt_base_url` and `CODEX_REFRESH_TOKEN_URL_OVERRIDE` at a blocked host.

- **A token Codex cannot decode** (`"access_token": "not-a-jwt"`). `codex login status` printed `failed to deserialize CLI auth from file: invalid credential JSON`. `codex exec` did not stop there. It fell back to no credential and sent the turn to `api.openai.com/v1/responses`. It tried 5 websocket retries, then 5 HTTPS retries, and ended with `401 Unauthorized: Missing bearer or basic authentication in header` and exit 1. Those requests carried no credential, so they spent nothing. I had not expected them.
- **An expired token** (a JWT whose `exp` had passed). `codex login status` printed `Logged in using ChatGPT`. `codex exec` refreshed before every step. It sent 32 refresh requests in one turn, and the edge refused each one with `403 blocked by policy`. The log shows `Failed to refresh token: 403 Forbidden` each time. The turn ended with `workspace routing discovery failed` and exit 1, and no model request left the guest. Codex also called `https://chatgpt.com/backend-api/codex/models` four times with the fake token, ignoring `chatgpt_base_url`, and got 401.

The env-key setup has neither failure. When the variable is unset, Codex fails locally with `Missing environment variable: NEXUS_CHATGPT_TOKEN`. With a wrong key and retries set to 0, it got one `401 Incorrect API key provided` and exited 1. A pylon would see that 401 if the control plane failed to refresh a person's token.

## Half 2 passed, and the control plane can own the refresh token

### What Codex in the guest does about refresh

In env-key mode Codex never refreshes. The passing run's log shows no refresh request, only config flags such as `auth_env_refresh_token_url_override_present=false`. So the guest needs no refresh token, and the edge is never asked to pass a refresh.

In its own ChatGPT mode, Codex does refresh by itself. A listener on `127.0.0.1` took the place of the token endpoint and answered 403 as the edge does, so the fake refresh token never left the guest. It recorded 33 requests in one `exec`, all of this shape:

```text
POST /oauth/token            (https://auth.openai.com/oauth/token unless overridden)
content-type: application/json
{"client_id": "app_EMoamEEZ73f0CkXaXp7hrann", "grant_type": "refresh_token",
 "refresh_reason": <16 chars>, "refresh_token": <the stored refresh token>}
```

That request uses Codex's public client, which is not the client that issued the harness's token. pi-ai refreshes at a different endpoint, `https://auth.openai.com/api/accounts/oauth/token`, with a form body, the issued `client_id`, and `resource`. So Codex could not refresh the harness's kind of token even if the edge let it.

### What the harness does today

`src/control/harness/credentials.ts` keeps the one login in `harness-credentials.json`, which an installed control plane keeps in `/var/lib/nexus-control` (`src/deploy/credentials.ts:33`). The file holds a device ID and one pi-ai credential per provider. For ChatGPT that is `type: "oauth"` with `access`, `refresh`, `expires`, `clientId`, and `scopes`.

- **Store.** Every write goes to a fresh mode-0600 file, which is synced and renamed over the old one, and then the directory is synced. A comment there gives the reason. A power loss that undid the rename would bring back a refresh token that OpenAI has already rotated.
- **No race.** Only the control-plane process opens the file. `modify` runs one call at a time per provider through an in-memory promise chain, and pi-ai refreshes inside `modify`, so two refreshes of one login never overlap.
- **Refresh.** `chatgptToken` asks pi-ai for the token with at least ten minutes left (`minOAuthValidityMs`), which refreshes it when needed.
- **Push.** `chatgptTokenHandoff` (`src/control/chatgpt-token.ts`) puts the current value to every probe every 60 seconds with `putSecret`, under the node-wide name `NEXUS_CHATGPT_TOKEN`. A shared install turns it off (`src/control/main.ts:196`).

The token in this pylon was a token of exactly that login, and Codex answered with it. Nobody in this pylon held its refresh token. That is the one-person case the box asks for.

### What a version for each person needs

The one-login version is one file, one lock, and one value for every pylon. A version for each person needs these, and the code that `mp-07`, `mp-08`, and `mp-09` built has most of the parts:

1. **A store.** Each person's file from `mp-08` (`src/control/logins.ts`) gains a `chatgpt` login that holds the pi-ai credential. Two things in that store fall short for a token that rotates. Its writes rename without `fsync`, so a crash can bring back a rotated refresh token. And its `change` takes a synchronous edit, so a refresh cannot run inside it. The slice adds an async `modify(person, "chatgpt", fn)` that runs in the same per-person chain and syncs the file and the directory as `credentials.ts` does.
2. **A refresh that never races another refresh of the same login.** Pass pi-ai a `CredentialStore` for each person, backed by that `modify`. pi-ai's refresh then runs inside the person's chain, as it already does for the harness. A sign-in again, a `nexus logout chatgpt`, and a refresh all go through that chain. The lock is in memory, so it holds only while one control-plane process owns the files. That is the same premise as `credentials.ts`.
3. **A push to that person's pylons only.** `ownerLogins` (`src/control/owner-logins.ts`) already hands an owner's values to one pylon with `putPylonSecret`. But it marks a pylon as settled once a snapshot shows it running on the values or stopped, and then it does not hand them again until the probe restarts. Waking a stopped pylon does not clear that mark, and its next boot reads the value the probe already holds. So a refreshed token would reach neither a running pylon nor a sleeping one. After each refresh, the slice must hand `NEXUS_CHATGPT_TOKEN` to every pylon of that owner whose boot carries the grant, running or stopped, and to no other pylon. A handoff that fails is retried until a snapshot shows the new value in use. The units cover a refresh while a pylon sleeps and a handoff that fails.
4. **A refresh that fails.** A failed refresh, such as `invalid_grant` after OpenAI revoked the grant, marks the login as broken. `nexus logins` shows it as broken, the way the plan asks of `mp-12`. Until then the person's Codex sessions get `401 Incorrect API key provided`.

## How an engineer signs in on a shared install

This is your decision. The prototype ran none of these, because no sign-in was allowed.

| Option | How it goes | For | Against |
|---|---|---|---|
| A. `nexus login chatgpt`, run by the control plane | The control plane starts pi-ai's Sign in with ChatGPT (`loginChatGpt` in `credentials.ts`) for the person and returns the authorize URL. The engineer opens it on their laptop, approves, and pastes the redirect URL back into the CLI. The control plane exchanges the code and stores the credential. | It is the token shape this prototype proved. It reuses the harness's refresh code. The refresh token never reaches the laptop. The same login also serves pi. | The engineer pastes a URL, because the callback goes to `127.0.0.1:1455` on the machine that runs the flow. pi-ai opens that port on the control plane before it returns the URL, even when the code is pasted. So two people cannot sign in at once, and neither can a person and the harness. The slice needs one pending login at a time with a deadline, a refusal that says another sign-in is in progress, or its own exchange that opens no port. |
| A2. Option A, with the CLI catching the callback | The same as option A, but `nexus login chatgpt` listens on the laptop's port 1455 and forwards the callback, so there is nothing to paste. | It is the smoothest sign-in. | It fails when Codex or pi on the laptop holds port 1455, as pi-ai's own error message warns. It is more code. |
| B. Upload `~/.codex/auth.json` from `codex login` on the laptop | The engineer signs in to Codex on the laptop and uploads the file. | It is familiar to Codex users. | It needs Codex's ChatGPT mode in the guest, which wants a JWT it can decode (the placeholder is not one), and `chatgpt.com` added to the swap. The laptop's Codex keeps refreshing the same rotating refresh token, so the laptop and the control plane lock each other out, which `credentials.ts` exists to prevent. |
| C. A personal OpenAI API key through stdin, as `mp-08` does for Claude | `nexus login openai` reads the key, and the env-key setup works unchanged. | It needs no refresh and no flow. It was proven here in shape, with a fake key. | It bills the API organisation, not the engineer's subscription, so it misses the slice's stated result. |

I recommend option A, with one pending sign-in at a time and a ten-minute deadline. It is the only option whose token this prototype watched work through the edge, and it keeps every rotating token on the control plane. With about eight engineers who each sign in once, one sign-in at a time costs little. Option A2 can follow if pasting the URL annoys people. Option C is a reasonable fallback for an engineer without a ChatGPT plan. Option B fights the design.

One open point sits inside option A. pi-ai sends a device ID as `ext_agent_host_id` at login, and the harness uses one per install. Whether a person's login should reuse the install's device ID or get one of their own is for OpenAI's behaviour to settle. The first real sign-in shows it.

## The slice, as the prototype shows it

### Files

| File | Change |
|---|---|
| `images/pylon/Dockerfile` | Install `@openai/codex` at a pinned version. The Linux binary is 373 MB and the whole package is 429 MB, so the `boot` box should watch template size too. |
| `src/protocol/agent-kinds.ts` | Add a `codex` kind, with `activity: "herdr"`, `signIn: { grants: [chatgptTokenGrant], held: true }`, and resume. |
| `src/probe/guest/launchers.ts` | Add a `codex` launcher. Its `login` writes the provider block above into `~/.codex/config.toml` and keeps the rest of that file. It runs no `codex login` and writes no `auth.json`. It pins a model that the direct token offers. |
| `src/protocol/observations.ts` | Make `heldSecrets` a set. It uses `flatMap` over the kinds, so a second kind with `chatgptTokenGrant` lists `NEXUS_CHATGPT_TOKEN` twice and fails `src/deploy/credentials.test.ts`'s comparison with `heldNames`. |
| `src/protocol/secret-grants.ts` | Add an owner grant `chatgpt` with the name `NEXUS_CHATGPT_TOKEN` and the host `api.openai.com`, so pi's launcher works unchanged. |
| `src/contract/logins.ts` | Add `chatgpt` to `loginKinds`, and say whether the login is set or broken. |
| `src/control/logins.ts` | Store the pi-ai credential. Add an async `modify` in the per-person chain, with `fsync` of the file and the directory. |
| `src/control/owner-logins.ts` | Make `chatgpt` optional at start, and hand a refreshed token to every pylon of the owner that carries the grant, running or stopped. |
| `src/control/main.ts` | On a shared install, run the refresh for each person with a `chatgpt` login. |
| A login route module and `src/cli/commands/` | Add the two-step sign-in of option A and `nexus logout chatgpt`. |
| `src/control/dashboard/thread-page.ts` | Add "New Codex" beside "New pi" and "New Claude". |

`src/control/chatgpt-token.ts` stays as it is. It is the node-wide handoff of the harness's login, which a shared install turns off. The push for each person belongs in `owner-logins.ts`.

### Registry migration

None. The session tables keep `harness` as `TEXT NOT NULL` with no `CHECK` (`src/control/schema.ts:52`, `:130`), so a `codex` row needs no migration. Logins live in each person's file, not in the registry. A pylon's boot names its grants in its stored JSON, so only pylons started after the slice carry the new owner grant. The arc's own migration list stays as it is.

### What the plan's mp-13 section gets wrong or leaves out

- **The change says that "a new agent kind signs it in from the owner's stored login".** Codex needs no sign-in. Its launcher writes a provider block that names `NEXUS_CHATGPT_TOKEN`. Codex's own ChatGPT login cannot work on a placeholder, because it decodes the token, refreshes it from the guest, and talks to `chatgpt.com`.
- **The files list.** It leaves out `src/contract/logins.ts`, `src/control/logins.ts`, `src/control/owner-logins.ts`, `src/protocol/secret-grants.ts`, `src/protocol/observations.ts`, `src/control/main.ts`, the login route and CLI, and the dashboard. It names `src/control/chatgpt-token.ts`, which the slice need not touch.
- **No box says how an engineer signs in.** The stdin pattern of `mp-08` cannot hold a credential that rotates. See [How an engineer signs in on a shared install](#how-an-engineer-signs-in-on-a-shared-install).
- **A Codex login must not be required.** `forStart` refuses a start when any login in `ownerGrants` is missing. If `chatgpt` joins `ownerGrants` as `claude` and `github` did, every Claude-only start fails. Add a unit test: a person without a ChatGPT login still starts a Claude thread.
- **The store needs `fsync` and an async `modify`.** See [What a version for each person needs](#what-a-version-for-each-person-needs).
- **The model.** Codex 0.172's default model is `gpt-6.2-sol`. pi-ai's ChatGPT catalog lists models up to `gpt-6.1-sol`, and the harness filters to that catalog (`chatGptModelIds` in `credentials.ts`). The launcher should pin a model from it. `gpt-6-astra` worked.
- **The units.** Add these: a failed refresh marks the login as broken, a refresh reaches every pylon of its owner, running or stopped, and no other pylon, a handoff that fails is retried, and a person without a ChatGPT login is unaffected.
- **The live box.** Add a wait past one refresh, as the live box of `mp-12` does, and check that a question after it still gets an answer.
- **pi on a shared install.** The same owner grant also signs in pi sessions, which have no model login on a shared install today. Whether `mp-13` turns that on, or leaves pi off for engineers, is your call.
- **Another slice's file.** `mp-19` copies an engineer's config files. A synced `~/.codex/auth.json` or `OPENAI_API_KEY` must be refused there, as `src/setup-scrub.ts` already refuses `NEXUS_CHATGPT_TOKEN`. That file belongs to `mp-19`, so `mp-13` should not change it.

## What stays unproven

- **A real sign-in for one person.** Nobody ran option A, so the dynamic client that each person's login registers is unseen, and so is the device-ID question.
- **A real refresh.** The direct token's lifetime is unknown, and so is whether OpenAI revokes the whole grant when an old refresh token is reused. The harness's refresh path runs on the operator's install, but this prototype did not watch one happen.
- **A per-pylon value.** This pylon got the token through the node-wide `putSecret`. The per-pylon `putPylonSecret` path carries the Claude and GitHub tokens of `mp-09`, whose live box is still open.
- **A token that changes during a session.** The env-key provider sends each turn as its own HTTPS request, so a value that the edge swaps applies from the next request. A long session across a refresh is not shown.
- **Resume and activity.** `codex resume`, the terminal label a launcher reads, and Herdr Core's working status for Codex are untested.
- **Other models.** Only `gpt-6-astra` ran.
- **Token usage.** `src/control/agent-usage.ts` reads only `claude` and `pi`, so Codex usage would go uncounted.
- **The sandbox.** Codex in a pylon would run with its own sandbox off, because the pylon is the sandbox, as Claude Code runs with `bypassPermissions`. That flag was not tried.

## Rerunning it

The scripts were throwaway, so this section gives each step in full. If stdin stays open, `codex exec` waits after `Reading additional input from stdin...` and never starts the turn, so every run below closes stdin.

### Half 1

Install `@openai/codex` into any directory, write the `config.toml` above into a fresh `CODEX_HOME`, and run the `codex exec` command from [the run](#the-run). That run sends one request to the model.

### Half 2

This recipe sends no request to the model and uses no real token. The auth file holds made-up values, and the refresh goes to a listener on `127.0.0.1` that answers 403, as the edge does.

1. Install Codex and make a home that points its ChatGPT traffic at a host the edge blocks.

   ```sh
   S=$(mktemp -d)
   npm install --prefix "$S/npm" @openai/codex@0.172.0
   C="$S/npm/node_modules/.bin/codex"
   mkdir -p "$S/home" "$S/work"
   printf 'check_for_update_on_startup = false\nchatgpt_base_url = "https://example.com/backend-api/"\n' > "$S/home/config.toml"
   ```

2. Write a ChatGPT `auth.json` whose access token is a JWT with `alg: none` that expired an hour ago. The refresh token and account ID are made up.

   ```sh
   python3 -I - "$S/home/auth.json" <<'EOF'
   import base64, json, sys, time
   b = lambda o: base64.urlsafe_b64encode(json.dumps(o).encode()).rstrip(b"=").decode()
   now = int(time.time())
   claims = {"exp": now - 3600, "iat": now - 7200, "email": "fake@example.invalid",
             "https://api.openai.com/auth": {"chatgpt_account_id": "00000000-0000-0000-0000-000000000000", "chatgpt_plan_type": "plus"}}
   jwt = b({"alg": "none", "typ": "JWT"}) + "." + b(claims) + ".fakesig"
   json.dump({"OPENAI_API_KEY": None, "last_refresh": "2026-01-01T00:00:00Z",
              "tokens": {"id_token": jwt, "access_token": jwt, "refresh_token": "fake-refresh-not-real",
                         "account_id": "00000000-0000-0000-0000-000000000000"}}, open(sys.argv[1], "w"))
   EOF
   ```

   For the case of a token that Codex cannot decode, write `"not-a-jwt"` as `id_token` and `access_token` instead.

3. Start a listener that prints each refresh request's shape and refuses it. It prints the `client_id`, `grant_type`, and `scope` fields as they are, and only the length of any other field.

   ```sh
   cat > "$S/catch.py" <<'EOF'
   import http.server, json
   class H(http.server.BaseHTTPRequestHandler):
       def do_POST(self):
           body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))
           shape = {k: v if k in ("grant_type", "client_id", "scope") else f"<{len(str(v))} chars>" for k, v in body.items()}
           print(json.dumps({"path": self.path, "content_type": self.headers.get("content-type"), "body": shape}), flush=True)
           msg = b"403 Forbidden: blocked by policy"
           self.send_response(403); self.send_header("content-length", str(len(msg))); self.end_headers(); self.wfile.write(msg)
       def log_message(self, *a): pass
   http.server.HTTPServer(("127.0.0.1", 18555), H).serve_forever()
   EOF
   python3 -I "$S/catch.py" > "$S/catch.log" & LISTENER=$!
   ```

4. Check the login, then run one turn with the refresh pointed at the listener, and stop the listener.

   ```sh
   cd "$S/work"
   env -u NEXUS_CHATGPT_TOKEN CODEX_HOME="$S/home" "$C" login status </dev/null
   env -u NEXUS_CHATGPT_TOKEN CODEX_HOME="$S/home" \
     CODEX_REFRESH_TOKEN_URL_OVERRIDE=http://127.0.0.1:18555/oauth/token RUST_LOG=warn,codex_login=info \
     timeout 60 "$C" exec --skip-git-repo-check -s read-only 'say pong' </dev/null 2> "$S/exec.err"
   echo "exit=$?"
   kill "$LISTENER"
   sort "$S/catch.log" | uniq -c
   grep -o 'Failed to refresh token: [^"]*' "$S/exec.err" | sort | uniq -c
   ```

On 2026-11-30 the commands printed this:

```text
Logged in using ChatGPT
exit=1
     33 {"path": "/oauth/token", "content_type": "application/json", "body": {"client_id": "app_EMoamEEZ73f0CkXaXp7hrann", "grant_type": "refresh_token", "refresh_reason": "<16 chars>", "refresh_token": "<21 chars>"}}
     32 Failed to refresh token: Failed to refresh token: 403 Forbidden
```

The run also makes four calls to `https://chatgpt.com/backend-api/codex/models` with the made-up JWT, which answer 401. The `chatgpt_base_url` setting does not redirect them. To see that the env-key setup never refreshes, run [the half 1 command](#the-run) with `RUST_LOG=info,codex_login=info`. Its log has no `Refreshing token` line.
