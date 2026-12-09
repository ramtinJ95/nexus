import { version } from "../version.ts";
import { configFile } from "./config.ts";
import type { CommandRegistry, Commands, GlobalFlag, Io } from "./command.ts";

/** The help of the commands named, which `commands` holds loaded. */
const entries = (commands: Commands, names: readonly string[]) => [...new Set(names.map((name) => commands[name]!.help))].flat().join("\n");

const globalFlagSummary = (flags: readonly GlobalFlag[]) => {
  const shown = flags.filter((f) => f.shown).map((f) => f.arg === undefined ? `--${f.name}` : `--${f.name} ${f.arg}`);
  return shown.length < 2 ? shown.join("") : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
};

/** `commands` is every command, as allCommands loads them. */
export const usage = (registry: CommandRegistry, env: Io["env"], commands: Commands) => `nexus ${version}, the Nexus control plane from this machine

${registry.sections.map((section) => `${section.title}\n${entries(commands, section.names)}\n`).join("\n")}
Help
  nexus --help | -h | help [command]           these lines, or only a command's or a group's, as nexus <command> --help prints them
  nexus --version

Global flags
  Every command takes ${globalFlagSummary(registry.globalFlags)}, before or after its name.
  The URL, proxy and timeout come from those flags,
  then NEXUS_URL, NEXUS_SOCKS and NEXUS_TIMEOUT, then ${configFile(env)}, which \`nexus connect\` writes.
  Without a proxy the CLI connects directly. The timeout is how long the CLI waits on a control plane that sends
  nothing, 30 seconds unless set.
`;

/** The commands a command's help shows: itself, or each of a group such as `image`, whose commands are `image build` and the rest. */
export const helpNamesOf = (registry: CommandRegistry, name: string) =>
  registry.commandNames.filter((other) => other === name || other.startsWith(`${name} `));

/** A command's entry, or each entry of a group, from `commands`, which holds at least those `helpNamesOf` names. */
export const usageOf = (registry: CommandRegistry, name: string, commands: Commands) =>
  `${entries(commands, helpNamesOf(registry, name))}\n`;

/** A group's commands without the group's name, such as `build` of `image build`. */
export const subcommandsOf = (registry: CommandRegistry, group: string) =>
  registry.commandNames.flatMap((name) => name.startsWith(`${group} `) ? [name.slice(group.length + 1)] : []);

/** The first word of each two-word command, such as `image` or `project`. */
export const groupsOf = (registry: CommandRegistry): ReadonlySet<string> =>
  new Set(registry.commandNames.flatMap((name) => name.includes(" ") ? [name.split(" ")[0]!] : []));

/** The candidate within a third of `given`'s length in edits, counting a swap of two neighbours as one, if any is. */
export function nearest(given: string, candidates: Iterable<string>): string | undefined {
  let best: { name: string; distance: number } | undefined;
  for (const name of candidates) {
    const distance = edits(given, name);
    if (distance <= Math.max(1, Math.floor(given.length / 3)) && (best === undefined || distance < best.distance)) best = { name, distance };
  }
  return best?.name;
}

function edits(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => i === 0 ? j : j === 0 ? i : 0));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  }
  return d[a.length]![b.length]!;
}
