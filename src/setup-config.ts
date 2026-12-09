/**
 * Reading the CLI config's leave-out rules and path without loading the CLI itself, so image builds (src/image/agent-setup.ts)
 * and the CLI (src/cli/config.ts) share one definition.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { leaveOutKinds, leaveOuts, type LeaveOut, type LeaveOutKind } from "./setup-rules.ts";

export interface CliConfig { url?: string; socks?: string; timeout?: number; leaveOut?: readonly LeaveOut[] }

/**
 * `$XDG_CONFIG_HOME/nexus/cli.json`, or under `~/.config` when that is unset or not absolute. A file at the
 * `~/.config` path, where every CLI before 0.80.0 kept it, stays the one read and written until the other exists.
 */
export function configFile(env: NodeJS.ProcessEnv = process.env): string {
  const home = join(env.HOME || homedir(), ".config");
  const xdg = env.XDG_CONFIG_HOME;
  const file = join(xdg !== undefined && isAbsolute(xdg) ? xdg : home, "nexus", "cli.json");
  const before = join(home, "nexus", "cli.json");
  return existsSync(file) || !existsSync(before) ? file : before;
}

/** `value`'s kind as a refusal names it: `null`, `array`, `Infinity` and `NaN` apart from the rest of their type. */
const kindOf = (value: unknown) => value === null ? "null" : Array.isArray(value) ? "array" : typeof value === "number" && !Number.isFinite(value) ? String(value) : typeof value;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const unrecognized = (at: string, given: Record<string, unknown>, known: readonly string[]) => {
  const unknown = Object.keys(given).filter((key) => !known.includes(key));
  return unknown.length === 0 ? [] : [`${at}: Unrecognized key${unknown.length === 1 ? "" : "s"}: ${unknown.map((key) => `"${key}"`).join(", ")}`];
};

/**
 * The entries of `value`, each exactly a `LeaveOut`, or undefined when it is absent or after recording in `wrong` what
 * is not.
 */
function leaveOutOf(value: unknown, wrong: string[]): LeaveOut[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    wrong.push(`config.leaveOut: Invalid input: expected array, received ${kindOf(value)}`);
    return undefined;
  }
  const problems = value.flatMap((entry: unknown, i) => {
    const at = `config.leaveOut.${i}`;
    if (!isRecord(entry)) return [`${at}: Invalid input: expected object, received ${kindOf(entry)}`];
    const kind = typeof entry.kind === "string" && Object.hasOwn(leaveOutKinds, entry.kind) ? [] : [`${at}.kind: Invalid option: expected one of ${Object.keys(leaveOutKinds).map((k) => `"${k}"`).join("|")}`];
    const text = (["name", "why"] as const).flatMap((key) => {
      const v = entry[key];
      if (typeof v !== "string") return [`${at}.${key}: Invalid input: expected string, received ${kindOf(v)}`];
      return v === "" ? [`${at}.${key}: Too small: expected string to have >=1 characters`] : [];
    });
    return [...kind, ...text, ...unrecognized(at, entry, ["kind", "name", "why"])];
  });
  wrong.push(...problems);
  return problems.length > 0 ? undefined : value.map((entry: Record<string, unknown>) => ({ kind: entry.kind as LeaveOutKind, name: entry.name as string, why: entry.why as string }));
}

/**
 * The config in `value`, which has no keys but `url`, `socks`, `timeout` and `leaveOut`, whose entries have no keys
 * but `kind`, `name` and `why`. Its refusal names every wrong field, then the keys it does not know, in the words
 * of the zod schema it replaces, which loaded too much for a CLI that starts on every command.
 */
export function parseCliConfig(value: unknown): CliConfig {
  if (!isRecord(value)) throw new Error(`config: Invalid input: expected object, received ${kindOf(value)}`);
  const wrong: string[] = [];
  const field = <T extends "string" | "number">(key: "url" | "socks" | "timeout", type: T) => {
    const v = value[key];
    if (v === undefined || (typeof v === type && (type !== "number" || Number.isFinite(v)))) return v as (T extends "string" ? string : number) | undefined;
    wrong.push(`config.${key}: Invalid input: expected ${type}, received ${kindOf(v)}`);
    return undefined;
  };
  const config = { url: field("url", "string"), socks: field("socks", "string"), timeout: field("timeout", "number"), leaveOut: leaveOutOf(value.leaveOut, wrong) };
  wrong.push(...unrecognized("config", value, Object.keys(config)));
  if (wrong.length > 0) throw new Error(wrong.join("; "));
  return Object.fromEntries(Object.entries(config).filter(([, v]) => v !== undefined));
}

export async function readCliConfig(file: string): Promise<CliConfig> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") value = {};
    else throw new Error(err instanceof SyntaxError ? `${file} is not JSON: ${err.message}` : `cannot read ${file}: ${(err as Error).message}`);
  }
  try {
    return parseCliConfig(value);
  } catch (err) {
    throw new Error(`${file} is not a CLI config: ${(err as Error).message}`);
  }
}

/** Nexus's own leave-outs, then each entry of `leaveOut` in the CLI config that `env` locates. */
export async function configuredLeaveOuts(env: NodeJS.ProcessEnv = process.env): Promise<readonly LeaveOut[]> {
  return [...leaveOuts, ...(await readCliConfig(configFile(env))).leaveOut ?? []];
}
