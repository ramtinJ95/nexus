/**
 * The CLI's commands by name, without loading them. A run loads only the module of the command it names, so a command
 * pays for no other's imports; help and completion, which show every command, load them all.
 */
import type { Command } from "../kit.ts";

export type Commands = Readonly<Record<string, Command>>;

/** Each module of commands, and the names of the commands it exports, which a test holds to its exports. */
export const commandModules = {
  connect: { names: ["connect"], load: async () => (await import("./connect.ts")).connectCommands },
  events: { names: ["events"], load: async () => (await import("./events.ts")).eventsCommands },
  release: {
    names: ["release", "review", "land", "deploy", "image build", "image rollout", "image rollback", "image list", "images", "image current"],
    load: async () => (await import("./release.ts")).releaseCommands,
  },
  threads: {
    names: [
      "threads", "show", "thread show", "ports", "preview", "unpreview", "files", "cat", "changes", "diff", "session open", "session close", "attach", "exec",
      "start-queued", "send", "seen", "abort", "retry", "retry-pylon", "wake", "archive", "unarchive", "delete",
    ],
    load: async () => (await import("./threads.ts")).threadsCommands,
  },
  start: { names: ["start"], load: async () => (await import("./start.ts")).startCommands },
  handoff: { names: ["handoff"], load: async () => (await import("./handoff.ts")).handoffCommands },
  watch: { names: ["conversation", "watch"], load: async () => (await import("./watch.ts")).watchCommands },
  items: { names: ["items", "item add", "item show", "item approve", "item cancel"], load: async () => (await import("./items.ts")).itemsCommands },
  projects: { names: ["projects", "project show", "project remove", "project edit", "project add"], load: async () => (await import("./projects.ts")).projectsCommands },
  usage: { names: ["usage", "usage backfill"], load: async () => (await import("./usage.ts")).usageCommands },
  nodes: { names: ["node", "node show", "nodes"], load: async () => (await import("./nodes.ts")).nodesCommands },
  doctor: { names: ["doctor"], load: async () => (await import("./doctor.ts")).doctorCommands },
  config: { names: ["config show"], load: async () => (await import("./config.ts")).configCommands },
  questions: { names: ["answer"], load: async () => (await import("./questions.ts")).questionsCommands },
  logins: { names: ["login", "logout", "logins"], load: async () => (await import("./logins.ts")).loginsCommands },
  own: { names: ["own", "host add", "host remove", "secret set", "secret remove", "people"], load: async () => (await import("./own.ts")).ownCommands },
  setup: { names: ["setup sync", "setup show"], load: async () => (await import("./setup.ts")).setupCommands },
  completion: { names: ["completion"], load: async () => (await import("./completion.ts")).completionCommands(allCommands) },
} as const satisfies Record<string, { names: readonly string[]; load: () => Promise<Commands> }>;

/** nexus --help lists the commands under these headers, in this order. */
export const sections: readonly { title: string; names: readonly string[] }[] = [
  { title: "Setup", names: ["connect", "doctor", "config show", "completion", "login", "logout", "logins", "own", "host add", "host remove", "secret set", "secret remove", "people", "setup sync", "setup show"] },
  { title: "Threads", names: ["threads", "show", "thread show", "ports", "preview", "unpreview", "files", "cat", "changes", "diff", "conversation", "session open", "session close", "attach", "exec"] },
  { title: "Work", names: ["start", "handoff", "start-queued", "send", "answer", "watch", "seen", "abort", "retry", "retry-pylon", "wake", "archive", "unarchive", "delete"] },
  { title: "Pipeline", names: ["items", "item add", "item show", "item approve", "item cancel"] },
  { title: "Projects", names: ["projects", "project show", "project edit", "project add", "project remove"] },
  { title: "Review and release", names: ["review", "land", "deploy", "release"] },
  { title: "Images", names: ["image build", "image rollout", "image rollback", "image list", "images", "image current"] },
  { title: "Nodes, events and usage", names: ["nodes", "node", "node show", "events", "usage", "usage backfill"] },
];

/** Every command's name, in the order nexus --help lists them. */
export const commandNames: readonly string[] = sections.flatMap((section) => section.names);

type Module = keyof typeof commandModules;
const moduleOf: ReadonlyMap<string, Module> = new Map(Object.entries(commandModules).flatMap(([module, { names }]) => names.map((name) => [name, module as Module] as const)));

/** The commands named, each loaded with the rest of its module, in the order nexus --help lists them. */
export async function loadCommands(names: Iterable<string>): Promise<Commands> {
  const wanted = new Set(names);
  const modules = new Set([...wanted].map((name) => {
    const module = moduleOf.get(name);
    if (module === undefined) throw new Error(`no command ${name}`);
    return module;
  }));
  const loaded: Commands = Object.assign({}, ...await Promise.all([...modules].map((module) => commandModules[module].load())));
  return Object.fromEntries(commandNames.filter((name) => wanted.has(name)).map((name) => [name, loaded[name]!]));
}

/** Every command, for what lists them all: help and shell completion. */
export const allCommands = (): Promise<Commands> => loadCommands(commandNames);
