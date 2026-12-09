/** The probe's job runner, with each job kind's hooks, and command runner: they turn protocol jobs and commands into VmBackend and session calls. */
import { isPortableArtifactId, type NodeName, type PortableArtifactId, type PylonId } from "../foundation/ids.ts";
import { JobFailure, type InitialSession, type Job } from "../protocol/jobs.ts";
import type { CommandResult, InterruptWorkerOutcome, PylonCommand } from "../protocol/commands.ts";
import { isHarness, withBuiltIns, type HarnessId } from "../protocol/harnesses.ts";
import type { ArtifactCopy } from "../protocol/artifacts.ts";
import { type PreviewAssignment } from "../protocol/spawn.ts";
import type { ServiceName } from "../services-file.ts";
import { closeSession, dropFailedSession, interruptClaude, LaunchStalled, openSession, pausedSessionsIn, sendToClaude } from "./guest/sessions.ts";
import { acpDriver } from "./guest/acp-driver.ts";
import { createClaudeSessionLocks, pauseSessions, relaunchAfterWake, type ClaudeSessionLocks } from "./guest/session-wake.ts";
import { type Guest, type PauseSessions, type SecretSource, type VmBackend } from "../backends/backend.ts";
import { refuseShortDisk } from "../disk-space.ts";
import { checkoutDir } from "../../images/pylon/nexus-contract.ts";
import type { PylonStates } from "./pylon-facts.ts";

/** Linking or unlinking a pylon's port together with its preview route, so no snapshot read overlaps either. */
export interface PortLinks {
  link(pylonId: PylonId, port: number, title?: string): Promise<ServiceName>;
  /** The guest's refusal, or null once the port is unlinked and its route withdrawn. */
  unlink(pylonId: PylonId, port: number): Promise<string | null>;
}

/** Tracks prompted Claude launches kicked off by `spawn.initialSession` so the follow-up `open-session` command joins them. */
export interface InitialLaunches {
  /** Starts the prompted launch under the Claude session lock without blocking `spawn`. */
  start(pylonId: PylonId, session: InitialSession): void;
  /** Claims the in-flight initial launch for `(pylonId, resume)`, if one is running. */
  claim(pylonId: PylonId, resume: string): Promise<Extract<CommandResult, { kind: "open-session" }>> | undefined;
}

/** Probe-owned session pause hooks passed to VmBackend.ensurePaused. */
export const probePauseSessions: PauseSessions = {
  record: pauseSessions,
  fromStoppedFile: pausedSessionsIn,
};

export function createInitialLaunches(
  backend: Pick<VmBackend, "guest">,
  publishSnapshot: () => void,
  sessionLocks: ClaudeSessionLocks = createClaudeSessionLocks(),
): InitialLaunches {
  const inFlight = new Map<string, { claimed: boolean; promise: Promise<Extract<CommandResult, { kind: "open-session" }>> }>();
  return {
    start(pylonId, session) {
      const key = `${pylonId}:${session.resume}`;
      if (inFlight.has(key)) return;
      const entry = { claimed: false, promise: null as unknown as Promise<Extract<CommandResult, { kind: "open-session" }>> };
      const promise = sessionLocks(pylonId)([session.resume], () => openSessionCommand(backend.guest(pylonId), session))
        .finally(() => { if (inFlight.get(key) === entry) inFlight.delete(key); });
      entry.promise = promise;
      inFlight.set(key, entry);
      void promise.then(() => { if (!entry.claimed) publishSnapshot(); }, () => undefined);
    },
    claim(pylonId, resume) {
      const key = `${pylonId}:${resume}`;
      const entry = inFlight.get(key);
      if (entry === undefined) return undefined;
      entry.claimed = true;
      inFlight.delete(key);
      return entry.promise;
    },
  };
}

export interface ProbeDeps {
  node: NodeName;
  backend: VmBackend;
  secrets: SecretSource;
  serve: TailscaleServe;
  ports: PortLinks;
  initialLaunches?: InitialLaunches;
  /** Per-probe Claude session lock table, shared by job wakes, initial launches and pylon commands. */
  sessionLocks?: ClaudeSessionLocks;
  /** GET /v1/artifacts/{id} on the peer probe. The stream is unverified until ArtifactStore.import checks it. */
  fetchPeer(from: NodeName, artifact: PortableArtifactId, sha256: string, signal: AbortSignal): Promise<ArtifactCopy>;
  /** Keeps a drop request in flight from deleting the artifact, and waits for a delete of it already running. */
  hold(artifact: PortableArtifactId): Promise<void>;
}

/** Owns `tailscale serve --bg --https=<port>` entries. One gateway port on loopback routes by the Host header's port. */
export interface TailscaleServe {
  /** Publish exactly these for this pylon and remove its others, then GET each until it answers (S4: the first TLS request can hang). */
  converge(pylonId: PylonId, previews: readonly PreviewAssignment[], signal: AbortSignal): Promise<void>;
  /** Stops routing the service's https port now, so it answers 404 until a converge removes its serve entry. */
  withdraw(pylonId: PylonId, service: ServiceName): Promise<void>;
}

/**
 * One switch, and no other logic: what a job changes in the probe's memory is its kind's jobHooks entry. Backend
 * errors become JobFailure with the closest code, and deadline aborts "deadline".
 */
export async function runJob(job: Job, deps: ProbeDeps, signal: AbortSignal): Promise<void> {
  try {
    switch (job.kind) {
      case "spawn":
        for (const grant of job.boot.network.secrets) {
          if (deps.secrets.value(grant.name, job.pylonId, grant.owner) === undefined) throw new JobFailure("secret-missing", `secret ${grant.name} is not in this node's secret file`);
        }
        // A pylon that is up already holds its overlay.
        if (deps.backend.storage !== null && ["absent", "stopped"].includes(await deps.backend.state(job.pylonId))) await refuseShortDisk(deps.backend.storage, job.boot.resources.diskGiB);
        await deps.backend.ensureRunning(job.boot, job.live, signal);
        if (job.relaunch !== false && deps.backend.sessionWake !== undefined) {
          const { log, mark } = deps.backend.sessionWake(job.pylonId);
          if (await mark.pending()) {
            const locks = deps.sessionLocks ?? createClaudeSessionLocks();
            await relaunchAfterWake(job.pylonId, deps.backend.guest(job.pylonId), log, locks(job.pylonId));
            await mark.clear();
          }
        }
        if (job.initialSession !== undefined && !signal.aborted) deps.initialLaunches?.start(job.pylonId, job.initialSession);
        await deps.serve.converge(job.pylonId, job.live.previews, signal);
        return;
      case "pause":
        // Previews stay published, so a hit on a paused pylon reaches the gateway, which reports it and shows a waking page.
        await deps.backend.ensurePaused(job.pylonId, job.checkpoint, signal, job.retry, probePauseSessions);
        return;
      case "delete":
        await deps.serve.converge(job.pylonId, [], signal);
        await deps.backend.ensureDeleted(job.pylonId, signal);
        return;
      case "build-image":
        await deps.backend.buildImage(job.image, job.recipe, deps.node, signal);
        return;
      case "build-template":
        await deps.backend.buildTemplate(job.template, job.inputs, signal);
        return;
      case "fetch-artifact": {
        const artifact = job.artifact;
        if (!isPortableArtifactId(artifact)) throw new JobFailure("invalid", `${artifact} is a checkpoint, and a checkpoint never leaves its node`);
        await deps.hold(artifact);
        const held = await deps.backend.artifacts.manifest(artifact);
        if (held !== null) {
          // A template this node built names no sha256 until an export hashes it, so it is exported for that alone.
          const sha256 = held.sha256 ?? await deps.backend.artifacts.export(artifact).then(({ manifest, stream }) => { stream.destroy(); return manifest.sha256; });
          if (sha256 !== job.sha256) throw new JobFailure("invalid", `this node holds ${artifact} with sha256 ${sha256}, and the job asks for ${job.sha256}`);
          return;
        }
        const copy = await deps.fetchPeer(job.from, artifact, job.sha256, signal);
        if ("refused" in copy) throw new JobFailure("invalid", `${job.from} refuses the copy: ${copy.refused}`);
        if (copy.manifest.id !== artifact || copy.manifest.sha256 !== job.sha256) {
          copy.stream.destroy();
          throw new JobFailure("invalid", `${job.from} offers ${copy.manifest.id} with sha256 ${copy.manifest.sha256}, and the job asks for ${artifact} with ${job.sha256}`);
        }
        await deps.backend.artifacts.import(copy.manifest, copy.stream, signal);
        return;
      }
      case "drop-artifact":
        await deps.backend.artifacts.drop(job.artifact);
        return;
    }
  } catch (err) {
    if (err instanceof JobFailure) throw err;
    if (signal.aborted && signal.reason instanceof DOMException && signal.reason.name === "TimeoutError") {
      throw new JobFailure("deadline", `${job.kind} passed its deadline`);
    }
    throw new JobFailure("backend", err instanceof Error ? err.message : String(err));
  }
}

/** What a successful job changes beyond the backend, besides the snapshot the probe then publishes. */
export interface JobEffects {
  pylons: PylonStates;
  /** The pylon API's published previews changed. */
  republished(): void;
  /** The pylon no longer needs the wake the node's last shutdown marked it for. */
  forgetShutdown(pylonId: PylonId): void;
}

type JobKind = Job["kind"];

/** What the probe does around runJob for one kind of job. */
export interface JobHooks<K extends JobKind> {
  /** A drain aborts it rather than wait for it. */
  drainAborts: boolean;
  /** Runs as the job starts, and returns what runs once it succeeds. */
  started(job: Extract<Job, { kind: K }>, effects: JobEffects): () => void;
}

const noEffects = { drainAborts: false, started: () => () => {} };

export const jobHooks: { readonly [K in JobKind]: JobHooks<K> } = {
  // A drain stops a boot rather than wait for it, as it pauses the pylon next.
  "spawn": {
    drainAborts: true,
    started(job, { pylons, republished, forgetShutdown }) {
      const seen = pylons.spawnStarted(job.pylonId);
      return () => {
        if (pylons.spawnSucceeded(job, seen)) republished();
        forgetShutdown(job.pylonId);
      };
    },
  },
  "pause": {
    drainAborts: false,
    started(job, { pylons }) {
      pylons.runEnded(job.pylonId);
      return () => {};
    },
  },
  "delete": {
    drainAborts: false,
    started(job, { pylons, forgetShutdown }) {
      pylons.forget(job.pylonId);
      return () => forgetShutdown(job.pylonId);
    },
  },
  "build-image": noEffects,
  "build-template": noEffects,
  "fetch-artifact": noEffects,
  "drop-artifact": noEffects,
};

type CommandKind = PylonCommand["kind"];

export interface CommandPolicy<K extends CommandKind> {
  /**
   * What it waits for. A function names the Claude session it waits on, if any, so the sends, launches and interrupts
   * of one session run one at a time.
   */
  lock: ((command: Extract<PylonCommand, { kind: K }>) => string | undefined) | null;
  /** Held under its requestId, so a send-worker-outcome answers for it. */
  remembered: boolean;
  /** Whether its answer changes what the next snapshot lists, so the probe publishes one at once. */
  publishes: boolean | ((result: Extract<CommandResult, { kind: K }>) => boolean);
}

export const commandPolicies: { readonly [K in CommandKind]: CommandPolicy<K> } = {
  "exec": { lock: null, remembered: false, publishes: false },
  "open-session": { lock: (c) => c.prompt === undefined ? undefined : c.resume, remembered: false, publishes: true },
  "close-session": { lock: null, remembered: false, publishes: true },
  "drop-failed-session": { lock: null, remembered: false, publishes: false },
  "send-worker": { lock: (c) => c.session, remembered: true, publishes: (r) => r.resumed },
  "send-worker-outcome": { lock: null, remembered: false, publishes: false },
  "interrupt-worker": { lock: (c) => c.session, remembered: false, publishes: false },
  "service": { lock: null, remembered: false, publishes: false },
  "link-port": { lock: null, remembered: false, publishes: true },
  "unlink-port": { lock: null, remembered: false, publishes: true },
};

/** The probe's record of its sends to Claude sessions, by request ID. */
export interface ClaudeSends {
  /** The send under `requestId`, while the probe holds it. */
  held(pylonId: PylonId, requestId: string): Promise<WorkerSend> | undefined;
}

type WorkerSend = Omit<Extract<CommandResult, { kind: "send-worker" }>, "kind">;

/** How the probe reaches a thread's worker. A worker's harness names its driver in its definition. */
export interface WorkerDriver {
  send(guest: Guest, message: { session: string; text: string; model?: string; requestId?: string; load?: string }): Promise<WorkerSend>;
  interrupt(guest: Guest, session: string): Promise<InterruptWorkerOutcome>;
}

/** What became of a send, from the probe's record of it, if the probe holds one. Either driver's send settles there. */
async function heldOutcome(held: Promise<WorkerSend> | undefined): Promise<Extract<CommandResult, { kind: "send-worker-outcome" }>["send"]> {
  if (held === undefined) return "unknown";
  try {
    const { outcome, terminal, resumed } = await held;
    return { outcome, terminal, resumed };
  } catch {
    return "failed";
  }
}

/** `terminal` types into the agent's Herdr Core terminal, as a person at it would. */
const terminal: WorkerDriver = { send: sendToClaude, interrupt: interruptClaude };

/** The driver of a worker of `harness`, by the definitions the pylon's boot carried, which parsePylonCommand checked it among. */
async function driverOf(guest: Guest, harness: HarnessId = "claude-code"): Promise<WorkerDriver> {
  const worker = withBuiltIns(isHarness(harness) ? {} : await guest.harnesses?.())[harness]?.worker;
  if (worker === undefined) throw new Error(`the pylon has no definition of a ${harness} worker`);
  return worker.driver === "terminal" ? terminal : acpDriver(worker.argv);
}

async function openSessionCommand(
  guest: Guest,
  session: { harness: HarnessId; title: string; resume?: string; prompt?: string; model?: string; history?: "imported" },
): Promise<Extract<CommandResult, { kind: "open-session" }>> {
  const { harness, title, resume, prompt, model, history } = session;
  try {
    return { kind: "open-session", terminal: await openSession(guest, { harness, title, cwd: checkoutDir, ...(model === undefined ? {} : { model }), ...(prompt === undefined ? {} : { prompt }), ...(resume === undefined ? {} : { resume }), ...(history === undefined ? {} : { history }) }) };
  } catch (err) {
    // An unprompted open's caller reads only the terminal, so it would take a stall for a session that started.
    if (!(err instanceof LaunchStalled) || prompt === undefined) throw err;
    return { kind: "open-session", terminal: err.terminal, stalled: err.message };
  }
}

/** The caller has checked that the pylon runs. Sessions open in the checkout. */
export async function runCommand(pylonId: PylonId, command: PylonCommand, deps: ProbeDeps, sends: ClaudeSends): Promise<CommandResult> {
  // The probe's own record answers it, so it reaches no guest and works for a pylon whose guest cannot be had.
  if (command.kind === "send-worker-outcome") return { kind: "send-worker-outcome", send: await heldOutcome(sends.held(pylonId, command.requestId)) };
  const guest = deps.backend.guest(pylonId);
  switch (command.kind) {
    case "exec":
      return { kind: "exec", ...await guest.exec(command.argv, { cwd: command.cwd, timeoutMs: command.timeoutMs }) };
    case "open-session":
      return openSessionCommand(guest, command);
    case "close-session":
      return { kind: "close-session", outcome: await closeSession(guest, command.terminal, command.session) };
    case "drop-failed-session":
      return { kind: "drop-failed-session", dropped: await dropFailedSession(guest, command.id) };
    case "send-worker": {
      const { session, text, model, requestId, load } = command;
      return { kind: "send-worker", ...await (await driverOf(guest, command.harness)).send(guest, { session, text, ...(model === undefined ? {} : { model }), ...(requestId === undefined ? {} : { requestId }), ...(load === undefined ? {} : { load }) }) };
    }
    case "interrupt-worker":
      return { kind: "interrupt-worker", outcome: await (await driverOf(guest, command.harness)).interrupt(guest, command.session) };
    case "service": {
      const { services, logs } = await guest.services(command.op, command.name, command.lines);
      return { kind: "service", services, ...(logs === undefined ? {} : { logs }) };
    }
    case "link-port":
      return { kind: "link-port", service: await deps.ports.link(pylonId, command.port) };
    case "unlink-port":
      return { kind: "unlink-port", refused: await deps.ports.unlink(pylonId, command.port) };
  }
}
