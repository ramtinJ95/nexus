/**
 * docs/multiplayer-plan.md's mp-19 on the boot path: the config files a person synced reach their own pylons only,
 * fixed when each starts, and never a template, which every person's pylons share.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { image, node, observeNode, sharedProject, testApi, seedApi } from "../test-support/api-kit.ts";
import { tailnet, type WhoisAnswer } from "../test-support/people.ts";
import { parseWhois } from "../node-base/tailscaled.ts";
import { bootHooks } from "../backends/pylon-boot.ts";
import type { ImageId, ItemId, Person, ProjectId, PylonId, ThreadId } from "../ids.ts";
import { operator, peopleOf } from "./people.ts";
import { pylonLive, seatOf } from "./live.ts";
import { ProbeHttpError } from "../protocol/http.ts";
import { tempDir, testObservation, until } from "../test-support/kit.ts";
import type { BundleId } from "../ids.ts";
import { setupStore } from "./setups.ts";
import { refusedRetryMs } from "./queue.ts";

const alice = tailnet.alice.UserProfile!.LoginName as Person;
const bob = tailnet.bob.UserProfile!.LoginName as Person;
const people = peopleOf({ [alice]: "admin", [bob]: "engineer" });
const line = "alice-wrote-this-0001";
const sync = { files: [{ path: ".claude/CLAUDE.md", content: `${line}\n` }, { path: ".claude/rules/style.md", content: "short sentences\n" }], leftOut: [], bundle: null };

async function shared(t: Parameters<typeof testApi>[0]) {
  let caller: WhoisAnswer = tailnet.alice;
  const s = await testApi(t, { people, allowed: new Set(), whois: async () => ({ id: caller.Node.StableID, ...parseWhois(caller).identity }) });
  await seedApi(s, sharedProject);
  const start = async (who: WhoisAnswer) => {
    caller = who;
    const started = await s.call("POST", "/v1/threads", { project: "acme", title: `${who.UserProfile!.DisplayName}'s work`, claude: "work on it" });
    assert.equal(started.status, 201, JSON.stringify(started.body));
    return { id: started.body.id as string, pylonId: started.body.pylonId as PylonId };
  };
  /** Everything the pylon is sent at a boot: its boot inputs, its overlay and its hooks. */
  const sent = (pylonId: PylonId) => {
    const pylon = s.registry.threads.pylon(pylonId)!;
    return { boot: pylon.boot, overlay: pylon.live.overlay, hooks: bootHooks(pylon.boot), text: JSON.stringify([pylon.boot, pylon.live, bootHooks(pylon.boot)]) };
  };
  return { ...s, start, sent, as(who: WhoisAnswer) { caller = who; } };
}

test("bob's pylon never receives alice's files, and hers boots with them staged and a hook that applies them", async (t) => {
  const s = await shared(t);
  assert.equal((await s.call("PUT", "/v1/own/setup", sync)).status, 200);
  const hers = s.sent((await s.start(tailnet.alice)).pylonId);
  const his = s.sent((await s.start(tailnet.bob)).pylonId);

  assert.deepEqual(hers.boot.ownerSetup, { person: alice, files: sync.files });
  assert.deepEqual(hers.overlay.filter((f) => f.path.startsWith("/home/user/.nexus/own/")).map((f) => [f.path, f.content]), [
    ["/home/user/.nexus/own/files/.claude/CLAUDE.md", `${line}\n`],
    ["/home/user/.nexus/own/files/.claude/rules/style.md", "short sentences\n"],
  ]);
  assert.equal(hers.hooks.filter((hook) => hook.includes("own setup: applied")).length, 1);

  assert.equal(his.boot.ownerSetup, undefined);
  assert.ok(!his.text.includes(line) && !his.text.includes(".nexus/own"), "nothing bob's pylon is sent holds alice's files or the hook");
  const started = await s.start(tailnet.alice);
  assert.equal(s.registry.threads.claudeWorker(started.id as ThreadId)?.prompt, "work on it", "a shared install does not prefix Claude prompts with /poteto-mode");
});

test("a pylon keeps the files of its start for life, as the loop renders its overlay again", async (t) => {
  const s = await shared(t);
  await s.call("PUT", "/v1/own/setup", sync);
  const { pylonId } = await s.start(tailnet.alice);
  await s.call("PUT", "/v1/own/setup", { files: [{ path: ".claude/CLAUDE.md", content: "a later sync\n" }], leftOut: [], bundle: null });
  const pylon = s.registry.threads.pylon(pylonId)!;
  const again = pylonLive(pylon, s.registry.projects.project("acme" as ProjectId)!, [], seatOf(pylon.live), undefined);
  assert.deepEqual(again.overlay, pylon.live.overlay, "the loop's render matches the start's, so it sends the pylon nothing new");
  assert.ok(JSON.stringify(again).includes(line) && !JSON.stringify(again).includes("a later sync"));
});

test("a template is built without anyone's files, so bob's start waits on the template alice's start asked for", async (t) => {
  const s = await shared(t);
  await s.call("PUT", "/v1/own/setup", sync);
  s.remoteReads(async () => ({ commit: "a".repeat(40), setupBlob: "b".repeat(40) }));
  await s.start(tailnet.alice);
  const [template] = s.registry.images.templates("acme" as ProjectId);
  assert.ok(template !== undefined && template.state === "building", "alice's start asked for a template build");
  assert.ok(!JSON.stringify(template).includes(line) && !JSON.stringify(template).includes(".nexus/own"), "the build carries none of her files");
  const bobs = await s.start(tailnet.bob);
  const setup = s.registry.threads.thread(bobs.id as ThreadId)!.setup;
  assert.equal(setup !== undefined && "building" in setup ? setup.building : undefined, template.id);
});

test("a check the control plane starts for alice boots with her files", async (t) => {
  const s = await shared(t);
  await s.call("PUT", "/v1/own/setup", sync);
  const check = await s.startThread({ request: { project: "acme", title: "Check" }, caller: "control-plane", owner: alice, role: "check" });
  assert.deepEqual(s.sent(check.pylonId).boot.ownerSetup?.files, sync.files);
});

const bundle = {
  plugins: [{ id: "hello@alice-tools", version: "1.0.0" }],
  skills: {},
  files: [{ path: "plugins/alice-tools/hello/.claude-plugin/plugin.json", content: `{"name": "hello", "description": "${line}"}\n` }],
};

/** Alice's bundle, put and then named by a sync of no files. */
async function syncBundle(s: Awaited<ReturnType<typeof shared>>) {
  s.as(tailnet.alice);
  const put = await s.call("PUT", "/v1/own/setup/bundle", bundle);
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const ref = { id: put.body.id, plugins: [{ id: "hello@alice-tools", version: "1.0.0" }], skills: {}, leftOut: [] };
  assert.equal((await s.call("PUT", "/v1/own/setup", { files: [], leftOut: [], bundle: ref })).status, 200);
  return put.body.id as string;
}

test("alice's start puts her bundle on the pylon's node before the pylon exists, and bob's pylon never names it", async (t) => {
  const s = await shared(t);
  const id = await syncBundle(s);
  const hers = s.sent((await s.start(tailnet.alice)).pylonId);
  assert.equal(s.bundles.length, 1);
  const [put] = s.bundles;
  assert.equal(put!.manifest.id, id);
  assert.equal(put!.manifest.sha256, createHash("sha256").update(put!.archive).digest("hex"), "the manifest names the archive it travels with");
  assert.deepEqual(JSON.parse(gunzipSync(put!.archive).toString("utf8")), bundle);
  assert.deepEqual(hers.boot.ownerSetup, { person: alice, files: [], bundle: { id, sha256: put!.manifest.sha256 } }, "a bundle and no files is a setup");

  const his = s.sent((await s.start(tailnet.bob)).pylonId);
  assert.equal(his.boot.ownerSetup, undefined);
  assert.equal(s.bundles.length, 1, "bob's start put nothing");
  assert.ok(!his.text.includes(id) && !his.text.includes(".nexus/own"), "nothing bob's pylon is sent names alice's bundle or the hook");
});

test("a start whose bundle the node does not take is refused, naming the bundle and the node, and a probe too old to take one says so", async (t) => {
  const s = await shared(t);
  const id = await syncBundle(s);
  s.putBundle(async () => { throw new ProbeHttpError("node-1: PUT /v1/bundles/x: HTTP 503: the disk is full", 503); });
  const full = await s.call("POST", "/v1/threads", { project: "acme", title: "work", claude: "work on it" });
  assert.equal(full.status, 409);
  assert.match(full.body.error, new RegExp(`^bundle ${id} of ${alice}, the plugins and skills their pylon boots with, could not be put on rj-firebat: .*the disk is full$`));
  s.putBundle(async () => { throw new ProbeHttpError("node-1: PUT /v1/bundles/x: HTTP 404: no route", 404); });
  const old = await s.call("POST", "/v1/threads", { project: "acme", title: "work", claude: "work on it" });
  assert.equal(old.status, 409);
  assert.equal(old.body.code, "probe-too-old");
  assert.match(old.body.error, new RegExp(`rj-firebat.s probe cannot take bundle ${id} of ${alice}`));
  assert.equal(s.registry.threads.threads().length, 0, "no thread was started");
});

test("a start waits for a bundle drop in flight on its node, then holds the node's bundles from its put until its pylon is saved", async (t) => {
  const s = await shared(t);
  await syncBundle(s);
  const drop = s.registry.bundles.drop(node)!;
  const order: string[] = [];
  s.putBundle(async () => {
    order.push("put");
    assert.equal(s.registry.bundles.drop(node), null, "no drop while the start holds the node");
  });
  const started = s.start(tailnet.alice).then(() => { order.push("saved"); });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(order.length, 0, "the start waits for the drop");
  order.push("the drop returns");
  drop();
  await started;
  assert.deepEqual(order, ["the drop returns", "put", "saved"]);
  const next = s.registry.bundles.drop(node);
  assert.notEqual(next, null, "the saved start let go");
  next!();
});

test("a start whose bundle put fails lets go of its node's bundles", async (t) => {
  const s = await shared(t);
  await syncBundle(s);
  s.putBundle(async () => { throw new ProbeHttpError("node-1: PUT /v1/bundles/x: HTTP 503: the disk is full", 503); });
  assert.equal((await s.call("POST", "/v1/threads", { project: "acme", title: "work", claude: "work on it" })).status, 409);
  const drop = s.registry.bundles.drop(node);
  assert.notEqual(drop, null);
  drop!();
});

/** The node online, its snapshot as a shared install's test starts with, listing `artifacts` beside the image. */
function listing(s: Awaited<ReturnType<typeof shared>>, artifacts: readonly string[]) {
  const observation = testObservation(node, { artifacts: [image.id as ImageId, ...artifacts as BundleId[]], grants: { secrets: ["STRIPE_KEY", "NEXUS_CHATGPT_TOKEN"], gitSsh: true } });
  s.registry.threads.apply({ record: "node", node, state: "online", capacity: observation.capacity });
  s.registry.threads.ingested(observation, []);
}

test("a start on a node that lists alice's bundle and runs a pylon naming it sends no second copy and reads no archive, and one after those pylons are deleted puts it again", async (t) => {
  const s = await shared(t);
  const id = await syncBundle(s);
  let archiveReads = 0;
  const bundleArchive = s.setups.bundleArchive.bind(s.setups);
  s.setups.bundleArchive = (person, bundle) => { archiveReads++; return bundleArchive(person, bundle); };

  const first = await s.start(tailnet.alice);
  assert.deepEqual([s.bundles.length, archiveReads], [1, 1]);
  const second = await s.start(tailnet.alice);
  assert.equal(s.bundles.length, 2, "the node's last snapshot does not list the bundle yet, so it is put again");

  listing(s, [id]);
  const third = await s.start(tailnet.alice);
  assert.deepEqual([s.bundles.length, archiveReads], [2, 2], "the node lists it and a pylon there names it, so nothing is read or sent");
  assert.deepEqual(s.sent(third.pylonId).boot.ownerSetup?.bundle, s.sent(first.pylonId).boot.ownerSetup?.bundle);

  for (const started of [first, second, third]) s.registry.threads.setThreadStatus(started.id as ThreadId, "deleted");
  await s.start(tailnet.alice);
  assert.equal(s.bundles.length, 3, "no pylon names it now, so a drop may have taken it and the start puts it again");
});

test("a start puts its owner's bundle, reads its setup at both refs and hands its owner's values side by side, before the conversation", async (t) => {
  const s = await shared(t);
  await syncBundle(s);
  const begun = new Set<string>();
  const gate = Promise.withResolvers<void>();
  s.putBundle(async (manifest, archive) => { begun.add("put"); await gate.promise; s.bundles.push({ manifest, archive }); });
  s.remoteReads(async (_project, ref) => { begun.add("branch" in ref ? `read ${ref.branch}` : "read commit"); await gate.promise; return { commit: "a".repeat(40), setupBlob: "b".repeat(40) }; });
  s.holdPylonSecrets(async () => { begun.add("hand"); await gate.promise; });
  s.as(tailnet.alice);
  const started = s.call("POST", "/v1/threads", { project: "acme", title: "work", claude: "work on it", branch: "feature" });
  await until("every step has begun", () => begun.size === 4, 5_000);
  assert.deepEqual([...begun].sort(), ["hand", "put", "read feature", "read main"]);
  gate.resolve();
  const answer = await started;
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
  assert.equal(s.bundles.length, 1);
});

test("a start whose bundle put fails after its handoff began is refused only once the probe forgot the values the handoff sent", async (t) => {
  const s = await shared(t);
  await syncBundle(s);
  const handing = Promise.withResolvers<void>();
  let refusedPut = false;
  s.holdPylonSecrets(() => handing.promise);
  s.putBundle(async () => { refusedPut = true; throw new ProbeHttpError("node-1: PUT /v1/bundles/x: HTTP 503: the disk is full", 503); });
  s.as(tailnet.alice);
  let answered = false;
  const started = s.call("POST", "/v1/threads", { project: "acme", title: "work", claude: "work on it" }).then((answer) => { answered = true; return answer; });
  await until("the put is refused", () => refusedPut, 5_000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual([answered, s.droppedSecrets], [false, []], "the handoff is still in flight, so nothing is forgotten before it lands, and the start waits");
  handing.resolve();
  assert.equal((await started).status, 409);
  assert.deepEqual([...new Set(s.pylonSecrets.map(([pylonId]) => pylonId))], s.droppedSecrets, "the refused start's pylon's values are forgotten before the refusal");
  assert.equal(s.registry.threads.threads().length, 0);
});

test("a start whose bundle a sync dropped meanwhile is refused, naming the bundle and saying to start again", async (t) => {
  const s = await shared(t);
  const id = await syncBundle(s);
  s.setups.bundleArchive = async () => null;
  s.as(tailnet.alice);
  const refused = await s.call("POST", "/v1/threads", { project: "acme", title: "work", claude: "work on it" });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, new RegExp(`^bundle ${id} of ${alice}, .* is no longer kept by Nexus, as ${alice} synced another setup meanwhile. Start again`));
  assert.equal(s.bundles.length, 0);
});

test("a start on a node gone offline puts alice's bundle though its last snapshot listed it, since the node may have lost it meanwhile", async (t) => {
  const s = await shared(t);
  const id = await syncBundle(s);
  await s.start(tailnet.alice);
  listing(s, [id]);
  await s.start(tailnet.alice);
  assert.equal(s.bundles.length, 1, "online, listing it, with a pylon naming it: no second copy");
  s.registry.nodes.markOffline(node);
  assert.deepEqual(s.registry.nodes.node(node)?.observation?.artifacts.includes(id as BundleId), true, "the offline node keeps its stale snapshot");
  await s.start(tailnet.alice);
  assert.equal(s.bundles.length, 2, "the put goes to the probe, which answers for the node as it is now");
});

test("on a solo install, operator's synced files, bundle and Claude prefix reach the pylon's boot and first prompt", async (t) => {
  const s = await testApi(t);
  await seedApi(s);
  observeNode(s, node, { total: 64, committed: 0 });
  const put = await s.call("PUT", "/v1/own/setup/bundle", bundle);
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const ref = { id: put.body.id, plugins: [{ id: "hello@alice-tools", version: "1.0.0" }], skills: {}, leftOut: [] };
  const synced = await s.call("PUT", "/v1/own/setup", { ...sync, bundle: ref, promptPrefix: { "claude-code": "/work-mode" } });
  assert.equal(synced.status, 200, JSON.stringify(synced.body));

  const started = await s.call("POST", "/v1/threads", { project: "acme", title: "Solo work", claude: "fix the bug" });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  assert.equal(s.bundles.length, 1, "the start put operator's bundle on the node");
  const [delivered] = s.bundles;
  assert.equal(delivered!.manifest.id, put.body.id);
  assert.equal(delivered!.manifest.sha256, createHash("sha256").update(delivered!.archive).digest("hex"));
  assert.deepEqual(JSON.parse(gunzipSync(delivered!.archive).toString("utf8")), bundle);

  const pylon = s.registry.threads.pylon(started.body.pylonId as PylonId)!;
  assert.deepEqual(pylon.boot.ownerSetup, {
    person: "operator",
    files: sync.files,
    bundle: { id: put.body.id, sha256: delivered!.manifest.sha256 },
  });
  assert.deepEqual(pylon.live.overlay.filter((f) => f.path.startsWith("/home/user/.nexus/own/")).map((f) => [f.path, f.content]), [
    ["/home/user/.nexus/own/files/.claude/CLAUDE.md", `${line}\n`],
    ["/home/user/.nexus/own/files/.claude/rules/style.md", "short sentences\n"],
  ]);
  const hooks = bootHooks(pylon.boot);
  assert.ok(hooks.some((h) => h.includes("own setup: kept")), "keeps image settings before dotfiles pull");
  assert.ok(hooks.some((h) => h.includes("own setup: unpacked bundle")), "boot hook unpacks the bundle");
  assert.equal(s.registry.threads.claudeWorker(started.body.id as ThreadId)?.prompt, "/work-mode fix the bug");

  const reviewer = await s.startThread({ request: { project: "acme", title: "Review #1", claude: "Review PR" }, caller: "nexus-review", owner: operator, role: "reviewer" });
  assert.equal(s.registry.threads.claudeWorker(reviewer.id)?.prompt, "Review PR", "a reviewer prompt gets no prefix");
});

test("on a shared install, a person's configured Claude prefix applies only to their own threads", async (t) => {
  const s = await shared(t);
  s.as(tailnet.alice);
  assert.equal((await s.call("PUT", "/v1/own/setup", { files: [], leftOut: [], bundle: null, promptPrefix: { "claude-code": "/work-mode" } })).status, 200);
  const hers = await s.start(tailnet.alice);
  const his = await s.start(tailnet.bob);
  assert.equal(s.registry.threads.claudeWorker(hers.id as ThreadId)?.prompt, "/work-mode work on it");
  assert.equal(s.registry.threads.claudeWorker(his.id as ThreadId)?.prompt, "work on it");
});

test("a files-only sync on a solo install refuses a probe without ownerGrants or initialLaunch with probe-too-old, while a start with no synced files still works", async (t) => {
  const s = await testApi(t);
  await seedApi(s);
  observeNode(s, node, { total: 64, committed: 0 });
  const { ownerGrants: _, ...mainProbe } = s.registry.nodes.node(node)!.observation!;
  s.registry.threads.ingested(mainProbe, []);

  const empty = await s.call("POST", "/v1/threads", { project: "acme", title: "Nothing synced", claude: "work" });
  assert.equal(empty.status, 201, "a start with nothing synced keeps working against an old probe");

  assert.equal((await s.call("PUT", "/v1/own/setup", { files: [], leftOut: [], bundle: null, promptPrefix: { "claude-code": "/work-mode" } })).status, 200);
  const prefixOnly = await s.call("POST", "/v1/threads", { project: "acme", title: "Prefix only", claude: "work" });
  assert.equal(prefixOnly.status, 201, "a prefix-only sync sends no files to the probe and keeps working");

  assert.equal((await s.call("PUT", "/v1/own/setup", sync)).status, 200);
  const beforeCount = s.registry.threads.threads().length;
  const refused = await s.call("POST", "/v1/threads", { project: "acme", title: "Files only", claude: "work" });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, "probe-too-old");
  assert.match(refused.body.error, /cannot apply operator's synced setup files/);
  assert.equal(s.registry.threads.threads().length, beforeCount, "the refused start created no thread");

  const autoRefused = await s.call("POST", "/v1/threads", { project: "acme", title: "Files auto", claude: "work", node: "auto" });
  assert.equal(autoRefused.status, 409, JSON.stringify(autoRefused.body));
  assert.match(autoRefused.body.error, /cannot apply synced setup files/);

  // A probe from multiplayer between #713 and #736 reports ownerGrants without initialLaunch and is refused too.
  observeNode(s, node, { total: 64, committed: 0 });
  const { initialLaunch: _il, ...betweenProbe } = s.registry.nodes.node(node)!.observation!;
  s.registry.threads.ingested(betweenProbe, []);
  const betweenRefused = await s.call("POST", "/v1/threads", { project: "acme", title: "Files between", claude: "work" });
  assert.equal(betweenRefused.status, 409, JSON.stringify(betweenRefused.body));
  assert.equal(betweenRefused.body.code, "probe-too-old");
  const betweenAuto = await s.call("POST", "/v1/threads", { project: "acme", title: "Files between auto", claude: "work", node: "auto" });
  assert.equal(betweenAuto.status, 409, JSON.stringify(betweenAuto.body));
  assert.match(betweenAuto.body.error, /cannot apply synced setup files/);

  observeNode(s, node, { total: 64, committed: 0 });
  const upgraded = await s.call("POST", "/v1/threads", { project: "acme", title: "Upgraded probe", claude: "work" });
  assert.equal(upgraded.status, 201, JSON.stringify(upgraded.body));
});

test("queued thread and pipeline item HTTP admission check the owner's configured Claude prefix", async (t) => {
  const s = await testApi(t, { pipeline: true });
  await seedApi(s);
  assert.equal((await s.call("PATCH", "/v1/projects/acme", { pipeline: { autoStart: true } })).status, 200);
  const first = await s.call("POST", "/v1/threads", { project: "acme", title: "First", claude: "work" });
  assert.equal(first.status, 201);
  assert.equal((await s.call("PUT", "/v1/own/setup", { files: [], leftOut: [], bundle: null, promptPrefix: { "claude-code": "/work-mode" } })).status, 200);

  const atLimit = "b".repeat(16_384);
  const queued = await s.call("POST", "/v1/threads", { project: "acme", title: "Queued over", after: [first.body.id], claude: atLimit });
  assert.equal(queued.status, 400, JSON.stringify(queued.body));
  assert.equal(queued.body.code, "too-long");
  assert.match(queued.body.error, /Claude prompt including \/work-mode exceeds 16384 characters/);

  const item = await s.call("POST", "/v1/items", { project: "acme", title: "Item over", claude: atLimit });
  assert.equal(item.status, 400, JSON.stringify(item.body));
  assert.equal(item.body.code, "too-long");
  assert.match(item.body.error, /Claude prompt including \/work-mode exceeds 16384 characters/);
});

test("a pipeline item refused for Claude prompt length before queuing is held instead of retrying every pass, and starts once the prefix is cleared or the brief shortened", async (t) => {
  const dir = await tempDir("nexus-setup-b-", t);
  const inner = setupStore(dir);
  let storedReads = 0;
  const setups = {
    ...inner,
    stored: async (person: Person) => { storedReads++; return inner.stored(person); },
  };
  const s = await testApi(t, { pipeline: true, setups });
  await seedApi(s);
  assert.equal((await s.call("PATCH", "/v1/projects/acme", { pipeline: { autoStart: false } })).status, 200);

  const atLimit = "b".repeat(16_384);
  const added = await s.call("POST", "/v1/items", { project: "acme", title: "Over after prefix", claude: atLimit });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const itemId = added.body.id as ItemId;

  assert.equal((await s.call("PUT", "/v1/own/setup", { files: [], leftOut: [], bundle: null, promptPrefix: { "claude-code": "/work-mode" } })).status, 200);
  const approved = await s.call("POST", `/v1/items/${itemId}/approve`, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.thread, null);
  assert.deepEqual(approved.body.phase, { kind: "held", why: "was not queued: Claude prompt including /work-mode exceeds 16384 characters" });

  const shown = await s.call("GET", `/v1/items/${itemId}`);
  assert.equal(shown.status, 200);
  assert.equal(shown.body.thread, null);
  assert.deepEqual(shown.body.phase, { kind: "held", why: "was not queued: Claude prompt including /work-mode exceeds 16384 characters" });
  assert.deepEqual(s.registry.queue.queuedThreads(), []);

  storedReads = 0;
  await s.pipeline!.poll();
  await s.pipeline!.poll();
  assert.equal(storedReads, 0, "a held item is not retried on every pass");

  // Clearing the prefix lets the item queue and start once the retry wait elapses.
  assert.equal((await s.call("PUT", "/v1/own/setup", { files: [], leftOut: [], bundle: null, promptPrefix: null })).status, 200);
  const stored = s.registry.pipeline.item(itemId)!;
  s.registry.pipeline.saveItem({ ...stored, refused: { at: Date.now() - refusedRetryMs } });
  await s.pipeline!.poll();
  await s.queue!.poll();
  const started = await s.call("GET", `/v1/items/${itemId}`);
  assert.equal(started.status, 200);
  assert.equal(started.body.phase.kind, "building", JSON.stringify(started.body));
  assert.ok(started.body.thread !== null);
  assert.equal(s.registry.threads.claudeWorker(started.body.thread as ThreadId)?.prompt, atLimit);

  // Shortening the brief also lets a held item start under the configured prefix.
  const second = await s.call("POST", "/v1/items", { project: "acme", title: "Shortened later", claude: atLimit });
  assert.equal(second.status, 201);
  const secondId = second.body.id as ItemId;
  assert.equal((await s.call("PUT", "/v1/own/setup", { files: [], leftOut: [], bundle: null, promptPrefix: { "claude-code": "/work-mode" } })).status, 200);
  const secondApproved = await s.call("POST", `/v1/items/${secondId}/approve`, {});
  assert.equal(secondApproved.status, 200);
  assert.equal(secondApproved.body.phase.kind, "held");
  const shorter = "short brief";
  const secondRecord = s.registry.pipeline.item(secondId)!;
  s.registry.pipeline.saveItem({ ...secondRecord, request: { ...secondRecord.request, claude: shorter }, refused: { at: Date.now() - refusedRetryMs } });
  await s.pipeline!.poll();
  await s.queue!.poll();
  const secondStarted = await s.call("GET", `/v1/items/${secondId}`);
  assert.equal(secondStarted.body.phase.kind, "building", JSON.stringify(secondStarted.body));
  assert.equal(s.registry.threads.claudeWorker(secondStarted.body.thread as ThreadId)?.prompt, `/work-mode ${shorter}`);
});

test("a pipeline item cancelled while its owner's prefix read is in flight is neither queued nor started", async (t) => {
  const dir = await tempDir("nexus-setup-c-", t);
  const inner = setupStore(dir);
  let gate: { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | null = null;
  const setups = {
    ...inner,
    stored: async (person: Person) => {
      if (gate !== null) {
        const current = gate;
        gate = null;
        current.entered.resolve();
        await current.release.promise;
      }
      return inner.stored(person);
    },
  };
  const s = await testApi(t, { pipeline: true, setups });
  await seedApi(s);
  assert.equal((await s.call("PATCH", "/v1/projects/acme", { pipeline: { autoStart: false } })).status, 200);

  const added = await s.call("POST", "/v1/items", { project: "acme", title: "Cancel during read", claude: "build it" });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const itemId = added.body.id as ItemId;

  const readGate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
  t.after(() => readGate.release.resolve());
  gate = readGate;
  const approving = s.call("POST", `/v1/items/${itemId}/approve`, {});
  await readGate.entered.promise;

  const cancelled = await s.call("POST", `/v1/items/${itemId}/cancel`, {});
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.phase.kind, "cancelled");

  readGate.release.resolve();
  await approving;
  await s.pipeline!.poll();
  await s.queue!.poll();

  const shown = await s.call("GET", `/v1/items/${itemId}`);
  assert.equal(shown.status, 200);
  assert.equal(shown.body.phase.kind, "cancelled", JSON.stringify(shown.body));
  assert.equal(shown.body.thread, null);
  assert.deepEqual(s.registry.queue.queuedThreads(), [], "nothing was queued");
  assert.deepEqual(s.registry.threads.threads(), [], "no thread started");
});
