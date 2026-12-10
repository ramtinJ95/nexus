# Any agent in the builder and reviewer seats

A thread's worker can be any agent that a harness definition names, as the builder that opens a pull request or as the reviewer that judges one. On this stack the fake ACP agent, which replays what Antigravity's `agy` recorded, builds on a model that is not its default, its branch links the stand-in's pull request, and the project's reviewer seat picks who reviews it. Then the seats swap: a Claude Code builder's pull request is reviewed by an ACP agent, which reaches a verdict. The stack refuses the Claude Code reviewer, and those refusals are part of the recipe.

## Sub-features

- `seat-fake-builder` starts the fake ACP agent as a thread's builder on `gemini-4-neon-xhigh`, which is not its default model, and its first turn writes a prompt, a reply, a usage entry and a turn.
- `seat-first-turn` reads the time from the builder's start to its first turn's end.
- `seat-pr-link` links a builder's pushed branch to the stand-in's pull request `verify/spoon#1`.
- `seat-claude-reviewer` seats Claude Code as the project's reviewer and reviews the fake builder's pull request. The stack refuses it, first at the review and then at the reviewer's boot.
- `seat-claude-builder` starts a Claude Code builder with `--claude`, whose pylon runs and whose branch links the pull request.
- `seat-fake-reviewer` seats an ACP agent on `gemini-4-neon-xhigh` as the reviewer of the Claude builder's pull request, and its review reaches an `approve` verdict.
- `seat-usage` counts the ACP workers' tokens under their model and their role.

## How to get to it (user POV)

- Run `nexus start --project <P> --agent <ID> --message <brief> [--model <M>]` to start any defined agent as a builder, or `nexus start --project <P> --claude <prompt>` for a Claude Code builder.
- Run `nexus project edit <P> --reviewer-agent claude-code[:MODEL]|AGENT:MODEL` to seat a reviewer, then `nexus review <thread>` to review the thread's pull request, and `nexus review --cancel <thread>` to end the review.
- Run `nexus show <thread> --json` for the worker's harness and model, the linked pull requests and the review's phase, `nexus conversation <thread>` for the worker's entries, and `nexus usage --by model` or `--by role` for the tokens.
- The dashboard's start dialog offers `Another agent` with an agent ID, and the thread page shows the worker. This recipe drives the CLI only.

## Driving it with verify-nexus

Preconditions:

- No stack is up. Write the scripted reviewer and the two definitions, then start the stack with reviews on and both definitions in `control.json`. `fake-acp` is the fake agent in the stack's image. `approve-acp` is a scripted ACP agent that answers each review prompt with an `approve` block for the prompt's token, since the fake agent cannot (see Gotchas). Both offer `gemini-4-neon-high`, their default, and `gemini-4-neon-xhigh`.

  ````sh
  W=$(mktemp -d)
  cat > "$W/approve-acp.js" <<'EOF'
  const fence = String.fromCharCode(96).repeat(3);
  const models = { availableModels: [{ modelId: "gemini-4-neon-high" }, { modelId: "gemini-4-neon-xhigh" }], currentModelId: "gemini-4-neon-high" };
  const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const m = JSON.parse(line);
    if (m.id === undefined || m.method === undefined) return;
    const answer = (result) => out({ id: m.id, result });
    if (m.method === "initialize") return answer({ protocolVersion: 1 });
    if (m.method === "session/new") return answer({ sessionId: "approve-1", models });
    if (m.method === "session/load") return answer({ models });
    if (m.method === "session/set_model") return answer({});
    if (m.method === "session/prompt") {
      const token = /"token": "([^"]+)"/.exec(m.params.prompt[0].text);
      const text = token ? `Approved.\n${fence}nexus-review\n${JSON.stringify({ token: token[1], verdict: "approve", findings: [], reserved: [], notCheckedLive: null })}\n${fence}` : "Noted.";
      out({ method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
      return answer({ stopReason: "end_turn", usage: { inputTokens: 1200, outputTokens: 80 } });
    }
    out({ id: m.id, error: { code: -32601, message: `no ${m.method}` } });
  });
  EOF
  jq -nc --rawfile s "$W/approve-acp.js" '{"fake-acp": {label: "Fake ACP", session: {command: "node"}, install: {kind: "none"}, worker: {driver: "acp", argv: ["node", "/usr/local/bin/fake-acp-agent.mjs"]}}, "approve-acp": {label: "Approve ACP", session: {command: "node"}, install: {kind: "none"}, worker: {driver: "acp", argv: ["node", "-e", $s]}}}' > "$W/harnesses.json"
  NEXUS_VERIFY_REVIEWS=1 NEXUS_VERIFY_HARNESSES="$(cat "$W/harnesses.json")" $V up
  ````

  In a verify pylon, run `.nexus/verify` once first, which starts Docker and imports the pylon's root, and add `NEXUS_VERIFY_BASE=nexus-verify-base:pylon` to `up`. `$V doctor` exits 0.

- **Fake builder.** Run `$V cli seat-fake-start -- start --project spoon --agent fake-acp --model gemini-4-neon-xhigh --message "seats: add a line to the README" --json`. Exit 0, and the reply, a `Thread`, has no `worker` field. Keep its `id` as `F`. Poll `$V cli seat-fake-show -- show $F --json` every 5 s, up to 2 minutes, until `.pylon.actualState` is `running` and `.worker` is `{"harness": "fake-acp", "model": "gemini-4-neon-xhigh", "state": "started", "session": "<uuid>"}`.
- **First turn.** Poll `$V cli seat-fake-conv -- conversation $F --json` until its `.entries` hold a `turn`. In order they are `prompt` with the brief, `reply` with the brief echoed, `usage` with `input`, `output`, `cacheWrite` and `cacheRead`, and `turn` with `durationMs`. `seat-first-turn` is the `turn` entry's `at` less `.thread.createdAt` from `show`, about 11 s here.
- **Pull request.** Run `$V cli seat-fake-push -- exec $F "cd /home/user/workspace/repo && git checkout -q -b seats/fake && echo seats >> README.md && git -c user.name=verify -c user.email=verify@example.invalid commit -qam 'seats: fake builder' && git push -q -u origin seats/fake"`. Exit 0. `show $F --json` gives the output `{"thread": $F, "kind": "branch", "ref": "origin/seats/fake"}` at once. Poll `.pullRequests` every 5 s, up to 5 minutes, until it holds `verify/spoon` number 1, `open`. `.outputs` then also holds `{"kind": "pull-request", "ref": "https://github.com/verify/spoon/pull/1"}`.
- **Claude reviewer, refused at the review.** Run `$V cli seat-claude-seat -- project edit spoon --reviewer-agent claude-code`, which exits 0 and says `seats: reviewer Claude Code`. Then `$V cli seat-claude-review -- review $F` exits 5 with stderr ``nexus: the reviewer seat names Claude Code, and the project grants no Claude token. Grant CLAUDE_CODE_OAUTH_TOKEN for api.anthropic.com to the project (`nexus project edit`), or seat another reviewer``.
- **Claude reviewer, refused at its boot.** Run `$V cli seat-claude-grant -- project edit spoon --secret CLAUDE_CODE_OAUTH_TOKEN:api.anthropic.com`, then `$V cli seat-claude-review-granted -- review $F`, which exits 0 with `Started review rv-… of PR #1: reviewing, round 1 of 5, reviewer th-… on claude-opus-5-5`. Keep the reviewer as `CR`. Within 2 minutes `$V cli seat-claude-reviewer-show -- show $CR` reads `Claude worker: starting, model claude-opus-5-5`, `attention: failed`, and `failed: last job failed with secret-missing, which is not retryable: secret CLAUDE_CODE_OAUTH_TOKEN is not in this node's secret file`. `show $F --json` has `.reviewView.phase` `{"kind": "reviewing"}` and `.reviewView.reviewer.model` `claude-opus-5-5`, and no verdict comes. End it with `$V cli seat-claude-cancel -- review --cancel $F`, which says `cancelled by nALICE`, delete `$CR`, and clear the grant with `$V cli seat-claude-ungrant -- project edit spoon --clear-secrets`.
- **Claude builder.** Run `$V cli seat-claude-start -- start --project spoon --claude "seats: add a line to the README" --json`. Exit 0. Keep its `id` as `C`. Within 2 minutes `show $C` reads `Claude worker: starting, model claude-opus-5-5` and the pylon `running`. Push its branch as for `F`, with step `seat-claude-push` and branch `seats/claude`, and poll `.pullRequests` until it holds `verify/spoon` number 1, `open`.
- **ACP reviewer.** Run `$V cli seat-fake-seat -- project edit spoon --reviewer-agent approve-acp:gemini-4-neon-xhigh`, which says `seats: reviewer approve-acp on gemini-4-neon-xhigh`. Then `$V cli seat-fake-review -- review $C` exits 0 with `Started review rv-… of PR #1: reviewing, round 2 of 5, reviewer th-… on gemini-4-neon-xhigh`. Keep the reviewer as `AR`. `show $AR --json` has `.worker.harness` `approve-acp` and `.model` `gemini-4-neon-xhigh`. Within 2 minutes `conversation $AR` ends with `Approved.` and a `nexus-review` block whose `verdict` is `approve` and whose `token` is the review's ID and a suffix. `show $C --json` has `.reviewView.phase` past `reviewing`: `needs-person`, whose reasons say the repository has no executable `.nexus/check`, with `.reviewView.ended` `true`.
- **Tokens.** Run `$V cli seat-usage-model -- usage --since today --by model` and `$V cli seat-usage-role -- usage --since today --by role`. The model table has a `gemini-4-neon-xhigh` row with 2 calls. The role table has `builder` with the fake builder's usage entry, `input` and `output` as in its conversation, and `reviewer` with 1.2k input and 80 output.
- **Proof.** The recorded `seat-fake-start`, the `seat-fake-show` that reads the worker, `seat-fake-conv` with its four entries, `seat-fake-push` and the `show` that links #1, the two Claude reviewer refusals with the `show` of `CR`, `seat-claude-start` with its link, `seat-fake-review` with the reviewer's conversation and the review's phase, and the two usage tables. Run `$V down` after.

## Gotchas

- The fake agent cannot hold the reviewer seat. It echoes any prompt it has no recording of, and the review prompt's own block is a template, not JSON, so no verdict comes. Seated as `fake-acp:gemini-4-neon-xhigh`, its review stays `reviewing` and Nexus sends it `Your last reply had no nexus-review block with the token "<token>", so Nexus could not read it.` That is why the recipe seats `approve-acp`.
- The stack's image has no Claude Code, the node's secret file holds no Claude token, and the stack's pylons reach no network. So a Claude Code worker runs no turn here, as builder or reviewer. The Claude reviewer's verdict, the Claude builder's own pull request, and Claude's time to a first turn are proven only on a VM host. [The W9 record](https://github.com/ramtinJ95/nexus/blob/5d4d63bf2685ddcda05e5599b1f34db2bd12f0b3/docs/verification/plug-and-play/W9.md) holds that run.
- Neither builder runs a command here. The fake agent replays `agy`'s recordings, and the Claude worker never starts, so each builder's push goes through `nexus exec`, which runs as root and needs the `-c` identity.
- The PR watch reads every 2 minutes, so a link took from 25 s to 224 s after the push in the runs so far. The stand-in serves one pull request, #1, and links it to every pushed branch. Nexus counts rounds across reviews of #1, so the second review is round 2. The recipe cancels the Claude review before the next starts. A second review of #1 while one runs was not tried.
- The recipe clears the Claude token grant before the Claude builder, because the reviewer's boot failed `secret-missing` on it. A builder started with the grant was not tried.
- After an `approve`, the review moves to `checking` and then to `needs-person`, because the stand-in's repository has no `.nexus/check`. The verdict shows as the phase leaving `reviewing` and as the block in the reviewer's conversation. `show --json` has no verdict field.
- `nexus show` prints a `tokens:` line, such as `tokens: none counted`, and `show --json` carries `usage`. `nexus usage` counts an ACP worker's tokens from its log's `usage` entries while it runs, with no archive.
- A Claude worker that never launched reads `starting` for good. That is the stack's missing Claude Code, not the seat.
