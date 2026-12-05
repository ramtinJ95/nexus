import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { readJson } from "../node-base/json-file.ts";
import { call, CliError, type Endpoint, type HostPort } from "./transport.ts";
import { type Io, type Note, type Values, type Versions, str } from "./kit.ts";
import { version } from "../version.ts";
import { ports } from "../node-base/node-layout.ts";
import { apiIdleMs } from "../contract/route.ts";
import { leaveOutKinds, leaveOuts, type LeaveOut, type LeaveOutKind } from "../setup-rules.ts";

/**
 * The oldest control plane this CLI reads, raised when the CLI starts relying on something newer. 0.53.0 is the first
 * that reports its version, so one that reports none is older.
 */
export const minControlVersion = "0.100.0";
/** No retry fixes a control plane older than `minControlVersion`. */
class OutdatedControl extends CliError {}
export const transient = (err: CliError): err is CliError & { kind: "unreachable" | "failed" } => (err.kind === "unreachable" || err.kind === "failed") && !(err instanceof OutdatedControl);
export const controlPorts = [`https://{host}:${ports.dashboard}`, `http://{host}:${ports.control}`];

/**
 * `$XDG_CONFIG_HOME/nexus/cli.json`, or under `~/.config` when that is unset or not absolute. A file at the
 * `~/.config` path, where every CLI before 0.80.0 kept it, stays the one read and written until the other exists.
 */
export function configFile(env: Io["env"] = process.env): string {
  const home = join(env.HOME || homedir(), ".config");
  const xdg = env.XDG_CONFIG_HOME;
  const file = join(xdg !== undefined && isAbsolute(xdg) ? xdg : home, "nexus", "cli.json");
  const before = join(home, "nexus", "cli.json");
  return existsSync(file) || !existsSync(before) ? file : before;
}

interface Config { url?: string; socks?: string; timeout?: number; leaveOut?: readonly LeaveOut[] }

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
function configOf(value: unknown): Config {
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

export async function readConfig(file: string): Promise<Config> {
  let value: unknown;
  try {
    value = await readJson(file, {});
  } catch (err) {
    throw new CliError("invalid", err instanceof SyntaxError ? `${file} is not JSON: ${err.message}` : `cannot read ${file}: ${(err as Error).message}`);
  }
  try {
    return configOf(value);
  } catch (err) {
    throw new CliError("invalid", `${file} is not a CLI config: ${(err as Error).message}`);
  }
}

/** Nexus's own leave-outs, then each entry of `leaveOut` in the CLI config that `env` locates. */
export async function configuredLeaveOuts(env: Io["env"]): Promise<readonly LeaveOut[]> {
  return [...leaveOuts, ...(await readConfig(configFile(env))).leaveOut ?? []];
}

const fromEnv = (env: Io["env"], name: string) => env[name] || undefined;

export async function settings(v: Values, env: Io["env"]): Promise<Endpoint> {
  const config = await readConfig(configFile(env));
  const url = str(v, "url") ?? fromEnv(env, "NEXUS_URL") ?? config.url;
  if (url === undefined) throw new CliError("invalid", "no control plane is set. Run nexus connect <host> with its tailnet name, or give --url or NEXUS_URL");
  return { url: controlUrl(url), socks: socksOf(v, config, env), idleMs: idleMsOf(v, config, env) };
}

const versionParts = (v: unknown) => typeof v === "string" ? /^(\d+)\.(\d+)\.(\d+)$/.exec(v)?.slice(1).map(Number) ?? null : null;

function atLeast(parts: readonly number[], min: readonly number[]): boolean {
  const i = parts.findIndex((n, j) => n !== min[j]);
  return i === -1 || parts[i]! > min[i]!;
}

export function versionsOf(health: unknown): Versions {
  const reported = (health as { version?: unknown } | null)?.version;
  return { cli: version, control: typeof reported === "string" ? reported : null };
}

export const versionsText = (v: Versions) => `This CLI runs Nexus ${v.cli}, and the control plane ${v.control ?? "reports no version"}.`;

export function outdated(url: URL, v: Versions): OutdatedControl | null {
  const parts = versionParts(v.control);
  if (parts !== null && atLeast(parts, versionParts(minControlVersion)!)) return null;
  return new OutdatedControl("failed", `the control plane at ${url.origin} runs Nexus ${v.control ?? `older than ${minControlVersion}`}, and this CLI needs ${minControlVersion} or later. Upgrade it, as deploy/README.md describes`);
}

/**
 * What a person at a terminal should do about the skew, if anything: pull the CLI up to a newer control plane, or
 * upgrade one too old, which `deploy`, `release`, `doctor` and `connect` still run against.
 */
export function skewNote(url: URL, v: Versions): string | undefined {
  const parts = versionParts(v.control);
  if (parts !== null && !atLeast(versionParts(v.cli)!, parts)) return `nexus: the control plane runs Nexus ${v.control}, newer than this CLI's ${v.cli}. Run git pull in the nexus checkout, then deploy/mac/install`;
  const old = outdated(url, v);
  return old === null ? undefined : `nexus: ${old.message}. Until then, only deploy, release, doctor and connect run against it`;
}

/** The health read before a command's first request. A control plane too old fails it unless `anyVersion` is set. */
export async function checked(endpoint: Endpoint, anyVersion: boolean, note: Note): Promise<{ endpoint: Endpoint; versions: Versions }> {
  const versions = versionsOf(await call(endpoint, "GET", "/v1/health"));
  const old = outdated(endpoint.url, versions);
  if (old !== null && !anyVersion) throw old;
  const line = skewNote(endpoint.url, versions);
  if (line !== undefined) note(line);
  return { endpoint, versions };
}

export function socksOf(v: Values, config: Config, env: Io["env"]): HostPort | null {
  const socks = str(v, "socks") ?? fromEnv(env, "NEXUS_SOCKS") ?? config.socks;
  return socks === undefined || socks === "none" ? null : hostPort(socks);
}

/** The longest the CLI waits on a silent connection, which a control plane that is slow rather than down needs raised. */
export function idleMsOf(v: Values, config: Config, env: Io["env"]): number {
  const given = str(v, "timeout") ?? fromEnv(env, "NEXUS_TIMEOUT") ?? config.timeout;
  if (given === undefined) return apiIdleMs;
  const seconds = Number(given);
  if (given === "" || !Number.isInteger(seconds) || seconds < 1 || seconds > 3600) throw new CliError("invalid", `the timeout takes whole seconds from 1 to 3600, got ${given}`);
  return seconds * 1000;
}

export function controlUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new CliError("invalid", `the control plane URL ${url} is not a URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new CliError("invalid", `the control plane URL ${url} must be http:// or https://`);
  return parsed;
}

function hostPort(value: string): HostPort {
  const m = /^(.+):(\d+)$/.exec(value);
  if (m === null || Number(m[2]) > 65535) throw new CliError("invalid", `the SOCKS proxy ${value} must be HOST:PORT or none`);
  return { host: m[1]!, port: Number(m[2]) };
}
