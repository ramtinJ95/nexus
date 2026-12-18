/**
 * On a shared install the control plane's own agent, the harness, runs no person's work: its one model login is the
 * install's, kept for failure judgments. The harness here is the real one, over pi-ai's openai provider and a credential
 * store of one login, with the provider's base URL moved to a local server that records what arrives.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { judgmentsOnly } from "./harness-policy.ts";
import { openHarnessHost, type HarnessHost, type HarnessHostOptions } from "./harness/host.ts";
import { harnessModels } from "./harness/credentials.ts";
import { peopleOf, pylonAgentsOnly, type People } from "./people.ts";
import { installPolicy } from "./install-policy.ts";
import { harnesses } from "../protocol/harnesses.ts";
import { checkAgent } from "./threads.ts";
import { aliceLogin as alice, bobLogin as bob, callerOfAnswer as answer, project, sharedProject, testApi, seedApi } from "../test-support/api-kit.ts";
import { tailnet } from "../test-support/people.ts";
import type { TailnetCaller } from "../node-base/tailscaled.ts";
import { tempDir } from "../test-support/kit.ts";
import { addThread, seedRegistry, testPr } from "../test-support/registry-kit.ts";
import { openRegistry } from "./registry.ts";
import { arcMigrations } from "./schema.ts";
import { DatabaseSync } from "node:sqlite";
import { chatgptTokenGrant, ownerGrants } from "../protocol/secret-grants.ts";
import { heldSecrets } from "../protocol/observations.ts";
import type { PylonId, ThreadId } from "../foundation/ids.ts";
import { reviewLoop } from "./review.ts";
import { reviewerCaller } from "./agent-protocol.ts";
import { heard } from "./agent-conversation.ts";
import type { CheckRuns } from "./gate.ts";
import type { ChangedFile, PrSnapshot } from "./github.ts";

const shared = peopleOf({ [alice]: "admin", [bob]: "engineer" });

/**
 * The real harness on one login, and every model request it sent, by the marker each one's text carried. `open` opens
 * another host on the same storage. While `hold` is set, the upstream answers nothing, so a turn stays unfinished.
 */
async function recordedHarness(t: Parameters<typeof testApi>[0] & { after(fn: () => unknown): void }) {
  const scratch = await tempDir("pylon-agents-only-", t);
  const arrived: string[] = [];
  const control = { hold: false };
  const upstream = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      arrived.push(/(\w+)-says-hello/.exec(body)?.[1] ?? "?");
      if (control.hold) return;
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "recorded by the test", type: "invalid_request_error" } }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
  const stored = new Map<string, Credential>([["openai", { type: "api_key", key: "sk-THE-INSTALLATIONS-ONE-LOGIN" }]]);
  const store: CredentialStore = {
    read: async (provider) => stored.get(provider),
    list: async () => [...stored].map(([providerId, c]) => ({ providerId, type: c.type })),
    modify: async (provider, fn) => { const next = await fn(stored.get(provider)); if (next !== undefined) stored.set(provider, next); return stored.get(provider); },
    delete: async (provider) => { stored.delete(provider); },
  };
  const models = harnessModels({ store, deviceId: "00000000-0000-4000-8000-000000000000" });
  const real = openaiProvider();
  const moved = (list: readonly unknown[]) => list.map((m) => ({ ...(m as object), baseUrl }));
  models.setProvider({ ...real, baseUrl, getModels: () => moved(real.getModels()) as never, ...(real.getAllModels ? { getAllModels: () => moved(real.getAllModels!()) as never } : {}) });
  const modelId = (await models.getAvailable("openai"))[0]!.id;
  const open = async (more: Partial<Pick<HarnessHostOptions, "threads" | "refuseUnfinishedThreadWork" | "storagePath">> = {}) => {
    const opened = await openHarnessHost({
      storagePath: join(scratch, "harness.sqlite"), models, model: { provider: "openai", modelId }, tailscaled: join(scratch, "none.sock"),
      locator: { awaitRunning: () => Promise.reject(new Error("no pylon in this test")) },
      threads: [], deleted: [], onActivity: () => {}, log: () => {}, ...more,
    });
    t.after(() => opened.close().catch(() => {}));
    return opened;
  };
  const host = await open();
  let flushes = 0;
  /** Sends a judgment through the same harness and upstream so any earlier request would have arrived too. */
  const flush = async (h?: HarnessHost) => {
    const owned = h === undefined ? await open({ storagePath: join(scratch, `flush-${flushes}.sqlite`) }) : h;
    const before = arrived.filter((who) => who === "flush").length;
    const id = await owned.startJudgment();
    await owned.sendJudgment(id, "flush-says-hello", `flush:${++flushes}`);
    await until(() => arrived.filter((who) => who === "flush").length > before);
    if (h === undefined) await owned.close();
  };
  return { host, open, arrived, control, flush };
}

/** The API as main.ts wires it for `people`, over `host`, with project acme and a current image. */
async function install(t: Parameters<typeof testApi>[0], host: HarnessHost, people: People) {
  let caller = answer(tailnet.alice);
  const s = await testApi(t, { ...people.shared ? { people, allowed: new Set(), whois: async () => caller } : {}, harness: people.shared ? judgmentsOnly(host, installPolicy(people)) : host, queue: true, pipeline: true });
  await seedApi(s, people.shared ? sharedProject : project);
  return { ...s, as(c: TailnetCaller) { caller = c; } };
}

const until = async (done: () => boolean) => { for (const deadline = Date.now() + 30_000; Date.now() < deadline && !done();) await new Promise((r) => setTimeout(r, 20)); };

test("a solo install's Nexus agent thread sends its model request from the control plane, which the recorder sees", async (t) => {
  const { host, arrived } = await recordedHarness(t);
  const s = await install(t, host, peopleOf(undefined));
  assert.equal((await s.call("POST", "/v1/threads", { project: "acme", message: "solo-says-hello" })).status, 201);
  await until(() => arrived.includes("solo"));
  assert.ok(arrived.includes("solo"), `the harness's request arrived: ${JSON.stringify(arrived)}`);
});

test("on a shared install two people's thread starts make no model request from the control plane", async (t) => {
  const { host, arrived, flush } = await recordedHarness(t);
  const s = await install(t, host, shared);
  const refusals: { who: string; what: string; status: number; code: string | undefined; message: string }[] = [];
  for (const [who, as] of [["alice", tailnet.alice], ["bob", tailnet.bob]] as const) {
    s.as(answer(as));
    for (const [what, path, body] of [
      ["no agent named", "/v1/threads", { project: "acme", title: `${who}'s` }],
      ["a message brief", "/v1/threads", { project: "acme", message: `${who}-says-hello` }],
      ["a planning thread", "/v1/threads", { project: "acme", message: `${who}-says-hello`, planning: true }],
      ["a queued message brief", "/v1/threads", { project: "acme", message: `${who}-says-hello`, after: ["th-000000000000"] }],
      ["a pipeline item with a message brief", "/v1/items", { project: "acme", message: `${who}-says-hello` }],
    ] as const) {
      const r = await s.call("POST", path, body);
      refusals.push({ who, what, status: r.status, code: r.body.code, message: r.body.error });
    }
    const worker = await s.call("POST", "/v1/threads", { project: "acme", claude: `${who}-says-hello` });
    assert.equal(worker.status, 201, `${who}'s start with Claude Code: ${JSON.stringify(worker.body)}`);
    assert.equal(worker.body.conversationId, null, `${who}'s Claude worker has no harness conversation`);
  }
  for (const r of refusals) {
    assert.equal(r.status, 403, `${r.who}'s ${r.what}: ${r.message}`);
    assert.equal(r.code, "pylon-agents-only", `${r.who}'s ${r.what} names its reason`);
  }
  assert.match(refusals.find((r) => r.what === "no agent named")!.message, /A thread can run Claude Code or Codex there, in its pylon on its owner's own login: name it with agent or claude, as nexus start --agent or nexus start --claude does/);
  assert.match(refusals.find((r) => r.what === "a planning thread")!.message, /^A planning thread runs on the Nexus agent, so it cannot start\./);
  assert.deepEqual(s.registry.threads.storedThreads().map((th) => [th.owner, th.conversationId]), [[alice, null], [bob, null]], "only the two Claude workers started");
  assert.deepEqual(s.registry.queue.queuedThreads(), [], "no Nexus agent thread was queued");
  assert.deepEqual(s.registry.pipeline.items(), [], "no Nexus agent item was added");
  await flush(host);
  await host.close();
  assert.deepEqual(arrived.filter((who) => who !== "flush"), [], "no model request left the control plane");
});

test("a shared install's harness refuses each turn of a thread's conversation and still runs a failure judgment", async (t) => {
  const { host, arrived } = await recordedHarness(t);
  const harness = judgmentsOnly(host, installPolicy(shared));
  for (const [what, turn] of [
    ["startThread", () => harness.startThread({ threadId: "th-alice", pylonId: "pylon-th-alice" as PylonId })],
    ["send", () => harness.send("th-alice", "alice-says-hello", "m-alice", "followUp")],
    ["retry", () => harness.retry("th-alice")],
  ] as const) await assert.rejects(turn(), { code: "pylon-agents-only" }, what);
  const judgment = await harness.startJudgment();
  await harness.sendJudgment(judgment, "judge-says-hello", "judgment:1");
  await until(() => arrived.includes("judge"));
  assert.deepEqual([...new Set(arrived)], ["judge"], "only the judgment's request arrived");
});

test("a shared install's harness does not open while a thread's turn from before is unfinished, so nothing resumes it", async (t) => {
  const { host, open, arrived, control, flush } = await recordedHarness(t);
  const conversationId = await host.startThread({ threadId: "th-alice", pylonId: "pylon-th-alice" as PylonId });
  control.hold = true;
  await host.send("th-alice", "alice-says-hello", "m-alice", "followUp");
  await until(() => arrived.includes("alice"));
  await host.close();
  control.hold = false;
  const threads = [{ threadId: "th-alice", conversationId, agentTurnRunning: true }];
  await assert.rejects(open({ threads, refuseUnfinishedThreadWork: true }), { message: /^the harness holds unfinished work of th-alice, which a shared install would resume on its one model login\. Start the control plane once without people/ });
  await flush();
  assert.deepEqual(arrived.filter((who) => who !== "flush"), ["alice"], "the shared open resumed nothing");
  const solo = await open({ threads });
  await until(() => arrived.filter((who) => who !== "flush").length > 1);
  await solo.close();
  assert.deepEqual(arrived.filter((who) => who !== "flush"), ["alice", "alice"], "a solo open resumes the same turn, which the shared one held back");
});

test("a shared install's harness opens over an unfinished failure judgment and resumes it", async (t) => {
  const { host, open, arrived, control } = await recordedHarness(t);
  const judgment = await host.startJudgment();
  control.hold = true;
  await host.sendJudgment(judgment, "judge-says-hello", "judgment:1");
  await until(() => arrived.includes("judge"));
  await host.close();
  control.hold = false;
  await open({ refuseUnfinishedThreadWork: true });
  await until(() => arrived.length > 1);
  assert.deepEqual(arrived, ["judge", "judge"], "the judgment's turn resumed");
});

test("a shared pylon booted before mp-16 with the harness's ChatGPT grant loses it, so its wake waits on no secret its probe is never handed", async (t) => {
  const path = join(await tempDir("pylon-agents-only-registry-", t), "registry.db");
  const before = openRegistry(path);
  seedRegistry(before);
  const secrets = [ownerGrants.claude, ownerGrants.github, chatgptTokenGrant];
  const shared = addThread(before, { boot: { network: { allowedHosts: ["api.openai.com"], secrets } }, workerPrompt: "fix it" });
  const solo = addThread(before, { boot: { network: { allowedHosts: ["api.openai.com"], secrets: [chatgptTokenGrant] } } });
  before.close();
  // The registry as a control plane before this slice left it: its migration and those after it not yet applied.
  const db = new DatabaseSync(path);
  db.exec(`ALTER TABLE pylons DROP COLUMN booted_at; ALTER TABLE thread_archives DROP COLUMN handback; ALTER TABLE workers DROP COLUMN handback_fence; ALTER TABLE workers DROP COLUMN handback_until; ALTER TABLE workers DROP COLUMN handoff; DROP INDEX workers_starting; ALTER TABLE workers RENAME TO claude_workers;
    ALTER TABLE worker_transcripts RENAME TO claude_transcripts; ALTER TABLE worker_entries RENAME TO claude_entries;
    ALTER TABLE worker_messages RENAME TO claude_messages; ALTER TABLE worker_senders RENAME TO claude_senders;
    UPDATE arc_schema SET version = ${arcMigrations.findIndex((sql) => sql.includes("NEXUS_CHATGPT_TOKEN"))}`);
  db.close();
  const after = openRegistry(path);
  t.after(() => after.close());
  const held = (id: PylonId) => after.threads.pylon(id)!.boot.network.secrets.filter((s) => heldSecrets.includes(s.name)).map((s) => s.name);
  assert.deepEqual(held(shared.pylonId), [], "the shared pylon's boot asks for no held secret, so a probe after a restart wakes it");
  assert.deepEqual(after.threads.pylon(shared.pylonId)!.boot.network.secrets, [ownerGrants.claude, ownerGrants.github], "its owner's own logins stay");
  assert.deepEqual(held(solo.pylonId), [chatgptTokenGrant.name], "a solo install's pylon keeps the grant its probe is still handed");
});

test("a review alice starts on a shared install runs one reviewer thread she owns, on her Claude login, and makes no model request from the control plane", async (t) => {
  const { host, arrived, flush } = await recordedHarness(t);
  const s = await install(t, host, shared);
  s.as(answer(tailnet.alice));
  const started = await s.call("POST", "/v1/threads", { project: "acme", claude: "alice-says-hello" });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const builder = started.body.id as ThreadId;
  const pr = testPr({ repo: "acme/repo", number: 7, title: "Add the cache" });
  s.registry.prWatches.savePrWatch(builder, { links: [{ pr, seen: [], failed: false }], commentWakes: 0, pending: null, error: null });
  const snapshot: PrSnapshot = { pr, detail: { head: "1".repeat(40), branch: "feature", base: "main", body: "Adds a cache.", mergeCommit: null }, failures: [], comments: [] };
  const files: ChangedFile[] = [{ path: "src/cache.ts", previous: null, patch: "@@ -0,0 +1 @@\n+export {};" }];
  const delivered: ThreadId[] = [];
  const noRun: CheckRuns = { start: async () => ({ refused: "no check in this test", room: false }), step: () => ({ kind: "void" }), result: () => null, discard: () => {} };
  const loop = reviewLoop({
    registry: s.registry, harnessModel: "gpt-6-astra", policy: installPolicy(shared), lands: null, startThread: s.startThread,
    github: { find: async () => [7], poll: async () => structuredClone(snapshot), files: async () => files, change: async () => files, behind: async () => false, has: async () => false, label: async () => ({ kind: "labelled" }) },
    inbox: async (target) => { delivered.push(target.id); return "delivered"; },
    agentState: async (target, since) => ({ ...heard(target, s.registry.threads.workerEntries(target.id), since), replies: [], failure: null }),
    personWrote: async () => false, brief: async () => null, runs: () => ({ checks: noRun, live: noRun }),
    release: { self: undefined, repo: "ramtinJ95/nexus", branch: "main" }, wake: () => {}, log: () => {},
  });
  t.after(() => loop.close());
  await loop.start(builder, { land: null });
  await loop.poll();
  const review = s.registry.reviews.review(builder)!;
  const reviewer = s.registry.threads.thread(review.reviewer);
  assert.deepEqual([reviewer?.owner, reviewer?.startedBy, reviewer?.conversationId, s.registry.threads.agent(reviewer!).kind], [alice, reviewerCaller, null, "claude"], "the reviewer is a Claude worker alice owns");
  assert.equal(review.second, undefined, "no second reviewer");
  assert.deepEqual(s.pylonSecrets.filter(([pylon, name]) => pylon === reviewer!.pylonId && name === ownerGrants.claude.name).map(([, , value]) => value), [`sk-ant-oat01-${alice}-made-up`], "its pylon was handed alice's Claude login");
  assert.deepEqual(delivered, [], "its first request is its first prompt");
  await flush(host);
  await host.close();
  assert.deepEqual(arrived.filter((who) => who !== "flush"), [], "no model request left the control plane");
});

test("shared-install refusal advice derives its agent list from policy.workerAllowed over harness definitions", () => {
  const sharedPolicy = installPolicy(shared);
  assert.match(pylonAgentsOnly("Cannot start", sharedPolicy).message, /A thread can run Claude Code or Codex there/);
  assert.throws(() => checkAgent("pi", harnesses, sharedPolicy), /Start a Claude Code or Codex worker instead/);

  const claudeOnly = { ...harnesses, codex: { ...harnesses.codex, shared: false } };
  assert.match(pylonAgentsOnly("Cannot start", sharedPolicy, claudeOnly).message, /The one agent a thread can run there is Claude Code/);
  assert.throws(() => checkAgent("pi", claudeOnly, sharedPolicy), /Start a Claude Code worker instead/);
  assert.throws(() => checkAgent("codex", claudeOnly, sharedPolicy), /Start a Claude Code worker instead/);

  const withPi = { ...harnesses, pi: { ...harnesses.pi, shared: true } };
  assert.match(pylonAgentsOnly("Cannot start", sharedPolicy, withPi).message, /A thread can run Claude Code, pi or Codex there/);
  assert.throws(() => checkAgent("antigravity", withPi, sharedPolicy), /Start a Claude Code, pi or Codex worker instead/);
});
