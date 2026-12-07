# Prototype: moving an Antigravity CLI (`agy` 1.5.25) conversation to another home and directory

Throwaway. Goal: `nexus handoff` moves an agent session from a laptop to a pylon (fresh home, checkout at another path) and the agent resumes with its conversation. This folder settles how that works for `agy`. Run on the laptop, 2026-12-06, `agy` 1.5.25, Google login. Spike W0 (`/tmp/nexus-main-ro/interrogate/acp-worker/README.md`) is cited where it already measured something.

Each claim is labelled **measured** (observed here, command and output given) or **inferred**.

## Scripts

| File | What it does |
|---|---|
| `acp.mjs` | W0's ACP client, copied, plus an `env` option |
| `drive.mjs` | `plant <cwd>` (new session, "Remember the word PLUM"), `recall <cwd> <id>` (`session/load`, then "what word did I ask you to remember?", then `$EXTRA` if set), `live <cwd>` (PLUM, then a `sleep 20` turn, runs `$COPY_HOOK <id>` 5 s after the tool call starts), `ask <cwd> <text>`. `MODE=auto` calls `session/set_mode` first. `ACP_ARGS` adds `agy acp` flags. |
| `inhome.sh <home> <cmd>` | Runs with `HOME=<home>`, XDG dirs and `XDG_RUNTIME_DIR` inside it, no `DBUS_SESSION_BUS_ADDRESS`, so `agy` uses file token storage as in a pylon |
| `snap.sh` | Lists path, type, size, mtime under a folder (no contents) |
| `copyhook.sh` | Copies a live conversation four ways: plain `cp` of db+wal+shm, db only, `sqlite3 .backup`, `VACUUM INTO` |
| `rewrite.py <db> <old> <new>` | Replaces a path prefix inside the conversation's protobuf blobs and fixes the length prefixes (schema-free) |
| `whoami.sh`, `sbx.sh` | Run by `agy`'s own command tool: env, process chain, open fds; what the command sandbox hides |
| `keyring-attrs.sh` | Lists keyring item labels and attributes, never secrets |

Scratch homes `home*/` got a token file written from the keyring (`secret-tool lookup service gemini username antigravity`, mode 600, never printed). All 9 token copies were deleted at the end (`find ... -name antigravity-oauth-token -delete` → 9, then 0 left). `logs/` and the homes' own `log/` folders hold `agy` logs, which name the account; they are not quoted here.

Laptop note (**measured**): this laptop has a D-Bus session bus, so the real sign-in is in the keyring (item `service=gemini, username=antigravity`), not in `~/.gemini/antigravity-cli/antigravity-oauth-token`. The keyring value has the same JSON shape as W0's token file (`node shape.mjs`). Unsetting `DBUS_SESSION_BUS_ADDRESS` alone was not enough: `agy` still found the bus at `$XDG_RUNTIME_DIR/bus` and logged `authenticated via keyring`. With `XDG_RUNTIME_DIR` moved too, it logged `Using file-based token storage because no D-Bus session bus detected`.

## 1. Storage

Command: `./snap.sh ~/.gemini out/snap-before.tsv; node drive.mjs plant A; ./snap.sh ~/.gemini out/snap-after.tsv; diff` (`out/snap-diff.txt`).

New conversation `827a2209…`, created over `agy acp` from `A` (**measured**). New or changed entries:

```
conversations/827a2209-….db                 f 491520     # the conversation; no -wal/-shm left after a clean exit
brain/827a2209-…/.system_generated/logs/{transcript,transcript_full}.jsonl, chunks/…  f 1492 each
brain/827a2209-…/.user_uploaded/  scratch/  (empty dirs)
annotations/827a2209-….pbtxt                f 30         # title:"Remember The Word Plum"
plugin_data/notes-compaction/sessions/827a2209-….json   # a user plugin's state, not agy's
implicit/b8ce0ee3-….pb                      f 234        # new file, another UUID
jetbox_summaries_proto.pb                   21707 -> 27259
conversation_summaries.db                   mtime only (row added)
cache/onboarding.json                       mtime only
```

Also measured: starting `agy acp` opened every conversation db and on exit removed the stale `-shm`/`-wal` files of 12 other conversations. While a session runs, its db has `-wal` and `-shm` siblings (`out/live.txt`: `.db 425984`, `.db-wal 3967864`, `.db-shm 32768`). Page size is 32768, so the 1000-page auto-checkpoint means a WAL of about 32 MB before a checkpoint (inferred from the page size; the 3.9 MB WAL held every step: the db alone had `steps=0`).

Schema of `conversations/<id>.db` (**measured**, `sqlite3 .schema` on a copy), journal mode `wal`:

```
trajectory_meta(trajectory_id, cascade_id, trajectory_type, source)       -- cascade_id = the ACP sessionId
steps(idx, step_type, status, has_subtrajectory, metadata, error_details, permissions, task_details, render_info, step_payload, step_format)
gen_metadata(idx, data, size)   executor_metadata(idx, data)   parent_references(idx, data)
trajectory_metadata_blob(id DEFAULT "main", data)   battle_mode_infos(idx, data)
```

Blobs are protobuf. `conversation_summaries.db` is a global index: `conversation_summaries(conversation_id, title, step_count, workspace_uris, status, project_id, app_data_dir, …)` plus an FTS5 table and `conversation_parents`. Our row: `workspace_uris=["file:///tmp/handoff-proto/agy/A"]`, `project_id=default-cli-project`.

The conversation records its working directory (**measured**). `/tmp/handoff-proto/agy/A` (and `file:///…/A`) is in `trajectory_metadata_blob.data`, `executor_metadata.data`, `gen_metadata.data` and `steps.step_payload` of step 0. After a load from B, step 3 records `read_file(/tmp/handoff-proto/agy/B)` and `read_file(…/A)` permissions, but the workspace stays A (`workspace_uris` still A).

## 2. Portability

(a) Same home, cwd B (**measured**, `out/recall-a-cwdB.txt`):
```
session/load -> {"models":"gemini-4-neon-high",…} replayed {"user_message_chunk":1,"agent_message_chunk":1}
reply: "PLUM"
```

(b) Scratch `home2` with only the token file, `cache/onboarding.json` and `conversations/<id>.db`, cwd B, no D-Bus (**measured**, `out/recall-b-home2-dbonly.txt`, `out/recall-b-home2-Amissing.txt`):
```
session/load -> {"models":"gemini-4-neon-high",…} replayed {"user_message_chunk":2,"agent_message_chunk":2}
reply: "PLUM"
```

Minimal set (**measured**, `home4`, `out/recall-home4-*.txt`): the token file and `conversations/<id>.db`. `onboarding.json` is not needed for ACP: `agy` wrote its own with every flag `false` and the load still recalled PLUM. No `-wal`/`-shm`, `brain/`, `annotations/`, summaries db or `implicit/` is needed; `agy conversations list` in a fresh home lists a copied db with no summaries row (`out/home-tui-conv-list.txt`).

Not stored server-side (**measured**, `out/recall-home4-nodb.txt`): with the db absent, `session/load -> {"code":-32002,"message":"Session not found: 827a2209-…"}`.

**The catch: the command tool keeps running in the old workspace.** `session/load`'s `cwd` does not move it (**measured**):

| Setup | `pwd` run by the agent |
|---|---|
| home2, load with cwd B, A exists | `/tmp/handoff-proto/agy/A` |
| home2, load with cwd B, A moved away | `Command failed to run: /tmp/handoff-proto/agy/A: no such directory.` |
| same, `agy acp --add-dir B` | same failure |
| A replaced by a symlink to B | `/tmp/handoff-proto/agy/B` + `marker-in-B` |
| home3, db rewritten by `rewrite.py db …/A …/B2/checkout`, A moved away, load with cwd B2/checkout | `/tmp/handoff-proto/agy/B2/checkout` + `marker-in-B2`, and recall still `PLUM` |

`rewrite.py` output on the test db: 5 blobs, 14 occurrences, all parsed as protobuf, `integrity_check ok`. A dry run on copies of two real multi-tool conversations (517 and 560 steps) rewrote 488 and 412 blobs, every one parsed as clean protobuf, `integrity ok`, then reverted; those copies were deleted and never loaded. So whether `agy` loads a rewritten large conversation is **inferred**, not measured. The rewrite also changes old tool outputs that mention the path, which is probably wanted.

Brain folder (**measured**): `brain/<id>/.system_generated/logs/transcript*.jsonl` in a new home held only the steps of that process (steps 6–12), not the earlier ones. So it is a per-process log, not rebuilt from the db. **Inferred**: copy `brain/<id>/` anyway, because the agent's artifacts and `scratch/` live there and a compacted conversation may point the agent at those logs.

## 3. Copy while live

Command: `COPY_HOOK=copyhook.sh node drive.mjs live L`, then each copy loaded in its own home (`out/live.txt`, `out/live-copies-recall.txt`). The copy ran 5 s into a `sleep 20` tool call (**measured**):

```
live files at copy time: .db 425984 bytes, .db-wal 3967864 bytes, .db-shm 32768 bytes
plain (db+wal+shm cp): integrity=ok steps=8  -> load replayed 2 user msgs, reply "PLUM"; "You last asked me to run `sleep 20 && echo slept`, and I do not know its output because its execution was canceled."
dbonly:               integrity=ok steps=0  -> session/load SUCCEEDS with replayed {} ; reply "NONE"
backup (.backup):     integrity=ok steps=8  -> "PLUM"; same answer about the canceled sleep
vacuum (VACUUM INTO): integrity=ok steps=8  -> "PLUM"; same answer
```

- Copying only the `.db` of a live conversation is unsafe and fails silently: the load answers success and the agent remembers nothing (**measured**). A bridge must check that the load replayed updates.
- `sqlite3 <db> ".backup <out>"` and `VACUUM INTO` give a single consistent file that loads and recalls (**measured**). The in-flight tool call comes back as canceled.
- Plain `cp` of db, wal, shm worked once here but is not atomic; a write between the copies can tear it (**inferred**).

## 4. Terminal side

`agy --help` (**measured**, `out/help.txt`): `--conversation` ("Resume a previous conversation by ID"), aliases `-r` and `--resume`; `--continue`/`-c` ("Continue the most recent conversation"); subcommand `agy conversations list|clean|compact` (`list --limit --sort size|age`, prints ID, size, modified, status, title).

`agy --conversation 827a2209-…` in a scratch home with the copied db opened the TUI with the history shown (**measured**, `out/tui-conversation-flag.txt`):
```
> Remember the word PLUM. Reply with the single word: ok
  ok
> Without using any tools: what word did I ask you to remember …
  PLUM
```
The TUI header showed the launch cwd (W2), not the recorded workspace. Where its commands run is **inferred** to be the recorded workspace, as over ACP.

A fresh home's TUI first asks "Do you trust the contents of this project?" unless the cwd is in `settings.json` `trustedWorkspaces`; the pylon boot script already writes that (**measured**). The TUI says "Auto is now the default agent mode" (**measured**).

## 5. Identify from inside

Commands run by `agy`'s command tool get these env vars that `agy` itself does not have (**measured**, `out/whoami-acp.txt`, `out/whoami-tui.txt`): `ANTIGRAVITY_CONVERSATION_ID` (= the ACP sessionId, e.g. `bac2f7d3-…` over ACP, `6c79e022-…` in the TUI), `ANTIGRAVITY_TRAJECTORY_ID`, `ANTIGRAVITY_PROJECT_ID=default-cli-project`, `ANTIGRAVITY_AGENT=1`, `ANTIGRAVITY_APP_DATA_DIR`, `ANTIGRAVITY_AGENTAPI_EXE`, `ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_LS_VERSION=cli-1.5.25`, `ANTIGRAVITY_CSRF_TOKEN`, `ANTIGRAVITY_SOURCE_METADATA` (JSON with `conversationId`, `stepIndex`, the tool call), `PAGER=cat`, `GIT_PAGER=cat`, `AGY_CLI_AUTO_COMPACT_OVERRIDE`.

Process chain over `agy acp`, default mode (**measured**):
```
1972118 1971755 bash  bash /tmp/handoff-proto/agy/whoami.sh acp
1971755 1971748 agy   /home/ramtin/.local/bin/agy acp --log-file …
## conversation .db files open by each ancestor: pid 1971755: conversations/bac2f7d3-….db, .db-shm, .db-wal
```

**Command sandbox.** In Auto mode the command runs sandboxed (**measured**, `out/sbx-*.txt`):

| Where | PID ns | own db visible | network (`curl googleapis`) |
|---|---|---|---|
| `agy acp`, mode `default` (what the bridge uses) | host, chain visible | yes | 404 (reachable) |
| `agy acp` after `session/set_mode auto` | own, `NSpid: 41` | no, `conversations/` empty | `000fail` |
| interactive TUI, Auto (its default) | own, pid 39 ppid 1 | no, `~/.gemini/antigravity-cli` is a read-only tmpfs without `conversations/` | `000fail` |

The binary's `run_command` takes `BypassSandbox`, and the TUI asks "Allow sandbox bypass for command execution?" (strings in the binary, **measured**; not exercised).

Rule for `nexus handoff` run by the agent: read `ANTIGRAVITY_CONVERSATION_ID` (present in both modes, sandboxed too). The db is `~/.gemini/antigravity-cli/conversations/$ANTIGRAVITY_CONVERSATION_ID.db`. In Auto mode the command can neither read that file nor reach the network, so it must run with sandbox bypass (one person approval) (**inferred**). Fallback without the env var: the nearest `agy` ancestor's `/proc/<pid>/fd` links to `conversations/<id>.db` (**measured** over ACP; a process with several sessions would hold several, **inferred**). Newest-by-mtime is wrong when two sessions run: another session's conversation `62f2bf29-…` appeared in this home during the run.

## 6. Caller-chosen ID

W0 measured that `session/new` ignores a caller's `sessionId`, top-level and in `_meta` (W0 README, row "`session/new` with a session ID of the caller's choice"). So the pylon keeps the laptop's ID.

Two homes holding the same ID (`3399b3cc-…`) and both continuing it, including two loads at the same time, both answered `end_turn` with "PLUM" (**measured**, `out/concurrent-*.txt`; the original is still in the laptop home too). No server check rejects a duplicate. The harm is a silent fork: two histories under one ID, and `writeTrajectoryAcls`/telemetry (W0's request list) are keyed by it on Google's side (**inferred**). Nexus should stop the laptop process before the snapshot and not continue the laptop copy afterwards.

## 7. Placeholder auth

`session/load` from a placeholder-shaped token file (W0's shape, made-up `<48 hex>.antigravity_token`, expiry 2100, no refresh token) (**measured**, `out/recall-placeholder.txt`):
```
session/load -> result keys [sessionId, modes, configOptions]  (no models)  replayed {"user_message_chunk":2,"agent_message_chunk":2}
prompt -> end_turn, reply "⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M532: model not found"
log: loadCodeAssist … UNAUTHENTICATED (code 401), fetchAvailableModels … returning empty response
```
The replay is local. The failure is the same signature as W0's `session/new` with a bad token (no `models`). So `session/load` needs the same Google calls as `session/new` and nothing more from the token (**inferred** for the real swap, which cannot run here). The bridge's existing "no model list means failed sign-in" check covers load too.

## What `nexus handoff` needs for agy (recommendation)

1. Inside the agent: id = `$ANTIGRAVITY_CONVERSATION_ID`; the command must run unsandboxed (default mode over ACP; in the TUI's Auto mode it needs a bypass approval).
2. Snapshot with `sqlite3 <db> ".backup <out>"` (or `VACUUM INTO`), never a plain copy of the `.db`. Take `brain/<id>/` too.
3. Rewrite the workspace path in the snapshot to the pylon checkout (`rewrite.py`), or place a symlink at the laptop path. The rewrite is measured on a small conversation only; the symlink needs the laptop path creatable on the pylon (`/Users/…` on a Mac, root).
4. In the pylon: put it at `~/.gemini/antigravity-cli/conversations/<id>.db`, write the bridge state with that `agentSession`, and let the bridge `session/load` it. Check the load replayed at least one update.
5. For a terminal: `agy --conversation <id>` from the checkout.
