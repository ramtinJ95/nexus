import { sessionKinds } from "../../images/pylon/nexus-contract.ts";
import { controlEventKinds, type EventKind, type NexusEvent } from "../contract/streams.ts";

export const sessionActivityTtlMs = 30 * 60_000;
export const maxActiveSessions = 16;

export const eventKinds = [...sessionKinds, ...controlEventKinds] as const satisfies readonly EventKind[];

export interface EventFilter { thread?: string; project?: string; kinds?: readonly string[] }
/** Whether the event is one the filter keeps, as the log's read with it selects them. */
export const eventMatches = (filter: EventFilter, event: NexusEvent) => (filter.thread === undefined || event.thread === filter.thread)
  && (filter.project === undefined || event.project === filter.project) && (filter.kinds === undefined || filter.kinds.length === 0 || filter.kinds.includes(event.kind));
export function eventCursor(value: string): number {
  if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("invalid event cursor");
  return Number(value);
}
