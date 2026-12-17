/**
 * The Docker test double for VmBackend, after Amp's Docker provider example. A pylon is a container named
 * after its ID running `sleep infinity` under --init. Pause records its sessions, stops it, commits it to a
 * checkpoint image and removes it. Resume runs from that image and relaunches the sessions. Everything it
 * reports comes from Docker labels, so a probe restart loses nothing. Its services run under the pylon VM's
 * supervisor (src/pylon-vm/services.ts) in the probe, on a docker-service-guest.ts guest, which keeps its files in a
 * host directory per pylon. A probe restart forgets their last start failures until the next spawn, which the planner
 * sends after one.
 *
 * A template is a Docker image committed from a build container, and its artifact is that image's
 * `docker save` archive in the artifact store, so templates move between probes as they do between nodes. A
 * template that arrived as an archive is loaded into Docker on its first boot.
 *
 * Each boot runs the pylon boot policy (pylon-boot.ts) in the container as a pylon's controller does: the boot hooks,
 * then the setup of a container made from an image or a template, then the resume of one booted from a disk. A setup
 * that fails removes the container, which holds nothing of the user's. A probe that dies during a setup leaves a
 * container that never finishes it.
 */
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { artifactDirectory, fileCodec, type ArtifactDirectory } from "../image/artifacts.ts";
import { type ArtifactStore, type BackendPylon, type BackendVm, type Guest, type PauseSessions, type PylonLog, type RelaunchMark, type VmBackend } from "./backend.ts";
import { JobFailure } from "../protocol/jobs.ts";
import { bootPolicyLimits, hookFailsBoot } from "../guest-contract.ts";
import { dockerBridgeRunArgs, dockerHostBridge } from "./docker-host-bridge.ts";
import { docker, dockerExec, label, labelFilters } from "./docker-cli.ts";
import { dockerServiceGuest } from "./docker-service-guest.ts";
import { createServiceSupervisors, requireTemplateManifest } from "./guest-services.ts";
import { parseJson } from "../foundation/parse.ts";
import { processStream } from "./process-stream.ts";
import { installFileCommand, shellQuote as q } from "../foundation/shell.ts";
import type { BootInputs, LiveSpec, OverlayFile } from "../protocol/spawn.ts";
import { type BundleId, type CheckpointId, type ImageId, isImageId, isTemplateId, type PortableArtifactId, type PylonId, type TemplateId } from "../foundation/ids.ts";
import { pausedSessionsSchema, type PausedSession } from "../protocol/observations.ts";
import { harnessDefinitionsSchema } from "../protocol/agent-kinds.ts";
import { publicUrls } from "./public-urls.ts";
import { diskBytes } from "../node-base/disk-bytes.ts";
import { sessionsFile, workspaceDir } from "../../images/pylon/nexus-contract.ts";
import { bootHooks, diskSetup, ownerBundleParts, resumeCommands, setupRemoved, templateSetup } from "./pylon-boot.ts";

const encoded = (sessions: readonly PausedSession[] | null) => sessions === null ? "" : Buffer.from(JSON.stringify(sessions)).toString("base64url");
const decoded = (labels: Record<string, string>): readonly PausedSession[] | null => {
  const sessions = labels[label.sessions] ?? "";
  return sessions === "" ? null : parseJson(pausedSessionsSchema, Buffer.from(sessions, "base64url").toString("utf8"), `label ${label.sessions}`);
};
/** The harness definitions of control.json that the pylon's boot carried, which its container and every checkpoint of it keep. */
const harnessesLabel = "nexus.harnesses";
const savedImage = "image.tar";
const setupLimitText = `passed its ${bootPolicyLimits.setupMs / 60_000}-minute limit`;
const nexusApiProfile = "/etc/profile.d/nexus-api.sh";

/** Runs each resume command in turn, and prints its outcome as a pylon's controller logs it. */
const resumeScript = 'for c in "$@"; do sh -lc "$c" || { echo "resume: exited $?"; exit; }; done; echo "resume: exited 0"';
/**
 * Starts resumeScript ($0, with its commands) in the background, its output in the container log, and waits up to
 * bootPolicyLimits.resumeWaitMs for it, as a pylon's controller does before the services start. A resume that runs longer goes on.
 */
const startResume = `sh -c "$0" sh "$@" >/proc/1/fd/1 2>&1 & pid=$!; i=0; while [ $i -lt ${Math.ceil(bootPolicyLimits.resumeWaitMs / 100)} ] && kill -0 $pid 2>/dev/null && [ "$(cut -d ' ' -f 3 /proc/$pid/stat 2>/dev/null)" != Z ]; do sleep 0.1; i=$((i + 1)); done`;

/**
 * `command` in a login shell as root, as a pylon's controller runs it. Past `limitMs` the container's `timeout` stops its
 * process group, as the controller's watchdog does, since killing the docker CLI would leave it running.
 */
const asRoot = (command: string, limitMs: number) => ["timeout", "-k", "2", String(Math.max(1, Math.ceil(limitMs / 1000))), "sh", "-lc", command];

/** Runs each command as the pylon's controller does, from the workspace, until one fails. */
async function runSetup(container: string, commands: readonly string[]): Promise<{ exitCode: number | null; output: string }> {
  const deadline = Date.now() + bootPolicyLimits.setupMs;
  let output = "";
  for (const command of commands) {
    const left = deadline - Date.now();
    if (left <= 0) return { exitCode: null, output };
    const step = await dockerExec(container, asRoot(command, left), { cwd: workspaceDir, timeoutMs: left + bootPolicyLimits.dockerExecGraceMs });
    output += step.output;
    if (step.exitCode !== 0) return { exitCode: step.exitCode, output };
  }
  return { exitCode: 0, output };
}

export interface DockerBackendOptions {
  /**
   * The local Docker image that stands in for each Nexus image. The backend never pulls. An image needs python3 and a
   * `user`, who owns its home files and runs its services, as in a pylon.
   */
  images: Readonly<Record<ImageId, string>>;
  /** Put on every container and checkpoint image this backend creates, and required of everything it lists or removes. */
  labels?: Readonly<Record<string, string>>;
  /** The host previews are published on, which each previewed service's PUBLIC_URL names. */
  previewHost?: string;
  /** The artifact store for templates and bundles. Omitted: the backend builds, boots and holds no templates, and boots no pylon whose owner has a bundle. */
  artifacts?: string;
  /** Gives each new container a NEXUS_API that dockerHostBridge(port) answers. Omitted: containers have no NEXUS_API. */
  hostBridgePort?: number;
  /** Tests only. How long each boot hook exec may run before timing out. */
  hookTimeoutMs?: number;
}

interface ContainerInfo {
  Id: string;
  State: { Status: string; StartedAt: string; ExitCode: number };
  Config: { Labels: Record<string, string> | null };
}
interface ImageInfo {
  Id: string;
  Created: string;
  Config: { Labels: Record<string, string> | null };
}

export function createDockerBackend(options: DockerBackendOptions): VmBackend {
  const scope = Object.entries(options.labels ?? {});
  const scopeFilters = labelFilters(options.labels ?? {});

  /** Inspects each ID. One removed since it was listed is absent now, so it is left out. */
  async function inspect<T>(kind: "container" | "image", ids: readonly string[], signal?: AbortSignal): Promise<T[]> {
    const found: (T | null)[] = await Promise.all(ids.map(async (id) => {
      try {
        return (JSON.parse(await docker([kind, "inspect", id], { signal })) as T[])[0] ?? null;
      } catch (err) {
        if (/No such (container|image|object)/i.test((err as Error).message)) return null;
        throw err;
      }
    }));
    return found.filter((x): x is T => x !== null);
  }

  async function containers(pylonId: PylonId | null, signal?: AbortSignal): Promise<ContainerInfo[]> {
    const ids = await docker(["ps", "-a", "-q", "--no-trunc", "--filter", `label=${pylonId === null ? label.pylon : `${label.pylon}=${pylonId}`}`, ...scopeFilters], { signal });
    return inspect<ContainerInfo>("container", ids === "" ? [] : ids.split("\n"), signal);
  }

  async function container(pylonId: PylonId, signal?: AbortSignal): Promise<ContainerInfo | null> {
    const found = await containers(pylonId, signal);
    if (found.length > 1) throw new Error(`${found.length} containers carry ${label.pylon}=${pylonId}`);
    return found[0] ?? null;
  }

  /** Newest first. */
  async function checkpointImages(pylonId: PylonId | null, signal?: AbortSignal): Promise<ImageInfo[]> {
    const pylonFilter = pylonId === null ? [] : ["--filter", `label=${label.pylon}=${pylonId}`];
    const ids = await docker(["images", "-q", "--no-trunc", "--filter", `label=${label.checkpoint}`, ...pylonFilter, ...scopeFilters], { signal });
    const unique = [...new Set(ids === "" ? [] : ids.split("\n"))];
    const images = await inspect<ImageInfo>("image", unique, signal);
    return images.sort((a, b) => Date.parse(b.Created) - Date.parse(a.Created));
  }

  async function imagePresent(ref: string, signal?: AbortSignal): Promise<boolean> {
    return (await docker(["images", "-q", "--filter", `reference=${ref}`], { signal })) !== "";
  }

  /**
   * Pylons whose container this backend started and whose boot, the overlay, hooks and setup, has not finished. Docker
   * calls such a container running, but a pylon-vm reports booting until its boot is done, and work sent before then
   * finds no checkout. Kept in memory: a probe that dies mid-boot leaves a container that lists as running.
   */
  const booting = new Set<PylonId>();
  const stateOf = (pylonId: PylonId, c: ContainerInfo): BackendVm => {
    const state = containerState(c);
    return state.vm === "running" && booting.has(pylonId) ? { vm: "booting" } : state;
  };
  async function booted<T>(pylonId: PylonId, boot: () => Promise<T>): Promise<T> {
    booting.add(pylonId);
    try {
      return await boot();
    } finally {
      booting.delete(pylonId);
    }
  }

  const services = createServiceSupervisors("nexus-docker-services", dockerServiceGuest);
  const checkpointRef = (pylonId: PylonId, checkpoint: CheckpointId) => `nexus-checkpoint/${pylonId}:${checkpoint}`;

  /** The container's own log, `docker logs`, by way of the init process's stdout. Through stdin, so a setup's output fits. */
  const containerLog = (pylonId: PylonId): PylonLog => async (line) => {
    await docker(["exec", "--interactive", pylonId, "sh", "-c", "cat > /proc/1/fd/1"], { input: `${line}\n` });
  };

  /**
   * Set on a disk whose sessions are to be relaunched, and cleared once they are. It is on the disk, so a
   * probe that dies before the relaunch finishes leaves it for the next spawn.
   */
  const relaunchMark = "/var/lib/nexus/relaunch";
  const markRelaunch = (pylonId: PylonId) => docker(["exec", pylonId, "sh", "-c", 'mkdir -p "${1%/*}" && touch "$1"', "sh", relaunchMark]);
  /** The last record is the sessions label of the checkpoint the container booted from, which it carries. */
  const containerMark = (pylonId: PylonId): RelaunchMark => ({
    pending: async () => await docker(["exec", pylonId, "sh", "-c", 'test -e "$1" && echo marked || true', "sh", relaunchMark]) === "marked",
    clear: async () => { await docker(["exec", pylonId, "rm", "-f", relaunchMark]); },
    async lastRecorded() {
      const found = await container(pylonId);
      return found === null ? null : decoded(labelsOf(found));
    },
  });

  /** The sessions a stopped container's sessions file holds, by way of a host copy. None when it has no file. */
  async function stoppedSessions(id: string, signal: AbortSignal, parseFile: (content: string) => readonly PausedSession[]): Promise<readonly PausedSession[]> {
    const dir = await mkdtemp(join(tmpdir(), "nexus-sessions-"));
    try {
      await docker(["cp", `${id}:${sessionsFile}`, dir], { signal });
      return parseFile(await readFile(join(dir, basename(sessionsFile)), "utf8"));
    } catch (err) {
      if (/Could not find the file/.test((err as Error).message)) return [];
      throw err;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** A container made now from its image or its template, one booted from a disk it had, or one already running. */
  type Booted = "created" | "disk" | "running";

  /** `parts` are the owner's bundle's, which a boot writes before its hooks. */
  async function afterBoot(boot: BootInputs, live: LiveSpec, booted: Booted, parts: readonly OverlayFile[] = []): Promise<void> {
    const { pylonId, source } = boot;
    const log = containerLog(pylonId);
    // A checkpoint carries the mark from its pause. A container stopped some other way gets it here.
    if (booted === "disk") await markRelaunch(pylonId);
    if (booted !== "running") await dockerExec(pylonId, ["mkdir", "-p", workspaceDir]);
    // Before the services and sessions start, as in a pylon, so both read this spawn's files.
    await guest(pylonId).writeFiles(live.overlay);
    if (booted !== "running") {
      // Login shells, which the boot policy and the services run in, start from a clean env, without the container's.
      if (options.hostBridgePort !== undefined) await dockerExec(pylonId, ["sh", "-c", `printf 'export NEXUS_API=%s\\n' "$NEXUS_API" > ${nexusApiProfile}`]);
      await guest(pylonId).writeFiles(parts);
      const hooks = bootHooks(boot);
      const hookLimitMs = bootPolicyLimits.hookMs;
      const hookTimeoutMs = options.hookTimeoutMs ?? hookLimitMs + bootPolicyLimits.dockerExecGraceMs;
      for (let i = 0; i < hooks.length; i++) {
        const { exitCode, output } = await dockerExec(pylonId, asRoot(hooks[i]!, hookLimitMs), { cwd: "/", timeoutMs: hookTimeoutMs });
        if (output !== "") await log(output.trimEnd());
        // Match the VM's runHooks/runToEnd: fail the boot when the outer watchdog expires without a guest exit
        // (exitCode === null), and log and continue on any other nonzero exit (including in-guest timeout's 124).
        if (exitCode === null) throw new JobFailure("backend", `Boot hook ${i + 1} of ${hooks.length} did not finish within ${hookTimeoutMs / 1000} s, so the boot failed`);
        if (exitCode === hookFailsBoot) throw new JobFailure("backend", output.trimEnd().split("\n").at(-1) || "a boot hook failed the boot");
        if (exitCode !== 0) await log(`Boot hook exited ${exitCode}`);
      }
    }
    if (booted === "created" && source.kind !== "resume") {
      const setup = diskSetup({ ...boot, source });
      const { exitCode, output } = await runSetup(pylonId, setup.commands);
      if (exitCode !== 0) {
        throw setupRemoved(pylonId, setup.retry, `Setup ${exitCode === null ? setupLimitText : `exited ${exitCode}`}`, output.slice(-4096), exitCode ?? undefined);
      }
      if (output !== "") await log(output.trimEnd());
    }
    if (booted === "disk" || booted === "created" && source.kind === "template") {
      await dockerExec(pylonId, ["sh", "-c", startResume, resumeScript, ...resumeCommands], { cwd: workspaceDir, timeoutMs: 30_000 });
    }
    await services.supervise(pylonId, publicUrls(pylonId, live.previews, options.previewHost), booted !== "running");
  }

  function guest(pylonId: PylonId): Guest {
    return {
      // As root, unlike a pylon's.
      async exec(argv, { cwd, timeoutMs }) {
        // docker exec reports a missing or stopped container as an ordinary exit code 1.
        const existing = await container(pylonId, AbortSignal.timeout(timeoutMs));
        if (existing?.State.Status !== "running") throw new Error(`${pylonId} is not running`);
        return { ...await dockerExec(pylonId, argv, { cwd, timeoutMs }), truncated: false };
      },
      async stream(argv, log, signal) {
        const existing = await container(pylonId, AbortSignal.any([AbortSignal.timeout(30_000), ...signal === undefined ? [] : [signal]]));
        if (existing?.State.Status !== "running") throw new Error(`${pylonId} is not running`);
        signal?.throwIfAborted();
        return processStream("docker", ["exec", "--interactive", pylonId, ...argv], log);
      },
      /** Each file through stdin. Missing parents are made as the file's owner, as in a pylon. */
      async writeFiles(files) {
        for (const file of files) {
          // Outside the file's directory, which the install makes.
          const staged = `/tmp/nexus-write-${randomUUID()}`;
          await docker(["exec", "--interactive", pylonId, "sh", "-c", `cat > ${q(staged)} && ${installFileCommand(file.path, file.owner, file.mode, staged)} && rm -f ${q(staged)}`], { input: file.content });
        }
      },
      async harnesses() {
        const found = await container(pylonId);
        const kept = found === null ? undefined : labelsOf(found)[harnessesLabel];
        return kept === undefined ? {} : parseJson(harnessDefinitionsSchema, Buffer.from(kept, "base64url").toString("utf8"), `label ${harnessesLabel}`);
      },
      ...services.guestOps(pylonId),
    };
  }

  const templateRef = (template: TemplateId) => `nexus-template:${template}`;
  const labelsOf = (info: { Config: { Labels: Record<string, string> | null } }) => info.Config.Labels ?? {};

  const store: ArtifactDirectory | null = options.artifacts === undefined ? null : artifactDirectory(options.artifacts, fileCodec(savedImage));
  function artifactsStore(): ArtifactDirectory {
    if (store === null) throw new JobFailure("invalid", "this Docker backend has no artifact store, so it has no templates or bundles");
    return store;
  }
  /** Docker images stand in for Nexus images and are configured per node, so only templates and bundles move and go. */
  function stored(id: PortableArtifactId): TemplateId | BundleId {
    if (isImageId(id)) throw new JobFailure("invalid", `the Docker backend's images are configured Docker images, so ${id} is neither copied nor dropped`);
    return id;
  }

  async function imageRef(image: ImageId, signal?: AbortSignal): Promise<string> {
    const ref = options.images[image];
    if (ref === undefined) throw new JobFailure("artifact-missing", `no Docker image stands in for ${image}`);
    if (!await imagePresent(ref, signal)) throw new JobFailure("artifact-missing", `Docker image ${ref} for ${image} is not on this node`);
    return ref;
  }

  /** A template that arrived as an archive is loaded on its first boot. */
  async function templateImage(template: TemplateId, image: ImageId, signal: AbortSignal): Promise<string> {
    await requireTemplateManifest(artifactsStore(), template, image, "was built on");
    const ref = templateRef(template);
    if (!await imagePresent(ref, signal)) await docker(["load", "--input", join(artifactsStore().path(template), savedImage)], { signal });
    return ref;
  }

  async function removeContainer(name: string): Promise<void> {
    const ids = await docker(["ps", "-a", "-q", "--filter", `name=^${name}$`]);
    if (ids !== "") await docker(["rm", "--force", ...ids.split("\n")]);
  }

  const artifacts: ArtifactStore = {
    async list() {
      const images = await Promise.all(Object.entries(options.images).map(async ([id, ref]) => await imagePresent(ref) ? id as ImageId : null));
      return [...images.filter((id): id is ImageId => id !== null), ...await store?.list() ?? []];
    },
    async has(id) {
      if (isImageId(id)) return options.images[id] !== undefined && await imagePresent(options.images[id]);
      return store !== null && await store.manifest(id) !== null;
    },
    manifest: (id) => artifactsStore().manifest(stored(id)),
    export: (id) => artifactsStore().export(stored(id)),
    import(manifest, stream, signal, opts) {
      stored(manifest.id);
      return artifactsStore().import(manifest, stream, signal, opts);
    },
    bytes: async (id) => store !== null && !isImageId(id) && existsSync(store.path(id)) ? diskBytes(store.path(id)) : null,
    // Pylons booted from the template keep its layers, so nothing on the node depends on its tag.
    async drop(id) {
      const kept = stored(id);
      await artifactsStore().drop(kept, []);
      if (isTemplateId(kept) && await imagePresent(templateRef(kept))) await docker(["rmi", "--force", templateRef(kept)]);
    },
  };

  return {
    artifacts,
    gitSsh: false,
    nestedVirtualization: false,
    eventJournal: null,
    // Each container's NEXUS_API names the port, so only a backend given a fixed one answers it.
    hostBridge: options.hostBridgePort === undefined ? null : dockerHostBridge(options.hostBridgePort, options.labels),
    // Docker keeps the containers' disks, and Docker Desktop runs their processes in its VM, where the probe cannot read them.
    storage: null,
    async processes() { return null; },

    sessionWake(pylonId) {
      return { log: containerLog(pylonId), mark: containerMark(pylonId) };
    },

    async ensureRunning(boot, live, signal) {
      const existing = await container(boot.pylonId, signal);
      if (existing?.State.Status === "running") return afterBoot(boot, live, "running");
      const where = store === null ? "this Docker backend, which has no artifact store" : `this node's artifact store ${options.artifacts}`;
      // A container that exists holds the newest disk, newer than any checkpoint, so it is started as it is.
      if (existing !== null) {
        const parts = await ownerBundleParts(boot, store, false, where);
        return booted(boot.pylonId, async () => {
          await docker(["start", existing.Id], { signal });
          await afterBoot(boot, live, "disk", parts);
        });
      }
      // Before the container exists, so a first boot on a node without the owner's bundle leaves nothing.
      const parts = await ownerBundleParts(boot, store, boot.source.kind !== "resume", where);
      let from: string;
      let bootedFrom: CheckpointId | null = null;
      switch (boot.source.kind) {
        case "resume": {
          from = checkpointRef(boot.pylonId, boot.source.checkpoint);
          bootedFrom = boot.source.checkpoint;
          if (!await imagePresent(from, signal)) throw new JobFailure("artifact-missing", `checkpoint ${boot.source.checkpoint} of ${boot.pylonId} is not on this node`);
          break;
        }
        case "fresh":
          from = await imageRef(boot.image, signal);
          break;
        case "template":
          from = await templateImage(boot.source.template, boot.image, signal);
          break;
      }
      await booted(boot.pylonId, async () => {
        // A pylon VM's root may read every process, as a handback's sweep of a session's processes must. Docker's
        // root lacks CAP_SYS_PTRACE, so it cannot read the environment of one that turned off its core dumps, as
        // herdr-core does.
        await docker([
          "run", "--detach", "--init", "--cap-add", "SYS_PTRACE", "--pull", "never", "--name", boot.pylonId,
          "--label", `${label.pylon}=${boot.pylonId}`,
          "--label", `${label.image}=${boot.image}`,
          "--label", `${label.bootedFrom}=${bootedFrom ?? ""}`,
          ...boot.harnesses === undefined ? [] : ["--label", `${harnessesLabel}=${Buffer.from(JSON.stringify(boot.harnesses)).toString("base64url")}`],
          ...scope.flatMap(([k, v]) => ["--label", `${k}=${v}`]),
          ...(options.hostBridgePort === undefined ? [] : dockerBridgeRunArgs(options.hostBridgePort)),
          from, "sleep", "infinity",
        ], { signal });
        try {
          await afterBoot(boot, live, bootedFrom === null ? "created" : "disk", parts);
        } catch (err) {
          await removeContainer(boot.pylonId);
          throw err;
        }
      });
    },

    async ensurePaused(pylonId, checkpoint, signal, _retry, pause: PauseSessions) {
      const existing = await container(pylonId, signal);
      // No container: only checkpoints remain, or nothing does. Both are already paused.
      if (existing === null) return;
      let sessions: string;
      if (existing.State.Status !== "running") {
        // Such as a pause that died after its stop: the file on the disk is what the wake relaunches.
        sessions = encoded(await stoppedSessions(existing.Id, signal, pause.fromStoppedFile));
      } else {
        sessions = encoded(await pause.record(guest(pylonId), containerLog(pylonId), containerMark(pylonId)));
        // On the disk, so the checkpoint carries it to the wake.
        await markRelaunch(pylonId);
      }
      await docker(["stop", existing.Id], { signal });
      // Set either way, because a container booted from a checkpoint carries that checkpoint's labels.
      const labels = { ...labelsOf(existing), [label.checkpoint]: checkpoint, [label.sessions]: sessions };
      await docker([
        "commit",
        ...Object.entries(labels).flatMap(([k, v]) => ["--change", `LABEL ${k}="${v}"`]),
        existing.Id, checkpointRef(pylonId, checkpoint),
      ], { signal });
      await docker(["rm", existing.Id], { signal });
      // Only now, because snapshots read the services of a container for as long as it runs.
      await services.forget(pylonId);
    },

    async ensureDeleted(pylonId, signal) {
      await services.delete(pylonId);
      const existing = await container(pylonId, signal);
      if (existing !== null) await docker(["rm", "--force", existing.Id], { signal });
      // Newest first, one at a time, because removing a checkpoint can also remove the untagged parent it was committed on.
      for (let images = await checkpointImages(pylonId, signal); images.length > 0; images = await checkpointImages(pylonId, signal)) {
        await docker(["rmi", "--force", images[0]!.Id], { signal });
      }
    },

    async list() {
      const [running, checkpoints] = await Promise.all([containers(null), checkpointImages(null)]);
      const pylons = new Map<PylonId, BackendPylon>();
      for (const c of running) {
        const labels = labelsOf(c);
        const pylonId = labels[label.pylon] as PylonId;
        pylons.set(pylonId, {
          pylonId,
          ...stateOf(pylonId, c),
          checkpoint: (labels[label.bootedFrom] || null) as CheckpointId | null,
          image: labels[label.image] as ImageId,
        });
      }
      for (const img of checkpoints) {
        const labels = labelsOf(img);
        const pylonId = labels[label.pylon] as PylonId;
        if (pylons.has(pylonId)) continue;
        pylons.set(pylonId, { pylonId, vm: "stopped", checkpoint: labels[label.checkpoint] as CheckpointId, image: labels[label.image] as ImageId, sessions: decoded(labels) });
      }
      return [...pylons.values()];
    },

    async state(pylonId) {
      const found = await container(pylonId);
      if (found !== null) return stateOf(pylonId, found).vm;
      // A completed pause removes the container and leaves its checkpoint, as list() reports.
      return (await checkpointImages(pylonId)).length > 0 ? "stopped" : "absent";
    },

    async buildTemplate(template, inputs, signal) {
      const store = artifactsStore();
      if (await store.manifest(template) !== null) return;
      const from = await imageRef(inputs.key.image, signal);
      const build = `nexus-build-${template}`;
      // What an earlier, interrupted build left is started over.
      await removeContainer(build);
      await docker(["run", "--detach", "--init", "--pull", "never", "--name", build, "--label", `${label.templateBuild}=${template}`, ...scope.flatMap(([k, v]) => ["--label", `${k}=${v}`]), from, "sleep", "infinity"], { signal });
      try {
        await dockerExec(build, ["mkdir", "-p", workspaceDir]);
        const setup = await runSetup(build, templateSetup(inputs));
        if (setup.exitCode !== 0) throw new JobFailure("setup-failed", `the setup of template ${template} ${setup.exitCode === null ? setupLimitText : `exited ${setup.exitCode}`}`, setup.output.slice(-4096));
        await docker(["stop", build], { signal });
        await docker(["commit", build, templateRef(template)], { signal });
      } finally {
        await removeContainer(build);
      }
      await store.publish(template, async (dir) => {
        await docker(["save", "--output", join(dir, savedImage), templateRef(template)], { signal });
        return { key: inputs.key, commit: inputs.repo.commit, builtAt: new Date().toISOString() };
      }, signal);
    },
    buildImage(image) { return Promise.reject(new JobFailure("invalid", `the Docker backend uses configured Docker images and builds none, so it cannot build ${image}`)); },
    guest,
    // Its containers get no secrets, so none holds one to update.
    async updateSecret() { return []; },
  };
}

/**
 * A container that is not running was stopped by something other than a completed pause, which would have
 * removed it: a probe that died mid-pause or mid-boot, or a Docker restart. It reports as broken, so a desired
 * pause finishes the job and a desired run waits for a human, as for a VM the backend saw fail.
 */
function containerState(c: ContainerInfo): BackendVm {
  switch (c.State.Status) {
    case "running": return { vm: "running", bootedAt: c.State.StartedAt };
    case "restarting": return { vm: "booting" };
    case "removing": return { vm: "deleting" };
    default: return { vm: "broken", detail: `container is ${c.State.Status} (exit code ${c.State.ExitCode}) outside a completed pause`, cause: "controller" };
  }
}
