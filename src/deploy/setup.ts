/**
 * The installer once `deploy/install.sh` has checked the prerequisites: `node src/deploy/setup.ts install --package-manager
 * apt|dnf|other [--node <control device>] [--join <token>] [--admit <device>]... [--person <login>=<role>[:<cap>]]... [--remove-person <login>]... [--add-node <device>=<digest>]...
 * [--peer <device>]... [--dotfiles <git url>] [--release-branch <branch>] [--non-interactive] [--upgrade]` writes /etc/nexus/{control,control-plane,probe,deployer}.json,
 * runs the role installers, which keep the release a role runs unless --upgrade, joins a node to its control
 * plane with a join token, gives the agents their credentials (src/deploy/credentials.ts) and says what is left for the person. `write`, with the same flags and `--github-watch` or `--claude-roles`, writes
 * the configs alone, which `install` runs under the deployer's lock.
 * `node src/deploy/setup.ts registry <control.json>` exits 1 when that config's registry is newer than this checkout's migrations.
 * It runs as root from a checkout before `npm ci`, so it imports only Node's builtins and modules that do too.
 */
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { dirname, join, resolve as resolvePath } from "node:path";
import { promisify, isDeepStrictEqual, parseArgs } from "node:util";
import { locations, provision, rotatable, rotate, scripted, stores, system, terminal, heldNames, type FollowUp, type Rotatable } from "./credentials.ts";
import { claudeGrantNames } from "../protocol/secret-grants.ts";
import { personFileName, personLoginPattern, personRoles, personStore, type PersonRole } from "../node-base/people-layout.ts";
import { parseWorkerConfig, readControlPlane, type WorkerConfig } from "./control-plane.ts";
import { parseSecretsFile } from "../node-base/secrets-env.ts";
import { DeployHttpError, jsonRequest, urlHost } from "./http.ts";
import { digestPattern, releaseBranchPattern, releaseRepositoryPattern, tokenDigest, tsNet } from "../protocol/deploy.ts";
import { readJson, saveJson } from "../node-base/json-file.ts";
import { controlFields, listenAddress } from "./node-config.ts";
import { isImageId } from "../foundation/ids.ts";
import { shellQuote } from "../foundation/shell.ts";
import { tailscaleCli, tailscaleStatus, type TailnetDevice, type TailscaleStatus } from "../tailscale.ts";
import { localApiWhois } from "../node-base/tailscaled.ts";
import { newProbeKey, readProbeKey, writeProbeKeyFile } from "../node-base/probe-key.ts";
import { backupStatusFile, configFiles, deployerFiles, ports, prefix, readReleaseCommit, roleLinks, rootPath, servicePath, stateDirs, unitNames, users } from "../node-base/node-layout.ts";
import { awaitHealthy } from "./health.ts";
import { registryVersion, releaseMigrations, schemaStep } from "./plan.ts";
import { nodeRegistry } from "./worker.ts";
import type { Whois } from "../protocol/http.ts";
import { systemRoutes, type JoinedNodeReply, type JoinRequest } from "../contract/system.ts";
import { defaultHarnessModel } from "../protocol/models.ts";

const exec = promisify(execFile);

export const paths = {
  control: configFiles.control,
  controlPlane: configFiles.controlPlane,
  controlProbeKey: configFiles.controlProbeKey,
  probe: configFiles.probe,
  probeKey: configFiles.probeKey,
  deployer: configFiles.deployer,
  secrets: stores.claude.file,
  gitKey: stores.gitKey.file,
  gitKnownHosts: configFiles.gitKnownHosts,
  artifacts: `${stateDirs.probe}/artifacts`,
} as const;

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
type JsonObject = { readonly [key: string]: Json };

export interface Device { id: string; name: string; host: string; ip: string }
export interface Tailnet { self: Device; peers: readonly Device[] }

/** The devices setup can name. One without a stable ID, a MagicDNS name or an IPv4 address cannot be configured, so it is left out. */
export function tailnetDevices(status: TailscaleStatus): Tailnet {
  const self = device(status.self);
  if (self === undefined) throw new Error("tailscale status --json gives this machine no ID, MagicDNS name and IPv4 address. Is tailscale up, with MagicDNS on?");
  return { self, peers: status.peers.flatMap((p) => device(p) ?? []) };
}

function device(d: TailnetDevice | null): Device | undefined {
  if (d === null || d.id === null || d.host === null || d.ipv4 === null) return undefined;
  return { id: d.id, name: d.host.split(".")[0]!, host: d.host, ip: d.ipv4 };
}

export interface Flags {
  node?: string;
  /** A join token minted on the control plane's machine, which registers this node there. */
  join?: string;
  admit: readonly string[];
  /** `<login>=<role>[:<cap>]`, each a person a shared install's control.json names in `people`. */
  person: readonly string[];
  /** Logins to take out of `people`, whose stored logins `install` deletes. */
  removePerson: readonly string[];
  addNode: readonly string[];
  peer: readonly string[];
  dotfiles?: string;
  /** The branch this install releases from, written to control.json and deployer.json. Absent, both mean `main`. */
  releaseBranch?: string;
  nonInteractive: boolean;
  /** Names the control plane's GitHub token file as github.tokenFile, which the credentials step wrote. */
  githubWatch: boolean;
  /** Seats Claude Code as builder and reviewer in control.json, with no second reviewer, for a new install whose harness the person left without a login. */
  claudeRoles: boolean;
  /** Installs the checkout's release over the one a role runs. */
  upgrade: boolean;
  /** install.sh's, which it needs before Node is installed. */
  packageManager?: PackageManager;
}

export type PackageManager = "apt" | "dnf" | "other";
const packageManagers: readonly string[] = ["apt", "dnf", "other"] satisfies PackageManager[];

export function parseFlags(args: readonly string[]): { command: string | undefined; operands: readonly string[]; flags: Flags } {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      node: { type: "string" },
      join: { type: "string" },
      admit: { type: "string", multiple: true, default: [] },
      person: { type: "string", multiple: true, default: [] },
      "remove-person": { type: "string", multiple: true, default: [] },
      "add-node": { type: "string", multiple: true, default: [] },
      peer: { type: "string", multiple: true, default: [] },
      dotfiles: { type: "string" },
      "release-branch": { type: "string" },
      "non-interactive": { type: "boolean", default: false },
      "github-watch": { type: "boolean", default: false },
      "claude-roles": { type: "boolean", default: false },
      upgrade: { type: "boolean", default: false },
      "package-manager": { type: "string" },
    },
  });
  const manager = values["package-manager"];
  if (manager !== undefined && !packageManagers.includes(manager)) throw new Error(`--package-manager ${manager}: give ${packageManagers.join(", ")}`);
  const flags: Flags = {
    admit: values.admit, person: values.person, removePerson: values["remove-person"], addNode: values["add-node"], peer: values.peer, nonInteractive: values["non-interactive"], githubWatch: values["github-watch"], claudeRoles: values["claude-roles"], upgrade: values.upgrade,
    ...values.node === undefined ? {} : { node: values.node },
    ...values.join === undefined ? {} : { join: values.join },
    ...values.dotfiles === undefined ? {} : { dotfiles: values.dotfiles },
    ...values["release-branch"] === undefined ? {} : { releaseBranch: values["release-branch"] },
    ...manager === undefined ? {} : { packageManager: manager as PackageManager },
  };
  return { command: positionals[0], operands: positionals.slice(1), flags };
}

function resolve(tailnet: Tailnet, flag: string, name: string, errors: string[]): Device | undefined {
  const all = [tailnet.self, ...tailnet.peers];
  const wanted = name.toLowerCase();
  const matches = all.filter((d) => d.name === wanted || d.host === wanted || d.id === name);
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) errors.push(`${flag} ${name}: tailscale knows no such device. It knows ${all.map((d) => d.name).sort().join(", ")}`);
  else errors.push(`${flag} ${name}: more than one device has that name: ${matches.map((d) => d.host).join(", ")}. Give the full MagicDNS name`);
  return undefined;
}

export interface Change { kind: "added" | "kept" | "replaced" | "set" | "removed"; at: string; value?: Json; existing?: Json }

const isObject = (v: Json | undefined): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
const isStrings = (v: Json): v is readonly string[] => Array.isArray(v) && v.every((s) => typeof s === "string");
const isNodes = (v: Json): v is readonly JsonObject[] => Array.isArray(v) && v.every((e: Json) => isObject(e) && typeof e.tailnetNodeId === "string");

/**
 * Adds what `existing` lacks and never replaces what it has, so a person's edits survive every rerun. The paths in
 * `derived` are the exception: they follow from another file, such as a digest of deployer.json's token, so a stale
 * value would only lock this machine out.
 */
export function merge(existing: Json, generated: Json, changes: Change[], at = "", derived: ReadonlySet<string> = new Set()): Json {
  if (isObject(existing) && isObject(generated)) {
    const result: Record<string, Json> = { ...existing };
    for (const [key, value] of Object.entries(generated)) {
      const path = at === "" ? key : `${at}.${key}`;
      if (key in existing) result[key] = merge(existing[key]!, value, changes, path, derived);
      else {
        result[key] = value;
        changes.push({ kind: "added", at: path, value });
      }
    }
    return result;
  }
  if (isStrings(existing) && isStrings(generated)) {
    const added = generated.filter((s) => !existing.includes(s));
    for (const value of added) changes.push({ kind: "added", at, value });
    return [...existing, ...added];
  }
  if (isNodes(existing) && isNodes(generated)) {
    const added = generated.filter((g) => !existing.some((e) => e.tailnetNodeId === g.tailnetNodeId));
    for (const value of added) changes.push({ kind: "added", at, value });
    return [...existing, ...added];
  }
  if (isDeepStrictEqual(existing, generated)) return existing;
  if (derived.has(at)) {
    changes.push({ kind: "replaced", at, value: generated, existing });
    return generated;
  }
  changes.push({ kind: "kept", at, value: generated, existing });
  return existing;
}

export interface Existing {
  control?: Json; controlPlane?: Json; probe?: Json; deployer?: Json; gitKey: boolean; probeKey?: boolean; probeKeySupported?: { control: boolean; probe: boolean };
  /** The installer checkout's `origin`, which a new control.json and a new deployer.json name as `releaseRepository`. */
  origin?: string;
}

export const writesOrigin = (flags: Pick<Flags, "node">, existing: Pick<Existing, "control" | "deployer">): boolean =>
  (flags.node === undefined && existing.control === undefined) || existing.deployer === undefined;

export interface FileWrite {
  path: string;
  mode: number;
  value: Json;
  state: "new" | "updated" | "unchanged";
  changes: readonly Change[];
  /** The paths whose values the report never prints, each with what to call it. */
  secrets: Readonly<Record<string, string>>;
}

export type Setup = { ok: false; errors: readonly string[] } | { ok: true; files: readonly FileWrite[] };

function file(path: string, mode: number, existing: Json | undefined, generated: Json, derived: readonly string[] = [], secrets: Readonly<Record<string, string>> = {}): FileWrite {
  const changes: Change[] = [];
  if (existing === undefined) return { path, mode, value: generated, state: "new", changes, secrets };
  const value = merge(existing, generated, changes, "", new Set(derived));
  return { path, mode, value, state: changes.some((c) => c.kind !== "kept") ? "updated" : "unchanged", changes, secrets };
}

interface Named { login: string; role: PersonRole; pylonCap?: number }

/** `<login>=<role>[:<cap>]`. The login is everything before the last `=`, and holds the `@` every tailnet login has. */
function parsePerson(raw: string, errors: string[]): Named | undefined {
  const at = raw.lastIndexOf("=");
  const login = at === -1 ? raw : raw.slice(0, at);
  const [role, cap, ...rest] = at === -1 ? [] : raw.slice(at + 1).split(":");
  if (!personLoginPattern.test(login)) errors.push(`--person ${raw}: ${login} is not a tailnet login, such as alice@example.com, which tailscale whois prints for a person's device`);
  else if (role === undefined || !(personRoles as readonly string[]).includes(role) || rest.length > 0 || (cap !== undefined && !(/^[1-9]\d*$/.test(cap) && Number.isSafeInteger(Number(cap))))) {
    errors.push(`--person ${raw}: give <tailnet login>=admin or <tailnet login>=engineer, and :<cap> after the role for how many pylons they may run at once, such as ${login}=engineer:3`);
  } else return { login, role: role as PersonRole, ...cap === undefined ? {} : { pylonCap: Number(cap) } };
  return undefined;
}

const roleOf = (entry: Json | undefined) => typeof entry === "string" ? entry : isObject(entry) ? entry.role : undefined;
const capOf = (entry: Json | undefined) => isObject(entry) && typeof entry.pylonCap === "number" ? entry.pylonCap : undefined;

/** `people` once this run's --person and --remove-person apply to the one on disk. A person named without a cap keeps theirs. */
function nextPeople(onDisk: JsonObject, named: readonly Named[], removed: readonly string[]): JsonObject {
  const people: Record<string, Json> = { ...onDisk };
  for (const { login, role, pylonCap } of named) {
    const cap = pylonCap ?? capOf(onDisk[login]);
    people[login] = cap === undefined ? role : { role, pylonCap: cap };
  }
  for (const login of removed) delete people[login];
  return people;
}

/** control.json with this run's `people` and without callers or deployers, which setup refuses to drop unless they admit nobody. */
function withPeople(f: FileWrite, people: JsonObject): FileWrite {
  const { callers, deployers, ...rest } = f.value as JsonObject;
  const value = { ...rest, people };
  if (f.state === "new") return { ...f, value };
  const before = isObject(rest.people) ? rest.people : {};
  const changes: Change[] = [
    ...f.changes,
    ...Object.entries({ callers, deployers }).flatMap(([at, existing]): Change[] => existing === undefined ? [] : [{ kind: "removed", at, existing }]),
    ...[...new Set([...Object.keys(before), ...Object.keys(people)])].flatMap((login): Change[] => {
      const at = `people.${login}`;
      const was = before[login];
      const now = people[login];
      if (now === undefined) return [{ kind: "removed", at, existing: was! }];
      if (was === undefined) return [{ kind: "added", at, value: now }];
      return isDeepStrictEqual(was, now) ? [] : [{ kind: "set", at, value: now, existing: was }];
    }),
  ];
  return { ...f, value, changes, state: changes.some((c) => c.kind !== "kept") ? "updated" : "unchanged" };
}

/** Deletes the tokens a removed person stored with nexus login, in the file src/control/logins.ts keeps for them. */
export async function forgetLogins(store: string, login: string): Promise<string> {
  const path = join(store, personFileName(login));
  const held = await system.exists(path);
  await rm(path, { force: true });
  return held ? `deleted ${login}'s stored logins, ${path}` : `${login} has no stored logins`;
}

/**
 * Stops the control plane and resolves only once systemd says it is not running. A failed stop, or one systemd cannot
 * be asked about, throws, so no login is deleted while a control plane that still admits the person may run.
 */
export async function stopControl(systemctl: (args: readonly string[]) => Promise<string>): Promise<void> {
  await systemctl(["stop", unitNames.control]);
  const state = (await systemctl(["show", "-p", "ActiveState", "--value", unitNames.control])).trim();
  if (state !== "inactive" && state !== "failed") throw new Error(`${unitNames.control} is ${state || "in no state systemd names"} after a stop, so it could write a removed person's logins again, and they are not deleted. Stop it, then rerun with the same --remove-person`);
}

/** The branch of --dotfiles that pylons pull. */
const dotfilesRef = "main";
/** The seats of an install with a Claude credential only: every seat it uses is Claude Code's. */
export const claudeRoles = { builder: { agent: "claude-code" }, reviewer: { agent: "claude-code" }, secondReviewer: null } as const satisfies JsonObject;

/** What `git ls-remote` on this machine says of a dotfiles repository, before the installer names it in control.json. */
export type DotfilesCheck =
  | { kind: "reachable" }
  | { kind: "refused" | "unchecked"; reason: string };

/**
 * Whether git here reaches `ref` of `url` as a pylon would: an HTTPS URL without credentials, and any other with the
 * node's git SSH key and known hosts. The credentials step makes that key after the configs are written, so a first
 * install cannot check an SSH URL yet. No git config of this machine applies, neither root's nor that of a
 * repository around the installer's working directory, so no credential helper or URL rewrite passes a repository
 * that pylons cannot fetch.
 */
export async function checkDotfiles(url: string, ref: string, ssh: { key: string; knownHosts: string } | null): Promise<DotfilesCheck> {
  const https = url.startsWith("https://");
  if (!https && ssh === null) return { kind: "unchecked", reason: "pylons reach an SSH URL with this machine's git SSH key, which the credentials step makes. Once its public key is on GitHub, rerun the installer with the same --dotfiles to check the URL" };
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_") && name !== "SSH_ASKPASS"));
  const env = {
    ...inherited, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CEILING_DIRECTORIES: "/",
    ...https || ssh === null ? {} : { GIT_SSH_COMMAND: `ssh -i ${shellQuote(ssh.key)} -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${shellQuote(ssh.knownHosts)}` },
  };
  try {
    await exec("git", ["-c", "credential.helper=", "ls-remote", "--exit-code", "--", url, `refs/heads/${ref}`], { cwd: "/", env, timeout: 60_000 });
    return { kind: "reachable" };
  } catch (err) {
    const failed = err as { code?: unknown; killed?: boolean; stderr?: string };
    if (failed.code === 2) return { kind: "refused", reason: `the repository has no branch ${ref}, which pylons pull` };
    if (failed.killed === true) return { kind: "refused", reason: "git ls-remote did not answer within 60 s" };
    const said = (failed.stderr ?? "").trim().split("\n").filter((line) => line !== "").join(" ");
    const hint = https ? ". When the repository is private, give its SSH URL, which pylons reach with the node's git SSH key" : "";
    return { kind: "refused", reason: `git ls-remote failed${said === "" ? "" : `: ${said}`}${hint}` };
  }
}

/** Every config this machine needs, merged over what is on disk. `newToken` is used only when deployer.json has none. */
export function setup(tailnet: Tailnet, flags: Flags, existing: Existing, newToken: string): Setup {
  const errors: string[] = [];
  const { self } = tailnet;
  for (const [label, value] of [["control.json", existing.control], ["control-plane.json", existing.controlPlane], ["probe.json", existing.probe], ["deployer.json", existing.deployer]] as const) {
    if (value !== undefined && !isObject(value)) errors.push(`${label} on disk is not a JSON object. Fix or remove it`);
  }
  const deployerOnDisk = isObject(existing.deployer) ? existing.deployer : undefined;
  if (deployerOnDisk?.token !== undefined && typeof deployerOnDisk.token !== "string") errors.push("deployer.json on disk has a token that is not a string. Fix or remove it");

  const control = flags.node === undefined ? undefined : resolve(tailnet, "--node", flags.node, errors);
  if (control?.id === self.id) errors.push(`--node ${flags.node}: that is this machine. Leave out --node to install the control plane here`);
  if (flags.join !== undefined && flags.node === undefined) errors.push("--join needs --node <the control plane's tailnet name>, as --join-token printed it");
  if (flags.node !== undefined) {
    if (flags.admit.length > 0) errors.push("--admit is for the control machine. Run it there, without --node");
    if (flags.addNode.length > 0) errors.push("--add-node is for the control machine. Run it there, without --node");
    if (flags.dotfiles !== undefined) errors.push("--dotfiles is for the control machine. Run it there, without --node");
    if (flags.githubWatch) errors.push("--github-watch is for the control machine. Run it there, without --node");
    if (flags.claudeRoles) errors.push("--claude-roles is for the control machine. Run it there, without --node");
    if (flags.person.length > 0 || flags.removePerson.length > 0) errors.push("--person and --remove-person are for the control machine. Run them there, without --node");
  }

  const addNodes = flags.addNode.flatMap((raw) => {
    const at = raw.lastIndexOf("=");
    const [name, digest] = at === -1 ? [raw, ""] : [raw.slice(0, at), raw.slice(at + 1)];
    if (!digestPattern.test(digest)) errors.push(`--add-node ${raw}: give <device>=<digest>, the 64 lower-case hex characters that node's install printed`);
    const node = resolve(tailnet, "--add-node", name, errors);
    if (node?.id === self.id) errors.push(`--add-node ${name}: that is this machine, which is already a node`);
    return node === undefined ? [] : [{ node, digest }];
  });
  const peers = flags.peer.flatMap((name) => resolve(tailnet, "--peer", name, errors) ?? []);
  const admitted = flags.admit.flatMap((name) => resolve(tailnet, "--admit", name, errors) ?? []);

  const controlOnDisk = isObject(existing.control) ? existing.control : undefined;
  // A shared install admits by login, and its control.json refuses callers and deployers, so a rerun writes neither.
  const shared = isObject(controlOnDisk?.people);
  const naming = flags.person.length > 0 || flags.removePerson.length > 0;
  if (naming && flags.admit.length > 0) errors.push("--person and --remove-person write people, and --admit writes callers and deployers, which a control.json with people refuses. Give --person alone for a shared install, or --admit alone for a one-person install");
  else if (shared && flags.admit.length > 0) errors.push("--admit writes callers and deployers, which a control.json with people refuses. Name the person with --person <tailnet login>=engineer instead");
  const named = flags.person.flatMap((raw) => parsePerson(raw, errors) ?? []);
  for (const login of flags.removePerson) {
    if (!personLoginPattern.test(login)) errors.push(`--remove-person ${login}: not a tailnet login, such as alice@example.com, which tailscale whois prints for a person's device`);
  }
  for (const login of new Set(named.map((n) => n.login))) {
    if (named.filter((n) => n.login === login).length > 1) errors.push(`--person ${login}: named more than once. Name each person once`);
    if (flags.removePerson.includes(login)) errors.push(`--person ${login} and --remove-person ${login}: give one`);
  }
  const devices = [...new Set([controlOnDisk?.callers, controlOnDisk?.deployers].flatMap((list) => list !== undefined && isStrings(list) ? list : []))];
  if (naming && controlOnDisk !== undefined && !shared) {
    if (devices.length > 0) errors.push(`${paths.control} is a one-person install, whose callers and deployers admit ${devices.join(", ")}. A person would make it shared: those devices would lose their access, and only the people it names could call. The installer makes an install shared only while it admits no device. To make this one shared anyway, take callers and deployers out of ${paths.control} by hand, then rerun with --person`);
    else if (flags.person.length === 0) errors.push(`--remove-person: ${paths.control} names no people`);
  }
  if (naming && controlOnDisk === undefined && flags.person.length === 0) errors.push("--remove-person: this machine has no install yet, so it names no people");
  const people = naming && named.length === flags.person.length ? nextPeople(isObject(controlOnDisk?.people) ? controlOnDisk.people : {}, named, flags.removePerson) : undefined;
  if (people !== undefined && !Object.values(people).some((p) => roleOf(p) === "admin")) {
    errors.push(`this run would leave ${paths.control} with no admin, and a shared install needs one, who deploys. Name one with --person <tailnet login>=admin`);
  }
  const nodeIds = new Set([self.id, ...addNodes.map((a) => a.node.id)]);
  if (Array.isArray(controlOnDisk?.nodes)) for (const n of controlOnDisk.nodes) if (isObject(n) && typeof n.tailnetNodeId === "string") nodeIds.add(n.tailnetNodeId);
  for (const d of admitted) {
    if (d.id === self.id) errors.push(`--admit ${d.name}: that is this machine. Admit the machine you run the nexus CLI on`);
    else if (nodeIds.has(d.id)) errors.push(`--admit ${d.name}: that is a node, and the control plane refuses a node as a deployer. Admit the machine you run the nexus CLI on`);
  }

  if (flags.node === undefined) {
    const servedControl = isObject(existing.controlPlane) ? existing.controlPlane.tailnetNodeId : undefined;
    if (existing.control === undefined && typeof servedControl === "string" && servedControl !== self.id) {
      const known = tailnet.peers.find((p) => p.id === servedControl);
      errors.push(`this machine is already a node of the control plane ${known?.name ?? servedControl}. Pass --node ${known?.name ?? "<control device>"}`);
    }
  }
  if (flags.dotfiles?.startsWith("https://") && !URL.canParse(flags.dotfiles)) errors.push(`--dotfiles ${flags.dotfiles}: not a valid https:// URL`);
  if (flags.releaseBranch !== undefined && !releaseBranchPattern.test(flags.releaseBranch)) errors.push(`--release-branch ${flags.releaseBranch}: not a branch name`);
  if (writesOrigin(flags, existing) && existing.origin !== undefined && !releaseRepositoryPattern.test(existing.origin)) {
    errors.push(`this checkout's origin is ${existing.origin}, and the install releases from it. The deployer fetches it as root with no credentials, so make it the repository's GitHub HTTPS URL with git remote set-url origin https://github.com/<owner>/<repository>.git, then rerun`);
  }

  if (errors.length > 0) return { ok: false, errors };

  const token = typeof deployerOnDisk?.token === "string" ? deployerOnDisk.token : newToken;
  const releaseBranch = flags.releaseBranch === undefined ? {} : { releaseBranch: flags.releaseBranch };
  // Only a new file names the origin, as with imageBuildNode: a release from before the key would refuse or ignore it.
  const releaseRepository = existing.origin === undefined ? {} : { releaseRepository: existing.origin };
  const controlId = control?.id ?? self.id;
  const files: FileWrite[] = [];

  const controlSupportsProbeKey = existing.probeKeySupported?.control ?? true;
  const probeSupportsProbeKey = existing.probeKeySupported?.probe ?? true;
  let controlUrl = `http://${control?.host}:${ports.control}/`;
  if (control === undefined) {
    const nodeEntry = (d: Device) => ({ name: d.name, tailnetHost: d.host, tailnetNodeId: d.id });
    const generated: JsonObject = {
      ...tsNet.test(self.host) ? { https: { hostname: self.host } } : {},
      db: `${stateDirs.control}/registry.db`,
      listen: { host: self.ip, port: ports.control, hostnames: [self.name, self.host, self.ip] },
      self: { tailnetNodeId: self.id },
      nodes: [nodeEntry(self), ...addNodes.map((a) => nodeEntry(a.node))],
      // Only a new config names this machine: an existing one without it keeps building on the schema's default node.
      ...existing.control === undefined ? { imageBuildNode: self.name, ...releaseRepository } : {},
      ...shared || naming ? {} : { callers: admitted.map((d) => d.id), deployers: admitted.map((d) => d.id) },
      deployKeys: Object.fromEntries([[self.id, tokenDigest(token)], ...addNodes.map((a) => [a.node.id, a.digest])]),
      ...controlSupportsProbeKey && probeSupportsProbeKey ? { probeKeyFile: paths.controlProbeKey } : {},
      ...flags.dotfiles === undefined ? {} : { dotfiles: { repo: flags.dotfiles, ref: dotfilesRef } },
      ...releaseBranch,
      ...flags.githubWatch && !(isObject(existing.control) && isObject(existing.control.github) && "appId" in existing.control.github) ? { github: { tokenFile: stores.githubWatch.file } } : {},
      harness: {
        storage: `${stateDirs.control}/harness.sqlite`,
        credentials: stores.harness.file,
        model: defaultHarnessModel,
      },
      // Whole or not at all, since a merge into seats control.json names would mix them.
      ...flags.claudeRoles && !(isObject(existing.control) && "roles" in existing.control) ? { roles: claudeRoles } : {},
    };
    const merged = file(paths.control, 0o644, existing.control, generated, Object.keys(generated.deployKeys as JsonObject).map((id) => `deployKeys.${id}`));
    const written = people === undefined ? merged : withPeople(merged, people);
    files.push(written);
    const listen = isObject(written.value) && isObject(written.value.listen) ? written.value.listen : {};
    controlUrl = `http://${urlHost(String(listen.host))}:${String(listen.port)}/`;
  }

  files.push(file(paths.controlPlane, 0o644, existing.controlPlane, { tailnetNodeId: controlId, url: controlUrl }, control === undefined ? ["tailnetNodeId", "url"] : []));

  files.push(file(paths.probe, 0o644, existing.probe, {
    node: self.name,
    listen: { host: self.ip, port: ports.probe },
    auth: { peers: [...control === undefined ? [] : [control.id], ...addNodes.map((a) => a.node.id), ...peers.map((d) => d.id)] },
    backend: {
      kind: "pylon-vm",
      stateRoot: `${stateDirs.probe}/pylons`,
      artifacts: paths.artifacts,
      ...existing.gitKey ? { gitSsh: { privateKeyFile: paths.gitKey, knownHostsFile: paths.gitKnownHosts } } : {},
    },
    secretsFile: paths.secrets,
    ...probeSupportsProbeKey && (control !== undefined ? existing.probeKey === true : controlSupportsProbeKey) ? { probeKeyFile: paths.probeKey } : {},
    previews: { gatewayPort: ports.gateway },
  }));

  files.push(file(paths.deployer, 0o600, existing.deployer, { token, drainTimeoutMs: 300_000, healthTimeoutMs: 60_000, ...releaseBranch, ...existing.deployer === undefined ? releaseRepository : {} }, [], { token: "deployer token" }));
  return { ok: true, files };
}

function describe(change: Change, secrets: FileWrite["secrets"]): string {
  const secret = secrets[change.at];
  if (secret !== undefined) return `added a new ${secret}`;
  if (change.kind === "added") return `added ${change.at} ${JSON.stringify(change.value)}`;
  if (change.kind === "set") return `set ${change.at} to ${JSON.stringify(change.value)}, from ${JSON.stringify(change.existing)}`;
  if (change.kind === "removed") return `removed ${change.at}, which was ${JSON.stringify(change.existing)}`;
  if (change.kind === "replaced") return `replaced ${change.at} ${JSON.stringify(change.existing)} with ${JSON.stringify(change.value)}, which follows from this machine's deployer`;
  return `left ${change.at} alone: it is ${JSON.stringify(change.existing)}, and this run would write ${JSON.stringify(change.value)}. Edit the file to change it`;
}

export function report(files: readonly FileWrite[]): string {
  return files.flatMap((f) => [
    f.state === "new" ? `wrote ${f.path}` : f.state === "updated" ? `updated ${f.path}` : `${f.path} needs nothing new`,
    ...f.state === "new" ? [] : Object.entries(f.secrets).flatMap(([at, secret]) => f.changes.some((c) => c.at === at) ? [] : [`  kept the existing ${secret}`]),
    ...f.changes.map((c) => `  ${describe(c, f.secrets)}`),
  ]).join("\n");
}

/** What image builds need here: the Docker daemon and its buildx plugin, which images/pylon/build.sh calls. */
export type Docker =
  | { kind: "missing" | "ready" }
  /** `from` is where this Docker's packages came from: Docker's repository or the distribution's, which name buildx differently. */
  | { kind: "no-buildx"; manager: PackageManager; from: "docker" | "distribution" };

const buildxPackage = { docker: "docker-buildx-plugin", distribution: "docker-buildx" } as const;
const packageInstall = { apt: "sudo apt-get install -y", dnf: "sudo dnf install -y" } as const;

export type Facts = {
  self: Device;
  /** The names in secrets.env, never their values. */
  secretNames: readonly string[];
  gitKey: boolean;
} & (
  | { role: "control"; admitted: boolean; docker: Docker; dockerGroup: boolean; image: boolean }
  /** `joined` when this run joined the control plane with a token. */
  | { role: "node"; control: Device; joined: boolean }
);

/** Credentials come after the setup steps, and the first image after both, since building one needs the control plane running. */
const stages = ["setup", "credentials", "image"] as const;
export interface Item { stage: (typeof stages)[number]; say: string; run: readonly string[] }

/** What the person still has to do on this machine and elsewhere, in the order to do it. */
export function left(facts: Facts): Item[] {
  const items: Item[] = [];
  const { self } = facts;
  const control = facts.role === "control" ? self : facts.control;
  const rerun = facts.role === "control" ? "sudo deploy/install.sh" : `sudo deploy/install.sh --node ${control.name}`;
  if (facts.role === "control" && !facts.admitted) items.push({
    stage: "setup",
    say: "Admit your Mac, so its nexus CLI may call the control plane.",
    run: ["sudo deploy/install.sh --admit <your Mac's tailnet name>"],
  });
  if (facts.role === "node" && !facts.joined) items.push({
    stage: "setup",
    say: `Unless this node is registered already, mint a join token on ${control.name} with the first command, then run the command it prints here. It is like the second. The control plane follows this node from then on, and tells every other node about it.`,
    run: ["sudo deploy/install.sh --join-token", `sudo deploy/install.sh --join <token> --node ${control.name}`],
  });
  // The first image is built from the Mac with `nexus image build`, so one in the store shows the CLI reached this
  // control plane. A node's list leaves the CLI to the control plane's, since nexus connect names the control plane.
  if (facts.role === "control" && !facts.image) items.push({
    stage: "setup",
    say: `Set up the nexus CLI on your Mac, in a nexus checkout with Node 26, before the steps below that run nexus there. When the Mac reaches the tailnet through a SOCKS proxy rather than the Tailscale app, add --socks localhost:1055 to nexus connect.`,
    run: ["deploy/mac/install", `nexus connect ${control.host}`],
  });
  const missing = [
    ...!claudeGrantNames.some((name) => facts.secretNames.includes(name)) ? ["a Claude token, which `claude setup-token` prints wherever Claude Code runs with a browser, or an Anthropic API key"] : [],
    ...!facts.secretNames.includes("GH_TOKEN") ? ["a GitHub token, fine-grained for all repositories with Administration and Contents read and write"] : [],
    ...!facts.gitKey ? ["a git SSH key, which the installer makes here"] : [],
  ];
  if (missing.length > 0) items.push({
    stage: "credentials",
    say: `Rerun the installer in a terminal, which asks for what the agents still lack: ${missing.join("; ")}.`,
    run: [rerun],
  });
  if (facts.role === "control" && facts.docker.kind === "missing") items.push({
    stage: "setup",
    say: "Image builds run here and need Docker with its buildx plugin. Docker's install script installs both, and systemd starts the daemon.",
    run: ["curl -fsSL https://get.docker.com | sudo sh", "sudo systemctl enable --now docker"],
  });
  if (facts.role === "control" && facts.docker.kind === "no-buildx") {
    const { manager, from } = facts.docker;
    const source = from === "docker" ? "Docker's repository" : "the distribution";
    items.push(manager === "other" ? {
      stage: "setup",
    say: "Docker here lacks the buildx plugin, which image builds use. Install it as https://docs.docker.com/go/buildx/ describes.",
      run: [],
    } : {
      stage: "setup",
    say: `Docker here lacks the buildx plugin, which image builds use. This Docker came from ${source}, whose buildx package is ${buildxPackage[from]}.`,
      run: [`${packageInstall[manager]} ${buildxPackage[from]}`],
    });
  }
  if (facts.role === "control" && !facts.dockerGroup) items.push({
    stage: "setup",
    say: `Image builds run here and need Docker. Membership of the docker group is root-equivalent, so adding ${users.probe} to it is your call.`,
    run: [`sudo usermod --append --groups docker ${users.probe} && sudo systemctl restart nexus-probe`],
  });
  if (facts.role === "control" && !facts.image) items.push({
    stage: "image",
    say: "Build the first pylon image from your Mac, then roll out the image ID it printed.",
    run: ["nexus image build --wait", "nexus image rollout <image ID it printed> --wait"],
  });
  return stages.flatMap((stage) => items.filter((item) => item.stage === stage));
}

const headings = {
  setup: "What is left:",
  credentials: "Next, give the agents their credentials, on this machine:",
  image: "Then, with the control plane running:",
} as const;

export function formatLeft(items: readonly Item[]): string {
  if (items.length === 0) return "Nothing is left to do.";
  return items.flatMap((item, i) => [
    ...item.stage !== items[i - 1]?.stage ? [...i === 0 ? [] : [""], headings[item.stage]] : [],
    `${i + 1}. ${item.say}`,
    ...item.run.map((command) => `     ${command}`),
  ]).join("\n");
}

async function readJsonFile(path: string, errors: string[]): Promise<Json | undefined> {
  try {
    return await readJson(path) as Json | undefined;
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    errors.push(`${path} is not valid JSON: ${err.message}`);
    return undefined;
  }
}

async function tailnet(): Promise<Tailnet> {
  return tailnetDevices(await tailscaleStatus(tailscaleCli()));
}

async function roleSupportsProbeKey(role: keyof typeof roleLinks, upgrade: boolean): Promise<boolean> {
  if (upgrade) return true;
  const link = join(prefix, roleLinks[role]);
  if (!await system.exists(link)) return true;
  return system.exists(join(link, "src/node-base/probe-key.ts"));
}

async function ensureControlProbeKeys(): Promise<void> {
  const hasControl = await system.exists(paths.controlProbeKey);
  const hasProbe = await system.exists(paths.probeKey);
  if (hasControl && hasProbe) {
    const controlKey = await readProbeKey(paths.controlProbeKey);
    const probeKey = await readProbeKey(paths.probeKey);
    if (controlKey !== probeKey) {
      throw new Error(`${paths.controlProbeKey} and ${paths.probeKey} hold different probe keys. Copy the control plane's key to ${paths.probeKey} (or remove one and rerun) so this machine's probe trusts its control plane`);
    }
    return;
  }
  const key = hasControl
    ? await readProbeKey(paths.controlProbeKey)
    : hasProbe
      ? await readProbeKey(paths.probeKey)
      : newProbeKey();
  if (!hasControl) {
    await writeProbeKeyFile(paths.controlProbeKey, key);
    console.log(`wrote ${paths.controlProbeKey}`);
  }
  if (!hasProbe) {
    await writeProbeKeyFile(paths.probeKey, key);
    console.log(`wrote ${paths.probeKey}`);
  }
}

/** The URL of `origin` in the checkout the installer runs from, which the person owns and root reads. */
async function checkoutOrigin(): Promise<string> {
  const env = { PATH: process.env.PATH ?? "", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const { stdout } = await exec("git", ["-c", `safe.directory=${repo}`, "remote", "get-url", "origin"], { cwd: repo, env }).catch((err: unknown) => {
    throw new Error(`the install releases from this checkout's origin, which git could not read: ${(err as { stderr?: string }).stderr?.trim() || String(err)}`);
  });
  return stdout.trim();
}

async function write(flags: Flags): Promise<number> {
  const errors: string[] = [];
  const probeKeySupported = {
    control: await roleSupportsProbeKey("control", flags.upgrade),
    probe: await roleSupportsProbeKey("probe", flags.upgrade),
  };
  const onDisk = {
    gitKey: await system.exists(paths.gitKey),
    probeKey: await system.exists(paths.probeKey),
    probeKeySupported,
    ...await readJsonFile(paths.control, errors).then((control) => control === undefined ? {} : { control }),
    ...await readJsonFile(paths.controlPlane, errors).then((controlPlane) => controlPlane === undefined ? {} : { controlPlane }),
    ...await readJsonFile(paths.probe, errors).then((probe) => probe === undefined ? {} : { probe }),
    ...await readJsonFile(paths.deployer, errors).then((deployer) => deployer === undefined ? {} : { deployer }),
  };
  const existing: Existing = { ...onDisk, ...writesOrigin(flags, onDisk) ? { origin: await checkoutOrigin() } : {} };
  const result = errors.length > 0 ? { ok: false as const, errors } : setup(await tailnet(), flags, existing, randomBytes(32).toString("hex"));
  if (!result.ok) {
    for (const error of result.errors) console.error(`install: ${error}`);
    return 1;
  }
  const step = dotfilesStep(flags.dotfiles, result.files);
  if (step.kind === "kept") console.log(`--dotfiles ${flags.dotfiles}: control.json keeps ${step.held}, so the URL is not checked. Edit the file to change it`);
  if (step.kind === "check") {
    const check = await checkDotfiles(step.url, step.ref, step.ssh);
    if (check.kind === "refused") {
      console.error(`install: --dotfiles ${step.url}: ${check.reason}`);
      return 1;
    }
    if (check.kind === "unchecked") console.log(`--dotfiles ${step.url} is not checked yet: ${check.reason}`);
  }
  if (flags.node === undefined) {
    if (probeKeySupported.control && probeKeySupported.probe) await ensureControlProbeKeys();
    else console.log("kept release predates probeKeyFile; deploy a newer release (or rerun with --upgrade) and rerun to enable the control-to-probe key");
  } else if (existing.probeKey === true && !probeKeySupported.probe) {
    console.log("kept probe release predates probeKeyFile; deploy a newer release (or rerun with --upgrade) and rerun to enable the control-to-probe key");
  }
  for (const f of result.files) if (f.state !== "unchanged") await saveJson(f.path, f.value, { mode: f.mode, mkdir: true });
  console.log(report(result.files));
  return 0;
}

/**
 * What a write does about --dotfiles: check the URL and branch control.json holds, which a rerun keeps as they are,
 * with the probe's git SSH key, or say control.json keeps another URL.
 */
export type DotfilesStep =
  | { kind: "none" }
  | { kind: "check"; url: string; ref: string; ssh: { key: string; knownHosts: string } | null }
  | { kind: "kept"; held: string };

export function dotfilesStep(flag: string | undefined, files: readonly FileWrite[]): DotfilesStep {
  if (flag === undefined) return { kind: "none" };
  const control = files.find((f) => f.path === paths.control)?.value;
  const dotfiles = isObject(control) ? control.dotfiles : undefined;
  if (!isObject(dotfiles) || typeof dotfiles.repo !== "string" || typeof dotfiles.ref !== "string") return { kind: "none" };
  return dotfiles.repo === flag ? { kind: "check", url: flag, ref: dotfiles.ref, ssh: probeGitSsh(files) } : { kind: "kept", held: dotfiles.repo };
}

/** The git SSH key and known hosts the probe.json being written names, which the probe hands its pylons. */
function probeGitSsh(files: readonly FileWrite[]): { key: string; knownHosts: string } | null {
  const probe = files.find((f) => f.path === paths.probe)?.value;
  const backend = isObject(probe) ? probe.backend : undefined;
  const gitSsh = isObject(backend) ? backend.gitSsh : undefined;
  if (!isObject(gitSsh) || typeof gitSsh.privateKeyFile !== "string" || typeof gitSsh.knownHostsFile !== "string") return null;
  return { key: gitSsh.privateKeyFile, knownHosts: gitSsh.knownHostsFile };
}

/** Whether Docker's own docker-ce-cli package is installed or the distribution's Docker is. */
async function dockerSource(manager: PackageManager): Promise<Docker> {
  const env = { PATH: rootPath };
  const installed = manager === "apt" ? await exec("dpkg-query", ["-W", "-f=${db:Status-Status}", "docker-ce-cli"], { env }).then(({ stdout }) => stdout === "installed", () => false)
    : manager === "dnf" ? await exec("rpm", ["-q", "docker-ce-cli"], { env }).then(() => true, () => false)
    : false;
  return { kind: "no-buildx", manager, from: installed ? "docker" : "distribution" };
}

/** A crashed fill leaves `<id>.partial` beside the images (src/image/artifacts.ts), which is not an image. */
export const holdsImage = (store: string) => readdir(store).then((entries) => entries.some(isImageId), () => false);

async function gather(flags: Flags, manager: PackageManager): Promise<Facts> {
  const net = await tailnet();
  const at = await locations(system);
  const secrets = parseSecretsFile(at.secrets, await system.read(at.secrets).catch(() => undefined) ?? "", heldNames);
  const common = { self: net.self, secretNames: secrets.names(), gitKey: await system.exists(at.gitKey) };
  if (flags.node !== undefined) {
    const errors: string[] = [];
    const control = resolve(net, "--node", flags.node, errors);
    if (control === undefined) throw new Error(errors.join("; "));
    return { ...common, role: "node", control, joined: flags.join !== undefined };
  }
  const config = await readJson(paths.control);
  const { callers } = controlFields(config, paths.control);
  const shared = isObject(config as Json) && isObject((config as JsonObject).people);
  if (callers === undefined && !shared) throw new Error(`${paths.control} has no callers`);
  const groups = await exec("id", ["-nG", users.probe]).then(({ stdout }) => stdout.trim().split(/\s+/), (): string[] => []);
  const succeeds = (args: string[]) => exec("docker", args, { env: { PATH: servicePath } }).then(() => true, () => false);
  const docker: Docker = !await succeeds(["--version"]) ? { kind: "missing" } : await succeeds(["buildx", "version"]) ? { kind: "ready" } : await dockerSource(manager);
  const image = await holdsImage(paths.artifacts);
  return {
    ...common, role: "control",
    admitted: shared || callers!.length > 0, docker, dockerGroup: groups.includes("docker"), image,
  };
}

export class JoinRefusedError extends Error {}

/**
 * Sends the join token and this node's deploy key digest to the control plane control-plane.json names, once tailscaled says
 * the endpoint is that tailnet node. The control plane records this node as its own whois of the caller says.
 */
export async function joinControlPlane(deployer: Pick<WorkerConfig, "controlUrl" | "controlNodeId" | "token">, token: string, whois: Whois, onProbeKey?: (key: string) => Promise<void> | void): Promise<string> {
  let joined: JoinedNodeReply;
  const body: JoinRequest = { token, deployKey: tokenDigest(deployer.token) };
  try {
    joined = await jsonRequest(new URL(systemRoutes.join.path.replace(/^\//, ""), deployer.controlUrl), systemRoutes.join.method, body, null, { id: deployer.controlNodeId, whois }) as JoinedNodeReply;
  } catch (err) {
    throw new JoinRefusedError(`the control plane at ${deployer.controlUrl} did not take the join: ${refusal(err) ?? (err as Error).message}`);
  }
  if (typeof joined.probeKey === "string") await onProbeKey?.(joined.probeKey);
  return joined.node;
}

/** The control plane's own words when it refused with `{ "error": string }`. */
function refusal(err: unknown): string | undefined {
  if (!(err instanceof DeployHttpError)) return undefined;
  try {
    const { error } = JSON.parse(err.body) as { error?: unknown };
    return typeof error === "string" ? error : undefined;
  } catch {
    return undefined;
  }
}

/** Why this checkout's control plane would refuse the registry the control.json at `path` names, or null when it would open it. */
async function registryRefusal(path: string): Promise<string | null> {
  const registry = nodeRegistry({ config: path, home: stateDirs.control, prefix, status: backupStatusFile });
  const versions = { registry: await registry.version(), release: await registry.known(repo) };
  if (schemaStep(versions) !== "refuses") return null;
  return `the registry is at ${registryVersion(versions.registry!)}, newer than the ${versions.release === null ? "0 registry migrations" : releaseMigrations(versions.release)} this checkout applies, so its control plane would refuse to start. Install from a newer checkout, or deploy one with nexus deploy`;
}

/** The steps `install` takes that act on the machine, so the tests can record them. */
export interface InstallSteps {
  /** Runs a program on this terminal and resolves its exit code. */
  run(program: string, args: readonly string[]): Promise<number>;
  /** Joins the control plane; returns true when a new probe key was written and probe config needs a rewrite + restart. */
  join(token: string): Promise<boolean | void>;
  /** Stops the control plane, which may still admit them, then deletes the stored logins of each --remove-person. */
  forget(logins: readonly string[]): Promise<void>;
  credentials(next: Set<FollowUp>): Promise<void>;
  left(): Promise<void>;
}

class Exit extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`exited with ${code}`);
    this.code = code;
  }
}

const repo = resolvePath(import.meta.dirname, "../..");

/**
 * `args` without --dotfiles, for the config write after the credentials step. That write would check an SSH URL with the
 * key the step just made, before the person has added it to GitHub, and control.json keeps the URL without the flag.
 */
export function withoutDotfiles(args: readonly string[]): string[] {
  const end = args.indexOf("--");
  const flags = end === -1 ? args : args.slice(0, end);
  const kept = flags.filter((arg, i) => arg !== "--dotfiles" && flags[i - 1] !== "--dotfiles" && !arg.startsWith("--dotfiles="));
  return end === -1 ? kept : [...kept, ...args.slice(end)];
}

/** `args` are install's own, which each config write gets again, less --dotfiles after the first. */
export async function install(flags: Flags, args: readonly string[], steps: InstallSteps): Promise<number> {
  const run = async (program: string, ...rest: string[]) => {
    const code = await steps.run(program, rest);
    if (code !== 0) throw new Exit(code);
  };
  const installer = (role: string, ...rest: string[]) => run("bash", join(repo, `deploy/install-${role}.sh`), ...flags.upgrade && role !== "deployer" ? ["--upgrade"] : [], ...rest);
  // The deployer's lock, which every installer and the deployer's worker take, keeps two runs from merging at once.
  // A write holds it alone, because each installer takes it itself.
  const lock = join(prefix, deployerFiles.lock);
  const write = async (more: readonly string[], person: readonly string[] = args) => {
    await run("install", "-d", "-o", "root", "-g", "root", "-m", "0700", dirname(lock));
    // Before the person's arguments, which may end with `--`.
    await run("flock", "-x", lock, process.execPath, join(repo, "src/deploy/setup.ts"), "write", ...more, ...person);
  };
  if (flags.githubWatch) throw new Error("--github-watch is for setup.ts write. install names the GitHub token file once the credentials step has written it");
  if (flags.claudeRoles) throw new Error("--claude-roles is for setup.ts write. install seats Claude Code once the credentials step skips the harness's login on a new install");
  if (args.filter((arg) => arg.startsWith("--package-manager")).length > 1) throw new Error("--package-manager is install.sh's, which names the one it found");
  try {
    await write([]);
    // A control plane that still admits the person could finish a nexus login of theirs after the delete and bring the
    // file back, so forget stops it, and the control installer starts it again on the new people.
    if (flags.removePerson.length > 0) await steps.forget(flags.removePerson);
    if (flags.node === undefined) await installer("control");
    await installer("probe");
    await installer("deployer", ...flags.node === undefined ? ["control", "probe"] : ["probe"]);
    // Before the credentials' prompts, so a refused token stops the run before the person answers them.
    if (flags.join !== undefined) {
      const wroteProbeKey = await steps.join(flags.join).catch((err: unknown) => {
        const message = (err as Error).message;
        console.error(`install: ${message}`);
        if (err instanceof JoinRefusedError) {
          throw new Error("the configs are written and the probe runs, but the control plane did not take the join. Mint a new token if it said so, then rerun with it");
        }
        throw new Error(`the join succeeded, but finishing probe-key setup failed: ${message}`);
      });
      if (wroteProbeKey === true) {
        await write([], withoutDotfiles(args));
        await installer("probe");
      }
    }
    console.log();
    const next = new Set<FollowUp>();
    const failed = await steps.credentials(next).then(() => false, (err: unknown) => {
      console.error(`install: ${(err as Error).message}`);
      return true;
    });
    if (next.has("watch") || next.has("config") || next.has("roles")) await write([...next.has("watch") ? ["--github-watch"] : [], ...next.has("roles") ? ["--claude-roles"] : []], withoutDotfiles(args));
    if (next.has("config")) await installer("probe");
    else if (next.has("probe")) await run("systemctl", "try-restart", unitNames.probe);
    if (next.has("control")) await installer("control");
    if (failed) throw new Error("the credentials step failed, after the restarts its writes needed. Fix what it said, then rerun");
    console.log();
    await steps.left();
    return 0;
  } catch (err) {
    if (err instanceof Exit) return err.code;
    throw err;
  }
}

/** `newControl`: this run writes control.json for the first time. */
function machineSteps(flags: Flags, manager: PackageManager, newControl: boolean): InstallSteps {
  return {
    run: (program, args) => new Promise((done, failed) => {
      spawn(program, args, { stdio: "inherit" }).on("error", failed).on("exit", (code) => done(code ?? 1));
    }),
    async join(token) {
      const deployer = parseWorkerConfig(await readJson(paths.deployer), await readControlPlane(paths.controlPlane));
      let wroteProbeKey = false;
      const name = await joinControlPlane(deployer, token, localApiWhois(), async (key) => {
        await writeProbeKeyFile(paths.probeKey, key);
        console.log(`wrote ${paths.probeKey}`);
        wroteProbeKey = true;
      });
      console.log(`joined the control plane as node ${name}. It follows this node's probe from now on`);
      return wroteProbeKey;
    },
    async credentials(next) {
      const unattended = flags.nonInteractive || !process.stdin.isTTY;
      if (!flags.nonInteractive && !process.stdin.isTTY) console.error("No terminal, so the credentials come from NEXUS_* variables, as deploy/README.md describes, and the rest are skipped.");
      await provision(flags.node === undefined ? "control" : "node", system, unattended ? scripted(process.env) : terminal(), (line) => console.error(line), next, newControl);
    },
    async forget(logins) {
      await stopControl(async (args) => (await exec("systemctl", args)).stdout);
      const { harnessCredentials } = controlFields(await readJson(paths.control), paths.control);
      if (harnessCredentials === undefined) throw new Error(`${paths.control} has no harness.credentials, beside which each person's stored logins live`);
      for (const login of logins) console.log(await forgetLogins(personStore(harnessCredentials), login));
      console.log("When nexus-control restarts on the new people, it archives their open threads, clears their secrets from any running pylons, stops those pylons, and asks probes to forget their tokens. Revoke their tokens at GitHub, Anthropic, and OpenAI too, which Nexus cannot do.");
    },
    async left() {
      console.log(formatLeft(left(await gather(flags, manager))));
    },
  };
}

async function main(args: readonly string[]): Promise<number> {
  const { command, operands, flags } = parseFlags(args);
  if (command === "install" && operands.length === 0 && flags.packageManager !== undefined) {
    const newControl = flags.node === undefined && !await system.exists(paths.control);
    return await install(flags, args.slice(1), machineSteps(flags, flags.packageManager, newControl));
  }
  if (command === "write") return await write(flags);
  if (command === "rotate" && operands.length === 1) {
    const kind = operands[0]!;
    if (!(rotatable as readonly string[]).includes(kind)) throw new Error(`--rotate ${kind}: give ${rotatable.join(" or ")}`);
    const answers = flags.nonInteractive || !process.stdin.isTTY ? scripted(process.env) : terminal();
    await rotate(kind as Rotatable, await system.exists(configFiles.control) ? "control" : "node", system, answers, (line) => console.error(line));
    return 0;
  }
  if (command === "healthy" && operands.length === 4) {
    const [unit, config, release, timeoutMs] = operands as [string, string, string, string];
    const listen = listenAddress(await readJson(config, null), config);
    const expected = await readReleaseCommit(release);
    const failure = await awaitHealthy(new URL(`http://${urlHost(listen.host)}:${listen.port}/v1/health`), expected, Number(timeoutMs),
      (ms) => exec("systemctl", ["is-active", "--quiet", unit], { timeout: ms }));
    if (failure !== null) console.error(`install: ${unit} is not healthy at ${expected ?? "a release with no commit"}: ${failure}`);
    return failure === null ? 0 : 1;
  }
  if (command === "registry" && operands[0] !== undefined) {
    const refusal = await registryRefusal(operands[0]);
    if (refusal !== null) console.error(`install: ${refusal}`);
    return refusal === null ? 0 : 1;
  }
  console.error("usage: node src/deploy/setup.ts install|write|registry|healthy|rotate claude|github [--node <control device>] [--join <token>] [--admit <device>]... [--person <login>=<role>[:<cap>]]... [--remove-person <login>]... [--add-node <device>=<digest>]... [--peer <device>]... [--dotfiles <git url>] [--release-branch <branch>] [--non-interactive] [--upgrade] [--package-manager apt|dnf|other], and write also [--github-watch] [--claude-roles]");
  return 1;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err: unknown) => {
    console.error(`install: ${(err as Error).message}`);
    process.exitCode = 1;
  });
}
