/**
 * The reviews a builder is owed: each open pull request the PR watch linked to it, in a project that reviews on its own,
 * that no review has started for. The review loop starts the one that is due once the builder's review before it
 * settled, and the thread's attention, `nexus doctor`, `nexus items` and the dashboard name the rest by what they wait
 * for, or by why nothing will move them. Pure, over facts its callers read, so the registry's attention reads it too.
 */
import type { HarnessDefinitions } from "../protocol/harnesses.ts";
import type { Agent, RolesLayer } from "../protocol/roles.ts";
import type { SecretGrant } from "../protocol/secret-grants.ts";
import type { AutoReview } from "../contract/projects.ts";
import { wasRead } from "./pr-watch-store.ts";
import type { ThreadStatus, WatchedPr } from "../contract/threads.ts";
import type { InstallPolicy } from "./install-policy.ts";
import { settled, waitsOnPerson } from "./review-model.ts";
import { reviewerFor } from "./review-seats.ts";
import type { Review } from "../contract/reviews.ts";

export interface OwedFacts {
  status: ThreadStatus;
  /** Whether the thread serves another builder's review, as a reviewer, check or verify thread does. */
  serves: boolean;
  /** The builder's agent (a harness id or `"nexus"`), which the reviewer seat's other-family rule reads. */
  agent: Agent;
  /** The install's reviewer seats from control.json, under the project's. */
  roles: RolesLayer | undefined;
  /** Harness definitions for worker seat resolution (built-ins plus control.json's). */
  harnesses: HarnessDefinitions;
  /** Solo-vs-shared install policy: installs that start no reviews on their own owe none. */
  policy: InstallPolicy;
  project: { autoReview?: AutoReview | null | undefined; secrets: readonly SecretGrant[]; roles?: RolesLayer | undefined } | undefined;
  prs: readonly WatchedPr[];
  /** The builder's review, the latest one started, or null. */
  review: Review | null;
  /** Whether a review ever started for the pull request, of this builder or another. */
  reviewed(repo: string, number: number): boolean;
}

/**
 * `due` starts on the review loop's next pass. `waiting` starts on its own once what `why` names ends. `asks` is one
 * no running review holds back, which the loop asks GitHub about itself, in line after the due one, since the PR watch
 * may have stopped reading it, and one ahead of it in line may have closed or been rebased meanwhile. `unmoved` never starts until the person acts, for `why`.
 */
export type Owed = { kind: "due"; pr: WatchedPr } | { kind: "waiting"; pr: WatchedPr; why: string; asks?: true } | { kind: "unmoved"; pr: WatchedPr; why: string };

/**
 * Each owed review, oldest pull request first. One at a time per builder, behind a review that has not settled, since a
 * review that waits on the person, approved or held, is the person's to land or end, and the next would replace it. A
 * review that ended stays ended: its pull request is reviewed, so it is owed nothing. A queued pull request starts only
 * once GitHub says it merges cleanly, so a builder whose earlier pull request landed rebases before the review.
 */
export function owedReviews(f: OwedFacts): Owed[] {
  if (!f.policy.startsReviews || f.project?.autoReview == null || f.serves) return [];
  const prs = f.prs.filter((pr) => wasRead(pr) && pr.state === "open" && !f.reviewed(pr.repo, pr.number)).toSorted((a, b) => a.number - b.number);
  if (prs.length === 0) return [];
  const unmoved = (why: string): Owed[] => prs.map((pr) => ({ kind: "unmoved", pr, why }));
  if (f.status !== "active") return unmoved(`its thread is ${f.status}, so no review of it starts${f.status === "archived" ? ". Unarchive the thread, and its review starts on its own" : " until it is active"}`);
  const layers = [f.roles, f.project.roles];
  const noClaude = {
    otherFamily: f.agent === "nexus"
      ? "no review of it can start: its builder runs in the harness, and its project grants no Claude token for a reviewer on another model. Grant CLAUDE_CODE_OAUTH_TOKEN for api.anthropic.com to the project (`nexus project edit`)"
      : `no review of it can start: its builder runs ${f.agent}, and its project grants no Claude token for a reviewer on another model. Grant CLAUDE_CODE_OAUTH_TOKEN for api.anthropic.com to the project (\`nexus project edit\`)`,
    named: "no review of it can start: its reviewer seat names Claude Code, and its project grants no Claude token. Grant CLAUDE_CODE_OAUTH_TOKEN for api.anthropic.com to the project (`nexus project edit`)",
  };
  const reviewer = reviewerFor({ agent: f.agent, model: "harness" }, f.project.secrets, "harness", f.policy, layers, f.harnesses, noClaude);
  if ("why" in reviewer) return unmoved(reviewer.why);
  const r = f.review;
  if (r !== null && !settled(r)) {
    const why = `its review starts once review ${r.id} of #${r.pr.number} ends, which is ${r.phase.kind}${waitsOnPerson(r) ? " and waits on the person" : ""}`;
    return prs.map((pr) => ({ kind: "waiting", pr, why }));
  }
  const first = prs.find((pr) => pr.conflict === false);
  return prs.map((pr): Owed => pr === first ? { kind: "due", pr }
    : pr.conflict === true ? { kind: "waiting", pr, why: "it conflicts with its base, so its review starts once the builder rebases it", asks: true }
    : pr.conflict === null ? { kind: "waiting", pr, why: "its review starts once GitHub says whether it conflicts with its base", asks: true }
    : { kind: "waiting", pr, why: `its review starts after #${first!.number}'s`, asks: true });
}
