/** The cases the merge policy reserves for the person, which a question or a hold names, and what each is called. It imports nothing. */

export const reservedCases = ["secrets", "egress", "auth", "tailnet", "destructive-migration", "image-rebuild", "cli-breaking", "irreversible"] as const;
export type ReservedCase = typeof reservedCases[number];

/** The cases only the repository releases come from, Nexus's own, can touch: its tailnets, its pylon image and its CLI. */
const releaseOnly: readonly ReservedCase[] = ["tailnet", "image-rebuild", "cli-breaking"];
/** The cases a reviewer classifies a pull request under: every one in the repository releases come from, and the rest in any other. */
export const reservedFor = (ofReleaseRepo: boolean): readonly ReservedCase[] => ofReleaseRepo ? reservedCases : reservedCases.filter((c) => !releaseOnly.includes(c));

export const reservedNames: Readonly<Record<ReservedCase, string>> = {
  secrets: "changes to secrets", egress: "changes to the egress allowlist", auth: "changes to login or auth", tailnet: "changes to the tailnets",
  "destructive-migration": "database migrations that delete or rewrite existing data", "image-rebuild": "pylon image rebuilds",
  "cli-breaking": "breaking changes to the CLI's contract", irreversible: "anything irreversible",
};

/**
 * What a hold is, which decides its rule, and its text, which only the person reads. A reserved case the reviewer
 * named and one the paths hit are separate codes, so a waiver of the one the person saw never covers the other.
 * `loop` is a reason of the review loop's own, such as a deploy's failure, `stale-head` the line a held review
 * gains when its head moves, and `waiver-not-carried` the line saying why the person's Land at an earlier head did not
 * carry to this one.
 */
export type HoldCode =
  | "same-model" | "not-approved" | "open-findings" | "unanswered" | "check-failed" | "live-failed" | "github-checks"
  | "not-approved-head" | "conflict" | "pr-not-open" | "not-checked-live" | "worker-approved" | "check-changed"
  | "verify-changed" | "no-second-reviewer" | `reserved:${ReservedCase}` | `reserved-path:${ReservedCase}` | "stale-head" | "waiver-not-carried" | "loop";
export interface Hold { code: HoldCode; text: string }

/** Whether a hold meets every landing of the same approved head again, and whether the person may waive it, and why. */
export interface HoldRule { holdsAgain: boolean; waivable: boolean; why: string }
