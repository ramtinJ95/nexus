/**
 * A failure judgment as `nexus show` and the thread page show it. It imports nothing at run time, so a browser can
 * bundle it.
 */
import type { NodeName } from "../foundation/ids.ts";

export const answers = ["retry", "retry-elsewhere", "person"] as const;
export type Answer = typeof answers[number];

/** What was decided and by whom: the judgment's answer, or the control plane's own rule when no judgment ran or its answer could not stand. */
export interface Verdict { answer: Answer; why: string; by: "judgment" | "control plane" }

/** What Nexus did, on the verdict or on the person's answer to the question. */
export type Outcome =
  | { kind: "retried"; node: NodeName; on: "verdict" | "answer" }
  | { kind: "moved"; from: NodeName; to: NodeName; on: "verdict" | "answer" }
  /** Nothing, for `why`. */
  | { kind: "left"; why: string };

export type Phase =
  /** The brief is saved, and once it is sent the answer is due at `deadline`. */
  | { kind: "judging"; deadline: number | null }
  /** Saved before the control plane acts, so a pass after a crash acts again. Each action converges. */
  | { kind: "acting"; verdict: Verdict }
  /** The person decides on question `judgment:<failure>`. */
  | { kind: "asked"; verdict: Verdict }
  | { kind: "done"; verdict: Verdict; outcome: Outcome };

/** A judgment as `nexus show` and the thread page show it. */
export interface JudgmentView {
  /** The failure's thread.failed event ID. */
  failure: number;
  /** Where the pylon failed. */
  node: NodeName;
  failed: string;
  /** Unix milliseconds. */
  startedAt: number;
  phase: Phase["kind"];
  /** Null while it judges. */
  verdict: Verdict | null;
  /** What Nexus did, once done, such as "retried the pylon on node-a". */
  outcome: string | null;
  /** The question the person answers, `judgment:<failure>`, while it is asked. */
  question: string | null;
  /** What the judgment was asked, null when the control plane decided without one. */
  brief: string | null;
  /** The judgment's reply, at most its last 8,000 characters. */
  reply: string | null;
}
