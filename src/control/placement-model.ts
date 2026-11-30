/**
 * Placement's records and the state it keeps in this process, apart from its rules (placement.ts), so the thread store
 * and the registry hold them without importing the rules.
 */
import type { NodeName, PylonId, ThreadId } from "../ids.ts";

/** Why the planner holds a pylon's boot on a shared install: its owner's cap, or its place in its node's line for memory. */
export type HeldFor = "cap" | "memory";

/**
 * The node a thread's pylon boots on, and why. An `auto` placement keeps every node it weighed: the room a node that
 * could run the pylon has left once it boots there, or why the node could not.
 */
export type Placement =
  | { how: "default" | "named"; node: NodeName }
  | { how: "auto"; node: NodeName; weighed: readonly Weighed[] };
export type Weighed = { node: NodeName; left: Room } | { node: NodeName; refused: string };
/** Uncommitted CPUs and memory, and free disk. CPUs may go below zero, because VMs share a node's CPUs. */
export interface Room { cpus: number; memoryGiB: number; diskGiB: number }

/**
 * Placement's state that lives in this process only. A reservation is room a start placed a pylon in before its row
 * exists, so an overlapping start sees it taken; a start that a crash ended took no room. A released hold is kept by the
 * `until` it had, so a later hold of the thread counts again; a restart that loses them only holds the pylons until
 * placement releases them again. A restart that loses the pylons held for their owner's cap counts their room until the
 * planner's first pass marks them again. One that loses the line for memory forms it again on that pass, as it ticks
 * each waiter, and a waiting wake's wait then counts from the restart. A held start that never booted keeps its place.
 */
export function placementMemory(clock: () => number) {
  const reservations = new Map<PylonId, { node: NodeName; resources: Room }>();
  const releasedHolds = new Map<ThreadId, number>();
  const held = new Map<PylonId, { node: NodeName; for: HeldFor }>();
  const bundleGates = new Map<NodeName, BundleGate>();
  const gateOf = (node: NodeName): BundleGate => {
    const gate = bundleGates.get(node) ?? { dropping: null, starts: 0, waiting: 0 };
    bundleGates.set(node, gate);
    return gate;
  };
  return {
    /**
     * A start's hold on `node`'s bundles, from just before it puts its owner's bundle until its pylon is saved, so no
     * drop removes the bundle in between. It waits for a drop in flight, and no other drop starts while it waits.
     * Returns what releases it, which a start calls however it ends.
     */
    async holdBundles(node: NodeName): Promise<() => void> {
      const gate = gateOf(node);
      gate.waiting++;
      try {
        while (gate.dropping !== null) await gate.dropping.done;
      } finally {
        gate.waiting--;
      }
      gate.starts++;
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        gate.starts--;
      };
    },
    /**
     * The cleanup pass's hold on `node`'s bundles while one drop request is in flight, or null while a start holds them
     * or waits for them. Returns what releases it.
     */
    dropBundles(node: NodeName): (() => void) | null {
      const gate = gateOf(node);
      if (gate.dropping !== null || gate.starts > 0 || gate.waiting > 0) return null;
      let end = () => {};
      gate.dropping = { done: new Promise<void>((resolve) => { end = resolve; }) };
      return () => {
        gate.dropping = null;
        end();
      };
    },
    /** Returns what releases it, once the pylon's row counts it or the start failed. */
    reserve(pylonId: PylonId, node: NodeName, resources: Room): () => void {
      reservations.set(pylonId, { node, resources });
      return () => { reservations.delete(pylonId); };
    },
    /** The room the starts placed on `node` reserve, but `except`'s, whose start may wake the planner before its row counts it. */
    reserved: (node: NodeName, except?: PylonId) => [...reservations].filter(([id, r]) => r.node === node && id !== except).map(([, r]) => r.resources),
    /** Ends the thread's hold that lasts until `until`, so its pylon pauses for room other work needs. */
    releaseHold(thread: ThreadId, until: number) {
      for (const [id, at] of releasedHolds) if (at <= clock()) releasedHolds.delete(id);
      releasedHolds.set(thread, until);
    },
    holdReleased: (thread: ThreadId, until: number) => releasedHolds.get(thread) === until,
    /**
     * Marks a pylon on `node` whose boot waits, or clears the mark. One held for its owner's cap holds no room while it
     * waits, so it takes none from a start. One held for memory is in its node's line.
     */
    holdFor(pylonId: PylonId, node: NodeName, why: HeldFor | null) {
      if (why === null) held.delete(pylonId);
      else held.set(pylonId, { node, for: why });
    },
    heldFor: (pylonId: PylonId): HeldFor | null => held.get(pylonId)?.for ?? null,
    heldForCap: (pylonId: PylonId) => held.get(pylonId)?.for === "cap",
    /** The pylons the planner last held in `node`'s line for memory. Some may have booted or stopped wanting to since. */
    inLine: (node: NodeName) => [...held].flatMap(([id, h]) => h.node === node && h.for === "memory" ? [id] : []),
  };
}

/** A drop in flight on a node, which starts wait for, and the starts that hold it or wait for it. */
interface BundleGate { dropping: { done: Promise<void> } | null; starts: number; waiting: number }

/**
 * Whether `pylon`'s boot waits in its node's line, for memory or for its owner's cap, and why in the planner's words
 * once its tick has recorded the hold. A pylon the planner gave up on waits in no line, whatever mark it kept.
 */
export function lineWait(
  registry: { placement: Pick<ReturnType<typeof placementMemory>, "heldForCap" | "inLine">; threads: { bootHold(pylonId: PylonId): { why: string } | undefined } },
  pylon: { pylonId: PylonId; node: NodeName; failed: string | null },
): { why: string | undefined } | null {
  const waits = pylon.failed === null && (registry.placement.heldForCap(pylon.pylonId) || registry.placement.inLine(pylon.node).includes(pylon.pylonId));
  return waits ? { why: registry.threads.bootHold(pylon.pylonId)?.why } : null;
}
