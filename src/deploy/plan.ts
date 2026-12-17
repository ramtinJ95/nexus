import type { DesiredRelease, ReleaseReport, Role } from "../protocol/deploy.ts";

export interface ReleaseHealth { commit: string | null; healthy: boolean }
/** An outcome the worker recorded at a commit: its journal's transaction, or the target of its last report. */
export interface Attempt {
  commit: string | null;
  /** The requestedAt of the desired release it was made for, so a new request for the same commit tries it again. */
  requestedAt: number;
  state: ReleaseReport["state"];
  reason: string | null;
  /** When a failure before the link switch may be tried again, by the node's clock. */
  retryAt?: number;
}
export interface DeployInput {
  desired: DesiredRelease | null;
  role: Role;
  current: ReleaseHealth;
  control: ReleaseHealth;
  attempts: readonly Attempt[];
  turnRunning: boolean;
  /** The node's clock, which `retryAt` is read against. */
  now: number;
}
export type DeployStep =
  | { kind: "idle" }
  | { kind: "healthy" }
  | { kind: "wait"; reason: "control-first" | "idle" }
  | { kind: "stop"; reason: string }
  | { kind: "retry"; attempt: Attempt }
  | { kind: "install"; commit: string };

/** How many tries of one request may fail before the link switch, and the wait after the first, which doubles after each. */
export const prepareTries = 5;
export const retryBaseMs = 60_000;

/** When to try again after the `failed`th failure before the link switch, or null once that quarantines the request. */
export function retryAfter(failed: number, now: number): number | null {
  return failed >= prepareTries ? null : now + retryBaseMs * 2 ** (failed - 1);
}

const forRequest = (desired: DesiredRelease, a: Attempt) => a.commit === desired.commit && a.requestedAt === desired.requestedAt;

/** The first attempt at the desired request that failed or rolled back, which holds it back until the commit is requested again. */
export function quarantined(desired: DesiredRelease | null, attempts: readonly Attempt[]): Attempt | null {
  if (desired === null) return null;
  return attempts.find((a) => forRequest(desired, a) && (a.state === "rolled-back" || a.state === "failed")) ?? null;
}

/** Control runs `commit` and is healthy there, which a probe waits for before it installs `commit`. */
export function controlReady(commit: string, control: ReleaseHealth): boolean {
  return control.commit === commit && control.healthy;
}

export function planDeploy(input: DeployInput): DeployStep {
  const { desired, current } = input;
  if (desired === null) return { kind: "idle" };
  const held = quarantined(desired, input.attempts);
  if (held !== null) return { kind: "stop", reason: held.reason ?? held.state };
  if (current.commit === desired.commit && current.healthy) return { kind: "healthy" };
  const waiting = input.attempts.find((a) => forRequest(desired, a) && a.retryAt !== undefined && a.retryAt > input.now);
  if (waiting !== undefined) return { kind: "retry", attempt: waiting };
  if (input.role === "probe" && !controlReady(desired.commit, input.control)) {
    return { kind: "wait", reason: "control-first" };
  }
  if (input.role === "control" && input.turnRunning) {
    return { kind: "wait", reason: "idle" };
  }
  return { kind: "install", commit: desired.commit };
}

/**
 * How many migrations of each of schema.ts's lists a registry applied or a release's code applies: the main list's,
 * which a registry counts in user_version, and the multiplayer arc's, which it counts in arc_schema. A registry without
 * arc_schema, and a release from before the arc's list, count none of the arc's. `harness` is the harness storage's
 * pi-durable schema version, which harness.sqlite keeps in durable_schema and a release states as schema.ts's
 * harnessSchema.
 */
export interface SchemaCounts { main: number; arc: number; harness: number }

/**
 * The stored data's counts, the registry's with harness.sqlite's, and a release's. Either is null before the control
 * plane has made a registry, or for a release from before src/control/schema.ts.
 */
export interface SchemaVersions { registry: SchemaCounts | null; release: SchemaCounts | null }

/**
 * Which stored data a release's control plane refuses as it opens it, as db.ts does a registry ahead of it in either
 * list and pi-durable a harness.sqlite ahead of it. A release from before schema.ts kept the registry's refusal in
 * registry.ts, so one whose count is unknown refuses the registry.
 */
export function refused({ registry, release }: SchemaVersions): { registry: boolean; harness: boolean } {
  if (registry === null) return { registry: false, harness: false };
  if (release === null) return { registry: true, harness: false };
  return { registry: registry.main > release.main || registry.arc > release.arc, harness: registry.harness > release.harness };
}

/** What a release's control plane does to the stored data as it opens it: refuses it, migrates what is behind its code, or starts. */
export function schemaStep(versions: SchemaVersions): "starts" | "migrates" | "refuses" {
  const { registry, release } = versions;
  const ahead = refused(versions);
  if (ahead.registry || ahead.harness) return "refuses";
  if (registry === null || release === null) return "starts";
  return registry.main < release.main || registry.arc < release.arc || registry.harness < release.harness ? "migrates" : "starts";
}

/**
 * The stored versions a refusal names: the registry's, its arc's only once it applied one, and harness.sqlite's when
 * that refuses too. A refusal of the registry alone reads as it did before harness.sqlite was counted.
 */
export function storedVersion(versions: SchemaVersions): string {
  const { main, arc, harness } = versions.registry!;
  const registry = arc === 0 ? `the registry is at schema version ${main}` : `the registry is at schema version ${main} and arc schema version ${arc}`;
  const ahead = refused(versions);
  if (!ahead.harness) return registry;
  return ahead.registry ? `${registry}, and harness.sqlite at schema version ${harness}` : `harness.sqlite is at schema version ${harness}`;
}

/** The migrations a release applies, as a refusal names them, of the stored data it refuses. */
export function releaseMigrations(versions: SchemaVersions): string {
  const { main, arc, harness } = versions.release!;
  const registry = arc === 0 ? `${main} registry migrations` : `${main} registry migrations and ${arc} of the arc's`;
  const ahead = refused(versions);
  if (!ahead.harness) return registry;
  return ahead.registry ? `${registry}, and ${harness} harness.sqlite migrations` : `${harness} harness.sqlite migrations`;
}
