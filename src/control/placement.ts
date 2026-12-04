import { nodeGrants, ownerBoot, sshRefusal, type BootInputs } from "../protocol/spawn.ts";
import type { NodeName, Person, PylonId, ThreadId } from "../ids.ts";
import { diskRefusal, keptFreeGiB } from "../disk-space.ts";
import { heldSecrets, type NodeCapacity, type NodeObservation, type PylonObservation } from "../protocol/observations.ts";
import { desiredPhase, isOpenStatus, wantsToRun } from "./reconcile.ts";
import { NoRoom, Refusal } from "./refusal.ts";
import { gib } from "../util/gib.ts";
import { backgroundReadMs, seriesOf, type HealthSample } from "./node-metrics.ts";
import type { Registry } from "./registry.ts";
import type { NodeRecord } from "./node-store.ts";
import type { StoredPylon, Thread } from "./thread-store.ts";
import type { HeldFor, Placement, Room, Weighed } from "./placement-model.ts";
import type { PylonCap } from "./people.ts";

/** A controller that exited or failed to boot the VM leaves it down, holding only its disk. */
const crashed = (p: PylonObservation) => p.phase === "broken" && p.cause === "controller";
/** The VM holds its CPUs and memory. */
const isUp = (p: PylonObservation) => p.phase !== "stopped" && !crashed(p);

type PlacementRegistry = Pick<Registry, "now"> & {
  nodes: Pick<Registry["nodes"], "nodes">;
  placement: Pick<Registry["placement"], "reserved" | "heldFor">;
  threads: Pick<Registry["threads"], "pylonsWithStatusOn" | "pylonsWithThreadsOn" | "pylonsWithHeldThreadsOn">;
};
type TallyRegistry = PlacementRegistry & { nodes: Pick<Registry["nodes"], "transitions">; threads: Pick<Registry["threads"], "deletesAskedOn"> };
type WeighingRegistry = PlacementRegistry & { nodeMetrics: Pick<Registry["nodeMetrics"], "latestHealthSample"> };
type WakeRegistry = Pick<Registry, "now"> & {
  nodes: Pick<Registry["nodes"], "nodes">; nodeMetrics: Pick<Registry["nodeMetrics"], "latestHealthSample">;
  placement: Pick<Registry["placement"], "reserved" | "inLine" | "heldFor">;
  threads: Pick<Registry["threads"], "pylonsSpawningOn" | "pylonsWithThreadsAmong" | "bootHold">;
};

type Need = Pick<BootInputs, "image" | "resources" | "network" | "repo" | "dotfiles"> & { ownerSetup?: BootInputs["ownerSetup"] };

export interface MemoryAdmission {
  /** The scheduler's ceiling, before rounding; negative means even a zero-sized start lacks headroom. */
  maxMemoryGiB: number;
  availableGiB: number | null;
  untouchedGiB: number | null;
  pendingGiB: number;
  reclaimableGiB: number;
  headroomGiB: number;
  sampledAt: number | null;
}
export interface MemoryShortfall { node: NodeName; missingGiB: number }
export interface PlacementReport {
  at: number;
  nodes: { node: NodeName; admitted: boolean; reason: string | null; memory: MemoryAdmission | null }[];
  best: NodeName | null;
  nearest: MemoryShortfall | null;
}
/** Round a positive shortage up to tenths of a GiB, never telling a waiter that zero more will suffice. */
const roundUpTenths = (value: number) => Math.ceil(value * 10) / 10;
const shortfallText = (s: MemoryShortfall) => `${s.node} needs ${roundUpTenths(s.missingGiB)} GiB more memory`;
const refuse = (roomFrees: boolean, message: string, nearest: MemoryShortfall | null) => roomFrees
  ? new NoRoom("conflict", `${message}${nearest === null ? "" : `; nearest node: ${shortfallText(nearest)}`}`) : new Refusal("conflict", message);

/**
 * On the node with the most room left. When no node has room now, a start that `waits` goes to the node nearest to having
 * it, where the planner holds its boot until it does. One no node could ever take is refused.
 */
export function placeAuto(registry: WeighingRegistry, need: Need, waits = false): Placement {
  const { best, weighed, roomFrees, nearest } = weighNodes(registry, need);
  if (best === null && waits && nearest !== null) return { how: "auto", node: nearest.node, weighed };
  if (best === null) throw refuse(roomFrees, `no node can run this pylon: ${refusals(weighed)}`, nearest);
  return { how: "auto", node: best, weighed };
}

/**
 * On `near` while it can run the pylon, as the review loop starts a builder's reviewer and checks beside it. Otherwise on
 * the node with the most room left. When no node can run it, a start is refused for room while any node is short of
 * memory only, so it waits for room, and goes to `near` all the same when every node refused it for another reason,
 * unless `ifRoom`. A start that `waits` for room is placed instead, on `near` when it is short of memory alone and
 * otherwise on the node nearest to having room, where the planner holds its boot in that node's line.
 */
export function placeNear(registry: WeighingRegistry, need: Need, near: NodeName, ifRoom = false, waits = false): Placement {
  const { best, weighed, roomFrees, nearest, short } = weighNodes(registry, need);
  if (best === null && waits && nearest !== null) return short.includes(near) ? { how: "named", node: near } : { how: "auto", node: nearest.node, weighed };
  // A node short of memory is never overcommitted for a review, which waits for room as a check does.
  if (best === null && (ifRoom || roomFrees)) throw refuse(roomFrees, `no node has room for this pylon: ${refusals(weighed)}`, nearest);
  if (best === null || weighed.some((w) => w.node === near && "left" in w)) return { how: "named", node: near };
  return { how: "auto", node: best, weighed };
}

/**
 * Every node but `except` weighed for the pylon, and the one with the most room left once it boots there, if any can run
 * it. `roomFrees` when a node refused it for its memory alone, so a node could take it once its pylons pause.
 */
export function weighNodes(registry: WeighingRegistry, need: Need, except?: NodeName): { best: NodeName | null; weighed: Weighed[]; roomFrees: boolean; nearest: MemoryShortfall | null; short: NodeName[] } {
  const at = registry.now();
  registry = { ...registry, now: () => at };
  const weighings = registry.nodes.nodes().filter((n) => n.name !== except).map((n) => weigh(registry, n, need));
  const weighed = weighings.map((w): Weighed => "short" in w ? { node: w.node, refused: w.refused } : w);
  const fits = weighed.flatMap((w) => "left" in w ? [w] : [])
    .sort((a, b) => b.left.memoryGiB - a.left.memoryGiB || b.left.cpus - a.left.cpus || b.left.diskGiB - a.left.diskGiB);
  const shortOf = weighings.flatMap((w) => "short" in w ? [{ node: w.node, missingGiB: w.missingGiB }] : []).sort((a, b) => a.missingGiB - b.missingGiB);
  const nearest = shortOf[0] ?? null;
  return { best: fits[0]?.node ?? null, weighed, roomFrees: nearest !== null, nearest: fits.length === 0 ? nearest : null, short: shortOf.map((s) => s.node) };
}

/** An auto-placement preview, not a reservation. It uses the very same weighing as a start. */
export function placementReport(registry: WeighingRegistry, need: Need): PlacementReport {
  // A health sample or hold must not expire between the decision and its explanation.
  const at = registry.now();
  registry = { ...registry, now: () => at };
  const { best, nearest, weighed } = weighNodes(registry, need);
  const records = registry.nodes.nodes();
  return { at, best, nearest, nodes: weighed.map((w) => ({ node: w.node, admitted: "left" in w,
    reason: "refused" in w ? w.refused : null,
    memory: nodeMemoryAdmission(registry, records.find((n) => n.name === w.node)!),
  })) };
}

/** The memory ceiling of a new pylon. Image, grants, disk and placement policy still have to fit. */
function nodeMemoryAdmission(registry: WeighingRegistry, node: NodeRecord): MemoryAdmission | null {
  const o = node.state === "online" ? node.observation : null;
  if (o === null) return null;
  const { pending } = roomLeft(registry, node.name, o, o.capacity, { cpus: 0, memoryGiB: 0, diskGiB: 0 });
  const reclaimable = heldRoom(registry, node.name, registry.now());
  const free = freeMemory(registry, node.name, o, o.capacity, registry.now(), () => registry.threads.pylonsWithStatusOn(node.name).map(({ pylon }) => pylon));
  return memoryBudget(o.capacity, free, pending.memoryGiB, reclaimable);
}

function memoryBudget(c: NodeCapacity, free: ReturnType<typeof freeMemory>, pendingGiB: number, reclaimableGiB: number): MemoryAdmission {
  const pending = pendingGiB - reclaimableGiB;
  return {
    maxMemoryGiB: Math.min(c.memoryGiB - memoryHeadroomGiB, c.memoryGiB - c.committedMemoryGiB - pending,
      free === null ? Infinity : free.availableGiB - free.untouchedGiB - pending - memoryHeadroomGiB),
    availableGiB: free?.availableGiB ?? null, untouchedGiB: free?.untouchedGiB ?? null,
    pendingGiB, reclaimableGiB, headroomGiB: memoryHeadroomGiB, sampledAt: free?.sampledAt ?? null,
  };
}

export const refusals = (weighed: readonly Weighed[]) => weighed.flatMap((w) => "refused" in w ? [`${w.node} ${w.refused}`] : []).join("; ");

/**
 * Why `name` has no memory for a pylon that holds `need` once it boots, as `auto` weighs it, or null, and whether the room
 * can free there. A start that names the node, or goes to its project's pinned default, is held to it too, so no way in
 * commits more memory than a node has.
 */
export function memoryShort(registry: WeighingRegistry, name: NodeName, need: Need): { why: string; frees: boolean } | null {
  const at = registry.now();
  registry = { ...registry, now: () => at };
  const node = registry.nodes.nodes().find((n) => n.name === name);
  const o = node?.state === "online" ? node.observation : null;
  if (o == null) return null;
  const never = tooSmall(o.capacity, need);
  if (never !== null) return { why: never, frees: false };
  // Apart from the image, secrets and disk weigh asks for first, which a named start may still lack.
  const placed = registry.threads.pylonsWithThreadsOn(name);
  const { left, pending } = roomLeft(registry, name, o, o.capacity, need.resources, placed);
  const held = heldRoom(registry, name, registry.now());
  pending.memoryGiB -= held;
  left.memoryGiB += held;
  const tight = memoryTight(registry, name, o, o.capacity, need, left, pending, placed.map(({ pylon }) => pylon));
  return tight.why === null ? null : { why: `${tight.why}; ${shortfallText({ node: name, missingGiB: need.resources.memoryGiB - tight.maxMemoryGiB })}`, frees: true };
}

/** Why the node could never hold the pylon's memory, however much frees there, or null. */
const tooSmall = (c: NodeCapacity, need: Need): string | null => need.resources.memoryGiB + memoryHeadroomGiB > c.memoryGiB
  ? `has ${gib(c.memoryGiB)} GiB of memory, and the pylon needs ${need.resources.memoryGiB} GiB with ${memoryHeadroomGiB} GiB to spare` : null;

/** How a pylon of a shared install waits: in its node's line for memory, and for its owner's cap when they have one. */
interface Queue { cap: PylonCap | null }

interface WakeHold { for: HeldFor | null; why: string }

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
const byWait = (a: { since: number; id: PylonId }, b: { since: number; id: PylonId }) => a.since - b.since || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * The owner's pylons among `open` that wait for a place under their cap and waited longer than `p`, so the place is
 * theirs first. Read from the registry, so the first pass after a restart counts them before it ticks them. One the
 * planner held for anything else, as for memory or a secret, could not boot in the place, so it takes none of `p`'s.
 */
function capAhead(registry: WakeRegistry, cap: PylonCap, p: StoredPylon, seen: PylonObservation | undefined, open: readonly OpenPylon[]): Thread[] {
  const now = registry.now();
  const mine = open.find((w) => w.pylon.pylonId === p.pylonId);
  if (mine === undefined) return [];
  const at = { since: waitedSince(registry, p, mine.thread, seen, now), id: p.pylonId };
  return open.filter((w) => w !== mine && !w.up && w.thread.owner === cap.person && w.pylon.failed === null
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

/** `short` marks a node that refused the pylon for its room alone. */
function weigh(registry: WeighingRegistry, node: NodeRecord, need: Need): Weighed | { node: NodeName; refused: string; short: true; missingGiB: number } {
  const refused = (why: string): Weighed => ({ node: node.name, refused: why });
  const o = node.observation;
  if (node.state !== "online" || o === null) return refused("is offline");
  const { capacity: c } = o;
  if (!o.artifacts.includes(need.image)) return refused(`does not hold image ${need.image}`);
  if (need.resources.nestedVirtualization === true && o.nestedVirtualization !== true) return refused("cannot give a pylon KVM of its own: its probe does not report nested virtualization");
  // A probe gets a held secret soon after it starts, and the planner holds the boot until then. An owner's comes with the start.
  const missing = nodeGrants(need).map((s) => s.name).filter((name) => !o.grants.secrets.includes(name) && !o.heldSecrets.includes(name));
  const from = (name: string) => heldSecrets.includes(name) ? `${name}, which its probe is too old to take from the control plane` : `${name} in its secret file`;
  if (missing.length > 0) return refused(`has no secret ${missing.map(from).join(", ")}`);
  if (ownerBoot(need) && o.ownerGrants !== true) return refused("has a probe that would boot an owner's logins from its secret file when it was not handed them, so it needs this release of Nexus");
  // `ownerGrants` rules out pre-merge `main` probes, and `initialLaunch` reached `multiplayer` in #774 (after #736).
  if ((need.ownerSetup?.files.length ?? 0) > 0 && (o.ownerGrants !== true || o.initialLaunch !== true)) return refused("has a probe that cannot apply synced setup files, so it needs this release of Nexus");
  const https = sshRefusal(need);
  if (https !== null) return refused(`cannot boot it: ${https}`);
  const ssh = [...need.repo.kind === "clone" ? [need.repo.url] : [], ...need.dotfiles === undefined ? [] : [need.dotfiles.repo]].filter((url) => !url.startsWith("https://"));
  if (ssh.length > 0 && !o.grants.gitSsh) return refused(`has no git SSH key to reach ${ssh.join(" and ")}`);
  // Room that frees never gives a pylon more than the node has.
  const disks = c.disks?.find((d) => d.pylons === true);
  const never = tooSmall(c, need);
  if (never !== null) return refused(never);
  if (disks !== undefined && need.resources.diskGiB + keptFreeGiB(disks.totalGiB) > disks.totalGiB) return refused(`has ${gib(disks.totalGiB)} GiB on the filesystem of its pylons' disks, too little for a ${need.resources.diskGiB} GiB pylon disk and the ${gib(keptFreeGiB(disks.totalGiB))} GiB it keeps free`);
  const placed = registry.threads.pylonsWithThreadsOn(node.name);
  const { left, pending } = roomLeft(registry, node.name, o, c, need.resources, placed);
  const held = heldRoom(registry, node.name, registry.now());
  pending.memoryGiB -= held;
  left.memoryGiB += held;
  // Disk frees only as pylons are deleted, not as they pause, so a node short of it is no wait for room, even short of memory too.
  const disk = diskShort(c, left, need.resources);
  if (disk !== null) return refused(disk);
  const tight = memoryTight(registry, node.name, o, c, need, left, pending, placed.map(({ pylon }) => pylon));
  return tight.why === null ? { node: node.name, left } : { node: node.name, refused: tight.why, short: true, missingGiB: need.resources.memoryGiB - tight.maxMemoryGiB };
}

/**
 * Why the node is short of memory for the pylon once `left` and `pending` count it, by its commitments or, with a fresh
 * health read, by its host's free memory, or null, with the most memory a new pylon may have there, as
 * nodeMemoryAdmission gives it once `pending` has the held room taken off. It lowers `left.memoryGiB` to what the free
 * memory leaves. `placed` is the node's pylons, which roomLeft read.
 */
function memoryTight(registry: WeighingRegistry, node: NodeName, o: NodeObservation, c: NodeCapacity, need: Need, left: Room, pending: Room, placed: readonly StoredPylon[]): { why: string | null; maxMemoryGiB: number } {
  const free = freeMemory(registry, node, o, c, registry.now(), placed);
  const { maxMemoryGiB } = memoryBudget(c, free, pending.memoryGiB, 0);
  const tight = (why: string) => ({ why, maxMemoryGiB });
  const committed = `${gib(c.committedMemoryGiB + pending.memoryGiB)} of ${gib(c.memoryGiB)} GiB of memory committed`;
  if (c.committedMemoryGiB + pending.memoryGiB > c.memoryGiB) return tight(`is overcommitted, with ${committed}`);
  if (left.memoryGiB < 0) return tight(`has ${committed}, and the pylon needs ${need.resources.memoryGiB}`);
  // With no fresh reading of its free memory, the node is weighed by its commitments alone.
  if (free !== null) {
    if (need.resources.memoryGiB > maxMemoryGiB) {
      const less = [free.untouchedGiB > 0 && `${gib(free.untouchedGiB)} GiB its pylons have yet to touch`, pending.memoryGiB > 0 && `${gib(pending.memoryGiB)} GiB for pylons about to boot there`].filter((s) => s !== false);
      return tight(`has ${gib(free.availableGiB)} GiB of memory free${less.length > 0 ? `, less ${less.join(" and ")}` : ""}, and the pylon needs ${need.resources.memoryGiB} GiB with ${memoryHeadroomGiB} GiB to spare`);
    }
    left.memoryGiB = Math.min(left.memoryGiB, free.availableGiB - free.untouchedGiB - pending.memoryGiB - need.resources.memoryGiB);
  }
  return { why: null, maxMemoryGiB };
}

/**
 * The pylons on `node` that run only because a hold (`awaitedUntil`) keeps them up. Their room is other work's to take:
 * placement counts it as free, and `freeHeldRoom` pauses them once the node needs it.
 */
function heldOnly(registry: PlacementRegistry, node: NodeName, now: number) {
  return registry.threads.pylonsWithHeldThreadsOn(node).filter(({ pylon, thread: { awaitedUntil, ...unheld } }) => pylon.failed === null && awaitedUntil !== undefined
    && desiredPhase({ ...unheld, awaitedUntil }, now) === "running" && desiredPhase(unheld, now) === "paused");
}
const heldRoom = (registry: PlacementRegistry, node: NodeName, now: number) => heldOnly(registry, node, now).reduce((gib, { pylon }) => gib + pylon.boot.resources.memoryGiB, 0);

/**
 * Releases the holds on `node` while the rest of its work leaves it short of memory: committed past its size,
 * or with less free than the headroom a start keeps, so a held pylon pauses for a start or a wake that took its room.
 * The soonest to end goes first.
 */
export function freeHeldRoom(registry: WeighingRegistry & { placement: Pick<Registry["placement"], "releaseHold">; threads: Pick<Registry["threads"], "pylonsWithThreadsAmong"> }, node: NodeName): ThreadId[] {
  const record = registry.nodes.nodes().find((n) => n.name === node);
  const o = record?.state === "online" ? record.observation : null;
  if (o == null) return [];
  const now = registry.now();
  const held = heldOnly(registry, node, now).sort((a, b) => a.thread.awaitedUntil! - b.thread.awaitedUntil!);
  if (held.length === 0) return [];
  // Every pass asks this while a hold is up, so it reads only the pylons that take or give back room: those the node
  // or its health read names, and those about to boot. The rest of what the node ever had is stopped and stays so.
  const named = [...new Set([...o.pylons.map((p) => p.pylonId), ...residentIn(registry.nodeMetrics.latestHealthSample(node)?.values ?? {}).keys()])];
  const placed = registry.threads.pylonsWithThreadsAmong(node, named);
  const { left, pending } = roomLeft(registry, node, o, o.capacity, { cpus: 0, memoryGiB: 0, diskGiB: 0 }, placed);
  const free = freeMemory(registry, node, o, o.capacity, now, placed.map(({ pylon }) => pylon));
  // A pylon still up that is to pause, as one whose hold went on an earlier pass, gives its room back soon.
  const up = new Set(o.pylons.filter(isUp).map((p) => p.pylonId));
  const pausing = placed.filter(({ pylon, thread }) => up.has(pylon.pylonId) && !wantsToRun(thread, now))
    .reduce((gib, { pylon }) => gib + pylon.boot.resources.memoryGiB, 0);
  let short = Math.max(-left.memoryGiB, free === null ? 0 : memoryHeadroomGiB - (free.availableGiB - free.untouchedGiB - pending.memoryGiB)) - pausing;
  const released: ThreadId[] = [];
  for (const { pylon, thread } of held) {
    if (short <= 0) break;
    registry.placement.releaseHold(thread.id, thread.awaitedUntil!);
    released.push(thread.id);
    short -= pylon.boot.resources.memoryGiB;
  }
  return released;
}

/**
 * What a node keeps free past the pylon's memory. The new VM's controller and QEMU hold a few hundred MiB over its guest
 * memory, MemAvailable moves between reads a minute apart, and a host left no page cache stalls every VM on it.
 */
const memoryHeadroomGiB = 1;
/** A health read older than this, as when a node's reads keep failing, no longer says what it has free. */
const freshReadMs = 2 * backgroundReadMs;

/** What each pylon's processes held, by a health read's values. */
const residentIn = (values: HealthSample["values"]) => new Map(Object.entries(values).flatMap(([key, value]) => {
  const s = seriesOf(key);
  return s?.kind === "pylonResident" ? [[s.pylon, value] as const] : [];
}));

/**
 * The node's MemAvailable in its newest health read, and how much of it the node's up pylons are yet to take: a guest
 * takes its memory from the host only as it touches it, so a pylon whose processes hold less than its size will take
 * the rest. An up pylon the read did not name booted since the read, so it is yet to take all of it, on a node whose
 * probe names its pylons' processes. Only pylon-vm's does, and only its probe reports a filesystem of pylons' disks. On
 * any other node, such as a Docker node, such a pylon counts as all touched, since no read could say. On a pylon-vm
 * node, orphaned VMs, which the registry has not placed there, are yet to take what the probe commits beyond the placed
 * up pylons, less what the read found their processes hold. One the
 * observation does not count yet is left out, since `roomLeft` counts all it asked for. Null without a read in the
 * last `freshReadMs`, or from a host that reports no memory. `among` is the node's pylons, or at least each one
 * the observation or the health read names, and without it the node's pylons are read once the health read counts.
 */
function freeMemory(registry: Pick<WeighingRegistry, "nodeMetrics">, node: NodeName, o: NodeObservation, c: NodeCapacity, now: number, among: readonly StoredPylon[] | (() => readonly StoredPylon[])): { availableGiB: number; untouchedGiB: number; sampledAt: number } | null {
  const read = registry.nodeMetrics.latestHealthSample(node);
  const availableGiB = read?.values.memAvailable;
  if (read == null || now - read.at > freshReadMs || availableGiB === undefined) return null;
  const resident = residentIn(read.values);
  const namesProcesses = c.disks?.some((d) => d.pylons === true) === true;
  const seen = new Map(o.pylons.map((p) => [p.pylonId, p]));
  const placed = typeof among === "function" ? among() : among;
  let placedUpGiB = 0;
  let untouchedGiB = 0;
  for (const pylon of placed) {
    const p = seen.get(pylon.pylonId);
    if (p === undefined || !isUp(p) || uncounted(pylon, p).memoryGiB > 0) continue;
    const size = pylon.boot.resources.memoryGiB;
    const held = resident.get(pylon.pylonId);
    placedUpGiB += size;
    untouchedGiB += held !== undefined ? Math.max(0, size - held) : namesProcesses ? size : 0;
  }
  // The probe commits an orphaned VM's memory, but the registry does not know its size, so the orphans count together.
  const ids = new Set(placed.map((p) => p.pylonId));
  const orphansHeldGiB = [...resident].reduce((sum, [id, held]) => ids.has(id) ? sum : sum + held, 0);
  if (namesProcesses) untouchedGiB += Math.max(0, c.committedMemoryGiB - placedUpGiB - orphansHeldGiB);
  return { availableGiB, untouchedGiB, sampledAt: read.at };
}

/** A probe from before filesystems were reported is held only to the disk fitting. */
function diskShort(c: NodeCapacity, left: Room, need: Room): string | null {
  const pylons = c.disks?.find((d) => d.pylons === true);
  if (pylons !== undefined) return diskRefusal(pylons, left.diskGiB + need.diskGiB, need.diskGiB);
  return left.diskGiB < 0 ? `has ${gib(left.diskGiB + need.diskGiB)} GiB of disk free, and the pylon needs ${need.diskGiB}` : null;
}

/**
 * Why a start on a node it names cannot boot the pylon there for want of disk, or null. Also null for a node it cannot
 * weigh, and for one that reports no pylons' filesystem, such as a Docker node or one with an older probe.
 */
export function namedDiskShort(registry: PlacementRegistry, name: NodeName, need: Room): string | null {
  const node = registry.nodes.nodes().find((n) => n.name === name);
  const o = node?.state === "online" ? node.observation : null;
  if (o == null || !o.capacity.disks?.some((d) => d.pylons === true)) return null;
  return diskShort(o.capacity, roomLeft(registry, name, o, o.capacity, need).left, need);
}

/**
 * The room the node has left once a pylon that holds `need` more boots there: what its observation does not count as
 * committed, less what its pylons about to boot or wake and the starts placed there will hold (`pending`), but for those
 * that wait for their owner's cap. `placed`
 * is the node's pylons with their threads, or at least each one that is to be up.
 */
export function roomLeft(registry: PlacementRegistry, node: NodeName, o: NodeObservation, c: NodeCapacity, need: Room,
  placed: readonly { pylon: StoredPylon; thread: Thread }[] = registry.threads.pylonsWithThreadsOn(node)): { left: Room; pending: Room } {
  const now = registry.now();
  const seen = new Map(o.pylons.map((p) => [p.pylonId, p]));
  const pending = [...placed
    .filter(({ pylon, thread }) => pylon.failed === null && wantsToRun(thread, now) && registry.placement.heldFor(pylon.pylonId) !== "cap")
    .map(({ pylon }) => uncounted(pylon, seen.get(pylon.pylonId))), ...registry.placement.reserved(node)]
    .reduce((total, r) => ({ cpus: total.cpus + r.cpus, memoryGiB: total.memoryGiB + r.memoryGiB, diskGiB: total.diskGiB + r.diskGiB }), { cpus: 0, memoryGiB: 0, diskGiB: 0 });
  const left: Room = {
    cpus: c.cpus - c.committedCpus - pending.cpus - need.cpus,
    memoryGiB: c.memoryGiB - c.committedMemoryGiB - pending.memoryGiB - need.memoryGiB,
    diskGiB: c.diskFreeGiB - pending.diskGiB - need.diskGiB,
  };
  return { left, pending };
}

/**
 * What a pylon the planner is about to boot or wake will hold that its node's capacity does not count yet. One the node
 * has yet to report will hold all it asked for. A stopped VM, or one whose controller died and a person retried, boots
 * again and holds its CPUs and memory again. A broken VM that is still up already holds them.
 */
export function uncounted(p: StoredPylon, seen: PylonObservation | undefined): Room {
  const { cpus, memoryGiB, diskGiB } = p.boot.resources;
  if (seen === undefined) return { cpus, memoryGiB, diskGiB };
  const reboots = seen.phase === "stopped" || (crashed(seen) && p.retrying);
  return reboots ? { cpus, memoryGiB, diskGiB: 0 } : { cpus: 0, memoryGiB: 0, diskGiB: 0 };
}

export function overcommitted(c: NodeRecord["capacity"]): boolean {
  return c !== null && c.committedMemoryGiB > c.memoryGiB;
}

export interface Tally { pylons: number; cpus: number; memoryGiB: number }
/**
 * The pylons in a node's latest observation, by what they hold. One that is up, in any phase but stopped, or broken by
 * anything but a controller that exited, holds its CPUs and memory, and a paused one, stopped with its thread not
 * archived or deleted, needs them back to wake. A crashed one, broken because its controller exited or failed to boot
 * the VM, holds only its disk, and needs its CPUs and memory back for a retry. An archived one, paused or crashed with
 * its thread archived or deleted, holds only its disk and boots only once the thread is unarchived. An orphaned VM is
 * one the registry has not placed on the node, whose CPUs and memory the control plane does not know.
 */
export interface NodePylons { up: Tally; paused: Tally; archived: Tally; crashed: Tally; orphaned: readonly PylonId[]; stuck: readonly StuckPylon[] }

/**
 * Longer than a fresh boot's setup may run, 20 minutes, with its boot hooks and the deadline the controller gives each, and
 * than a delete that backs off over 5 failed tries, so a pylon in one phase this long will not leave it on its own.
 */
export const stuckAfterMs = 30 * 60_000;
/**
 * A pylon in no tally because it has been booting, stopping or deleting at least `stuckAfterMs`, with what it holds.
 * `doing` is the phase the node shows it in, since `since`, or `deleting` when the node shows none. A delete counts from
 * `deleteAskedAt`, the thread's delete or its archived disk's, as pylon-vm shows a pylon it deletes in the phase it was in.
 */
export interface StuckPylon {
  pylonId: PylonId; thread: string; doing: "booting" | "stopping" | "deleting"; since: string; deleteAskedAt: string | null; cpus: number; memoryGiB: number;
}

export function nodePylons(registry: TallyRegistry, node: NodeRecord): NodePylons | null {
  if (node.observation === null) return null;
  const zero = (): Tally => ({ pylons: 0, cpus: 0, memoryGiB: 0 });
  const tallies = { up: zero(), paused: zero(), archived: zero(), crashed: zero() };
  const orphaned: PylonId[] = [];
  const stuck: StuckPylon[] = [];
  const now = registry.now();
  const transitions = registry.nodes.transitions(node.name);
  const deletes = registry.threads.deletesAskedOn(node.name);
  const placed = new Map(registry.threads.pylonsWithStatusOn(node.name).map((p) => [p.pylon.pylonId, p]));
  for (const seen of node.observation.pylons) {
    const found = placed.get(seen.pylonId);
    if (found === undefined) {
      orphaned.push(seen.pylonId);
      continue;
    }
    const { pylon: p, status } = found;
    const deleteAt = deletes.get(seen.pylonId);
    const moving = transitions.get(seen.pylonId);
    if ([deleteAt, moving?.since].some((at) => at !== undefined && now - at >= stuckAfterMs)) {
      const holds = isUp(seen) ? p.boot.resources : { cpus: 0, memoryGiB: 0 };
      const iso = (at: number) => new Date(at).toISOString();
      stuck.push({
        pylonId: p.pylonId, thread: p.thread, doing: moving?.phase ?? "deleting", since: iso(moving?.since ?? deleteAt!),
        deleteAskedAt: deleteAt === undefined ? null : iso(deleteAt), cpus: holds.cpus, memoryGiB: holds.memoryGiB,
      });
      continue;
    }
    const tally = tallies[!isUp(seen) && !isOpenStatus(status) ? "archived"
      : crashed(seen) ? "crashed" : isUp(seen) ? "up" : "paused"];
    tally.pylons += 1;
    tally.cpus += p.boot.resources.cpus;
    tally.memoryGiB += p.boot.resources.memoryGiB;
  }
  return { ...tallies, orphaned, stuck };
}

/** The node as `GET /v1/nodes` and `nexus doctor` read it: its record without the observation, and what its pylons hold. */
export function nodeSummary(registry: TallyRegistry, record: NodeRecord) {
  const { observation, ...n } = record;
  return { ...n, observedAt: observation?.observedAt ?? null, overcommitted: overcommitted(n.capacity), pylons: nodePylons(registry, record) };
}
