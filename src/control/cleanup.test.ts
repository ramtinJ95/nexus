/** The cleanup pass: one question per node about what it could delete, and the deletes the person agrees to. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanupPass } from "./cleanup.ts";
import { cleanupQuestion } from "./cleanup-model.ts";
import { addThread, observeNode, seedRegistry, testNode, testRegistry } from "../test-support/registry-kit.ts";
import { testCapacity, testImage } from "../test-support/kit.ts";
import type { ReleaseInventory } from "../deploy/release-cleanup.ts";
import type { DeleteOutcome } from "../protocol/cleanup.ts";
import type { DiskFact } from "../protocol/observations.ts";
import type { BundleId, ImageId, NodeName, Person, PortableArtifactId, ProjectId, TailnetNodeId, TemplateId } from "../ids.ts";
import type { TemplateRecord } from "./templates.ts";
import type { Registry } from "./registry.ts";

const [alice, bob] = ["alice", "bob"] as Person[] as [Person, Person];
const hour = 3_600_000;
const day = 24 * hour;
const now = 1_800_000_000_000;
const [older, previous, current] = ["img-000000000001", "img-000000000002", "img-000000000003"] as ImageId[] as [ImageId, ImageId, ImageId];
const template = (id: string, builtAt: number): TemplateRecord =>
  ({ id: id as TemplateId, key: { project: "acme" as ProjectId, image: current, setupHash: id }, state: "ready", builtOn: testNode, builtAt, commit: "c" });
const oldTemplate = template("tpl-00000000000a", now - 200 * hour);
const newest = template("tpl-00000000000b", now - 100 * hour);
const [r1, r2, r3] = ["1", "2", "3"].map((n) => n.repeat(40)) as [string, string, string];
const inventory = (running: Record<string, number> = {}, names = [r1, r2, r3]): ReleaseInventory => ({
  releases: names.map((name, i) => ({ name, commit: name, bytes: 1000 * (i + 1), installedAt: i })),
  links: { current: r3, "control-current": r3, "deployer-current": r3 },
  replaced: { probe: r2, control: r2 },
  running,
});

function setUp(t: import("node:test").TestContext) {
  const registry = seedRegistry(testRegistry(t));
  for (const id of [older, previous, current]) { registry.images.saveImage(testImage({ id }), null); registry.images.setCurrentImage(id); }
  for (const t of [oldTemplate, newest]) registry.images.saveTemplate(t);
  let held: PortableArtifactId[] = [];
  const observe = (artifacts: PortableArtifactId[], disks: DiskFact[] = []) => { held = artifacts; observeNode(registry, { artifacts, capacity: testCapacity({ disks }) }); };
  observe([older, previous, current, oldTemplate.id, newest.id]);
  const dropped: PortableArtifactId[][] = [];
  const refuse = new Map<PortableArtifactId, string>();
  let dropping = () => {};
  const put: PortableArtifactId[] = [];
  let putFails = 0;
  let dropLost = false;
  const probe = {
    putBundle: async (manifest: { id: PortableArtifactId }) => {
      put.push(manifest.id);
      if (putFails > 0) { putFails--; throw new Error("the put timed out"); }
    },
    artifactUsage: async () => ({ artifacts: [...[older, previous, current, oldTemplate.id, newest.id].map((id, i) => ({ id, bytes: (i + 1) * 1024 ** 3 })), ...held.filter((id) => id.startsWith("bnd-")).map((id) => ({ id, bytes: 1024 ** 2 }))] }),
    dropArtifacts: async (ids: readonly PortableArtifactId[]) => {
      dropped.push([...ids]);
      dropping();
      if (dropLost) { dropLost = false; throw new Error("the drop's reply was lost"); }
      const outcome = (id: PortableArtifactId): DeleteOutcome =>
        !held.includes(id) ? { state: "gone" } : refuse.has(id) ? { state: "skipped", reason: refuse.get(id)! } : { state: "deleted", bytes: 4 * 1024 ** 3 };
      return { outcomes: Object.fromEntries(ids.map((id) => [id, outcome(id)])) };
    },
  };
  const logs: string[] = [];
  let clock = now;
  const synced = new Map<Person, BundleId>();
  const people = { shared: true as const, roles: new Map([[alice, "engineer" as const], [bob, "engineer" as const]]), pylonCaps: new Map() };
  const setups = {
    stored: async (person: Person) => ({ bundle: synced.has(person) ? { id: synced.get(person)! } : null }),
    frozen: async (person: Person) => ({ bundle: synced.has(person) ? { id: synced.get(person)!, sha256: "0".repeat(64), archive: Buffer.from(synced.get(person)!) } : null }),
  };
  const pass = cleanupPass({ registry, probes: new Map([[testNode, probe]]), people, setups, log: (m) => logs.push(m), now: () => clock++ });
  return { registry, pass, dropped, refuse, observe, logs, synced, put, failPuts: (n: number) => { putFails = n; }, loseDrop: () => { dropLost = true; }, onDrop: (next: () => void) => { dropping = next; }, later: (ms = day) => { clock += ms; } };
}

const asked = (registry: Registry) => registry.questions.nodeQuestions(testNode);
const keysOf = (registry: Registry) => asked(registry).map((q) => q.cleanup.items.map((i) => i.kind === "release" ? i.name.slice(0, 1) : i.id));
const answer = (registry: Registry, option: "Delete" | "Keep") => registry.questions.answerQuestion(asked(registry).at(-1)!, { option, by: "nLAPTOP" as TailnetNodeId, at: now });

test("a removed project's old templates still reach normal cleanup", async (t) => {
  const { registry, pass } = setUp(t);
  registry.projects.editProject("acme" as ProjectId, (p) => ({ ...p, removed: { at: now, by: "nLAPTOP" } }));
  await pass.poll();
  assert.ok(asked(registry)[0]!.cleanup.items.some((i) => i.kind === "template" && i.id === oldTemplate.id));
});

test("one question per node, asked again only once a new candidate joins, with each item's space and the total", async (t) => {
  const { registry, pass, observe, later } = setUp(t);
  pass.releases(testNode, inventory());
  await pass.poll();
  await pass.poll();
  assert.deepEqual(keysOf(registry), [[oldTemplate.id, older, "1"]], "the previous image and release and the newest template stay, and a second pass asks nothing");
  const [q] = asked(registry);
  assert.deepEqual(q!.cleanup.items.map((i) => i.bytes), [4 * 1024 ** 3, 1024 ** 3, 1000]);
  assert.match(q!.text, /holds 3 things nothing needs any more, which take 5\.0 GiB\. Delete them\?/);
  assert.deepEqual(registry.questions.openNodeQuestions().map((o) => o.id), [q!.id]);

  observe([older, previous, current, newest.id]);
  await pass.poll();
  assert.equal(asked(registry).length, 1, "a smaller set asks nothing");

  pass.releases(testNode, inventory({}, [r1, "4".repeat(40), r2, r3]));
  later();
  await pass.poll();
  assert.deepEqual(registry.questions.openNodeQuestions().map((o) => o.id), [q!.id], "a new release joined, but the open question stays as asked, even a day on");
  answer(registry, "Keep");
  await pass.poll();
  assert.deepEqual(keysOf(registry), [[oldTemplate.id, older, "1"], [older, "1", "4"]], "once answered and a day old, the person is asked about the new release");
  assert.deepEqual(registry.questions.openNodeQuestions().length, 1);
});

test("a rejected set is not asked again until something new joins it, and nothing is deleted", async (t) => {
  const { registry, pass, dropped, later } = setUp(t);
  pass.releases(testNode, inventory());
  await pass.poll();
  answer(registry, "Keep");
  await pass.poll();
  await pass.poll();
  assert.deepEqual(dropped, [], "the probe deletes nothing");
  assert.deepEqual(pass.releases(testNode, inventory()), [], "the deployer deletes nothing");
  assert.equal(asked(registry).length, 1, "the same set is not asked again");
  assert.deepEqual(asked(registry)[0]!.cleanup.outcomes, {});
  assert.deepEqual(registry.questions.openNodeQuestions(), []);

  registry.images.saveImage(testImage({ id: "img-000000000004" }), null);
  registry.images.setCurrentImage("img-000000000004");
  later();
  await pass.poll();
  assert.deepEqual(keysOf(registry).at(-1), [oldTemplate.id, older, previous, "1"], "the image current was made previous, and previous joined, so the person is asked again");
});

test("accept deletes each item once, and one that came into use after the question is skipped with why", async (t) => {
  const { registry, pass, dropped } = setUp(t);
  pass.releases(testNode, inventory({}, ["0".repeat(40), r1, r2, r3]));
  await pass.poll();
  assert.deepEqual(keysOf(registry), [[oldTemplate.id, older, "0", "1"]]);
  const started = addThread(registry, { firstBoot: { kind: "template", template: oldTemplate.id } });
  answer(registry, "Delete");
  await pass.poll();
  await pass.poll();
  assert.deepEqual(dropped, [[older]], "the probe is sent only what nothing uses now, and only once");
  assert.deepEqual(pass.releases(testNode, inventory({ [r1]: 99 }, ["0".repeat(40), r1, r2, r3])), ["0".repeat(40)], "the deployer is asked to delete only the release nothing keeps now");
  pass.releases(testNode, inventory({ [r1]: 99 }, [r1, r2, r3]), { ["0".repeat(40)]: { state: "deleted", bytes: 1000 } });
  assert.deepEqual(pass.releases(testNode, inventory({}, [r1, r2, r3])), [], "every item is settled, so a later report asks for nothing");
  const [q] = asked(registry);
  assert.deepEqual(q!.cleanup.outcomes, {
    [oldTemplate.id]: { state: "skipped", reason: `pylon ${started.pylonId} boots from it` },
    [older]: { state: "deleted", bytes: 4 * 1024 ** 3 },
    [`release-${"0".repeat(40)}`]: { state: "deleted", bytes: 1000 },
    [`release-${r1}`]: { state: "skipped", reason: "process 99 runs from it, as a pylon's controller does from the release it started from" },
  });
  await pass.poll();
  assert.equal(asked(registry).length, 1, "what was skipped is not asked about again until something new joins");
});

test("an item the node no longer holds is gone, and one the probe refuses is skipped with the probe's reason", async (t) => {
  const { registry, pass, dropped, refuse, observe } = setUp(t);
  await pass.poll();
  assert.deepEqual(keysOf(registry), [[oldTemplate.id, older]]);
  answer(registry, "Delete");
  observe([older, previous, current, newest.id]);
  refuse.set(older, `${older} is still needed by pylon pylon-th-2`);
  await pass.poll();
  assert.deepEqual(dropped, [[oldTemplate.id, older]], "the probe hears of the one gone too, and removes what a delete cut short left of it");
  assert.deepEqual(asked(registry)[0]!.cleanup.outcomes, {
    [oldTemplate.id]: { state: "gone" },
    [older]: { state: "skipped", reason: `${older} is still needed by pylon pylon-th-2` },
  });
});

test("a cleanup of more artifacts than one request may name goes to the probe in batches, each checked again before it goes", async (t) => {
  const { registry, pass, dropped, observe, onDrop } = setUp(t);
  const many = Array.from({ length: 1001 }, (_, i) => `tpl-${i.toString(36).padStart(6, "0")}` as TemplateId);
  observe([current, ...many]);
  const q = registry.questions.askQuestion(cleanupQuestion(testNode, many.map((id) => ({ kind: "template", id, project: null, bytes: 1 })), now));
  answer(registry, "Delete");
  let started: ReturnType<typeof addThread> | undefined;
  onDrop(() => { started ??= addThread(registry, { firstBoot: { kind: "template", template: many.at(-1)! } }); });
  await pass.poll();
  assert.deepEqual(dropped.map((batch) => batch.length), [1000], "the last one, which a start took up while the first batch ran, is not sent");
  const { outcomes } = registry.questions.nodeQuestions(testNode).find((n) => n.id === q.id)!.cleanup;
  assert.equal(Object.keys(outcomes).length, 1001);
  assert.deepEqual(outcomes[many.at(-1)!], { state: "skipped", reason: `pylon ${started!.pylonId} boots from it` });
});

test("an approved artifact the node no longer lists is not sent while a rule keeps it, as after it became the previous image", async (t) => {
  const { registry, pass, dropped, observe } = setUp(t);
  await pass.poll();
  assert.deepEqual(keysOf(registry), [[oldTemplate.id, older]]);
  answer(registry, "Delete");
  observe([previous, current, newest.id]);
  registry.images.saveImage(testImage({ id: "img-000000000004" }), null);
  registry.images.setCurrentImage(older);
  await pass.poll();
  assert.deepEqual(dropped, [[oldTemplate.id]]);
  assert.deepEqual(asked(registry)[0]!.cleanup.outcomes[older], { state: "skipped", reason: "it is the current image" });
});

test("a kept set that recurs after another question is not asked again, the open question stays, and a new item asks under a new ID", async (t) => {
  const { registry, pass, observe, later } = setUp(t);
  observe([older, previous, current, newest.id]);
  await pass.poll();
  assert.deepEqual(keysOf(registry), [[older]]);
  answer(registry, "Keep");
  const thread = addThread(registry, { boot: { image: older } });
  observe([older, previous, current, newest.id, oldTemplate.id]);
  later();
  await pass.poll();
  assert.deepEqual(keysOf(registry), [[older], [oldTemplate.id]], "the older image is in use, and the old template joined");
  registry.threads.setThreadStatus(thread.id, "deleted");
  addThread(registry, { firstBoot: { kind: "template", template: oldTemplate.id } });
  await pass.poll();
  assert.deepEqual(keysOf(registry), [[older], [oldTemplate.id]], "the image was kept, so nothing is asked and the open question stays");
  pass.releases(testNode, inventory());
  answer(registry, "Keep");
  later();
  await pass.poll();
  assert.deepEqual(keysOf(registry), [[older], [oldTemplate.id], [older, "1"]], "a new release joins, so the image is asked about with it");
  const [kept, , again] = asked(registry);
  assert.notEqual(again!.id, kept!.id);
  assert.equal(kept!.answer!.option, "Keep", "the answered one keeps its answer");
  assert.deepEqual(registry.questions.openNodeQuestions().map((q) => q.id), [again!.id]);
});

test("items the person kept are not asked again after a question about others came between, while the node was offline", async (t) => {
  const { registry, pass, observe, later } = setUp(t);
  await pass.poll();
  assert.deepEqual(keysOf(registry), [[oldTemplate.id, older]]);
  answer(registry, "Keep");
  registry.threads.apply({ record: "node", node: testNode, state: "offline", capacity: registry.nodes.node(testNode)!.capacity! });
  pass.releases(testNode, inventory());
  later();
  await pass.poll();
  assert.equal(asked(registry).length, 1, "an offline node's images and templates are unknown, so nothing is asked");
  observe([older, previous, current, oldTemplate.id, newest.id]);
  await pass.poll();
  assert.deepEqual(keysOf(registry), [[oldTemplate.id, older], [oldTemplate.id, older, "1"]], "the release joined, so the person is asked once");
  answer(registry, "Keep");
  pass.releases(testNode, inventory({}, ["0".repeat(40), r1, r2, r3]));
  later();
  await pass.poll();
  answer(registry, "Keep");
  later();
  await pass.poll();
  await pass.poll();
  assert.equal(asked(registry).length, 3, "nothing kept is asked again on later passes");
});

test("once an item is deleted, a set equal to an older question's asks nothing on any later pass", async (t) => {
  const { registry, pass, observe, later } = setUp(t);
  observe([older, previous, current, newest.id]);
  await pass.poll();
  answer(registry, "Keep");
  pass.releases(testNode, inventory());
  later();
  await pass.poll();
  assert.deepEqual(keysOf(registry), [[older], [older, "1"]]);
  answer(registry, "Delete");
  await pass.poll();
  pass.releases(testNode, inventory({}, [r2, r3]), { [r1]: { state: "deleted", bytes: 1000 } });
  later();
  for (let i = 0; i < 3; i++) await pass.poll();
  assert.equal(asked(registry).length, 2, "the candidates are the first question's set again, which asks nothing");
  assert.deepEqual(registry.questions.openNodeQuestions(), []);
});

const low: DiskFact[] = [{ paths: ["/var/lib/nexus"], totalGiB: 500, freeGiB: 19, pylons: true }];
const roomy: DiskFact[] = [{ paths: ["/var/lib/nexus"], totalGiB: 500, freeGiB: 300, pylons: true }];

test("a node never asked gets its first question at once", async (t) => {
  const { registry, pass } = setUp(t);
  await pass.poll();
  assert.deepEqual(keysOf(registry), [[oldTemplate.id, older]]);
});

test("a node is asked at most once a day, counted from its latest question, which then holds everything since", async (t) => {
  const { registry, pass, observe, later } = setUp(t);
  observe([older, previous, current, newest.id], roomy);
  await pass.poll();
  answer(registry, "Keep");
  pass.releases(testNode, inventory());
  later(day - hour);
  await pass.poll();
  assert.equal(asked(registry).length, 1, "a release joined within the day, so nothing is asked");
  observe([older, previous, current, newest.id, oldTemplate.id], roomy);
  later(hour);
  await pass.poll();
  assert.deepEqual(keysOf(registry), [[older], [oldTemplate.id, older, "1"]], "a day on, one question holds what joined since");
  answer(registry, "Delete");
  pass.releases(testNode, inventory({}, [r1, "4".repeat(40), r2, r3]));
  later(day - hour);
  await pass.poll();
  assert.equal(asked(registry).length, 2, "the day counts from the latest question, whether it was kept or deleted");
});

test("an open question is neither withdrawn nor asked again when candidates join", async (t) => {
  const { registry, pass, observe, later } = setUp(t);
  observe([older, previous, current, newest.id], roomy);
  await pass.poll();
  const [q] = asked(registry);
  pass.releases(testNode, inventory());
  observe([older, previous, current, newest.id, oldTemplate.id], low);
  later(3 * day);
  await pass.poll();
  assert.deepEqual(asked(registry), [q], "even days on, with the disk low");
  answer(registry, "Delete");
  await pass.poll();
  assert.deepEqual(registry.questions.nodeQuestions(testNode)[0]!.cleanup.items.map((i) => i.kind === "release" ? i.name : i.id), [older], "the answer covers only what it listed");
});

test("a low filesystem asks within the day, but not while a question is open", async (t) => {
  const { registry, pass, observe, later } = setUp(t);
  observe([older, previous, current, newest.id], roomy);
  await pass.poll();
  answer(registry, "Keep");
  observe([older, previous, current, newest.id, oldTemplate.id], low);
  later(hour);
  await pass.poll();
  assert.deepEqual(keysOf(registry), [[older], [oldTemplate.id, older]], "the disk is low, so the person is asked an hour on");
  const open = asked(registry).at(-1)!;
  pass.releases(testNode, inventory());
  later(hour);
  await pass.poll();
  assert.deepEqual(asked(registry).at(-1), open, "a release joined while the low disk's question is open, so nothing is asked");
  answer(registry, "Keep");
  await pass.poll();
  assert.deepEqual(keysOf(registry).at(-1), [oldTemplate.id, older, "1"], "once it is answered, the still low disk asks again");
});


const [b1, b2] = ["bnd-00000000000a", "bnd-00000000000b"] as BundleId[] as [BundleId, BundleId];
const artifacts = [older, previous, current, oldTemplate.id, newest.id];
const naming = (registry: Registry, bundle: BundleId, node: NodeName = testNode) =>
  addThread(registry, { node, thread: { owner: alice }, boot: { ownerSetup: { person: alice, files: [], bundle: { id: bundle, sha256: "0".repeat(64) } } } });
const bundlesDropped = (dropped: PortableArtifactId[][]) => dropped.filter((ids) => ids.every((id) => id.startsWith("bnd-")));

test("an old bundle is dropped without a question once the thread of the last pylon that names it is deleted", async (t) => {
  const { registry, pass, dropped, observe } = setUp(t);
  observe([...artifacts, b1]);
  const thread = naming(registry, b1);
  await pass.poll();
  assert.deepEqual(bundlesDropped(dropped), [], "an active pylon names it");
  registry.threads.setThreadStatus(thread.id, "deleted");
  await pass.poll();
  assert.deepEqual(bundlesDropped(dropped), [[b1]]);
  assert.ok(asked(registry).flatMap((q) => q.cleanup.items).every((i) => i.kind !== "release" && !i.id.startsWith("bnd-")), "nobody is asked about a bundle");
});

test("a bundle stays while a paused or archived pylon on any node names it", async (t) => {
  const { registry, pass, dropped, observe } = setUp(t);
  const elsewhere = "node-b" as NodeName;
  registry.nodes.upsertNode({ name: elsewhere, tailnetHost: `${elsewhere}.tail.ts.net`, tailnetNodeId: "nnode-b" as TailnetNodeId });
  observe([...artifacts, b1, b2]);
  const paused = naming(registry, b1, elsewhere);
  const archived = naming(registry, b2);
  registry.threads.setThreadStatus(paused.id, "idle");
  registry.threads.setThreadStatus(archived.id, "archived");
  await pass.poll();
  assert.deepEqual(bundlesDropped(dropped), []);
  registry.threads.setThreadStatus(paused.id, "deleted");
  await pass.poll();
  assert.deepEqual(bundlesDropped(dropped), [[b1]], "the archived pylon still names the other");
});

test("a person's current bundle that no pylon names stays until a sync replaces it", async (t) => {
  const { pass, dropped, observe, synced } = setUp(t);
  observe([...artifacts, b1]);
  synced.set(bob, b1);
  await pass.poll();
  assert.deepEqual(bundlesDropped(dropped), []);
  synced.set(bob, b2);
  await pass.poll();
  assert.deepEqual(bundlesDropped(dropped), [[b1]]);
});

test("a bundle a start put stays while its start is in flight, though its owner synced another meanwhile", async (t) => {
  const { registry, pass, dropped, observe, synced } = setUp(t);
  synced.set(alice, b2);
  observe([...artifacts, b1]);
  const release = registry.placement.reserve("p-starting" as never, testNode, { cpus: 2, memoryGiB: 4, diskGiB: 10 });
  await pass.poll();
  assert.deepEqual(bundlesDropped(dropped), [], "the start has not saved its pylon yet");
  release();
  await pass.poll();
  assert.deepEqual(bundlesDropped(dropped), [[b1]]);
});

test("a bundle drop the probe refuses is sent again on the next pass, and nobody is asked", async (t) => {
  const { registry, pass, dropped, observe, refuse, logs } = setUp(t);
  observe([...artifacts, b1]);
  refuse.set(b1, "a create still needs it");
  await pass.poll();
  refuse.delete(b1);
  await pass.poll();
  assert.deepEqual(bundlesDropped(dropped), [[b1], [b1]]);
  assert.ok(logs.some((m) => m.includes(`${b1} skipped: a create still needs it`)));
  assert.ok(asked(registry).flatMap((q) => q.cleanup.items).every((i) => i.kind !== "release" && !i.id.startsWith("bnd-")));
});

test("held bundles change neither the images and templates asked about nor the question's wording", async (t) => {
  const { registry, pass, observe } = setUp(t);
  observe([...artifacts, b1, b2]);
  await pass.poll();
  assert.deepEqual(keysOf(registry), [[oldTemplate.id, older]]);
  assert.match(asked(registry)[0]!.text, /^\S+ holds 2 things nothing needs any more, which take 5\.0 GiB\. Delete them\?\n\n- template tpl-00000000000a of project acme, 4\.0 GiB\n- image img-000000000001, 1\.0 GiB$/);
});

test("a bundle a sync made current again while its drop was in flight is put back on the node", async (t) => {
  const { registry, pass, dropped, observe, synced, put, onDrop } = setUp(t);
  observe([...artifacts, b1, b2]);
  onDrop(() => {
    synced.set(alice, b1);
    registry.placement.reserve("p-starting" as never, testNode, { cpus: 2, memoryGiB: 4, diskGiB: 10 });
  });
  await pass.poll();
  assert.deepEqual(bundlesDropped(dropped), [[b1, b2]]);
  assert.deepEqual(put, [b1]);
});

test("more bundles than one request may name go to the probe in batches", async (t) => {
  const { pass, dropped, observe } = setUp(t);
  const many = Array.from({ length: 1_001 }, (_, i) => `bnd-${i.toString(16).padStart(12, "0")}` as BundleId);
  observe([...artifacts, ...many]);
  await pass.poll();
  assert.deepEqual(bundlesDropped(dropped).map((ids) => ids.length), [1_000, 1]);
});

test("a put back that fails, or a drop whose reply was lost, is put back on a later pass while the bundle is current", async (t) => {
  const { registry, pass, observe, synced, put, onDrop, failPuts, loseDrop } = setUp(t);
  observe([...artifacts, b1]);
  onDrop(() => {
    synced.set(alice, b1);
    registry.placement.reserve("p-starting" as never, testNode, { cpus: 2, memoryGiB: 4, diskGiB: 10 });
  });
  failPuts(1);
  await pass.poll();
  await pass.poll();
  await pass.poll();
  assert.deepEqual(put, [b1, b1], "the failed put goes again on the next pass, and once it lands no more");

  const lost = setUp(t);
  lost.observe([...artifacts, b2]);
  lost.onDrop(() => { lost.synced.set(bob, b2); });
  lost.loseDrop();
  await lost.pass.poll();
  await lost.pass.poll();
  assert.deepEqual(lost.put, [b2]);
});
