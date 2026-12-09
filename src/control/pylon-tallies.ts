/**
 * Node pylon tallies, stuck-pylon detection, and node summaries shown by the dashboard, `GET /v1/nodes`, and `nexus doctor`.
 */
import type { PylonId } from "../foundation/ids.ts";
import { isOpenStatus } from "./reconcile.ts";
import type { Registry } from "./registry.ts";
import type { NodeRecord } from "./node-store.ts";
import type { NodePylons, StuckPylon, Tally } from "../contract/reports.ts";
import { crashed, isUp, type PlacementRegistry } from "./placement.ts";

export type TallyRegistry = PlacementRegistry & {
  nodes: Pick<Registry["nodes"], "transitions">;
  threads: Pick<Registry["threads"], "deletesAskedOn">;
};

export function overcommitted(c: NodeRecord["capacity"]): boolean {
  return c !== null && c.committedMemoryGiB > c.memoryGiB;
}

/**
 * Longer than a fresh boot's setup may run, 20 minutes, with its boot hooks and the deadline the controller gives each, and
 * than a delete that backs off over 5 failed tries, so a pylon in one phase this long will not leave it on its own.
 */
export const stuckAfterMs = 30 * 60_000;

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
