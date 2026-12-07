# Codex CLI session handoff prototype (codex-cli 0.174.0)

Throwaway. Goal: settle how a Codex session moves from a laptop to a Nexus pylon (fresh home, checkout at another
path) and resumes with its conversation. All writes went to scratch `CODEX_HOME`s here; the real `~/.codex` was only
read. Auth copies (mode 600) were deleted at the end. Raw outputs: `run*.jsonl`, `run*.err`, `as-smoke.out`.

Session used throughout: `01a24d49…`, planted fact `PLUM-4417`, created in `dirA`.

## 1. Storage

**Layout and naming (measured).** One JSONL file per thread at
`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<local-time YYYY-MM-DDTHH-MM-SS>-<uuidv7>.jsonl`.

```
$ find homeA/sessions -name '*.jsonl'
homeA/sessions/2026/12/06/rollout-2026-12-06T22-36-01-01a24d49….jsonl
```

**Format (measured).** Each line is `{"timestamp","ordinal","type","payload"}`. Line 0 is `session_meta`:

```
$ head -1 <rollout> | jq -c '.payload | del(.base_instructions) | <creator ids dropped>'
{"account_scoped":true,"session_id":"01a24d49-…","id":"01a24d49-…","timestamp":"2026-12-06T21:36:01.107Z",
 "cwd":"/tmp/handoff-proto/codex/dirA","runtime_workspace_roots":["/tmp/handoff-proto/codex/dirA"],
 "originator":"codex_exec","cli_version":"0.174.0","source":"exec","thread_source":"user",
 "model_provider":"openai","history_mode":"paginated","context_window":{"window_id":"…"}}
```

Also in the header: `creator_user_id`, `creator_account_id` (ChatGPT account), `base_instructions`. Record types
seen: `session_meta, event_msg, response_item, turn_context, world_state, token_usage_record`. Each turn writes a
`turn_context` with its own `cwd` and `model`; `event_msg/thread_settings_applied` carries
`payload.thread_settings.model_provider_id`.

**Append-only (measured).** Snapshot before resume (25 lines), resumed file after (53 lines); the first N bytes are
identical:

```
$ sha256sum run1-rollout-snapshot.jsonl
1d1592dc…9330
$ head -c $(wc -c < run1-rollout-snapshot.jsonl) homeB/sessions/…/rollout-….jsonl | sha256sum
1d1592dc…9330  -
```

**Index outside the rollout (measured).** Codex also writes SQLite: `state_5.sqlite` (`threads` table:
`id, rollout_path, cwd, model_provider, …`, plus `backfill_state`), `thread_history_1.sqlite` (paginated
`thread_turns`/`thread_items`), and in the real home `session_index.jsonl` (`id, thread_name, updated_at`). None of
them is needed to resume: a home holding only the rollout file (and auth) resumed (section 2), and Codex backfilled
`state_5.sqlite` itself. A home whose `state_5.sqlite` already existed and had `backfill_state=complete` still found a
newly copied rollout by id (run5):

```
$ cp <homeE rollout of 01a24d4a-bb2c-…> homeA/sessions/2026/12/06/
$ CODEX_HOME=homeA codex exec -C dirB resume --skip-git-repo-check --json 01a24d4a-bb2c-… "What is the second codeword? One line."
{"type":"item.completed",… "text":"FIG-2290"}
$ sqlite3 homeA/state_5.sqlite "select id from threads"
01a24d4a…
01a24d49…
```

`session_index.jsonl` only maps thread names (inferred: needed only for resume by name, not by UUID).

## 2. Resume

**Minimal file set (measured): the rollout file plus `auth.json`.** `homeB` held exactly these two, with `dirA`
renamed away to simulate a pylon, run from `dirB` (run2):

```
$ find homeB -type f
  homeB/auth.json
  homeB/sessions/2026/12/06/rollout-2026-12-06T22-36-01-01a24d49-…jsonl
$ cd dirB && CODEX_HOME=homeB codex exec resume --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox \
    --dangerously-bypass-hook-trust --json 01a24d49-… "What is the codeword? Also run pwd and report it."
{"type":"thread.started","thread_id":"01a24d49…"}
{"cmd":"/usr/bin/bash -lc pwd","out":"Failed to create unified exec process: No such file or directory (os error 2)"}
{"cmd":"/usr/bin/sh -c 'pwd -P'","out":"Failed to create unified exec process: No such file or directory (os error 2)"}
{"cmd":"/usr/bin/bash -c pwd","out":"/tmp/handoff-proto/codex/dirB\n"}
{"text":"The codeword is `PLUM-4417`. The default directory was unavailable, …"}
```

**Recorded cwd (measured).** `codex exec resume` ignores the process cwd and keeps the recorded cwd: the new
`turn_context.cwd` was still `dirA`, and tool calls failed with ENOENT while `dirA` was missing.
`codex exec resume` has no `-C`, but the parent `codex exec -C <dir> resume …` overrides it (run3, flat path, see below):

```
$ cd / && CODEX_HOME=homeC codex exec -C …/dirB resume … 01a24d49-… "What is the codeword? Run pwd and report it."
{"cmd":"/usr/bin/bash -lc pwd","out":"/tmp/handoff-proto/codex/dirB\n"}
{"text":"The codeword is `PLUM-4417`. `pwd` returned `/tmp/handoff-proto/codex/dirB`."}
$ jq -c 'select(.type=="turn_context")|.payload.cwd' homeC/sessions/*.jsonl
"/tmp/handoff-proto/codex/dirA"
"/tmp/handoff-proto/codex/dirB"
```

Interactive `codex resume` lists `-C, --cd <DIR>` in its help (measured); that it overrides the same way is inferred.
The app-server's `thread/resume` takes `cwd` and applied it (measured, `as-smoke.sh`, no model turn):

```
{"id":3,"thread":{"id":"01a24d49-…","cwd":"/tmp/handoff-proto/codex/dirB","path":"…/homeC/sessions/rollout-…jsonl"}}
```

**Path under sessions/ is free (measured).** In `homeC` the file sat flat at `sessions/rollout-…-<id>.jsonl` (no date
dirs) and run3 found it. That lookup keys on the `<id>` in the file name rather than the content is inferred.

**Model provider is pinned (measured). This is the blocker for Nexus.** A laptop session records
`model_provider: "openai"`; Nexus pylons run `model_provider = "nexus-chatgpt"`. Resume refuses a change, and
the built-in `openai` id cannot be redefined:

```
$ CODEX_HOME=homeC codex exec -C dirB -c 'model_providers.proto={…,requires_openai_auth=true}' -c model_provider=proto resume … 01a24d49-… "…"
Error: thread/resume: thread/resume failed: failed to load configuration: Cannot change this thread's model provider from `openai` to `proto` on resume. (code -32600)
$ codex -c 'model_providers.openai={…}' features list
Error: failed to load bootstrap configuration … model_providers contains reserved built-in provider IDs: `openai`. Built-in providers cannot be overridden.
```

Two working ways round it (both measured):
- Rewrite both `session_meta.payload.model_provider` and `thread_settings_applied.payload.thread_settings.model_provider_id`
  to the pylon's provider before first resume (rewriting only `session_meta` still failed, run7). homeG, run8:
  `{"text":"PLUM-4417"}`. The rewrite is a two-field jq edit; the file is otherwise unchanged.
- `codex exec -c model_provider=proto fork <id> "<prompt>"` (run9) recalls `PLUM-4417` under the new provider, but
  mints a new id (`01a24d4c-…`, `forked_from_id` = old id) and writes only 16 lines, so it presumably reads the
  parent rollout, which must stay present (inferred).

Other notes: `session_meta` carries `creator_account_id`; resume under a different ChatGPT account was not tested.
A thread created without bypass flags warns on `exec resume` that its saved approval policy will reject requests
(run5 stderr); Nexus's bypass flags avoid that (measured in run2/run3: no warning).

## 3. Identify from inside

From `probe.sh`, run by Codex as a shell tool (run1, `--dangerously-bypass-approvals-and-sandbox`), measured:

```
CODEX_SESSION_ID=01a24d49…
CODEX_THREAD_ID=01a24d49…
CODEX_HOME=/tmp/handoff-proto/codex/homeA
CODEX_VERSION=0.174.0
CODEX_CI=1
CODEX_TOOL_CALL_ID=exec-3d25ecaa-…
CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS=1
```

`CODEX_THREAD_ID` and `CODEX_SESSION_ID` both equal the UUID in the rollout file name and `thread.started.thread_id`.
`CODEX_CI=1` is presumably set for `exec` only (inferred; interactive not run). Outer harness variables leak through
(`CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`, `AI_AGENT=claude-code_…` came from the Claude Code that launched codex), so
"which harness am I in" must not be read from any one harness's env var when harnesses nest.

Parent chain (measured): the shell's parent is the codex binary itself, no intermediate process.

```
1949274 1948727 /bin/sh /tmp/handoff-proto/codex/probe.sh
1948727 1948726 …/mise/installs/codex/latest/bin/codex exec --skip-git-repo-check --dangerously-bypass-…
1948726 1948725 timeout 300 codex exec …
1948725  200647 /usr/bin/bash -c … (Claude Code's Bash tool)
```

## 4. Unattended interfaces

`codex exec --json` ("Print events to stdout as JSONL") emits `thread.started{thread_id}`, `turn.started`,
`item.started/completed` (agent_message, command_execution, error), `turn.completed`; `codex exec resume <id>` and
`codex exec fork <id>` take the same flags (measured, all runs). `codex app-server` ("[experimental] Run the app
server or related tooling") takes `--stdio` or `--listen <URL>` with `--ws-auth`/token options, exposes JSON-RPC
`initialize`, `thread/start|resume|fork|list|read|turns/list|…`, and resumed by id with a `cwd` override over stdio
(measured; `thread/list` with empty params returned `[]`, probably a default source filter, inferred). There is no
`codex mcp-server` in 0.174.0: the command list has only `mcp` ("Manage external MCP servers for Codex") and
`codex mcp-server --help` prints the top-level help (measured). ACP: `@agentclientprotocol/codex-acp` (bin
`codex-acp`, depends on `@openai/codex ^0.172.0` and `@agentclientprotocol/sdk ~2.12.0`) is maintained: 2.13.0 on
2026-12-02, 2.13.1-preview.3 on 2026-12-05 (measured, `npm view`). `@zed-industries/codex-acp` 0.16.0 is deprecated
("replaced by @agentclientprotocol/codex-acp"). Unrelated `codex-acp` 1.11.0 (baldaworks) also exists.

## Recommendation for the handoff design

Move one file: `sessions/**/rollout-*-<id>.jsonl` into the pylon's `~/.codex/sessions/` (any subpath). Rewrite the two
provider fields to `nexus-chatgpt` while copying (and back on the reverse trip). Launch with
`codex -C <checkout> resume <id> …` or `codex exec -C <checkout> resume <id>`, since the recorded laptop cwd is kept
otherwise. No SQLite or index file needs to travel.
