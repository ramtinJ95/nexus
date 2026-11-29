/**
 * docs/multiplayer-plan.md's mp-19 on the boot path: the config files a person synced reach their own pylons only,
 * fixed when each starts, and never a template, which every person's pylons share.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { image, sharedProject, testApi } from "../test-support/api-kit.ts";
import { tailnet, type WhoisAnswer } from "../test-support/people.ts";
import { parseWhois } from "../node-base/tailscaled.ts";
import { bootHooks } from "../backends/pylon-boot.ts";
import type { ImageId, Person, ProjectId, PylonId, ThreadId } from "../ids.ts";
import { peopleOf } from "./people.ts";
import { pylonLive } from "./live.ts";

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
