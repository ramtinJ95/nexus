/**
 * The work model: what a thread is to the work, where its pull request is, and what of it waits on the person. The
 * queue, the pipeline, the PR watch, the nudger, the resumer, the review loop, the inbox and the dashboard read it here.
 */
import type { ThreadId } from "../foundation/ids.ts";
import type { HarnessDefinitions } from "../protocol/harnesses.ts";
import { roleOf, servesReview, type Role } from "./agent-protocol.ts";
import type { Attention, Need } from "./attention.ts";
import { owedReviews, type Owed } from "./owed-review.ts";
import { prLocation, watchedPrs, type PrLocation } from "./pr-watch-model.ts";
import { diskHoldMs, isOpenStatus, settleStuck } from "./reconcile.ts";
import type { Registry } from "./registry.ts";
import type { Thread } from "./thread-store.ts";

/** `isReviewer` also names a reviewer that a later review of the same builder replaced. */
export function threadRole(registry: Pick<Registry, "reviews" | "planning">, t: Pick<Thread, "id" | "startedBy">): Role {
  const role = roleOf(t.startedBy);
  if (servesReview(role)) return role;
  if (registry.reviews.isReviewer(t.id)) return "reviewer";
  return registry.planning.planning(t.id) === null ? "builder" : "planning";
}

export { servesReview } from "./agent-protocol.ts";

/** The reviews thread `t` is owed (owed-review.ts), as the registry says now. */
export const owedOf = (registry: Pick<Registry, "reviews" | "planning" | "prWatches" | "projects" | "threads" | "roles">, t: Thread, definitions?: HarnessDefinitions): Owed[] => {
  const agent = registry.threads.agent(t);
  return owedReviews({
    status: t.status, serves: servesReview(threadRole(registry, t)), agent: agent.kind === "claude" ? agent.worker.harness : "nexus", roles: registry.roles,
    project: registry.projects.project(t.project), prs: watchedPrs(registry.prWatches.prWatch(t.id)), review: registry.reviews.review(t.id), reviewed: registry.reviews.prReviewed,
    ...definitions === undefined ? {} : { harnesses: definitions },
  });
};

export const prLocationOf = (registry: Pick<Registry, "reviews" | "prWatches">, id: ThreadId): PrLocation => prLocation(registry.reviews.review(id), watchedPrs(registry.prWatches.prWatch(id)));
/**
 * Why the builder declared that its task needs no change (nudge.ts), while it has no pull request, or null. A pull
 * request linked since, even to an archived thread, decides instead.
 */
export function noChangeOf(registry: Pick<Registry, "reviews" | "prWatches" | "nudges">, id: ThreadId): string | null {
  const nudge = registry.nudges.nudge(id);
  return nudge?.state === "no-change" && prLocationOf(registry, id).kind === "none" ? nudge.reason : null;
}

/**
 * A thing of a thread's that waits on the person: one of an open thread's own needs, the open thread itself stopped
 * where only the person moves it, or an archive whose disk is kept for usage that will not be read without them.
 */
export type PersonNeed = Need | { kind: "disk"; since: number } | { kind: "thread"; attention: Exclude<Attention, "reply" | "working" | "decision" | "died" | null>; since: number };

/**
 * A new reply does not wait on the person, so it has no need, but it outranks a dialog in the terminal, which the
 * session's own state says waits.
 */
export function personNeeds(registry: Pick<Registry, "threads">, t: Thread, now: number): PersonNeed[] {
  if (t.status === "archived") {
    const disk: PersonNeed[] = settleStuck(t, now) ? [{ kind: "disk", since: t.archivedAt! + diskHoldMs(t.startedBy) }] : [];
    return [...disk, ...registry.threads.needs(t).filter((n) => n.kind === "unreviewed")];
  }
  if (!isOpenStatus(t.status)) return [];
  const attention = registry.threads.attention(t.id);
  const stuck = attention === "failed" || attention === "parked" || attention === "limited" || attention === "boot-held" ? attention : attention !== "decision" && attention !== "died" && t.sessionWaiting === true ? "waiting" : null;
  const own: PersonNeed[] = [...registry.threads.needs(t)];
  if (stuck !== null) own.push({ kind: "thread", attention: stuck, since: (stuck === "boot-held" ? registry.threads.bootHold(t.pylonId)?.since : t.usageLimit?.stoppedAt) ?? Math.max(t.createdAt, t.lastAgentActivityAt) });
  return own;
}
