/** Claude worker threads: their sends, aborts, transcripts and page streams. */
import { snapshotTurn } from "../../../images/pylon/nexus-turn.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { maxRecordBytes, type WorkerConversation } from "../../contract/worker-entry.ts";
import { claudeProjects, claudeTurn } from "../../../images/pylon/nexus-contract.ts";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Thread, ThreadRow } from "../../contract/threads.ts";
import { processStream } from "../../backends/process-stream.ts";
import { stoppedPylon, testObservation, until } from "../../test-support/kit.ts";
import type { CommandResult, InterruptWorkerOutcome, PylonCommand } from "../../protocol/commands.ts";
import { operator, solo } from "../people.ts";
import { node, claudeSession, fixture, withThread, localCheckout, pngBytes, withClaude, sent, testApi, seedApi, project, operatorModels } from "../../test-support/api-kit.ts";
import { checkStart } from "../threads.ts";
import { soloPolicy } from "../install-policy.ts";
import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { tempDir } from "../../test-support/kit.ts";
import { pylonInfoFile } from "../../../images/pylon/nexus-contract.ts";
import { seedClaudeState } from "../../probe/guest/launchers.ts";

const usageLimitRecord = (await readFile(new URL("../../fixtures/claude-api-errors.jsonl", import.meta.url), "utf8")).split("\n")[0]! + "\n";

test("a Claude builder starts at the effort the table's Claude Code builder seat names, which the seed writes over a synced effort, and without one the synced effort stays", async (t) => {
  const home = await tempDir("nexus-builder-effort-", t);
  await mkdir(join(home, "repo"));
  await mkdir(join(home, ".claude"));
  for (const [builder, synced, effort] of [[{ agent: "claude-code", effort: "xhigh" }, "low", "xhigh"], [{ agent: "claude-code" }, "low", "low"], [{ agent: "nexus", effort: "xhigh" }, "low", "low"]] as const) {
    const s = await testApi(t, { controlRoles: { builder } });
    await seedApi(s, project);
    const started = await s.call("POST", "/v1/threads", { project: "acme", title: "Claude worker", claude: "fix the bug" });
    assert.equal(started.status, 201);
    const live = s.registry.threads.pylon(s.registry.threads.thread(started.body.id)!.pylonId)!.live;
    await writeFile(join(home, "pylon.json"), live.overlay.find((file) => file.path === pylonInfoFile)!.content);
    await writeFile(join(home, ".claude/settings.json"), JSON.stringify({ effortLevel: synced }));
    execFileSync("node", ["-e", seedClaudeState, join(home, "repo"), join(home, "pylon.json"), join(home, "managed-settings.json")], { env: { ...process.env, HOME: home } });
    assert.equal(JSON.parse(await readFile(join(home, ".claude/settings.json"), "utf8")).effortLevel, effort, JSON.stringify(builder));
  }
});

test("a Claude worker start stores its first prompt without starting a harness conversation", async (t) => {
  const s = await withThread(t);
  const started = await s.call("POST", "/v1/threads", { project: "acme", title: "Claude worker", claude: "fix the bug" });
  assert.equal(started.status, 201);
  assert.equal(started.body.conversationId, null);
  assert.deepEqual(s.registry.threads.worker(started.body.id), { harness: "claude-code", model: "claude-opus-5-5", prompt: "fix the bug", state: "pending", session: null });
  assert.equal((await s.call("GET", `/v1/threads/${started.body.id}`)).body.worker.state, "pending");
  const brief = "fix the bug:\n\t- keep \"quotes\", `ticks` and $HOME\n\nthen test";
  const multiLine = await s.call("POST", "/v1/threads", { project: "acme", title: "Claude worker", claude: brief });
  assert.equal(s.registry.threads.worker(multiLine.body.id)!.prompt, brief);
  assert.equal((await s.call("POST", "/v1/threads", { project: "acme", title: "Claude worker", claude: "a\0b" })).status, 400);
});

test("a configured Claude first-prompt prefix is put in front of non-reviewer prompts unless already present", async (t) => {
  const s = await withThread(t);
  const synced = await s.call("PUT", "/v1/own/setup", { files: [], leftOut: [], bundle: null, promptPrefix: { "claude-code": "/work-mode" } });
  assert.equal(synced.status, 200, JSON.stringify(synced.body));
  assert.deepEqual(synced.body.promptPrefix, { "claude-code": "/work-mode" });

  const plain = await s.call("POST", "/v1/threads", { project: "acme", title: "Prefixed", claude: "fix the bug" });
  assert.equal(plain.status, 201);
  assert.equal(s.registry.threads.worker(plain.body.id)!.prompt, "/work-mode fix the bug");

  const already = await s.call("POST", "/v1/threads", { project: "acme", title: "Already prefixed", claude: "/work-mode fix the bug" });
  assert.equal(already.status, 201);
  assert.equal(s.registry.threads.worker(already.body.id)!.prompt, "/work-mode fix the bug");

  const onlyPrefix = await s.call("POST", "/v1/threads", { project: "acme", title: "Only prefix", claude: "/work-mode" });
  assert.equal(onlyPrefix.status, 201);
  assert.equal(s.registry.threads.worker(onlyPrefix.body.id)!.prompt, "/work-mode");

  const similar = await s.call("POST", "/v1/threads", { project: "acme", title: "Similar", claude: "/work-mode-v2 fix it" });
  assert.equal(similar.status, 201);
  assert.equal(s.registry.threads.worker(similar.body.id)!.prompt, "/work-mode /work-mode-v2 fix it");

  const reviewer = await s.startThread({ request: { project: "acme", title: "Review #1", claude: "Review this diff" }, caller: "nexus-review", owner: operator, role: "reviewer" });
  assert.equal(s.registry.threads.worker(reviewer.id)!.prompt, "Review this diff", "a reviewer prompt never gets the prefix");

  assert.equal((await s.call("PUT", "/v1/own/setup", { files: [], leftOut: [], bundle: null, promptPrefix: null })).status, 200);
  const cleared = await s.call("POST", "/v1/threads", { project: "acme", title: "Cleared", claude: "fix the bug" });
  assert.equal(s.registry.threads.worker(cleared.body.id)!.prompt, "fix the bug");
});

test("a Claude worker start or item on a model the install's managed settings deny is refused with 400 naming the file, and records nothing", async (t) => {
  const s = await testApi(t, { pipeline: true });
  await seedApi(s, project);
  const policy = operatorModels;
  const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const model of ["fable", "claude-fable-5-2", "Fable[1m]"]) {
    for (const path of ["/v1/threads", "/v1/items"]) {
      const refused = await s.call("POST", path, { project: "acme", title: "Claude worker", claude: "fix the bug", model });
      assert.equal(refused.status, 400, `${path} ${model}`);
      assert.match(refused.body.error, new RegExp(`^model ${escaped(model)} is denied by fable in the deniedModels of ${escaped(policy.file)}, so Claude Code in a pylon would run another model in its place`), `${path} ${model}`);
    }
    const start = { request: { project: "acme", title: "Claude worker", claude: "fix the bug", model }, role: "builder" } as const;
    assert.doesNotThrow(() => checkStart(s.registry, start, soloPolicy, { file: "/etc/nexus/claude-managed-settings.json", deniedModels: [] }), `{} denies no model: ${model}`);
    assert.doesNotThrow(() => checkStart(s.registry, start, soloPolicy, undefined), `no managed settings deny no model: ${model}`);
  }
  const opus = { file: "/etc/nexus/claude-managed-settings.json", deniedModels: ["opus"] };
  for (const model of [undefined, "claude-opus-5-5"]) {
    const start = { request: { project: "acme", title: "Claude worker", claude: "fix the bug", model }, role: "builder" } as const;
    assert.throws(() => checkStart(s.registry, start, soloPolicy, opus), /^Error: model claude-opus-5-5 is denied by opus in the deniedModels of \/etc\/nexus\/claude-managed-settings\.json, so Claude Code in a pylon would run another model in its place\. Name a model it does not deny$/, `a start that names ${model ?? "no model"} runs the default model, which the file denies`);
  }
  assert.deepEqual([s.registry.threads.threads().length, s.registry.pipeline.items().length], [0, 0], "no thread or item exists");
  assert.equal((await s.call("POST", "/v1/threads", { project: "acme", title: "Claude worker", claude: "fix the bug", model: "claude-sonnet-5-5" })).status, 201);
});

test("a Claude worker's pasted image is served from its transcript while the pylon runs, by the place its entry names", async (t) => {
  const s = await withClaude(t);
  const record = JSON.stringify({
    type: "user", timestamp: "2026-10-28T10:00:00.000Z", origin: { kind: "human" },
    message: { role: "user", content: [{ type: "text", text: "What is wrong here?" }, { type: "image", source: { type: "base64", media_type: "image/png", data: pngBytes.toString("base64") } }] },
  });
  await writeFile(s.transcript, `${fixture[0]}${record}\n`);
  const view = (await s.call("GET", `/v1/threads/${s.thread.id}/conversation`)).body as WorkerConversation;
  const prompt = view.entries.find((e) => e.kind === "prompt" && e.text === "What is wrong here?") as Extract<WorkerConversation["entries"][number], { kind: "prompt" }>;
  const [place] = prompt.images!;
  const query = (p: typeof place) => `/v1/threads/${s.thread.id}/image?source=transcript&offset=${p!.offset}&bytes=${p!.bytes}&sha256=${p!.sha256}&index=${p!.index}`;
  const active = s.registry.threads.thread(s.thread.id)!.lastHumanActivityAt;
  s.woken.length = 0;
  const shot = await s.raw(query(place));
  assert.equal(shot.status, 200);
  assert.deepEqual(shot.body, pngBytes);
  assert.equal(shot.headers["content-type"], "image/png");
  assert.equal(shot.headers["cache-control"], "private, max-age=31536000, immutable");
  assert.equal(shot.headers["content-security-policy"], "default-src 'none'; sandbox");
  assert.equal((await s.raw(query({ ...place!, index: 1 }))).status, 404);
  assert.equal((await s.raw(query({ ...place!, bytes: 5 << 20 }))).status, 400, "no record is longer than one read");
  s.registry.nodes.markOffline(node);
  const paused = await s.call("GET", query(place));
  assert.equal(paused.status, 409);
  assert.deepEqual(s.woken, []);
  assert.equal(s.registry.threads.thread(s.thread.id)!.lastHumanActivityAt, active);
});

test("a Claude worker thread's latest turn is the one its newest turn-started names, and a turn without a snapshot is refused", async (t) => {
  const s = await withClaude(t);
  const { repo } = await localCheckout(t, s);
  const route = `/v1/threads/${s.thread.id}/changes?base=turn`;
  const helper = fileURLToPath(new URL("../../../images/pylon/checkout-files.py", import.meta.url));
  let sequence = 0;
  const started = (session: string, at: number) => s.registry.threads.reportSession(node, { sequence: ++sequence, pylon: s.thread.pylonId, time: Date.now(), event: { kind: "session.turn-started", session, at } });
  const turn = async (session: string, at: number) => {
    assert.ok(await snapshotTurn(repo, claudeTurn(session, at), 30_000, helper));
    started(session, at);
  };
  const changed = async () => (await s.call("GET", route)).body.files.map((f: { path: string }) => f.path);
  assert.equal((await s.call("GET", route)).status, 422, "no turn has started");
  const at = Date.now();
  await turn(claudeSession, at);
  await writeFile(join(repo, "first.txt"), "first\n");
  assert.deepEqual(await changed(), ["first.txt"]);
  await turn(claudeSession, at + 1);
  await writeFile(join(repo, "second.txt"), "second\n");
  assert.deepEqual(await changed(), ["second.txt"]);
  started("another-session", at);
  assert.deepEqual(await changed(), ["second.txt"], "an older turn reported late does not replace the newest");
  started(claudeSession, at + 2);
  const stale = await s.call("GET", route);
  assert.equal(stale.status, 422, "a turn whose hook took no snapshot, as on an older image, never shows the previous one");
  assert.match(stale.body.error, /no latest-turn snapshot/);
});

test("a Claude worker thread's message is typed into its session exactly, in either mode, and never reaches the harness", async (t) => {
  const s = await withClaude(t);
  s.probeAnswers(async (command) => command.kind === "send-worker" ? sent("sent") : assert.fail(`unexpected ${command.kind}`));
  s.calls.length = 0;
  s.woken.length = 0;
  const before = Date.now();
  const send = (body: unknown) => s.call("POST", `/v1/threads/${s.thread.id}/messages`, body);
  const text = `Fix the "cart" total:\n  run \`npm test\` with $HOME and $(whoami) as typed\n\nthen say 'done' !`;

  assert.deepEqual(await send({ text, requestId: "msg:1" }), { status: 202, body: { worker: { session: claudeSession, outcome: "sent", resumed: false } } });
  assert.equal((await send({ text: "now", requestId: "msg:2", mode: "steer" })).status, 202);
  assert.equal((await send({ text: "later", requestId: "msg:3", mode: "followUp" })).status, 202);
  assert.equal((await send({ text: " one\r\ntwo\rthree\r\n", requestId: "msg:4" })).status, 202);
  const typed = (text: string, requestId: string) => [s.thread.pylonId, { kind: "send-worker", session: claudeSession, text, requestId, model: "claude-opus-5-5" }];
  assert.deepEqual(s.commands, [typed(text, "msg:1"), typed("now", "msg:2"), typed("later", "msg:3"), typed("one\ntwo\nthree", "msg:4")], "the text exactly, line ends made newlines, in both modes");
  assert.deepEqual(s.calls.filter(([call]) => call === "send"), [], "the harness is sent none of them");
  assert.ok(s.registry.threads.thread(s.thread.id)!.lastHumanActivityAt >= before, "a message is human activity");
  assert.ok(s.woken.includes(node));

  s.commands.length = 0;
  const tab = await send({ text: "a\tb", requestId: "msg:5" });
  assert.equal(tab.status, 400);
  assert.match(tab.body.error, /tab/);
  assert.equal((await send({ text: " \n ", requestId: "msg:6" })).status, 400);
  assert.equal((await send({ text: "x" })).status, 400);
  const long = await send({ text: "l".repeat(16_385), requestId: "msg:7" });
  assert.equal(long.status, 400);
  assert.match(long.body.error, /a message to Claude is at most 16384 characters, and this one is 16385/);
  assert.deepEqual(s.commands, [], "a message Claude cannot take as typed, or longer than a person's message may be, never reaches the probe");
});

test("a message to a Claude worker handing back is refused with 409 and code handing-back, before it wakes the pylon or reaches the probe", async (t) => {
  const s = await withClaude(t);
  s.probeAnswers(async (command) => command.kind === "send-worker" ? sent("sent") : assert.fail(`unexpected ${command.kind}`));
  assert.ok(s.registry.threads.fenceWorker(s.thread.id, Date.now() + 60_000));
  s.woken.length = 0;
  const human = s.registry.threads.thread(s.thread.id)!.lastHumanActivityAt;
  const refused = await s.call("POST", `/v1/threads/${s.thread.id}/messages`, { text: "are you there?", requestId: "msg:1" });
  assert.equal(refused.status, 409);
  assert.deepEqual([refused.body.code, refused.body.retryable], ["handing-back", false]);
  assert.equal(refused.body.error, `thread ${s.thread.id}'s worker is handing its work back to another machine, so it takes no message until the handback is cancelled or its fence ends`);
  assert.deepEqual([s.commands, s.woken, s.registry.threads.thread(s.thread.id)!.lastHumanActivityAt], [[], [], human], "nothing is typed, woken or counted as the person's activity");

  assert.ok(s.registry.threads.liftFence(s.thread.id));
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/messages`, { text: "are you there?", requestId: "msg:1" })).status, 202, "the same request goes once the fence lifts");

  assert.ok(s.registry.threads.fenceWorker(s.thread.id, Date.now() + 60_000));
  s.commands.length = 0;
  const resent = await s.call("POST", `/v1/threads/${s.thread.id}/messages`, { text: "are you there?", requestId: "msg:1" });
  assert.deepEqual([resent.status, resent.body.worker?.outcome, s.commands], [202, "sent", []], "a resend of a message typed before the fence says it was sent, and types nothing");
});

test("a Claude worker's message is typed once per request ID, a send that typed nothing can be sent again, and one that may have typed some cannot", async (t) => {
  const s = await withClaude(t);
  let answer = async (): Promise<CommandResult> => sent("queued", true);
  s.probeAnswers(() => answer());
  const send = (requestId: string) => s.call("POST", `/v1/threads/${s.thread.id}/messages`, { text: "run it", requestId });
  const queued = { status: 202, body: { worker: { session: claudeSession, outcome: "queued", resumed: true } } };
  assert.deepEqual(await send("msg:1"), queued);
  assert.deepEqual(await send("msg:1"), queued, "a resend answers what the send did");
  assert.equal(s.commands.length, 1, "and types nothing");

  answer = async () => { throw { code: "not-running", message: "the pylon is paused" }; };
  const before = Date.now();
  const paused = await send("msg:2");
  assert.equal(paused.status, 409);
  assert.match(paused.body.error, /is not running yet. This request wakes it/);
  assert.ok(s.registry.threads.thread(s.thread.id)!.lastHumanActivityAt >= before, "the send is human activity, which wakes the pylon");
  answer = async () => sent("blocked" as never);
  const blocked = await send("msg:2");
  assert.equal(blocked.status, 409, "the paused send typed nothing, so its request ID is tried again");
  assert.match(blocked.body.error, /Claude waits at a prompt in its terminal, so nothing was typed. Attach/);
  answer = async () => sent("starting" as never);
  assert.equal((await send("msg:2")).status, 409);
  answer = async () => sent("moved" as never);
  const moved = await send("msg:2");
  assert.equal(moved.status, 409);
  assert.match(moved.body.error, new RegExp(`stopped running Claude session ${claudeSession} before the message was typed, so nothing was typed. Send again`));
  answer = async () => sent("sent");
  assert.equal((await send("msg:2")).status, 202);
  assert.equal(s.commands.length, 6);

  answer = async () => { throw new Error("typing into Claude's terminal t1 failed, so part of the message may sit unsent in its prompt"); };
  assert.equal((await send("msg:3")).status, 500);
  answer = async () => ({ kind: "send-worker-outcome", send: "failed" });
  const again = await send("msg:3");
  assert.equal(again.status, 422);
  assert.match(again.body.error, /Check the conversation before sending it again under a new request ID/);
  assert.deepEqual(s.commands.slice(6).map(([, command]) => command.kind), ["send-worker", "send-worker-outcome"], "a send that may have typed part of the message is asked after, not typed again");
});

test("a Claude worker's message whose probe wait ran out is typed once, and a resend under its request ID answers what became of it", async (t) => {
  const s = await withClaude(t);
  const send = (requestId: string) => s.call("POST", `/v1/threads/${s.thread.id}/messages`, { text: "run it", requestId });
  let answer = async (_command: PylonCommand): Promise<CommandResult> => { throw Object.assign(new Error(`${node}: no answer within 90000 ms`), { code: "unreachable" }); };
  s.probeAnswers((command) => answer(command));
  const slow = await send("msg:1");
  assert.equal(slow.status, 503);
  assert.match(slow.body.error, /no answer within 90000 ms. The message may still reach Claude, as one queued in the pylon behind an earlier send does, and reaches it at most once. Send it again under request ID msg:1 to learn what became of it/);

  answer = async (command) => command.kind === "send-worker-outcome" ? { kind: "send-worker-outcome", send: { outcome: "queued", terminal: "t1", resumed: false } } : assert.fail(`${command.kind} would type it again`);
  const queued = { status: 202, body: { worker: { session: claudeSession, outcome: "queued", resumed: false } } };
  assert.deepEqual(await send("msg:1"), queued, "the resend answers how Claude took the first");
  assert.deepEqual(await send("msg:1"), queued);
  assert.deepEqual(s.commands.map(([, command]) => command), [
    { kind: "send-worker", session: claudeSession, text: "run it", requestId: "msg:1", model: "claude-opus-5-5" },
    { kind: "send-worker-outcome", requestId: "msg:1" },
  ], "the probe was asked about it once, and the message typed once");

  answer = async (command) => { if (command.kind === "send-worker") throw Object.assign(new Error(`${node}: no answer within 90000 ms`), { code: "unreachable" }); return { kind: "send-worker-outcome", send: { outcome: "blocked", terminal: "t1", resumed: false } }; };
  assert.equal((await send("msg:2")).status, 503);
  assert.equal((await send("msg:2")).status, 409, "the first send typed nothing after all");
  answer = async () => sent("sent");
  assert.equal((await send("msg:2")).status, 202, "so its request ID is typed when sent again");

  for (const [requestId, earlier] of [["msg:3", async () => ({ kind: "send-worker-outcome", send: "unknown" }) as CommandResult], ["msg:4", async () => { throw new Error(`${node}: POST /v1/pylons/x/commands: HTTP 400: unknown command kind "send-worker-outcome"`); }]] as const) {
    answer = async () => { throw Object.assign(new Error(`${node}: no answer within 90000 ms`), { code: "unreachable" }); };
    assert.equal((await send(requestId)).status, 503);
    answer = earlier;
    const uncertain = await send(requestId);
    assert.equal(uncertain.status, 422, `${requestId}: a probe that cannot say what became of it, restarted or older, leaves it uncertain`);
    assert.equal(uncertain.body.code, "send-uncertain");
  }
});

test("a resend while its first send is still asked waits for it, so a late answer that typed nothing cannot clear a newer send's fence", async (t) => {
  const s = await withClaude(t);
  const answers: PromiseWithResolvers<CommandResult>[] = [];
  s.probeAnswers(() => { answers.push(Promise.withResolvers()); return answers.at(-1)!.promise; });
  const send = () => s.call("POST", `/v1/threads/${s.thread.id}/messages`, { text: "run it", requestId: "msg:1" });
  const asked = (n: number) => until(`the probe was asked ${n} time(s)`, () => s.commands.length >= n);
  const first = send();
  await asked(1);
  const wakesBeforeResend = s.woken.length;
  const resend = send();
  await until("the resend reached the send queue", () => s.woken.length > wakesBeforeResend);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s.commands.length, 1, "the resend does not ask the probe while the first send waits on it");
  answers[0]!.resolve(sent("blocked" as never));
  assert.equal((await first).status, 409, "the first send typed nothing");
  await asked(2);
  const wakesBeforeAgain = s.woken.length;
  const again = send();
  await until("the second resend reached the send queue", () => s.woken.length > wakesBeforeAgain);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s.commands.length, 2, "the second resend waits behind the active resend");
  answers[1]!.resolve(sent("queued"));
  const queued = { status: 202, body: { worker: { session: claudeSession, outcome: "queued", resumed: false } } };
  assert.deepEqual(await resend, queued, "the resend typed the message itself, as the first typed nothing");
  assert.deepEqual(await again, queued, "and a resend while it was typing answers what it did");
  assert.deepEqual(await send(), queued);
  assert.deepEqual(s.commands.map(([, command]) => command.kind), ["send-worker", "send-worker"], "the message was typed by one send only");
});

test("a Claude worker thread takes no messages while archived, deleted or before its session starts, and asks no probe", async (t) => {
  const s = await withClaude(t);
  s.probeAnswers(async () => assert.fail("no command reaches the probe"));
  const fresh = (await s.call("POST", "/v1/threads", { project: "acme", title: "Claude worker", claude: "later" })).body as Thread;
  const early = await s.call("POST", `/v1/threads/${fresh.id}/messages`, { text: "hi", requestId: "msg:1" });
  assert.equal(early.status, 409);
  assert.match(early.body.error, /has not started a session yet/);
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/archive`, {})).status, 200);
  assert.deepEqual(await s.call("POST", `/v1/threads/${s.thread.id}/messages`, { text: "hi", requestId: "msg:2" }), { status: 409, body: { error: `thread ${s.thread.id} is archived. \`nexus unarchive ${s.thread.id}\` opens it again`, code: null, retryable: false } });
  assert.equal((await s.call("DELETE", `/v1/threads/${s.thread.id}`, {})).status, 200);
  assert.deepEqual(await s.call("POST", `/v1/threads/${s.thread.id}/messages`, { text: "hi", requestId: "msg:3" }), { status: 409, body: { error: `thread ${s.thread.id} is deleted`, code: null, retryable: false } });
  assert.equal((await s.call("GET", `/v1/threads/${s.thread.id}/conversation`)).status, 409);
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/abort`)).status, 409);
  assert.deepEqual(s.calls.filter(([call]) => call === "send" || call === "abort"), []);
});

test("a Claude worker thread's abort presses Esc in its session's terminal through the probe, and says why when nothing was pressed", async (t) => {
  const s = await withClaude(t);
  let outcome: InterruptWorkerOutcome = "interrupted";
  s.probeAnswers(async (command) => command.kind === "interrupt-worker" ? { kind: "interrupt-worker", outcome } : assert.fail(`unexpected ${command.kind}`));
  const abort = () => s.call("POST", `/v1/threads/${s.thread.id}/abort`);
  assert.equal((await abort()).status, 204);
  assert.deepEqual(s.commands, [[s.thread.pylonId, { kind: "interrupt-worker", session: claudeSession }]]);
  assert.deepEqual(s.calls.filter(([call]) => call === "abort"), [], "the harness aborts nothing");

  const refusals: [InterruptWorkerOutcome, RegExp][] = [
    ["blocked", new RegExp(`waits at a prompt in its terminal, which Esc would cancel, so nothing was pressed.*nexus attach ${s.thread.id}`)],
    ["idle", /not working, so there is no turn to interrupt/],
    ["unknown", /cannot tell yet/],
    ["not-running", new RegExp(`no terminal runs Claude session ${claudeSession}`)],
  ];
  for ([outcome] of refusals) {
    const refused = await abort();
    assert.equal(refused.status, 409, outcome);
    assert.match(refused.body.error, refusals.find(([o]) => o === outcome)![1]);
  }

  s.commands.length = 0;
  s.woken.length = 0;
  observePaused(s);
  const paused = await abort();
  assert.equal(paused.status, 409);
  assert.match(paused.body.error, /does not wake it/);
  assert.deepEqual([s.commands, s.woken], [[], []], "a paused pylon runs no turn, so it is not woken to be interrupted");

  const fresh = (await s.call("POST", "/v1/threads", { project: "acme", title: "Claude worker", claude: "later" })).body as Thread;
  const early = await s.call("POST", `/v1/threads/${fresh.id}/abort`);
  assert.equal(early.status, 409);
  assert.match(early.body.error, /has not started a session yet, so it has no turn to interrupt/);
});

/** Records the thread's pylon stopped, as the loop would from its node's observation. */
function observePaused(s: Awaited<ReturnType<typeof withClaude>>) {
  s.registry.threads.ingested(testObservation(node, { pylons: [stoppedPylon(s.thread.pylonId)] }), []);
}

test("a Claude worker stopped on its usage limit lists as limited, with the stop in its row and its conversation", async (t) => {
  const s = await withClaude(t);
  await writeFile(s.transcript, `${fixture[0]}${usageLimitRecord}`);
  const stop = { stoppedAt: Date.parse("2026-10-26T05:34:18.605Z"), resetsAt: 1792996200000 };
  assert.deepEqual(((await s.call("GET", `/v1/threads/${s.thread.id}/conversation`)).body as WorkerConversation).usageLimit, stop);
  const row = ((await s.call("GET", "/v1/threads")).body as ThreadRow[]).find((r) => r.id === s.thread.id)!;
  assert.equal(row.attention, "limited");
  assert.deepEqual(row.usageLimit, stop);
});

test("a Claude worker thread's conversation is its transcript, read from the running pylon after each session event and kept for when it is paused", async (t) => {
  const s = await withClaude(t);
  await writeFile(s.transcript, fixture.slice(0, 30).join(""));
  const reply = await s.call("GET", `/v1/threads/${s.thread.id}/conversation`);
  assert.equal(reply.status, 200);
  const first = reply.body as WorkerConversation;
  assert.deepEqual({ ...first, entries: [], readAt: null }, { kind: "worker", harness: "claude-code", session: claudeSession, entries: [], dropped: 0, readAt: null, working: false, usageLimit: null });
  assert.ok(first.readAt !== null && first.readAt >= Date.now() - 10_000);
  const prompt = first.entries[0]!;
  assert.ok(prompt.kind === "prompt" && prompt.from === "person" && prompt.text.startsWith("Do these steps one at a time"), JSON.stringify(prompt));
  assert.deepEqual(first.entries.flatMap((e) => e.kind === "tool" ? [e.name] : []), ["Write", "Bash", "Bash", "Agent"]);
  assert.deepEqual(first.entries.flatMap((e) => e.kind === "result" ? [e.isError] : []), [false, false, true, false], "each call's result, the failed `false` among them");

  const reads = s.streams.length;
  await appendFile(s.transcript, fixture.slice(30, 43).join(""));
  s.registry.threads.reportSession(node, { sequence: 1, pylon: s.thread.pylonId, time: Date.now(), event: { kind: "session.turn-ended", session: claudeSession } });
  await until("a session event is followed by a read, with no one watching", () => s.registry.threads.workerTranscript(s.thread.id)!.readAt > first.readAt!);
  assert.equal(s.streams.length, reads + 1);

  observePaused(s);
  const paused = (await s.call("GET", `/v1/threads/${s.thread.id}/conversation`)).body as WorkerConversation;
  assert.equal(s.streams.length, reads + 1, "a paused pylon is not read");
  assert.ok(paused.entries.length > first.entries.length);
  assert.deepEqual(paused.entries.slice(0, first.entries.length), first.entries, "a read only appends");
  assert.ok(paused.entries.some((e) => e.kind === "task" && e.status === "completed" && e.summary.includes("Count lines in hello.py")), "the subagent's finish");
  assert.ok(paused.entries.some((e) => e.kind === "turn"));
  assert.deepEqual(s.commands, [], "reading is never a command");
});

test("a Claude worker thread's page stream shows new entries during a turn, read when its session events say so rather than on a timer", async (t) => {
  // The reads follow intervals, which the test steps through, so a slow suite cannot outrun them or fit an extra one in.
  t.mock.timers.enable({ apis: ["setInterval"] });
  const s = await withClaude(t);
  await writeFile(s.transcript, fixture.slice(0, 22).join(""));
  const stream = s.events(`/threads/${s.thread.id}/stream`);
  t.after(() => stream.close());
  const frame = async (pattern: RegExp, what: string) => {
    for (;;) {
      const next = await stream.next();
      assert.ok(next.convo !== undefined || next.splice !== undefined || next.grow !== undefined || next.shows !== undefined, what);
      if (pattern.test(sentOf(next) ?? "")) return sentOf(next)!;
    }
  };
  assert.match(await frame(/Do these steps one at a time/, "the read a watch starts with"), /Claude Code · claude-opus-5-5/);
  const idle = s.streams.length;
  t.mock.timers.tick(10_000);
  assert.equal(s.streams.length, idle, "an idle thread is not read on a timer");

  let sequence = 0;
  const report = (kind: "session.turn-started" | "session.turn-ended") => s.registry.threads.reportSession(node, { sequence: ++sequence, pylon: s.thread.pylonId, time: Date.now(), event: { kind, session: claudeSession } });
  await appendFile(s.transcript, fixture.slice(22, 24).join(""));
  report("session.turn-started");
  t.mock.timers.tick(1_000);
  await frame(/<span class="t-name">Write<\/span>/, "the turn's start is followed by a read");
  await appendFile(s.transcript, fixture[24]!);
  t.mock.timers.tick(2_000);
  assert.match(await frame(/<span class="t-mark run"/, "a turn that runs is read again"), /python3 \/home\/user\/workspace\/repo\/hello.py/);
  await appendFile(s.transcript, fixture.slice(25, 28).join(""));
  report("session.turn-ended");
  t.mock.timers.tick(1_000);
  assert.doesNotMatch(await frame(/Exit code 1/, "the turn's end is followed by a read"), /t-mark run/);
  const ended = s.streams.length;
  t.mock.timers.tick(10_000);
  assert.equal(s.streams.length, ended, "the reads stop with the turn");
});

/** What a page stream's frame sends of the conversation: the region whole, or the blocks that replace its last ones. */
const sentOf = (frame: { convo?: string; splice?: [number, string] }): string | undefined => frame.convo ?? frame.splice?.[1];

/** The page's conversation region: its opening tag's watermark and named view, and whether it holds a rendering. */
async function convoRegion(s: Awaited<ReturnType<typeof withClaude>>, query = "") {
  const html = (await s.raw(`/threads/${s.thread.id}${query}`)).body.toString();
  const tag = /<div class="convo" id="convo" data-rendered-reply-at="(\d*)"(?: data-shows="([^"]+)")? data-live[^>]*>/.exec(html)!;
  return { replyAt: tag[1], named: tag[2], inside: html.slice(tag.index + tag[0].length).split('<button type="button" class="btn btn-xs jump-end"')[0]!.replace(/<\/div>$/, "") };
}

test("a poll of a Claude worker's streaming page names the view its stream shows rather than render it, and names a reply's view only once a frame showed the reply", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const s = await withClaude(t);
  await writeFile(s.transcript, fixture.slice(0, 30).join(""));
  const stream = s.events(`/threads/${s.thread.id}/stream`);
  t.after(() => stream.close());
  let shows: string | undefined;
  const frame = async (pattern: RegExp) => {
    for (;;) {
      const next = await stream.next();
      shows = next.shows ?? shows;
      if (pattern.test(sentOf(next) ?? "")) return;
    }
  };
  await frame(/Do these steps one at a time/);
  assert.deepEqual(await convoRegion(s, "?streaming=1"), { replyAt: "", named: shows, inside: "" }, "the poll names the view the stream's last frame shows and renders none");
  const unstreamed = await convoRegion(s);
  assert.equal(unstreamed.named, undefined);
  assert.match(unstreamed.inside, /Do these steps one at a time/, "a poll from a page that does not stream renders the conversation");

  await appendFile(s.transcript, fixture.slice(30, 43).join(""));
  s.registry.threads.reportSession(node, { sequence: 1, pylon: s.thread.pylonId, time: Date.now(), event: { kind: "session.turn-ended", session: claudeSession } });
  const replyAt = String(s.registry.threads.thread(s.thread.id)!.lastReplyAt);
  t.mock.timers.tick(1_000);
  await until("the read after the turn's end stores the reply", () => s.registry.threads.workerEntries(s.thread.id).some((e) => e.kind === "reply" && e.text.startsWith("The subagent reported 1 line")));
  const read = await convoRegion(s, "?streaming=1");
  assert.equal(read.replyAt, replyAt);
  assert.notEqual(read.named, shows, "the page has not shown the reply yet, so the poll names another view than it shows");
  await frame(/The subagent reported 1 line/);
  assert.equal(shows, read.named, "the frame that shows the reply is of the view the poll named");
});

test("a Claude worker's page names no reply watermark until the transcript holds a read that started after the reply", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const s = await withClaude(t);
  await writeFile(s.transcript, fixture.slice(0, 30).join(""));
  const projects = dirname(dirname(s.transcript));
  let held: Promise<void> = Promise.resolve();
  let reading = 0;
  s.probePipes(async (argv) => {
    reading++;
    await held;
    const pipe = processStream(argv[0]!, argv.slice(1).map((arg) => arg === claudeProjects ? projects : arg), () => {});
    void pipe.done.finally(() => reading--);
    return pipe;
  });
  const stream = s.events(`/threads/${s.thread.id}/stream`);
  t.after(() => stream.close());
  let shows: string | undefined;
  const frame = async (until: (next: any) => boolean) => {
    for (;;) {
      const next = await stream.next();
      shows = next.shows ?? shows;
      if (until(next)) return;
    }
  };
  await frame((next) => /Do these steps one at a time/.test(sentOf(next) ?? ""));
  let sequence = 0;
  const report = (kind: "session.turn-started" | "session.turn-ended") => s.registry.threads.reportSession(node, { sequence: ++sequence, pylon: s.thread.pylonId, time: Date.now(), event: { kind, session: claudeSession } });
  report("session.turn-started");
  t.mock.timers.tick(1_000);
  const idle = shows;
  await frame(() => shows !== idle);
  // A refresh waits for the turn's read, so none runs when the next is held.
  await s.call("GET", `/v1/threads/${s.thread.id}/conversation`);

  const read = Promise.withResolvers<void>();
  // A read that passed the hold before it was set would still see the reply, so the hold waits for none to run.
  await until("no read is running", () => reading === 0 && Boolean(held = read.promise));
  await appendFile(s.transcript, fixture.slice(30, 43).join(""));
  report("session.turn-ended");
  const working = shows;
  t.mock.timers.tick(1_000);
  await frame(() => shows !== working);
  const ended = await convoRegion(s, "?streaming=1");
  assert.equal(ended.named, shows, "the stream shows the turn's end, and the poll names that view");
  assert.equal(ended.replyAt, "", "but the read that brings the reply has not been stored, so no watermark");
  read.resolve();
  await frame((next) => /The subagent reported 1 line/.test(sentOf(next) ?? ""));
  assert.deepEqual(await convoRegion(s, "?streaming=1"), { replyAt: String(s.registry.threads.thread(s.thread.id)!.lastReplyAt), named: shows, inside: "" });
});

test("a Claude worker's page names no reply watermark while the reads after the reply have not reached the transcript's end", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const s = await withClaude(t);
  await writeFile(s.transcript, fixture.slice(0, 30).join(""));
  const projects = dirname(dirname(s.transcript));
  const second = Promise.withResolvers<void>();
  let reads = 0;
  let held = Infinity;
  s.probePipes(async (argv) => {
    if (++reads === held) await second.promise;
    return processStream(argv[0]!, argv.slice(1).map((arg) => arg === claudeProjects ? projects : arg), () => {});
  });
  const stream = s.events(`/threads/${s.thread.id}/stream`);
  t.after(() => stream.close());
  const frame = async (pattern: RegExp) => {
    for (let next = await stream.next(); !pattern.test(sentOf(next) ?? ""); next = await stream.next());
  };
  await frame(/Do these steps one at a time/);
  await s.call("GET", `/v1/threads/${s.thread.id}/conversation`);

  const reply = JSON.parse(fixture[40]!);
  // Two records of more than half of what one read takes, so the reply lies past the first read.
  const long = (i: number) => `${JSON.stringify({ ...reply, uuid: `long-${i}`, message: { ...reply.message, id: `msg-long-${i}`, content: [{ type: "text", text: `Long ${i} ${"x".repeat(maxRecordBytes * 0.6)}` }] } })}\n`;
  await appendFile(s.transcript, long(0) + long(1) + fixture.slice(30, 43).join(""));
  held = reads + 2;
  s.registry.threads.reportSession(node, { sequence: 1, pylon: s.thread.pylonId, time: Date.now(), event: { kind: "session.turn-ended", session: claudeSession } });
  t.mock.timers.tick(1_000);
  await frame(/Long 0 x/);
  assert.equal((await convoRegion(s, "?streaming=1")).replyAt, "", "the first read stopped short of the reply, so no watermark");
  second.resolve();
  await frame(/The subagent reported 1 line/);
  assert.equal((await convoRegion(s, "?streaming=1")).replyAt, String(s.registry.threads.thread(s.thread.id)!.lastReplyAt));
});

test("a Claude worker's page stream sends nothing while its conversation is unchanged, its pings included, though an age in it changed", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.parse("2026-10-27T12:00:00Z") });
  const s = await withClaude(t);
  await writeFile(s.transcript, fixture.slice(0, 22).join(""));
  const stream = s.events(`/threads/${s.thread.id}/stream`);
  t.after(() => stream.close());
  for (let next = await stream.next(); !/Do these steps one at a time/.test(sentOf(next) ?? ""); next = await stream.next());
  for (let pings = 0; pings < 4; pings++) t.mock.timers.tick(15_000);
  assert.match((await convoRegion(s)).inside, /started <time [^>]*data-ago>1 min ago<\/time>/, "a minute on, a render says so");

  await appendFile(s.transcript, fixture.slice(22, 24).join(""));
  // No turn runs, so the event's read is the only change the stream can show.
  s.registry.threads.reportSession(node, { sequence: 1, pylon: s.thread.pylonId, time: Date.now(), event: { kind: "session.turn-ended", session: claudeSession } });
  t.mock.timers.tick(1_000);
  assert.match(sentOf(await stream.next()) ?? "", /<span class="t-name">Write<\/span>/, "the first frame after the pings is the read's, not one for the age");
});

test("two page streams of one Claude worker render each new view once between them", async (t) => {
  const s = await withClaude(t);
  await writeFile(s.transcript, fixture.slice(0, 22).join(""));
  const streams = [s.events(`/threads/${s.thread.id}/stream`), s.events(`/threads/${s.thread.id}/stream`)];
  t.after(() => { for (const stream of streams) stream.close(); });
  const frame = async (stream: (typeof streams)[number], pattern: RegExp) => {
    for (;;) {
      const next = await stream.next();
      if (pattern.test(sentOf(next) ?? "")) return next;
    }
  };
  for (const stream of streams) await frame(stream, /Do these steps one at a time/);
  // Each render reads who sent the prompts it shows, and nothing else here does.
  const senders = s.registry.threads.workerMessageSenders;
  let renders = 0;
  s.registry.threads.workerMessageSenders = (...args) => { renders++; return senders(...args); };
  t.after(() => { s.registry.threads.workerMessageSenders = senders; });
  await appendFile(s.transcript, fixture.slice(22, 24).join(""));
  s.registry.threads.reportSession(node, { sequence: 1, pylon: s.thread.pylonId, time: Date.now(), event: { kind: "session.turn-ended", session: claudeSession } });
  const [a, b] = await Promise.all(streams.map((stream) => frame(stream, /<span class="t-name">Write<\/span>/)));
  assert.deepEqual(a, b);
  assert.equal(renders, 1, "the second stream's frame reuses the first's render");
});

test("a Claude worker's transcript streams to the CLI as its entries whole, then each read's new entries and the turn's start and end", async (t) => {
  const s = await withClaude(t);
  await writeFile(s.transcript, fixture.slice(0, 22).join(""));
  const whole = (await s.call("GET", `/v1/threads/${s.thread.id}/conversation`)).body as WorkerConversation;
  const stream = s.events(`/v1/threads/${s.thread.id}/worker/events`);
  t.after(() => stream.close());
  assert.deepEqual(await stream.next(), { reset: true, session: claudeSession, entries: whole.entries, dropped: 0, working: false });

  let sequence = 0;
  const report = (kind: "session.turn-started" | "session.turn-ended") => s.registry.threads.reportSession(node, { sequence: ++sequence, pylon: s.thread.pylonId, time: Date.now(), event: { kind, session: claudeSession } });
  report("session.turn-started");
  assert.deepEqual(await stream.next(), { reset: false, session: claudeSession, entries: [], dropped: 0, working: true }, "the turn's start");
  await appendFile(s.transcript, fixture.slice(22, 25).join(""));
  const appended: unknown[] = [];
  for (let frame = await stream.next(); ; frame = await stream.next()) {
    assert.deepEqual([frame.reset, frame.working], [false, true]);
    appended.push(...frame.entries);
    if (appended.length > 0) break;
  }
  report("session.turn-ended");
  for (let frame = await stream.next(); frame.working; frame = await stream.next()) appended.push(...frame.entries);
  const after = (await s.call("GET", `/v1/threads/${s.thread.id}/conversation`)).body as WorkerConversation;
  assert.deepEqual([...whole.entries, ...appended], after.entries, "the frames add up to the transcript, each entry once");

  await writeFile(s.transcript, fixture.slice(0, 3).join(""));
  report("session.turn-ended");
  const replaced = await stream.next();
  assert.equal(replaced.reset, true, "a replaced transcript starts over");
  assert.deepEqual(replaced.entries, ((await s.call("GET", `/v1/threads/${s.thread.id}/conversation`)).body as WorkerConversation).entries);

  const harness = await s.call("GET", `/v1/threads/${s.thread.id}/events`);
  assert.equal(harness.status, 409, "a Claude worker has no harness conversation to stream");
  const other = await s.call("GET", `/v1/threads/${(await s.call("POST", "/v1/threads", { project: "acme", title: "Agent" })).body.id}/worker/events`);
  assert.deepEqual(other.status, 409);
  assert.match(other.body.error, /has no Claude worker/);
});
