import { once } from "node:events";
import { CliError, transient } from "../errors.ts";
import { followRoute, request } from "../client.ts";
import { type Command, str, strs } from "../command.ts";
import { formatError, when } from "../format.ts";
import { followWithReconnect, untilConsumerGone } from "../wait.ts";
import { streamRoutes, type EventsQuery, type NexusEvent } from "../../contract/streams.ts";

export const eventsCommands: Readonly<Record<string, Command>> = {
  events: {
    help: ["  nexus events [--follow] [--since ID] [--thread T] [--project P] [--kind K]..."],
    args: [0, 0],
    options: { follow: { type: "boolean" }, since: { type: "string" }, thread: { type: "string" }, project: { type: "string" }, kind: { type: "string", multiple: true } },
    async run(api, _, v, follow, { io }) {
      const query: EventsQuery = { since: str(v, "since"), thread: str(v, "thread"), project: str(v, "project"), kinds: strs(v, "kind") };
      const print = async (event: NexusEvent, signal?: AbortSignal) => {
        const line = v.json ? JSON.stringify(event) : `${event.id} ${when(event.time)} ${event.thread ?? "-"} ${event.kind} ${JSON.stringify(event.payload)}`;
        if (!io.stdout.write(line + "\n")) await once(io.stdout, "drain", { signal });
        query.since = event.id;
      };
      if (v.follow !== true) {
        for (const event of await request(api, streamRoutes.events, { query }) as NexusEvent[]) await print(event);
        return;
      }
      query.follow = true;
      const stop = new AbortController();
      const dispose = untilConsumerGone(() => { stop.abort(); process.exit(0); });
      try {
        await followWithReconnect({
          signal: stop.signal,
          onError(err) {
            if (err instanceof CliError && !transient(err)) throw err;
            if (!stop.signal.aborted) io.stderr.write(`nexus: ${err instanceof CliError ? formatError(err) : (err as Error).message}; reconnecting\n`);
          },
        }, (reset) => followRoute(follow, streamRoutes.events, { query }, (event) => {
          reset();
          return print(event, stop.signal);
        }, stop.signal, (id) => { query.since = id; }));
      } finally {
        dispose();
      }
    },
  },
};
