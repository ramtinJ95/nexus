/**
 * Node admission and placement: weighs candidate nodes for a pylon start, enforces host memory and disk admission,
 * releases held-builder room under pressure, and computes per-node room left.
 */
import { nodeGrants, ownerBoot, sshRefusal, type BootInputs } from "../protocol/spawn.ts";
import type { NodeName, ThreadId } from "../foundation/ids.ts";
import { diskRefusal, keptFreeGiB } from "../disk-space.ts";
import { heldSecrets, type NodeCapacity, type NodeObservation, type PylonObservation } from "../protocol/observations.ts";
import { desiredPhase, wantsToRun } from "./reconcile.ts";
import { NoRoom, Refusal } from "./refusal.ts";
import { gib } from "../util/gib.ts";
import { backgroundReadMs, seriesOf, type HealthSample } from "./node-metrics.ts";
import type { Registry } from "./registry.ts";
import type { NodeRecord } from "./node-store.ts";
import type { StoredPylon } from "./pylon-store.ts";
import type { Placement, Room, Thread, Weighed } from "../contract/threads.ts";
import type { MemoryAdmission, MemoryShortfall, PlacementReport } from "../contract/reports.ts";

/** What probe capabilities a node's observation advertises, checked the one way by placement and thread starts. */
export const probeSupports = {
  ownerGrants: (o: NodeObservation | null | undefined): boolean => o?.ownerGrants === true,
  /** `ownerGrants` rules out pre-merge `main` probes, and `initialLaunch` reached `multiplayer` in #774 (after #736). */
  syncedSetupFiles: (o: NodeObservation | null | undefined): boolean => o?.ownerGrants === true && o?.initialLaunch === true,
  longPrompts: (o: NodeObservation | null | undefined): boolean => o?.longPrompts === true,
  importedHistory: (o: NodeObservation | null | undefined): boolean => o?.importedHistory === true,
  nestedVirtualization: (o: NodeObservation | null | undefined): boolean => o?.nestedVirtualization === true,
} as const;

/** A controller that exited or failed to boot the VM leaves it down, holding only its disk. */
export const crashed = (p: PylonObservation) => p.phase === "broken" && p.cause === "controller";
/** The VM holds its CPUs and memory. */
export const isUp = (p: PylonObservation) => p.phase !== "stopped" && !crashed(p);

export type PlacementRegistry = Pick<Registry, "now"> & {
  nodes: Pick<Registry["nodes"], "nodes" | "node">;
  placement: Pick<Registry["placement"], "reserved" | "heldFor">;
  threads: Pick<Registry["threads"], "pylonsWithStatusOn" | "pylonsWithThreadsOn" | "pylonsWithHeldThreadsOn">;
};
export type WeighingRegistry = PlacementRegistry & { nodeMetrics: Pick<Registry["nodeMetrics"], "latestHealthSample"> };

type Need = Pick<BootInputs, "image" | "resources" | "network" | "repo" | "dotfiles"> & { ownerSetup?: BootInputs["ownerSetup"] };

/** Round a positive shortage up to tenths of a GiB, never telling a waiter that zero more will suffice. */
export const roundUpTenths = (value: number) => Math.ceil(value * 10) / 10;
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
  const placed = registry.threads.pylonsWithThreadsOn(node.name);
  const { pending } = roomLeft(registry, node.name, o, o.capacity, { cpus: 0, memoryGiB: 0, diskGiB: 0 }, placed);
  const reclaimable = heldRoom(registry, node.name, o, registry.now());
  const free = freeMemory(registry, node.name, o, o.capacity, registry.now(), placed.map(({ pylon }) => pylon));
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
  const node = registry.nodes.node(name);
  const o = node?.state === "online" ? node.observation : null;
  if (o == null) return null;
  const never = tooSmall(o.capacity, need);
  if (never !== null) return { why: never, frees: false };
  // Apart from the image, secrets and disk weigh asks for first, which a named start may still lack.
  const placed = registry.threads.pylonsWithThreadsOn(name);
  const { left, pending } = roomLeft(registry, name, o, o.capacity, need.resources, placed);
  const held = heldRoom(registry, name, o, registry.now());
  pending.memoryGiB -= held;
  left.memoryGiB += held;
  const tight = memoryTight(registry, name, o, o.capacity, need, left, pending, placed.map(({ pylon }) => pylon));
  return tight.why === null ? null : { why: `${tight.why}; ${shortfallText({ node: name, missingGiB: need.resources.memoryGiB - tight.maxMemoryGiB })}`, frees: true };
}

/** Why the node could never hold the pylon's memory, however much frees there, or null. */
const tooSmall = (c: NodeCapacity, need: Need): string | null => need.resources.memoryGiB + memoryHeadroomGiB > c.memoryGiB
  ? `has ${gib(c.memoryGiB)} GiB of memory, and the pylon needs ${need.resources.memoryGiB} GiB with ${memoryHeadroomGiB} GiB to spare` : null;

/** `short` marks a node that refused the pylon for its room alone. */
function weigh(registry: WeighingRegistry, node: NodeRecord, need: Need): Weighed | { node: NodeName; refused: string; short: true; missingGiB: number } {
  const refused = (why: string): Weighed => ({ node: node.name, refused: why });
  const o = node.observation;
  if (node.state !== "online" || o === null) return refused("is offline");
  const { capacity: c } = o;
  if (!o.artifacts.includes(need.image)) return refused(`does not hold image ${need.image}`);
  if (need.resources.nestedVirtualization === true && !probeSupports.nestedVirtualization(o)) return refused("cannot give a pylon KVM of its own: its probe does not report nested virtualization");
  // A probe gets a held secret soon after it starts, and the planner holds the boot until then. An owner's comes with the start.
  const missing = nodeGrants(need).map((s) => s.name).filter((name) => !o.grants.secrets.includes(name) && !o.heldSecrets.includes(name));
  const from = (name: string) => heldSecrets.includes(name) ? `${name}, which its probe is too old to take from the control plane` : `${name} in its secret file`;
  if (missing.length > 0) return refused(`has no secret ${missing.map(from).join(", ")}`);
  if (ownerBoot(need) && !probeSupports.ownerGrants(o)) return refused("has a probe that would boot an owner's logins from its secret file when it was not handed them, so it needs this release of Nexus");
  if ((need.ownerSetup?.files.length ?? 0) > 0 && !probeSupports.syncedSetupFiles(o)) return refused("has a probe that cannot apply synced setup files, so it needs this release of Nexus");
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
  const held = heldRoom(registry, node.name, o, registry.now());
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
 * placement counts it as free, and `freeHeldRoom` pauses them once the node needs it. Only one whose room the node
 * counts, up or about to boot (roomLeft's `pending`), has room to give: one stopped while it waits for its owner's cap
 * holds none.
 */
function heldOnly(registry: PlacementRegistry, node: NodeName, o: NodeObservation, now: number) {
  const seen = new Map(o.pylons.map((p) => [p.pylonId, p]));
  const holdsRoom = (pylon: StoredPylon) => {
    const p = seen.get(pylon.pylonId);
    return (p !== undefined && isUp(p)) || (registry.placement.heldFor(pylon.pylonId) !== "cap" && uncounted(pylon, p).memoryGiB > 0);
  };
  return registry.threads.pylonsWithHeldThreadsOn(node).filter(({ pylon, thread: { awaitedUntil, ...unheld } }) => pylon.failed === null && awaitedUntil !== undefined
    && desiredPhase({ ...unheld, awaitedUntil }, now) === "running" && desiredPhase(unheld, now) === "paused" && holdsRoom(pylon));
}
const heldRoom = (registry: PlacementRegistry, node: NodeName, o: NodeObservation, now: number) => heldOnly(registry, node, o, now).reduce((gib, { pylon }) => gib + pylon.boot.resources.memoryGiB, 0);

/**
 * Releases the holds on `node` while the rest of its work leaves it short of memory: committed past its size,
 * or with less free than the headroom a start keeps, so a held pylon pauses for a start or a wake that took its room.
 * The soonest to end goes first.
 */
export function freeHeldRoom(registry: WeighingRegistry & { placement: Pick<Registry["placement"], "releaseHold">; threads: Pick<Registry["threads"], "pylonsWithThreadsAmong"> }, node: NodeName): ThreadId[] {
  const record = registry.nodes.node(node);
  const o = record?.state === "online" ? record.observation : null;
  if (o == null) return [];
  const now = registry.now();
  const held = heldOnly(registry, node, o, now).sort((a, b) => a.thread.awaitedUntil! - b.thread.awaitedUntil!);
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
export const memoryHeadroomGiB = 1;
/** A health read older than this, as when a node's reads keep failing, no longer says what it has free. */
const freshReadMs = 2 * backgroundReadMs;

/** What each pylon's processes held, by a health read's values. */
export const residentIn = (values: HealthSample["values"]) => new Map(Object.entries(values).flatMap(([key, value]) => {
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
 * the observation or the health read names.
 */
export function freeMemory(registry: Pick<WeighingRegistry, "nodeMetrics">, node: NodeName, o: NodeObservation, c: NodeCapacity, now: number, among: readonly StoredPylon[]): { availableGiB: number; untouchedGiB: number; sampledAt: number } | null {
  const read = registry.nodeMetrics.latestHealthSample(node);
  const availableGiB = read?.values.memAvailable;
  if (read == null || now - read.at > freshReadMs || availableGiB === undefined) return null;
  const resident = residentIn(read.values);
  const namesProcesses = c.disks?.some((d) => d.pylons === true) === true;
  const seen = new Map(o.pylons.map((p) => [p.pylonId, p]));
  let placedUpGiB = 0;
  let untouchedGiB = 0;
  for (const pylon of among) {
    const p = seen.get(pylon.pylonId);
    if (p === undefined || !isUp(p) || uncounted(pylon, p).memoryGiB > 0) continue;
    const size = pylon.boot.resources.memoryGiB;
    const held = resident.get(pylon.pylonId);
    placedUpGiB += size;
    untouchedGiB += held !== undefined ? Math.max(0, size - held) : namesProcesses ? size : 0;
  }
  // The probe commits an orphaned VM's memory, but the registry does not know its size, so the orphans count together.
  const ids = new Set(among.map((p) => p.pylonId));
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
  const node = registry.nodes.node(name);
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
