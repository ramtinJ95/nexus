/** Auto placement weighs a node by the memory its host has free, as well as by what its pylons have committed. */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { NodeName, PylonId, ThreadId } from "../foundation/ids.ts";
import type { HealthSample } from "./node-metrics.ts";
import type { NodeRecord } from "./node-store.ts";
import type { StoredPylon } from "./thread-store.ts";
import type { Thread } from "../contract/threads.ts";
import type { Room } from "../contract/threads.ts";
import { runningPylon, stoppedPylon, testCapacity, testObservation } from "../test-support/kit.ts";
import { NoRoom, Refusal } from "./refusal.ts";
import { freeHeldRoom, memoryShort, placeAuto, placeNear, placementReport, weighNodes } from "./placement.ts";
import { elsewhere, wakeShort } from "./fair-share.ts";
import { backoffMs } from "./reconcile.ts";
import { checkCaller, reviewerCaller, verifyCaller } from "./agent-protocol.ts";
import { alice, bob, image as testImage, observeNode, sharedProject, testApi, withImage } from "../test-support/api-kit.ts";
import { tailnet } from "../test-support/people.ts";
import { peopleOf, pylonCapOf } from "./people.ts";
import type { ImageId, Person } from "../foundation/ids.ts";

const image = "img-0123456789ab";
const need = (memoryGiB = 4) => ({
  image, resources: { cpus: 2, memoryGiB, diskGiB: 10 }, network: { allowedHosts: [], secrets: [] },
  repo: { kind: "empty", branch: "main" }, dotfiles: { repo: "https://github.com/ramtin/dotfiles.git", ref: "main" },
}) as unknown as Parameters<typeof placeAuto>[1];

interface FakeNode {
  name: string; total: number; committed: number; free?: number | "unread"; readAgoMs?: number; reserved?: number | undefined;
  /** The disk the node has free, 200 GiB unless given. */
  diskFree?: number;
  /** A pylon-vm probe, which reports its pylons' filesystem and names their processes in a health read. */
  pylonVm?: true | undefined;
  /** VMs the probe reports and commits but the registry has not placed, as the health read names them. */
  orphans?: { id: string; residentGiB: number }[];
  /** `held` is a builder idle past the idle policy whose review holds it up for its findings. */
  /** `capped` waits stopped for its owner's pylon cap, so placement counts none of its room. */
  pylons?: { id: string; memoryGiB: number; residentGiB: number; observed?: false; read?: false; held?: true; capped?: true }[];
}

function fakeRegistry(nodes: FakeNode[]) {
  const now = Date.now();
  const released = new Set<string>();
  const record = (n: FakeNode): NodeRecord => {
    const capacity = testCapacity({ memoryGiB: n.total, committedMemoryGiB: n.committed, diskFreeGiB: n.diskFree ?? 200,
      ...n.pylonVm && { disks: [{ paths: ["/var/lib/nexus/pylons"], totalGiB: 500, freeGiB: n.diskFree ?? 200, pylons: true }] } });
    return { name: n.name as NodeName, tailnetHost: `${n.name}.ts.net`, tailnetNodeId: `n${n.name}`, state: "online", capacity,
      observation: testObservation(n.name as NodeName, { capacity, artifacts: [image], pylons: [...(n.pylons ?? []).filter((p) => p.observed !== false), ...n.orphans ?? []].map((p) => ({ pylonId: `pylon-${p.id}` as PylonId, phase: "booting" })) }) } as NodeRecord;
  };
  const sample = (n: FakeNode): HealthSample | null => n.free === undefined ? null : {
    at: now - (n.readAgoMs ?? 0),
    values: { ...n.free === "unread" ? {} : { memAvailable: n.free }, ...Object.fromEntries((n.pylons ?? []).filter((p) => p.read !== false).map((p) => [`pylonResident:pylon-${p.id}:${p.id}`, p.residentGiB])),
      ...Object.fromEntries((n.orphans ?? []).map((p) => [`pylonResident:pylon-${p.id}:`, p.residentGiB])) },
  };
  const byName = new Map(nodes.map((n) => [n.name, n]));
  // Each pylon's thread is active, so one its node has yet to report is about to boot there.
  const pylonsWithThreadsOn = (name: NodeName) => (byName.get(name)?.pylons ?? []).map((p) => ({
    pylon: { pylonId: `pylon-${p.id}` as PylonId, failed: null, retrying: false, boot: { resources: { cpus: 2, memoryGiB: p.memoryGiB, diskGiB: 10 } } } as unknown as StoredPylon,
    thread: { id: p.id, status: "active", agentTurnRunning: false, working: false, ...p.held
      ? { lastAgentActivityAt: now - 3_600_000, lastHumanActivityAt: now - 3_600_000, ...!released.has(p.id) && { awaitedUntil: now + 600_000 } }
      : { lastAgentActivityAt: now, lastHumanActivityAt: now } } as unknown as Thread,
  }));
  return {
    now: () => now,
    nodes: { nodes: () => nodes.map(record), node: (name: NodeName) => nodes.map(record).find((n) => n.name === name) },
    nodeMetrics: { latestHealthSample: (name: string) => { const n = byName.get(name); return n === undefined ? null : sample(n); } },
    threads: {
      pylonsWithStatusOn: (name: NodeName) => (byName.get(name)?.pylons ?? []).map((p) => ({
        pylon: { pylonId: `pylon-${p.id}` as PylonId, boot: { resources: { cpus: 2, memoryGiB: p.memoryGiB, diskGiB: 10 } } } as StoredPylon, status: "active" as const,
      })),
      pylonsWithThreadsOn,
      // Every fake pylon's thread is open, so each is among those that are up or may come up.
      pylonsWithThreadsAmong: pylonsWithThreadsOn,
      pylonsWithHeldThreadsOn: (name: NodeName) => pylonsWithThreadsOn(name).filter(({ thread }) => thread.awaitedUntil !== undefined),
    },
    placement: {
      releaseHold: (thread: ThreadId) => { released.add(thread); },
      reserved: (name: NodeName): Room[] => { const r = byName.get(name)?.reserved; return r === undefined ? [] : [{ cpus: 0, memoryGiB: r, diskGiB: 0 }]; },
      heldFor: (pylon: PylonId) => nodes.some((n) => n.pylons?.some((p) => p.capped && `pylon-${p.id}` === pylon)) ? "cap" as const : null,
    },
  };
}

test("auto passes over a node whose host has too little memory free, however little its pylons commit, and says so", () => {
  const registry = fakeRegistry([
    { name: "infra-testbench", total: 31.2, committed: 8, free: 2.2 },
    { name: "rj-firebat", total: 22.8, committed: 12, free: 9 },
  ]);
  const placement = placeAuto(registry, need());
  assert.equal(placement.node, "rj-firebat");
  assert.deepEqual(placement.how === "auto" && placement.weighed, [
    { node: "infra-testbench", refused: "has 2.2 GiB of memory free, and the pylon needs 4 GiB with 1 GiB to spare" },
    { node: "rj-firebat", left: { cpus: 14, memoryGiB: 5, diskGiB: 190 } },
  ], "rj-firebat's room is the 5 GiB its host has free after the pylon, under the 6.8 its commitments leave");
});

test("a start no node has free memory for fails with each node's reason", () => {
  const registry = fakeRegistry([{ name: "a", total: 32, committed: 0, free: 4.5 }, { name: "b", total: 32, committed: 0, free: 3 }]);
  assert.throws(() => placeAuto(registry, need()), (err: unknown) => err instanceof Refusal && err.kind === "conflict"
    && err.message === "no node can run this pylon: a has 4.5 GiB of memory free, and the pylon needs 4 GiB with 1 GiB to spare; b has 3 GiB of memory free, and the pylon needs 4 GiB with 1 GiB to spare; nearest node: a needs 0.5 GiB more memory");
  assert.equal(placeAuto(registry, need(3.5)).node, "a", "1 GiB to spare is enough");
});

test("a start refused for room alone is a NoRoom, which room that frees can end, and one no node could ever take is not", () => {
  const full = fakeRegistry([{ name: "a", total: 32, committed: 30 }, { name: "b", total: 8, committed: 9 }]);
  assert.throws(() => placeAuto(full, need()), (err: unknown) => err instanceof NoRoom);
  assert.throws(() => placeNear(full, need(), "a" as NodeName, true), (err: unknown) => err instanceof NoRoom);
  assert.deepEqual(weighNodes(full, need()).weighed, [
    { node: "a", refused: "has 30 of 32 GiB of memory committed, and the pylon needs 4" }, { node: "b", refused: "is overcommitted, with 9 of 8 GiB of memory committed" },
  ], "what a node refused for stays as the thread's placement records it");
  const kvm = { ...need(), resources: { ...need().resources, nestedVirtualization: true as const } };
  assert.throws(() => placeAuto(fakeRegistry([{ name: "a", total: 32, committed: 0 }]), kvm), (err: unknown) => err instanceof Refusal && !(err instanceof NoRoom)
    && /a cannot give a pylon KVM of its own/.test(err.message));
  assert.throws(() => placeAuto(fakeRegistry([{ name: "a", total: 32, committed: 0 }]), { ...need(), image: "img-elsewhere" }), (err: unknown) => err instanceof Refusal && !(err instanceof NoRoom));
  assert.throws(() => placeAuto(fakeRegistry([{ name: "small", total: 8, committed: 0 }]), need(8)), (err: unknown) => err instanceof Refusal && !(err instanceof NoRoom)
    && err.message === "no node can run this pylon: small has 8 GiB of memory, and the pylon needs 8 GiB with 1 GiB to spare", "a pylon no node could hold even empty never waits for room");
  assert.throws(() => placeAuto(fakeRegistry([{ name: "a", total: 32, committed: 30, pylonVm: true, diskFree: 20 }]), need()), (err: unknown) => err instanceof Refusal && !(err instanceof NoRoom)
    && /a has 20.0 of 500.0 GiB free on the filesystem/.test(err.message), "pausing pylons frees no disk, so a node short of disk and memory is no wait for room");
});

test("auto ranks nodes by the smaller of the memory their commitments and their host leave", () => {
  const registry = fakeRegistry([
    { name: "roomy-on-paper", total: 64, committed: 0, free: 10 },
    { name: "tight-on-paper", total: 32, committed: 16, free: 20 },
  ]);
  const { best, weighed } = weighNodes(registry, need());
  assert.equal(best, "tight-on-paper");
  assert.deepEqual(weighed.map((w) => "left" in w && w.left.memoryGiB), [6, 12]);
});

test("free memory counts what the node's pylons have yet to touch and what pylons about to boot there will take", () => {
  const nodes = (reserved?: number): FakeNode[] => [
    { name: "a", total: 64, committed: 8, free: 14, reserved, pylons: [{ id: "th-aaaaaaaaaaaa", memoryGiB: 8, residentGiB: 2 }, { id: "th-bbbbbbbbbbbb", memoryGiB: 4, residentGiB: 4.3 }] },
  ];
  assert.deepEqual(weighNodes(fakeRegistry(nodes()), need()).weighed, [{ node: "a", left: { cpus: 14, memoryGiB: 4, diskGiB: 190 } }],
    "the 8 GiB guest will take 6 GiB more, and the 4 GiB one whose controller holds more than its size takes no more");
  assert.deepEqual(weighNodes(fakeRegistry(nodes(4)), need()).weighed, [{
    node: "a", refused: "has 14 GiB of memory free, less 6 GiB its pylons have yet to touch and 4 GiB for pylons about to boot there, and the pylon needs 4 GiB with 1 GiB to spare",
  }]);
});

test("a pylon the health read names before the observation does counts once, by all it asked for", () => {
  const registry = fakeRegistry([{ name: "a", total: 64, committed: 0, free: 14, pylons: [{ id: "th-aaaaaaaaaaaa", memoryGiB: 8, residentGiB: 2, observed: false }] }]);
  assert.deepEqual(weighNodes(registry, need()).weighed, [{ node: "a", left: { cpus: 12, memoryGiB: 2, diskGiB: 180 } }]);
});

test("a pylon the node reports that booted after its health read holds all its memory, on a node whose probe names its pylons", () => {
  const node = (over: Partial<FakeNode>, read?: false): FakeNode =>
    ({ name: "a", total: 32, committed: 8, free: 14, readAgoMs: 30_000, pylons: [{ id: "th-aaaaaaaaaaaa", memoryGiB: 8, residentGiB: 0.3, ...read === false && { read } }], ...over });
  assert.deepEqual(weighNodes(fakeRegistry([node({ pylonVm: true }, false)]), need(8)).weighed, [{
    node: "a", refused: "has 14 GiB of memory free, less 8 GiB its pylons have yet to touch, and the pylon needs 8 GiB with 1 GiB to spare",
  }]);
  assert.deepEqual(weighNodes(fakeRegistry([node({ pylonVm: true })]), need(8)).weighed, [{
    node: "a", refused: "has 14 GiB of memory free, less 7.7 GiB its pylons have yet to touch, and the pylon needs 8 GiB with 1 GiB to spare",
  }], "a read after its boot counts what it has yet to touch");
  assert.deepEqual(weighNodes(fakeRegistry([node({}, false)]), need(8)).weighed, [{ node: "a", left: { cpus: 14, memoryGiB: 6, diskGiB: 190 } }],
    "a probe that cannot name its pylons, as Docker's, leaves no read to tell, so the pylon counts as all touched");
});

test("orphaned VMs on a node whose probe names its pylons are yet to take what the probe commits for them", () => {
  const orphan = (residentGiB: number | null): FakeNode => ({ name: "a", total: 32, committed: 8, free: 10, pylonVm: true, orphans: residentGiB === null ? [] : [{ id: "th-orphanorphan", residentGiB }] });
  assert.deepEqual(weighNodes(fakeRegistry([orphan(1)]), need()).weighed, [{
    node: "a", refused: "has 10 GiB of memory free, less 7 GiB its pylons have yet to touch, and the pylon needs 4 GiB with 1 GiB to spare",
  }], "an 8 GiB orphan holding 1 GiB will take 7 more");
  assert.deepEqual(weighNodes(fakeRegistry([orphan(null)]), need()).weighed, [{
    node: "a", refused: "has 10 GiB of memory free, less 8 GiB its pylons have yet to touch, and the pylon needs 4 GiB with 1 GiB to spare",
  }], "one the read did not name booted since it");
  assert.deepEqual(weighNodes(fakeRegistry([{ ...orphan(1), pylonVm: undefined }]), need()).weighed, [{ node: "a", left: { cpus: 14, memoryGiB: 6, diskGiB: 190 } }],
    "a probe that cannot name its pylons leaves no read to tell");
});

test("a node with no fresh reading of its free memory is weighed by its commitments alone", () => {
  const unread: FakeNode[] = [
    { name: "never-read", total: 32, committed: 20 },
    { name: "no-meminfo", total: 32, committed: 20, free: "unread" },
    { name: "stale", total: 32, committed: 20, free: 0.5, readAgoMs: 10 * 60_000 },
  ];
  assert.deepEqual(weighNodes(fakeRegistry(unread), need()).weighed.map((w) => "left" in w && w.left.memoryGiB), [8, 8, 8]);
});

test("a review's start beside its builder goes elsewhere once the builder's host has too little memory free, and waits for room when no node has it", () => {
  const registry = fakeRegistry([{ name: "builder", total: 32, committed: 4, free: 3 }, { name: "other", total: 32, committed: 4, free: 20 }]);
  assert.deepEqual(placeNear(registry, need(), "builder" as NodeName).node, "other");
  assert.throws(() => placeNear(fakeRegistry([{ name: "builder", total: 32, committed: 4, free: 3 }]), need(), "builder" as NodeName), (err: unknown) => err instanceof NoRoom && /^no node has room for this pylon: builder has 3 GiB of memory free/.test(err.message),
    "with no node to take it, it waits for room rather than overcommit the builder's host");
  assert.throws(() => placeNear(fakeRegistry([{ name: "builder", total: 32, committed: 30, free: 20 }]), need(), "builder" as NodeName), (err: unknown) => err instanceof NoRoom && /builder has 30 of 32 GiB of memory committed, and the pylon needs 4/.test(err.message),
    "nor past what the builder's host commits");
  assert.throws(() => placeNear(fakeRegistry([{ name: "builder", total: 32, committed: 4, free: 3 }]), need(), "builder" as NodeName, true), /no node has room for this pylon: builder has 3 GiB of memory free/,
    "a start that asks for room never overcommits the builder's host");
});

test("a wake counts a held builder's memory until its node reports it freed, so it waits while the released builder pauses", () => {
  const now = Date.now();
  const builder = (id: string) => ({ pylon: { pylonId: id, failed: null, boot: { resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 } } },
    thread: { status: "active", agentTurnRunning: false, lastAgentActivityAt: 0, lastHumanActivityAt: 0, awaitedUntil: now + 60_000 } });
  const registry = {
    now: () => now,
    placement: { reserved: () => [] },
    threads: { pylonsSpawningOn: () => [], pylonsWithHeldThreadsOn: () => [builder("pylon-held-1"), builder("pylon-held-2")] },
  } as unknown as Parameters<typeof wakeShort>[0];
  const waking = { pylonId: "pylon-wake", node: "small", submitted: null, retrying: false, boot: { resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 } } } as unknown as Parameters<typeof wakeShort>[1];
  const observed = (committedMemoryGiB: number) => ({ pylons: [], capacity: { memoryGiB: 16, committedMemoryGiB } }) as unknown as Parameters<typeof wakeShort>[2];
  assert.equal(wakeShort(registry, waking, observed(16))?.why, "small has 16 of 16 GiB of memory committed, and the pylon needs 4 GiB", "two held builders still hold their 16 GiB");
  assert.equal(wakeShort(registry, waking, observed(12)), null, "once the node reports one paused, the wake fits");
});

test("no order of starts, boots, pauses, wakes and deletes commits more memory than a node has, whichever way each start came to its node", () => {
  const now = Date.now();
  const sizes: Record<string, number> = { small: 16, middle: 24, large: 32 };
  const names = Object.keys(sizes) as NodeName[];
  // `at` is what the node holds of the pylon, and `seen` what its last report said of it.
  interface Drawn { id: string; node: NodeName; memoryGiB: number; wants: boolean; at: "placed" | "spawning" | "up" | "stopped"; seen: "up" | "stopped" | null; made: number }
  // On a shared install a start short of room is made and waits in its node's line, so only the planner's check holds it.
  for (const shared of [false, true]) {
    // A fixed seed, so a run that fails fails again.
    let seed = 20261114;
    const random = () => {
      seed = seed + 0x6d2b79f5 | 0;
      let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 2 ** 32;
    };
    const pick = <T>(of: readonly T[]): T => of[Math.floor(random() * of.length)]!;
    let pylons: Drawn[] = [];
    const reported = new Map(names.map((name) => [name, 0]));
    const line = new Set<string>();
    const stored = (p: Drawn) => ({ pylonId: `pylon-${p.id}` as PylonId, node: p.node, failed: null, retrying: false, boot: { resources: { cpus: 2, memoryGiB: p.memoryGiB, diskGiB: 10 } } }) as unknown as StoredPylon;
    const placed = (node: NodeName) => pylons.filter((p) => p.node === node).map((p) => ({
      pylon: stored(p),
      thread: { id: p.id, owner: "alice", title: p.id, status: "active", agentTurnRunning: false, createdAt: p.made, lastAgentActivityAt: p.wants ? now : 0, lastHumanActivityAt: p.wants ? now : 0 } as unknown as Thread,
    }));
    const record = (name: NodeName): NodeRecord => {
      const capacity = testCapacity({ memoryGiB: sizes[name]!, committedMemoryGiB: reported.get(name)!, diskFreeGiB: 100_000 });
      const seen = pylons.filter((p) => p.node === name && p.seen !== null).map((p) => p.seen === "up" ? runningPylon(stored(p).pylonId) : stoppedPylon(stored(p).pylonId));
      return { name, tailnetHost: `${name}.ts.net`, tailnetNodeId: `n${name}`, state: "online", capacity, observation: testObservation(name, { capacity, artifacts: [image], pylons: seen }) } as NodeRecord;
    };
    const registry = {
      now: () => now,
      nodes: { nodes: () => names.map(record), node: record },
      nodeMetrics: { latestHealthSample: () => null },
      threads: {
        pylonsWithThreadsOn: placed, pylonsWithThreadsAmong: placed, pylonsWithHeldThreadsOn: () => [], bootHold: () => undefined,
        pylonsSpawningOn: (node: NodeName) => pylons.filter((p) => p.node === node && p.at === "spawning").map(stored),
      },
      placement: { reserved: () => [], heldFor: () => null, inLine: (node: NodeName) => pylons.filter((p) => p.node === node && line.has(p.id)).map((p) => stored(p).pylonId) },
    } as unknown as Parameters<typeof placeAuto>[0] & Parameters<typeof wakeShort>[0];
    const counts = { started: 0, refused: 0, booted: 0, held: 0 };

    for (let step = 0; step < 6000; step++) {
      const roll = random();
      const one = (fits: (p: Drawn) => boolean) => { const of = pylons.filter(fits); return of.length === 0 ? undefined : pick(of); };
      if (roll < 0.2) {
        const memoryGiB = pick([2, 4, 8, 12, 40]);
        const way = pick(["auto", "named", "near"] as const);
        const beside = pick(names);
        try {
          const placement = way === "auto" ? placeAuto(registry, need(memoryGiB), shared) : way === "near" ? placeNear(registry, need(memoryGiB), beside, false, shared) : { how: "named" as const, node: beside };
          // As startThread does: `auto` alone has weighed the memory of the node it gives.
          const tight = placement.how === "auto" ? null : memoryShort(registry, placement.node, need(memoryGiB));
          if (tight !== null && !(tight.frees && shared)) throw new Refusal("conflict", tight.why);
          pylons.push({ id: `p${step}`, node: placement.node, memoryGiB, wants: true, at: "placed", seen: null, made: step });
          counts.started++;
          const toBoot = pylons.filter((q) => q.node === placement.node && q.wants && q.seen !== "up").reduce((gib, q) => gib + q.memoryGiB, 0);
          if (!shared) assert.ok(reported.get(placement.node)! + toBoot <= sizes[placement.node]!, `step ${step}: a ${way} start of ${memoryGiB} GiB left ${placement.node} with ${reported.get(placement.node)} GiB committed and ${toBoot} to boot`);
        } catch (err) {
          if (!(err instanceof Refusal)) throw err;
          counts.refused++;
        }
      } else if (roll < 0.45) {
        // The planner's pass over a pylon that is to be up and that its node does not report up.
        const p = one((p) => p.wants && p.seen !== "up" && (p.at === "placed" || p.at === "stopped"));
        const short = p === undefined ? null : wakeShort(registry, stored(p), record(p.node).observation!, shared ? { cap: null } : null);
        if (p !== undefined && short === null) { p.at = "spawning"; line.delete(p.id); counts.booted++; }
        if (p !== undefined && short !== null) { if (short.for === "memory") line.add(p.id); counts.held++; }
      } else if (roll < 0.65) {
        // A node's report. A boot under way may not have reached it yet.
        const node = pick(names);
        for (const q of pylons.filter((q) => q.node === node)) {
          if (q.at === "spawning" && random() < 0.5) q.at = "up";
          q.seen = q.at === "up" ? "up" : q.at === "placed" || q.seen === null ? null : "stopped";
        }
        reported.set(node, pylons.filter((q) => q.node === node && q.at === "up").reduce((gib, q) => gib + q.memoryGiB, 0));
      } else if (roll < 0.8) {
        const p = one((p) => p.at === "up");
        if (p !== undefined) { p.at = "stopped"; p.wants = false; }
      } else if (roll < 0.9) {
        const p = one((p) => !p.wants);
        if (p !== undefined) p.wants = true;
      } else {
        const p = one((p) => p.at === "placed" || p.at === "stopped");
        pylons = pylons.filter((q) => q !== p);
        if (p !== undefined) line.delete(p.id);
      }
      for (const name of names) {
        const holds = pylons.filter((q) => q.node === name && (q.at === "spawning" || q.at === "up")).reduce((gib, q) => gib + q.memoryGiB, 0);
        assert.ok(holds <= sizes[name]!, `step ${step}: ${name} holds ${holds} of its ${sizes[name]} GiB`);
      }
    }
    for (const [what, count] of Object.entries(counts)) assert.ok(count > 100, `the run ${what} ${count} times${shared ? " on a shared install" : ""}`);
  }
});

test("a move weighs the other nodes by their free memory too", () => {
  const registry = fakeRegistry([{ name: "from", total: 64, committed: 0, free: 60 }, { name: "full", total: 64, committed: 0, free: 2 }, { name: "to", total: 16, committed: 0, free: 10 }]);
  assert.equal(weighNodes(registry, need(), "from" as NodeName).best, "to");
});

test("a start with --node auto, one that names the node and one on its project's pinned default all fail with the node's memory as the reason", async (t) => {
  const s = await withImage(t);
  observeNode(s, "infra-testbench", { total: 31.2, committed: 8 });
  s.registry.nodeMetrics.recordHealthSample("infra-testbench", { at: Date.now(), values: { memAvailable: 2.2 } });
  const refused = await s.call("POST", "/v1/threads", { project: "acme", title: "Nowhere", node: "auto" });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, "no node can run this pylon: infra-testbench has 2.2 GiB of memory free, and the pylon needs 4 GiB with 1 GiB to spare; rj-firebat is offline; nearest node: infra-testbench needs 2.8 GiB more memory");
  const named = await s.call("POST", "/v1/threads", { project: "acme", title: "Pinned", node: "infra-testbench" });
  assert.deepEqual([named.status, named.body.error], [409, "infra-testbench has 2.2 GiB of memory free, and the pylon needs 4 GiB with 1 GiB to spare; infra-testbench needs 2.8 GiB more memory"]);
  observeNode(s, "infra-testbench", { total: 31.2, committed: 29 });
  assert.equal((await s.call("PATCH", "/v1/projects/acme", { defaultNode: "infra-testbench" })).status, 200);
  const pinned = await s.call("POST", "/v1/threads", { project: "acme", title: "Default" });
  assert.deepEqual([pinned.status, pinned.body.error], [409, "infra-testbench has 29 of 31.2 GiB of memory committed, and the pylon needs 4; infra-testbench needs 2.8 GiB more memory"]);
  const huge = await s.call("POST", "/v1/threads", { project: "acme", title: "Huge", node: "infra-testbench", resources: { memoryGiB: 32 } });
  assert.deepEqual([huge.status, huge.body.error], [409, "infra-testbench has 31.2 GiB of memory, and the pylon needs 32 GiB with 1 GiB to spare"], "a pylon the node could never hold is refused, not left to wait");
  assert.equal(s.registry.threads.threads().length, 0, "no refused start made a thread");
});

test("on a shared install a start no node has room for now is made and held, naming the memory it is short, and one no node could ever take is still refused", async (t) => {
  const login = tailnet.alice.UserProfile!.LoginName as Person;
  const people = peopleOf({ [login]: "admin", [tailnet.bob.UserProfile!.LoginName]: "engineer" });
  const s = await testApi(t, { people });
  s.callAs(alice);
  assert.equal((await s.call("POST", "/v1/projects", sharedProject)).status, 201);
  assert.equal((await s.call("POST", "/v1/images", testImage)).status, 201);
  s.registry.images.setCurrentImage(testImage.id as ImageId);
  observeNode(s, "rj-firebat", { total: 16, committed: 14 });
  const held = async (body: object) => {
    const started = await s.call("POST", "/v1/threads", { project: "acme", claude: "Alice's work", ...body });
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const pylon = s.registry.threads.pylon((started.body as Thread).pylonId)!;
    assert.equal(pylon.node, "rj-firebat");
    const why = () => {
      const short = wakeShort(s.registry, pylon, s.registry.nodes.node("rj-firebat" as NodeName)!.observation!, { cap: pylonCapOf(people, login) });
      s.registry.placement.holdFor(pylon.pylonId, pylon.node, short?.for ?? null);
      return short?.why ?? null;
    };
    const release = s.registry.placement.reserve(pylon.pylonId, pylon.node, pylon.boot.resources);
    const reserving = why();
    release();
    assert.equal(reserving, why(), "a start's first pass, which runs before its reservation goes, counts its memory once");
    return reserving;
  };
  assert.equal(await held({ node: "auto" }), "rj-firebat has 14 of 16 GiB of memory committed, and the pylon needs 4 GiB, so it waits for memory, 2 GiB short", "an auto start waits on the node nearest to having room");
  assert.equal(await held({}), "rj-firebat has 14 of 16 GiB of memory committed, and the pylon needs 4 GiB, so it waits for memory, 6 GiB short. Ahead of it in line: "
    + `${login}'s ${s.registry.threads.threads()[0]!.id} (${s.registry.threads.threads()[0]!.title})`, "a start on the project's default node waits behind the one before it");
  const huge = await s.call("POST", "/v1/threads", { project: "acme", claude: "Too big", node: "auto", resources: { memoryGiB: 32 } });
  assert.deepEqual([huge.status, huge.body.error], [409, "no node can run this pylon: rj-firebat has 16 GiB of memory, and the pylon needs 32 GiB with 1 GiB to spare"], "a pylon no node could ever hold is refused, not left to wait");
  assert.equal(s.registry.threads.threads().length, 2, "the refused start made no thread");
});

test("on a shared install a person's place goes to their start that waited longest, though no pass has held it yet, and the one behind it names it", async (t) => {
  const login = tailnet.alice.UserProfile!.LoginName as Person;
  const people = peopleOf({ [login]: { role: "admin", pylonCap: 1 } });
  let now = Date.now();
  const s = await testApi(t, { people, clock: () => now });
  s.callAs(alice);
  assert.equal((await s.call("POST", "/v1/projects", sharedProject)).status, 201);
  assert.equal((await s.call("POST", "/v1/images", testImage)).status, 201);
  s.registry.images.setCurrentImage(testImage.id as ImageId);
  observeNode(s, "rj-firebat", { total: 64, committed: 0 });
  const start = async (claude: string) => {
    const started = await s.call("POST", "/v1/threads", { project: "acme", claude });
    assert.equal(started.status, 201, JSON.stringify(started.body));
    return started.body as Thread;
  };
  const first = await start("first");
  now += 1_000;
  const second = await start("second");
  assert.ok(second.createdAt > first.createdAt);
  const why = (th: Thread) => {
    const pylon = s.registry.threads.pylon(th.pylonId)!;
    const short = wakeShort(s.registry, pylon, s.registry.nodes.node("rj-firebat" as NodeName)!.observation!, { cap: pylonCapOf(people, login) });
    s.registry.placement.holdFor(pylon.pylonId, pylon.node, short?.for ?? null);
    return short?.why ?? null;
  };
  assert.equal(why(second), `${login} already runs 0 pylons, and may run 1 at once. Its places go first to ${first.id} (${first.title}), which waited longer`);
  assert.equal(why(first), null, "her first start takes her one place");
});

/** A shared install whose alice, with a cap of one, has started a thread on rj-other and then one on rj-firebat, both with room. */
async function capAcrossNodes(t: import("node:test").TestContext) {
  const login = tailnet.alice.UserProfile!.LoginName as Person;
  const people = peopleOf({ [login]: { role: "admin", pylonCap: 1 } });
  let now = Date.now();
  const s = await testApi(t, { people, clock: () => now });
  s.callAs(alice);
  assert.equal((await s.call("POST", "/v1/projects", sharedProject)).status, 201);
  assert.equal((await s.call("POST", "/v1/images", testImage)).status, 201);
  s.registry.images.setCurrentImage(testImage.id as ImageId);
  observeNode(s, "rj-firebat", { total: 64, committed: 0 });
  observeNode(s, "rj-other", { total: 64, committed: 0 });
  const start = async (claude: string, node: string) => {
    const started = await s.call("POST", "/v1/threads", { project: "acme", claude, node });
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const th = started.body as Thread;
    assert.equal(s.registry.threads.pylon(th.pylonId)!.node, node);
    return th;
  };
  const older = await start("older", "rj-other");
  now += 1_000;
  const younger = await start("younger", "rj-firebat");
  const why = (th: Thread) => {
    const pylon = s.registry.threads.pylon(th.pylonId)!;
    const short = wakeShort(s.registry, pylon, s.registry.nodes.node(pylon.node)!.observation!, { cap: pylonCapOf(people, login) });
    s.registry.placement.holdFor(pylon.pylonId, pylon.node, short?.for ?? null);
    return short?.why ?? null;
  };
  return { s, login, older, younger, why };
}

test("on a shared install a person's older start on another node takes their cap's place before a younger one, whichever node is weighed first, with no hold yet in memory", async (t) => {
  const { login, older, younger, why } = await capAcrossNodes(t);
  const behind = `${login} already runs 0 pylons, and may run 1 at once. Its places go first to ${older.id} (${older.title}), which waited longer`;
  assert.equal(why(younger), behind, "the younger start on rj-firebat waits for the older one on rj-other");
  assert.equal(why(older), null, "the older start takes her one place");
  assert.equal(why(younger), behind, "weighed again after the older one, the younger still waits");
});

test("on a shared install a person's older start held for memory on another node takes no place of their cap from a younger start on a node with room", async (t) => {
  const { s, older, younger, why } = await capAcrossNodes(t);
  observeNode(s, "rj-other", { total: 64, committed: 64 });
  assert.match(why(older) ?? "", /^rj-other has 64 of 64 GiB of memory committed, and the pylon needs 4 GiB, so it waits for memory/);
  assert.equal(why(younger), null, "the younger start boots on rj-firebat in the place the older one could not use");
});

test("on a shared install a person's older start that backs off after a failed spawn takes no place of their cap from a younger start, until its backoff ends", async (t) => {
  const { s, older, younger, why } = await capAcrossNodes(t);
  const pylon = s.registry.threads.pylon(older.pylonId)!;
  s.registry.threads.savePylon({ ...pylon, attempts: { count: 1, last: { at: s.registry.now(), code: "backend", message: "the spawn failed", job: "spawn" } } });
  assert.equal(why(younger), null, "the younger start boots on rj-firebat while the older one cannot boot");
  s.registry.threads.savePylon({ ...pylon, attempts: { count: 1, last: { at: s.registry.now() - backoffMs(1), code: "backend", message: "the spawn failed", job: "spawn" } } });
  assert.match(why(younger) ?? "", new RegExp(`Its places go first to ${older.id}`), "once it may boot again, the older start goes first");
});

/** A shared install whose alice runs a builder on rj-firebat, which has no memory left, and the review starts her builder's review makes. */
async function fullReviewNode(t: import("node:test").TestContext) {
  const login = tailnet.alice.UserProfile!.LoginName as Person;
  const people = peopleOf({ [login]: "admin", [tailnet.bob.UserProfile!.LoginName]: "engineer" });
  const s = await testApi(t, { people });
  s.callAs(alice);
  assert.equal((await s.call("POST", "/v1/projects", sharedProject)).status, 201);
  assert.equal((await s.call("POST", "/v1/images", testImage)).status, 201);
  s.registry.images.setCurrentImage(testImage.id as ImageId);
  observeNode(s, "rj-firebat", { total: 16, committed: 4 });
  const builder = (await s.call("POST", "/v1/threads", { project: "acme", claude: "Alice's work" })).body as Thread;
  const full = (committed: number, ...up: Thread[]) => observeNode(s, "rj-firebat", { total: 16, committed }, { nestedVirtualization: true, pylons: [builder, ...up].map((th) => runningPylon(th.pylonId)) });
  full(16);
  const near = "rj-firebat" as NodeName;
  const review = {
    reviewer: () => s.startThread({ request: { project: "acme", title: "Review of #7", near, claude: "Review #7." }, caller: reviewerCaller, owner: login, role: "reviewer" }),
    check: (resources = {}) => s.startThread({ request: { project: "acme", title: "Check of feature", near, ifRoom: true, resources: { cpus: 4, ...resources } }, caller: checkCaller, owner: login, role: "check" }),
    live: () => s.startThread({ request: { project: "acme", title: "Live check of feature", near, node: "auto", resources: { cpus: 4, memoryGiB: 8, nestedVirtualization: true } }, caller: verifyCaller, owner: login, role: "verify" }),
  };
  const why = (th: Thread, owner = login) => {
    const pylon = s.registry.threads.pylon(th.pylonId)!;
    const short = wakeShort(s.registry, pylon, s.registry.nodes.node(near)!.observation!, { cap: pylonCapOf(people, owner) });
    s.registry.placement.holdFor(pylon.pylonId, pylon.node, short?.for ?? null);
    return short?.why ?? null;
  };
  return { s, login, builder, full, review, why };
}

test("on a shared install a review's reviewer, check and live check that no node has room for are made beside the builder and held in its node's line, and one no node could ever take is refused", async (t) => {
  const { s, review, why } = await fullReviewNode(t);
  const holder = `The room is held by ${tailnet.alice.UserProfile!.LoginName}'s `;
  for (const [what, start, need] of [["reviewer", review.reviewer, 4], ["check", () => review.check(), 4], ["live check", review.live, 8]] as const) {
    const th = await start();
    assert.equal(s.registry.threads.pylon(th.pylonId)!.node, "rj-firebat", `the ${what} is made on the builder's node`);
    assert.match(why(th) ?? "", new RegExp(`^rj-firebat has 16 of 16 GiB of memory committed, and the pylon needs ${need} GiB, so it waits for memory, [\\d.]+ GiB short\\. ${holder}`), `the ${what} waits in line for memory`);
  }
  await assert.rejects(review.check({ memoryGiB: 32 }), (err: unknown) => err instanceof Refusal && !(err instanceof NoRoom) && /rj-firebat has 16 GiB of memory, and the pylon needs 32 GiB/.test((err as Error).message),
    "a check no node could ever hold is refused, not held");
});

test("on a shared install room that frees goes to an engineer's held start before a review's held check whose owner runs more pylons, though the check waited longer", async (t) => {
  const { s, full, review, why } = await fullReviewNode(t);
  const check = await review.check();
  s.callAs(bob);
  const started = await s.call("POST", "/v1/threads", { project: "acme", claude: "Bob's work" });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const bobs = started.body as Thread;
  const bobLogin = tailnet.bob.UserProfile!.LoginName as Person;
  assert.match(why(bobs, bobLogin) ?? "", /so it waits for memory/);
  assert.match(why(check) ?? "", new RegExp(`Ahead of it in line: ${bobLogin}'s ${bobs.id} \\(Bob's work\\)$`), "bob runs no pylon and alice runs her builder, so bob goes first");
  full(12);
  assert.equal(why(bobs, bobLogin), null, "the room for one pylon goes to bob");
  full(16, bobs);
  assert.match(why(check) ?? "", new RegExp(`so it waits for memory, 4 GiB short\\. The room is held by .*${bobLogin}'s ${bobs.id}`), "once bob's boots, the check waits on, and no running pylon paused for it");
});

test("on a shared install a start the host has too little memory free for is held until it has, as admission weighs it", async (t) => {
  const login = tailnet.alice.UserProfile!.LoginName as Person;
  const people = peopleOf({ [login]: "admin" });
  const s = await testApi(t, { people });
  s.callAs(alice);
  assert.equal((await s.call("POST", "/v1/projects", sharedProject)).status, 201);
  assert.equal((await s.call("POST", "/v1/images", testImage)).status, 201);
  s.registry.images.setCurrentImage(testImage.id as ImageId);
  observeNode(s, "rj-firebat", { total: 16, committed: 4 });
  s.registry.nodeMetrics.recordHealthSample("rj-firebat", { at: Date.now(), values: { memAvailable: 2 } });
  const started = await s.call("POST", "/v1/threads", { project: "acme", claude: "Alice's work", node: "auto" });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const pylon = s.registry.threads.pylon((started.body as Thread).pylonId)!;
  const why = () => {
    const short = wakeShort(s.registry, pylon, s.registry.nodes.node("rj-firebat" as NodeName)!.observation!, { cap: pylonCapOf(people, login) });
    s.registry.placement.holdFor(pylon.pylonId, pylon.node, short?.for ?? null);
    return short?.why ?? null;
  };
  assert.equal(why(), "rj-firebat has 2 GiB of memory free, and the pylon needs 4 GiB with 1 GiB to spare, so it waits for memory, 3 GiB short", "its commitments leave room, and its host's free memory does not");
  s.registry.nodeMetrics.recordHealthSample("rj-firebat", { at: Date.now() + 5_000, values: { memAvailable: 6 } });
  assert.equal(why(), null, "it boots once the host has the memory free");
});

test("a pylon that boots after the node's health read holds all its memory until a read names it", async (t) => {
  const s = await withImage(t);
  const capacity = (committed: number) => testCapacity({ committedCpus: 4, memoryGiB: 32, committedMemoryGiB: committed, diskFreeGiB: 200, committedDiskGiB: 60,
    disks: [{ paths: ["/var/lib/nexus/pylons"], totalGiB: 500, freeGiB: 200, pylons: true }] });
  observeNode(s, "infra-testbench", { total: 32, committed: 0 }, { capacity: capacity(0) });
  s.registry.nodeMetrics.recordHealthSample("infra-testbench", { at: Date.now(), values: { memAvailable: 6 } });
  const first = await s.call("POST", "/v1/threads", { project: "acme", title: "First", node: "auto" });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const refusal = "no node can run this pylon: infra-testbench has 6 GiB of memory free, less 4 GiB %s, and the pylon needs 4 GiB with 1 GiB to spare; rj-firebat is offline; nearest node: infra-testbench needs 3 GiB more memory";
  const second = () => s.call("POST", "/v1/threads", { project: "acme", title: "Second", node: "auto" });
  assert.equal((await second()).body.error, refusal.replace("%s", "for pylons about to boot there"), "before the node reports it, the first pylon is about to boot");
  observeNode(s, "infra-testbench", { total: 32, committed: 4 }, { capacity: capacity(4), pylons: [{ pylonId: (first.body as Thread).pylonId, phase: "booting" }] });
  assert.equal((await second()).body.error, refusal.replace("%s", "its pylons have yet to touch"), "once it reports it, the read from before its boot still lacks it");
  s.registry.nodeMetrics.recordHealthSample("infra-testbench", { at: Date.now() + 5_000, values: { memAvailable: 9.5, [`pylonResident:${(first.body as Thread).pylonId}:${(first.body as Thread).id}`]: 0.5 } });
  const named = await second();
  assert.equal(named.status, 201, `a read that names it counts only the 3.5 GiB it has yet to touch: ${JSON.stringify(named.body)}`);
});

test("a start takes the room of a builder its review only holds up, and the node's next pass releases that hold", () => {
  const registry = fakeRegistry([{ name: "rj-firebat", total: 22.8, committed: 20, pylons: [
    { id: "busy", memoryGiB: 16, residentGiB: 16 }, { id: "held", memoryGiB: 4, residentGiB: 4, held: true },
  ] }]);
  assert.equal(placeAuto(registry, need()).node, "rj-firebat", "the held builder's 4 GiB count as room, so a new pylon fits beside it");
  assert.deepEqual(freeHeldRoom(registry, "rj-firebat" as NodeName), [], "nothing is released while nothing took the room");
  const started = fakeRegistry([{ name: "rj-firebat", total: 22.8, committed: 20, reserved: 4, pylons: [
    { id: "busy", memoryGiB: 16, residentGiB: 16 }, { id: "held", memoryGiB: 4, residentGiB: 4, held: true },
  ] }]);
  assert.deepEqual(freeHeldRoom(started, "rj-firebat" as NodeName), ["held"], "the start took its room, so its hold goes and it pauses");
  assert.deepEqual(freeHeldRoom(started, "rj-firebat" as NodeName), [], "a released hold is released once");
  const two = fakeRegistry([{ name: "rj-firebat", total: 22.8, committed: 20, reserved: 4, pylons: [
    { id: "busy", memoryGiB: 12, residentGiB: 12 }, { id: "held-1", memoryGiB: 4, residentGiB: 4, held: true }, { id: "held-2", memoryGiB: 4, residentGiB: 4, held: true },
  ] }]);
  assert.equal(freeHeldRoom(two, "rj-firebat" as NodeName).length, 1);
  assert.deepEqual(freeHeldRoom(two, "rj-firebat" as NodeName), [], "a pass while the released builder still pauses releases no other");
});

test("a held builder stopped for its owner's cap frees no room, so placement counts none and releasing its hold frees none", () => {
  const pylons = [{ id: "busy", memoryGiB: 16, residentGiB: 16 }, { id: "held", memoryGiB: 4, residentGiB: 4, held: true as const }];
  const capped = { id: "capped", memoryGiB: 4, residentGiB: 0, held: true as const, observed: false as const, read: false as const, capped: true as const };
  const ceiling = (ps: NonNullable<FakeNode["pylons"]>) => placementReport(fakeRegistry([{ name: "a", total: 22.8, committed: 20, pylons: ps }]), need()).nodes[0]!.memory!.maxMemoryGiB;
  assert.equal(ceiling([capped, ...pylons]), ceiling(pylons), "a stopped pylon adds no room");
  const started = fakeRegistry([{ name: "a", total: 22.8, committed: 20, reserved: 4, pylons: [capped, ...pylons] }]);
  assert.deepEqual(freeHeldRoom(started, "a" as NodeName), ["held"], "the running held builder pauses for the start");
});

test("a node whose free memory falls under the headroom releases its held builders, soonest first, until it has the room", () => {
  const registry = fakeRegistry([{ name: "a", total: 31.2, committed: 12, free: 0.5, pylons: [
    { id: "busy", memoryGiB: 4, residentGiB: 4 }, { id: "held-1", memoryGiB: 4, residentGiB: 4, held: true }, { id: "held-2", memoryGiB: 4, residentGiB: 4, held: true },
  ] }]);
  assert.equal(freeHeldRoom(registry, "a" as NodeName).length, 1, "one held builder's 4 GiB bring back the 1 GiB of headroom");
  assert.deepEqual(freeHeldRoom(fakeRegistry([{ name: "b", total: 31.2, committed: 8, free: 20, pylons: [{ id: "held", memoryGiB: 4, residentGiB: 4, held: true }] }]), "b" as NodeName), [],
    "a node with room keeps its held builders up");
});

test("the admission report reproduces the two roomy-looking nodes in herdr-stuff #13", () => {
  const registry = fakeRegistry([
    { name: "a", total: 31.2, committed: 24, free: 6.3, pylons: [{ id: "a1", memoryGiB: 24, residentGiB: 21.4 }] },
    { name: "b", total: 22.8, committed: 16, free: 10.8, pylons: [{ id: "b1", memoryGiB: 16, residentGiB: 9.1 }] },
  ]);
  const report = placementReport(registry, need());
  assert.equal(report.best, null);
  assert.ok(report.nodes.every((n) => !n.admitted));
  assert.equal(report.nearest?.node, "b");
  assert.ok(Math.abs(report.nearest!.missingGiB - 1.1) < 1e-10);
  for (const [i, free, untouched, max] of [[0, 6.3, 2.6, 2.7], [1, 10.8, 6.9, 2.9]]) {
    const memory = report.nodes[i!]!.memory!;
    assert.equal(memory.availableGiB, free);
    assert.ok(Math.abs(memory.untouchedGiB! - untouched!) < 1e-10);
    assert.ok(Math.abs(memory.maxMemoryGiB - max!) < 1e-10);
    assert.equal(memory.headroomGiB, 1);
    assert.equal(memory.sampledAt, registry.now());
  }
  assert.throws(() => placeAuto(registry, need()), (err: unknown) => err instanceof NoRoom && /nearest node: b needs 1.1 GiB more memory/.test(err.message));
});

test("reported memory ceilings agree with admission at the boundary, including pending, held, stale and orphaned memory", () => {
  const cases: FakeNode[] = [
    { name: "fresh", total: 32, committed: 12, free: 10, reserved: 4 },
    { name: "stale", total: 32, committed: 12, free: 1, readAgoMs: 121_000 },
    { name: "unread", total: 32, committed: 12, free: "unread" },
    { name: "held", total: 32, committed: 30, free: 3, pylons: [{ id: "held", memoryGiB: 4, residentGiB: 4, held: true }] },
    { name: "orphan", total: 32, committed: 8, free: 10, pylonVm: true, orphans: [{ id: "lost", residentGiB: 1 }] },
    { name: "booting", total: 32, committed: 0, free: 10, pylons: [{ id: "new", memoryGiB: 4, residentGiB: 0, observed: false }] },
    { name: "empty", total: 8, committed: 0 },
  ];
  for (const n of cases) {
    const registry = fakeRegistry([n]);
    const m = placementReport(registry, need()).nodes[0]!.memory!;
    assert.ok(m.maxMemoryGiB > 0, n.name);
    assert.equal(placementReport(registry, need(m.maxMemoryGiB)).nodes[0]!.admitted, true, n.name);
    assert.equal(placementReport(registry, need(m.maxMemoryGiB + 0.1)).nodes[0]!.admitted, false, n.name);
    if (n.name === "stale" || n.name === "unread") assert.deepEqual([m.availableGiB, m.untouchedGiB, m.sampledAt], [null, null, null]);
    if (n.name === "held") assert.deepEqual([m.pendingGiB, m.reclaimableGiB], [0, 4]);
  }
});

test("nearest means memory alone could admit it, never an image or disk refusal", () => {
  const registry = fakeRegistry([{ name: "disk", total: 32, committed: 0, free: 4.9, diskFree: 0 }, { name: "memory", total: 32, committed: 0, free: 4 }]);
  assert.deepEqual(placementReport(registry, need()).nearest, { node: "memory", missingGiB: 1 });
  assert.equal(placementReport(registry, { ...need(), image: "img-missing" }).nearest, null);
  assert.equal(placementReport(registry, need(3)).nearest, null, "a node fits, so there is no shortage to wait for");
});

test("a report freezes the clock so a health sample cannot expire between decision and explanation", () => {
  const registry = fakeRegistry([{ name: "a", total: 32, committed: 0, free: 1, readAgoMs: 119_999 }]);
  const at = registry.now();
  let reads = 0;
  registry.now = () => at + reads++ * 2;
  const report = placementReport(registry, need());
  assert.equal(reads, 1);
  assert.equal(report.at, at);
  assert.equal(report.nodes[0]!.admitted, false);
  assert.equal(report.nodes[0]!.memory!.availableGiB, 1);
  assert.deepEqual(report.nearest, { node: "a", missingGiB: 4 });
});

test("a start with its owner's logins and an SSH repo is refused on every node, though a node has the git SSH key", () => {
  const registry = fakeRegistry([{ name: "node-a", total: 64, committed: 0 }]);
  const keyed = registry.nodes.nodes().map((n) => ({ ...n, observation: { ...n.observation!, grants: { secrets: [], gitSsh: true } } }));
  const withKey = { ...registry, nodes: { nodes: () => keyed, node: (name: NodeName) => keyed.find((n) => n.name === name) } } as unknown as Parameters<typeof placeAuto>[0];
  const ssh = { ...need(), repo: { kind: "clone", url: "git@github.com:acme/mono.git", checkout: { branch: "main", commit: "c0ffee" } } } as Parameters<typeof placeAuto>[1];
  assert.equal(placeAuto(withKey, ssh).node, "node-a", "a solo install's start keeps SSH");
  const owned = { ...ssh, network: { allowedHosts: [], secrets: [{ name: "GH_TOKEN", hosts: ["api.github.com", "github.com"], owner: true as const }] } };
  assert.throws(() => placeAuto(withKey, owned), { message: "no node can run this pylon: node-a cannot boot it: git on a shared install goes over HTTPS only, and the project's repoUrl git@github.com:acme/mono.git is SSH, so an admin adds the project again with its https:// URL" });
});

/** The fake registry, counting each read of a node's pylons by what it reads. */
function countingRegistry(nodes: FakeNode[]) {
  const registry = fakeRegistry(nodes);
  const reads = { withThreads: 0, withStatus: 0, held: 0, among: 0 };
  const threads = registry.threads;
  return {
    reads,
    registry: {
      ...registry,
      placement: { ...registry.placement, inLine: () => [] },
      threads: {
        pylonsWithThreadsOn: (name: NodeName) => { reads.withThreads++; return threads.pylonsWithThreadsOn(name); },
        pylonsWithStatusOn: (name: NodeName) => { reads.withStatus++; return threads.pylonsWithStatusOn(name); },
        pylonsWithHeldThreadsOn: (name: NodeName) => { reads.held++; return threads.pylonsWithHeldThreadsOn(name); },
        pylonsWithThreadsAmong: (name: NodeName) => { reads.among++; return threads.pylonsWithThreadsAmong(name); },
        pylonsSpawningOn: () => [],
        bootHold: () => undefined,
      },
    },
  };
}

test("weighing a node short of memory reads its pylons once, and says how short it is as the placement report does", () => {
  const nodes: FakeNode[] = ["a", "b", "c", "d"].map((name, i) => ({ name, total: 32, committed: 20, free: 3 + i, pylons: [{ id: `${name}1`, memoryGiB: 4, residentGiB: 2 }] }));
  const { registry, reads } = countingRegistry(nodes);
  const { nearest, weighed } = weighNodes(registry, need(6));
  assert.ok(weighed.every((w) => "refused" in w), JSON.stringify(weighed));
  assert.deepEqual(reads, { withThreads: 4, withStatus: 0, held: 4, among: 0 }, "each node's pylons once, with no second weighing for its shortfall");
  const report = placementReport(fakeRegistry(nodes), need(6));
  assert.deepEqual(nearest, report.nearest);
  assert.equal(nearest!.missingGiB, 6 - report.nodes.find((n) => n.node === nearest!.node)!.memory!.maxMemoryGiB);
});

test("a pass's waiting pylons read what runs on the other nodes once while nothing moves, and are held for the same reasons", () => {
  const nodes: FakeNode[] = ["a", "b", "c", "d"].map((name) => ({ name, total: 16, committed: 14, pylons: [{ id: `${name}1`, memoryGiB: 4, residentGiB: 4 }] }));
  const waiting = Array.from({ length: 10 }, (_, i) => ({ pylonId: `pylon-wait-${i}`, node: "a", submitted: null, failed: null, retrying: false, boot: { resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 } } }) as unknown as StoredPylon);
  const cap = { person: "alice" as Person, pylons: 2 };
  const each = countingRegistry(nodes);
  const o = each.registry.nodes.nodes()[0]!.observation!;
  const alone = waiting.map((p) => wakeShort(each.registry, p, o, { cap }));
  const shared = countingRegistry(nodes);
  const others = elsewhere(shared.registry, "a" as NodeName);
  const together = waiting.map((p) => wakeShort(shared.registry, p, o, { cap }, others));
  assert.deepEqual(together, alone);
  assert.ok(alone.every((hold) => hold?.for === "memory"), JSON.stringify(alone));
  assert.equal(each.reads.among, 10 * (1 + 3 + 3), "on its own, each reads its node, then each other node for what runs and what waits");
  assert.equal(shared.reads.among, 10 * (1 + 3) + 3, "sharing a pass, what runs elsewhere is read once, and what waits, which an archive changes, each time");
  others.forget();
  wakeShort(shared.registry, waiting[0]!, o, { cap }, others);
  assert.equal(shared.reads.among, 10 * (1 + 3) + 3 + 1 + 3 + 3, "once forgotten, what runs elsewhere is read again");
});
