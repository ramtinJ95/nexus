/**
 * The pylon VM backend: one pylon-vm instance per pylon, named after the pylon ID, driven through the fork's
 * `run`. Every answer comes from the instance directories and their detached controllers, so a probe restart
 * loses nothing.
 *
 * A pi-sandbox instance has a single disk, which every completed stop rewrites (disk.next.qcow2, then a
 * rename). A CheckpointId names that disk as the pause that wrote it, in a sidecar file in the instance
 * directory that list() reads back. ensurePaused writes the ID as `pausing` before it stops the VM and
 * moves it to `checkpoint` after, so a probe that dies between the two still reports a stopped disk under
 * the pause that wrote it. A resume boots whatever disk the instance holds.
 */
import { existsSync, readFileSync } from "node:fs";
import { chmod, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { artifactDirectory, manifestFileOf, manifestFiles, tarCodec } from "../../image/artifacts.ts";
import { type ArtifactStore, type BackendPylon, type BackendVm, type Guest, type PauseSessions, type RelaunchMark, type SecretSource, type VmBackend } from "../backend.ts";
import { JobFailure } from "../../protocol/jobs.ts";
import { buildImage as buildPylonImage } from "../../image/build.ts";
import { ownerBoot, requiredArtifacts, sshRefusal, type BootInputs, type LiveSpec, type RepoInit } from "../../protocol/spawn.ts";
import { type CheckpointId, type ImageId, type TemplateId, isCheckpointId, isImageId, isTemplateId, maxPylonIdLength, type PortableArtifactId, type PylonId } from "../../foundation/ids.ts";
import { pylonIdSchema } from "../../protocol/fields.ts";
import { pausedSessionsSchema, type PausedSession } from "../../protocol/observations.ts";
import { harnessDefinitionsSchema } from "../../protocol/agent-kinds.ts";
import { imageIdOf, type TemplateBuildInputs, type TemplateManifest } from "../../protocol/images.ts";
import { githubTokenGrant } from "../../protocol/secret-grants.ts";
import * as templates from "./pylon-vm-templates.ts";
import { publicUrls } from "../public-urls.ts";
import { run, type RetryStopDeadlines, socketPathLimit, sweepScratch } from "../../pylon-vm/client.ts";
import { createWarmDaemonPool } from "../../pylon-vm/warm-daemons.ts";
import { createStandbyPool, type StandbyPoolOptions } from "../../pylon-vm/standby-pool.ts";
import { imageLabel, inspectionSchema, settled, setupExitCode, type BootSpec, type Inspection, type SandboxConfig } from "../../pylon-vm/contracts.ts";
import { bridgePylonHeader } from "../../pylon-vm/host-bridge.ts";
import { directory, instanceFiles, stateFiles } from "../../pylon-vm/instance-layout.ts";
import { listenHostBridge, type HostBridge } from "../../host-bridge.ts";
import { keepLogs, pruneKeptLogs } from "./kept-logs.ts";
import { controllerLog, controllerLogTail, pylonGuest, type Sandbox, type ShellFlights, type StatusCache } from "./pylon-guest.ts";
import { readJson, saveJson } from "../../node-base/json-file.ts";
import { diskBytes } from "../../node-base/disk-bytes.ts";
import { alive, readIdentity } from "../../pylon-vm/identity.ts";
import { existsError, privateDirectory, readRecord } from "../../pylon-vm/storage.ts";
import { bridgeRequestPath, workspaceDir } from "../../../images/pylon/nexus-contract.ts";
import { bootHookSpecs, diskSetup, diskSetupSpecs, ownerBundleParts, resumeCommands, resumeCommandSpecs, setupRemoved, templateSetup, templateSetupSpecs } from "../pylon-boot.ts";
import { bundlePartsMissing } from "../owner-setup.ts";

export interface PylonVmBackendOptions {
  /**
   * A private directory for instances. Each instance's control socket lives under it, so it may be at most
   * 39 bytes long (checked at creation). /var/lib/nexus/pylons gives an 85-byte socket path at most.
   */
  stateRoot: string;
  /**
   * The artifact store. Each image is <artifacts>/<image ID>/, a
   * Gondolin asset directory with its image.json, and each template is <artifacts>/<template ID>/.
   */
  artifacts: string;
  /**
   * Read at every boot and handed to the instance's controller on its stdin, so no value is written to the
   * instance directory, the controller's log or the guest. The guest sees placeholders, which the host swaps
   * for values only in requests to the grant's hosts. A granted host that echoes a credential back in its
   * response still shows the value to the guest, so grant only hosts that do not reflect credentials.
   */
  secrets: SecretSource;
  /**
   * The node's git SSH identity, for SSH repository and dotfiles URLs. Gondolin terminates the guest's SSH on
   * this host and authenticates upstream with this key, so the key never enters a pylon. Upstream host keys
   * are checked against knownHostsFile. Without it, a node boots only pylons whose remotes are HTTPS.
   * SSH egress is not governed by the allowlist: it reaches only the pylon's own repository and dotfiles
   * remotes, and only to fetch from and push to them. A pylon booted with its owner's logins never gets it (sshRefusal).
   */
  gitSsh?: { privateKeyFile: string; knownHostsFile: string };
  /** The node's tailnet DNS name, which previews are published on. Each previewed service's PUBLIC_URL is on it. */
  previewHost?: string;
  /** A retry's stop deadline and SIGTERM grace for a stuck controller, 30 s and 10 s unless a test sets them. */
  retryStop?: RetryStopDeadlines;
  /** What ends a retry's read of a stuck guest's sessions, 3 s unless a test sets it. */
  retrySessions?: () => AbortSignal;
  /** Number of pre-warmed idle controller daemons to keep ready (0 disables; probe defaults to 1). */
  warmDaemons?: number;
  /** Maximum number of air-gapped pre-booted QEMU standby template VMs to keep ready (0 disables; probe defaults to 2). */
  standbyVms?: number;
  /** Standby pool overrides for tests (launch hook, host memory check). */
  standby?: Partial<Pick<StandbyPoolOptions, "launch" | "availableMemoryBytes">>;
  /** Image env script sourced before remote SSH stream commands (defaults to imageEnv). */
  imageEnv?: string;
  /** Controller action runner override for tests. */
  sandbox?: Sandbox;
}

/**
 * The GitHub guard of a boot with its owner's logins, which only a shared install gives. A solo install's boot has none,
 * so its requests go out as they always have. A pylon stored before boots carried the default branch gets null.
 */
export const githubGuardOf = (boot: Pick<BootInputs, "network">): Pick<BootSpec, "githubGuard"> =>
  ownerBoot(boot) ? { githubGuard: { defaultBranch: boot.network.defaultBranch ?? null } } : {};

/**
 * A template build's secrets and guard. When `github` is set, the build gets the template's handed-over installation
 * token or the node's GH_TOKEN, read before any VM boots, behind a read-only guard. Every other build gets neither.
 */
export function templateGithub(template: TemplateId, { github }: Pick<TemplateBuildInputs, "github">, secrets: SecretSource): Pick<BootSpec, "secrets" | "githubGuard"> {
  if (github === undefined) return { secrets: {} };
  const value = secrets.value(githubTokenGrant.name, template);
  if (value === undefined) throw new JobFailure("secret-missing", `secret ${githubTokenGrant.name} is not in this node's secret file, and template ${template} clones its project's private repository with it`);
  return { secrets: { [githubTokenGrant.name]: { hosts: [...github.hosts], value } }, githubGuard: { defaultBranch: github.defaultBranch, readOnly: true } };
}

/** How often a backend in use prunes the kept boot logs past their age. */
const keptLogsPruneMs = 60 * 60_000;

/** `file` from `from` bytes to its end, at most the last 64 KiB of that. Nothing when it is missing or shorter. */
async function readFrom(file: string, from: number): Promise<string> {
  const handle = await open(file, "r").catch(() => null);
  if (handle === null) return "";
  try {
    const { size } = await handle.stat();
    const start = Math.max(from, size - 64 * 1024);
    if (start >= size) return "";
    const { buffer, bytesRead } = await handle.read({ buffer: Buffer.alloc(size - start), position: start });
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

/**
 * Where a controller's log stands: its size, and the copy its last rotation left. log-rotation.ts copies a full log to
 * `<log>.1`, a new file each time, and empties the log in place, so the copy's inode tells a rotation that the size may hide.
 */
interface LogMark { size: number; copy: number | null }
const logMark = async (log: string): Promise<LogMark> => ({
  size: await stat(log).then((s) => s.size, () => 0),
  copy: await stat(`${log}.1`).then((s) => s.ino, () => null),
});

/** What the log gained since `mark`: past the mark, or past it in the copy and then the emptied log after a rotation. One rotation at most is followed. */
async function appendedSince(log: string, mark: LogMark): Promise<string> {
  const copy = await stat(`${log}.1`).then((s) => s.ino, () => null);
  return copy === mark.copy ? readFrom(log, mark.size) : await readFrom(`${log}.1`, mark.size) + await readFrom(log, 0);
}

/** Each controller's limit, so a stuck one cannot hold the update past the control plane's 10 s wait for the probe. */
const secretUpdateMs = 5_000;

/** Whether the host's KVM lets a guest run VMs of its own, as its vendor module's `nested` parameter says, `Y` or `1`. */
export function hostNestsKvm(read: (path: string) => string | null = (path) => { try { return readFileSync(path, "utf8"); } catch { return null; } }): boolean {
  return ["kvm_amd", "kvm_intel"].some((module) => /^[Y1]$/.test(read(`/sys/module/${module}/parameters/nested`)?.trim() ?? ""));
}

const checkpointId = z.custom<CheckpointId>(isCheckpointId);
/**
 * `relaunch` is set before a boot from the instance's own disk and cleared once its sessions are relaunched.
 * `sessions` is what the last pause recorded, which list() reports while the instance is stopped. A boot keeps it
 * alongside `relaunch` until the probe clears the relaunch mark, so a pause before relaunch keeps the last list.
 */
const sidecarSchema = z.strictObject({
  checkpoint: checkpointId.nullable(), pausing: checkpointId.optional(), relaunch: z.literal(true).optional(), sessions: pausedSessionsSchema.optional(),
});
type Sidecar = z.infer<typeof sidecarSchema>;
/** What a VM that is up reports holding, from the boot it was started with. */
const vmHolds = z.object({ cpus: z.number(), memoryGiB: z.number() });
const setupFailed = (status: Inspection["status"]) => status.startupFailures?.some((f) => f.kind === "setup") === true;
/** A controller older than startupFailures reports only the startupError, so whether setup failed is unknown. */
const failureUnknown = (status: Inspection["status"]) => status.startupError !== undefined && status.startupFailures === undefined;

const keptSessions = (sessions: readonly PausedSession[] | null | undefined): Pick<Sidecar, "sessions"> => sessions === null || sessions === undefined ? {} : { sessions };

/** A pylon's instance is named by its ID, which keeps within the pi-sandbox instance name rule (see PylonId). */
function instanceName(pylonId: PylonId): string {
  if (!pylonIdSchema.safeParse(pylonId).success) throw new JobFailure("invalid", `pylon ID ${pylonId} is not a valid pylon-vm instance name`);
  return pylonId;
}

type SshRemote = NonNullable<BootSpec["ssh"]>["remotes"][number];

/**
 * `[user@]host:path` (git's scp-like form: a colon before any slash), `ssh://[user@]host[:port]/path`, or HTTPS.
 * The path is kept as git sends it: git percent-decodes an ssh:// path and drops its slash before `~`.
 */
function sshRemoteOf(url: string): SshRemote | null {
  if (url.startsWith("https://")) return null;
  if (url.startsWith("ssh://")) {
    const u = new URL(url);
    return { host: u.hostname.toLowerCase(), port: u.port === "" ? 22 : Number(u.port), username: decodeURIComponent(u.username) || "git", repo: decodeURIComponent(u.pathname).replace(/^\/~/, "~") };
  }
  const scp = /^(?:([^@/:]+)@)?([^@/:]+):(?!\/\/)(.+)$/.exec(url);
  if (scp === null) throw new JobFailure("invalid", `${url} is neither an SSH nor an HTTPS git URL`);
  return { host: scp[2]!.toLowerCase(), port: 22, username: scp[1] ?? "git", repo: scp[3]! };
}

/**
 * Gondolin holds one credential per host and port, and its git command parser fails closed on a repository
 * path without an owner (`org/repo`), so both are refused here instead of failing later inside the guest.
 */
function checkSshRemotes(subject: string, remotes: readonly SshRemote[]): void {
  for (const r of remotes) {
    if (!r.repo.replace(/^(?:~\/|\/)+/, "").includes("/")) throw new JobFailure("invalid", `${subject}: ${r.host}:${r.repo} has no owner in its path, and git over SSH takes only owner/name paths`);
    const other = remotes.find((o) => o.host === r.host && o.port === r.port && o.username !== r.username);
    if (other !== undefined) throw new JobFailure("invalid", `${subject}: ${r.host}:${r.port} is used as ${r.username} and as ${other.username}, and one node key logs in as one user per host`);
  }
}

function bootRemotes(repo: RepoInit): string[] {
  switch (repo.kind) {
    case "clone": return [repo.url];
    case "empty": return [];
  }
}

type GitSsh = PylonVmBackendOptions["gitSsh"];

async function gitSshOf(subject: string, remotes: SshRemote[], gitSsh: GitSsh): Promise<BootSpec["ssh"]> {
  if (remotes.length === 0) return null;
  checkSshRemotes(subject, remotes);
  const named = remotes.map((r) => `${r.host}:${r.repo}`).join(", ");
  if (gitSsh === undefined) throw new JobFailure("secret-missing", `${subject} uses ${named} over SSH, and this node has no git SSH key`);
  if (!existsSync(gitSsh.knownHostsFile)) throw new JobFailure("secret-missing", `${subject} uses ${named} over SSH, and this node's known_hosts file ${gitSsh.knownHostsFile} is missing`);
  try {
    return { privateKey: await readFile(gitSsh.privateKeyFile, "utf8"), knownHostsFile: gitSsh.knownHostsFile, remotes };
  } catch (err) {
    throw new JobFailure("secret-missing", `${subject} uses ${named} over SSH, and this node's git SSH key ${gitSsh.privateKeyFile} is unreadable: ${(err as Error).message}`);
  }
}

/** A boot's SSH: the node's key for its SSH remotes, none for a person's pylon on a shared install (sshRefusal). */
export async function bootSsh(boot: Pick<BootInputs, "pylonId" | "network" | "repo" | "dotfiles">, gitSsh: GitSsh): Promise<BootSpec["ssh"]> {
  const https = sshRefusal(boot);
  if (https !== null) throw new JobFailure("invalid", `${boot.pylonId}: ${https}`);
  // A scratch pylon has no remote of its own, so a repository it creates later is reached over HTTPS only.
  const remotes = [...bootRemotes(boot.repo), ...boot.dotfiles === undefined ? [] : [boot.dotfiles.repo]].flatMap((url) => sshRemoteOf(url) ?? []);
  return gitSshOf(boot.pylonId, remotes, gitSsh);
}

/**
 * The pylon VM backend's bridge: a Unix socket under the state root, which each instance's controller forwards
 * the guest's requests to with the instance name in a header (src/pylon-vm/host-bridge.ts). The socket is
 * private to the probe's user, so only the controllers can set that header.
 */
export function pylonVmHostBridge(stateRoot: string): HostBridge {
  const path = stateFiles(stateRoot).hostBridge;
  const listen = listenHostBridge({ path }, async (req) => {
    const name = req.headers[bridgePylonHeader];
    return req.url === bridgeRequestPath && pylonIdSchema.safeParse(name).success ? name as PylonId : null;
  });
  return async (answer) => {
    // The probe can start before the backend's first action makes the state root, so the bridge makes it as the fork does.
    await privateDirectory(stateRoot);
    await rm(path, { force: true }); // left by a probe that did not close
    const bridge = await listen(answer);
    await chmod(path, 0o600);
    return bridge;
  };
}

export function createPylonVmBackend(options: PylonVmBackendOptions): VmBackend {
  const { stateRoot, retrySessions = () => AbortSignal.timeout(3000) } = options;
  const longest = instanceFiles(directory(stateRoot, "instances", "p".repeat(maxPylonIdLength))).socket;
  if (Buffer.byteLength(longest) >= socketPathLimit) {
    throw new Error(`state root ${stateRoot} is too long: a pylon's control socket would be ${Buffer.byteLength(longest)} bytes, and a Unix socket path must stay under ${socketPathLimit}`);
  }
  const warmPool = (options.warmDaemons ?? 0) > 0 ? createWarmDaemonPool({ size: options.warmDaemons! }) : undefined;
  warmPool?.warm();
  const standbyPool = (options.standbyVms ?? 0) > 0
    ? createStandbyPool({ stateRoot, maxSlots: options.standbyVms!, ...(warmPool === undefined ? {} : { warmDaemons: warmPool }), workspace: workspaceDir, ...options.standby })
    : undefined;
  // Started with the backend, so it overlaps the probe's start instead of delaying its first action, and awaited before
  // every action, so no launch waits on a launch lock the sweep holds. A failed sweep stops no action.
  const swept = sweepScratch(stateRoot).then(
    (names) => {
      if (names.length > 0) console.log(`removed ${names.length} scratch directories no controller owns: ${names.join(", ")}`);
    },
    (error: unknown) => console.error("scratch sweep failed:", error),
  );
  let prunedAt = -Infinity;
  const sandbox: Sandbox = options.sandbox ?? (async (action, signal) => {
    await swept;
    // On the backend's first action and then at most hourly, so a probe that runs for weeks still drops expired logs.
    if (Date.now() - prunedAt >= keptLogsPruneMs) {
      prunedAt = Date.now();
      void pruneKeptLogs(stateFiles(stateRoot).keptLogs, prunedAt).catch((error: unknown) => console.error("kept logs prune failed:", error));
    }
    return run(stateRoot, action, signal, options.retryStop, warmPool);
  });
  const store = artifactDirectory(options.artifacts, tarCodec);
  const statuses: StatusCache = new Map();
  const shells: ShellFlights = new Map();
  // A create, a template build or a template import depends on its image, and a create on its template, before
  // its instance, build or manifest is there for drop to see. Jobs on different subjects run at once, so the two sides shut each other out here.
  const using = new Map<PortableArtifactId, number>();
  const dropping = new Set<PortableArtifactId>();
  async function holding<T>(ids: readonly PortableArtifactId[], work: () => Promise<T>): Promise<T> {
    const gone = ids.find((id) => dropping.has(id));
    if (gone !== undefined) throw new JobFailure("artifact-missing", `${gone} is being dropped from this node`);
    for (const id of ids) using.set(id, (using.get(id) ?? 0) + 1);
    try {
      return await work();
    } finally {
      for (const id of ids) using.set(id, using.get(id)! - 1);
    }
  }
  const instanceDir = (pylonId: PylonId) => directory(stateRoot, "instances", pylonId);
  // The controller writes disk.qcow2 only when a stop completes, so without it the VM booted from no disk and nothing was saved.
  const hasCheckpoint = (pylonId: PylonId) => existsSync(instanceFiles(instanceDir(pylonId)).disk);

  async function inspect(pylonId: PylonId, signal?: AbortSignal): Promise<Inspection | null> {
    const name = instanceName(pylonId);
    if (!existsSync(instanceDir(pylonId))) return null;
    return sandbox({ action: "inspect", name }, signal);
  }

  /** A failure to keep them never stops the delete or the removal that asked for it. */
  const keepBootLogs = (pylonId: PylonId, why: string) => {
    const files = instanceFiles(instanceDir(pylonId));
    // A rotation just before leaves the boot's lines in the copy, so that is kept too.
    return keepLogs(stateFiles(stateRoot).keptLogs, pylonId, [`${files.log}.1`, files.log, `${files.serial}.1`, files.serial], why, Date.now())
      .then((dir) => console.log(`kept the logs of ${pylonId} in ${dir}`), (error: unknown) => console.error(`could not keep the logs of ${pylonId}:`, error));
  };

  const settledInstance = (pylonId: PylonId, signal: AbortSignal) => settled(() => inspect(pylonId), ["starting", "unavailable", "stopping"], signal);

  async function readSidecar(pylonId: PylonId): Promise<Sidecar> {
    const sidecar = await readJson(instanceFiles(instanceDir(pylonId)).checkpoint);
    return sidecar === undefined ? { checkpoint: null } : sidecarSchema.parse(sidecar);
  }
  const writeSidecar = (pylonId: PylonId, sidecar: Sidecar) => saveJson(instanceFiles(instanceDir(pylonId)).checkpoint, sidecar);
  /**
   * The harness definitions of control.json that the pylon's boot carried, beside its sidecar, so a pause, and a probe
   * that restarted before the next spawn, know them. The fork removes the file with its instance.
   */
  const harnessesFile = (pylonId: PylonId) => join(instanceDir(pylonId), "nexus-harnesses.json");
  const keptHarnesses = async (pylonId: PylonId) => {
    const kept = await readJson(harnessesFile(pylonId));
    return kept === undefined ? {} : harnessDefinitionsSchema.parse(kept);
  };
  /** The guest of a pylon, whose sessions run by its kept harness definitions. */
  const guestOf = (pylonId: PylonId, run: Sandbox = sandbox): Guest =>
    ({ ...pylonGuest(pylonId, instanceDir(pylonId), run, statuses, shells, options.imageEnv), harnesses: () => keptHarnesses(pylonId) });
  /** The mark as `sidecar` holds it. Clearing it drops the sidecar's sessions, which the relaunch brought back. */
  const sidecarMark = (pylonId: PylonId, sidecar: Sidecar): RelaunchMark => ({
    pending: async () => sidecar.relaunch === true,
    clear: () => writeSidecar(pylonId, { checkpoint: sidecar.checkpoint }),
    lastRecorded: async () => sidecar.sessions ?? null,
  });
  const liveSidecarMark = (pylonId: PylonId): RelaunchMark => ({
    pending: async () => (await readSidecar(pylonId)).relaunch === true,
    clear: async () => writeSidecar(pylonId, { checkpoint: (await readSidecar(pylonId)).checkpoint }),
    lastRecorded: async () => (await readSidecar(pylonId)).sessions ?? null,
  });

  /** A published image only. Gondolin checks the assets themselves when it boots them. */
  function assetsOf(image: ImageId): string {
    const assets = store.path(image);
    if (!existsSync(join(assets, manifestFiles.image))) throw new JobFailure("artifact-missing", `${image} is not in this node's artifact store ${options.artifacts}`);
    return assets;
  }

  /**
   * Everything a boot applies. Built only when a VM is about to boot, because a running VM ignores boot inputs. `first` is a
   * boot of a new disk. `unpacked` is a boot from a disk known to hold the owner's bundle unpacked, which is handed none of
   * its parts: the hook only removes them again.
   */
  async function bootSpec(boot: BootInputs, live: LiveSpec, first: boolean, unpacked = false): Promise<BootSpec> {
    const secrets: BootSpec["secrets"] = {};
    for (const grant of boot.network.secrets) {
      const value = options.secrets.value(grant.name, boot.pylonId, grant.owner);
      if (value === undefined) throw new JobFailure("secret-missing", `secret ${grant.name} is not in this node's secret file`);
      secrets[grant.name] = { hosts: [...grant.hosts], value };
    }
    const ssh = await bootSsh(boot, options.gitSsh);
    return {
      resources: { cpus: boot.resources.cpus, memoryGiB: boot.resources.memoryGiB, ...boot.resources.nestedVirtualization === true ? { nestedVirtualization: true as const } : {} },
      allowedHosts: [...boot.network.allowedHosts],
      secrets,
      ssh,
      files: [...live.overlay, ...unpacked ? [] : await ownerBundleParts(boot, store, first, `this node's artifact store ${options.artifacts}`)],
      ...bootHookSpecs(boot),
      // Carry structured setup/resume into the live runtime via BootSpec while record.json keeps rollback-compatible strings.
      ...boot.source.kind === "resume" ? {} : { setup: diskSetupSpecs({ ...boot, source: boot.source }).commands },
      resume: [...resumeCommandSpecs],
      publicUrls: publicUrls(boot.pylonId, live.previews, options.previewHost),
      hostBridge: stateFiles(options.stateRoot).hostBridge,
      ...githubGuardOf(boot),
    };
  }

  async function create(boot: BootInputs, live: LiveSpec, signal: AbortSignal): Promise<Inspection | null> {
    return holding(requiredArtifacts(boot), async () => {
      const { source } = boot;
      if (source.kind === "resume") throw new JobFailure("artifact-missing", `checkpoint ${source.checkpoint} of ${boot.pylonId} is not on this node`);
      // Keep persisted record.json setup/resume as shell strings for one release so rollbacks to the previous
      // string-only configSchema can still read every instance created under this release.
      const setup = diskSetup({ ...boot, source });
      const disk = source.kind === "template" ? await templates.templateDisk(store, source.template, boot.image) : undefined;
      const config: SandboxConfig = {
        version: 1,
        diskGiB: boot.resources.diskGiB,
        image: assetsOf(boot.image),
        workspace: workspaceDir,
        setup: setup.commands,
        retrySetup: setup.retry,
        resume: [...resumeCommands],
        services: {},
      };
      const spec = await bootSpec(boot, live, true);
      const name = instanceName(boot.pylonId);
      const labels = { [imageLabel]: boot.image };
      // Try claiming a pre-booted air-gapped standby VM for matching HTTPS non-nested template starts.
      if (
        standbyPool !== undefined
        && source.kind === "template"
        && disk !== undefined
        && spec.ssh === null
        && boot.resources.nestedVirtualization !== true
      ) {
        const key = {
          template: source.template,
          image: boot.image,
          cpus: boot.resources.cpus,
          memoryGiB: boot.resources.memoryGiB,
          diskGiB: boot.resources.diskGiB,
        };
        const claimed = await standbyPool.claim(
          key,
          disk,
          assetsOf(boot.image),
          { name, dir: instanceDir(boot.pylonId), config, boot: spec, labels },
          signal,
        );
        if (claimed !== null) return claimed;
      }
      const reply = await sandbox({ action: "create", name, config, ...(disk === undefined ? {} : { disk }), boot: spec, labels }, signal);
      return inspectionSchema.safeParse(reply).data ?? null;
    });
  }

  /**
   * What a pylon running with a startupError fails its job with. In two cases no agent has run on the pylon and
   * nothing on it is the user's, so the instance is removed:
   * - A template boot's setup is only Nexus's checkout (retrySetup), which fails for reasons that pass, such as a
   *   fetch during an outage. When that checkout failed on a disk that has never finished setup, the job's retry
   *   boots from the template again.
   * - A fresh boot's setup failed before the pylon's first checkpoint. The disk records the failed setup, so only a
   *   new instance runs setup again. The failure stays final, and a human retry boots the pylon fresh.
   * Every other failure is final and the instance stays: a service, or a disk that has a checkpoint or finished setup once.
   */
  async function setupFailure(pylonId: PylonId, status: Inspection["status"]): Promise<JobFailure> {
    const startupError = status.startupError ?? "";
    const { config } = await readRecord(instanceDir(pylonId));
    const checkoutFailed = config.retrySetup && status.setupRecorded === false && setupFailed(status);
    const freshFailed = !config.retrySetup && setupFailed(status) && !hasCheckpoint(pylonId);
    // The startupError only points at the controller log, which holds what setup printed, so the log travels with the failure.
    const log = await controllerLogTail(instanceDir(pylonId));
    if (!checkoutFailed && !freshFailed) return new JobFailure("setup-failed", `${pylonId}: ${startupError}`, log);
    const name = instanceName(pylonId);
    await keepBootLogs(pylonId, `removed after its setup failed: ${startupError}`);
    await sandbox({ action: "destroy", kind: "instances", name, confirm: name });
    return setupRemoved(pylonId, checkoutFailed, startupError, log, setupExitCode(status.startupFailures?.find((f) => f.kind === "setup")?.message ?? ""));
  }

  /** CPUs, memory, the allowlist, secrets and SSH remotes apply at every boot. The image and the disk size are fixed at create. */
  async function refuseFixedChanges(boot: BootInputs, instance: Inspection): Promise<void> {
    const created = instance.labels[imageLabel];
    if (created !== boot.image) throw new JobFailure("invalid", `${boot.pylonId} was created from ${created} and cannot boot ${boot.image}: a pylon keeps its image`);
    const { config } = await readRecord(instanceDir(boot.pylonId));
    if (config.diskGiB !== boot.resources.diskGiB) {
      throw new JobFailure("invalid", `${boot.pylonId} has a ${config.diskGiB} GiB disk and cannot boot with ${boot.resources.diskGiB} GiB: a pylon's disk size is fixed when it is created`);
    }
  }

  /** A stopped instance's sessions are in its sidecar, which only list() reads. */
  function vmState(instance: Inspection): Exclude<BackendVm, { vm: "stopped" }> | { vm: "stopped" } {
    const { status } = instance;
    switch (status.state) {
      case "starting": case "standby": case "unavailable": return { vm: "booting" };
      case "running":
        if (status.startupError === undefined) {
          return status.bootedAt === undefined ? { vm: "broken", detail: "the controller reports running with no boot time", cause: "controller" } : { vm: "running", bootedAt: status.bootedAt, ...(status.notAnswering ? { notAnswering: status.notAnswering } : {}) };
        }
        if (failureUnknown(status)) return { vm: "broken", detail: status.startupError, cause: "unknown" };
        if (!setupFailed(status)) return { vm: "broken", detail: status.startupError, cause: "services" };
        // A pause would save the failure onto the completed disk, so one there counts as saved too.
        return { vm: "broken", detail: status.startupError, cause: status.setupRecorded === true || hasCheckpoint(instance.name as PylonId) ? "saved-setup" : "setup" };
      case "stopping": return { vm: "stopping" };
      case "stopped": return { vm: "stopped" };
      case "interrupted": return { vm: "broken", detail: status.recovery ?? "the controller exited without completing a stop", cause: "controller" };
      case "failed": return { vm: "broken", detail: "the controller failed to boot the VM. Read controller.log in the instance directory", cause: "controller" };
      case "prepared": throw new Error(`instance ${instance.name} is a prepared template, which is never a pylon`);
    }
  }

  async function list(): Promise<BackendPylon[]> {
    const instances = await sandbox({ action: "list", kind: "instances" });
    const listed = await Promise.all(instances.map(async (instance): Promise<BackendPylon | null> => {
      const pylonId = instance.name as PylonId;
      const image = instance.labels[imageLabel];
      if (image === undefined) throw new Error(`instance ${pylonId} in ${stateRoot} has no ${imageLabel} label, so this backend did not create it`);
      const state = vmState(instance);
      const [sidecar, record] = await Promise.all([
        readSidecar(pylonId),
        readRecord(instanceDir(pylonId)).catch((err: unknown) => {
          if (existsError(err, "ENOENT")) return null; // destroyed since the list
          throw err;
        }),
      ]);
      if (record === null) return null;
      const up = vmHolds.safeParse(["starting", "unavailable", "running", "stopping"].includes(instance.status.state) ? instance.status.resources : undefined);
      const vm: BackendVm = state.vm === "stopped" ? { vm: "stopped", sessions: sidecar.sessions ?? null }
        : state.vm === "broken" ? { ...state, logTail: await controllerLogTail(instanceDir(pylonId)) } : state;
      return {
        pylonId,
        ...vm,
        checkpoint: vm.vm === "stopped" ? sidecar.pausing ?? sidecar.checkpoint : sidecar.checkpoint,
        image: image as ImageId,
        holds: { cpus: up.data?.cpus ?? 0, memoryGiB: up.data?.memoryGiB ?? 0, diskGiB: record.config.diskGiB },
      };
    }));
    return listed.filter((p) => p !== null);
  }

  const artifacts: ArtifactStore = {
    list: () => store.list(),
    has: async (id) => existsSync(join(store.path(id), manifestFileOf(id))),
    manifest: (id) => store.manifest(id),
    export: (id) => store.export(id),
    // A template is a disk over its image, so its image is held until the template is published, where drop sees it.
    async import(manifest, stream, signal, opts) {
      if (!isTemplateId(manifest.id)) return store.import(manifest, stream, signal, opts);
      const { image } = (manifest as TemplateManifest).key;
      try {
        await holding([image], async () => {
          assetsOf(image);
          await store.import(manifest, stream, signal, opts);
        });
      } finally {
        stream.destroy(); // a copy refused before it was read still holds its connection to the peer
      }
    },
    bytes: async (id) => existsSync(store.path(id)) ? diskBytes(store.path(id)) : null,
    async drop(id) {
      if ((using.get(id) ?? 0) > 0) throw new JobFailure("invalid", `${id} is still needed by a pylon or template that is being created or copied in`);
      dropping.add(id);
      try {
        await standbyPool?.evictForArtifact(id);
        if (!isImageId(id)) return await store.drop(id, []);
        // Pylons and templates are qcow2 overlays on the image's rootfs. A checkpoint is its stopped pylon's disk.
        const held = await Promise.all((await store.list()).filter(isTemplateId).map((t) => store.manifest(t)));
        await store.drop(id, [
          ...(await list()).filter((p) => p.image === id).map((p) => `pylon ${p.pylonId}`),
          ...held.flatMap((t) => t?.key.image === id ? [`template ${t.id}`] : []),
          ...await templates.buildsFrom(sandbox, id),
        ]);
      } finally {
        dropping.delete(id);
      }
    },
  };

  return {
    artifacts,
    list,
    async state(pylonId) {
      // Bounded as list() bounds each inspect. A controller that does not answer in time gets list()'s answer, which
      // falls back to the instance's files.
      const instance = await inspect(pylonId, AbortSignal.timeout(1500)).catch(() => undefined);
      if (instance !== undefined) return instance === null ? "absent" : vmState(instance).vm;
      return (await list()).find((p) => p.pylonId === pylonId)?.vm ?? "absent";
    },
    gitSsh: options.gitSsh !== undefined,
    nestedVirtualization: hostNestsKvm(),
    eventJournal: stateFiles(stateRoot).events,
    hostBridge: pylonVmHostBridge(stateRoot),
    storage: stateRoot,

    /** Each instance's controller, as it published itself. Its VM runs as its child. */
    async processes() {
      const names = await readdir(stateFiles(stateRoot).kind("instances")).catch((err: unknown) => existsError(err, "ENOENT") ? [] : Promise.reject(err));
      // A controller that exits mid-read can answer ESRCH. Health leaves out what it cannot read, as it does a busy sensor.
      const found = await Promise.all(names.map(async (name) => {
        const identity = await readIdentity(instanceFiles(directory(stateRoot, "instances", name)).pid);
        return identity !== null && await alive(identity) ? [{ pylonId: name as PylonId, pid: identity.pid }] : [];
      }).map((controller) => controller.catch(() => [])));
      return found.flat();
    },

    sessionWake(pylonId) {
      instanceName(pylonId);
      return { log: controllerLog(instanceDir(pylonId)), mark: liveSidecarMark(pylonId) };
    },

    async ensureRunning(bootInputs, live, signal) {
      const { pylonId } = bootInputs;
      const name = instanceName(pylonId);
      await sandbox({ action: "finish-retry-stop", name }, signal);
      let booted: Inspection | null = null;
      let justBooted = false;
      let partsSkipped = false;
      for (;;) {
        const instance = booted !== null && !["starting", "unavailable", "stopping"].includes(booted.status.state)
          ? booted
          : await settledInstance(pylonId, signal);
        booted = null;
        if (instance === null) {
          booted = await create(bootInputs, live, signal);
          justBooted = true;
          continue;
        }
        switch (instance.status.state) {
          case "running": {
            if (instance.status.startupError !== undefined) throw await setupFailure(pylonId, instance.status);
            if (bootInputs.harnesses !== undefined) await saveJson(harnessesFile(pylonId), bootInputs.harnesses);
            // A boot just wrote the overlay and started the services with these public URLs. Only an already-running
            // VM gets both again in case they changed, and a changed URL restarts the services it reaches.
            if (!justBooted) {
              await sandbox({ action: "write-files", name, files: live.overlay }, signal);
              await sandbox({ action: "public-urls", name, urls: publicUrls(pylonId, live.previews, options.previewHost) }, signal);
            }
            return;
          }
          // The instance holds the pylon's newest disk whatever the boot source says, so it is started as it is.
          // Its sessions file is on that disk, so the boot is marked for a relaunch, which the probe finishes once
          // the VM is up (or a later spawn finishes if this probe dies first).
          case "stopped": case "interrupted": case "failed": {
            await refuseFixedChanges(bootInputs, instance);
            // setupRecorded says the disk this instance last booted from held its own setup marker, which a boot writes
            // only after every hook, the owner's setup among them, has run, so the disk holds the bundle (fixed for the
            // pylon's life) unpacked. A checkpoint alone does not say so: a template disk is there from the create, and a
            // pause of a boot that failed or died before its hooks keeps a disk they never ran on. Only one wake skips them,
            // so a disk whose copy something inside the pylon removed boots again with its parts, as below.
            const unpacked = !partsSkipped && bootInputs.ownerSetup?.bundle !== undefined && instance.status.setupRecorded === true;
            const [spec, { pausing, ...sidecar }] = await Promise.all([bootSpec(bootInputs, live, false, unpacked), readSidecar(pylonId)]);
            const checkpoint = pausing !== undefined && instance.status.state === "stopped" ? pausing : sidecar.checkpoint;
            await writeSidecar(pylonId, { checkpoint, relaunch: true, ...keptSessions(sidecar.sessions) });
            // Only what this boot appended to the log says why it failed: the log keeps the lines of earlier boots.
            const log = instanceFiles(instanceDir(pylonId)).log;
            const logFrom = unpacked ? await logMark(log) : null;
            let reply: unknown;
            try {
              reply = await sandbox({ action: "start", name, boot: spec }, signal);
            } catch (err) {
              if (logFrom === null || signal.aborted || !(await appendedSince(log, logFrom)).includes(bundlePartsMissing)) throw err;
              await controllerLog(instanceDir(pylonId))(`wake: the disk holds no unpacked copy of bundle ${bootInputs.ownerSetup!.bundle!.id}, so the boot is tried again with its parts`);
              partsSkipped = true;
              continue;
            }
            booted = inspectionSchema.safeParse(reply).data ?? null;
            justBooted = true;
            continue;
          }
          default:
            throw new Error(`instance ${pylonId} is ${instance.status.state}, which ensureRunning cannot start`);
        }
      }
    },

    async ensurePaused(pylonId, checkpoint, signal, retry = false, pause?: PauseSessions) {
      const name = instanceName(pylonId);
      const forPause = async (): Promise<Pick<Inspection, "status"> | null> => {
        if (!retry) return settledInstance(pylonId, signal);
        try {
          return await inspect(pylonId, AbortSignal.any([signal, AbortSignal.timeout(1000)]));
        } catch {
          signal.throwIfAborted();
          return sandbox({ action: "recorded", name });
        }
      };
      await sandbox({ action: "finish-retry-stop", name }, signal);
      for (let instance = await forPause(); instance?.status.state !== "stopped"; instance = await forPause()) {
        if (instance === null) return;
        signal.throwIfAborted();
        // A disk with a failed setup is never saved. Without a completed checkpoint nothing on the pylon is the user's, so the
        // instance is removed and its next boot runs setup again. With one, the planner never pauses it (see retryRefusal).
        if (instance.status.state === "running" && failureUnknown(instance.status)) {
          throw new JobFailure("setup-failed", `${pylonId}: ${instance.status.startupError}. Its controller does not say whether setup failed, and a pause could save a failed setup onto its disk, so it is not paused. Start again from the project`);
        }
        if (instance.status.state === "running" && setupFailed(instance.status)) {
          if (hasCheckpoint(pylonId)) throw new JobFailure("setup-failed", `${pylonId}: ${instance.status.startupError}. A pause would save the failed setup onto its disk, so it is not paused. Start again from the project`);
          await sandbox({ action: "destroy", kind: "instances", name, confirm: name });
          return;
        }
        // A list already here is from an earlier try of this pause, or from before a boot whose sessions never came back,
        // and the disk still holds that record.
        const sidecar = await readSidecar(pylonId);
        // While the guest still runs, so the checkpoint carries the record. A dead controller's disk keeps its last one,
        // and so does a guest whose sessions never came back, which the core would record as none.
        const sessionSignal = retry ? AbortSignal.any([signal, retrySessions()]) : undefined;
        const sessionRun: Sandbox = sessionSignal === undefined ? sandbox : (action) => sandbox(action, sessionSignal);
        const sessions = instance.status.state === "running" && pause !== undefined
          ? await pause.record(guestOf(pylonId, sessionRun), controllerLog(instanceDir(pylonId)), sidecarMark(pylonId, sidecar)) : sidecar.sessions;
        await writeSidecar(pylonId, { ...sidecar, pausing: checkpoint, ...keptSessions(sessions) });
        switch (instance.status.state) {
          // A running VM checkpoints its disk. One whose controller died settles on its last completed checkpoint.
          case "running": case "interrupted": case "failed": case "starting": case "stopping": case "unavailable":
            try {
              if (retry) await controllerLog(instanceDir(pylonId))(`retry: stopping old controller (booted at ${instance.status.bootedAt ?? "unknown"})`);
              if (retry) await sandbox({ action: "retry-stop", name }, signal);
              else await sandbox({ action: "stop", name });
              if (retry) await controllerLog(instanceDir(pylonId))(`retry: stopped old controller (booted at ${instance.status.bootedAt ?? "unknown"})`);
            } catch (err) {
              throw new JobFailure("checkpoint-failed", `${pylonId}: ${(err as Error).message}`);
            }
            break;
          default:
            throw new Error(`instance ${pylonId} is ${instance.status.state}, which ensurePaused cannot stop`);
        }
      }
      const sidecar = await readSidecar(pylonId);
      if (sidecar.checkpoint !== checkpoint || sidecar.pausing !== undefined) await writeSidecar(pylonId, { checkpoint, ...keptSessions(sidecar.sessions) });
    },

    async ensureDeleted(pylonId, signal) {
      const name = instanceName(pylonId);
      await sandbox({ action: "finish-retry-stop", name }, signal);
      // A controller that is starting, stopping or unavailable may never settle, as one whose boot hook never ends does,
      // and destroy refuses a live controller that does not answer. The retry's stop is bounded, so the delete never waits on it.
      // One that answers no inspect would not answer destroy either, whatever it last recorded.
      const instance = await inspect(pylonId, AbortSignal.any([signal, AbortSignal.timeout(1500)])).catch(() => {
        signal.throwIfAborted();
        return "not answering" as const;
      });
      const state = instance === "not answering" ? instance : instance?.status.state ?? null;
      if (state !== null && ["starting", "unavailable", "stopping", "not answering"].includes(state)) {
        await controllerLog(instanceDir(pylonId))(`delete: stopping the controller, which is ${state}`);
        await sandbox({ action: "retry-stop", name }, signal);
      }
      signal.throwIfAborted();
      // A boot that never finished, or failed, is explained only by its logs, which destroy removes with the instance.
      const healthy = state === null || state === "stopped" || (instance !== "not answering" && state === "running" && instance?.status.startupError === undefined);
      if (!healthy) await keepBootLogs(pylonId, `deleted while its controller was ${state}`);
      // Also when absent, because destroy sweeps what an interrupted create or destroy left aside.
      await sandbox({ action: "destroy", kind: "instances", name, confirm: name });
      statuses.delete(pylonId);
    },

    async buildTemplate(template, inputs, signal) {
      const { key, repo, resources } = inputs;
      const remote = sshRemoteOf(repo.url);
      const github = templateGithub(template, inputs, options.secrets);
      await holding([key.image], async () => templates.buildTemplate(stateRoot, sandbox, store, {
        config: { version: 1, diskGiB: resources.diskGiB, image: assetsOf(key.image), workspace: workspaceDir, setup: templateSetup(inputs), retrySetup: false, resume: [], services: {} },
        // No overlay during setup, and no secret but a shared install's GH_TOKEN, whose value the host swaps in, so a template holds neither. No pylon owns the build, so nexus.pylon is blocked like any unlisted host.
        boot: { resources: { cpus: resources.cpus, memoryGiB: resources.memoryGiB }, allowedHosts: [...inputs.allowedHosts], ssh: await gitSshOf(template, remote === null ? [] : [remote], options.gitSsh), files: [], beforeSetupHooks: [], besideSetupHooks: [], setup: templateSetupSpecs(inputs), publicUrls: {}, hostBridge: null, ...github },
        manifest: { id: template, key, commit: repo.commit },
      }, signal));
      // So the first start from the template claims a booted standby, as later ones do, instead of booting cold. A template
      // has no nested virtualization, and only a pylon of an HTTPS repository claims a standby, since an SSH one boots with the node's key.
      if (standbyPool !== undefined && remote === null) {
        const { cpus, memoryGiB, diskGiB } = resources;
        standbyPool.warm({ template, image: key.image, cpus, memoryGiB, diskGiB }, await templates.templateDisk(store, template, key.image), assetsOf(key.image));
      }
    },

    async buildImage(image, recipe, node, signal) {
      if (imageIdOf(recipe) !== image) throw new JobFailure("invalid", `the recipe is image ${imageIdOf(recipe)}, not ${image}`);
      await buildPylonImage(recipe, node, store, signal);
    },

    guest(pylonId): Guest {
      instanceName(pylonId);
      return guestOf(pylonId);
    },

    async updateSecret(secret, only, signal) {
      const limit = () => signal === undefined ? AbortSignal.timeout(secretUpdateMs) : AbortSignal.any([signal, AbortSignal.timeout(secretUpdateMs)]);
      // A controller whose boot did not grant the secret answers that it does not hold it, which is no failure.
      const update = async (name: PylonId, value: string) => {
        try {
          await sandbox({ action: "update-secret", name, secret, value }, limit());
          return [];
        } catch (err) {
          return [{ pylonId: name, reason: (err as Error).message }];
        }
      };
      if (only !== null) {
        // One pylon's update reads that instance alone, as list() would: one with no control socket has no controller, so
        // it is not running, and neither is one whose controller does not answer an inspect within 1.5 s. The value is read
        // after the inspect, so an update that waited on it never sends a value a later update already replaced.
        if (!pylonIdSchema.safeParse(only).success || !existsSync(instanceFiles(instanceDir(only)).socket)) return [];
        const inspectLimit = signal === undefined ? AbortSignal.timeout(1500) : AbortSignal.any([signal, AbortSignal.timeout(1500)]);
        let instance: Inspection | null;
        try {
          instance = await inspect(only, inspectLimit);
        } catch (err) {
          // A caller that gave up is told so, as update() tells it.
          if (signal?.aborted) return [{ pylonId: only, reason: (err as Error).message }];
          instance = null;
        }
        if (instance?.status.state !== "running") return [];
        const value = options.secrets.value(secret, only, true);
        return value === undefined ? [] : update(only, value);
      }
      const instances = await sandbox({ action: "list", kind: "instances" });
      const failures = await Promise.all(instances.filter((instance) => instance.status.state === "running").map(async ({ name }) => {
        const value = options.secrets.value(secret, name as PylonId, false);
        return value === undefined ? [] : update(name as PylonId, value);
      }));
      return failures.flat();
    },

    async close() {
      await standbyPool?.close();
      warmPool?.close();
    },
  };
}
