import { projectOf } from "../refs.ts";
import { request } from "../client.ts";
import { type Command, str } from "../command.ts";
import { when, table, clip } from "../format.ts";
import { briefOf, briefOptions } from "../brief.ts";
import { itemRules } from "../../contract/threads-parse.ts";
import { itemRoutes, type PipelineItem } from "../../contract/projects.ts";
import { defaultWorkerHarness, workerHarness, workerNames } from "../../protocol/harnesses.ts";

const itemRow = (i: PipelineItem) => [i.id, i.phase.kind, i.phase.why, i.thread ?? "no thread yet", i.project, when(i.addedAt), i.title];

function itemText(i: PipelineItem): string {
  const harness = workerHarness(i.agent);
  return [
    `${i.id}  ${i.title}`,
    `project: ${i.project}`,
    `phase: ${i.phase.kind}, ${i.phase.why}`,
    `thread: ${i.thread ?? "none yet"}`,
    `worker: ${i.worker === "worker" ? `${workerNames(harness).short} worker, model ${i.model ?? (harness === defaultWorkerHarness ? "unknown" : "its default")}` : "Nexus agent"}`,
    ...i.after.map((id) => `after: ${id}`),
    ...i.brief === null ? [] : [`brief: ${clip(i.brief.split("\n").find((line) => line.trim() !== "")?.trim() ?? "", 120)}`],
    `added by ${i.addedBy} ${when(i.addedAt)}`,
    ...i.approved === null ? [] : [`approved by ${i.approved.by} ${when(i.approved.at)}`],
    ...i.thread === null ? [] : [`nexus show ${i.thread} shows its thread.`],
  ].join("\n");
}

export const itemsCommands: Readonly<Record<string, Command>> = {
  items: {
    help: ["  nexus items [--project P] [--all]            pipeline items and the phase each is in; cancelled ones only with --all"],
    args: [0, 0],
    options: { project: { type: "string" }, all: { type: "boolean" } },
    async run(api, _, v) {
      const items = await request(api, itemRoutes.list, { query: { project: str(v, "project"), ...v.all === true ? {} : { cancelled: false } } });
      return { json: items, text: items.length === 0 ? "No pipeline items." : table(["Item", "Phase", "Why", "Thread", "Project", "Added", "Title"], items.map(itemRow)) };
    },
  },
  "item add": {
    help: [
      "  nexus item add [--project P] [--title T] (--message M [--agent ID] [--model ID] | --claude PROMPT [--model ID]) [--after ITEM[,ITEM...]]",
      "                 [--node N|auto] [--branch B] [--commit C] [--cpus n] [--memory GiB] [--disk GiB]",
      "    --message-file PATH|- and --claude-file PATH|- read the brief from a file or stdin",
      "    --message is for the builder seat's agent when the item is added, and --agent names another, as nexus start takes them",
      "    a shared install takes --claude alone, since a --message item would be a Nexus agent thread",
      "    an item becomes a queued thread once the items it is after are, and starts once their pull requests merge",
    ],
    args: [0, 0],
    options: briefOptions,
    async run(api, _, v, _follow, local) {
      const i = await request(api, itemRoutes.add, { body: await briefOf(v, await projectOf(api, v, "item add", local.io), itemRules, local.io.stdin, true) });
      return { json: i, text: `Added ${i.id} to ${i.project}: ${i.title}. It is ${i.phase.kind}: ${i.phase.why}.` };
    },
  },
  "item show": {
    help: ["  nexus item show <item>                       an item with its phase, its thread and its brief"],
    args: [1, 1],
    async run(api, [id]) {
      const i = await request(api, itemRoutes.show, { item: id! });
      return { json: i, text: itemText(i) };
    },
  },
  "item approve": {
    help: ["  nexus item approve <item>                    let an item become a thread, in a project whose pipeline waits for approval"],
    args: [1, 1],
    async run(api, [id]) {
      const i = await request(api, itemRoutes.approve, { item: id! });
      return { json: i, text: `Approved ${i.id}. It is ${i.phase.kind}: ${i.phase.why}.` };
    },
  },
  "item cancel": {
    help: ["  nexus item cancel <item>                     an item that is not a thread yet, which then never becomes one"],
    args: [1, 1],
    async run(api, [id]) {
      const i = await request(api, itemRoutes.cancel, { item: id! });
      return { json: i, text: `Cancelled ${i.id}. It will never become a thread.` };
    },
  },
};
