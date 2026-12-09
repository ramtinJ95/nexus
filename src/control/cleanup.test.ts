/** The cleanup pass: each node deletes what nothing needs on its own, and records what each delete freed. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanupPass } from "./cleanup.ts";
import { installPolicy, soloPolicy } from "./install-policy.ts";
import { addThread, observeNode, seedRegistry, testNode, testRegistry } from "../test-support/registry-kit.ts";
import { testImage } from "../test-support/kit.ts";
import type { ReleaseInventory } from "../protocol/deploy.ts";
import type { DeleteOutcome } from "../protocol/cleanup.ts";
import type { BundleId, ImageId, NodeName, Person, PortableArtifactId, ProjectId, TailnetNodeId, TemplateId } from "../foundation/ids.ts";
import type { TemplateRecord } from "./templates.ts";
import type { Registry } from "./registry.ts";

const [alice, bob] = ["alice", "bob"] as Person[] as [Person, Person];
const hour = 3_600_000;
const now = 1_800_000_000_000;
const gib = 1024 ** 3;
const [older, previous, current] = ["img-000000000001", "img-000000000002", "img-000000000003"] as ImageId[] as [ImageId, ImageId, ImageId];
const template = (id: string, builtAt: number): TemplateRecord =>
  ({ id: id as TemplateId, key: { project: "acme" as ProjectId, image: current, setupHash: id }, state: "ready", builtOn: testNode, builtAt, commit: "c" });
const oldTemplate = template("tpl-00000000000a", now - 200 * hour);
const newest = template("tpl-00000000000b", now - 100 * hour);
const artifacts = [older, previous, current, oldTemplate.id, newest.id];
const sizes = new Map<PortableArtifactId, number>([[older, 1 * gib], [previous, 2 * gib], [current, 3 * gib], [oldTemplate.id, 4 * gib], [newest.id, 5 * gib]]);
const [r1, r2, r3] = ["1", "2", "3"].map((n) => n.repeat(40)) as [string, string, string];
const inventory = (running: Record<string, number> = {}, names = [r1, r2, r3]): ReleaseInventory => ({
  releases: names.map((name, i) => ({ name, commit: name, bytes: 1000 * (i + 1), installedAt: i })),
  links: { current: r3, "control-current": r3, "deployer-current": r3 },
  replaced: { probe: r2, control: r2 },
  running,
});

/**
 * A registry whose node lists `artifacts`, and the node's probe, which holds what the node does and deletes what it is
 * sent, unless it was told to refuse it. A delete leaves the registry's observation as it was, as the node's next
 * observation is what drops it.
 */
function setUp(t: import("node:test").TestContext) {
  const registry = seedRegistry(testRegistry(t));
  for (const id of [older, previous, current]) { registry.images.saveImage(testImage({ id }), null); registry.images.setCurrentImage(id); }
  for (const t of [oldTemplate, newest]) registry.images.saveTemplate(t);
  const held = new Set<PortableArtifactId>();
  const observe = (listed: PortableArtifactId[]) => { held.clear(); for (const id of listed) held.add(id); observeNode(registry, { artifacts: listed }); };
  observe(artifacts);
  const dropped: PortableArtifactId[][] = [];
  const refuse = new Map<PortableArtifactId, string>();
  const unsized = new Set<PortableArtifactId>();
  let sizing: () => unknown = () => {};
  let dropping: () => unknown = () => {};
  const probe = {
    artifactUsage: async () => {
      await sizing();
      return { artifacts: [...held].filter((id) => !unsized.has(id)).map((id) => ({ id, bytes: sizes.get(id) ?? 1024 ** 2 })) };
    },
    dropArtifacts: async (ids: readonly PortableArtifactId[]) => {
      dropped.push([...ids]);
      await dropping();
      const outcome = (id: PortableArtifactId): DeleteOutcome => {
        if (!held.has(id)) return { state: "gone" };
        if (refuse.has(id)) return { state: "skipped", reason: refuse.get(id)! };
        held.delete(id);
        return { state: "deleted", bytes: sizes.get(id) ?? 1024 ** 2 };
      };
      return { outcomes: Object.fromEntries(ids.map((id) => [id, outcome(id)])) };
    },
  };
  const logs: string[] = [];
  let clock = now;
  const synced = new Map<Person, BundleId>();
  const people = { shared: true as const, roles: new Map([[alice, "engineer" as const], [bob, "engineer" as const]]), pylonCaps: new Map() };
  const setups = { stored: async (person: Person) => ({ bundle: synced.has(person) ? { id: synced.get(person)! } : null }) };
  const pass = cleanupPass({ registry, probes: new Map([[testNode, probe]]), policy: installPolicy(people), setups, log: (m) => logs.push(m), now: () => clock++ });
  return {
    registry, pass, dropped, refuse, unsized, observe, logs, synced,
    onSize: (next: () => unknown) => { sizing = next; }, onDrop: (next: () => unknown) => { dropping = next; }, later: (ms: number) => { clock += ms; },
  };
}

const freed = (registry: Registry, node: NodeName = testNode) => registry.cleanup.freedSince(0).get(node) ?? null;

test("a pass deletes what nothing needs with no question: old templates before old images, each once, and records the space each freed", async (t) => {
  const { registry, pass, dropped, logs } = setUp(t);
  await pass.poll();
  assert.deepEqual(dropped, [[oldTemplate.id, older]], "the previous and current image and the newest template stay");
  assert.equal(freed(registry)!.bytes, 5 * gib);
  assert.ok(logs.includes(`${testNode}: cleanup: ${oldTemplate.id} deleted, 4.0 GiB, ${older} deleted, 1.0 GiB`), logs.join("\n"));
});

test("a second pass after a delete sends nothing for what is already gone, though the node's observation still lists it", async (t) => {
  const { registry, pass, dropped } = setUp(t);
  await pass.poll();
  await pass.poll();
  assert.deepEqual(dropped, [[oldTemplate.id, older]]);
  assert.equal(freed(registry)!.bytes, 5 * gib, "each delete is recorded once");
});

test("a removed project's old templates are deleted too", async (t) => {
  const { registry, pass, dropped } = setUp(t);
  registry.projects.editProject("acme" as ProjectId, (p) => ({ ...p, removed: { at: now, by: "nLAPTOP" } }));
  await pass.poll();
  assert.ok(dropped.flat().includes(oldTemplate.id));
});

test("an artifact the probe does not size is not sent, as a Docker image a node configures is not the probe's to delete", async (t) => {
  const { pass, dropped, unsized } = setUp(t);
  unsized.add(older);
  await pass.poll();
  assert.deepEqual(dropped, [[oldTemplate.id]]);
});

test("an artifact that came into use before its batch is not sent, and is logged with why", async (t) => {
  const { registry, pass, dropped, logs, onSize } = setUp(t);
  let started: ReturnType<typeof addThread> | undefined;
  onSize(() => { started ??= addThread(registry, { firstBoot: { kind: "template", template: oldTemplate.id } }); });
  await pass.poll();
  assert.deepEqual(dropped, [[older]]);
  assert.ok(logs.includes(`${testNode}: cleanup kept ${oldTemplate.id}: pylon ${started!.pylonId} boots from it`), logs.join("\n"));
  assert.equal(freed(registry)!.bytes, gib, "only the image's delete is recorded");
});

test("an item the probe refuses is sent again on later passes, its skip is logged once, and it goes once nothing holds it", async (t) => {
  const { registry, pass, dropped, refuse, logs } = setUp(t);
  refuse.set(older, `${older} is still needed by pylon pylon-orphan`);
  await pass.poll();
  await pass.poll();
  assert.deepEqual(dropped, [[oldTemplate.id, older], [older]]);
  assert.equal(logs.filter((m) => m.includes("is still needed by pylon pylon-orphan")).length, 1, logs.join("\n"));
  assert.equal(freed(registry)!.bytes, 4 * gib, "a skip is not recorded");
  refuse.delete(older);
  await pass.poll();
  assert.deepEqual(dropped.at(-1), [older]);
  assert.equal(freed(registry)!.bytes, 5 * gib);
});

test("an offline node is left alone, as its images and templates are unknown", async (t) => {
  const { registry, pass, dropped } = setUp(t);
  registry.threads.apply({ record: "node", node: testNode, state: "offline", capacity: registry.nodes.node(testNode)!.capacity! });
  await pass.poll();
  assert.deepEqual(dropped, []);
});

test("before any image is current, no image or template is deleted", async (t) => {
  const registry = seedRegistry(testRegistry(t));
  registry.images.saveTemplate(oldTemplate);
  observeNode(registry, { artifacts: [older, oldTemplate.id] });
  const dropped: PortableArtifactId[][] = [];
  const probe = {
    artifactUsage: async () => ({ artifacts: [older, oldTemplate.id].map((id) => ({ id, bytes: gib })) }),
    dropArtifacts: async (ids: readonly PortableArtifactId[]) => { dropped.push([...ids]); return { outcomes: {} }; },
  };
  const pass = cleanupPass({ registry, probes: new Map([[testNode, probe]]), policy: soloPolicy, setups: { stored: async () => ({ bundle: null }) }, log: () => undefined, now: () => now });
  await pass.poll();
  assert.deepEqual(dropped, []);
});

test("more artifacts than one request may name go to the probe in batches, each checked again just before it goes", async (t) => {
  const { registry, pass, dropped, observe, onDrop, logs } = setUp(t);
  // Templates the registry has no record of, as a failed build leaves.
  const many = Array.from({ length: 1001 }, (_, i) => `tpl-${i.toString(36).padStart(6, "0")}` as TemplateId);
  observe([current, newest.id, ...many]);
  let started: ReturnType<typeof addThread> | undefined;
  onDrop(() => { started ??= addThread(registry, { firstBoot: { kind: "template", template: many.at(-1)! } }); });
  await pass.poll();
  assert.deepEqual(dropped.map((batch) => batch.length), [1000], "the last one, which a start took up while the first batch ran, is not sent");
  assert.ok(logs.includes(`${testNode}: cleanup kept ${many.at(-1)}: pylon ${started!.pylonId} boots from it`));
});

test("the deployer is told to delete the releases nothing keeps, and each delete it reports is recorded", async (t) => {
  const { registry, pass, logs } = setUp(t);
  assert.deepEqual(pass.releases(testNode, inventory()), [r1], "the linked release stays, and the one its last install replaced, for a rollback");
  assert.deepEqual(pass.releases(testNode, inventory({ [r1]: 99 })), [], "a controller runs from it");
  assert.deepEqual(pass.releases(testNode, inventory({}, ["0".repeat(40), r1, r2, r3])), ["0".repeat(40), r1], "a release a deploy left behind joins at once");
  assert.deepEqual(registry.releases.releaseInventory(testNode), inventory({}, ["0".repeat(40), r1, r2, r3]), "the inventory is stored");

  pass.releases(testNode, inventory({ [r1]: 99 }, [r1, r2, r3]), {
    ["0".repeat(40)]: { state: "deleted", bytes: 1000 },
    [r1]: { state: "skipped", reason: "process 99 runs from it" },
  });
  assert.equal(freed(registry)!.bytes, 1000, "only the delete is recorded");
  assert.ok(logs.includes(`${testNode}: cleanup: release ${"0".repeat(40)} deleted, 1000 bytes, release ${r1} skipped: process 99 runs from it`), logs.join("\n"));
});

test("the release before the one each link runs is kept: the one its journal says it replaced, or else the newest installed before it", (t) => {
  const { pass } = setUp(t);
  const five = ["1", "2", "3", "4", "5"].map((n) => n.repeat(40));
  const at = (links: ReleaseInventory["links"], replaced: ReleaseInventory["replaced"] = { probe: null, control: null }, running = {}): ReleaseInventory =>
    ({ releases: five.map((name, i) => ({ name, commit: name, bytes: 100, installedAt: i * 1000 })), links, replaced, running });
  const [n1, n2, n3, n4, n5] = five as [string, string, string, string, string];
  const all = { current: n5, "control-current": n5, "deployer-current": n5 };
  assert.deepEqual(pass.releases(testNode, at(all)), [n1, n2, n3], "every link runs n5, so n4 stays for a rollback");
  assert.deepEqual(pass.releases(testNode, at({ ...all, "control-current": n3 })), [n1], "the probe's link keeps n5 and n4, the control plane's n3 and n2");
  assert.deepEqual(pass.releases(testNode, at(all, { probe: n2, control: null })), [n1, n3], "the probe's last install replaced n2, and the control plane, with no journal, keeps n4");
  assert.deepEqual(pass.releases(testNode, at(all, undefined, { [n1]: 4242 })), [n2, n3], "a controller runs from n1");
});

test("each node's cleanup runs beside the others', so a probe that does not answer holds up only its own node", async (t) => {
  const registry = seedRegistry(testRegistry(t), { nodes: [testNode, "infra-testbench" as NodeName] });
  for (const id of [older, previous, current]) { registry.images.saveImage(testImage({ id }), null); registry.images.setCurrentImage(id); }
  for (const node of [testNode, "infra-testbench" as NodeName]) observeNode(registry, { node, artifacts: [older, previous, current] });
  // The first node a pass reaches, so a pass that took one node at a time would never reach the other.
  const stalled = "infra-testbench" as NodeName;
  const stuck = Promise.withResolvers<void>();
  const dropped: NodeName[] = [];
  const probe = (node: NodeName) => ({
    artifactUsage: async () => {
      if (node === stalled) await stuck.promise;
      return { artifacts: [older, previous, current].map((id) => ({ id, bytes: gib })) };
    },
    dropArtifacts: async (ids: readonly PortableArtifactId[]) => {
      dropped.push(node);
      return { outcomes: Object.fromEntries(ids.map((id): [string, DeleteOutcome] => [id, { state: "deleted", bytes: gib }])) };
    },
  });
  const pass = cleanupPass({
    registry, probes: new Map([testNode, "infra-testbench" as NodeName].map((n) => [n, probe(n)])), policy: soloPolicy,
    setups: { stored: async () => ({ bundle: null }) }, log: () => undefined, now: () => now,
  });
  const running = pass.poll();
  for (let i = 0; i < 50 && dropped.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(dropped, [testNode], "rj-firebat deleted while infra-testbench's probe stalls");
  stuck.resolve();
  await running;
  assert.deepEqual(dropped, [testNode, stalled]);
  assert.deepEqual(Object.fromEntries(registry.cleanup.freedSince(0)), { [stalled]: { bytes: gib, last: now }, [testNode]: { bytes: gib, last: now } });
});

const [b1, b2] = ["bnd-00000000000a", "bnd-00000000000b"] as BundleId[] as [BundleId, BundleId];
const naming = (registry: Registry, bundle: BundleId, node: NodeName = testNode) =>
  addThread(registry, { node, thread: { owner: alice }, boot: { ownerSetup: { person: alice, files: [], bundle: { id: bundle, sha256: "0".repeat(64) } } } });
const bundlesDropped = (dropped: PortableArtifactId[][]) => dropped.filter((ids) => ids.every((id) => id.startsWith("bnd-")));

test("an old bundle is dropped once the thread of the last pylon that names it is deleted, and is not recorded as freed space", async (t) => {
  const { registry, pass, dropped, observe } = setUp(t);
  observe([current, previous, newest.id, b1]);
  const thread = naming(registry, b1);
  await pass.poll();
  assert.deepEqual(bundlesDropped(dropped), [], "an active pylon names it");
  registry.threads.setThreadStatus(thread.id, "deleted");
  await pass.poll();
  assert.deepEqual(bundlesDropped(dropped), [[b1]]);
  assert.equal(freed(registry), null);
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

test("a node whose bundles a start holds is skipped, and its bundles drop on the next pass once the start lets go", async (t) => {
  const { registry, pass, dropped, observe, synced } = setUp(t);
  synced.set(alice, b2);
  observe([...artifacts, b1]);
  const release = await registry.bundles.hold(testNode);
  await pass.poll();
  assert.deepEqual(bundlesDropped(dropped), [], "the start has not saved its pylon yet");
  release();
  await pass.poll();
  assert.deepEqual(bundlesDropped(dropped), [[b1]]);
});

test("a start during a drop puts its bundle only once the drop returns, and the bundle stays though its owner synced away before the pylon was saved", async (t) => {
  const { registry, pass, dropped, observe, synced, onDrop } = setUp(t);
  observe([current, previous, newest.id, b1]);
  const order: string[] = [];
  let start: Promise<() => void> | undefined;
  onDrop(async () => {
    onDrop(() => {});
    synced.set(alice, b1);
    start = registry.bundles.hold(testNode).then((release) => { order.push("the start puts its bundle"); return release; });
    synced.set(alice, b2);
    await new Promise((resolve) => setImmediate(resolve));
    order.push("the drop returns");
  });
  await pass.poll();
  const release = await start!;
  assert.deepEqual(order, ["the drop returns", "the start puts its bundle"]);
  assert.deepEqual(bundlesDropped(dropped), [[b1]]);
  observe([current, previous, newest.id, b1]);
  await pass.poll();
  assert.deepEqual(bundlesDropped(dropped), [[b1]], "no drop while the start holds the node, though nothing names or keeps the bundle yet");
  naming(registry, b1);
  release();
  await pass.poll();
  assert.deepEqual(bundlesDropped(dropped), [[b1]], "its pylon names it now");
});

test("a bundle drop the probe refuses is sent again on the next pass", async (t) => {
  const { pass, dropped, observe, refuse, logs } = setUp(t);
  observe([current, previous, newest.id, b1]);
  refuse.set(b1, "a create still needs it");
  await pass.poll();
  refuse.delete(b1);
  await pass.poll();
  assert.deepEqual(bundlesDropped(dropped), [[b1], [b1]]);
  assert.ok(logs.some((m) => m.includes(`${b1} skipped: a create still needs it`)));
});

test("held bundles change neither which images and templates go nor their order", async (t) => {
  const { pass, dropped, observe } = setUp(t);
  observe([...artifacts, b1, b2]);
  await pass.poll();
  assert.deepEqual(dropped.filter((ids) => !ids.some((id) => id.startsWith("bnd-"))), [[oldTemplate.id, older]]);
});

test("more bundles than one request may name go to the probe in batches", async (t) => {
  const { pass, dropped, observe } = setUp(t);
  const many = Array.from({ length: 1_001 }, (_, i) => `bnd-${i.toString(16).padStart(12, "0")}` as BundleId);
  observe([current, previous, newest.id, ...many]);
  await pass.poll();
  assert.deepEqual(bundlesDropped(dropped).map((ids) => ids.length), [1_000, 1]);
});

test("the people's setups are read once a pass, however many batches of bundles it drops", async (t) => {
  const { registry, dropped, observe } = setUp(t);
  const many = Array.from({ length: 2_001 }, (_, i) => `bnd-${i.toString(16).padStart(12, "0")}` as BundleId);
  observe([...artifacts, ...many]);
  let reads = 0;
  const probe = { artifactUsage: async () => ({ artifacts: [] }), dropArtifacts: async (ids: readonly PortableArtifactId[]) => { dropped.push([...ids]); return { outcomes: {} }; } };
  const people = { shared: true as const, roles: new Map([[alice, "engineer" as const], [bob, "engineer" as const]]), pylonCaps: new Map() };
  const setups = { stored: async () => { reads++; return { bundle: null }; } };
  const pass = cleanupPass({ registry, probes: new Map([[testNode, probe]]), policy: installPolicy(people), setups, log: () => undefined, now: () => now });
  await pass.poll();
  assert.deepEqual(bundlesDropped(dropped).map((ids) => ids.length), [1_000, 1_000, 1]);
  assert.equal(reads, 2, "each person's setup once, not once a batch");
  await pass.poll();
  assert.equal(reads, 4, "a later pass reads them again");
});

test("on a solo install, cleanup drops unreferenced setup bundles while keeping operator's current bundle", async (t) => {
  const registry = seedRegistry(testRegistry(t), { nodes: [testNode] });
  registry.images.saveImage(testImage({ id: current }), null);
  registry.images.setCurrentImage(current);
  observeNode(registry, { node: testNode, artifacts: [current, b1, b2] });
  const dropped: PortableArtifactId[][] = [];
  const probe = { artifactUsage: async () => ({ artifacts: [] }), dropArtifacts: async (ids: readonly PortableArtifactId[]) => { dropped.push([...ids]); return { outcomes: Object.fromEntries(ids.map((id) => [id, { state: "deleted" as const, bytes: 0 }])) }; } };
  const pass = cleanupPass({
    registry, probes: new Map([[testNode, probe]]), policy: soloPolicy,
    setups: { stored: async (person: Person) => ({ bundle: person === "operator" ? { id: b2 } : null }) },
    log: () => undefined, now: () => now,
  });
  await pass.poll();
  assert.deepEqual(bundlesDropped(dropped), [[b1]], "unreferenced b1 dropped, operator's current b2 kept");
});
