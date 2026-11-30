import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { dir, image, testApi } from "../test-support/api-kit.ts";
import { tailnet, type WhoisAnswer } from "../test-support/people.ts";
import { parseWhois } from "../node-base/tailscaled.ts";
import { loginStore } from "./logins.ts";
import { forgetLogins } from "../deploy/setup.ts";
import { operator, peopleOf, solo, type People } from "./people.ts";
import { archiveOwnersLeft } from "./owners-left.ts";
import { ownerLeft } from "./thread-store.ts";
import { desiredPhase } from "./reconcile.ts";
import { reviewerCaller } from "./agent-protocol.ts";
import { ProbeHttpError } from "../protocol/http.ts";
import { nodeSecrets, type NodeSecrets } from "../probe/config.ts";
import { ownerLeftValue } from "./owner-logins.ts";
import type { NodeObservation } from "../protocol/observations.ts";
import type { ImageId, NodeName, Person, PylonId, ThreadId } from "../ids.ts";

const alice = tailnet.alice.UserProfile!.LoginName as Person;
const bob = tailnet.bob.UserProfile!.LoginName as Person;
const both = peopleOf({ [alice]: "admin", [bob]: "engineer" });
const aliceAlone = peopleOf({ [alice]: "admin" });
const node = "rj-firebat" as NodeName;
const mono = {
  id: "mono", repoUrl: "https://github.com/acme/mono.git", defaultBranch: "main", defaultNode: "rj-firebat",
  resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 }, allowedHosts: [], secrets: [], logins: [], preSetup: null,
};

/** A control plane on `people`, over the registry file and login store `from` ran on, as a restart opens them. */
/** The node's probe, which holds the values it is handed and forgets a pylon's, and outlives each control plane. */
const probeOf = () => nodeSecrets({ value: () => undefined, names: () => [] });
/** What a pylon of the node would boot with for `name`: its own value, or the stand-in when it holds none. */
const bootsWith = (probe: NodeSecrets, pylon: PylonId, name: string) => probe.value(name, pylon, true);

async function controlPlane(t: Parameters<typeof testApi>[0], people: People, from?: { db: string; store: string; probe: NodeSecrets }) {
  let caller: WhoisAnswer = tailnet.alice;
  const store = from?.store ?? join(dir, randomUUID());
  const logins = loginStore(store);
  const s = await testApi(t, { people, allowed: new Set(), whois: async () => ({ id: caller.Node.StableID, ...parseWhois(caller).identity }), logins, ...from === undefined ? {} : { db: from.db } });
  const as = (a: WhoisAnswer) => { caller = a; };
  const probe = from?.probe ?? probeOf();
  s.holdPylonSecrets(async (pylon, name, value) => { probe.holdFor(pylon, name, value); });
  s.dropPylonSecrets(async (pylon) => { s.droppedSecrets.push(pylon); probe.forget(pylon); });
  if (from === undefined) {
    assert.equal((await s.call("POST", "/v1/projects", mono)).status, 201);
    assert.equal((await s.call("POST", "/v1/images", image)).status, 201);
    s.registry.images.setCurrentImage(image.id as ImageId);
  }
  const archived = archiveOwnersLeft(s.registry, people, (line) => { s.logged.push(line); });
  /** Hands the node's snapshot to owner logins with each pylon in `phase`, and waits for what it does with it. */
  const observe = async (probeBootId: string, pylons: Record<PylonId, "running" | "stopped">) => {
    s.pylonSecrets.length = 0;
    s.owners!.observed(node, { probeBootId, pylons: Object.entries(pylons).map(([pylonId, phase]) => ({ pylonId, phase, bootedAt: "2027-01-01T00:00:00Z" }) as NodeObservation["pylons"][number]) });
    await s.owners!.close();
  };
  return { ...s, as, store, probe, archived, observe };
}

async function signIn(s: Awaited<ReturnType<typeof controlPlane>>, who: WhoisAnswer, claude: string, github: string) {
  s.as(who);
  assert.equal((await s.call("PUT", "/v1/logins/claude", { token: claude })).status, 200);
  assert.equal((await s.call("PUT", "/v1/logins/github", { token: github })).status, 200);
}

/**
 * alice and bob each run a thread, and a review starts a thread for bob. Then, as deploy/install.sh --remove-person
 * does, bob's stored logins are deleted and the control plane restarts without him.
 */
async function bobRemoved(t: Parameters<typeof testApi>[0], beforeRestart: (before: Awaited<ReturnType<typeof controlPlane>>, bobThread: { id: ThreadId; pylonId: PylonId }) => void = () => {}) {
  const before = await controlPlane(t, both);
  await signIn(before, tailnet.alice, "sk-ant-oat01-alice-made-up", "ghp_aliceMadeUp");
  const aliceThread = (await before.call("POST", "/v1/threads", { project: "mono", claude: "alice's work" })).body;
  await signIn(before, tailnet.bob, "sk-ant-oat01-bob-old", "ghp_bobOld");
  const bobThread = (await before.call("POST", "/v1/threads", { project: "mono", claude: "bob's work" })).body;
  const check = await before.startThread({ request: { project: "mono", title: "review of bob's PR", claude: "review it" }, caller: reviewerCaller, owner: bob, role: "reviewer" });
  beforeRestart(before, bobThread);
  await forgetLogins(before.store, bob);
  const after = await controlPlane(t, aliceAlone, { db: before.db, store: before.store, probe: before.probe });
  return { before, after, aliceThread, bobThread, check };
}

test("a restart without bob archives each of his open threads, the review's he owns too, and pauses their pylons, naming his login", async (t) => {
  const { after, aliceThread, bobThread, check } = await bobRemoved(t);
  assert.deepEqual(after.archived.toSorted(), [bobThread.id, check.id].toSorted(), "bob's thread and the reviewer started for him are archived");
  for (const id of [bobThread.id, check.id] as ThreadId[]) {
    const thread = after.registry.threads.thread(id)!;
    assert.equal(thread.status, "archived");
    assert.equal(desiredPhase(thread, Date.now()), "paused", `${id}'s pylon is stopped`);
  }
  assert.equal(after.registry.threads.thread(aliceThread.id)!.status, "active", "alice's thread is untouched");
  assert.ok(after.logged.some((line) => line.includes(`archived thread ${bobThread.id}`) && line.includes(`${bob} is no longer in control.json's people`)), "the control plane logs why, naming bob");

  after.as(tailnet.alice);
  const shown = await after.call("GET", `/v1/threads/${bobThread.id}`);
  assert.equal(shown.status, 200, "an admin still reads bob's thread");
  assert.match(shown.body.said.ownerLeft, new RegExp(`its owner ${bob.replace(".", "\\.")} is no longer in control.json's people`), "nexus show says why it is archived");
  assert.equal((await after.call("GET", `/v1/threads/${aliceThread.id}`)).body.said.ownerLeft, null);
});

test("bob's running pylon is handed a placeholder for each of his values, and his probe forgets them all, while alice's keep hers", async (t) => {
  const { before, after, aliceThread, bobThread, check } = await bobRemoved(t);
  assert.equal(bootsWith(before.probe, bobThread.pylonId, "GH_TOKEN"), "ghp_bobOld", "before the restart the probe holds bob's token for his pylon");
  await after.observe("boot-1", { [aliceThread.pylonId]: "running", [bobThread.pylonId]: "running", [check.pylonId]: "stopped" });
  const bobs = after.pylonSecrets.filter(([pylon]) => pylon !== aliceThread.pylonId);
  assert.deepEqual(new Set(bobs.map(([, , value]) => value)), new Set([ownerLeftValue]), "his pylons are handed only the placeholder, which the probe swaps into a running one");
  assert.deepEqual(after.droppedSecrets.toSorted(), [bobThread.pylonId, check.pylonId].toSorted(), "then the probe forgets each of his pylons");
  for (const pylon of [bobThread.pylonId, check.pylonId]) {
    for (const name of ["GH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) assert.equal(bootsWith(after.probe, pylon, name), bootsWith(after.probe, "pylon-never-handed" as PylonId, name), `${pylon} boots with the stand-in for ${name}`);
  }
  assert.ok(!after.probe.values().some((v) => v.includes("bobOld") || v.includes("bob-old")), "the probe holds no value of bob's");
  assert.equal(bootsWith(after.probe, aliceThread.pylonId, "GH_TOKEN"), "ghp_aliceMadeUp", "alice's pylon keeps her token");
  await after.observe("boot-1", { [aliceThread.pylonId]: "running", [bobThread.pylonId]: "stopped", [check.pylonId]: "stopped" });
  assert.equal(after.droppedSecrets.length, 2, "a drop the probe took is not asked again on the same probe boot");
  await after.observe("boot-2", { [bobThread.pylonId]: "stopped" });
  assert.deepEqual(after.droppedSecrets.slice(2).toSorted(), [bobThread.pylonId, check.pylonId].toSorted(), "a restarted probe is told again");
});

test("a probe too old to forget holds only placeholders of bob's, so when he is added back his wake never boots on an old token", async (t) => {
  const { after, bobThread } = await bobRemoved(t);
  after.dropPylonSecrets(async () => { throw new Error("POST /v1/secrets/forget/x: connect ECONNREFUSED"); });
  await after.observe("boot-1", { [bobThread.pylonId]: "stopped" });
  assert.ok(after.logged.some((line) => line.includes("asked again at its next snapshot")), "an unreachable probe is asked again");
  after.dropPylonSecrets(async () => { throw new ProbeHttpError("POST /v1/secrets/forget/x: HTTP 404: no route", 404); });
  await after.observe("boot-1", { [bobThread.pylonId]: "stopped" });
  assert.ok(after.logged.some((line) => line.includes("needs this release of Nexus on its probe") && line.includes(`no value of ${bob}'s for ${bobThread.pylonId}`)), "a probe without the route is named");
  assert.deepEqual(["GH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"].map((name) => bootsWith(after.probe, bobThread.pylonId, name)), [ownerLeftValue, ownerLeftValue], "it holds the placeholder in place of each of bob's values");
  const logged = after.logged.length;
  await after.observe("boot-1", { [bobThread.pylonId]: "stopped" });
  assert.equal(after.logged.length, logged, "and is not asked again on that probe boot");
  assert.equal(after.registry.threads.thread(bobThread.id)!.status, "archived", "the thread stays archived either way");

  const back = await controlPlane(t, both, { db: after.db, store: after.store, probe: after.probe });
  back.dropPylonSecrets(async () => { throw new ProbeHttpError("POST /v1/secrets/forget/x: HTTP 404: no route", 404); });
  back.as(tailnet.bob);
  assert.equal((await back.call("POST", `/v1/threads/${bobThread.id}/unarchive`)).status, 200, "bob added back unarchives before he signs in");
  await back.observe("boot-1", { [bobThread.pylonId]: "stopped" });
  assert.deepEqual(["GH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"].map((name) => bootsWith(back.probe, bobThread.pylonId, name)), [ownerLeftValue, ownerLeftValue], "his wake boots on placeholders, never his old tokens");
  await signIn(back, tailnet.bob, "sk-ant-oat01-bob-new", "ghp_bobNew");
  await back.observe("boot-1", { [bobThread.pylonId]: "stopped" });
  assert.deepEqual(["GH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"].map((name) => bootsWith(back.probe, bobThread.pylonId, name)), ["ghp_bobNew", "sk-ant-oat01-bob-new"], "and on the tokens he stores after his return");
});

test("nobody can wake, message, review or reopen bob's thread and the refusal says why, while an admin can still delete it", async (t) => {
  const { after, bobThread } = await bobRemoved(t);
  after.as(tailnet.alice);
  for (const [path, body] of [["unarchive", {}], ["activity", {}], ["messages", { text: "carry on" }], ["review", {}]] as const) {
    const refused = await after.call("POST", `/v1/threads/${bobThread.id}/${path}`, body);
    assert.equal(refused.status, 409, path);
    assert.match(refused.body.error, new RegExp(`nobody may .* now: its owner ${bob.replace(".", "\\.")} is no longer in control.json's people`), path);
  }
  assert.throws(() => after.registry.threads.setThreadStatus(bobThread.id, "active"), new RegExp(`thread ${bobThread.id} cannot open: its owner ${bob.replace(".", "\\.")} is no longer`), "no pass of the control plane reopens it either");
  assert.equal((await after.call("DELETE", `/v1/threads/${bobThread.id}`)).status, 200, "an admin still deletes it");
});

test("bob added again owns his threads again, and his wake boots on the tokens he stores after his return", async (t) => {
  const { after, bobThread } = await bobRemoved(t);
  const back = await controlPlane(t, both, { db: after.db, store: after.store, probe: after.probe });
  assert.deepEqual(back.archived, [], "nothing more is archived");
  back.as(tailnet.alice);
  assert.equal((await back.call("GET", `/v1/threads/${bobThread.id}`)).body.said.ownerLeft, null, "nexus show no longer says he left");
  const bobs = () => back.pylonSecrets.filter(([pylon]) => pylon === bobThread.pylonId).map(([, name, value]) => `${name} ${value}`).toSorted();
  await back.observe("boot-9", { [bobThread.pylonId]: "stopped" });
  await back.observe("boot-9", { [bobThread.pylonId]: "stopped" });
  assert.deepEqual(bobs(), [], "his pylon is handed nothing while his store is empty, as --remove-person left it");
  back.as(tailnet.bob);
  assert.equal((await back.call("PUT", "/v1/logins/claude", { token: "sk-ant-oat01-bob-new" })).status, 200);
  await back.observe("boot-9", { [bobThread.pylonId]: "stopped" });
  assert.deepEqual(bobs(), ["CLAUDE_CODE_OAUTH_TOKEN sk-ant-oat01-bob-new", "NEXUS_CHATGPT_TOKEN nexus-chatgpt-not-signed-in"], "the login he stores first is handed at the next snapshot, with the placeholder for the ChatGPT login he does not have");
  await back.observe("boot-9", { [bobThread.pylonId]: "stopped" });
  assert.deepEqual(bobs(), [], "and not again while the other is still missing");
  await signIn(back, tailnet.bob, "sk-ant-oat01-bob-new", "ghp_bobNew");
  assert.equal((await back.call("POST", `/v1/threads/${bobThread.id}/unarchive`)).status, 200, "bob unarchives his thread");
  await back.observe("boot-9", { [bobThread.pylonId]: "stopped" });
  assert.deepEqual(back.pylonSecrets.filter(([pylon]) => pylon === bobThread.pylonId).map(([, name, value]) => `${name} ${value}`).toSorted(),
    ["CLAUDE_CODE_OAUTH_TOKEN sk-ant-oat01-bob-new", "GH_TOKEN ghp_bobNew", "NEXUS_CHATGPT_TOKEN nexus-chatgpt-not-signed-in"], "his pylon's next boot reads only what he stored after his return");
  assert.deepEqual(back.droppedSecrets, [], "and his probe is not told to forget them");
});

test("an install without people archives nothing, and the operator's threads never count as left", async (t) => {
  const s = await testApi(t);
  assert.equal((await s.call("POST", "/v1/projects", mono)).status, 201);
  assert.equal((await s.call("POST", "/v1/images", image)).status, 201);
  s.registry.images.setCurrentImage(image.id as ImageId);
  const started = (await s.call("POST", "/v1/threads", { project: "mono", claude: "the operator's work" })).body;
  assert.deepEqual(archiveOwnersLeft(s.registry, solo, () => assert.fail("nothing is logged")), []);
  assert.equal(s.registry.threads.thread(started.id)!.status, "active");
  assert.equal(s.registry.threads.thread(started.id)!.ownerLeft, undefined);
  assert.equal(ownerLeft(aliceAlone, operator), false, "a shared install keeps the operator's threads from before people");
});

test("a backfill run's read held on bob's thread when he is removed is let go before the planner starts, and never wakes his pylon", async (t) => {
  const { after, bobThread } = await bobRemoved(t, (before, held) => {
    before.registry.threads.setThreadStatus(held.id, "archived");
    before.registry.usage.startUsageBackfill([held.id], Date.now());
    before.registry.usage.holdUsageBackfill(held.id, Date.now());
    assert.equal(desiredPhase(before.registry.threads.thread(held.id)!, Date.now()), "reading", "the run holds bob's pylon to read it");
  });
  assert.equal(after.registry.usage.usageHold()?.phase, "pausing", "the hold is let go");
  assert.notEqual(desiredPhase(after.registry.threads.thread(bobThread.id)!, Date.now()), "reading", "and his pylon is not woken");
  assert.equal(after.registry.usage.usageBackfillThreads().find((r) => r.thread === bobThread.id)?.reason, `its owner ${bob} left control.json's people, and no wake boots their pylon`);
});
