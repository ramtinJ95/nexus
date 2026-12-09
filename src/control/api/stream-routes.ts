import { Refusal } from "../refusal.ts";
import { eventCursor, eventKinds, eventMatches, type EventFilter } from "../events.ts";
import { ok, on, type RouteEntry, type ApiKit } from "./kit.ts";
import { anyAllowed } from "./access.ts";
import { streamRoutes as routes } from "../../contract/streams.ts";

export function streamRoutes(kit: Pick<ApiKit, "thread" | "stream" | "followEvents" | "registry" | "agents">): readonly RouteEntry[] {
  const { thread, stream, followEvents, registry, agents } = kit;

  return [
    on(routes.events, anyAllowed, (_, { query, caller }) => {
      const since = query.since === "latest" ? registry.threads.newestEvent() : query.since ?? "0";
      try { eventCursor(since); } catch { throw new Refusal("invalid", "invalid event cursor"); }
      if (query.kinds.some((k) => !(eventKinds as readonly string[]).includes(k))) throw new Refusal("invalid", "unknown event kind");
      const filter: EventFilter = { kinds: query.kinds, ...(query.thread === undefined ? {} : { thread: query.thread }), ...(query.project === undefined ? {} : { project: query.project }) };
      const read = (from: string) => registry.threads.eventBatch(from, filter);
      const first = read(since);
      if (!query.follow) return ok(first.events);
      // Every kind, so each batch moves the watermark past the events the filter leaves out.
      return { stream: (res) => followEvents(res, caller, first, read, (onEvents) => registry.threads.followEvents(eventKinds, onEvents), (event) => eventMatches(filter, event)) };
    }),
    on(routes.threadEvents, anyAllowed, ({ thread: id }, { caller }) => {
      const t = thread(id, { status: "kept", agent: "harness" });
      return { stream: (res) => stream(res, caller, t, () => agents.harness.watch(t), agents.harness.frames()) };
    }),
    on(routes.workerEvents, anyAllowed, ({ thread: id }, { caller }) => {
      const t = thread(id, { status: "kept", agent: "claude" });
      return { stream: (res) => stream(res, caller, t, () => agents.claude.watch(t), agents.claude.frames()) };
    }),
  ];
}
