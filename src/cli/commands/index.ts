/**
 * The single declarative registry of CLI commands, sections, lazy module loaders and version requirements.
 * Every command is listed once. A run loads only the module of the command it names, so a command pays for no
 * other's imports; help and completion, which show every command, load them all.
 */
import { globalFlags, type CommandRegistry, type Commands } from "../command.ts";
export type { Commands };

const loaders = {
  connect: async () => (await import("./connect.ts")).connectCommands,
  events: async () => (await import("./events.ts")).eventsCommands,
  release: async () => (await import("./release.ts")).releaseCommands,
  threads: async () => (await import("./threads.ts")).threadsCommands,
  start: async () => (await import("./start.ts")).startCommands,
  handoff: async () => (await import("./handoff.ts")).handoffCommands,
  watch: async () => (await import("./watch.ts")).watchCommands,
  items: async () => (await import("./items.ts")).itemsCommands,
  projects: async () => (await import("./projects.ts")).projectsCommands,
  usage: async () => (await import("./usage.ts")).usageCommands,
  nodes: async () => (await import("./nodes.ts")).nodesCommands,
  doctor: async () => (await import("./doctor.ts")).doctorCommands,
  config: async () => (await import("./config.ts")).configCommands,
  questions: async () => (await import("./questions.ts")).questionsCommands,
  logins: async () => (await import("./logins.ts")).loginsCommands,
  own: async () => (await import("./own.ts")).ownCommands,
  setup: async () => (await import("./setup.ts")).setupCommands,
  completion: async () => (await import("./completion.ts")).completionCommands(allCommands),
} as const satisfies Record<string, () => Promise<Commands>>;

type Module = keyof typeof loaders;

interface CommandEntry {
  readonly name: string;
  readonly module: Module;
  /** Runs against a control plane older than `minControlVersion`; the number orders its listing in `skewNote`. */
  readonly anyVersion?: number;
}

/**
 * Every command declared once, grouped under its `nexus --help` section in display order.
 * Sections, module membership, command names and `anyVersion` allowances are all derived from this table.
 */
const commandSections: readonly { readonly title: string; readonly commands: readonly CommandEntry[] }[] = [
  {
    title: "Setup",
    commands: [
      { name: "connect", module: "connect", anyVersion: 4 },
      { name: "doctor", module: "doctor", anyVersion: 3 },
      { name: "config show", module: "config" },
      { name: "completion", module: "completion" },
      { name: "login", module: "logins" },
      { name: "logout", module: "logins" },
      { name: "logins", module: "logins" },
      { name: "own", module: "own" },
      { name: "host add", module: "own" },
      { name: "host remove", module: "own" },
      { name: "secret set", module: "own" },
      { name: "secret remove", module: "own" },
      { name: "people", module: "own" },
      { name: "setup sync", module: "setup" },
      { name: "setup show", module: "setup" },
    ],
  },
  {
    title: "Threads",
    commands: [
      { name: "threads", module: "threads" },
      { name: "show", module: "threads" },
      { name: "thread show", module: "threads" },
      { name: "ports", module: "threads" },
      { name: "preview", module: "threads" },
      { name: "unpreview", module: "threads" },
      { name: "files", module: "threads" },
      { name: "cat", module: "threads" },
      { name: "changes", module: "threads" },
      { name: "diff", module: "threads" },
      { name: "conversation", module: "watch" },
      { name: "session open", module: "threads" },
      { name: "session close", module: "threads" },
      { name: "attach", module: "threads" },
      { name: "exec", module: "threads" },
    ],
  },
  {
    title: "Work",
    commands: [
      { name: "start", module: "start" },
      { name: "handoff", module: "handoff" },
      { name: "start-queued", module: "threads" },
      { name: "send", module: "threads" },
      { name: "answer", module: "questions" },
      { name: "watch", module: "watch" },
      { name: "seen", module: "threads" },
      { name: "abort", module: "threads" },
      { name: "retry", module: "threads" },
      { name: "retry-pylon", module: "threads" },
      { name: "wake", module: "threads" },
      { name: "archive", module: "threads" },
      { name: "unarchive", module: "threads" },
      { name: "delete", module: "threads" },
    ],
  },
  {
    title: "Pipeline",
    commands: [
      { name: "items", module: "items" },
      { name: "item add", module: "items" },
      { name: "item show", module: "items" },
      { name: "item approve", module: "items" },
      { name: "item cancel", module: "items" },
    ],
  },
  {
    title: "Projects",
    commands: [
      { name: "projects", module: "projects" },
      { name: "project show", module: "projects" },
      { name: "project edit", module: "projects" },
      { name: "project add", module: "projects" },
      { name: "project remove", module: "projects" },
    ],
  },
  {
    title: "Review and release",
    commands: [
      { name: "review", module: "release" },
      { name: "land", module: "release" },
      { name: "deploy", module: "release", anyVersion: 1 },
      { name: "release", module: "release", anyVersion: 2 },
    ],
  },
  {
    title: "Images",
    commands: [
      { name: "image build", module: "release" },
      { name: "image rollout", module: "release" },
      { name: "image rollback", module: "release" },
      { name: "image list", module: "release" },
      { name: "images", module: "release" },
      { name: "image current", module: "release" },
    ],
  },
  {
    title: "Nodes, events and usage",
    commands: [
      { name: "nodes", module: "nodes" },
      { name: "node", module: "nodes" },
      { name: "node show", module: "nodes" },
      { name: "events", module: "events" },
      { name: "usage", module: "usage" },
      { name: "usage backfill", module: "usage" },
    ],
  },
] ;

const entries: readonly CommandEntry[] = commandSections.flatMap((section) => section.commands);

/** nexus --help lists the commands under these headers, in this order. */
export const sections: readonly { readonly title: string; readonly names: readonly string[] }[] =
  commandSections.map(({ title, commands }) => ({ title, names: commands.map((c) => c.name) }));

/** Every command's name, in the order nexus --help lists them. */
export const commandNames: readonly string[] = entries.map((c) => c.name);

/** Commands that still run against a control plane older than `minControlVersion`, in skew-note order. */
export const anyVersionCommands: readonly string[] = entries
  .filter((c) => c.anyVersion !== undefined)
  .sort((a, b) => a.anyVersion! - b.anyVersion!)
  .map((c) => c.name);

/** Each module of commands, and the names the registry assigns to it, which a test holds to its exports. */
export const commandModules: Readonly<Record<string, { readonly names: readonly string[]; readonly load: () => Promise<Commands> }>> =
  Object.fromEntries(
    (Object.keys(loaders) as Module[]).map((module) => [
      module,
      { names: entries.filter((c) => c.module === module).map((c) => c.name), load: loaders[module] },
    ]),
  );

/** The single declarative registry passed into help, config and main. */
export const registry: CommandRegistry = {
  globalFlags,
  sections,
  commandNames,
  anyVersion: anyVersionCommands,
};

const moduleOf: ReadonlyMap<string, Module> = new Map(entries.map(({ name, module }) => [name, module] as const));

/** The commands named, each loaded with the rest of its module, in the order nexus --help lists them. */
export async function loadCommands(names: Iterable<string>): Promise<Commands> {
  const wanted = new Set(names);
  const modules = new Set([...wanted].map((name) => {
    const module = moduleOf.get(name);
    if (module === undefined) throw new Error(`no command ${name}`);
    return module;
  }));
  const loaded: Commands = Object.assign({}, ...await Promise.all([...modules].map((module) => loaders[module]())));
  return Object.fromEntries(commandNames.filter((name) => wanted.has(name)).map((name) => [name, loaded[name]!]));
}

/** Every command, for what lists them all: help and shell completion. */
export const allCommands = (): Promise<Commands> => loadCommands(commandNames);
