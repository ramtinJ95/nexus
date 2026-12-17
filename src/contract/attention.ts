/** What of a thread wants the person's eye: the first of these that holds, in this order, as control/attention.ts reads it. */
export type Attention =
  /** The pylon or the Claude worker's launch failed. */
  | "failed"
  /**
   * The thread's review ended for the person, or one of its questions has no answer yet, or, in a project with
   * auto-review, the builder ended three turns in a row without a pull request, two of them after a Nexus nudge, or one of
   * its open pull requests has no review and none will start on its own.
   */
  | "decision"
  /** The Claude worker's latest turn died and Nexus does not resume it, so `resume.state` is `person`. A turn that starts since ends it. */
  | "died"
  /** A task hit the restart limit, which ended the run, and the run needs a retry, whether any client watches the thread or not. */
  | "parked"
  /** The Claude worker's session stopped on its usage limit, so `usageLimit` is present. Seen does not clear it; the next turn does. */
  | "limited"
  /** The planner has held the pylon's boot or wake long enough, so `pylon.held.lasting` is true. */
  | "boot-held"
  /** `lastReplyAt` is later than `seenAt`, or `seenAt` is null. */
  | "reply"
  /** A harness or reported session turn runs. */
  | "working"
  /** A session waits for input. */
  | "waiting"
  | null;

/**
 * Whether each attention waits on the person, which keeps a thread's row bright and notifies on a change to it. Waiting
 * ranks below working, but only waiting is blocked on the person.
 */
const waitsOnPerson: Record<NonNullable<Attention>, boolean> = {
  failed: true, decision: true, died: true, parked: true, limited: true, "boot-held": true, reply: true, working: false, waiting: true,
};

export const needsPerson = (attention: Attention) => attention !== null && waitsOnPerson[attention];

/**
 * A boot or wake the planner holds: `why` goes on after "as ", `since` is when it first held it, and `lasting` says it
 * has held long enough to be the thread's attention, so a wait on it is not worth going on with.
 */
export interface BootHold { why: string; since: number; lasting: boolean }
