import { sessionKinds } from "../../images/pylon/nexus-contract.ts";

export const sessionActivityTtlMs = 30 * 60_000;
export const maxActiveSessions = 16;

export const eventKinds = [...sessionKinds, "thread.turn-ended", "thread.failed", "thread.parked", "attention.changed", "pull-request.feedback", "pull-request.linked", "pull-request.error", "pull-request.error-cleared", "release.changed", "health.changed", "review.changed", "review.waived", "review.approval-carried", "review.waiver-carried", "usage-limit.continued", "thread.resumed"] as const;
export type EventKind = typeof eventKinds[number];

export interface NexusEvent {
  id: string;
  time: number;
  thread: string | null;
  project: string | null;
  kind: EventKind;
  payload: Record<string, unknown>;
}
export interface EventFilter { thread?: string; project?: string; kinds?: readonly string[] }
/** Whether the event is one the filter keeps, as the log's read with it selects them. */
export const eventMatches = (filter: EventFilter, event: NexusEvent) => (filter.thread === undefined || event.thread === filter.thread)
  && (filter.project === undefined || event.project === filter.project) && (filter.kinds === undefined || filter.kinds.length === 0 || filter.kinds.includes(event.kind));
export function eventCursor(value: string): number {
  if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("invalid event cursor");
  return Number(value);
}
