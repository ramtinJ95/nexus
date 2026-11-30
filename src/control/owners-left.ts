/**
 * A person taken out of control.json's people keeps no running pylon. When the control plane starts, it archives each
 * open thread whose owner left, as an admin's archive does, which pauses its pylon. The thread store then refuses to
 * reopen it until its owner is back, and owner logins tells its probe to forget every value it holds for the pylon.
 * Reviewer, check and verify threads are their builder's owner's, so they go with that person's own threads.
 */
import type { People } from "./people.ts";
import { openStatuses } from "./reconcile.ts";
import type { Registry } from "./registry.ts";
import type { Log } from "./log-once.ts";
import { ownerLeft, ownerLeftText } from "./thread-store.ts";

/**
 * Runs before the planner's first tick, which pauses each pylon this archived, and lets go of a backfill run's read held
 * on a thread whose owner left, which a restart keeps and would wake its pylon. Returns the threads it archived.
 */
export function archiveOwnersLeft(registry: Pick<Registry, "threads" | "usage">, people: People, log: Log) {
  registry.threads.admitOwners(people);
  const held = registry.usage.usageHold();
  const heldOn = held === null ? undefined : registry.threads.thread(held.thread);
  if (held !== null && heldOn?.ownerLeft === true) registry.usage.finishUsageHold(held, `its owner ${heldOn.owner} left control.json's people, and no wake boots their pylon`, Date.now());
  const left = registry.threads.storedThreads({ status: openStatuses }).filter((t) => ownerLeft(people, t.owner));
  for (const t of left) {
    registry.threads.setThreadStatus(t.id, "archived");
    log(`archived thread ${t.id}: ${ownerLeftText(t.owner)}`);
  }
  return left.map((t) => t.id);
}
