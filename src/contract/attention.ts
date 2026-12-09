export type Attention = "failed" | "decision" | "died" | "parked" | "limited" | "boot-held" | "reply" | "working" | "waiting" | null;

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
