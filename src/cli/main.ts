/**
 * The Mac's nexus CLI, which nexus.ts runs: the control plane's API as commands, for a human at a shell and for the
 * Claude Code and pi integrations, which shell out to it. docs/cli.md is the contract: the commands, their JSON, the
 * exit codes and the watch stream. --json prints the API's reply as it is, except where docs/cli.md says otherwise.
 */
import { parseArgs } from "node:util";
import { CliError, exitCodes, UsageError } from "./errors.ts";
import type { Endpoint } from "./dial.ts";
import { call, follow, upgrade } from "./http.ts";
import { version } from "../version.ts";
import { request, ridingRestarts, type Api } from "./client.ts";
import { formatError, noteTo } from "./format.ts";
import { globalOptions, type Io, type Values, type Versions } from "./command.ts";
import { systemRoutes } from "../contract/system.ts";
import { threadOf } from "./refs.ts";
import { outdated, settings, skewNote, versionsOf } from "./config.ts";
import { groupsOf, helpNamesOf, nearest, subcommandsOf, usage, usageOf } from "./help.ts";
import { allCommands, loadCommands, registry } from "./commands/index.ts";

/**
 * What a run asks for, read from its words before a command parses its flags. `help` with `asked` false is a run
 * that named no command, or only a group such as `image`, and gets that help on stderr as a failure.
 */
type Invocation =
  | { to: "version" }
  | { to: "help"; of: string | null; asked: boolean }
  | { to: "command"; name: string; args: string[] }
  | { to: "unknown"; name: string; group: string | null };

const helpWords: ReadonlySet<string> = new Set(
  registry.globalFlags.filter((f) => f.name === "help").flatMap((f) => [`--${f.name}`, ...f.short === undefined ? [] : [`-${f.short}`]]),
);
const isHelp = (word: string) => helpWords.has(word);

/** The global flags derived from the registry, so one added to `globalFlags` is parsed before a command's name too. */
const valued = registry.globalFlags.filter((f) => f.type === "string").map((f) => `--${f.name}`);
const booleanLeading: ReadonlySet<string> = new Set([
  ...registry.globalFlags.filter((f) => f.type === "boolean").flatMap((f) => [`--${f.name}`, ...f.short === undefined ? [] : [`-${f.short}`]]),
  "--version",
]);
const leadingFlags = [...registry.globalFlags.map((f) => `--${f.name}`), "--version"];
const leadingList = `${leadingFlags.slice(0, -1).join(", ")} and ${leadingFlags.at(-1)}`;
const known: ReadonlySet<string> = new Set(registry.commandNames);
const groups: ReadonlySet<string> = groupsOf(registry);
const anyVersionSet: ReadonlySet<string> = new Set(registry.anyVersion);

/** Global flags may come before the command, and then go to it as if they followed its name. */
function invocationOf(argv: readonly string[]): Invocation {
  const leading: string[] = [];
  let at = 0;
  for (; at < argv.length; at++) {
    const word = argv[at]!;
    if (valued.includes(word)) {
      leading.push(word, ...argv.slice(at + 1, at + 2));
      at++;
    } else if (booleanLeading.has(word) || valued.some((flag) => word.startsWith(`${flag}=`))) leading.push(word);
    else break;
  }
  const words = argv.slice(at);
  if (leading.includes("--version") || words[0] === "version") return { to: "version" };
  if (words[0] === "help") return words.length === 1 ? { to: "help", of: null, asked: true } : invocationOf([...leading, "--help", ...words.slice(1)]);
  const asked = leading.some(isHelp);
  const [first, second] = words;
  const flags = words.slice(1, words.includes("--") ? words.indexOf("--") : undefined);
  if (first === undefined) return { to: "help", of: null, asked };
  for (const name of [`${first} ${second}`, first]) {
    if (known.has(name)) return { to: "command", name, args: [...leading, ...words.slice(name.split(" ").length)] };
  }
  if (!groups.has(first)) return { to: "unknown", name: first, group: null };
  if (second === undefined || second.startsWith("-")) return { to: "help", of: first, asked: asked || flags.some(isHelp) };
  return { to: "unknown", name: `${first} ${second}`, group: first };
}

function unknown({ name, group }: { name: string; group: string | null }): UsageError {
  if (name.startsWith("-")) return new UsageError(`unknown flag ${name}, since before a command nexus takes only ${leadingList}`);
  const near = group === null ? nearest(name, new Set(registry.commandNames.map((other) => other.split(" ")[0]!))) : nearest(name.slice(group.length + 1), subcommandsOf(registry, group));
  return new UsageError(`unknown command ${name}${near === undefined ? "" : `. Did you mean ${group === null ? "" : `${group} `}${near}?`}`);
}

async function run(invocation: Invocation, io: Io, json: boolean): Promise<number> {
  switch (invocation.to) {
    case "version":
      io.stdout.write(`nexus ${version}\n`);
      return 0;
    case "unknown":
      throw unknown(invocation);
    case "help": {
      const text = invocation.of === null ? usage(registry, io.env, await allCommands()) : usageOf(registry, invocation.of, await loadCommands(helpNamesOf(registry, invocation.of)));
      if (invocation.asked) {
        io.stdout.write(text);
        return 0;
      }
      if (json) throw new UsageError(invocation.of === null ? "no command given" : `${invocation.of} takes a command: ${subcommandsOf(registry, invocation.of).join(", ")}`);
      io.stderr.write(text);
      return exitCodes.invalid;
    }
    case "command":
      return await runCommand(invocation.name, invocation.args, io);
  }
}

async function runCommand(name: string, args: readonly string[], io: Io): Promise<number> {
  const command = (await loadCommands([name]))[name]!;
  const options = { ...command.options, ...globalOptions };
  let parsed: { values: Values; positionals: string[] };
  try {
    parsed = parseArgs({ args: [...args], options, allowPositionals: true, strict: true }) as typeof parsed;
  } catch (err) {
    const { code, message } = err as Error & { code?: string };
    const flag = /'([^']+)'/.exec(message)?.[1];
    // Node's own words for a value that starts with a dash, such as --message "--force is broken".
    if (code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE" && flag !== undefined && message.includes("argument is ambiguous")) {
      const file = Object.hasOwn(options, `${flag.slice(2)}-file`) ? `, or from a file or stdin with ${flag}-file PATH|-` : "";
      throw new UsageError(`${flag} takes a value that starts with a dash only as ${flag}=VALUE${file}`);
    }
    if (code !== "ERR_PARSE_ARGS_UNKNOWN_OPTION" || flag === undefined) throw new UsageError(message);
    const near = flag.startsWith("--") ? nearest(flag.slice(2), Object.keys(options)) : undefined;
    throw new UsageError(`${name} takes no ${flag.trim()}${near === undefined ? "" : `. Did you mean --${near}?`}${command.dashHint === undefined ? "" : `${near === undefined ? "." : ""} ${command.dashHint}.`}`);
  }
  const { values, positionals } = parsed;
  if (values.help === true) {
    io.stdout.write(usageOf(registry, name, await loadCommands(helpNamesOf(registry, name))));
    return 0;
  }
  const [min, max] = command.args;
  if (positionals.length < min || positionals.length > max) {
    throw new UsageError(`${name} takes ${min === max ? min : max === Infinity ? `at least ${min}` : `${min} to ${max}`} argument${max === 1 ? "" : "s"}, got ${positionals.length}`);
  }
  // Only once a command calls the API, since connect sets the URL rather than reading it. A failed health read is
  // not kept, so a watch's next try reads it again. Health runs as a GET through ridingRestarts before any request,
  // so a mutation issued during a control-plane restart rides the restart as a read does.
  let target: Promise<{ endpoint: Endpoint; versions: Versions }> | undefined;
  let configured: Promise<Endpoint> | undefined;
  const note = noteTo(io.stderr);
  const at = () => configured ??= settings(values, io.env).catch((err: unknown) => { configured = undefined; throw err; });
  const raw: Api = ridingRestarts(async (method, path, body, idleMs, as) => call(await at(), method, path, body, idleMs, as), note, io.sleep);
  const read = () => target ??= (async () => {
    const endpoint = await at();
    const versions = versionsOf(await request(raw, systemRoutes.health, {}));
    const old = outdated(endpoint.url, versions);
    if (old !== null && !anyVersionSet.has(name)) throw old;
    const line = skewNote(endpoint.url, versions, registry.anyVersion);
    if (line !== undefined) note(line);
    return { endpoint, versions };
  })().catch((err: unknown) => { target = undefined; configured = undefined; throw err; });
  const endpoint = async (): Promise<Endpoint> => (await read()).endpoint;
  const api: Api = async (method, path, body, idleMs, as) => {
    await read();
    return await raw(method, path, body, idleMs, as);
  };
  if (command.thread === true) positionals[0] = await threadOf(api, positionals[0]!);
  const result = await command.run(api, positionals, values,
    async (path, onEvent, signal, onCursor) => follow(await endpoint(), path, onEvent, signal, onCursor), { connect: async (path) => upgrade(await endpoint(), path), versions: async () => (await read()).versions, anyVersion: registry.anyVersion, io });
  if (result === undefined) return 0;
  if (typeof result === "number") return result;
  io.stdout.write(`${values.json === true ? JSON.stringify(result.json, null, 2) : result.text}\n`);
  return result.exit === undefined ? 0 : exitCodes[result.exit];
}

/**
 * One run of the CLI, which returns its exit code. Tests call it in their own process with streams and an environment
 * of their own. attach and --rules-file - still read the process's own terminal and stdin, and a start without
 * --project the process's working directory.
 */
export async function main(argv: readonly string[], io: Io = process): Promise<number> {
  const invocation = invocationOf(argv);
  const dashDash = argv.indexOf("--");
  const json = (dashDash === -1 ? argv : argv.slice(0, dashDash)).includes("--json");
  try {
    return await run(invocation, io, json);
  } catch (err) {
    if (!(err instanceof CliError)) throw err;
    const message = formatError(err);
    const of = invocation.to === "command" ? `${invocation.name} ` : invocation.to === "unknown" && invocation.group !== null ? `${invocation.group} ` : "";
    const pointer = err instanceof UsageError ? `${/[.?]$/.test(message) ? "" : "."} Run nexus ${of}--help for usage` : "";
    io.stderr.write(json ? `${JSON.stringify({ error: message, kind: err.kind, status: err.status, code: err.code })}\n` : `nexus: ${message}${pointer}\n`);
    return exitCodes[err.kind];
  }
}
