import { copyFile, readFile, readlink, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { command, type Command } from "../foundation/exec.ts";
import { checkoutMerged, type InstallBoundary, NotSwitched, pointLink, releaseLink, ReleaseInstaller, type Transaction } from "./install.ts";
import { controlReady, planDeploy, prepareTries, quarantined, refused, releaseMigrations, retryAfter, schemaStep, storedVersion, type Attempt, type DeployStep, type ReleaseHealth, type SchemaCounts, type SchemaVersions } from "./plan.ts";
import { defaultReleaseRepository, type DrainBody, type DrainReply, type ReleaseReport, type ReleaseView, type ReportBody, type Role } from "../protocol/deploy.ts";
import { DeployHttpError, jsonRequest, urlHost } from "./http.ts";
import { awaitHealthy } from "./health.ts";
import { deleteReleases, readReleases } from "./release-cleanup.ts";
import { checkControlPlaneFile, parseWorkerConfig, readControlPlane, type WorkerConfig } from "./control-plane.ts";
import { readJson, saveJson } from "../node-base/json-file.ts";
import { controlFields, listenAddress } from "./node-config.ts";
import { localApiWhois } from "../node-base/tailscaled.ts";
import type { Whois } from "../protocol/http.ts";
import { backupStatusFile, configFiles, deployerFiles, deployerLink, etc, prefix, readReleaseCommit, releasesDir, stateDirs, unitDir, unitNames } from "../node-base/node-layout.ts";

export async function runWorker(check = false): Promise<void> {
  if (process.getuid?.() !== 0) throw new Error("deployer must run as root");
  const mode = await stat(configFiles.deployer);
  if (mode.uid !== 0 || (mode.mode & 0o077) !== 0) throw new Error("deployer.json must be root-owned mode 0600");
  await checkControlPlaneFile();
  const config = parseWorkerConfig(await readJson(configFiles.deployer, null), await readControlPlane());
  const api = controlApi(config, { id: config.controlNodeId, whois: localApiWhois() });
  if (check) { await api("release"); return; }
  const roles: Role[] = [];
  for (const role of ["control", "probe"] as const) {
    try { await stat(join(prefix, deployerFiles.roles, role)); roles.push(role); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  await reconcileRoles(roles, config, api, { ...nodeBoundary, worker: await workerName(prefix) });
  if (roles.includes("probe")) await cleanReleases(prefix, api).catch((error: unknown) => {
    if (!(error instanceof ControlCallFailed && error.cause instanceof DeployHttpError && error.cause.status === 404)) console.error(`release cleanup: ${String(error)}`);
  });
}

/** A call to the control plane that did not reach it, timed out, or that it answered with other than 200. */
class ControlCallFailed extends Error {}

/**
 * The worker's exit code for a poll whose call to the control plane failed, which says nothing about the worker, so
 * deploy/supervise-deployer.sh keeps the promoted worker on it. Any other failure exits 1, and the supervisor rejects it.
 */
export const controlCallFailedExit = 75;
export const exitCode = (error: unknown): number => error instanceof ControlCallFailed ? controlCallFailedExit : 1;

export function controlApi(config: WorkerConfig, peer?: { id: string; whois: Whois }): Api {
  return (path, body) => jsonRequest(new URL(`/v1/deployer/${path}`, config.controlUrl), body === undefined ? "GET" : "POST", body, config.token, peer)
    .catch((cause: unknown) => { throw new ControlCallFailed(cause instanceof Error ? cause.message : String(cause), { cause }); });
}

/**
 * `bootstrap`, or the commit of the release the supervisor promoted the worker in `root` from, or undefined when it runs
 * from neither. Node resolves deployer-current to the release it names when it loads the worker.
 */
export async function workerName(given: string, root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")): Promise<string | undefined> {
  // root is a real path, so a prefix reached through a symlink is compared as one too.
  const prefix = await realpath(given).catch(() => given);
  if (root === join(prefix, deployerFiles.bootstrap)) return "bootstrap";
  return dirname(root) === join(prefix, releasesDir) ? await readReleaseCommit(root) ?? undefined : undefined;
}

class WaitingForControl extends Error {}
/** A target the registry refuses, which no retry of the same commit can install. */
class SchemaRefused extends Error {}

/**
 * Tells the control plane which releases the node holds, and deletes those it names, then reports
 * what each delete did. A control plane from before cleanup has no such route, and its 404 asks nothing.
 */
export async function cleanReleases(prefix: string, api: Api, proc = "/proc"): Promise<void> {
  const asked = await api("releases", { inventory: await readReleases(prefix, proc) }) as { delete: string[] };
  // Run with nothing to delete too, so what a delete a crash cut short set aside goes on the next poll.
  const outcomes = await deleteReleases(prefix, asked.delete, proc);
  if (asked.delete.length > 0) await api("releases", { inventory: await readReleases(prefix, proc), outcomes });
}

type Api = (path: string, body?: unknown) => Promise<any>;

/** What a control install reads of the registry and harness.sqlite, and the backup that undoes a migration. */
export interface RegistrySchema {
  /** The registry's user_version and arc_schema version, and harness.sqlite's durable_schema version, or null before the control plane has made a registry. */
  version(): Promise<SchemaCounts | null>;
  /**
   * How many migrations of each list the release at `dir`, relative to the prefix, applies, and the harness schema
   * version it opens, or null for one from before schema.ts.
   */
  known(dir: string): Promise<SchemaCounts | null>;
  /** Runs the scheduled backup's unit now and resolves the backup's name. */
  backUp(): Promise<string>;
  /**
   * Puts harness.sqlite back as the backup `backup` holds it, with the backup code of the release at `dir`, relative to
   * the prefix, on a stopped control plane. Resolves what that code printed: where the file went, and from a release
   * that keeps the file it replaces, where that went.
   */
  restoreHarness(backup: string, dir: string): Promise<string>;
}

export interface RegistryPaths {
  /** control.json, whose `db` is the registry and `harness.storage` harness.sqlite. */
  config: string;
  /** nexus-control.service's WorkingDirectory, which a relative `db` or `harness.storage` is resolved from. */
  home: string;
  prefix: string;
  /** The backup unit's status.json. */
  status: string;
}

/** A backup slower than this fails the install, so a migrating deploy fits inside the supervisor's 900 s with its build. */
export const backupBudgetMs = 240_000;
/** The longest a control install waits for idle in one poll, so it yields below the supervisor's 900 s. */
export const drainYieldMs = 60_000;

/**
 * The harness schema version of a release whose schema.ts does not state one. pi-durable came pinned at 1.4.0 before
 * schema.ts did, and stayed there until schema.ts stated its version, so every such release opens version 2.
 */
const unstatedHarnessSchema = 2;

const exists = (path: string) => stat(path).then(() => true, (error: NodeJS.ErrnoException) => error.code === "ENOENT" ? false : Promise.reject(error));

/** Reads a database through a read-only connection, which sees what a live one holds in its WAL. */
function readDatabase<T>(path: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return read(db); } finally { db.close(); }
}
const hasTable = (db: DatabaseSync, name: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

export function nodeRegistry(paths: RegistryPaths, run: Command = command, budgetMs = backupBudgetMs): RegistrySchema {
  return {
    async version() {
      const fields = controlFields(await readJson(paths.config, null), paths.config);
      if (fields.db === undefined) throw new Error(`${paths.config} has no db`);
      const path = resolve(paths.home, fields.db);
      if (!await exists(path)) return null;
      if (fields.harnessStorage === undefined) throw new Error(`${paths.config} has no harness.storage`);
      const { main, arc } = readDatabase(path, (db) => ({
        main: (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
        arc: hasTable(db, "arc_schema") ? (db.prepare("SELECT version FROM arc_schema").get() as { version: number } | undefined)?.version ?? 0 : 0,
      }));
      // pi-durable makes the file and its durable_schema table as the control plane first opens it.
      const storage = resolve(paths.home, fields.harnessStorage);
      const harness = await exists(storage) ? readDatabase(storage, (db) => hasTable(db, "durable_schema")
        ? (db.prepare("SELECT version FROM durable_schema WHERE singleton = 1").get() as { version: number } | undefined)?.version ?? 0 : 0) : 0;
      return { main, arc, harness };
    },
    async known(dir) {
      const file = join(resolve(paths.prefix, dir), "src/control/schema.ts");
      if (!await exists(file)) return null;
      // schema.ts imports nothing, so a release's own list loads without its node_modules.
      const schema = (await import(file)) as { migrations: readonly string[]; arcMigrations?: readonly string[]; harnessSchema?: number };
      return { main: schema.migrations.length, arc: schema.arcMigrations?.length ?? 0, harness: schema.harnessSchema ?? unstatedHarnessSchema };
    },
    async backUp() {
      const started = Date.now();
      // A start that joins a scheduled run already going returns when that run ends, so the second start runs one of its own.
      for (let tries = 0; tries < 2 && Date.now() - started < budgetMs; tries++) {
        await run("systemctl", ["start", unitNames.backup], paths.prefix, Math.max(1, budgetMs - (Date.now() - started)));
        const status = await readJson(paths.status, null) as { ranAt: string; succeeded: boolean; newest: { name: string } | null } | null;
        if (status?.succeeded === true && status.newest !== null && Date.parse(status.ranAt) >= started) return status.newest.name;
      }
      throw new Error("no backup that began after the drain sealed succeeded; see journalctl -u nexus-backup");
    },
    async restoreHarness(backup, dir) {
      // backup.ts needs the release's node_modules, which the worker runs without, so that release's node runs it.
      return run(process.execPath, [join(resolve(paths.prefix, dir), "src/control/backup.ts"), "restore", backup, "harness.sqlite"], paths.prefix, budgetMs);
    },
  };
}

const nodeBoundary = { prefix, etc, units: unitDir, run: command, checkout: checkoutMerged, registry: nodeRegistry({ config: configFiles.control, home: stateDirs.control, prefix, status: backupStatusFile }) };
/** `worker` is what the role's reports say ran the poll, and `now` the clock a retry waits on. */
type NodeBoundary = Omit<typeof nodeBoundary, "registry"> & { registry?: RegistrySchema; worker?: string | undefined; now?: () => number };

const restoreSteps = `deploy/README.md's "A failed deploy past a registry or harness migration"`;
const applies = (versions: SchemaVersions) => versions.release === null ? "has no src/control/schema.ts to say which migrations it applies" : `applies ${releaseMigrations(versions)}`;

function controlHealth(view: ReleaseView): ReleaseHealth {
  const control = view.nodes.find((r) => r.role === "control");
  return { commit: control?.commit ?? null, healthy: control?.state === "healthy" };
}

/** deploy/'s units, installers and configs keep these names. */
function roleFiles({ prefix, etc, units }: NodeBoundary, role: Role) {
  const service = unitNames[role];
  return {
    service,
    unit: join(units, service),
    savedUnit: join(prefix, `${role}-deploy.unit`),
    report: join(prefix, `${role}-deploy-report.json`),
    config: join(etc, `${role}.json`),
    /** Relative to the deployer's checkout. */
    installer: join("deploy", `install-${role}.sh`),
    link: releaseLink(prefix, role),
  };
}

type Report = (state: ReleaseReport["state"], target: string | null, reason?: string | null, retryAt?: number) => Promise<void>;

/**
 * The role's report file: the last report it sent, and, at the request it was for, what the control plane is not told.
 * A file from before `requestedAt` counts as made for the request desired when it is read.
 */
interface SavedReport extends ReportBody {
  observedAt: number;
  /** The requestedAt of the desired release the target was attempted for. */
  requestedAt?: number;
  /** How many tries of that request failed before the link switch. */
  failed?: number;
  /** When the next try may run, by the node's clock. */
  retryAt?: number;
}

/** What a role's steps share with the poll that runs them. */
interface RolePoll {
  api: Api;
  run: Command;
  prefix: string;
  service: string;
  config: WorkerConfig;
  registry: RegistrySchema | undefined;
  desired(): string | null;
  report: Report;
}

/** What one role does apart from the install every role shares. */
interface RoleSteps extends Required<Pick<InstallBoundary, "beforeSwitch" | "readyData" | "readyRollback">> {
  /** Runs once the link names the target, before the role's installer. */
  activate(): Promise<void>;
  /** Runs before a restart that keeps the target. */
  beforeRestart(): Promise<void>;
  /** Resolves true once the role may install, or false to yield this poll and keep what it holds for the next. */
  admit(next: (turnRunning: boolean) => DeployStep, requestedAt: number): Promise<boolean>;
  /** Gives back what the role held for this poll. */
  release(): Promise<void>;
}

const probeSteps = ({ api, desired }: RolePoll): RoleSteps => ({
  async beforeSwitch() {
    let view: ReleaseView;
    try { view = await api("release") as ReleaseView; }
    catch (error) {
      console.error(`probe: could not read the release view before activation: ${String(error)}`);
      throw new WaitingForControl("control readiness could not be read; retrying next poll");
    }
    const commit = desired();
    if (view.desired?.commit !== commit) throw new WaitingForControl("release superseded before activation; retrying next poll");
    if (commit === null || !controlReady(commit, controlHealth(view))) throw new WaitingForControl("control plane is not healthy on the desired release; retrying next poll");
  },
  readyData: async () => null,
  readyRollback: async () => ({ readied: null }),
  activate: async () => {},
  beforeRestart: async () => {},
  admit: async () => true,
  release: async () => {},
});

/** Control holds the drain from idle through its restart, and only its code opens the registry. */
function controlSteps({ api, run, prefix, service, config, registry, desired, report }: RolePoll): RoleSteps {
  let renewal: NodeJS.Timeout | undefined;
  let drainLost = false;
  let keepDrain = false;
  const drain = async () => {
    const commit = desired();
    if (commit === null) throw new Error("no desired release to drain");
    return api("drain", { commit } satisfies DrainBody) as Promise<DrainReply>;
  };
  const schemaAt = async (dir: string): Promise<SchemaVersions> => ({ registry: await registry!.version(), release: await registry!.known(dir) });
  return {
    async beforeSwitch() {
      if (!(await api("drain", { commit: desired()!, hold: true } satisfies DrainBody)).idle) throw new Error("agent turn entered after the drain lease expired; refusing restart");
    },
    async readyData(target) {
      if (registry === undefined) return null;
      const versions = await schemaAt(target);
      const step = schemaStep(versions);
      if (step === "refuses") {
        throw new SchemaRefused(`release ${desired()} ${applies(versions)}, but ${storedVersion(versions)}, so its control plane would refuse to start. Deploy a newer commit, or restore a backup from before the migration as ${restoreSteps} says`);
      }
      return step === "migrates" ? registry.backUp() : null;
    },
    async readyRollback(transaction) {
      if (registry === undefined) return { readied: null };
      if (schemaStep({ registry: await registry.known(transaction.target), release: await registry.known(transaction.previous) }) === "starts") return { readied: null };
      // A target still migrating, or restarted by systemd, could raise the version after it was read.
      await run("systemctl", ["stop", service], prefix, 60_000);
      // Every way on but a rollback keeps the link on the target, so the target must run again.
      const startAgain = () => run("systemctl", ["start", service], prefix, 60_000).then(() => "", (error: unknown) => `. Starting ${service} again failed too: ${String(error)}`);
      let versions: SchemaVersions;
      try { versions = await schemaAt(transaction.previous); }
      catch (error) {
        const failed = await startAgain();
        if (failed === "") throw error;
        throw new Error(`${String(error)}${failed}`);
      }
      if (schemaStep(versions) !== "refuses") return { readied: null };
      // The backup was taken once the drain sealed, so the harness.sqlite put back lacks only what control did since.
      // The registry's own migrations stay, so a registry the previous release cannot open keeps the target.
      let putBack = "";
      if (!refused(versions).registry && transaction.backup !== undefined) {
        try {
          const restored = await registry.restoreHarness(transaction.backup, transaction.previous);
          const readied = `put harness.sqlite back from backup ${transaction.backup}, which ${transaction.previous} can open, so control rolls back to it: ${restored.split("\n").join("; ")}`;
          console.error(`control: ${readied}`);
          return { readied };
        } catch (error) { putBack = `. Putting harness.sqlite back from backup ${transaction.backup} failed: ${String(error)}`; }
      }
      const failed = await startAgain();
      const backup = transaction.backup === undefined ? "a backup from before it" : `backup ${transaction.backup}, taken just before it,`;
      return { refused: `${storedVersion(versions)}, and the previous release, ${transaction.previous}, ${applies(versions)}, so its control plane would refuse to start${putBack}. Control stays on ${transaction.target}. Deploy a fixed commit to keep what control recorded since the migration, or restore ${backup} and point control back at ${transaction.previous}, which discards that, as ${restoreSteps} says${failed}` };
    },
    async activate() {
      const view = await api("release") as ReleaseView;
      if (view.desired?.commit !== desired()) throw new Error("release superseded before activation");
      if (drainLost || !(await drain()).idle) throw new Error("drain barrier lost before restart");
    },
    async beforeRestart() {
      if (drainLost || !(await drain()).idle) throw new Error("drain barrier lost at restart");
    },
    async admit(next, requestedAt) {
      const start = Date.now();
      while (true) {
        const status = await drain();
        const step = next(!status.idle);
        if (step.kind === "install") break;
        if (step.kind === "stop") throw new Error(step.reason);
        await report("waiting-for-idle", desired(), `Waiting for idle ${Math.floor((Date.now() - requestedAt) / 1000)}s since release request; threads: ${status.threads?.join(", ") || "unknown"}${status.entering ? "; submissions entering" : ""}`);
        // Retains the lease for the next 15-second poll.
        if (Date.now() - start >= Math.min(config.drainTimeoutMs, drainYieldMs)) { keepDrain = true; return false; }
        await sleep(1000);
      }
      renewal = setInterval(() => {
        void drain().catch((error: unknown) => { console.error(`control: drain renewal failed, so the restart will refuse: ${String(error)}`); drainLost = true; });
      }, 20_000);
      return true;
    },
    async release() {
      clearInterval(renewal);
      const commit = desired();
      if (keepDrain || commit === null) return;
      await api("drain", { commit, release: true } satisfies DrainBody).catch((error: unknown) => {
        console.error(`control: could not release the drain at ${commit}; its lease expires on its own: ${String(error)}`);
      });
    },
  };
}

const roleSteps: Record<Role, (poll: RolePoll) => RoleSteps> = { probe: probeSteps, control: controlSteps };

/** One poll. Its roles share one read of the release view, read again once control's report would change what it shows. */
export async function reconcileRoles(roles: readonly Role[], config: WorkerConfig, api: Api, boundary: NodeBoundary = nodeBoundary): Promise<void> {
  let view: Promise<ReleaseView> | undefined;
  const reporting: Api = async (path, body) => {
    const answer = await api(path, body);
    const report = body as ReportBody;
    if (path === "report" && report.role === "control" && view !== undefined) {
      const shown = controlHealth(await view);
      if (shown.commit !== report.commit || shown.healthy !== (report.state === "healthy")) view = undefined;
    }
    return answer;
  };
  for (const role of roles) await reconcileRole(role, config, reporting, boundary, () => view ??= api("release"));
}

export async function reconcileRole(role: Role, config: WorkerConfig, api: Api, boundary: NodeBoundary = nodeBoundary,
  readView: () => Promise<ReleaseView> = () => api("release")): Promise<void> {
  const { prefix, run, checkout } = boundary;
  const files = roleFiles(boundary, role);
  const { link, service } = files;
  const repo = join(prefix, deployerFiles.repo);
  const listen = listenAddress(await readJson(files.config, null), files.config);
  const healthUrl = new URL(`http://${urlHost(listen.host)}:${listen.port}/v1/health`);
  const healthy = async () => {
    const expected = await readReleaseCommit(link);
    const failure = await awaitHealthy(healthUrl, expected, config.healthTimeoutMs, (ms) => run("systemctl", ["is-active", "--quiet", service], prefix, ms));
    if (failure === null) return true;
    console.error(`${role}: ${service} is not healthy at ${expected}: ${failure}`);
    return false;
  };
  /** The request a report at its commit is for, and how many of its tries failed before the link switch. */
  let request: { commit: string; requestedAt: number; failed: number } | null = null;
  const report: Report = async (state, target, reason = null, retryAt) => {
    const wire: ReportBody = { role, commit: await readReleaseCommit(link), target, state, reason, ...boundary.worker === undefined ? {} : { worker: boundary.worker } };
    const local = request === null || target !== request.commit ? {} : { requestedAt: request.requestedAt, ...request.failed === 0 ? {} : { failed: request.failed }, ...retryAt === undefined ? {} : { retryAt } };
    const record: Record<string, unknown> = { ...wire, ...local };
    const saved = await readJson(files.report, null).catch((error: unknown) => {
      console.error(`${role}: rewriting ${files.report}, which could not be read: ${String(error)}`);
      return null;
    }) as Record<string, unknown> | null;
    if (saved === null || [...new Set([...Object.keys(record), ...Object.keys(saved)])].some((key) => key !== "observedAt" && saved[key] !== record[key])) {
      await saveJson(files.report, { ...record, observedAt: Date.now() });
    }
    // A control plane from before `worker` refuses a report that has it.
    await api("report", wire).catch((error: unknown) => {
      if (wire.worker === undefined || !(error instanceof ControlCallFailed && error.cause instanceof DeployHttpError && error.cause.status === 400)) throw error;
      const { worker: _, ...older } = wire;
      return api("report", older);
    }).catch((error: unknown) => { console.error(`could not report ${role} release; retained locally for the next poll: ${String(error)}`); });
  };
  const settled = (result: Transaction) => report(result.state === "installing" ? "failed" : result.state, result.commit, result.reason);
  let desired: string | null = null;
  const steps = roleSteps[role]({ api, run, prefix, service, config, registry: boundary.registry, desired: () => desired, report });
  const installer = new ReleaseInstaller(prefix, role, {
    async prepare(commit) {
      await checkout(repo, commit, run, config.releaseRepository ?? defaultReleaseRepository, config.releaseBranch);
      await copyFile(files.unit, files.savedUnit);
      await run("env", [`NEXUS_COMMIT=${commit}`, "bash", "-c", '. "$1/deploy/release.sh"; install_release "$1"', "build", repo], repo);
      return `${releasesDir}/${commit}`;
    },
    beforeSwitch: steps.beforeSwitch,
    async activate() {
      await steps.activate();
      await run("env", [`NEXUS_COMMIT=${desired}`, "NEXUS_PREPARE=1", "bash", join(repo, files.installer)], repo);
    },
    readyData: steps.readyData,
    readyRollback: steps.readyRollback,
    async restart() {
      const transaction = await installer.observed();
      if (transaction !== null) {
        if (await readlink(link) === transaction.previous) {
          await copyFile(files.savedUnit, files.unit);
          await run("systemctl", ["daemon-reload"], prefix);
        } else await steps.beforeRestart();
      }
      await run("systemctl", ["restart", service], prefix, 60_000);
    },
    healthy,
    journal: () => run("journalctl", ["-u", service, "-n", "40", "--no-pager"], prefix, 5000),
  });
  // Recovery must not depend on the API whose failed upgrade may have stopped it.
  const recovered = await installer.recover();
  if (recovered !== null) {
    request = recovered.requestedAt === undefined ? null : { commit: recovered.commit, requestedAt: recovered.requestedAt, failed: 0 };
    await settled(recovered);
  }
  const view = await readView();
  desired = view.desired?.commit ?? null;
  const prior = await readJson(files.report, null) as SavedReport | null;
  const priorAt = prior?.requestedAt ?? view.desired?.requestedAt ?? 0;
  // A journal from before requestedAt counts as made for the report's request, so the request that clears one clears both.
  const journal = await installer.observedAt(priorAt);
  // The report also holds failures that never reached the journal, such as a failed build or a drain refusal.
  const attempts: Attempt[] = [
    ...prior === null ? [] : [{ commit: prior.target, requestedAt: priorAt, state: prior.state, reason: prior.reason, ...prior.retryAt === undefined ? {} : { retryAt: prior.retryAt } }],
    ...journal === null ? [] : [{ commit: journal.commit, requestedAt: journal.requestedAt, state: journal.state, reason: journal.reason }],
  ];
  request = view.desired === null ? null : {
    commit: view.desired.commit, requestedAt: view.desired.requestedAt,
    failed: prior?.target === view.desired.commit && priorAt === view.desired.requestedAt ? prior.failed ?? 0 : 0,
  };
  const held = quarantined(view.desired, attempts);
  if (held !== null) {
    await report(held.state, desired, held.reason);
    await steps.release();
    return;
  }
  const current = { commit: await readReleaseCommit(link), healthy: await healthy() };
  const now = boundary.now ?? Date.now;
  const polledAt = now();
  const plan = (turnRunning: boolean) => planDeploy({ desired: view.desired, role, current, control: controlHealth(view), attempts, turnRunning, now: polledAt });
  const step = plan(false);
  if (step.kind === "idle" || step.kind === "healthy") {
    await report(current.healthy ? "healthy" : "failed", desired, current.healthy ? null : "running release is not healthy");
    await steps.release();
    return;
  }
  if (step.kind === "retry") { await report("pending", desired, step.attempt.reason, step.attempt.retryAt); return; }
  if (step.kind !== "install") { await report("waiting-for-control", desired); return; }
  try {
    if (!await steps.admit(plan, view.desired!.requestedAt).catch((error: unknown) => { throw new NotSwitched(error); })) return;
    await report("installing", desired);
    const result = await installer.install(step.commit, view.desired!.requestedAt);
    await settled(result);
    if (result.state === "healthy") await promoteWorker(step.commit, repo, prefix, run, config.releaseBranch);
  } catch (error) {
    const cause = error instanceof NotSwitched ? error.cause : error;
    if (cause instanceof WaitingForControl) await report("waiting-for-control", desired, String(cause).slice(-20_000));
    else if (!(error instanceof NotSwitched) || cause instanceof SchemaRefused) await report("failed", desired, String(cause).slice(-20_000));
    else {
      const failed = ++request!.failed;
      const at = retryAfter(failed, now());
      const said = at === null
        ? `${failed} tries failed before the link switch, so this request is quarantined until the commit is requested again. The last: `
        : `try ${failed} of ${prepareTries} failed before the link switch, so it runs again after ${new Date(at).toISOString()}: `;
      await report(at === null ? "failed" : "pending", desired, said + String(cause).slice(-(20_000 - said.length)), at ?? undefined);
    }
  } finally {
    await steps.release();
  }
}

/** Whether the release at `dir` keeps deployer.json's releaseBranch. Its protocol file imports only builtins, so it loads without node_modules. */
async function keepsBranch(dir: string): Promise<boolean> {
  return import(join(dir, "src/protocol/deploy.ts")).then((module: Record<string, unknown>) => module.keepsReleaseBranch === true, () => false);
}

/**
 * Hands the deployer to the worker of the release it installed. With a release branch, a worker that does not keep it
 * would follow main, or hand over to one that does, so the deployer keeps its own.
 */
export async function promoteWorker(commit: string, repo: string, prefix: string, run: typeof command, releaseBranch?: string): Promise<void> {
  const target = `${releasesDir}/${commit}`;
  const rejected = join(prefix, deployerFiles.rejected);
  const marked = await readFile(rejected, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") console.error(`could not read ${rejected}, so the worker in ${target} is checked again: ${String(error)}`);
    return "";
  });
  if (marked.trim() === target) return;
  if (releaseBranch !== undefined && !await keepsBranch(join(prefix, target))) {
    console.error(`the worker in ${target} does not read deployer.json's releaseBranch ${releaseBranch}, so the deployer keeps its own`);
    await writeFile(rejected, target);
    return;
  }
  try { await run(process.execPath, [join(prefix, target, "src/deploy/worker.ts"), "--check"], repo); }
  catch (error) {
    console.error(`the worker in ${target} failed its check, so the deployer keeps its own: ${String(error)}`);
    await writeFile(rejected, target);
    return;
  }
  await pointLink(join(prefix, deployerLink), target);
}

if (import.meta.main) runWorker(process.argv.includes("--check")).catch((error: unknown) => { console.error(error); process.exitCode = exitCode(error); });
