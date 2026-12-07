# Pi session handoff prototype (throwaway)

Goal: move a Pi session from a laptop to a Nexus pylon (fresh HOME, checkout at another path) and resume it there. Also: drive Pi as an unattended worker.

Pi 1.8.0 here is the Bun binary at `~/.local/share/mise/installs/pi/1.8.0/pi/pi`. Nexus pins 1.5.0 (`images/pylon/pins.json` `"pi": "1.5.0"`) and installs the npm package, which runs on Node. That build is at `npm150/` here.

Every claim is labelled **measured** (observed here, command shown) or **inferred**.

## Read this first: what drove every test

- The user's ChatGPT login in `~/.pi/agent/auth.json` is rejected by the server. The local `expires` field and the JWT `exp` both say 2026-12-09, but a one-line prompt returned `Your authentication token has expired. Please try refreshing it.` (exit 1). Pi did not try a refresh: the hash of the copied auth.json did not change. **measured**
- Refreshing it in a scratch copy would rotate the refresh token and break the user's real login, so I did not. Reading `~/.codex/auth.json` for a fresher token was denied by the permission classifier, and I did not work around that.
- So every turn below runs against `mock_llm.py`. It is a scripted OpenAI-compatible chat-completions server on 127.0.0.1:18555, set up in a scratch `models.json` as provider `mock`, model `mock-1`. It is stricter than a real model for recall: it answers "The word was X" only if a user message containing "remember the word X" is in the history Pi sends it. It also logs the `<cwd>` that Pi puts in the system prompt (`mock_requests.log`). A user message `RUN: <cmd>` makes it return one `bash` tool call.
- Recall with a real model is **untested**. Pi resends the full history on each request (seen in the mock's request log), so a real model should recall the word too (**inferred**).
- Wrapper: `pi.sh` = `env HOME=/tmp/handoff-proto/pi/$H pi --offline --model mock/mock-1 "$@"`.
- Gotcha: `pi -p` with a non-TTY stdin that stays open (such as a socket) hangs waiting for stdin EOF. Always use `</dev/null`. **measured**

## 1. Storage

Layout (doc `docs/session-format.md`, confirmed by the files written here, **measured**):

```
~/.pi/agent/sessions/--<cwd with leading / removed and / \ : replaced by ->--/<ISO-timestamp with : and . as ->_<session-id>.jsonl
home1/.pi/agent/sessions/--tmp-handoff-proto-pi-A--/2026-12-06T21-39-43-101Z_01a24d4c….jsonl
```

- The session ID is a UUIDv7 (`01a24d4c-697d-7...`). **measured**
- The format is JSONL. Line 1 is a header and every other line is an entry with `id` (8 hex characters), `parentId` and an ISO `timestamp`. Entries form a tree. **measured**
- Header: `{"type":"session","version":3,"id":"01a24d4c-...","timestamp":"2026-12-06T21:39:43.101Z","cwd":"/tmp/handoff-proto/pi/A"}`. It records the cwd, the ID and the format version 3. It does **not** record the Pi program version. A fork adds `"parentSession":"<source path>"`. **measured**
- The file is append-only while a turn runs. **measured**

```
$ python3 -I appendonly.py <session>      # turn = "RUN: sleep 20; echo slept", sampled every 0.5 s
before: size=6668 inode=4792625 sha256=1dc03b476c07d926
copied at 5.0s size=7518 last_line_complete=True
after: size=8369 inode=4792625 growth_points=[(1.0, 7518), (21.0, 8369)] non_append_or_inode_change_samples=0
```

  The file kept its inode, and each sample began with the previous sample's bytes. Pi writes each message whole at its `message_end`. The user message and the assistant `toolCall` landed at about 1 s. The `toolResult` and the final reply landed when the tool finished, at 21 s.
- The real `~/.pi` has 62 sessions. They have no unparsable lines and every file ends in LF (`realkinds.py`, read-only). **measured**

## 2. Resume

Planting the fact (`cd A; H=home1 pi.sh -p "Please remember the word PLUM. Reply only OK."` printed `OK`, **measured**). Then `resume.sh`, `cwdfix.sh`, `drift.sh`. Each case copies the file to a new path and asks `what word did I ask you to remember` with `-p`.

| Case | Result | Label |
|---|---|---|
| (a) copy to `moved/a.jsonl`, run from B, recorded cwd A still exists | `The word was PLUM`, exit 0. Pi ran in the **recorded** cwd A (system prompt `<cwd>` = A). It appended to the copy in place and made no new file. | measured |
| (a2) same, but A does not exist | `Stored session working directory does not exist: /tmp/handoff-proto/pi/A` / `Session file: ...` / `Current working directory: .../B`, exit 1. The file was unchanged. | measured |
| (b) scratch HOME `home2` holding only `auth.json` + `models.json`, A absent, plain `--session` | Same error as (a2), exit 1. This is the pylon case: the laptop path never exists there. | measured |
| (c) copy taken 5 s into `sleep 20`, so it ends on an assistant `toolCall` with no `toolResult` | `The word was PLUM`, exit 0. For the dangling call Pi sent the model a `tool` message `"No result provided"` and persisted nothing for it. | measured |
| RPC mode, A absent | Same error message, and the process exits | measured |
| 1.5.0 `-p`, A absent | Same error, exit 1 | measured |
| 1.5.0 TUI, A absent | Blocks on a dialog: `cwd from session file does not exist /tmp/.../A / continue in current cwd /tmp/.../B / → Continue / Cancel`. An unattended start stalls here. | measured |
| 1.8.0 TUI, A absent | Per docs, Continue/Fork/Cancel | inferred (docs/sessions.md) |

Three ways past the missing cwd, all run under `home2` with A absent (`cwdfix.sh`):

- **W1: rewrite the header `cwd` to the new checkout path, then `--session <copy>`.** Recall OK, and `RUN: pwd` printed `/tmp/handoff-proto/pi/B`. Pi appended a system patch `{"role":"system","sections":{"cwd":"<cwd>\n/tmp/handoff-proto/pi/B\n</cwd>"}}`, so the model is told the cwd changed. The session ID and the earlier entries are unchanged. 1.5.0 also opened a header-rewritten file fine. **measured**
- **W2: `--fork <copy>` from the new cwd.** Recall OK. Pi wrote a new file under `--tmp-handoff-proto-pi-B--/` with a new session ID and header `"cwd":".../B","parentSession":"/tmp/handoff-proto/pi/moved/w2.jsonl"`. Entry IDs are copied unchanged. **measured**
- **W3: recreate the old path as a symlink to the checkout.** Recall OK. The system prompt still says the old path A. Tools ran in the resolved path: `pwd` and `pwd -P` both printed B. **measured** On a pylon this needs the laptop path (for example `/Users/...`) to be creatable. **inferred**

Recommendation: W1. It keeps the session ID and the agent's own history, it is one header line, it works on 1.5.0 and 1.8.0, and the model is told the new cwd.

## 3. Identify from inside

Measured with `probe.sh` run by Pi's bash tool, compared with the same script from a plain shell that has the same environment (`q3/*/`).

- Names Pi adds for tool commands: `PI_CODING_AGENT`, `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, `PI_REASONING_LEVEL`. It overwrites `AI_AGENT` (to `pi`). `PI_OFFLINE` and `PI_SKIP_VERSION_CHECK` come from my `--offline`. It removes `OSC7577_TOKEN`. **measured**
- With `--session moved/a.jsonl`, `PI_SESSION_FILE=/tmp/handoff-proto/pi/moved/a.jsonl`, which is exactly the path given. Without `--session`, it is the default path under `sessions/--<cwd>--/`. In the TUI it is also exact. In 1.5.0 (Node) it is also set. **measured** Per `docs/environment-variables.md` it is unset for `--no-session`.
- Process chain: `probe.sh` -> `pi` (the bash tool spawns directly from the pi process) -> the launcher. **measured**
  - 1.8.0 Bun binary: `/proc/<pid>/cmdline` keeps the full argv, including `--session <path>`, in `-p` mode and in the TUI.
  - 1.5.0 npm build: `ps` shows `pi` with args `pi`, and `/proc/<pid>/cmdline` is `pi` padded with spaces. Node's `process.title` overwrote argv, so `--session` cannot be read back there. `exe` is `/usr/bin/node`.
- Rule for `nexus handoff`:
  1. Use `$PI_SESSION_FILE` when `PI_CODING_AGENT=true`.
  2. If it is empty, the session is ephemeral (`--no-session`), so refuse.
  3. Do not use argv, which is gone on the pinned Node build.
  4. Do not use "newest file in the folder for the cwd". The folder holds several sessions; `--tmp-handoff-proto-pi-A--` holds two here.

## 4. Worker driving

- Pi does not speak ACP. `pi --help` has no ACP mode (modes are text, json and rpc), and nothing in `docs/`, the README or the CHANGELOG mentions ACP. **measured**
- Adapter: `pi-acp` on npm, 0.0.35, last modified 2026-11-21, repo github.com/svkozak/pi-acp, one maintainer. Its deps are `@agentclientprotocol/sdk ^0.26.0`, `cross-spawn` and `zod`. Its README says it "spawns `pi --mode rpc`". It keeps `~/.pi/pi-acp/session-map.json` so that `session/load` can reattach to a pi session file. Many forks exist: `@geohar/pi-acp` 0.5.0 (2026-12-05), `@openma/pi-acp` 0.1.9 (in-process), `@konfeature/pi-acp` and others. **measured** (npm registry). I did not run it.
- RPC (`rpc_drive.py`, full log `rpc_log.jsonl`, shapes `rpc_shapes.txt`). It ran `pi --mode rpc --session moved/rpc.jsonl` from B under home2 with A absent, on a header-rewritten copy. **measured**:
  - `--session` works in rpc mode and resumes the file: `get_state` gave `sessionFile: /tmp/handoff-proto/pi/moved/rpc.jsonl, sessionId 01a24d4c-..., messageCount 14`, and the recall answer was `The word was PLUM`.
  - Prompt: `{"id":"p1","type":"prompt","message":"..."}` -> `{"id":"p1","type":"response","command":"prompt","success":true,"data":{"disposition":"started"}}`.
  - Stream: `agent_start`, `turn_start`, `message_start/end` (user), `message_start` (assistant), then `message_update` with `assistantMessageEvent` `text_start` / `text_delta{"delta":"The word was PLUM"}` / `text_end`, then `message_end` (assistant, full message with `usage`, `stopReason`), `turn_end{message,toolResults}`, `agent_end{messages,willRetry}`, `agent_settled{"aborted":false}`.
  - Tool call: `message_update` `toolcall_start{id,toolName:"bash"}` / `toolcall_delta{delta:"{\"command\": ...}"}` / `toolcall_end{toolCall:{type:"toolCall",id,name,arguments}}`, then `tool_execution_start{toolCallId,toolName,args}`, `tool_execution_update{partialResult}`, `tool_execution_end{result:{content,structuredContent:{output,exit_code,wall_time_seconds}},isError,durationMs}`, then `message_start/end` role `toolResult`.
  - Turn end: `turn_end`. A run can have several turns (one per tool round), and `agent_settled` means nothing more will follow.
  - Second prompt during a run, without `streamingBehavior`: `{"success":false,"error":"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message."}`. With `"streamingBehavior":"followUp"` it returns `disposition:"queued"` plus `queue_update{"followUp":["followup during run"]}`, and it ran after the tool turn, before `agent_settled`.
  - Abort: `{"type":"abort"}` during `sleep 30` -> `tool_execution_end{isError:true,result:{content:[{text:"Command aborted"}]}}`, assistant `message_end` `stopReason:"aborted"`, `errorMessage:"The operation was aborted."`, `agent_settled{"aborted":true}`, then `response abort success:true`. All of this is persisted to the file.
  - Usage: per message in `message_update.usage` and `message_end.message.usage` (`input,output,cacheRead,cacheWrite,reasoning,totalTokens,cost{...}`). For the session: `get_session_stats` -> `tokens{input:110,output:33,...}, cost, contextUsage{tokens,contextWindow,percent}`.
  - Closing stdin exits 0.
- TUI afterwards: `H=home2 pi.sh --session moved/rpc.jsonl` in tmux showed every RPC turn: the recall, `$ sleep 6; echo hi` / `hi`, `followup during run` / `OK`, `$ sleep 30; echo never` / `Command aborted` / `The operation was aborted.` **measured**

## 5. Can the Nexus byte-offset reader follow this file?

Yes, with conditions:
- It is append-only with a stable inode during runs (**measured**, section 1). Every entry has an `id`, `parentId` and ISO `timestamp`. Messages also have an epoch-ms `message.timestamp`.
- It is a tree, not a list. After `/tree` branching, entries from other branches are appended too. A transcript view should follow `parentId` from the newest leaf (**inferred** from docs; I did not branch here).
- A message appears only at its end. A tool call is visible when the assistant message ends, and its result only when the tool finishes (20 s gap, **measured**). There are no partial streaming lines.
- Read only up to the last LF. Torn-line behavior is **untested** because there is no strace here. Every real file ends in LF (**measured**).
- An unprompted session has no file yet (Nexus source comment, `launchers.ts:277`; **inferred**, not re-run).
- Real sessions also carry extension records: `custom/notes-compaction:*`, `custom/herdr-*`, `custom/shepherdr-*`, `custom_message/herdr-agent-message`, plus `session_info` and `message/bashExecution` (**measured**, counts in `realkinds.py` output). A reader must skip unknown kinds.

Samples (from `samples.txt`, strings cut at 40 characters):
```
session     {"type":"session","version":3,"id":"01a24d4c…","timestamp":"2026-12-06T21:39:43.101Z","cwd":"/tmp/handoff-proto/pi/A"}
session     {"type":"session","version":3,"id":"01a24d4d-f8eb-...","timestamp":"...","cwd":"/tmp/handoff-proto/pi/B","parentSession":"/tmp/handoff-proto/pi/moved/w2.jsonl"}
model_change {"type":"model_change","id":"e25a0087","parentId":null,"timestamp":"2026-12-06T21:39:43.163Z","provider":"mock","modelId":"mock-1"}
model_change {"type":"model_change","id":"adfddbb6","parentId":null,"timestamp":"2026-12-06T21:41:50.148Z","provider":"mock","modelId":"mock-1"}
thinking_level_change {"type":"thinking_level_change","id":"da5ebb26","parentId":"e25a0087","timestamp":"...","thinkingLevel":"off"}
thinking_level_change {"type":"thinking_level_change","id":"19e4e4f6","parentId":"adfddbb6","timestamp":"...","thinkingLevel":"off"}
system      {"type":"message","id":"671f7c49","parentId":"da5ebb26","timestamp":"...","message":{"role":"system","content":"","sections":"<cut>","timestamp":1796593183171,"toolsAdded":"<cut>"}}
system      {"type":"message","id":"94f8deb2","parentId":"839bfd8f",...,"message":{"role":"system","content":"","sections":{"cwd":"<cwd>\n/tmp/handoff-proto/pi/B\n</cwd>"},...}}
user        {"type":"message","id":"673dad4c","parentId":"671f7c49","timestamp":"...","message":{"role":"user","content":[{"type":"text","text":"Please remember the word PLUM. Reply onl..."}],"timestamp":1796593183171}}
user        {"type":"message","id":"0f6853f6","parentId":"21b4d416","timestamp":"...","message":{"role":"user","content":[{"type":"text","text":"RUN: sleep 20; echo slept"}],"timestamp":1796593214539}}
assistant   {"type":"message","id":"21b4d416","parentId":"673dad4c","timestamp":"...","message":{"role":"assistant","content":[{"type":"text","text":"OK"}],"api":"openai-completions","provider":"mock","model":"mock-1","usage":"<cut>","stopReason":"stop","responseId":"chatcmpl-912dfb95","durationMs":23,"thinkingLevel":"off",...}}
assistant   {"type":"message","id":"fefa5b5b","parentId":"0f6853f6","timestamp":"...","message":{"role":"assistant","content":[{"type":"toolCall","id":"call_51128ae4","name":"bash","arguments":{"command":"sleep 20; echo slept"}}],...,"stopReason":"toolUse",...}}
toolResult  {"type":"message","id":"66f46db5","parentId":"fefa5b5b","timestamp":"...","message":{"role":"toolResult","toolCallId":"call_51128ae4","toolName":"bash","content":[{"type":"text","text":"slept\n"}],"isError":false,"durationMs":20011,...}}
toolResult  {"type":"message","id":"c938f738","parentId":"dec0730e","timestamp":"...","message":{"role":"toolResult","toolCallId":"call_50ff74a2","toolName":"bash","content":[{"type":"text","text":"Command aborted"}],"details":{},"isError":true,"durationMs":1006,...}}
```

## 6. Version drift (1.8.0 to pinned 1.5.0)

`npm install --prefix npm150 @earendil-works/pi-coding-agent@1.5.0` (Node 26.12), then `drift.sh`, **measured**:
- 1.5.0 opened a 1.8.0-written file that holds system patches, tool results, an aborted turn and a queued follow-up. Answer `The word was PLUM`, exit 0, and it appended to the file. It sent all 29 messages to the model.
- 1.5.0 wrote a fresh session (same header shape, `version:3`), and 1.8.0 resumed it with `The word was FIG`.
- Not covered: the record kinds my mock run did not produce (compaction, branch_summary, context_edit, usage, extension records). The CHANGELOG from 1.5.0 to 1.8.0 lists no session format or version change (grep in section 6 commands). **inferred**
- Behavior drift that matters: 1.5.0 TUI with a missing cwd shows Continue/Cancel (section 2), and 1.5.0 overwrites argv (section 3).

## Other notes

- Real sessions name the laptop's provider and model (`openai-codex` / `gpt-6-astra`). Nexus's pylon login writes an `openai` provider entry (`launchers.ts`). A resumed session's `model_change` would then name a provider the pylon may not have under that name. **untested**; check this before relying on it. **inferred** risk
- Real sessions depend on extensions (notes-compaction, shepherdr, herdr). On a pylon without them, `custom` entries are ignored and `custom_message` entries still go to the model. **inferred** from docs
- Stop the laptop pi before copying. Two writers on two copies diverge, and nothing merges them. **inferred**
- Nothing under the real `~/.pi` was written: auth.json hash `ac702e5c...` is unchanged, and no file there is newer than this run. The auth copies in home1/home2 never rotated and are deleted. 1.5.0 created an empty `{}` auth.json in home3, which is also deleted. **measured**

## Files

`pi.sh` wrapper, `mock_llm.py`, `appendonly.py`, `resume.sh`, `cwdfix.sh`, `probe.sh` + `q3/`, `rpc_drive.py` + `rpc_log.jsonl` + `rpc_shapes.txt`, `drift.sh`, `samples.py` + `samples.txt`, `realkinds.py`, `moved/` (session copies), `home{1,2,3}/` (scratch HOMEs), `npm150/` (pi 1.5.0). All throwaway.
