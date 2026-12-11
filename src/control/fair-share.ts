/**
 * Fair-share wake admission and per-person pylon caps for shared installs: decides when a pylon may boot or wake on
 * its node, weighing host memory, the node's wait line, and its owner's running-pylon cap.
 */
import type { NodeName, Person, PylonId } from "../foundation/ids.ts";
import type { NodeObservation, PylonObservation } from "../protocol/observations.ts";
import { backingOff, desiredPhase, wantsToRun } from "./reconcile.ts";
import { gib } from "../util/gib.ts";
import type { Registry } from "./registry.ts";
import type { StoredPylon } from "./pylon-store.ts";
import type { Thread } from "../contract/threads.ts";
import type { HeldFor } from "./placement-model.ts";
import type { PylonCap } from "./people.ts";
import { compare } from "../util/compare.ts";
import { freeMemory, isUp, memoryHeadroomGiB, residentIn, roundUpTenths, uncounted } from "./placement.ts";

export type WakeRegistry = Pick<Registry, "now"> & {
  nodes: Pick<Registry["nodes"], "nodes">; nodeMetrics: Pick<Registry["nodeMetrics"], "latestHealthSample">;
  placement: Pick<Registry["placement"], "reserved" | "inLine" | "heldFor">;
  threads: Pick<Registry["threads"], "pylonsSpawningOn" | "pylonsWithThreadsAmong" | "bootHold">;
};

/** How a pylon of a shared install waits: in its node's line for memory, and for its owner's cap when they have one. */
export interface Queue { cap: PylonCap | null }

export interface WakeHold { for: HeldFor | null; why: string }

/**
 * Why the node has no memory to boot or wake `p` now, or null, along with which line hold (`cap`, `memory`, or null
 * for an unqueued check) the caller should record. It counts what the node commits, the spawns in flight there and the
 * starts placed there. Committed memory never passes the node's: its swap is zram, which keeps a swapped-out guest's
 * pages in the same memory. Without a `queue` it counts no other pylon that waits to boot, so the first to be ticked
 * takes the room. With one, `p` waits for its owner's cap if they have one, behind their pylons that waited longer,
 * counts the pylons ahead of it in its node's line, and is held to the host's free memory as a start is.
 */
export function wakeShort(registry: WakeRegistry, p: StoredPylon, o: NodeObservation, queue: Queue | null = null, others: Elsewhere = elsewhere(registry, p.node)): WakeHold | null {
  const seen = new Map(o.pylons.map((s) => [s.pylonId, s]));
  const need = uncounted(p, seen.get(p.pylonId)).memoryGiB;
  if (need === 0) return null;
  const c = o.capacity;
  // Asked on every pass of each pylon that waits for room, so it reads the spawns alone and not every pylon the node ever had.
  const spawning = registry.threads.pylonsSpawningOn(p.node).filter((pylon) => pylon.pylonId !== p.pylonId);
  const inFlight = spawning.reduce((gib, pylon) => gib + uncounted(pylon, seen.get(pylon.pylonId)).memoryGiB, 0);
  const reserved = registry.placement.reserved(p.node, p.pylonId).reduce((gib, r) => gib + r.memoryGiB, 0);
  // A held builder's room counts until the node reports it freed: this wait is what makes freeHeldRoom release its hold.
  const committed = c.committedMemoryGiB + inFlight + reserved;
  const why = `${p.node} has ${gib(committed)} of ${gib(c.memoryGiB)} GiB of memory committed, and the pylon needs ${need} GiB`;
  if (queue === null) return committed + need <= c.memoryGiB ? null : { for: null, why };

  const read = registry.nodeMetrics.latestHealthSample(p.node);
  const up = new Set([...o.pylons.filter(isUp).map((s) => s.pylonId), ...spawning.map((s) => s.pylonId)]);
  // The node's open pylons, and those up or named by its health read, which the line, the cap and free memory read.
  const here = registry.threads.pylonsWithThreadsAmong(p.node, [...new Set([...up, ...residentIn(read?.values ?? {}).keys()])]);
  const local = here.map(({ pylon, thread }): OpenPylon => ({ node: p.node, pylon, thread, up: up.has(pylon.pylonId), seen: seen.get(pylon.pylonId) }));
  const running = [...local.filter((w) => w.up), ...others.running()];
  const capped = queue.cap === null ? null : capShort(queue.cap, running,
    (cap) => capAhead(registry, cap, p, seen.get(p.pylonId), [...local, ...elsewherePylons(registry, p.node, { state: "waiting", person: cap.person })]));
  if (capped !== null) return { for: "cap", why: capped };
  const ahead = lineAhead(registry, p, here, seen, new Set(spawning.map((s) => s.pylonId)), running);
  const aheadGiB = ahead.reduce((gib, { pylon }) => gib + uncounted(pylon, seen.get(pylon.pylonId)).memoryGiB, 0);
  const free = freeMemory(registry, p.node, o, c, registry.now(), here.map(({ pylon }) => pylon));
  const shorts = [
    { short: committed + aheadGiB + need - c.memoryGiB, why },
    ...free === null ? [] : [{ short: need - (free.availableGiB - free.untouchedGiB - inFlight - reserved - aheadGiB - memoryHeadroomGiB),
      why: `${p.node} has ${gib(free.availableGiB)} GiB of memory free${free.untouchedGiB > 0 ? `, less ${gib(free.untouchedGiB)} GiB its pylons have yet to touch` : ""}, and the pylon needs ${need} GiB with ${memoryHeadroomGiB} GiB to spare` }],
  ].sort((a, b) => b.short - a.short);
  const worst = shorts[0]!;
  if (worst.short <= 0) return null;
  const holders = running.filter((r) => r.node === p.node).map((r) => r.thread);
  return {
    for: "memory",
    why: [
      `${worst.why}, so it waits for memory, ${roundUpTenths(worst.short)} GiB short`,
      ...holders.length === 0 ? [] : [`. The room is held by ${holders.map(named).join(", ")}`],
      ...ahead.length === 0 ? [] : [`. Ahead of it in line: ${ahead.map(({ thread }) => named(thread)).join(", ")}`],
    ].join(""),
  };
}

const named = (t: Thread) => `${t.owner}'s ${t.id} (${t.title})`;

/** A node's open pylon, and whether it is up or has a spawn in flight there. */
export interface OpenPylon { node: NodeName; pylon: StoredPylon; thread: Thread; up: boolean; seen: PylonObservation | undefined }

/**
 * The pylons that run or spawn on the nodes other than the pylon's own, as wakeShort counts them against an owner's cap,
 * read when first asked and kept until `forget`, so a loop pass that weighs many waiting pylons of one node reads every
 * other node once rather than once a pylon. Which pylons run comes only from what the nodes report and the spawns
 * submitted, and a thread's owner never changes, so the pass forgets them whenever a pylon is saved or a node reports.
 * An owner's pylons that wait elsewhere are read afresh each time: an archive or an unarchive changes them without either.
 */
export interface Elsewhere { running(): readonly OpenPylon[] }
export function elsewhere(registry: WakeRegistry, except: NodeName): Elsewhere & { forget(): void } {
  let running: readonly OpenPylon[] | null = null;
  return {
    running: () => running ??= elsewherePylons(registry, except, { state: "running" }),
    forget() { running = null; },
  };
}

/** Pylons on every node other than `except`: either those running/spawning, or `person`'s waiting ones on online nodes. */
function elsewherePylons(registry: WakeRegistry, except: NodeName, mode: { state: "running" } | { state: "waiting"; person: Person }): OpenPylon[] {
  return registry.nodes.nodes()
    .filter((n) => n.name !== except && (mode.state === "running" || n.state === "online"))
    .flatMap((n): OpenPylon[] => {
      const seen = new Map(n.observation?.pylons.map((s) => [s.pylonId, s]) ?? []);
      const up = new Set([...n.observation?.pylons.filter(isUp).map((s) => s.pylonId) ?? [], ...registry.threads.pylonsSpawningOn(n.name).map((s) => s.pylonId)]);
      if (mode.state === "running") {
        return up.size === 0 ? [] : registry.threads.pylonsWithThreadsAmong(n.name, [...up])
          .filter(({ pylon }) => up.has(pylon.pylonId))
          .map(({ pylon, thread }) => ({ node: n.name, pylon, thread, up: true, seen: seen.get(pylon.pylonId) }));
      }
      return registry.threads.pylonsWithThreadsAmong(n.name, [])
        .filter(({ pylon, thread }) => thread.owner === mode.person && !up.has(pylon.pylonId))
        .map(({ pylon, thread }) => ({ node: n.name, pylon, thread, up: false, seen: seen.get(pylon.pylonId) }));
    });
}

/**
 * Since when a pylon has waited to boot: a start that never booted since its thread was made, which a restart keeps, and
 * a wake since the planner first held it, which a restart starts over.
 */
const waitedSince = (registry: WakeRegistry, pylon: StoredPylon, thread: Thread, seen: PylonObservation | undefined, now: number) =>
  seen !== undefined ? registry.threads.bootHold(pylon.pylonId)?.since ?? now : thread.createdAt;
/** Held for the cap, or not held yet by this process, as on the first pass after a restart. */
const waitsForPlace = (registry: WakeRegistry, id: PylonId) => {
  const why = registry.placement.heldFor(id);
  return why === "cap" || why === null && registry.threads.bootHold(id) === undefined;
};
const byWait = (a: { since: number; id: PylonId }, b: { since: number; id: PylonId }) => a.since - b.since || compare(a.id, b.id);

/**
 * The owner's pylons among `open` that wait for a place under their cap and waited longer than `p`, so the place is
 * theirs first. Read from the registry, so the first pass after a restart counts them before it ticks them. One the
 * planner held for anything else, as for memory or a secret, or that backs off after a failed job, could not boot in
 * the place, so it takes none of `p`'s.
 */
function capAhead(registry: WakeRegistry, cap: PylonCap, p: StoredPylon, seen: PylonObservation | undefined, open: readonly OpenPylon[]): Thread[] {
  const now = registry.now();
  const mine = open.find((w) => w.pylon.pylonId === p.pylonId);
  if (mine === undefined) return [];
  const at = { since: waitedSince(registry, p, mine.thread, seen, now), id: p.pylonId };
  return open.filter((w) => w !== mine && !w.up && w.thread.owner === cap.person && w.pylon.failed === null && !backingOff(w.pylon.attempts, now)
    && desiredPhase(w.thread, now) === "running" && uncounted(w.pylon, w.seen).memoryGiB > 0
    && waitsForPlace(registry, w.pylon.pylonId))
    .map((w) => ({ thread: w.thread, place: { since: waitedSince(registry, w.pylon, w.thread, w.seen, now), id: w.pylon.pylonId } }))
    .filter((w) => byWait(w.place, at) < 0).sort((a, b) => byWait(a.place, b.place)).map((w) => w.thread);
}

/**
 * Why the owner may not boot or wake a pylon now: they already run as many pylons as their cap, or their pylons that
 * waited longer take the places left. A pylon that waits to boot holds nothing, so only those ahead of it hold it back,
 * and they are read only while the owner has a place left.
 */
function capShort(cap: PylonCap, running: readonly { thread: Thread }[], aheadOf: (cap: PylonCap) => Thread[]): string | null {
  const owned = running.filter(({ thread }) => thread.owner === cap.person).map(({ thread }) => thread);
  const listed = (threads: readonly Thread[]) => threads.map((t) => `${t.id} (${t.title})`).join(", ");
  const runs = `${cap.person} already runs ${owned.length} pylons, and may run ${cap.pylons} at once`;
  if (owned.length >= cap.pylons) return `${runs}: ${listed(owned)}. Archiving one of them frees its place`;
  const ahead = aheadOf(cap);
  if (owned.length + ahead.length < cap.pylons) return null;
  return `${runs}${owned.length === 0 ? "" : `: ${listed(owned)}`}. Its places go first to ${listed(ahead)}, which waited longer`;
}

/**
 * The pylons the planner last held in `p`'s node's line for memory that still wait there and go before it: those whose
 * owner runs fewer pylons, then those that waited longer. A start that never booted has waited since it was made.
 */
function lineAhead(registry: WakeRegistry, p: StoredPylon, here: readonly { pylon: StoredPylon; thread: Thread }[], seen: ReadonlyMap<PylonId, PylonObservation>, spawning: ReadonlySet<PylonId>, running: readonly { thread: Thread }[]) {
  const now = registry.now();
  const inLine = new Set(registry.placement.inLine(p.node));
  const mine = here.find(({ pylon }) => pylon.pylonId === p.pylonId);
  if (mine === undefined) return [];
  const place = ({ pylon, thread }: { pylon: StoredPylon; thread: Thread }) => ({
    runs: running.filter((r) => r.thread.owner === thread.owner).length,
    since: waitedSince(registry, pylon, thread, seen.get(pylon.pylonId), now),
    id: pylon.pylonId,
  });
  const order = (a: ReturnType<typeof place>, b: ReturnType<typeof place>) => a.runs - b.runs || byWait(a, b);
  const at = place(mine);
  return here.filter((w) => inLine.has(w.pylon.pylonId) && w !== mine && w.pylon.failed === null && !spawning.has(w.pylon.pylonId)
    && wantsToRun(w.thread, now) && uncounted(w.pylon, seen.get(w.pylon.pylonId)).memoryGiB > 0)
    .map((w) => ({ ...w, place: place(w) })).filter((w) => order(w.place, at) < 0).sort((a, b) => order(a.place, b.place));
}
