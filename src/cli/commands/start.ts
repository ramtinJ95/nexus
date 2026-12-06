/**
 * nexus start, apart from the other thread commands, since its brief is checked by the API's own rules, which load zod
 * and the contract's parsers that no other thread command needs.
 */
import { threadRoutes as routes } from "../../contract/threads.ts";
import { startRules } from "../../contract/threads-parse.ts";
import { projectOf } from "../refs.ts";
import { UsageError } from "../transport.ts";
import { request, type Command } from "../kit.ts";
import { briefOf, briefOptions } from "../brief.ts";
import { thenWatch, watchOf, watchOptions } from "./watch.ts";

const listed = (names: readonly string[]) => names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

export const startCommands: Readonly<Record<string, Command>> = {
  start: {
    help: [
      "  nexus start [--project P] [--title T] [--message M [--agent ID] [--model ID] | --claude PROMPT [--model ID]] [--node N|auto] [--branch B] [--commit C]",
      "              [--cpus n] [--memory GiB] [--disk GiB] [--after THREAD[,THREAD...]] [--request-id ID] [--plan] [--watch [--interval MS]]",
      "    --message-file PATH|- and --claude-file PATH|- read the message or prompt from a file or stdin",
      "    --message starts the builder seat's agent, the Nexus agent unless control.json's roles.builder names another; --agent names it",
      "    --agent ID starts that harness's worker with the message as its first prompt; --claude P is short for --agent claude-code --message P",
      "    --after queues it to start once each of those threads' pull requests has merged",
      "    --plan makes it a planning thread, whose proposed items become questions you accept or reject",
      "    a shared install takes --claude alone: --message, --plan and a start with neither are the Nexus agent's, which runs no person's work there",
      "    --request-id makes a repeat of the start answer the thread the first made",
      "    --watch then follows the run until it replies, as watch --until-idle does",
    ],
    args: [0, 0],
    options: { ...briefOptions, ...watchOptions, "request-id": { type: "string" }, plan: { type: "boolean" } },
    async run(api, _, v, follow, { io }) {
      const interval = watchOf(v);
      if (v.watch === true && ["message", "message-file", "claude", "claude-file"].every((flag) => v[flag] === undefined)) throw new UsageError("--watch waits for the reply to the first message, so it needs --message, --claude or their -file flags");
      if (v.watch === true && v.after !== undefined) throw new UsageError("--watch cannot go with --after, since a queued thread has no run yet");
      // One request: the control plane sends the first message once the thread starts, as the person's.
      // A queued or planning start keeps the Nexus agent unless it names an agent.
      const body = await briefOf(v, await projectOf(api, v, "start"), startRules, io.stdin, v.after === undefined && v.plan !== true);
      if (body.after !== undefined) {
        const q = await request(api, routes.start, { body });
        // A repeat of the request ID after the queued thread started answers the thread.
        if (!("after" in q)) return { json: q, text: `Started ${q.id} on ${q.project}: ${q.title}` };
        return { json: q, text: `Queued ${q.id} on ${q.project}: ${q.title}. It starts once ${listed(q.after)} ${q.after.length === 1 ? "has merged its pull request" : "have merged their pull requests"}.` };
      }
      const t = await request(api, routes.start, { body });
      const started = `Started ${v.plan === true ? "planning thread " : ""}${t.id} on ${t.project}: ${t.title}${body.message == null ? "" : "\nSent the first message."}`;
      return await thenWatch(api, follow, io, v, interval, t.id, {
        json: t, text: v.watch === true ? started : `${started}\n\`nexus watch ${t.id}\` follows it.`,
      }, { since: { lastReplyAt: null, questions: [] }, from: null });
    },
  },
};
