/**
 * Command, option and registry definitions shared by every command module, main.ts, help.ts and completion.ts.
 */
import { readFile } from "node:fs/promises";
import type { Readable, Writable } from "node:stream";
import type { ParseArgsOptionsConfig } from "node:util";
import type { WebSocket } from "ws";
import type { Project } from "../contract/projects.ts";
import { CliError, UsageError, type ErrorKind } from "./errors.ts";
import type { Api, Follow } from "./client.ts";

export type Values = Record<string, string | boolean | string[] | undefined>;
/** With `exit`, the command prints its result and then exits as that kind of failure. */
export interface Result { json: unknown; text: string; exit?: ErrorKind }
/** The process's streams and environment, or a test's, which runs the CLI in its own process. */
export interface Io {
  readonly stdin: Readable & { readonly isTTY?: boolean };
  readonly stdout: Writable & { readonly isTTY?: boolean };
  readonly stderr: Writable & { readonly isTTY?: boolean };
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd?: () => string;
  readonly sleep?: (ms: number) => Promise<void>;
}
/** This CLI's version, and the one its control plane's health reports, null when it reports none. */
export interface Versions { cli: string; control: string | null }
export interface Local {
  connect(path: string): Promise<WebSocket>;
  /** The versions the health read before the command's first request found. */
  versions(): Promise<Versions>;
  /** Commands allowed against a control plane older than `minControlVersion`, from the registry. */
  readonly anyVersion: readonly string[];
  io: Io;
}
export interface Command {
  /** Commands that share an entry share the array. */
  help: readonly string[];
  args: readonly [min: number, max: number];
  /**
   * Its first argument names a thread, which a prefix of the ID or `@last` may give, and main resolves it. With `each`,
   * every argument names one, and the command resolves each itself, so one that names no thread fails only itself.
   */
  thread?: true | "each";
  /** Its first argument names a project, which shell completion offers from `projects --json`. */
  project?: true;
  options?: ParseArgsOptionsConfig;
  /** What an unknown flag's error adds, for a command whose text is its arguments and may start with a dash. */
  dashHint?: string;
  /** Nothing when the command printed its own output, as watch does, or the exit code it ends with then. */
  run(api: Api, args: readonly string[], values: Values, follow: Follow, local: Local): Promise<Result | number | void>;
}

export type Commands = Readonly<Record<string, Command>>;

/** One global flag declaration, from which parsing, help text and shell completion are derived. */
export interface GlobalFlag {
  readonly name: string;
  readonly type: "boolean" | "string";
  readonly short?: string;
  /** Placeholder shown in `nexus --help`'s Global flags summary line. */
  readonly arg?: string;
  /** Whether the Global flags summary line names this flag. */
  readonly shown?: boolean;
}

/** The single declarative table of global flags accepted before or after any command name. */
export const globalFlags: readonly GlobalFlag[] = [
  { name: "json", type: "boolean", shown: true },
  { name: "url", type: "string", arg: "URL", shown: true },
  { name: "socks", type: "string", arg: "HOST:PORT|none", shown: true },
  { name: "timeout", type: "string", arg: "SECONDS", shown: true },
  { name: "help", type: "boolean", short: "h" },
];

export const globalOptions: ParseArgsOptionsConfig = Object.fromEntries(
  globalFlags.map(({ name, type, short }) => [name, short === undefined ? { type } : { type, short }]),
);

/** The declarative metadata the registry passes into help, completion, config and main. */
export interface CommandRegistry {
  readonly globalFlags: readonly GlobalFlag[];
  readonly sections: readonly { readonly title: string; readonly names: readonly string[] }[];
  readonly commandNames: readonly string[];
  readonly anyVersion: readonly string[];
}

export const str = (v: Values, key: string) => v[key] as string | undefined;
export const strs = (v: Values, key: string) => (v[key] as string[] | undefined) ?? [];

export function int(value: string | undefined, flag: string, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`${flag} takes a whole number, got ${value}`);
  return n;
}

export function resourcesOf(v: Values): Partial<Project["resources"]> | undefined {
  const resources: Partial<Project["resources"]> = {};
  for (const [flag, field] of [["cpus", "cpus"], ["memory", "memoryGiB"], ["disk", "diskGiB"]] as const) {
    if (v[flag] !== undefined) resources[field] = int(str(v, flag), `--${flag}`, 0);
  }
  return Object.keys(resources).length > 0 ? resources : undefined;
}

/**
 * Text that no shell argument has to carry, read from the file at `path`, or from stdin when it is `-`. A file's last
 * line break is how files end, not part of the text.
 */
export async function textFrom(path: string, flag: string, stdin: Readable): Promise<string> {
  const from = path === "-" ? "stdin" : path;
  let read: string;
  try {
    // Decoded as readFile decodes, which keeps a leading byte order mark that text() would drop.
    read = (path === "-" ? await (await import("node:stream/consumers")).buffer(stdin) : await readFile(path)).toString("utf8");
  } catch (err) {
    throw new CliError("invalid", `${flag} could not read ${from}: ${(err as Error).message}`);
  }
  const body = read.replace(/\r?\n$/, "");
  if (body === "") throw new UsageError(`${flag} read nothing from ${from}`);
  return body;
}

export const resourceOptions = { cpus: { type: "string" }, memory: { type: "string" }, disk: { type: "string" } } as const;

/** Pair of flags `--<field>` and `--<field>-file` for text given inline, from a file, or from stdin. */
export const textFileOptions = <F extends string>(field: F) =>
  ({ [field]: { type: "string" }, [`${field}-file`]: { type: "string" } }) as Record<F | `${F}-file`, { readonly type: "string" }>;

/** Returns `--<field>-file` when set, refusing when `--<field>` is also given. */
export function fileFlagOf(v: Values, field: string): string | undefined {
  const path = str(v, `${field}-file`);
  if (path !== undefined && v[field] !== undefined) throw new UsageError(`--${field} and --${field}-file cannot be used together`);
  return path;
}
