/**
 * A person taken out of control.json's people keeps no running pylon. When the control plane starts, it archives each
 * open thread whose owner left, as an admin's archive does, which pauses its pylon. The thread store then refuses to
 * reopen it until its owner is back, and owner logins tells its probe to forget every value it holds for the pylon.
 * Reviewer, check and verify threads are their builder's owner's, so they go with that person's own threads.
 */
import { ownerLeftBackfillReason, ownerLeftText } from "./people.ts";
import type { InstallPolicy } from "./install-policy.ts";
import { openStatuses } from "./reconcile.ts";
import type { NodeName } from "../foundation/ids.ts";
import type { NodeObservation } from "../protocol/observations.ts";
import type { Registry } from "./registry.ts";
import type { Log } from "./log-once.ts";

/**
 * Runs before the planner's first tick, which pauses each pylon this archived, and lets go of a backfill run's read held
 * on a thread whose owner left, which a restart keeps and would wake its pylon. Returns the threads it archived.
 */
export function archiveOwnersLeft(registry: Pick<Registry, "threads" | "usage">, policy: Pick<InstallPolicy, "ownerLeft">, log: Log) {
  registry.threads.admitOwners(policy);
  const held = registry.usage.usageHold();
  const heldOn = held === null ? undefined : registry.threads.thread(held.thread);
  if (held !== null && heldOn?.ownerLeft === true) registry.usage.finishUsageHold(held, ownerLeftBackfillReason(heldOn.owner), Date.now());
  const left = registry.threads.storedThreads({ status: openStatuses }).filter((t) => policy.ownerLeft(t.owner));
  for (const t of left) {
    registry.threads.setThreadStatus(t.id, "archived");
    log(`archived thread ${t.id}: ${ownerLeftText(t.owner)}`);
  }
  return left.map((t) => t.id);
}

/**
 * The planner pauses no failed pylon, so each snapshot's running pylon whose record failed and whose owner left is
 * retried as a person's retry does, which for an archived thread only pauses it. A snapshot, not the start, decides,
 * as a pylon may come up while the control plane cannot see its node.
 */
export function retryFailedOfOwnersLeft(registry: Pick<Registry, "threads">, node: NodeName, observation: Pick<NodeObservation, "pylons">, log: Log) {
  for (const { pylonId, phase } of observation.pylons) {
    const p = phase === "running" ? registry.threads.pylon(pylonId) : undefined;
    if (p?.failed == null || p.node !== node) continue;
    const t = registry.threads.thread(p.thread);
    if (t?.ownerLeft !== true || !registry.threads.retryPylon(pylonId)) continue;
    log(`retried ${pylonId} of thread ${t.id}, which failed while it ran, so it pauses: ${ownerLeftText(t.owner)}`);
  }
}
