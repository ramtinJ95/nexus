/**
 * What the API serves of a thread's review in place of the stored record: its public facts, what the person's Land
 * press does now and the holds it reads, so a client renders the merge policy's answer instead of running the policy
 * itself. The record's token, its asks and its outbox stay on the control plane.
 */
import { holdRule } from "./holds.ts";
import { holdsAt, landPress } from "./policy.ts";
import { askingHolds } from "./questions.ts";
import { ended, prRounds } from "./review-model.ts";
import type { Question, Review, ReviewView } from "../contract/reviews.ts";

export function reviewView(review: Review, questions: readonly Question[]): ReviewView {
  const asking = askingHolds(questions, review.id);
  const { phase } = review;
  return {
    id: review.id,
    pr: review.pr.number,
    head: review.rounds.at(-1)!.head,
    ended: ended(review),
    phase: phase.kind === "needs-person" ? { kind: phase.kind, reasons: phase.reasons } : { kind: phase.kind },
    round: prRounds(review).spent,
    maxRounds: prRounds(review).max,
    reviewer: { thread: review.reviewer, model: review.models.reviewer },
    landsWhenApproved: review.land !== null,
    holds: holdsAt(review).map((h) => ({ ...h, ...holdRule(h.code) })),
    press: landPress(review),
    question: asking === undefined ? null : { id: asking.id, head: asking.holds.head, holds: asking.holds.holds },
  };
}
