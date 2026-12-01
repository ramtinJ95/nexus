/**
 * docs/multiplayer-plan.md's mp-19 on the boot path: the config files a person synced reach their own pylons only,
 * fixed when each starts, and never a template, which every person's pylons share.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { image, node, sharedProject, testApi } from "../test-support/api-kit.ts";
import { tailnet, type WhoisAnswer } from "../test-support/people.ts";
import { parseWhois } from "../node-base/tailscaled.ts";
import { bootHooks } from "../backends/pylon-boot.ts";
import type { ImageId, Person, ProjectId, PylonId, ThreadId } from "../ids.ts";
import { peopleOf } from "./people.ts";
import { pylonLive } from "./live.ts";
import { ProbeHttpError } from "../protocol/http.ts";

const alice = tailnet.alice.UserProfile!.LoginName as Person;
const bob = tailnet.bob.UserProfile!.LoginName as Person;
const people = peopleOf({ [alice]: "admin", [bob]: "engineer" });
const line = "alice-wrote-this-0001";
const sync = { files: [{ path: ".claude/CLAUDE.md", content: `${line}\n` }, { path: ".claude/rules/style.md", content: "short sentences\n" }], leftOut: [], bundle: null };

async function shared(t: Parameters<typeof testApi>[0]) {
  let caller: WhoisAnswer = tailnet.alice;
  const s = await testApi(t, { people, allowed: new Set(), whois: async () => ({ id: caller.Node.StableID, ...parseWhois(caller).identity }) });
  assert.equal((await s.call("POST", "/v1/projects", sharedProject)).status, 201);
  assert.equal((await s.call("POST", "/v1/images", image)).status, 201);
  s.registry.images.setCurrentImage(image.id as ImageId);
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
  const again = pylonLive(pylon, s.registry.projects.project("acme" as ProjectId)!, []);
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
  skills: [],
  files: [{ path: "plugins/alice-tools/hello/.claude-plugin/plugin.json", content: `{"name": "hello", "description": "${line}"}\n` }],
};

/** Alice's bundle, put and then named by a sync of no files. */
async function syncBundle(s: Awaited<ReturnType<typeof shared>>) {
  s.as(tailnet.alice);
  const put = await s.call("PUT", "/v1/own/setup/bundle", bundle);
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const ref = { id: put.body.id, plugins: [{ id: "hello@alice-tools", version: "1.0.0" }], skills: [], leftOut: [] };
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
  const drop = s.registry.placement.dropBundles(node)!;
  const order: string[] = [];
  s.putBundle(async () => {
    order.push("put");
    assert.equal(s.registry.placement.dropBundles(node), null, "no drop while the start holds the node");
  });
  const started = s.start(tailnet.alice).then(() => { order.push("saved"); });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(order.length, 0, "the start waits for the drop");
  order.push("the drop returns");
  drop();
  await started;
  assert.deepEqual(order, ["the drop returns", "put", "saved"]);
  const next = s.registry.placement.dropBundles(node);
  assert.notEqual(next, null, "the saved start let go");
  next!();
});

test("a start whose bundle put fails lets go of its node's bundles", async (t) => {
  const s = await shared(t);
  await syncBundle(s);
  s.putBundle(async () => { throw new ProbeHttpError("node-1: PUT /v1/bundles/x: HTTP 503: the disk is full", 503); });
  assert.equal((await s.call("POST", "/v1/threads", { project: "acme", title: "work", claude: "work on it" })).status, 409);
  const drop = s.registry.placement.dropBundles(node);
  assert.notEqual(drop, null);
  drop!();
});
