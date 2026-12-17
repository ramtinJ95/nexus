import { test } from "node:test";
import { archiveOwnersLeft, retryFailedOfOwnersLeft } from "./owners-left.ts";
import { observedPylon } from "./node-store.ts";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tokenHandoff } from "./chatgpt-token.ts";
import { startLoop, type Ingest, type Loop, type LoopOptions } from "./loop.ts";
import { roomLeft } from "./placement.ts";
import { nodePylons } from "./pylon-tallies.ts";
import { openRegistry, type Registry } from "./registry.ts";
import { upgradeAttempts } from "./record-upgrade.ts";
import type { PortRange } from "./thread-store.ts";
import type { Thread } from "../contract/threads.ts";
import type { WorkerHandoff } from "./thread-worker.ts";
import { addThread, seedRegistry, workerAt, observeNode, testPylon, testThread } from "../test-support/registry-kit.ts";
import { harnessDefinitionsSchema } from "../protocol/agent-kinds.ts";
import { usageBackfill } from "./usage-backfill.ts";
import { archivedDiskHoldMs, desiredPhase, envelope, ingest as realIngest } from "./reconcile.ts";
import { verifyCaller } from "./agent-protocol.ts";
import type { CheckpointId, ImageId, JobId, NodeName, Person, PylonId, TailnetNodeId, ThreadId } from "../foundation/ids.ts";
import { peopleOf, type People } from "./people.ts";
import { installPolicy, soloPolicy } from "./install-policy.ts";
import type { Job, JobEnvelope, JobErrorCode, JobStatus, SubmitReply } from "../protocol/jobs.ts";
import type {
  BrokenCause, ListeningFact, NodeObservation, PreviewRouteFact, ProbeEvent, PylonObservation, RunningFacts, ServiceFact, SessionFact,
} from "../protocol/observations.ts";
import type { CommandResult, PylonCommand } from "../protocol/commands.ts";
import type { ProbeClient } from "../protocol/client.ts";
import { chatgptTokenGrant } from "../protocol/secret-grants.ts";
import { holdShownAfterMs } from "./attention.ts";
import { liveHashOf, type LiveSpec } from "../protocol/spawn.ts";
import type { ProjectId } from "../foundation/ids.ts";
import type { ReportedEvent } from "../protocol/observations.ts";
import { transcriptStart } from "./claude-transcript.ts";
import { runningPylon, stoppedPylon, tempDir, testCapacity, testObservation, until, watch } from "../test-support/kit.ts";
import { polled } from "../test-support/service-kit.ts";

const firebat = "rj-firebat" as NodeName;
const node = firebat;
const image: ImageId = "img-000000000000";
const previewPorts: PortRange = { first: 10200, last: 10209 };

/**
 * A node as its probe presents it. Jobs run until `finish` unless `autoFinish` is set. Like the real probe, a
 * finished job is announced by a job event first and by a fresh snapshot a moment later.
 */
function fakeNode(options: { autoFinish: boolean; node?: NodeName; heldSecrets?: readonly string[]; artifacts?: readonly ImageId[]; initialLaunch?: true; longPrompts?: true }) {
  const node = options.node ?? firebat;
  /** The held secrets the node's probe takes. A spawn asking for another fails for good, as on a probe older than it. */
  let heldSecrets = options.heldSecrets;
  /** The held secrets the control plane has handed the probe since it started. */
  const handed = new Set<string>();
  const pylons = new Map<PylonId, PylonObservation>();
  const jobs = new Map<JobId, { env: JobEnvelope; status: JobStatus }>();
  const submitted: Job[] = [];
  /** Each pylon's LiveSpec as its last spawn applied it. */
  const lives = new Map<PylonId, LiveSpec>();
  /** The gateway's route table: a spawn routes its previews, a pause keeps them and a delete drops them. */
  const routes = new Map<number, PreviewRouteFact>();
  const streams = new Set<(event: ProbeEvent | null) => void>();
  /** The observe streams whose loop has taken every event and asks for the next, and who waits for all of them to. */
  const waiting = new Set<(event: ProbeEvent | null) => void>();
  let pendingSnapshots = 0;
  let delivered: (() => void)[] = [];
  const checkDelivered = () => {
    if (pendingSnapshots === 0 && [...streams].every((push) => waiting.has(push))) for (const resolve of delivered.splice(0)) resolve();
  };
  let reachable = true;

  /** What other VMs commit of the node's 64 GiB, which a test sets and then announces. */
  const memory = { committedGiB: 0 };
  const observation = (): NodeObservation => ({
    node, observedAt: new Date().toISOString(), probeBootId: "boot-1",
    capacity: { cpus: 16, committedCpus: 0, memoryGiB: 64, committedMemoryGiB: memory.committedGiB, diskFreeGiB: 100, committedDiskGiB: 0 },
    artifacts: options.artifacts ?? [image], jobs: [...jobs.values()].map((j) => j.status), pylons: [...pylons.values()], grants: { secrets: [...handed], gitSsh: false }, previewRoutes: [...routes.values()],
    events: [], heldSecrets: heldSecrets ?? [],
    ...(options.initialLaunch ? { initialLaunch: true as const } : {}),
    ...(options.longPrompts ? { longPrompts: true as const } : {}),
  });
  const unroute = (pylonId: PylonId) => { for (const [port, route] of routes) if (route.pylonId === pylonId) routes.delete(port); };
  const emit = (event: ProbeEvent) => { for (const push of streams) push(event); };

  /** Each pylon's last completed checkpoint. */
  const saved = new Map<PylonId, CheckpointId>();
  /** Checkpoints whose disk records a failed setup, which every boot of that disk reports again, as on pylon-vm. */
  const failedSetupDisks = new Set<CheckpointId>();
  type Failure = { code: JobErrorCode; message: string; logTail: string; broken?: { detail: string; cause: BrokenCause } };

  /** Applies a job that ran, or returns how it failed. */
  function apply(job: Job): Failure | undefined {
    switch (job.kind) {
      case "spawn": {
        const missing = job.boot.network.secrets.find((grant) => !heldSecrets?.includes(grant.name));
        if (missing !== undefined) return { code: "secret-missing", message: `secret ${missing.name} is not in this node's secret file`, logTail: "" };
        if (job.boot.source.kind === "resume" && failedSetupDisks.has(job.boot.source.checkpoint)) {
          const detail = "Setup exited 128. Read controller logs";
          return { code: "setup-failed", message: `${job.pylonId}: ${detail}`, logTail: "fatal: repository not found", broken: { detail, cause: "saved-setup" } };
        }
        // Like the probe, a spawn of a running pylon applies only its LiveSpec, and every spawn publishes the previews.
        const was = pylons.get(job.pylonId);
        const previews = job.live.previews.map((p) => ({ ...p, ready: true }));
        pylons.set(job.pylonId, was?.phase === "running" ? { ...was, liveHash: job.liveHash, previews } : runningPylon(job.pylonId, {
          liveHash: job.liveHash, bootedAt: new Date().toISOString(),
          bootedFrom: { image, checkpoint: job.boot.source.kind === "resume" ? job.boot.source.checkpoint : null },
          // A woken pylon's sessions are read only once its relaunch has run.
          previews, sessions: job.boot.source.kind === "resume" ? null : [],
        }));
        lives.set(job.pylonId, job.live);
        unroute(job.pylonId);
        for (const { service, httpsPort } of job.live.previews) routes.set(httpsPort, { httpsPort, pylonId: job.pylonId, service });
        return;
      }
      case "pause": {
        // As on pylon-vm, a failed setup is never saved: a VM with no checkpoint is removed, and one with a checkpoint,
        // which it reports as saved-setup, is refused.
        const was = pylons.get(job.pylonId);
        if (was?.phase === "broken" && was.cause === "saved-setup") return { code: "setup-failed", message: `${job.pylonId}: a pause would save the failed setup onto its disk`, logTail: "" };
        if (was?.phase === "broken" && was.cause === "setup") {
          assert.equal(saved.get(job.pylonId), undefined, "pylon-vm reports a failed setup on a disk with a checkpoint as saved-setup");
          pylons.delete(job.pylonId);
          return;
        }
        saved.set(job.pylonId, job.checkpoint);
        // As the backends do, the pause records the running sessions, and the stopped pylon reports them under the same IDs.
        const sessions = was?.phase === "running" && was.sessions !== null
          ? was.sessions.map(({ id, terminal, harness, harnessSessionId, title }) => ({ id, terminal, harness, harnessSessionId, title: title ?? "untitled" }))
          : null;
        pylons.set(job.pylonId, stoppedPylon(job.pylonId, { checkpoint: job.checkpoint, sessions }));
        return;
      }
      case "delete":
        unroute(job.pylonId);
        saved.delete(job.pylonId);
        pylons.delete(job.pylonId);
        return;
      default: throw new Error(`the fake node runs no ${job.kind} jobs`);
    }
  }

  /**
   * Ends a running job, as a success that applies it, unless the node's state fails it, or as a failure that changes
   * nothing. A failure with `broken` leaves its pylon broken, as pylon-vm leaves a VM whose boot failed running with
   * its startupError.
   */
  function finish(jobId: JobId, given?: Failure) {
    const entry = jobs.get(jobId)!;
    assert.equal(entry.status.state, "running");
    const ended = { jobId, subject: entry.status.subject, kind: entry.status.kind, finishedAt: new Date().toISOString() };
    const failure = given ?? apply(entry.env.job);
    if (failure === undefined) {
      entry.status = { ...ended, state: "succeeded" };
    } else {
      const { broken, ...failed } = failure;
      const pylonId = entry.status.subject as PylonId;
      if (broken !== undefined) pylons.set(pylonId, { pylonId, phase: "broken", logTail: "", ...broken });
      entry.status = { ...ended, state: "failed", ...failed };
    }
    emit({ type: "job", status: entry.status });
    pendingSnapshots++;
    setTimeout(() => {
      pendingSnapshots--;
      emit({ type: "snapshot", observation: observation() });
      checkDelivered();
    }, 20);
  }

  const unreachable = () => Object.assign(new Error(`${node} is unreachable`), { code: "unreachable" });

  let held: Promise<void> | null = null;
  const probe: ProbeClient = {
    node,
    async submit(env): Promise<SubmitReply> {
      if (held !== null) await held;
      if (!reachable) throw unreachable();
      const known = jobs.get(env.jobId);
      if (known) return { accepted: known.status };
      const subject = "pylonId" in env.job ? env.job.pylonId : "";
      const busy = [...jobs.values()].find((j) => j.status.subject === subject && j.status.state === "running");
      if (busy) return { rejected: "busy", inFlight: busy.status.jobId };
      const status: JobStatus = { jobId: env.jobId, subject: subject as PylonId, kind: env.job.kind, state: "running", startedAt: new Date().toISOString() };
      jobs.set(env.jobId, { env, status });
      submitted.push(env.job);
      emit({ type: "job", status });
      if (options.autoFinish) setTimeout(() => finish(env.jobId), 5);
      return { accepted: status };
    },
    async job(jobId) {
      if (!reachable) throw unreachable();
      return jobs.get(jobId)?.status ?? "unknown";
    },
    async *observe(signal) {
      if (!reachable) throw unreachable();
      const queue: (ProbeEvent | null)[] = [{ type: "snapshot", observation: observation() }];
      let notify: (() => void) | null = null;
      const push = (event: ProbeEvent | null) => { queue.push(event); waiting.delete(push); notify?.(); };
      streams.add(push);
      const onAbort = () => push(null);
      signal.addEventListener("abort", onAbort);
      try {
        for (;;) {
          while (queue.length > 0) {
            const event = queue.shift()!;
            if (event === null) return;
            yield event;
          }
          const next = new Promise<void>((resolve) => { notify = resolve; });
          waiting.add(push);
          checkDelivered();
          await next;
          notify = null;
        }
      } finally {
        streams.delete(push);
        waiting.delete(push);
        checkDelivered();
        signal.removeEventListener("abort", onAbort);
      }
    },
    command: () => Promise.reject(new Error("unused")),
    stream: () => Promise.reject(new Error("unused")),
    manifest: () => Promise.reject(new Error("unused")),
    health: () => Promise.reject(new Error("unused")),
    artifactUsage: () => Promise.reject(new Error("unused")),
    dropArtifacts: () => Promise.reject(new Error("unused")),
    wakeDeployer: () => Promise.reject(new Error("unused")),
    readGit: () => Promise.reject(new Error("unused")),
    putPeers: async () => {},
    putBundle: async () => {},
    putPylonSecret: () => Promise.reject(new Error("unused")),
    dropPylonSecrets: () => Promise.reject(new Error("unused")),
    async putSecret(name) {
      if (!reachable) throw Object.assign(new Error("probe unreachable"), { code: "unreachable" });
      if (!heldSecrets?.includes(name)) throw new Error(`${name} is not a secret the control plane hands over`);
      if (handed.has(name)) return;
      handed.add(name);
      emit({ type: "snapshot", observation: observation() });
    },
  };

  /** Changes a running pylon's guest facts, and announces it with a snapshot as the probe does after a job. */
  function setFacts(pylonId: PylonId, facts: Partial<Pick<RunningFacts, "sessions" | "services" | "listening">>) {
    const pylon = pylons.get(pylonId);
    assert.ok(pylon?.phase === "running");
    pylons.set(pylonId, { ...pylon, ...facts });
    emit({ type: "snapshot", observation: observation() });
  }
  const setSessions = (pylonId: PylonId, sessions: readonly SessionFact[] | null) => setFacts(pylonId, { sessions });
  /** The VM fails on its own, as when its controller dies, and the probe reports it with a snapshot. */
  function breakPylon(pylonId: PylonId, detail: string, cause: BrokenCause = "controller") {
    pylons.set(pylonId, { pylonId, phase: "broken", detail, cause, logTail: "" });
    emit({ type: "snapshot", observation: observation() });
  }
  /** Stops the pylon on a checkpoint that holds a failed setup, as a pause by a backend older than the cause did. */
  function stopOnFailedSetup(pylonId: PylonId, checkpoint: CheckpointId) {
    saved.set(pylonId, checkpoint);
    failedSetupDisks.add(checkpoint);
    pylons.set(pylonId, stoppedPylon(pylonId, { checkpoint, sessions: null }));
  }

  return {
    memory, probe, pylons, submitted, lives, routes, finish, setSessions, breakPylon, stopOnFailedSetup, setServices: (pylonId: PylonId, services: readonly ServiceFact[] | null) => setFacts(pylonId, { services }),
    setListening: (pylonId: PylonId, listening: readonly ListeningFact[] | null) => setFacts(pylonId, { listening }),
    /** Settles once the loop has taken every event sent so far, which it ingests before it asks for the next. */
    delivered: () => new Promise<void>((resolve) => { delivered.push(resolve); checkDelivered(); }),
    /** Sends a snapshot of the node as it is, after a test changed it by hand, with the probe's journal of session reports. */
    announce: (events?: readonly ReportedEvent[]) => emit({ type: "snapshot", observation: { ...observation(), ...(events === undefined ? {} : { events }) } }),
    send: emit,
    running: () => [...jobs.values()].filter((j) => j.status.state === "running").map((j) => j.env.jobId),
    /** Holds every submit until the returned release is called, so a test can act while a pass waits on the probe. */
    holdSubmits(): () => void {
      let release!: () => void;
      held = new Promise((resolve) => { release = resolve; });
      return () => { held = null; release(); };
    },
    /** Upgrades the probe to one that takes these held secrets, and announces it with a snapshot. */
    upgrade(names: readonly string[]) { heldSecrets = names; emit({ type: "snapshot", observation: observation() }); },
    /** Restarts the probe, which forgets the held secrets it was handed, and announces it with a snapshot. */
    restartProbe() { handed.clear(); emit({ type: "snapshot", observation: observation() }); },
    /** Forgets every job, as a probe restart or its 10-minute retention does, and announces it with a snapshot. */
    forgetJobs() { jobs.clear(); emit({ type: "snapshot", observation: observation() }); },
    /** Drops every observe link and refuses calls until `reconnect`. */
    disconnect() { reachable = false; for (const push of streams) push(null); },
    reconnect() { reachable = true; },
  };
}

/** The node write the real ingest makes for a snapshot. Nothing else matters to the loop. */
const ingest: Ingest = (event, eventNode) => event.type === "snapshot"
  ? [{ record: "node", node: eventNode, state: "online", capacity: event.observation.capacity }]
  : [];

/** Waits until the loop has ingested every event the node sent and run a pass after them. */
async function settled(fake: ReturnType<typeof fakeNode>, loop: Loop) {
  await fake.delivered();
  await loop.wake(node);
}

// One directory for the file, so each test's registry is closed before it is removed.
const dir = await tempDir("nexus-loop-");
const tempDb = () => join(dir, `${randomUUID()}.db`);

function seed(registry: Registry, activity: Partial<Pick<Thread, "agentTurnRunning" | "lastAgentActivityAt" | "lastHumanActivityAt" | "owner">> = {}, workerPrompt?: string): Thread {
  seedRegistry(registry, { nodes: [node] });
  return addThread(registry, { node, boot: { image }, thread: activity, workerPrompt });
}

/** A fresh registry, the thread `seed` adds to it, and a fake node: how most tests open. */
function opened(options: Parameters<typeof fakeNode>[0], workerPrompt?: string) {
  const registry = openRegistry(tempDb());
  const thread = seed(registry, {}, workerPrompt);
  const fake = fakeNode(options);
  return { registry, thread, fake };
}

function run(t: import("node:test").TestContext, registry: Registry, probe: ProbeClient | readonly ProbeClient[], overrides: { gitIdentity?: { name: string; email: string }; offlineAfterMs?: number; silenceMs?: number; ingest?: Ingest; onSnapshot?: LoopOptions["onSnapshot"]; previewPorts?: PortRange; log?: (line: string) => void; workerLaunchRetryMs?: number; intervalMs?: number; people?: People; githubAppToken?: LoopOptions["githubAppToken"] } = {}): Loop {
  const loop = polled(startLoop({ guide: undefined,
    ...(overrides.githubAppToken === undefined ? {} : { githubAppToken: overrides.githubAppToken }),
    policy: overrides.people === undefined ? soloPolicy : installPolicy(overrides.people),
    ...(overrides.workerLaunchRetryMs === undefined ? {} : { workerLaunchRetryMs: overrides.workerLaunchRetryMs }),
    gitIdentity: overrides.gitIdentity,
    ...(overrides.onSnapshot === undefined ? {} : { onSnapshot: overrides.onSnapshot }),
    registry, probes: Array.isArray(probe) ? probe : [probe], ingest: overrides.ingest ?? ingest, previewPorts: overrides.previewPorts ?? previewPorts, intervalMs: overrides.intervalMs ?? 10, reconnectMs: 10,
    offlineAfterMs: overrides.offlineAfterMs ?? 30_000, silenceMs: overrides.silenceMs ?? 30_000, log: overrides.log ?? assert.fail,
  }));
  t.after(async () => {
    await loop.close();
    registry.close();
  });
  return loop;
}

test("a thread's pylon follows its thread: spawn, pause on archive, resume on activity, delete", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true });
  run(t, registry, fake.probe);

  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  assert.equal(registry.nodes.node(node)?.state, "online");

  registry.threads.setThreadStatus(thread.id, "archived");
  await until("the pylon is paused", () => fake.pylons.get(thread.pylonId)?.phase === "stopped");
  await until("the pause is folded in", () => registry.threads.pylon(thread.pylonId)?.pauses === 1);

  registry.threads.setThreadStatus(thread.id, "active");
  registry.threads.recordActivity(thread.id, { human: Date.now() });
  await until("the pylon runs again", () => fake.pylons.get(thread.pylonId)?.phase === "running");

  registry.threads.setThreadStatus(thread.id, "deleted");
  await until("the pylon is gone", () => !fake.pylons.has(thread.pylonId) && registry.threads.pylon(thread.pylonId)?.submitted === null);

  assert.deepEqual(fake.submitted.map((job) => job.kind === "spawn" ? `spawn ${job.boot.source.kind}` : job.kind), ["spawn fresh", "pause", "spawn resume", "delete"]);
  const resume = fake.submitted[2]!;
  assert.ok(resume.kind === "spawn" && resume.boot.source.kind === "resume");
  assert.equal(resume.boot.source.checkpoint, `ckpt-${thread.id}-1`);
});

/** A registry whose clock runs `shift.ms` off the loop's, so a test can stamp an archive in the past. */
function shiftedRegistry(path = tempDb()) {
  const shift = { ms: 0 };
  return { registry: openRegistry(path, () => Date.now() + shift.ms), shift };
}

/**
 * Archives the thread `ms` ago. Unless `read` is false, its usage is read to the end just after and a backup begins after that,
 * as the settle and the backup feed record them, so only its hold decides whether its disk goes.
 */
async function archivedAgo(registry: Registry, shift: { ms: number }, thread: Thread, ms: number, read = true) {
  shift.ms = -ms;
  registry.threads.setThreadStatus(thread.id, "archived");
  shift.ms = 0;
  if (!read) return;
  const archivedAt = registry.threads.thread(thread.id)!.archivedAt!;
  registry.usage.finishSettle(thread.id, null, archivedAt + 1);
  registry.threads.recordBackedUp(archivedAt + 2);
}

test("a verify pylon archived an hour ago is deleted, its thread kept, while a person's archived as long ago only pauses", async (t) => {
  const { registry, shift } = shiftedRegistry();
  seedRegistry(registry, { nodes: [node] });
  const verify = addThread(registry, { node, boot: { image }, thread: { startedBy: verifyCaller } });
  const person = addThread(registry, { node, boot: { image } });
  const fake = fakeNode({ autoFinish: true });
  const loop = run(t, registry, fake.probe);
  await until("both pylons run", () => [verify, person].every((thread) => fake.pylons.get(thread.pylonId)?.phase === "running"));

  for (const thread of [verify, person]) await archivedAgo(registry, shift, thread, 60 * 60_000);
  await until("the verify pylon is gone", () => !fake.pylons.has(verify.pylonId) && registry.threads.pylon(verify.pylonId)?.submitted === null);
  await until("the person's pylon is paused", () => fake.pylons.get(person.pylonId)?.phase === "stopped");
  for (let i = 0; i < 5; i++) await settled(fake, loop);
  assert.equal(fake.pylons.get(person.pylonId)?.phase, "stopped", "a person's disk stays for its 24 hours");
  assert.equal(registry.threads.thread(verify.id)?.status, "archived");
});

test("a pylon archived 23h59m ago only pauses, and no pass deletes it", async (t) => {
  const { registry, shift } = shiftedRegistry();
  const thread = seed(registry);
  const fake = fakeNode({ autoFinish: true });
  const loop = run(t, registry, fake.probe);
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");

  await archivedAgo(registry, shift, thread, archivedDiskHoldMs.person - 60_000);
  await until("the pylon is paused", () => fake.pylons.get(thread.pylonId)?.phase === "stopped");
  for (let i = 0; i < 5; i++) await settled(fake, loop);
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "pause"]);
  assert.equal(fake.pylons.get(thread.pylonId)?.phase, "stopped");
});

test("a pylon archived 24 hours ago keeps its disk until its usage was read to the end and a backup that began after the read verified", async (t) => {
  const { registry, shift } = shiftedRegistry();
  const thread = seed(registry);
  const fake = fakeNode({ autoFinish: true });
  const loop = run(t, registry, fake.probe);
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");

  await archivedAgo(registry, shift, thread, archivedDiskHoldMs.person, false);
  registry.threads.recordBackedUp(Date.now());
  await until("the pylon is paused", () => fake.pylons.get(thread.pylonId)?.phase === "stopped");
  for (let i = 0; i < 5; i++) await settled(fake, loop);
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "pause"], "a backup of numbers never read from its disk keeps it");

  const read = Date.now() + 10;
  registry.usage.finishSettle(thread.id, null, read);
  registry.threads.recordBackedUp(read);
  for (let i = 0; i < 5; i++) await settled(fake, loop);
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "pause"], "a backup that began as the read ended may not hold its numbers");
  assert.equal(fake.pylons.get(thread.pylonId)?.phase, "stopped");

  registry.threads.recordBackedUp(read + 1);
  await until("the pylon is gone", () => !fake.pylons.has(thread.pylonId) && registry.threads.pylon(thread.pylonId)?.submitted === null);
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "pause", "delete"]);
  assert.equal(registry.threads.thread(thread.id)?.status, "archived");
});

test("a pylon whose archive's last read was missed is woken for reading once paused, read whole, paused again, and deleted after a backup that began after the read", async (t) => {
  const { registry, shift } = shiftedRegistry();
  const thread = seed(registry);
  const fake = fakeNode({ autoFinish: true });
  const loop = run(t, registry, fake.probe);
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  await archivedAgo(registry, shift, thread, archivedDiskHoldMs.person, false);
  await until("the pylon is paused", () => fake.pylons.get(thread.pylonId)?.phase === "stopped");

  const reads: string[] = [];
  const readWhole = async (id: Thread["id"]) => {
    reads.push(`${id} ${fake.pylons.get(thread.pylonId)?.phase}`);
    return { calls: 0, tokens: 0 };
  };
  const settler = polled(usageBackfill({ registry, counter: { readWhole }, wake: (n) => void loop.wake(n), intervalMs: 10, log: () => {} }));
  t.after(() => settler.close());
  await until("the settle lets go of the pylon it read", () => registry.threads.thread(thread.id)?.usageSettledAt !== undefined && registry.usage.settleHold() === null);
  await settler.close();
  assert.deepEqual(reads, [`${thread.id} running`]);
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "pause", "spawn resume", "pause"]);
  const wake = fake.submitted[2]!;
  assert.ok(wake.kind === "spawn" && wake.relaunch === false, "the wake for reading brings no session back");
  for (let i = 0; i < 3; i++) await settled(fake, loop);
  assert.equal(fake.pylons.get(thread.pylonId)?.phase, "stopped", "no backup began after the read yet");

  registry.threads.recordBackedUp(registry.threads.thread(thread.id)!.usageSettledAt! + 1);
  await until("the pylon is gone", () => !fake.pylons.has(thread.pylonId) && registry.threads.pylon(thread.pylonId)?.submitted === null);
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "pause", "spawn resume", "pause", "delete"]);
});

test("a boot a settle sealed is paused before an unarchive runs work on it, though a restart lost the settle's hold, and the next spawn boots its disk again", async (t) => {
  const { registry, shift } = shiftedRegistry();
  const thread = seed(registry);
  const fake = fakeNode({ autoFinish: true });
  const loop = run(t, registry, fake.probe);
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  await archivedAgo(registry, shift, thread, 60_000, false);
  await until("the pylon is paused", () => fake.pylons.get(thread.pylonId)?.phase === "stopped" && registry.threads.pylon(thread.pylonId)?.submitted === null);
  registry.usage.holdSettle(thread.id, Date.now());
  void loop.wake(firebat);
  await until("the pylon is woken for reading", () => fake.pylons.get(thread.pylonId)?.phase === "running" && registry.threads.pylon(thread.pylonId)?.submitted === null);
  const sealed = fake.pylons.get(thread.pylonId) as Extract<PylonObservation, { phase: "running" }>;
  registry.threads.sealBoot(thread.pylonId, sealed.bootedAt);
  registry.usage.releaseUsageHold({ by: "settle" });

  registry.threads.setThreadStatus(thread.id, "active");
  registry.threads.apply({ record: "activity", pylonId: thread.pylonId, human: Date.now(), agent: null });
  void loop.wake(firebat);
  await until("the pylon runs on a new boot", () => {
    const o = fake.pylons.get(thread.pylonId);
    return o?.phase === "running" && o.bootedAt !== sealed.bootedAt && registry.threads.pylon(thread.pylonId)?.submitted === null;
  });
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "pause", "spawn resume", "pause", "spawn resume"], "the sealed boot pauses before any spawn brings work back");
  const wake = fake.submitted[4]!;
  assert.ok(wake.kind === "spawn" && wake.relaunch !== false, "and the spawn after brings the sessions back");
});

test("a failed archived pylon, whose usage cannot be read, is deleted 24 hours after its archive with no settle and no backup, its usage recorded unread", async (t) => {
  const { registry, shift } = shiftedRegistry();
  const thread = seed(registry);
  const fake = fakeNode({ autoFinish: true });
  const loop = run(t, registry, fake.probe);
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  await archivedAgo(registry, shift, thread, archivedDiskHoldMs.person, false);
  await until("the pylon is paused", () => fake.pylons.get(thread.pylonId)?.phase === "stopped" && registry.threads.pylon(thread.pylonId)?.submitted === null);
  registry.threads.savePylon({ ...registry.threads.pylon(thread.pylonId)!, failed: "gave up after 5 failed attempts, the last with backend: boom" });
  for (let i = 0; i < 3; i++) await settled(fake, loop);
  assert.equal(fake.pylons.get(thread.pylonId)?.phase, "stopped", "until a settle finds its usage cannot be read, the disk stays");

  const reads: string[] = [];
  const settler = polled(usageBackfill({ registry, counter: { readWhole: async (id) => { reads.push(id); return { calls: 0, tokens: 0 }; } }, wake: (n) => void loop.wake(n), intervalMs: 10, log: () => {} }));
  t.after(() => settler.close());
  await until("the pylon is gone", () => !fake.pylons.has(thread.pylonId) && registry.threads.pylon(thread.pylonId)?.submitted === null);
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "pause", "delete"]);
  for (let i = 0; i < 3; i++) await settled(fake, loop);
  const kept = registry.threads.thread(thread.id)!;
  assert.deepEqual([reads, kept.usageSettledAt, kept.settleFailure, kept.backedUpAt], [[], undefined, undefined, undefined], "no read, no settle and no backup came first");
  assert.equal(kept.usageUnread, "its pylon failed: gave up after 5 failed attempts, the last with backend: boom", "the loss stays on record once the disk is gone");
});

test("a pylon archived 24 hours ago is deleted, its thread and conversation kept, and an unarchive boots it fresh", async (t) => {
  const path = tempDb();
  const { registry, shift } = shiftedRegistry(path);
  seedRegistry(registry, { nodes: [node] });
  const thread = addThread(registry, { node, boot: { image }, thread: { conversationId: "conv-1" as Thread["conversationId"] } });
  const entries = [{ kind: "reply" as const, at: 1, text: "kept" }];
  assert.ok(registry.threads.appendWorkerRead(thread.id, { session: "s1", from: transcriptStart, entries, cursor: { ...transcriptStart, offset: 9 }, reset: false, readAt: 1 }));
  const fake = fakeNode({ autoFinish: true });
  const first = polled(startLoop({ guide: undefined, registry, probes: [fake.probe], ingest, policy: soloPolicy, previewPorts, intervalMs: 10, reconnectMs: 10, log: assert.fail }));
  t.after(() => first.close());
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");

  await archivedAgo(registry, shift, thread, archivedDiskHoldMs.person);
  await until("the pylon is gone", () => !fake.pylons.has(thread.pylonId) && registry.threads.pylon(thread.pylonId)?.submitted === null);
  await first.close();
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "delete"]);
  const kept = registry.threads.thread(thread.id)!;
  assert.deepEqual([kept.status, kept.conversationId], ["archived", "conv-1"]);
  assert.deepEqual(registry.threads.workerEntries(thread.id), entries);
  assert.deepEqual(registry.threads.workerTranscript(thread.id)?.cursor, transcriptStart, "the session's new transcript reads from its start");
  registry.close();

  const after = openRegistry(path);
  const loop = run(t, after, fake.probe);
  for (let i = 0; i < 3; i++) await settled(fake, loop);
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "delete"], "a restarted control plane sends nothing more");

  after.threads.setThreadStatus(thread.id, "active");
  after.threads.recordActivity(thread.id, { human: Date.now() });
  await until("the pylon runs again", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "delete", "spawn fresh"]);
  assert.equal(after.threads.thread(thread.id)?.status, "active");
});

test("a pylon unarchived 23h59m after its archive is never deleted", async (t) => {
  const { registry, shift } = shiftedRegistry();
  const thread = seed(registry);
  const fake = fakeNode({ autoFinish: true });
  const loop = run(t, registry, fake.probe);
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");

  await archivedAgo(registry, shift, thread, archivedDiskHoldMs.person - 60_000);
  await until("the pylon is paused", () => fake.pylons.get(thread.pylonId)?.phase === "stopped");
  registry.threads.setThreadStatus(thread.id, "active");
  registry.threads.recordActivity(thread.id, { human: Date.now() });
  await until("the pylon runs again", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  for (let i = 0; i < 3; i++) await settled(fake, loop);
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "pause", "spawn resume"]);
});

test("an unarchive while a pass waits on the probe gets no delete, though the pass began with the archive a day old", async (t) => {
  const { registry, shift } = shiftedRegistry();
  const thread = seed(registry);
  const fake = fakeNode({ autoFinish: true });
  let hold: PromiseWithResolvers<void> | null = null;
  const began = Promise.withResolvers<void>();
  const probe: ProbeClient = {
    ...fake.probe,
    async job(jobId) {
      if (hold !== null) {
        began.resolve();
        await hold.promise;
      }
      return fake.probe.job(jobId);
    },
  };
  const loop = run(t, registry, probe, { intervalMs: 600_000 });
  await until("the pylon runs", () => { void loop.wake(node); return fake.pylons.get(thread.pylonId)?.phase === "running" && registry.threads.pylon(thread.pylonId)?.submitted === null; });
  await settled(fake, loop);

  // An envelope the probe never took, as a control plane that died mid-submit leaves, sends the pass to the probe.
  registry.threads.savePylon({ ...registry.threads.pylon(thread.pylonId)!, submitted: envelope({ kind: "pause", pylonId: thread.pylonId, checkpoint: `ckpt-${thread.id}-1` }, node, Date.now() - 60_000) });
  await archivedAgo(registry, shift, thread, archivedDiskHoldMs.person);
  hold = Promise.withResolvers();
  const pass = loop.wake(node);
  await began.promise;
  registry.threads.setThreadStatus(thread.id, "active");
  registry.threads.recordActivity(thread.id, { human: Date.now() });
  hold.resolve();
  await pass;
  await settled(fake, loop);
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh"]);
  assert.equal(fake.pylons.get(thread.pylonId)?.phase, "running");
});

/**
 * The pass's tick of the pylon, which waits on the probe for the job it sent before a restart, its envelope since
 * expired, while `act` writes the pylon. `check` reads the pylon once that pass ends, and the next pass settles the
 * expired job of a pylon still on the node. What the loop logs is returned.
 */
async function tickAround(t: import("node:test").TestContext, registry: Registry, thread: Thread, job: Job, act: () => void, check: () => void): Promise<string[]> {
  const stale = envelope(job, node, Date.now() - 60_000);
  registry.threads.savePylon({ ...registry.threads.pylon(thread.pylonId)!, submitted: stale });
  const fake = fakeNode({ autoFinish: false });
  const asked = Promise.withResolvers<void>();
  const hold = Promise.withResolvers<void>();
  const probe: ProbeClient = { ...fake.probe, async job(jobId) { asked.resolve(); await hold.promise; return fake.probe.job(jobId); } };
  const lines: string[] = [];
  const loop = run(t, registry, probe, { intervalMs: 600_000, log: (line) => lines.push(line) });
  const pass = loop.wake(node);
  await asked.promise;
  act();
  hold.resolve();
  await pass;
  check();
  // A moved pylon is its new node's to settle.
  if (registry.threads.pylon(thread.pylonId)!.node !== node) return lines;
  await loop.wake(node);
  assert.notEqual(registry.threads.pylon(thread.pylonId)!.submitted?.jobId, stale.jobId, "the next pass settles the job the refused save left recorded");
  return lines;
}

test("attempts cleared while a tick waits on the probe stay cleared", async (t) => {
  const registry = openRegistry(tempDb());
  const thread = seed(registry);
  registry.threads.savePylon({ ...registry.threads.pylon(thread.pylonId)!, attempts: { count: 1, last: { at: Date.now() - 3_600_000, code: "backend", message: "boom", job: "spawn" } } });
  const lines = await tickAround(t, registry, thread, { kind: "pause", pylonId: thread.pylonId, checkpoint: `ckpt-${thread.id}-1` as CheckpointId }, () => registry.threads.clearPylonAttempts(thread.pylonId),
    () => assert.deepEqual(registry.threads.pylon(thread.pylonId)!.attempts, { count: 0, last: null }));
  assert.match(lines.join("\n"), /changed while its tick waited on the probe/);
});

for (const [what, act, check] of [
  ["a retry", (r: Registry, p: PylonId) => assert.ok(r.threads.retryPylon(p)), (r: Registry, p: PylonId) => assert.deepEqual([r.threads.pylon(p)!.failed, r.threads.pylon(p)!.retrying], [null, true])],
  ["a move", (r: Registry, p: PylonId) => {
    const pylon = r.threads.pylon(p)!;
    r.nodes.upsertNode({ name: "other" as NodeName, tailnetHost: "other.tail.ts.net", tailnetNodeId: "nOTHER" as TailnetNodeId });
    assert.ok(r.threads.movePylon(p, node, { node: "other" as NodeName, firstBoot: { kind: "fresh", preSetup: null }, live: pylon.live, liveHash: pylon.liveHash,
      placement: { how: "named", node: "other" as NodeName }, setup: { how: "fresh", reason: "moved" } }));
  }, (r: Registry, p: PylonId) => assert.deepEqual([r.threads.pylon(p)!.node, r.threads.pylon(p)!.failed], ["other", null])],
] as const) {
  test(`${what} of a failed pylon while its delete's tick waits on the probe is not undone by the tick`, async (t) => {
    const registry = openRegistry(tempDb());
    const thread = seed(registry);
    registry.threads.savePylon({ ...registry.threads.pylon(thread.pylonId)!, failed: "gave up", attempts: { count: 3, last: { at: Date.now() - 3_600_000, code: "backend", message: "boom", job: "delete" } } });
    registry.threads.setThreadStatus(thread.id, "deleted");
    await tickAround(t, registry, thread, { kind: "delete", pylonId: thread.pylonId }, () => act(registry, thread.pylonId), () => check(registry, thread.pylonId));
  });
}

test("a thread unarchived while its pylon's delete runs boots fresh, its Claude entries kept for the new transcript", async (t) => {
  const { registry, shift } = shiftedRegistry();
  const thread = seed(registry);
  const entries = [{ kind: "reply" as const, at: 1, text: "kept" }];
  assert.ok(registry.threads.appendWorkerRead(thread.id, { session: "s1", from: transcriptStart, entries, cursor: { ...transcriptStart, offset: 9 }, reset: false, readAt: 1 }));
  const fake = fakeNode({ autoFinish: false });
  run(t, registry, fake.probe);
  await until("the spawn runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!);
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running" && registry.threads.pylon(thread.pylonId)?.submitted === null);

  await archivedAgo(registry, shift, thread, archivedDiskHoldMs.person);
  await until("the delete runs", () => fake.running().length === 1);
  registry.threads.setThreadStatus(thread.id, "active");
  registry.threads.recordActivity(thread.id, { human: Date.now() });
  fake.finish(fake.running()[0]!);
  await until("the fresh spawn runs", () => fake.running().length === 1);
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "delete", "spawn fresh"]);
  assert.deepEqual(registry.threads.workerTranscript(thread.id)?.cursor, transcriptStart);
  assert.deepEqual(registry.threads.workerEntries(thread.id), entries);
});

test("only a failed pylon whose archived disk was deleted loses its failure and boots fresh on unarchive", async (t) => {
  const { registry, shift } = shiftedRegistry();
  seedRegistry(registry, { nodes: [node] });
  const add = (id: string) => {
    const thread = addThread(registry, { node, boot: { image }, thread: { id: id as Thread["id"] } });
    registry.threads.savePylon({ ...registry.threads.pylon(thread.pylonId)!, failed: "gave up after 5 failed attempts" });
    return thread;
  };
  const deleted = add("th-deleted");
  const diskless = add("th-diskless");
  const recent = add("th-recent");
  await archivedAgo(registry, shift, deleted, archivedDiskHoldMs.person);
  await archivedAgo(registry, shift, diskless, archivedDiskHoldMs.person);
  await archivedAgo(registry, shift, recent, archivedDiskHoldMs.person - 60_000);
  const fake = fakeNode({ autoFinish: true });
  for (const { pylonId } of [deleted, recent]) fake.pylons.set(pylonId, { pylonId, phase: "broken", detail: "setup failed", cause: "services", logTail: "" });
  const loop = run(t, registry, fake.probe);
  await until("the disk's delete is folded in", () => !fake.pylons.has(deleted.pylonId) && registry.threads.pylon(deleted.pylonId)?.submitted === null);
  assert.equal(registry.threads.pylon(deleted.pylonId)?.failed, null);

  for (const thread of [deleted, diskless, recent]) {
    registry.threads.setThreadStatus(thread.id, "active");
    registry.threads.recordActivity(thread.id, { human: Date.now() });
  }
  await until("the deleted pylon boots fresh", () => fake.pylons.get(deleted.pylonId)?.phase === "running");
  for (let i = 0; i < 3; i++) await settled(fake, loop);
  const jobsOf = (pylonId: PylonId) => kinds(fake.submitted.filter((job) => (job.kind === "spawn" ? job.boot.pylonId : "pylonId" in job ? job.pylonId : null) === pylonId));
  assert.deepEqual(jobsOf(deleted.pylonId), ["delete", "spawn fresh"]);
  for (const kept of [diskless, recent]) {
    assert.deepEqual(jobsOf(kept.pylonId), [], `${kept.id} gets no job`);
    assert.equal(registry.threads.pylon(kept.pylonId)?.failed, "gave up after 5 failed attempts", `${kept.id} keeps its failure`);
  }
});

test("a fresh spawn the disk delete did not cause, as a retry of a failed setup, keeps the transcript's read where it stands", async (t) => {
  const registry = openRegistry(tempDb());
  const thread = seed(registry);
  const cursor = { ...transcriptStart, offset: 9 };
  assert.ok(registry.threads.appendWorkerRead(thread.id, { session: "s1", from: transcriptStart, entries: [], cursor, reset: false, readAt: 1 }));
  const fake = fakeNode({ autoFinish: false });
  const loop = run(t, registry, fake.probe, { log: () => {} });
  await until("the spawn runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!, setupFailed(thread.pylonId, 1));
  await until("the planner gives up", () => registry.threads.pylon(thread.pylonId)?.failed !== null);
  assert.equal(registry.threads.retryPylon(thread.pylonId), true);
  void loop.wake(node);
  await until("a fresh spawn runs", () => fake.running().length === 1 && fake.submitted.length === 2);
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "spawn fresh"]);
  assert.deepEqual(registry.threads.workerTranscript(thread.id)?.cursor, cursor);
});

test("a disk delete the probe forgot across a control-plane and probe restart still keeps the Claude entries and clears the failure", async (t) => {
  const path = tempDb();
  const { registry, shift } = shiftedRegistry(path);
  const thread = seed(registry);
  const entries = [{ kind: "reply" as const, at: 1, text: "kept" }];
  assert.ok(registry.threads.appendWorkerRead(thread.id, { session: "s1", from: transcriptStart, entries, cursor: { ...transcriptStart, offset: 9 }, reset: false, readAt: 1 }));
  const fake = fakeNode({ autoFinish: false });
  const first = polled(startLoop({ guide: undefined, registry, probes: [fake.probe], ingest, policy: soloPolicy, previewPorts, intervalMs: 10, reconnectMs: 10, log: assert.fail }));
  t.after(() => first.close());
  await until("the spawn runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!);
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running" && registry.threads.pylon(thread.pylonId)?.submitted === null);
  const failure = { at: 1, code: "backend" as const, message: "boom" };
  registry.threads.savePylon({ ...registry.threads.pylon(thread.pylonId)!, failed: "gave up after 5 failed attempts", attempts: { count: 5, last: failure } });

  await archivedAgo(registry, shift, thread, archivedDiskHoldMs.person);
  await until("the delete runs", () => fake.running().length === 1);
  assert.notEqual(registry.threads.diskDeleteRequestedAt(thread.pylonId), undefined);
  await first.close();
  registry.close();
  fake.finish(fake.running()[0]!);
  fake.restartProbe();
  fake.forgetJobs();

  const after = openRegistry(path);
  // The outage outlasted the probe's retention, so the envelope's 30 s are long past as well.
  const stale = after.threads.pylon(thread.pylonId)!;
  after.threads.savePylon({ ...stale, submitted: { ...stale.submitted!, notAfter: new Date(Date.now() - 600_000).toISOString() } });
  run(t, after, fake.probe);
  await until("the disk delete is finished", () => after.threads.diskDeleteRequestedAt(thread.pylonId) === undefined && after.threads.pylon(thread.pylonId)?.submitted === null);
  assert.equal(after.threads.pylon(thread.pylonId)?.failed, null);
  assert.deepEqual(after.threads.pylon(thread.pylonId)?.attempts, { count: 0, last: null }, "the deleted disk's failed attempts go with it");
  assert.deepEqual(after.threads.workerTranscript(thread.id)?.cursor, transcriptStart);
  after.threads.setThreadStatus(thread.id, "active");
  after.threads.recordActivity(thread.id, { human: Date.now() });
  await until("the fresh spawn runs", () => fake.running().length === 1);
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "delete", "spawn fresh"]);
  assert.deepEqual(after.threads.workerEntries(thread.id), entries);
});

test("an unarchive before the disk's delete ran keeps the old disk and the transcript's read, and a disk that never stopped keeps the disk delete", async (t) => {
  const { registry, shift } = shiftedRegistry();
  const thread = seed(registry);
  const cursor = { ...transcriptStart, offset: 9 };
  assert.ok(registry.threads.appendWorkerRead(thread.id, { session: "s1", from: transcriptStart, entries: [], cursor, reset: false, readAt: 1 }));
  const fake = fakeNode({ autoFinish: true });
  let refused = 0;
  const probe: ProbeClient = {
    ...fake.probe,
    async submit(env) {
      if (env.job.kind !== "delete") return fake.probe.submit(env);
      refused++;
      return { rejected: "busy", inFlight: "job-elsewhere" as JobId };
    },
  };
  const loop = run(t, registry, probe);
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");

  await archivedAgo(registry, shift, thread, archivedDiskHoldMs.person);
  await until("the delete is refused", () => refused > 0 && registry.threads.pylon(thread.pylonId)?.submitted === null);
  assert.notEqual(registry.threads.diskDeleteRequestedAt(thread.pylonId), undefined);
  registry.threads.setThreadStatus(thread.id, "active");
  registry.threads.recordActivity(thread.id, { human: Date.now() });
  for (let i = 0; i < 3; i++) await settled(fake, loop);
  assert.notEqual(registry.threads.diskDeleteRequestedAt(thread.pylonId), undefined, "a boot from before the request proves nothing");
  assert.equal(fake.pylons.get(thread.pylonId)?.phase, "running", "the old disk stays");
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh"]);
  assert.deepEqual(registry.threads.workerTranscript(thread.id)?.cursor, cursor);
});

for (const listed of ["stopped", "running"] as const) {
test(`a stale ${listed} listing of a pylon whose delete the probe forgot keeps the disk delete after an unarchive, and the absence that follows finishes it`, async (t) => {
  const path = tempDb();
  const { registry, shift } = shiftedRegistry(path);
  const thread = seed(registry);
  const entries = [{ kind: "reply" as const, at: 1, text: "kept" }];
  assert.ok(registry.threads.appendWorkerRead(thread.id, { session: "s1", from: transcriptStart, entries, cursor: { ...transcriptStart, offset: 9 }, reset: false, readAt: 1 }));
  const fake = fakeNode({ autoFinish: false });
  const first = polled(startLoop({ guide: undefined, registry, probes: [fake.probe], ingest, policy: soloPolicy, previewPorts, intervalMs: 10, reconnectMs: 10, log: assert.fail }));
  t.after(() => first.close());
  await until("the spawn runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!);
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running" && registry.threads.pylon(thread.pylonId)?.submitted === null);
  await archivedAgo(registry, shift, thread, archivedDiskHoldMs.person);
  await until("the delete runs", () => fake.running().length === 1);
  await first.close();
  registry.close();

  fake.finish(fake.running()[0]!);
  fake.forgetJobs();
  // As the reviewer synthesized: the node still lists the pylon whose delete it ran and forgot.
  fake.pylons.set(thread.pylonId, listed === "stopped" ? stoppedPylon(thread.pylonId, { checkpoint: `ckpt-${thread.id}-1` }) : runningPylon(thread.pylonId, { bootedAt: new Date(0).toISOString() }));
  const after = openRegistry(path);
  const stale = after.threads.pylon(thread.pylonId)!;
  after.threads.savePylon({ ...stale, submitted: { ...stale.submitted!, notAfter: new Date(Date.now() - 600_000).toISOString() } });
  after.threads.setThreadStatus(thread.id, "active");
  after.threads.recordActivity(thread.id, { human: Date.now() });
  const loop = run(t, after, fake.probe);
  if (listed === "stopped") await until("the resume is sent", () => fake.running().length === 1);
  for (let i = 0; i < 3; i++) await settled(fake, loop);
  assert.notEqual(after.threads.diskDeleteRequestedAt(thread.pylonId), undefined, "a listing alone keeps the disk delete");
  assert.deepEqual(after.threads.workerTranscript(thread.id)?.cursor, { ...transcriptStart, offset: 9 });

  fake.pylons.delete(thread.pylonId);
  fake.announce();
  await until("the disk delete is finished", () => after.threads.diskDeleteRequestedAt(thread.pylonId) === undefined);
  assert.deepEqual(after.threads.workerTranscript(thread.id)?.cursor, transcriptStart);
  assert.deepEqual(after.threads.workerEntries(thread.id), entries);
});
}

test("an old disk resumed after an unarchive before the disk's delete ran drops the disk delete only once it runs", async (t) => {
  const { registry, shift } = shiftedRegistry();
  const thread = seed(registry);
  const cursor = { ...transcriptStart, offset: 9 };
  assert.ok(registry.threads.appendWorkerRead(thread.id, { session: "s1", from: transcriptStart, entries: [], cursor, reset: false, readAt: 1 }));
  const fake = fakeNode({ autoFinish: false });
  let refused = 0;
  const probe: ProbeClient = {
    ...fake.probe,
    async submit(env) {
      if (env.job.kind !== "delete") return fake.probe.submit(env);
      refused++;
      return { rejected: "busy", inFlight: "job-elsewhere" as JobId };
    },
  };
  const loop = run(t, registry, probe);
  await until("the spawn runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!);
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running" && registry.threads.pylon(thread.pylonId)?.submitted === null);
  await archivedAgo(registry, shift, thread, archivedDiskHoldMs.person - 60_000);
  await until("the pause runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!);
  await until("the pause is folded in", () => registry.threads.pylon(thread.pylonId)?.pauses === 1);

  registry.threads.setThreadStatus(thread.id, "active");
  await archivedAgo(registry, shift, thread, archivedDiskHoldMs.person);
  await until("the delete is refused", () => refused > 0 && registry.threads.pylon(thread.pylonId)?.submitted === null);
  assert.notEqual(registry.threads.diskDeleteRequestedAt(thread.pylonId), undefined);
  registry.threads.setThreadStatus(thread.id, "active");
  registry.threads.recordActivity(thread.id, { human: Date.now() });
  await until("the resume runs", () => fake.running().length === 1);
  for (let i = 0; i < 3; i++) await settled(fake, loop);
  assert.notEqual(registry.threads.diskDeleteRequestedAt(thread.pylonId), undefined, "a stopped listing keeps the disk delete");

  fake.finish(fake.running()[0]!);
  await until("the disk delete is dropped", () => registry.threads.diskDeleteRequestedAt(thread.pylonId) === undefined);
  assert.equal(fake.pylons.get(thread.pylonId)?.phase, "running");
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "pause", "spawn resume"]);
  assert.deepEqual(registry.threads.workerTranscript(thread.id)?.cursor, cursor);
});

test("each pass sends its pylons' spawns first and then the template builds recorded for its node", async (t) => {
  const registry = openRegistry(tempDb());
  const thread = seed(registry);
  const key = { project: "acme" as ProjectId, image, setupHash: "s" };
  const inputs = { key, repo: { url: "git@example.com:acme.git", branch: "main", commit: "c".repeat(40) }, preSetup: null, allowedHosts: [], resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 } };
  registry.images.saveTemplate({ id: "tpl-aaaaaaaaaaaa", key, state: "building", on: node, inputs, submitted: null });
  const fake = fakeNode({ autoFinish: false });
  run(t, registry, fake.probe);
  await until("the template build is sent", () => fake.submitted.some((job) => job.kind === "build-template"));
  assert.deepEqual(fake.submitted.map((job) => job.kind), ["spawn", "build-template"]);
  assert.deepEqual(fake.submitted[1], { kind: "build-template", template: "tpl-aaaaaaaaaaaa", inputs });
  assert.equal(registry.threads.pylon(thread.pylonId)!.submitted?.job.kind, "spawn");
});

test("a pylon's spawn goes out while a template build on its node still waits on its GitHub App token", async (t) => {
  const registry = openRegistry(tempDb());
  const thread = seed(registry);
  const key = { project: "acme" as ProjectId, image, setupHash: "s" };
  const inputs = { key, repo: { url: "https://github.com/acme/acme.git", branch: "main", commit: "c".repeat(40) }, preSetup: null, allowedHosts: [], resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 } };
  registry.images.saveTemplate({ id: "tpl-aaaaaaaaaaaa", key, state: "building", on: node, inputs, submitted: null, githubApp: true });
  const fake = fakeNode({ autoFinish: false });
  const token = Promise.withResolvers<string>();
  let asked = 0;
  const logged: string[] = [];
  run(t, registry, fake.probe, { githubAppToken: () => { asked++; return token.promise; }, log: (line) => logged.push(line) });
  await until("the pylon's spawn is sent", () => registry.threads.pylon(thread.pylonId)!.submitted?.job.kind === "spawn");
  await until("the build asked for its token", () => asked > 0);
  assert.deepEqual(fake.submitted.map((job) => job.kind), ["spawn"], "the build waits on its token, and the spawn went first");
  // The pass ends, so the loop can close: the fake probe takes no pylon secret, and the build is tried again.
  token.reject(new Error("no token in this test"));
});

test("a job that fails for good gives up with the probe's message and the end of its log", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: false });
  const logged: string[] = [];
  run(t, registry, fake.probe, { log: (line) => logged.push(line) });
  await until("the spawn runs", () => fake.running().length === 1);

  const setupLines = Array.from({ length: 80 }, (_, i) => `setup line ${i}`);
  const fatal = "fatal: unable to access 'https://github.com/octocat/Spoon-Knife.git/': The requested URL returned error: 403";
  fake.finish(fake.running()[0]!, { code: "setup-failed", message: `  ${thread.pylonId}: Setup exited 128. Read controller logs\n`, logTail: `${[...setupLines, fatal].join("\n")}\n\n` });
  await until("the planner gives up", () => registry.threads.pylon(thread.pylonId)?.failed !== null);

  const failed = registry.threads.pylon(thread.pylonId)!.failed;
  assert.equal(failed, [
    `last job failed with setup-failed, which is not retryable: ${thread.pylonId}: Setup exited 128. Read controller logs`,
    ...setupLines.slice(-59), fatal,
  ].join("\n"));
  assert.deepEqual(logged, [`${thread.pylonId}: the planner gave up: ${failed}`]);
  assert.deepEqual(fake.submitted.map((job) => job.kind), ["spawn"], "a setup failure is not retried");
});

test("a delete that keeps failing gives up with attention, counting only its own failures after the boots that used up the budget", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: false });
  const logged: string[] = [];
  run(t, registry, fake.probe, { log: (line) => logged.push(line) });
  await until("the spawn runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!);
  await until("the spawn is folded in", () => fake.pylons.get(thread.pylonId)?.phase === "running" && registry.threads.pylon(thread.pylonId)?.submitted === null);
  const pylon = () => registry.threads.pylon(thread.pylonId)!;
  registry.threads.savePylon({ ...pylon(), failed: "gave up after 5 failed attempts", attempts: { count: 5, last: { at: 0, code: "deadline", message: "spawn passed its deadline", job: "spawn" } } });
  registry.threads.setThreadStatus(thread.id, "deleted");

  const deadline = { code: "deadline" as const, message: "delete passed its deadline", logTail: "" };
  await until("the delete runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!, deadline);
  await until("the failed delete is counted", () => pylon().attempts.last?.job === "delete");
  assert.equal(pylon().attempts.count, 1, "a delete's first failure counts from one");

  // As four failed deletes leave it, the last long enough ago that its backoff is over.
  registry.threads.savePylon({ ...pylon(), attempts: { count: 4, last: { at: 0, ...deadline, job: "delete" } } });
  await until("the fifth delete runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!, deadline);
  const verdict = "gave up deleting after 5 failed attempts, the last with deadline: delete passed its deadline. It is tried again every 10 min";
  await until("the planner gives up", () => pylon().failed === verdict);
  assert.equal(registry.threads.attention(thread.id), "failed");
  assert.deepEqual(logged, [`${thread.pylonId}: the planner gave up: ${verdict}`]);
  assert.deepEqual(fake.submitted.map((job) => job.kind), ["spawn", "delete", "delete"]);
  assert.ok(fake.pylons.has(thread.pylonId), "the pylon the delete could not remove is still on its node");
});

test("a wake its node has no memory for waits with no attempt counted, and boots once the room frees", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true });
  const loop = run(t, registry, fake.probe);
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  registry.threads.setThreadStatus(thread.id, "archived");
  await until("the pause is folded in", () => registry.threads.pylon(thread.pylonId)?.pauses === 1);

  // Other VMs hold 62 of the node's 64 GiB, so the pylon's 4 GiB would overcommit it.
  fake.memory.committedGiB = 62;
  fake.announce();
  await fake.delivered();
  registry.threads.setThreadStatus(thread.id, "active");
  registry.threads.recordActivity(thread.id, { human: Date.now() });
  await loop.wake(node);
  await loop.wake(node);
  assert.deepEqual(fake.submitted.map((job) => job.kind), ["spawn", "pause"], "the wake waits");
  assert.equal(fake.pylons.get(thread.pylonId)?.phase, "stopped");
  assert.deepEqual(registry.threads.pylon(thread.pylonId)!.attempts, { count: 0, last: null }, "a wait for room is no failed attempt");
  assert.equal(registry.threads.bootHold(thread.pylonId)?.why, "rj-firebat has 62 of 64 GiB of memory committed, and the pylon needs 4 GiB", "the thread's detail says what the wake waits for");

  fake.memory.committedGiB = 60;
  fake.announce();
  await until("the pylon wakes once 4 GiB are free", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  assert.deepEqual(fake.submitted.map((job) => job.kind), ["spawn", "pause", "spawn"]);
  assert.equal(registry.threads.bootHold(thread.pylonId), undefined, "the wake that went out is held no longer");
});

test("a person's pylon past their cap waits, naming the cap and their running threads, and a start or a wake boots once they archive one, while a wake for reading never waits for it", async (t) => {
  const registry = openRegistry(tempDb());
  seedRegistry(registry, { nodes: [node] });
  const alice = "alice@example.com" as Person;
  const bob = "bob@example.com" as Person;
  const own = (owner: Person, title: string) => addThread(registry, { node, boot: { image }, thread: { owner, title } });
  const byPylon = (threads: Thread[]) => [...threads].sort((a, b) => a.pylonId < b.pylonId ? -1 : 1).map((th) => `${th.id} (${th.title})`).join(", ");
  const phase = (th: Thread) => fake.pylons.get(th.pylonId)?.phase;
  const fake = fakeNode({ autoFinish: true });
  const [a1, a2] = [own(alice, "one"), own(alice, "two")];
  const loop = run(t, registry, fake.probe, { people: peopleOf({ [alice]: "admin", [bob]: { role: "engineer", pylonCap: 3 } }) });
  await until("alice's two pylons run", () => phase(a1) === "running" && phase(a2) === "running");

  const a3 = own(alice, "three");
  const bobs = [own(bob, "b1"), own(bob, "b2"), own(bob, "b3")];
  await until("bob's three pylons run, as his cap is three", () => bobs.every((th) => phase(th) === "running"));
  await loop.wake(node);
  assert.equal(phase(a3), undefined, "alice's third start never boots");
  assert.equal(registry.threads.bootHold(a3.pylonId)?.why, `alice@example.com already runs 2 pylons, and may run 2 at once: ${byPylon([a1, a2])}. Archiving one of them frees its place`);
  assert.deepEqual(registry.threads.pylon(a3.pylonId)!.attempts, { count: 0, last: null }, "a wait for the cap is no failed attempt");
  const admitted = [a1, a2, ...bobs].map((th) => th.pylonId);
  await until("the registry's observation counts each admitted pylon as running", () =>
    admitted.every((id) => registry.nodes.node(node)?.observation?.pylons.some((p) => p.pylonId === id && p.phase === "running") === true));
  const observed = registry.nodes.node(node)!.observation!;
  assert.equal(roomLeft(registry, node, observed, observed.capacity, { cpus: 0, memoryGiB: 0, diskGiB: 0 }).pending.memoryGiB, 0, "her held start takes no room from another person's start");

  registry.threads.setThreadStatus(a1.id, "archived");
  await until("alice's third starts once she archives one", () => phase(a3) === "running");
  assert.equal(registry.threads.bootHold(a3.pylonId), undefined);

  registry.threads.setThreadStatus(a1.id, "active");
  registry.threads.recordActivity(a1.id, { human: Date.now() });
  await loop.wake(node);
  await loop.wake(node);
  assert.equal(phase(a1), "stopped", "the wake of her archived thread waits too");
  assert.equal(registry.threads.bootHold(a1.pylonId)?.why, `alice@example.com already runs 2 pylons, and may run 2 at once: ${byPylon([a2, a3])}. Archiving one of them frees its place`);
  registry.threads.setThreadStatus(a2.id, "archived");
  await until("her wake boots once she archives another", () => phase(a1) === "running");
  assert.equal(registry.threads.bootHold(a1.pylonId), undefined);

  await until("her archived pylon pauses", () => phase(a2) === "stopped");
  registry.usage.startUsageBackfill([a2.id], Date.now());
  registry.usage.holdUsageBackfill(a2.id, Date.now());
  await until("a wake to read her archive's usage is no start of hers, so her cap never holds it", () => phase(a2) === "running");
});

test("on a shared install the pylons that wait for memory boot in line, the owner who runs the fewest first and among equals the longest wait, and the wait names the memory short and who holds it", async (t) => {
  const registry = openRegistry(tempDb());
  seedRegistry(registry, { nodes: [node] });
  const [alice, bob, carol] = ["alice@example.com", "bob@example.com", "carol@example.com"] as [Person, Person, Person];
  const now = Date.now();
  const own = (owner: Person, title: string, createdAt: number) => addThread(registry, { node, boot: { image }, thread: { owner, title, createdAt } });
  const fake = fakeNode({ autoFinish: false });
  // Alice's first two spawn in whichever order the pass ticks them.
  const spawns = () => { const ids = fake.submitted.flatMap((job) => job.kind === "spawn" ? [job.pylonId] : []); return [...ids.slice(0, 2).sort(), ...ids.slice(2)]; };
  const spawnOf = (th: Thread) => fake.running().find((id) => registry.threads.pylon(th.pylonId)?.submitted?.jobId === id)!;
  const [a1, a2] = [own(alice, "one", now - 60_000), own(alice, "two", now - 60_000)];
  const loop = run(t, registry, fake.probe, { people: peopleOf({ [alice]: { role: "admin", pylonCap: 3 }, [bob]: "engineer", [carol]: "engineer" }) });
  await until("alice's two spawns go out", () => fake.running().length === 2);
  for (const id of fake.running()) fake.finish(id);
  await until("alice's two pylons run", () => [a1, a2].every((th) => fake.pylons.get(th.pylonId)?.phase === "running"));

  // The node has no memory left, and alice's third start is the oldest to wait for it.
  fake.memory.committedGiB = 64;
  fake.announce();
  await fake.delivered();
  const a3 = own(alice, "three", now - 30_000);
  const b1 = own(bob, "first of bob", now - 20_000);
  const c1 = own(carol, "first of carol", now - 10_000);
  await loop.wake(node);
  await loop.wake(node);
  const first = [a1.pylonId, a2.pylonId].sort();
  assert.deepEqual(spawns(), first, "no start boots on a full node");
  const holders = `The room is held by ${[a1, a2].sort((x, y) => x.pylonId < y.pylonId ? -1 : 1).map((th) => `${alice}'s ${th.id} (${th.title})`).join(", ")}`;
  assert.equal(registry.threads.bootHold(b1.pylonId)?.why, `rj-firebat has 64 of 64 GiB of memory committed, and the pylon needs 4 GiB, so it waits for memory, 4 GiB short. ${holders}`);
  assert.equal(registry.threads.bootHold(c1.pylonId)?.why, `rj-firebat has 64 of 64 GiB of memory committed, and the pylon needs 4 GiB, so it waits for memory, 8 GiB short. ${holders}. Ahead of it in line: ${bob}'s ${b1.id} (first of bob)`);
  assert.equal(registry.threads.bootHold(a3.pylonId)?.why, `rj-firebat has 64 of 64 GiB of memory committed, and the pylon needs 4 GiB, so it waits for memory, 12 GiB short. ${holders}. Ahead of it in line: ${bob}'s ${b1.id} (first of bob), ${carol}'s ${c1.id} (first of carol)`);

  fake.memory.committedGiB = 60;
  fake.announce();
  await until("room for one pylon goes to bob, who runs none and waited longer than carol", () => spawns().length === 3);
  await loop.wake(node);
  await loop.wake(node);
  assert.deepEqual(spawns(), [...first, b1.pylonId], "carol and alice wait while bob's spawn holds the room");

  fake.memory.committedGiB = 64;
  fake.finish(spawnOf(b1));
  await until("bob's pylon runs", () => fake.pylons.get(b1.pylonId)?.phase === "running");
  fake.memory.committedGiB = 60;
  fake.announce();
  await until("the next room goes to carol, who runs none, before alice, who runs two", () => spawns().length === 4);
  await loop.wake(node);
  await loop.wake(node);
  assert.deepEqual(spawns(), [...first, b1.pylonId, c1.pylonId]);
  assert.equal(registry.threads.bootHold(c1.pylonId), undefined, "the start that booted is held no longer");
  assert.match(registry.threads.bootHold(a3.pylonId)?.why ?? "", /so it waits for memory, 4 GiB short\. The room is held by /, "alice's third still waits, and no running pylon paused for it");
  assert.ok([a1, a2, b1].every((th) => fake.pylons.get(th.pylonId)?.phase === "running"));
});

test("on a shared install a start its owner's cap holds is in no line for memory, so it never holds back another person's start", async (t) => {
  const registry = openRegistry(tempDb());
  seedRegistry(registry, { nodes: [node] });
  const [alice, bob] = ["alice@example.com", "bob@example.com"] as [Person, Person];
  const now = Date.now();
  const own = (owner: Person, title: string, createdAt: number) => addThread(registry, { node, boot: { image }, thread: { owner, title, createdAt } });
  const fake = fakeNode({ autoFinish: true });
  const phase = (th: Thread) => fake.pylons.get(th.pylonId)?.phase;
  const [a1, b1] = [own(alice, "a1", now - 60_000), own(bob, "b1", now - 60_000)];
  const loop = run(t, registry, fake.probe, { people: peopleOf({ [alice]: { role: "admin", pylonCap: 1 }, [bob]: "engineer" }) });
  await until("alice and bob each run one", () => phase(a1) === "running" && phase(b1) === "running");
  fake.memory.committedGiB = 60;
  fake.announce();
  await fake.delivered();
  const a2 = own(alice, "a2", now - 30_000);
  await loop.wake(node);
  assert.match(registry.threads.bootHold(a2.pylonId)?.why ?? "", /^alice@example\.com already runs 1 pylons, and may run 1 at once/);
  const b2 = own(bob, "b2", now - 10_000);
  await until("bob's start takes the room alice's older start, held by her cap, cannot", () => phase(b2) === "running");
  assert.equal(phase(a2), undefined);
});

test("on a shared install the place a person's cap frees goes to their start that waited longest, whatever its ID", async (t) => {
  const registry = openRegistry(tempDb());
  seedRegistry(registry, { nodes: [node] });
  const alice = "alice@example.com" as Person;
  const now = Date.now();
  const own = (id: string, title: string, createdAt: number) => addThread(registry, { node, boot: { image }, thread: { id: id as ThreadId, owner: alice, title, createdAt } });
  const fake = fakeNode({ autoFinish: true });
  const phase = (th: Thread) => fake.pylons.get(th.pylonId)?.phase;
  const a = own("th-a00000000000", "a", now - 60_000);
  const loop = run(t, registry, fake.probe, { people: peopleOf({ [alice]: { role: "admin", pylonCap: 1 } }) });
  await until("alice runs her one pylon", () => phase(a) === "running");
  const asked = [own("th-f00000000000", "first", now - 30_000), own("th-e00000000000", "second", now - 20_000), own("th-d00000000000", "third", now - 10_000)];
  await until("her three starts wait for her cap", () => asked.every((th) => /already runs 1 pylons/.test(registry.threads.bootHold(th.pylonId)?.why ?? "")));
  const before = fake.submitted.length;
  const booted = () => fake.submitted.slice(before).flatMap((job) => job.kind === "spawn" ? [job.pylonId] : []);
  for (let gone = a; booted().length < 3;) {
    const count = booted().length;
    registry.threads.setThreadStatus(gone.id, "archived");
    await until(`the place ${gone.title} frees goes to one start`, () => booted().length === count + 1);
    await loop.wake(node);
    await loop.wake(node);
    assert.equal(booted().length, count + 1, "her cap of one boots one start at a time");
    gone = asked.find((th) => th.pylonId === booted().at(-1))!;
  }
  assert.deepEqual(booted(), asked.map((th) => th.pylonId), "they boot in the order she asked for them, not in the order of their IDs");
});

for (const startFirst of [false, true]) test(`on a shared install a person's start and held wake share their cap's place by when each began to wait, the wake by when it was asked for: ${startFirst ? "a start made before the wake was asked" : "a wake asked before the start was made"} goes first`, async (t) => {
  const registry = openRegistry(tempDb());
  seedRegistry(registry, { nodes: [node] });
  const alice = "alice@example.com" as Person;
  const own = (id: string, title: string, createdAt: number) => addThread(registry, { node, boot: { image }, thread: { id: id as ThreadId, owner: alice, title, createdAt } });
  const fake = fakeNode({ autoFinish: true });
  const phase = (th: Thread) => fake.pylons.get(th.pylonId)?.phase;
  const capped = (th: Thread) => /already runs 1 pylons/.test(registry.threads.bootHold(th.pylonId)?.why ?? "");
  const woken = own(startFirst ? "th-100000000000" : "th-f00000000000", "woken", Date.now() - 3_600_000);
  const loop = run(t, registry, fake.probe, { people: peopleOf({ [alice]: { role: "admin", pylonCap: 1 } }) });
  await until("her oldest thread runs", () => phase(woken) === "running");
  registry.threads.setThreadStatus(woken.id, "archived");
  await until("it pauses", () => phase(woken) === "stopped");
  const a = own("th-500000000000", "a", Date.now() - 1_800_000);
  await until("her next thread takes her one place", () => phase(a) === "running");
  const wake = async () => {
    registry.threads.setThreadStatus(woken.id, "active");
    registry.threads.recordActivity(woken.id, { human: Date.now() });
    await until("the wake waits for her cap", () => capped(woken));
  };
  const start = async () => {
    const createdAt = startFirst ? Date.now() - 10_000 : registry.threads.bootHold(woken.pylonId)!.since + 1_000;
    const made = own(startFirst ? "th-f00000000000" : "th-100000000000", "start", createdAt);
    await until("the start waits for her cap", () => capped(made));
    return made;
  };
  let started: Thread;
  if (startFirst) { started = await start(); await wake(); } else { await wake(); started = await start(); }
  await loop.wake(node);
  const before = fake.submitted.length;
  registry.threads.setThreadStatus(a.id, "archived");
  const first = startFirst ? started : woken;
  await until("the place she frees goes to one of them", () => fake.submitted.slice(before).some((job) => job.kind === "spawn"));
  await loop.wake(node);
  await loop.wake(node);
  assert.deepEqual(fake.submitted.slice(before).flatMap((job) => job.kind === "spawn" ? [job.pylonId] : []), [first.pylonId], "the one that began to wait first boots, whatever its ID or when its thread was made");
  assert.ok(capped(first === started ? woken : started), "the other still waits for her cap");
});

test("on a shared install a person's held starts keep their order for a place across a control-plane restart, though no pass of the new process has held them yet", async (t) => {
  const path = tempDb();
  const before = openRegistry(path);
  seedRegistry(before, { nodes: [node] });
  const alice = "alice@example.com" as Person;
  const people = peopleOf({ [alice]: { role: "admin", pylonCap: 1 } });
  const now = Date.now();
  const own = (registry: Registry, id: string, title: string, createdAt: number) => addThread(registry, { node, boot: { image }, thread: { id: id as ThreadId, owner: alice, title, createdAt } });
  const fake = fakeNode({ autoFinish: true });
  const phase = (th: Thread) => fake.pylons.get(th.pylonId)?.phase;
  const a = own(before, "th-a00000000000", "a", now - 60_000);
  const first = polled(startLoop({ guide: undefined, registry: before, probes: [fake.probe], ingest, policy: installPolicy(people), previewPorts, intervalMs: 10, reconnectMs: 10, log: assert.fail }));
  await until("alice runs her one pylon", () => phase(a) === "running");
  const asked = [own(before, "th-f00000000000", "first", now - 30_000), own(before, "th-e00000000000", "second", now - 20_000), own(before, "th-d00000000000", "third", now - 10_000)];
  await until("her three starts wait for her cap", () => asked.every((th) => /already runs 1 pylons/.test(before.threads.bootHold(th.pylonId)?.why ?? "")));
  await first.close();
  before.threads.setThreadStatus(a.id, "archived");
  before.close();
  fake.pylons.set(a.pylonId, stoppedPylon(a.pylonId, { checkpoint: `ckpt-${a.id}-1` as CheckpointId }));

  const after = openRegistry(path);
  const loop = run(t, after, fake.probe, { people });
  const spawned = fake.submitted.length;
  await until("the place her pylon freed while the control plane was down goes to one start", () => fake.submitted.slice(spawned).some((job) => job.kind === "spawn"));
  await loop.wake(node);
  await loop.wake(node);
  assert.deepEqual(fake.submitted.slice(spawned).flatMap((job) => job.kind === "spawn" ? [job.pylonId] : []), [asked[0]!.pylonId], "the restarted control plane's first pass gives it to the start she asked for first");
});

test("on a shared install a person's older start held for its secret takes no place of their cap from their younger start", async (t) => {
  const registry = openRegistry(tempDb());
  seedRegistry(registry, { nodes: [node] });
  const alice = "alice@example.com" as Person;
  const now = Date.now();
  const fake = fakeNode({ autoFinish: true, heldSecrets: [chatgptTokenGrant.name] });
  const phase = (th: Thread) => fake.pylons.get(th.pylonId)?.phase;
  const a = addThread(registry, { node, boot: { image }, thread: { owner: alice, title: "a", createdAt: now - 60_000 } });
  run(t, registry, fake.probe, { people: peopleOf({ [alice]: { role: "admin", pylonCap: 1 } }) });
  await until("alice runs her one pylon", () => phase(a) === "running");
  const secret = addThread(registry, { node, boot: { image, network: { allowedHosts: [], secrets: [chatgptTokenGrant] } }, thread: { owner: alice, title: "secret", createdAt: now - 30_000 } });
  await until("her older start waits for its secret", () => /secret|token/i.test(registry.threads.bootHold(secret.pylonId)?.why ?? ""));
  const younger = addThread(registry, { node, boot: { image }, thread: { owner: alice, title: "younger", createdAt: now - 10_000 } });
  await until("her younger start waits for her cap", () => /already runs 1 pylons/.test(registry.threads.bootHold(younger.pylonId)?.why ?? ""));
  registry.threads.setThreadStatus(a.id, "archived");
  await until("the place goes to the start that can boot in it", () => phase(younger) === "running");
  assert.equal(phase(secret), undefined);
});

test("on a shared install a pylon that stops waiting for memory, as one its boot's secret holds, leaves the line and holds back no one", async (t) => {
  const registry = openRegistry(tempDb());
  seedRegistry(registry, { nodes: [node] });
  const [alice, bob] = ["alice@example.com", "bob@example.com"] as [Person, Person];
  const now = Date.now();
  const own = (owner: Person, title: string, createdAt: number) => addThread(registry, { node, boot: { image }, thread: { owner, title, createdAt } });
  const fake = fakeNode({ autoFinish: true, heldSecrets: [chatgptTokenGrant.name] });
  const phase = (th: Thread) => fake.pylons.get(th.pylonId)?.phase;
  const [a1, b1] = [own(alice, "a1", now - 60_000), own(bob, "b1", now - 60_000)];
  const loop = run(t, registry, fake.probe, { people: peopleOf({ [alice]: "admin", [bob]: "engineer" }) });
  await until("alice and bob each run one", () => phase(a1) === "running" && phase(b1) === "running");
  fake.memory.committedGiB = 64;
  fake.announce();
  await fake.delivered();
  const a2 = own(alice, "a2", now - 30_000);
  await loop.wake(node);
  assert.match(registry.threads.bootHold(a2.pylonId)?.why ?? "", /so it waits for memory/);
  const stored = registry.threads.pylon(a2.pylonId)!;
  registry.threads.savePylon({ ...stored, boot: { ...stored.boot, network: { allowedHosts: [], secrets: [chatgptTokenGrant] } } });
  await until("alice's start waits for its secret now", () => /secret|token/i.test(registry.threads.bootHold(a2.pylonId)?.why ?? ""));
  const b2 = own(bob, "b2", now - 10_000);
  fake.memory.committedGiB = 60;
  fake.announce();
  await until("bob's start takes the room alice's, which waits for its secret, does not", () => phase(b2) === "running");
  assert.equal(phase(a2), undefined);
});

for (const startFirst of [false, true]) test(`on a shared install a waiting wake and a held start share one line: the owner who runs fewer first, and among equals ${startFirst ? "a start made before the wake was held" : "a wake held before the start was made"}`, async (t) => {
  const registry = openRegistry(tempDb());
  seedRegistry(registry, { nodes: [node] });
  const [alice, bob, carol] = ["alice@example.com", "bob@example.com", "carol@example.com"] as [Person, Person, Person];
  const own = (owner: Person, title: string, createdAt: number) => addThread(registry, { node, boot: { image }, thread: { owner, title, createdAt } });
  const fake = fakeNode({ autoFinish: true });
  const phase = (th: Thread) => fake.pylons.get(th.pylonId)?.phase;
  const [a1, b1] = [own(alice, "a1", Date.now() - 3_600_000), own(bob, "b1", Date.now() - 3_600_000)];
  const loop = run(t, registry, fake.probe, { people: peopleOf({ [alice]: { role: "admin", pylonCap: 3 }, [bob]: "engineer", [carol]: "engineer" }) });
  await until("alice and bob each run one", () => phase(a1) === "running" && phase(b1) === "running");
  registry.threads.setThreadStatus(b1.id, "archived");
  await until("bob's pylon pauses", () => phase(b1) === "stopped");
  fake.memory.committedGiB = 64;
  fake.announce();
  await fake.delivered();
  const a2 = own(alice, "a2", Date.now() - 3_000_000);
  const c1 = startFirst ? own(carol, "c1", Date.now() - 1_800_000) : undefined;
  registry.threads.setThreadStatus(b1.id, "active");
  registry.threads.recordActivity(b1.id, { human: Date.now() });
  await until("bob's wake waits for memory", () => /waits for memory/.test(registry.threads.bootHold(b1.pylonId)?.why ?? ""));
  const carols = c1 ?? own(carol, "c1", Date.now() + 1_000);
  await loop.wake(node);
  await loop.wake(node);
  const before = fake.submitted.length;
  fake.memory.committedGiB = 60;
  fake.announce();
  await until("every waiter boots in turn", () => [a2, b1, carols].every((th) => phase(th) === "running"));
  const order = fake.submitted.slice(before).flatMap((job) => job.kind === "spawn" ? [job.pylonId] : []);
  assert.deepEqual(order, startFirst ? [carols.pylonId, b1.pylonId, a2.pylonId] : [b1.pylonId, carols.pylonId, a2.pylonId],
    "alice runs one, so her oldest start goes last, and between bob's wake and carol's start the longer wait goes first");
});

for (const why of ["memory", "cap"] as const) test(`on a shared install a start held for ${why} still boots when room frees after 20 minutes with no person, and the idle rules apply once it has`, async (t) => {
  const { registry, shift } = shiftedRegistry();
  seedRegistry(registry, { nodes: [node] });
  const alice = "alice@example.com" as Person;
  const fake = fakeNode({ autoFinish: true });
  const phase = (th: Thread) => fake.pylons.get(th.pylonId)?.phase;
  const a1 = addThread(registry, { node, boot: { image }, thread: { owner: alice, title: "a1" } });
  const loop = run(t, registry, fake.probe, { people: peopleOf({ [alice]: { role: "admin", pylonCap: why === "cap" ? 1 : 3 } }) });
  await until("alice runs one", () => phase(a1) === "running");
  if (why === "memory") { fake.memory.committedGiB = 64; fake.announce(); await fake.delivered(); }
  const a2 = addThread(registry, { node, boot: { image }, booted: false, thread: { owner: alice, title: "a2", lastAgentActivityAt: 0 } });
  await until(`her start is held for ${why}`, () => (why === "cap" ? /already runs 1 pylons/ : /waits for memory/).test(registry.threads.bootHold(a2.pylonId)?.why ?? ""));
  shift.ms = 25 * 60_000;
  registry.threads.recordActivity(a1.id, { agent: Date.now() + shift.ms });
  await loop.wake(node);
  await loop.wake(node);
  assert.equal(phase(a2), undefined, "25 minutes with no person, and it still waits");
  assert.equal(desiredPhase(registry.threads.thread(a2.id)!, registry.now()), "running", "a start that never booted still wants its pylon");
  if (why === "memory") { fake.memory.committedGiB = 60; fake.announce(); } else registry.threads.setThreadStatus(a1.id, "archived");
  await until("it boots once room frees", () => phase(a2) === "running");
  await until("its first spawn that succeeded marks it booted", () => registry.threads.pylon(a2.pylonId)!.bootedAt !== undefined);
  shift.ms += 25 * 60_000;
  await until("with no person and an agent that never acted, the idle rules pause it", () => phase(a2) === "stopped");
});

for (const end of ["archived", "deleted"] as const) test(`on a shared install a held start whose thread is ${end} gives its place in line up`, async (t) => {
  const { registry, shift } = shiftedRegistry();
  seedRegistry(registry, { nodes: [node] });
  const [alice, bob] = ["alice@example.com", "bob@example.com"] as [Person, Person];
  const fake = fakeNode({ autoFinish: true });
  const phase = (th: Thread) => fake.pylons.get(th.pylonId)?.phase;
  const a1 = addThread(registry, { node, boot: { image }, thread: { owner: alice, title: "a1" } });
  const loop = run(t, registry, fake.probe, { people: peopleOf({ [alice]: "admin", [bob]: "engineer" }) });
  await until("alice runs one", () => phase(a1) === "running");
  fake.memory.committedGiB = 64;
  fake.announce();
  await fake.delivered();
  const b1 = addThread(registry, { node, boot: { image }, booted: false, thread: { owner: bob, title: "b1", createdAt: Date.now() - 60_000 } });
  const a2 = addThread(registry, { node, boot: { image }, booted: false, thread: { owner: alice, title: "a2" } });
  await until("both wait for memory", () => [b1, a2].every((th) => /waits for memory/.test(registry.threads.bootHold(th.pylonId)?.why ?? "")));
  registry.threads.setThreadStatus(b1.id, end);
  shift.ms = 25 * 60_000;
  registry.threads.recordActivity(a1.id, { agent: Date.now() + shift.ms });
  assert.notEqual(desiredPhase(registry.threads.thread(b1.id)!, registry.now()), "running", `a ${end} start no longer wants its pylon`);
  fake.memory.committedGiB = 60;
  fake.announce();
  await until("alice's start takes the room bob's gave up", () => phase(a2) === "running");
  await loop.wake(node);
  assert.equal(phase(b1), undefined);
});

test("a spawn that fails does not mark its pylon booted, and one that succeeds does", async (t) => {
  const registry = openRegistry(tempDb());
  seedRegistry(registry, { nodes: [node] });
  const thread = addThread(registry, { node, boot: { image }, booted: false });
  const fake = fakeNode({ autoFinish: false });
  run(t, registry, fake.probe);
  await until("the spawn runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!, { code: "backend", message: "the boot failed", logTail: "" });
  await until("the failure is folded in", () => registry.threads.pylon(thread.pylonId)!.attempts.count === 1);
  assert.equal(registry.threads.pylon(thread.pylonId)!.bootedAt, undefined);
  assert.equal(registry.threads.thread(thread.id)!.awaitingFirstBoot, true);
  // The retry waits out the first backoff, 5 s after the failure.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 5_000 });
  await until("the spawn is retried", () => fake.running().length === 1, 30_000);
  t.mock.timers.reset();
  fake.finish(fake.running()[0]!);
  await until("the boot is folded in", () => registry.threads.pylon(thread.pylonId)!.bootedAt !== undefined);
  assert.equal(registry.threads.thread(thread.id)!.awaitingFirstBoot, undefined);
});

test("a pylon whose boot outlasts the idle time is not paused as it comes up, so its worker gets its first prompt", async (t) => {
  const { registry, shift } = shiftedRegistry();
  const thread = seed(registry);
  const fake = fakeNode({ autoFinish: false });
  const loop = run(t, registry, fake.probe, { ingest: realIngest });
  await until("the spawn runs", () => fake.running().length === 1);
  // A fresh setup of 25 minutes, past the 20 the start's human activity keeps the thread up.
  shift.ms = 25 * 60_000;
  fake.finish(fake.running()[0]!);
  await until("the boot is folded in", () => fake.pylons.get(thread.pylonId)?.phase === "running" && registry.threads.pylon(thread.pylonId)?.submitted === null);
  await loop.wake(node);
  await loop.wake(node);
  assert.deepEqual(fake.submitted.map((job) => job.kind), ["spawn"], "no pause follows the boot");
});

const kinds = (jobs: readonly Job[]) => jobs.map((job) => job.kind === "spawn" ? `spawn ${job.boot.source.kind}` : job.kind);
/** As pylon-vm fails a fresh boot's setup: the instance, which holds no work, is removed. */
const setupFailed = (pylonId: PylonId, run: number) => ({ code: "setup-failed" as const, message: `${pylonId}: Setup exited 128 (run ${run})`, logTail: "fatal: repository not found" });
/** As pylon-vm fails a resume whose service did not start: the VM stays, broken. */
const serviceFailed = (pylonId: PylonId) => ({
  code: "setup-failed" as const, message: `${pylonId}: Service web was not ready within 30 s`, logTail: "", broken: { detail: "Service web was not ready within 30 s", cause: "services" as const },
});

/** Pauses a running pylon of an archived thread, as the planner does, and folds the pause in. */
async function archive(registry: Registry, fake: ReturnType<typeof fakeNode>, loop: Loop, thread: Thread) {
  registry.threads.setThreadStatus(thread.id, "archived");
  void loop.wake(node);
  await until("the pause runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!);
  await until("the pause is folded in", () => registry.threads.pylon(thread.pylonId)?.pauses === 1);
}

test("a wake for reading that fails after the backfill let go of its pylon fails nothing, and the thread's next wake boots at once", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: false });
  const logged: string[] = [];
  const loop = run(t, registry, fake.probe, { log: (line) => logged.push(line) });
  await until("the spawn runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!);
  await archive(registry, fake, loop, thread);

  registry.usage.startUsageBackfill([thread.id], Date.now());
  registry.usage.holdUsageBackfill(thread.id, Date.now());
  void loop.wake(node);
  await until("the wake for reading runs", () => fake.running().length === 1);
  const wake = fake.submitted.at(-1)!;
  assert.ok(wake.kind === "spawn" && wake.relaunch === false);
  registry.usage.stopUsageBackfill(Date.now());
  fake.finish(fake.running()[0]!, setupFailed(thread.pylonId, 1));
  await until("the failure is folded in", () => registry.threads.pylon(thread.pylonId)!.submitted === null);
  await settled(fake, loop);
  const read = registry.threads.pylon(thread.pylonId)!;
  assert.equal(read.failed, null, "a failure the backfill no longer waits on fails nothing");
  assert.deepEqual(read.attempts, { count: 0, last: null }, "the failed wake for reading is not one of the wake's tries");
  assert.deepEqual(logged, []);

  registry.threads.setThreadStatus(thread.id, "active");
  registry.threads.recordActivity(thread.id, { human: Date.now() });
  void loop.wake(node);
  await until("the thread's wake runs", () => fake.running().length === 1);
  const next = fake.submitted.at(-1)!;
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "pause", "spawn resume", "spawn resume"]);
  assert.ok(next.kind === "spawn" && next.relaunch === undefined, "the wake brings the sessions back");
  fake.finish(fake.running()[0]!, setupFailed(thread.pylonId, 1));
  await until("the wake's failure is folded in", () => registry.threads.pylon(thread.pylonId)!.attempts.last !== null);
  assert.equal(registry.threads.pylon(thread.pylonId)!.attempts.count, 1, "the failed wake for reading is not one of the wake's tries");
});

test("a wake of a pylon whose worker hands back brings no session back, and a wake after the fence lifts does", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: false }, "fix it");
  workerAt(registry, thread.id, "started", { session: "s1" });
  const loop = run(t, registry, fake.probe);
  await until("the spawn runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!);
  await archive(registry, fake, loop, thread);
  const wake = async (pauses: number) => {
    registry.threads.setThreadStatus(thread.id, "active");
    registry.threads.recordActivity(thread.id, { human: Date.now() });
    void loop.wake(node);
    await until("the wake runs", () => fake.running().length === 1);
    const spawn = fake.submitted.at(-1)!;
    fake.finish(fake.running()[0]!);
    await until("the wake is folded in", () => registry.threads.pylon(thread.pylonId)!.submitted === null);
    registry.threads.setThreadStatus(thread.id, "archived");
    void loop.wake(node);
    await until("the pause runs", () => fake.running().length === 1);
    fake.finish(fake.running()[0]!);
    await until("the pause is folded in", () => registry.threads.pylon(thread.pylonId)?.pauses === pauses);
    return spawn;
  };

  assert.ok(registry.threads.fenceWorker(thread.id, Date.now() + 60 * 60_000));
  const fenced = await wake(2);
  assert.ok(fenced.kind === "spawn" && fenced.relaunch === false, "the fenced worker's session stays down");
  assert.ok(registry.threads.liftFence(thread.id));
  const lifted = await wake(3);
  assert.ok(lifted.kind === "spawn" && lifted.relaunch === undefined, "the sessions come back once the fence lifts");
});

test("a record from before failed wakes for reading were kept apart, whose last failure is one, plans the thread's next wake at once", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: false });
  const loop = run(t, registry, fake.probe);
  await until("the spawn runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!);
  await archive(registry, fake, loop, thread);
  const failure = { at: Date.now(), code: "setup-failed" as const, message: "the disk is full" };
  registry.threads.savePylon({ ...registry.threads.pylon(thread.pylonId)!, attempts: upgradeAttempts({ count: 1, last: { ...failure, reading: true } as typeof failure }).attempts });

  registry.threads.setThreadStatus(thread.id, "active");
  registry.threads.recordActivity(thread.id, { human: Date.now() });
  void loop.wake(node);
  await until("the thread's wake runs", () => fake.running().length === 1);
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "pause", "spawn resume"], "a setup-failed wake for reading neither fails the pylon nor holds its wake");
  assert.deepEqual(registry.threads.pylon(thread.pylonId)!.attempts, { count: 0, last: null });
});

test("a wake for reading the planner gives up on, as for an image no online node holds, is an attempt the backfill skips, never a failed pylon", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: false });
  const logged: string[] = [];
  const loop = run(t, registry, fake.probe, { log: (line) => logged.push(line) });
  await until("the spawn runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!);
  await archive(registry, fake, loop, thread);
  const pylon = registry.threads.pylon(thread.pylonId)!;
  registry.threads.savePylon({ ...pylon, boot: { ...pylon.boot, image: "img-111111111111" } });

  registry.usage.startUsageBackfill([thread.id], Date.now());
  registry.usage.holdUsageBackfill(thread.id, Date.now());
  await until("the planner gives up", () => registry.usage.usageBackfillThreads()[0]!.state !== "pending" || registry.threads.pylon(thread.pylonId)!.failed !== null);
  await settled(fake, loop);
  const read = registry.threads.pylon(thread.pylonId)!;
  assert.deepEqual([read.failed, read.attempts], [null, { count: 0, last: null }]);
  assert.deepEqual([registry.usage.usageBackfillThreads()[0]!.state, registry.usage.usageBackfillThreads()[0]!.reason], ["skipped", "the pylon did not boot: artifact-missing: no online node holds img-111111111111"], "the run gives the thread up for it");
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "pause"]);
  assert.deepEqual(logged, []);

  registry.usage.stopUsageBackfill(Date.now());
  await settled(fake, loop);
  assert.equal(registry.threads.pylon(thread.pylonId)!.failed, null, "the paused pylon needs no image");
});

test("a fetch of its image for a wake for reading that fails after the backfill let go of the pylon fails nothing, and the thread's next wake has every try", async (t) => {
  const registry = openRegistry(tempDb());
  const thread = seed(registry);
  const testbench = "infra-testbench" as NodeName;
  const other: ImageId = "img-111111111111";
  registry.nodes.upsertNode({ name: testbench, tailnetHost: "infra-testbench.tail.ts.net", tailnetNodeId: "nTESTBENCH" as TailnetNodeId });
  registry.images.saveImage({ id: other, gondolinBuildId: "b2", builtOn: testbench, builtAt: "2026-10-27T00:00:00Z", sha256: "b".repeat(64), pins: {} } as never, null);
  const fake = fakeNode({ autoFinish: false });
  const peer = fakeNode({ autoFinish: false, node: testbench, artifacts: [image, other] });
  const logged: string[] = [];
  const loop = run(t, registry, [fake.probe, peer.probe], { log: (line) => logged.push(line) });
  await until("the spawn runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!);
  await archive(registry, fake, loop, thread);
  const pylon = registry.threads.pylon(thread.pylonId)!;
  registry.threads.savePylon({ ...pylon, boot: { ...pylon.boot, image: other } });

  registry.usage.startUsageBackfill([thread.id], Date.now());
  registry.usage.holdUsageBackfill(thread.id, Date.now());
  void loop.wake(node);
  await until("the fetch for reading runs", () => fake.running().length === 1);
  assert.equal(fake.submitted.at(-1)!.kind, "fetch-artifact");
  registry.usage.stopUsageBackfill(Date.now());
  fake.finish(fake.running()[0]!, { code: "invalid", message: `${testbench} refuses the copy`, logTail: "" });
  await until("the failure is folded in", () => registry.threads.pylon(thread.pylonId)!.submitted === null);
  await settled(fake, loop);
  const read = registry.threads.pylon(thread.pylonId)!;
  assert.deepEqual([read.failed, read.attempts], [null, { count: 0, last: null }], "a failure the backfill no longer waits on fails nothing");
  assert.deepEqual(logged, []);

  registry.threads.setThreadStatus(thread.id, "active");
  registry.threads.recordActivity(thread.id, { human: Date.now() });
  void loop.wake(node);
  await until("the thread's wake fetches its image", () => fake.running().length === 1);
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "pause", "fetch-artifact", "fetch-artifact"]);
  fake.finish(fake.running()[0]!, { code: "backend", message: "the copy was cut short", logTail: "" });
  await until("the wake's failure is folded in", () => registry.threads.pylon(thread.pylonId)!.attempts.last !== null);
  assert.equal(registry.threads.pylon(thread.pylonId)!.attempts.count, 1, "the failed fetch for reading is not one of the wake's tries");
});

test("a human retry of a pylon whose fresh setup failed spawns it fresh again, and the new setup's failure is the verdict", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: false });
  const loop = run(t, registry, fake.probe, { log: () => {} });
  await until("the spawn runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!, setupFailed(thread.pylonId, 1));
  await until("the planner gives up", () => registry.threads.pylon(thread.pylonId)?.failed !== null);
  assert.equal(fake.pylons.has(thread.pylonId), false, "the node removed the instance, as pylon-vm does");

  assert.equal(registry.threads.retryPylon(thread.pylonId), true);
  assert.equal(registry.threads.pylon(thread.pylonId)!.retrying, true);
  void loop.wake(node);
  await until("a fresh spawn runs", () => fake.running().length === 1 && fake.submitted.length === 2);
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "spawn fresh"], "the new instance runs setup again");
  fake.finish(fake.running()[0]!, setupFailed(thread.pylonId, 2));
  await until("the planner gives up again", () => registry.threads.pylon(thread.pylonId)?.failed !== null);
  const again = registry.threads.pylon(thread.pylonId)!;
  assert.match(again.failed!, /^last job failed with setup-failed, which is not retryable: .*\(run 2\)/);
  assert.equal(again.attempts.count, 1);
  assert.equal(again.retrying, false);
});

test("a retry and a wake boot the size the thread started with, though its project's size changed since", async (t) => {
  const registry = openRegistry(tempDb());
  const thread = seed(registry);
  const sized = { cpus: 4, memoryGiB: 12, diskGiB: 40 };
  const seeded = registry.threads.pylon(thread.pylonId)!;
  // As threadStarter freezes a start's --memory 12 --cpus 4 --disk 40 into the pylon's boot.
  registry.threads.savePylon({ ...seeded, boot: { ...seeded.boot, resources: sized } });
  const fake = fakeNode({ autoFinish: false });
  const loop = run(t, registry, fake.probe, { log: () => {} });
  await until("the spawn runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!, setupFailed(thread.pylonId, 1));
  await until("the planner gives up", () => registry.threads.pylon(thread.pylonId)?.failed !== null);

  registry.projects.editProject(thread.project, (p) => ({ ...p, resources: { cpus: 8, memoryGiB: 16, diskGiB: 80 } }));
  assert.equal(registry.threads.retryPylon(thread.pylonId), true);
  void loop.wake(node);
  await until("the retry's spawn runs", () => fake.running().length === 1 && fake.submitted.length === 2);
  fake.finish(fake.running()[0]!);
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  registry.threads.setThreadStatus(thread.id, "archived");
  await until("the pause runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!);
  await until("the pause is folded in", () => registry.threads.pylon(thread.pylonId)?.pauses === 1);
  registry.threads.setThreadStatus(thread.id, "active");
  registry.threads.recordActivity(thread.id, { human: Date.now() });
  await until("the wake runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!);
  await until("the pylon runs again", () => fake.pylons.get(thread.pylonId)?.phase === "running");

  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "spawn fresh", "pause", "spawn resume"]);
  assert.deepEqual(fake.submitted.flatMap((job) => job.kind === "spawn" ? [job.boot.resources] : []), [sized, sized, sized]);
});

test("a human retry of a pylon broken after a resume pauses it onto its newest disk and resumes that", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: false });
  const loop = run(t, registry, fake.probe, { log: () => {} });
  const next = async (what: string) => {
    await until(what, () => fake.running().length === 1);
    return fake.running()[0]!;
  };
  fake.finish(await next("the first spawn runs"));
  registry.threads.setThreadStatus(thread.id, "archived");
  fake.finish(await next("the pause runs"));
  await until("the pause is folded in", () => registry.threads.pylon(thread.pylonId)?.pauses === 1);
  registry.threads.setThreadStatus(thread.id, "active");
  registry.threads.recordActivity(thread.id, { human: Date.now() });
  fake.finish(await next("the resume runs"), serviceFailed(thread.pylonId));
  await until("the planner gives up", () => registry.threads.pylon(thread.pylonId)?.failed !== null);

  assert.equal(registry.threads.retryPylon(thread.pylonId), true);
  void loop.wake(node);
  fake.finish(await next("the retry's pause runs"));
  fake.finish(await next("the resume after it runs"));
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "pause", "spawn resume", "pause", "spawn resume"], "the disk is never deleted");
  const resumed = fake.submitted.at(-1)!;
  assert.ok(resumed.kind === "spawn" && resumed.boot.source.kind === "resume");
  assert.equal(resumed.boot.source.checkpoint, `ckpt-${thread.id}-2`);
  assert.deepEqual(registry.threads.pylon(thread.pylonId)!.failed, null);
});

test("a broken pylon nobody retried is never replaced, even after an earlier retry", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: false });
  const loop = run(t, registry, fake.probe, { log: () => {} });
  await until("the spawn runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!, setupFailed(thread.pylonId, 1));
  await until("the planner gives up", () => registry.threads.pylon(thread.pylonId)?.failed !== null);
  registry.threads.retryPylon(thread.pylonId);
  void loop.wake(node);
  await until("the fresh spawn runs", () => fake.running().length === 1 && fake.submitted.length === 2);
  fake.finish(fake.running()[0]!);
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  await until("the spawn's success uses up the retry", () => registry.threads.pylon(thread.pylonId)?.retrying === false);

  fake.breakPylon(thread.pylonId, "the controller exited without completing a stop");
  await until("the planner gives up", () => registry.threads.pylon(thread.pylonId)?.failed !== null);
  assert.equal(registry.threads.pylon(thread.pylonId)!.failed, "pylon is broken: the controller exited without completing a stop");
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "spawn fresh"]);
});

test("a retry never deletes a pylon whose checkpoint the registry did not count", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: false });
  const loop = run(t, registry, fake.probe, { log: () => {} });
  const next = async (what: string) => {
    await until(what, () => fake.running().length === 1);
    return fake.running()[0]!;
  };
  fake.finish(await next("the first spawn runs"));
  registry.threads.setThreadStatus(thread.id, "archived");
  fake.finish(await next("the pause runs"));
  await until("the pause is folded in", () => registry.threads.pylon(thread.pylonId)?.pauses === 1);
  // A probe restart that lost the pause's result: settle drops an unknown envelope without counting the pause.
  registry.threads.savePylon({ ...registry.threads.pylon(thread.pylonId)!, pauses: 0 });
  registry.threads.setThreadStatus(thread.id, "active");
  registry.threads.recordActivity(thread.id, { human: Date.now() });
  fake.finish(await next("the resume of the checkpoint runs"), serviceFailed(thread.pylonId));
  await until("the planner gives up", () => registry.threads.pylon(thread.pylonId)?.failed !== null);

  registry.threads.retryPylon(thread.pylonId);
  void loop.wake(node);
  fake.finish(await next("the retry's pause runs"));
  fake.finish(await next("the resume after it runs"));
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "pause", "spawn resume", "pause", "spawn resume"], "nothing deletes the disk with the user's work");
});

test("a retry of a pylon left broken by a fresh setup, as an older backend left it, removes it with a pause and spawns it fresh", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: false });
  // The older backend kept the VM whose first boot's setup failed, so the planner gave up on the broken pylon.
  fake.breakPylon(thread.pylonId, "Setup exited 128. Read controller logs", "setup");
  const loop = run(t, registry, fake.probe, { log: () => {} });
  await until("the planner gives up", () => registry.threads.pylon(thread.pylonId)?.failed !== null);
  assert.equal(registry.threads.pylon(thread.pylonId)!.failed, "pylon is broken: Setup exited 128. Read controller logs");

  assert.equal(registry.threads.retryPylon(thread.pylonId), true);
  void loop.wake(node);
  await until("the retry's pause runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!);
  await until("a fresh spawn runs", () => fake.running().length === 1 && fake.submitted.length === 2);
  assert.equal(fake.pylons.has(thread.pylonId), false, "the pause removed the VM, whose disk had no checkpoint");
  fake.finish(fake.running()[0]!, setupFailed(thread.pylonId, 2));
  await until("the planner gives up again", () => registry.threads.pylon(thread.pylonId)?.failed !== null);
  assert.deepEqual(kinds(fake.submitted), ["pause", "spawn fresh"], "the new instance runs setup again");
  assert.match(registry.threads.pylon(thread.pylonId)!.failed!, /^last job failed with setup-failed, which is not retryable: .*\(run 2\)/);
});

test("an idle pylon whose fresh setup failed fails with the reason and attention, and a retry removes it so its wake runs setup again", async (t) => {
  const registry = openRegistry(tempDb());
  const thread = seed(registry, { lastHumanActivityAt: 0, lastAgentActivityAt: 0 });
  assert.equal(desiredPhase(registry.threads.thread(thread.id)!, registry.now()), "paused", "the thread is idle");
  const fake = fakeNode({ autoFinish: false });
  // A boot whose setup failed after its spawn job passed its deadline, so the planner sees only the broken pylon.
  fake.breakPylon(thread.pylonId, "Setup exited 128. Read controller logs", "setup");
  run(t, registry, fake.probe, { log: () => {} });
  await until("the planner fails the pylon", () => registry.threads.pylon(thread.pylonId)?.failed !== null);
  assert.match(registry.threads.pylon(thread.pylonId)!.failed!, /^pylon is broken: Setup exited 128/);
  assert.equal(registry.threads.attention(thread.id), "failed");
  assert.deepEqual(fake.submitted, [], "nothing removed it unseen");
  registry.threads.retryPylon(thread.pylonId);
  await until("the retry's pause runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!);
  await until("the pause is folded in", () => registry.threads.pylon(thread.pylonId)?.pauses === 1);
  assert.equal(fake.pylons.has(thread.pylonId), false, "no checkpoint holds the failed setup");
  registry.threads.recordActivity(thread.id, { human: Date.now() });
  await until("the wake spawns", () => fake.submitted.length === 2);
  assert.deepEqual(kinds(fake.submitted), ["pause", "spawn fresh"]);
});

test("a retry of a pylon whose checkpoint holds a failed setup boots nothing again, and says to start again", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: false });
  fake.stopOnFailedSetup(thread.pylonId, `ckpt-${thread.id}-1`);
  const loop = run(t, registry, fake.probe, { log: () => {} });
  await until("the resume runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!);
  await until("the planner gives up", () => registry.threads.pylon(thread.pylonId)?.failed !== null);
  assert.match(registry.threads.pylon(thread.pylonId)!.failed!, /^last job failed with setup-failed/);
  assert.deepEqual(fake.pylons.get(thread.pylonId), { pylonId: thread.pylonId, phase: "broken", logTail: "", detail: "Setup exited 128. Read controller logs", cause: "saved-setup" }, "the checkpoint replays its failed setup");

  registry.threads.retryPylon(thread.pylonId);
  void loop.wake(node);
  await until("the planner gives up again", () => registry.threads.pylon(thread.pylonId)?.failed !== null);
  assert.equal(registry.threads.pylon(thread.pylonId)!.failed, "pylon is broken: Setup exited 128. Read controller logs. Its disk holds the failed setup, and every boot of that disk fails the same way, so a retry cannot help. Start again from the project");
  assert.deepEqual(kinds(fake.submitted), ["spawn resume"], "no pause and resume of the poisoned disk");
});

test("a retry made while a pass waits on the probe for another pylon is not undone by that pass", async (t) => {
  const registry = openRegistry(tempDb());
  const [first, second] = [seed(registry), seed(registry)].sort((a, b) => a.pylonId.localeCompare(b.pylonId));
  // The pass ticks the first pylon, whose spawn waits on the probe, before it reaches the failed second one.
  registry.threads.savePylon({ ...registry.threads.pylon(second!.pylonId)!, failed: "gave up after 5 failed attempts", attempts: { count: 5, last: { at: 1, code: "backend", message: "boot failed" } } });
  const fake = fakeNode({ autoFinish: false });
  const release = fake.holdSubmits();
  run(t, registry, fake.probe, { log: () => {} });
  await until("the first pylon's tick waits on its submit", () => registry.threads.pylon(first!.pylonId)?.submitted !== null);

  assert.equal(registry.threads.retryPylon(second!.pylonId), true);
  // A preview changes the second pylon's LiveSpec, so its tick saves the record before planning.
  registry.threads.allocatePreviews(second!.pylonId, ["web"], previewPorts);
  release();
  await until("the second pylon spawns", () => fake.submitted.some((job) => job.kind === "spawn" && job.pylonId === second!.pylonId));
  const retried = registry.threads.pylon(second!.pylonId)!;
  assert.equal(retried.failed, null);
  assert.equal(retried.live.previews.length, 1);
});

test("a pylon moved to another node while a pass waits on the probe for another pylon gets no job from its old node", async (t) => {
  const registry = openRegistry(tempDb());
  const [first, second] = [seed(registry), seed(registry)].sort((a, b) => a.pylonId.localeCompare(b.pylonId));
  registry.threads.savePylon({ ...registry.threads.pylon(second!.pylonId)!, failed: "gave up after 5 failed attempts", attempts: { count: 5, last: { at: 1, code: "backend", message: "boot failed" } } });
  const other = "infra-testbench" as NodeName;
  registry.nodes.upsertNode({ name: other, tailnetHost: "infra-testbench.tail.ts.net", tailnetNodeId: "nTESTBENCH" as TailnetNodeId });
  const fake = fakeNode({ autoFinish: false });
  const release = fake.holdSubmits();
  const loop = run(t, registry, fake.probe, { log: () => {} });
  await until("the first pylon's tick waits on its submit", () => registry.threads.pylon(first!.pylonId)?.submitted !== null);

  const stored = registry.threads.pylon(second!.pylonId)!;
  assert.equal(registry.threads.movePylon(second!.pylonId, node, { node: other, firstBoot: stored.firstBoot, live: stored.live, liveHash: stored.liveHash, placement: { how: "named", node: other }, setup: { how: "fresh", reason: "moved" } }), true);
  release();
  await loop.wake(node);
  assert.deepEqual(fake.submitted.filter((job) => "pylonId" in job && job.pylonId === second!.pylonId), [], "the old node's pass left the moved pylon alone");
  assert.equal(registry.threads.pylon(second!.pylonId)!.node, other);
});

test("a pass over several running pylons reads its node's record at most once", async (t) => {
  const registry = openRegistry(tempDb());
  const threads = [seed(registry), addThread(registry, { node, boot: { image } }), addThread(registry, { node, boot: { image } })];
  let reads = 0;
  const counted: Registry = { ...registry, nodes: { ...registry.nodes, node: (name) => { if (name === node) reads++; return registry.nodes.node(name); } } };
  const fake = fakeNode({ autoFinish: true });
  const loop = run(t, counted, fake.probe, { intervalMs: 60_000 });
  await until("every pylon runs", () => threads.every((th) => fake.pylons.get(th.pylonId)?.phase === "running"));
  await settled(fake, loop);

  reads = 0;
  await loop.wake(node);
  assert.ok(reads <= 1, `the pass read ${node}'s record ${reads} times`);
});

test("a pass over paused pylons that stay paused never weighs its node's room, which reads every pylon on it", async (t) => {
  // rj-firebat on 2026-11-15: each pass asked every stopped pylon whether its node had room, and each answer read every
  // pylon on the node, so a pass grew with the square of the pylons it lists and the control plane's main thread saturated.
  const registry = openRegistry(tempDb());
  seed(registry, { lastAgentActivityAt: 0, lastHumanActivityAt: 0 });
  for (let i = 0; i < 4; i++) addThread(registry, { node, boot: { image }, thread: { lastAgentActivityAt: 0, lastHumanActivityAt: 0 } });
  const paused = registry.threads.storedThreads({ status: ["active", "idle"] });
  const fake = fakeNode({ autoFinish: true });
  for (const th of paused) fake.pylons.set(th.pylonId, stoppedPylon(th.pylonId, { checkpoint: `ckpt-${th.id}-1` as CheckpointId, sessions: null }));
  let weighed = 0;
  const counted: Registry = { ...registry, threads: { ...registry.threads, pylonsWithThreadsOn: (name) => { weighed++; return registry.threads.pylonsWithThreadsOn(name); } } };
  const loop = run(t, counted, fake.probe, { intervalMs: 60_000 });
  await settled(fake, loop);
  weighed = 0;
  await loop.wake(node);
  assert.deepEqual(fake.submitted, [], "every pylon stays paused");
  assert.equal(weighed, 0, `the pass weighed ${node}'s room ${weighed} times`);
});

for (const shared of [false, true]) test(`a pass over a pylon that waits for room reads its node's spawns alone, and not every pylon on it${shared ? ", on a shared install too" : ""}`, async (t) => {
  // rj-firebat on 2026-11-15: one answer to whether a node had room read every pylon the node ever had, with its thread,
  // and took 100 ms. A pylon that waits for room asks on every pass, so the wait must not grow with the node's history.
  const registry = openRegistry(tempDb());
  const thread = seed(registry, shared ? { owner: "alice@example.com" as Person } : {});
  let weighed = 0;
  const counted: Registry = { ...registry, threads: { ...registry.threads,
    pylonsWithThreadsOn: (name) => { weighed++; return registry.threads.pylonsWithThreadsOn(name); },
    pylonsWithStatusOn: (name) => { weighed++; return registry.threads.pylonsWithStatusOn(name); },
    pylonsWithThreadsAmong: (name, ids) => { asked.push(...ids); return registry.threads.pylonsWithThreadsAmong(name, ids); } } };
  const asked: PylonId[] = [];
  const fake = fakeNode({ autoFinish: true });
  const loop = run(t, counted, fake.probe, { intervalMs: 60_000, ...shared && { people: peopleOf({ "alice@example.com": "admin" }) } });
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  registry.threads.setThreadStatus(thread.id, "archived");
  await until("the pause is folded in", () => registry.threads.pylon(thread.pylonId)?.pauses === 1);
  fake.memory.committedGiB = 62;
  fake.announce();
  await fake.delivered();
  registry.threads.setThreadStatus(thread.id, "active");
  registry.threads.recordActivity(thread.id, { human: Date.now() });
  await loop.wake(node);

  // A fresh health read, so the shared wait weighs the host's free memory too.
  if (shared) registry.nodeMetrics.recordHealthSample(node, { at: Date.now(), values: { memAvailable: 60 } });
  weighed = 0;
  asked.length = 0;
  await loop.wake(node);
  assert.deepEqual(fake.submitted.map((job) => job.kind), ["spawn", "pause"], "the wake waits for room");
  assert.equal(weighed, 0, `the pass read every pylon on ${node} ${weighed} times`);
  const stopped = new Set([...fake.pylons.values()].filter((p) => p.phase === "stopped").map((p) => p.pylonId));
  assert.deepEqual(asked.filter((id) => stopped.has(id)), [], "the wait reads no stopped pylon, of which a node may hold its whole history");
});

test("a pass gives the event loop a turn between its pylons, so a request is served between ticks", async (t) => {
  // rj-firebat on 2026-11-15: a pass ran for 2 to 6 s in one turn, so /v1/health and the deployer's 10 s calls timed out.
  const registry = openRegistry(tempDb());
  seed(registry, { lastAgentActivityAt: 0, lastHumanActivityAt: 0 });
  for (let i = 0; i < 4; i++) addThread(registry, { node, boot: { image }, thread: { lastAgentActivityAt: 0, lastHumanActivityAt: 0 } });
  const paused = registry.threads.storedThreads({ status: ["active", "idle"] });
  const fake = fakeNode({ autoFinish: true });
  for (const th of paused) fake.pylons.set(th.pylonId, stoppedPylon(th.pylonId, { checkpoint: `ckpt-${th.id}-1` as CheckpointId, sessions: null }));
  const loop = run(t, registry, fake.probe, { intervalMs: 60_000 });
  await settled(fake, loop);

  let turns = 0;
  let passing = true;
  const turn = () => { if (passing) { turns++; setImmediate(turn); } };
  setImmediate(turn);
  await loop.wake(node);
  passing = false;
  assert.deepEqual(fake.submitted, [], "every pylon stays paused");
  assert.ok(turns >= paused.length - 1, `the event loop got ${turns} turns during a pass over ${paused.length} pylons`);
});

test("a tick that waits on nothing reads its thread once", async (t) => {
  const registry = openRegistry(tempDb());
  const thread = seed(registry);
  let reads = 0;
  const counted: Registry = { ...registry, threads: { ...registry.threads, thread: (id) => { if (id === thread.id) reads++; return registry.threads.thread(id); } } };
  const fake = fakeNode({ autoFinish: true });
  const loop = run(t, counted, fake.probe, { intervalMs: 60_000 });
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running" && registry.threads.pylon(thread.pylonId)?.submitted === null);
  await settled(fake, loop);

  reads = 0;
  await loop.wake(node);
  assert.equal(reads, 1);
});

test("a pylon pauses once its agent turn ends and nobody has used it for a while", async (t) => {
  const registry = openRegistry(tempDb());
  const longAgo = Date.now() - 60 * 60_000;
  const thread = seed(registry, { agentTurnRunning: true, lastAgentActivityAt: longAgo, lastHumanActivityAt: longAgo });
  const fake = fakeNode({ autoFinish: true });
  run(t, registry, fake.probe);
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");

  registry.threads.recordActivity(thread.id, { agentTurnRunning: false });
  await until("the pylon is paused", () => fake.pylons.get(thread.pylonId)?.phase === "stopped");
  assert.deepEqual(fake.submitted.map((job) => job.kind), ["spawn", "pause"]);
});

test("a builder whose resume waits ten minutes keeps its pylon up past the agent idle time, and pauses once the wait and its start are over", async (t) => {
  const registry = openRegistry(tempDb());
  const longAgo = Date.now() - 60 * 60_000;
  const thread = seed(registry, { agentTurnRunning: true, lastAgentActivityAt: longAgo, lastHumanActivityAt: longAgo }, "fix it");
  workerAt(registry, thread.id, "started", { session: "s1" });
  const fake = fakeNode({ autoFinish: true });
  const loop = run(t, registry, fake.probe);
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  const since = Date.now() - 9 * 60_000;
  registry.threads.recordActivity(thread.id, { agentTurnRunning: false, agent: since });
  registry.threads.saveWorkerResume(thread.id, { state: "waiting", turn: since, count: 2, from: since, due: since + 10 * 60_000 });
  for (let pass = 0; pass < 20; pass++) {
    await settled(fake, loop);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(fake.pylons.get(thread.pylonId)?.phase, "running", "nine minutes into its ten-minute wait, past the five idle ones");
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh"]);
  const over = Date.now() - 21 * 60_000;
  registry.threads.saveWorkerResume(thread.id, { state: "waiting", turn: over, count: 2, from: over, due: over + 10 * 60_000 });
  await until("the pylon pauses once the hold is over", () => fake.pylons.get(thread.pylonId)?.phase === "stopped");
});

/**
 * A thread nobody has used for an hour, whose node the control plane last saw with the pylon as `before`, and which
 * comes back from a reboot with it as `after`.
 */
function rebooted(t: import("node:test").TestContext, before: "running" | "stopped", after: (thread: Thread) => PylonObservation, archived = false) {
  const registry = openRegistry(tempDb());
  const longAgo = Date.now() - 60 * 60_000;
  const thread = seed(registry, { lastAgentActivityAt: longAgo, lastHumanActivityAt: longAgo });
  if (archived) registry.threads.setThreadStatus(thread.id, "archived");
  const seen = before === "running" ? runningPylon(thread.pylonId) : stoppedPylon(thread.pylonId, { checkpoint: `ckpt-${thread.id}-1` });
  registry.threads.ingested(testObservation(node, { artifacts: [image], pylons: [seen] }), []);
  const fake = fakeNode({ autoFinish: true });
  fake.pylons.set(thread.pylonId, after(thread));
  const loop = run(t, registry, fake.probe, { ingest: realIngest });
  return { registry, thread, fake, loop, longAgo };
}

test("an idle thread whose running pylon a reboot paused wakes from the shutdown's checkpoint, as agent activity", async (t) => {
  let checkpoint: CheckpointId | undefined;
  const { registry, thread, fake, longAgo } = rebooted(t, "running", ({ id, pylonId }) => {
    checkpoint = `ckpt-${id}-shutdown-1800000000000`;
    return { ...stoppedPylon(pylonId, { checkpoint, sessions: null }), wakeAfterBoot: true };
  });
  await until("the pylon runs again", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  assert.deepEqual(kinds(fake.submitted), ["spawn resume"]);
  const resume = fake.submitted[0]!;
  assert.ok(resume.kind === "spawn" && resume.boot.source.kind === "resume" && resume.boot.source.checkpoint === checkpoint, JSON.stringify(resume));
  assert.ok(registry.threads.thread(thread.id)!.lastAgentActivityAt > longAgo, "the wake is agent activity");
  assert.equal(registry.threads.thread(thread.id)!.lastHumanActivityAt, longAgo, "and no person's");
});

test("an archived thread's pylon that a reboot paused stays paused, though the node marks it for a wake", async (t) => {
  const { fake, loop } = rebooted(t, "running", ({ id, pylonId }) => ({ ...stoppedPylon(pylonId, { checkpoint: `ckpt-${id}-shutdown-1800000000000` }), wakeAfterBoot: true }), true);
  await settled(fake, loop);
  await settled(fake, loop);
  assert.deepEqual(fake.submitted, []);
});

test("an idle thread whose pylon was paused before the reboot, which the node does not mark, stays paused", async (t) => {
  const { fake, loop } = rebooted(t, "stopped", ({ id, pylonId }) => stoppedPylon(pylonId, { checkpoint: `ckpt-${id}-1` }));
  await settled(fake, loop);
  await settled(fake, loop);
  assert.deepEqual(fake.submitted, []);
});

test("a probe draining for its node's shutdown refuses a spawn, which counts no attempt and goes again once the node is back", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true });
  let draining = true;
  let refused = 0;
  const probe: ProbeClient = {
    ...fake.probe,
    async submit(env) {
      if (!draining) return fake.probe.submit(env);
      refused++;
      return { rejected: "draining" };
    },
  };
  run(t, registry, probe);
  await until("the probe refused the spawn twice", () => refused >= 2);
  assert.deepEqual(registry.threads.pylon(thread.pylonId)!.attempts, { count: 0, last: null });
  assert.equal(registry.threads.pylon(thread.pylonId)!.failed, null);
  draining = false;
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh"]);
});

test("an unreachable node gets no jobs, is recorded offline after the grace period, and catches up when it returns", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true });
  fake.disconnect();
  run(t, registry, fake.probe, { offlineAfterMs: 30 });

  registry.threads.apply({ record: "node", node, state: "online", capacity: testCapacity({ memoryGiB: 1, diskFreeGiB: 1 }) });
  await until("the node is recorded offline", () => registry.nodes.node(node)?.state === "offline");
  assert.equal(fake.submitted.length, 0);

  fake.reconnect();
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  assert.equal(registry.nodes.node(node)?.state, "online");
  assert.deepEqual(fake.submitted.map((job) => job.kind), ["spawn"]);
});

test("an unreachable node gets no delete for a pylon archived 24 hours ago, and gets it once it returns", async (t) => {
  const { registry, shift } = shiftedRegistry();
  const thread = seed(registry);
  await archivedAgo(registry, shift, thread, archivedDiskHoldMs.person);
  const fake = fakeNode({ autoFinish: true });
  fake.pylons.set(thread.pylonId, stoppedPylon(thread.pylonId, { checkpoint: `ckpt-${thread.id}-1` }));
  fake.disconnect();
  run(t, registry, fake.probe, { offlineAfterMs: 30 });

  registry.threads.apply({ record: "node", node, state: "online", capacity: testCapacity({ memoryGiB: 1, diskFreeGiB: 1 }) });
  await until("the node is recorded offline", () => registry.nodes.node(node)?.state === "offline");
  assert.equal(fake.submitted.length, 0);

  fake.reconnect();
  await until("the pylon is gone", () => !fake.pylons.has(thread.pylonId));
  assert.deepEqual(kinds(fake.submitted), ["delete"]);
  assert.equal(registry.threads.thread(thread.id)?.status, "archived");
});

test("with the real ingest, a pylon's sessions reach the registry and a working one keeps the pylon up", async (t) => {
  const registry = openRegistry(tempDb());
  const longAgo = Date.now() - 60 * 60_000;
  const thread = seed(registry, { agentTurnRunning: true, lastAgentActivityAt: longAgo, lastHumanActivityAt: longAgo });
  const fake = fakeNode({ autoFinish: true });
  const loop = run(t, registry, fake.probe, { ingest: realIngest });
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");

  const working: SessionFact = { id: "p1", state: "running", terminal: "p1", harness: "pi", harnessSessionId: "s.jsonl", status: "working", title: "plan" };
  fake.setSessions(thread.pylonId, [working]);
  await until("the session is recorded", () => registry.threads.sessions(thread.pylonId).length === 1);
  assert.deepEqual(registry.threads.sessions(thread.pylonId), [{ pylon: thread.pylonId, ...working, message: null }]);
  assert.ok(registry.threads.thread(thread.id)!.lastAgentActivityAt > longAgo);

  // The turn ends, but the working session counts as agent activity, so the pylon stays up.
  registry.threads.recordActivity(thread.id, { agentTurnRunning: false });
  await settled(fake, loop);
  assert.equal(fake.pylons.get(thread.pylonId)?.phase, "running");

  // Sessions the probe could not read leave the registry as it was, and the next read is diffed against the last one.
  fake.setSessions(thread.pylonId, null);
  await settled(fake, loop);
  assert.deepEqual(registry.threads.sessions(thread.pylonId), [{ pylon: thread.pylonId, ...working, message: null }]);

  fake.setSessions(thread.pylonId, []);
  await until("the closed session is removed", () => registry.threads.sessions(thread.pylonId).length === 0);
  assert.deepEqual(nodePylons(registry, registry.nodes.node(fake.probe.node)!)?.orphaned, []);
});

test("with the real ingest, a paused pylon lists its sessions as paused, and once it runs again they run, with the status each read gives", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true });
  run(t, registry, fake.probe, { ingest: realIngest });
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  const review: SessionFact = { id: "t1", state: "running", terminal: "t1", harness: "claude-code", harnessSessionId: "s1", status: "working", title: "review" };
  fake.setSessions(thread.pylonId, [review]);
  await until("the session is recorded", () => registry.threads.sessions(thread.pylonId).length === 1);

  registry.threads.setThreadStatus(thread.id, "archived");
  await until("the pause is folded in", () => registry.threads.pylon(thread.pylonId)?.pauses === 1 && registry.threads.sessions(thread.pylonId)[0]?.state === "paused");
  assert.deepEqual(registry.threads.sessions(thread.pylonId), [{ pylon: thread.pylonId, ...review, state: "paused", message: null }], "it keeps its terminal and its last status");

  registry.threads.setThreadStatus(thread.id, "active");
  registry.threads.recordActivity(thread.id, { human: Date.now() });
  await until("the pylon runs again", () => registry.nodes.node(node)!.observation?.pylons.find((p) => p.pylonId === thread.pylonId)?.phase === "running");
  // Its sessions are not read yet, so the stored observation knows none, and the session runs in its terminal, its status unknown.
  const stored = registry.nodes.node(node)!.observation!.pylons.find((p) => p.pylonId === thread.pylonId);
  assert.ok(stored?.phase === "running" && stored.sessions === null);
  assert.deepEqual(registry.threads.sessions(thread.pylonId), [{ pylon: thread.pylonId, ...review, status: "unknown", message: null }]);

  const moved: SessionFact = { ...review, id: "t3", terminal: "t3", status: "working" };
  fake.setSessions(thread.pylonId, [moved]);
  await until("the relaunched session replaces the resumed one", () => registry.threads.sessions(thread.pylonId)[0]?.id === "t3");
  assert.deepEqual(registry.threads.sessions(thread.pylonId), [{ pylon: thread.pylonId, ...moved, message: null }]);
  fake.setSessions(thread.pylonId, [{ ...moved, status: "idle" }]);
  await until("its turn ends", () => registry.threads.sessions(thread.pylonId)[0]?.status === "idle");
  assert.equal(registry.threads.sessions(thread.pylonId)[0]?.state, "running");
});

test("a restarted control plane writes each pylon's session list on its first observation, though the stored one has the same list", async (t) => {
  const path = tempDb();
  const fake = fakeNode({ autoFinish: true });
  const before = openRegistry(path);
  const thread = seed(before);
  const first = polled(startLoop({ guide: undefined, registry: before, probes: [fake.probe], ingest: realIngest, policy: soloPolicy, previewPorts, intervalMs: 10, reconnectMs: 10, log: assert.fail }));
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  const review: SessionFact = { id: "t1", state: "running", terminal: "t1", harness: "claude-code", harnessSessionId: "s1", status: "idle", title: "review" };
  fake.setSessions(thread.pylonId, [review]);
  await until("the session is recorded", () => before.threads.sessions(thread.pylonId).length === 1);
  before.threads.setThreadStatus(thread.id, "archived");
  await until("the pause is folded in", () => before.threads.pylon(thread.pylonId)?.pauses === 1 && before.threads.sessions(thread.pylonId)[0]?.state === "paused");
  await first.close();
  // As a control plane from before paused sessions left it: the observation with the paused list, and no rows.
  before.threads.ingested(before.nodes.node(node)!.observation!, [{ record: "sessions", pylonId: thread.pylonId, sessions: [] }]);
  before.close();

  const after = openRegistry(path);
  run(t, after, fake.probe, { ingest: realIngest });
  await until("the paused list is written again", () => after.threads.sessions(thread.pylonId).length === 1);
  assert.deepEqual(after.threads.sessions(thread.pylonId).map((s) => [s.id, s.state]), [["t1", "paused"]]);
});

test("with the real ingest, sessions the probe could not read record no agent activity", async (t) => {
  const registry = openRegistry(tempDb());
  const longAgo = Date.now() - 60 * 60_000;
  const thread = seed(registry, { agentTurnRunning: true, lastAgentActivityAt: longAgo, lastHumanActivityAt: longAgo });
  const fake = fakeNode({ autoFinish: true });
  const loop = run(t, registry, fake.probe, { ingest: realIngest });
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");

  const working: SessionFact = { id: "p1", state: "running", terminal: "p1", harness: "pi", harnessSessionId: "s.jsonl", status: "working" };
  fake.setSessions(thread.pylonId, [working]);
  await until("the working session counts as agent activity", () => registry.threads.thread(thread.id)!.lastAgentActivityAt > longAgo);
  const seen = registry.threads.thread(thread.id)!.lastAgentActivityAt;

  // The stored observation still lists the working session, but only a fresh read of it is activity.
  for (let i = 0; i < 2; i++) {
    fake.setSessions(thread.pylonId, null);
    await settled(fake, loop);
    assert.equal(registry.threads.thread(thread.id)!.lastAgentActivityAt, seen);
  }
  fake.setSessions(thread.pylonId, [working]);
  await until("a fresh read is activity again", () => registry.threads.thread(thread.id)!.lastAgentActivityAt > seen);
});

test("services the probe could not read change nothing: the next diff sees the last list read", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true });
  const servicesOf = (o: PylonObservation | "absent" | undefined) => o !== undefined && o !== "absent" && o.phase === "running" ? o.services : undefined;
  /** Per snapshot, the services read, and those of the last observation it is diffed against. */
  const seen: { read: readonly ServiceFact[] | null | undefined; before: readonly ServiceFact[] | null | undefined }[] = [];
  run(t, registry, fake.probe, {
    ingest: (event, eventNode, known, now, unlisted, counts) => {
      if (event.type === "snapshot") {
        seen.push({ read: servicesOf(event.observation.pylons.find((p) => p.pylonId === thread.pylonId)), before: servicesOf(known.get(thread.pylonId)) });
      }
      return ingest(event, eventNode, known, now, unlisted, counts);
    },
  });
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  const web: ServiceFact = { name: "web", state: "ready", port: 8000, declared: true, wantsPreview: true };
  for (const services of [[web], null, null, [web]]) fake.setServices(thread.pylonId, services);
  // The spawn that publishes web's preview sends its own snapshot, which can land after these four.
  const sent = JSON.stringify([[web], null, null, [web]]);
  const at = () => seen.findIndex((_, i) => JSON.stringify(seen.slice(i, i + 4).map((s) => s.read)) === sent);
  await until("the four reads are ingested", () => at() !== -1);
  assert.deepEqual(seen.slice(at() + 1, at() + 4).map((s) => s.before), [[web], [web], [web]], "a null read is diffed as the list read before it, never as none");
});

test("listening ports the probe could not read are stored as unknown, not as the ports read before", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true });
  run(t, registry, fake.probe);
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  const stored = () => {
    const pylon = registry.nodes.node(node)!.observation?.pylons.find((p) => p.pylonId === thread.pylonId);
    return pylon?.phase === "running" ? pylon.listening : undefined;
  };
  fake.setListening(thread.pylonId, [{ port: 3000 }]);
  await until("port 3000 is stored", () => JSON.stringify(stored()) === JSON.stringify([{ port: 3000 }]));
  fake.setListening(thread.pylonId, null);
  await until("the unread ports are stored as unknown", () => stored() === null);
});

test("a node that goes quiet, as a sleeping one does, is treated as unreachable", async (t) => {
  const registry = openRegistry(tempDb());
  seed(registry);
  const fake = fakeNode({ autoFinish: true });
  // The stream stays open and silent after its first snapshot, and the node takes no calls.
  const asleep: ProbeClient = { ...fake.probe, observe: async function* (signal) {
    for await (const event of fake.probe.observe(signal)) {
      yield event;
      fake.disconnect();
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      return;
    }
  } };
  run(t, registry, asleep, { silenceMs: 30, offlineAfterMs: 30 });
  await until("the node is online", () => registry.nodes.node(node)?.state === "online");
  await until("the node is recorded offline", () => registry.nodes.node(node)?.state === "offline");
});

test("each snapshot is ingested against the last observation ingested for each known pylon", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true });
  const previous: string[][] = [];
  run(t, registry, fake.probe, {
    ingest: (event, eventNode, known, now, unlisted, counts) => {
      if (event.type === "snapshot") {
        assert.deepEqual([...known.keys()], [thread.pylonId]);
        previous.push([...known.values()].map((o) => o === "absent" ? "absent" : o.phase));
      }
      return ingest(event, eventNode, known, now, unlisted, counts);
    },
  });
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  registry.threads.setThreadStatus(thread.id, "archived");
  await until("the pause is folded in", () => registry.threads.pylon(thread.pylonId)?.pauses === 1);
  await until("the snapshot after the pause is ingested", () => previous.length === 3);
  // On connect nothing was observed yet, after the spawn the last observation had no pylon, and after the pause it ran.
  assert.deepEqual(previous, [["absent"], ["absent"], ["running"]]);
});

test("a snapshot's journal applies each report past the node's receipt in order, and the reports before it change nothing", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: false });
  const loop = run(t, registry, fake.probe, { ingest: realIngest });
  const at = Date.now();
  const report = (sequence: number, kind: ReportedEvent["event"]["kind"], session: string, offset: number): ReportedEvent =>
    ({ sequence, pylon: thread.pylonId, time: at + offset, event: { kind, session, at: at + offset } });
  const started = report(1, "session.turn-started", "s1", 0);
  fake.send({ type: "session-event", report: started });
  await settled(fake, loop);
  assert.equal(registry.threads.thread(thread.id)!.working, true);

  const ended = report(2, "session.turn-ended", "s1", 1);
  const waiting = report(3, "session.waiting", "s2", 2);
  fake.announce([started, ended, waiting]);
  await settled(fake, loop);
  const after = registry.threads.thread(thread.id)!;
  assert.equal(after.working, false);
  assert.equal(after.sessionWaiting, true);

  // The next snapshot replays all three, and a live report that came after them still applies.
  fake.announce([started, ended, waiting]);
  fake.send({ type: "session-event", report: report(4, "session.turn-ended", "s2", 3) });
  await settled(fake, loop);
  const last = registry.threads.thread(thread.id)!;
  assert.equal(last.working, false);
  assert.equal(last.sessionWaiting, undefined);
});

test("session, job and preview-hit events apply their writes and leave the stored observation as the last snapshot stored it", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: false });
  const loop = run(t, registry, fake.probe, { ingest: realIngest });
  await until("the spawn's job event is ingested", () => registry.threads.job(thread.pylonId)?.state === "running");
  await settled(fake, loop);
  const stored = registry.nodes.node(node)!.observation;
  assert.deepEqual(stored?.jobs, [], "the job event came after the snapshot");

  const hit = Date.now() + 1000;
  fake.send({ type: "preview-hit", pylonId: thread.pylonId, service: "web", at: new Date(hit).toISOString(), login: null });
  fake.send({ type: "session-event", report: { sequence: 1, pylon: thread.pylonId, time: hit, event: { kind: "session.turn-started", session: "s1", at: hit } } });
  await settled(fake, loop);
  assert.equal(registry.threads.thread(thread.id)!.lastHumanActivityAt, hit);
  assert.equal(registry.threads.thread(thread.id)!.working, true);
  assert.deepEqual(registry.nodes.node(node)!.observation, stored);
});

test("on a shared install only the owner's preview hit counts as human activity, and on a solo install every hit does", async (t) => {
  const alice = "alice@example.com" as Person;
  const human = async (people: People | undefined, logins: readonly (string | null)[]) => {
    const registry = openRegistry(tempDb());
    seedRegistry(registry, { nodes: [node] });
    const thread = addThread(registry, { node, boot: { image }, thread: { owner: alice, lastHumanActivityAt: 1 } });
    const fake = fakeNode({ autoFinish: false });
    const loop = run(t, registry, fake.probe, { ingest: realIngest, ...(people === undefined ? {} : { people }) });
    await settled(fake, loop);
    const seen: number[] = [];
    for (const [i, login] of logins.entries()) {
      fake.send({ type: "preview-hit", pylonId: thread.pylonId, service: "web", at: new Date(1_000 * (i + 2)).toISOString(), login });
      await settled(fake, loop);
      seen.push(registry.threads.thread(thread.id)!.lastHumanActivityAt);
    }
    return seen;
  };
  const shared = peopleOf({ [alice]: "admin", "bob@example.com": "engineer" });
  assert.deepEqual(await human(shared, ["bob@example.com", null, alice]), [1, 1, 4_000], "bob's hit and a hit with no login leave alice's idle clock alone, and alice's moves it");
  assert.deepEqual(await human(undefined, ["bob@example.com", null]), [2_000, 3_000], "a solo install counts every hit, with a login or without");
});

test("a job in flight survives a control-plane restart: the new process asks the probe and sends nothing twice", async (t) => {
  const path = tempDb();
  const fake = fakeNode({ autoFinish: false });

  const before = openRegistry(path);
  const thread = seed(before);
  const first = polled(startLoop({ guide: undefined, registry: before, probes: [fake.probe], ingest, policy: soloPolicy, previewPorts, intervalMs: 10, reconnectMs: 10, log: assert.fail }));
  await until("the spawn is accepted", () => fake.running().length === 1);
  await first.close();
  before.close();

  const after = openRegistry(path);
  assert.equal(after.threads.pylon(thread.pylonId)?.submitted?.jobId, fake.running()[0]);
  const loop = run(t, after, fake.probe);
  await loop.wake(node);
  await loop.wake(node);
  assert.equal(fake.submitted.length, 1, "no job is sent while the first one runs");

  fake.finish(fake.running()[0]!);
  await until("the finished job is folded in", () => after.threads.pylon(thread.pylonId)?.submitted === null);
  await loop.wake(node);
  assert.equal(fake.pylons.get(thread.pylonId)?.phase, "running");
  assert.deepEqual(fake.submitted.map((job) => job.kind), ["spawn"]);
});

test("an envelope saved by a control plane that died mid-submit holds the pylon until it expires", async (t) => {
  const registry = openRegistry(tempDb());
  const thread = seed(registry);
  const pylon = registry.threads.pylon(thread.pylonId)!;
  // The request may still be on its way to the probe, so a new job could land before it.
  const inTransit = envelope({ kind: "delete", pylonId: thread.pylonId }, node, Date.now());
  registry.threads.savePylon({ ...pylon, submitted: inTransit });
  const fake = fakeNode({ autoFinish: true });
  const loop = run(t, registry, fake.probe);
  await until("the node is online", () => registry.nodes.node(node)?.state === "online");
  await loop.wake(node);
  await loop.wake(node);
  assert.equal(fake.submitted.length, 0);
  assert.equal(registry.threads.pylon(thread.pylonId)?.submitted?.jobId, inTransit.jobId);

  // Past notAfter the probe refuses it, so it can never run. It is dropped without counting an attempt.
  const expired = envelope({ kind: "delete", pylonId: thread.pylonId }, node, Date.now() - 31_000);
  registry.threads.savePylon({ ...pylon, submitted: expired });
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  assert.deepEqual(fake.submitted.map((job) => job.kind), ["spawn"]);
  assert.equal(registry.threads.pylon(thread.pylonId)?.attempts.count, 0);
});

/**
 * A loop over rj-firebat and infra-testbench whose only timer never fires within a test. rj-firebat holds a pylon whose
 * envelope may still be on its way to the probe, so each of its passes asks the probe about that job once. Once `hold`
 * is called, each lookup waits for the test to release it.
 */
async function heldLoop(t: import("node:test").TestContext) {
  const registry = openRegistry(tempDb());
  const thread = seed(registry);
  registry.threads.savePylon({ ...registry.threads.pylon(thread.pylonId)!, submitted: envelope({ kind: "delete", pylonId: thread.pylonId }, node, Date.now()) });
  const testbench = "infra-testbench" as NodeName;
  registry.nodes.upsertNode({ name: testbench, tailnetHost: "infra-testbench.tail.ts.net", tailnetNodeId: "nTESTBENCH" as TailnetNodeId });
  const fake = fakeNode({ autoFinish: false });
  const other = fakeNode({ autoFinish: false, node: testbench });
  const lookups: { began: PromiseWithResolvers<void>; released: PromiseWithResolvers<void> }[] = [];
  const nth = (i: number) => lookups[i] ??= { began: Promise.withResolvers(), released: Promise.withResolvers() };
  let count = 0;
  let holding = false;
  const probe: ProbeClient = {
    ...fake.probe,
    async job(jobId) {
      const lookup = nth(count++);
      lookup.began.resolve();
      if (holding) await lookup.released.promise;
      return fake.probe.job(jobId);
    },
  };
  const loop = run(t, registry, [probe, other.probe], { intervalMs: 600_000 });
  await other.delivered();
  await settled(fake, loop);
  assert.equal(registry.nodes.node(node)?.state, "online");
  count = 0;
  lookups.length = 0;
  return {
    loop, testbench,
    get passes() { return count; },
    hold() { holding = true; },
    began: (i: number) => nth(i).began.promise,
    release: (i: number) => nth(i).released.resolve(),
    free() { holding = false; for (const lookup of lookups) lookup.released.resolve(); },
  };
}

test("wakes of a node during its pass give exactly one more pass after it, and resolve once that pass has finished", async (t) => {
  const h = await heldLoop(t);
  h.hold();
  const first = h.loop.wake(node);
  await h.began(0);
  const second = watch(h.loop.wake(node));
  void h.loop.wake(node);
  void h.loop.wake(node);
  h.release(0);
  await Promise.race([h.began(1), first]);
  assert.equal(h.passes, 2, "another pass began after the one the wakes came during");
  assert.equal(await second(), false, "a wake waits for the pass that began after it");
  h.free();
  await first;
  assert.equal(await second(), true);
  assert.equal(h.passes, 2, "three wakes during one pass gave one more pass");
});

test("a wake of one node does not wait for another node's pass, and a wake of an unknown node resolves at once", async (t) => {
  const h = await heldLoop(t);
  h.hold();
  const first = h.loop.wake(node);
  await h.began(0);
  assert.equal(await watch(h.loop.wake(h.testbench))(), true, "infra-testbench's pass ran while rj-firebat's waits");
  assert.equal(await watch(h.loop.wake("rj-nuc" as NodeName))(), true);
  assert.equal(h.passes, 1, "neither wake ran a pass of rj-firebat");
  h.free();
  await first;
});

test("a wake after close resolves at once and runs no pass", async (t) => {
  const h = await heldLoop(t);
  await h.loop.close();
  await h.loop.wake(node);
  assert.equal(h.passes, 0);
});

test("close waits for the pass in flight, and a wake asked for during that pass runs no other", async (t) => {
  const h = await heldLoop(t);
  h.hold();
  const first = h.loop.wake(node);
  await h.began(0);
  void h.loop.wake(node);
  const closed = watch(h.loop.close());
  assert.equal(await closed(), false);
  h.free();
  await first;
  assert.equal(await closed(), true);
  assert.equal(h.passes, 1);
});

const web: ServiceFact = { name: "web", state: "ready", port: 8000, declared: true, wantsPreview: true };
const overlayFile = (live: LiveSpec | undefined, path: string) => live?.overlay.find((f) => f.path === path)?.content ?? "";
const previewsIn = (live: LiveSpec | undefined) => JSON.parse(overlayFile(live, "/home/user/.nexus/pylon.json")).previews;

test("a service that wants a preview gets a port, and the next spawn publishes it with an overlay that names its URL", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true });
  run(t, registry, fake.probe, { ingest: realIngest });
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  assert.deepEqual(previewsIn(fake.lives.get(thread.pylonId)), [], "the first spawn already carries the overlay");

  const worker: ServiceFact = { name: "worker", state: "ready", port: 9000, declared: true, wantsPreview: false };
  fake.setServices(thread.pylonId, [web, worker]);
  await until("the preview is ready", () => registry.threads.previews(thread.pylonId).some((p) => p.ready));

  assert.deepEqual(registry.threads.previews(thread.pylonId), [{ pylon: thread.pylonId, service: "web", httpsPort: 10200, ready: true, failed: null, url: "https://rj-firebat.tail.ts.net:10200/", title: null, description: null }]);
  const live = fake.lives.get(thread.pylonId);
  assert.deepEqual(live?.previews, [{ service: "web", httpsPort: 10200 }]);
  assert.deepEqual(previewsIn(live), [{ service: "web", url: "https://rj-firebat.tail.ts.net:10200/" }]);
  assert.match(overlayFile(live, "/home/user/.nexus/PYLON.md"), /- web: https:\/\/rj-firebat\.tail\.ts\.net:10200\//);
  assert.equal(registry.threads.pylon(thread.pylonId)?.liveHash, liveHashOf(live!));
  assert.deepEqual(fake.submitted.map((job) => job.kind), ["spawn", "spawn"], "the running pylon gets the new LiveSpec in a second spawn");
  assert.deepEqual(registry.threads.outputs(thread.id).filter((o) => o.kind === "preview"), [{ thread: thread.id, kind: "preview", ref: "web" }]);
});

test("a linked port's preview goes once a read of the pylon's services leaves it out, and a read that failed changes nothing", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true });
  const loop = run(t, registry, fake.probe, { ingest: realIngest });
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  const linked: ServiceFact = { name: "port-3000", state: "ready", port: 3000, declared: false, wantsPreview: true };
  const services = () => registry.threads.previews(thread.pylonId).map((p) => `${p.service} ${p.httpsPort}`);
  const published = () => fake.lives.get(thread.pylonId)?.previews.map((p) => `${p.service} ${p.httpsPort}`);
  fake.setServices(thread.pylonId, [web, linked]);
  await until("both previews are ready", () => registry.threads.previews(thread.pylonId).filter((p) => p.ready).length === 2);

  fake.setServices(thread.pylonId, [web]);
  await until("the next spawn publishes the previews without the port", () => JSON.stringify(published()) === JSON.stringify(["web 10200"]));
  assert.deepEqual(services(), ["web 10200"], "a declared service keeps its preview");

  fake.setServices(thread.pylonId, [web, linked]);
  await until("the port is published again", () => registry.threads.previews(thread.pylonId).filter((p) => p.ready).length === 2);
  // As the API does once the pylon unlinks the port. A read that fails then carries the list read before the unlink.
  registry.threads.releasePreview(thread.pylonId, "port-3000");
  fake.setServices(thread.pylonId, null);
  await settled(fake, loop);
  assert.deepEqual(services(), ["web 10200"], "a list carried from an earlier read gives no port back");
});

test("preview ports are unique on a node and keep their port across pause, a control-plane restart and wake", async (t) => {
  const path = tempDb();
  const fake = fakeNode({ autoFinish: true });
  const before = openRegistry(path);
  const a = seed(before);
  const b = seed(before);
  const first = polled(startLoop({ guide: undefined, registry: before, probes: [fake.probe], ingest: realIngest, policy: soloPolicy, previewPorts, intervalMs: 10, reconnectMs: 10, log: assert.fail }));
  await until("both pylons run", () => [a, b].every((th) => fake.pylons.get(th.pylonId)?.phase === "running"));
  fake.setServices(a.pylonId, [web]);
  await until("a's preview is ready", () => before.threads.previews(a.pylonId)[0]?.ready === true);
  fake.setServices(b.pylonId, [web]);
  await until("b's preview is ready", () => before.threads.previews(b.pylonId)[0]?.ready === true);
  assert.deepEqual([a, b].map((th) => fake.lives.get(th.pylonId)?.previews), [[{ service: "web", httpsPort: 10200 }], [{ service: "web", httpsPort: 10201 }]]);

  before.threads.setThreadStatus(a.id, "archived");
  await until("a is paused", () => fake.pylons.get(a.pylonId)?.phase === "stopped");
  await until("a's preview is not ready", () => before.threads.previews(a.pylonId)[0]?.ready === false);
  await first.close();
  before.close();

  const after = openRegistry(path);
  run(t, after, fake.probe, { ingest: realIngest });
  assert.deepEqual(after.threads.previews(a.pylonId), [{ pylon: a.pylonId, service: "web", httpsPort: 10200, ready: false, failed: null, url: "https://rj-firebat.tail.ts.net:10200/", title: null, description: null }]);
  after.threads.setThreadStatus(a.id, "active");
  after.threads.recordActivity(a.id, { human: Date.now() });
  await until("a's preview is ready again", () => after.threads.previews(a.pylonId)[0]?.ready === true);
  const wake = fake.submitted.at(-1)!;
  assert.ok(wake.kind === "spawn" && wake.boot.source.kind === "resume", "the wake resumes a from its checkpoint");
  assert.deepEqual(wake.live.previews, [{ service: "web", httpsPort: 10200 }], "the wake publishes the same port, though a reports no services yet");
});

test("a preview stores its observed title and description across a pause, and updates or clears them on later observations", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true });
  run(t, registry, fake.probe, { ingest: realIngest });
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");

  // Old probe (no title/description): Preview carries title: null, description: null.
  fake.setServices(thread.pylonId, [web]);
  await until("the untitled preview is ready", () => registry.threads.previews(thread.pylonId)[0]?.ready === true);
  assert.deepEqual(
    registry.threads.previews(thread.pylonId).map(({ title, description }) => ({ title, description })),
    [{ title: null, description: null }],
  );

  // Titled service observation updates the stored row.
  fake.setServices(thread.pylonId, [{ ...web, title: "Web App", description: "Main UI" }]);
  await until("the preview learns its title", () => registry.threads.previews(thread.pylonId)[0]?.title === "Web App");
  assert.equal(registry.threads.previews(thread.pylonId)[0]?.description, "Main UI");

  // Pausing the pylon removes running service facts, yet the preview keeps its title and description.
  registry.threads.setThreadStatus(thread.id, "archived");
  await until("the pylon pauses", () => fake.pylons.get(thread.pylonId)?.phase === "stopped");
  await until("the preview is no longer ready", () => registry.threads.previews(thread.pylonId)[0]?.ready === false);
  assert.deepEqual(
    registry.threads.previews(thread.pylonId).map(({ title, description }) => ({ title, description })),
    [{ title: "Web App", description: "Main UI" }],
    "a paused pylon's preview keeps its title and description while its facts are gone",
  );

  // Waking and observing the service without a title clears it.
  registry.threads.setThreadStatus(thread.id, "active");
  registry.threads.recordActivity(thread.id, { human: Date.now() });
  await until("the pylon runs again", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  fake.setServices(thread.pylonId, [web]);
  await until("the title is cleared", () => registry.threads.previews(thread.pylonId)[0]?.title === null);
  assert.equal(registry.threads.previews(thread.pylonId)[0]?.description, null);
});

test("a deleted thread's ports go back only once its node no longer has the pylon", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: false });
  const finishNext = async (kind: Job["kind"]) => {
    await until(`a ${kind} job runs`, () => fake.running().length === 1 && fake.submitted.at(-1)?.kind === kind);
    fake.finish(fake.running()[0]!);
  };
  run(t, registry, fake.probe, { ingest: realIngest });
  await finishNext("spawn");
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  fake.setServices(thread.pylonId, [web]);
  await finishNext("spawn");
  await until("the preview is ready", () => registry.threads.previews(thread.pylonId)[0]?.ready === true);

  registry.threads.setThreadStatus(thread.id, "deleted");
  await until("the delete runs", () => fake.running().length === 1 && fake.submitted.at(-1)?.kind === "delete");
  assert.deepEqual(registry.threads.previews(thread.pylonId).map((p) => p.httpsPort), [10200], "the port is held while the node may still serve it");
  fake.finish(fake.running()[0]!);
  await until("the port is released", () => registry.threads.previews(thread.pylonId).length === 0);
});

test("a port the node still serves for a pylon the registry lost goes to no new preview, and its route is left alone", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true });
  const lost = "pylon-th-lost" as PylonId;
  fake.pylons.set(lost, stoppedPylon(lost, { sessions: null }));
  fake.routes.set(10200, { httpsPort: 10200, pylonId: lost, service: "web" });
  run(t, registry, fake.probe, { ingest: realIngest });
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  fake.setServices(thread.pylonId, [web]);
  await until("web is published", () => registry.threads.previews(thread.pylonId)[0]?.ready === true);
  assert.deepEqual(fake.lives.get(thread.pylonId)?.previews, [{ service: "web", httpsPort: 10201 }]);
  assert.deepEqual(fake.routes.get(10200), { httpsPort: 10200, pylonId: lost, service: "web" });
  assert.ok(!fake.submitted.some((job) => "pylonId" in job && job.pylonId === lost), "the planner sends nothing for a pylon it does not know");
});

test("a deleted thread whose pylon was removed by hand gets a delete that unpublishes its previews, and only then its ports back", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: false });
  const finishNext = async (kind: Job["kind"]) => {
    await until(`a ${kind} job runs`, () => fake.running().length === 1 && fake.submitted.at(-1)?.kind === kind);
    fake.finish(fake.running()[0]!);
  };
  const loop = run(t, registry, fake.probe, { ingest: realIngest });
  await finishNext("spawn");
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  fake.setServices(thread.pylonId, [web]);
  await finishNext("spawn");
  await until("the preview is ready", () => registry.threads.previews(thread.pylonId)[0]?.ready === true);
  registry.threads.setThreadStatus(thread.id, "archived");
  await finishNext("pause");
  await until("the pylon is paused", () => fake.pylons.get(thread.pylonId)?.phase === "stopped");

  fake.pylons.delete(thread.pylonId);
  fake.announce();
  registry.threads.setThreadStatus(thread.id, "deleted");
  await until("a delete runs for the absent pylon", () => fake.running().length === 1 && fake.submitted.at(-1)?.kind === "delete");
  assert.deepEqual(registry.threads.previews(thread.pylonId).map((p) => p.httpsPort), [10200], "the port is held while the node still routes it");
  fake.finish(fake.running()[0]!);
  await until("the port is released", () => registry.threads.previews(thread.pylonId).length === 0);
  assert.deepEqual([...fake.routes.keys()], []);
  const deletes = () => fake.submitted.filter((job) => job.kind === "delete").length;
  const sent = deletes();
  await settled(fake, loop);
  assert.equal(deletes(), sent, "once the node has neither the pylon nor its routes, no delete follows");
});

test("a deleted thread's pylon that is gone is torn down again whenever its node lists or routes it again", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true });
  const loop = run(t, registry, fake.probe, { ingest: realIngest });
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  registry.threads.setThreadStatus(thread.id, "deleted");
  await until("the pylon is gone", () => !fake.pylons.has(thread.pylonId) && registry.threads.pylon(thread.pylonId)?.submitted === null);
  const deletes = () => fake.submitted.filter((job) => job.kind === "delete").length;
  await settled(fake, loop);
  assert.equal(deletes(), 1);

  const stopped = stoppedPylon(thread.pylonId, { sessions: null });
  fake.pylons.set(thread.pylonId, stopped);
  fake.announce();
  await until("the listed pylon is deleted again", () => deletes() === 2 && !fake.pylons.has(thread.pylonId));

  fake.routes.set(10200, { httpsPort: 10200, pylonId: thread.pylonId, service: "web" });
  fake.announce();
  await until("the routed pylon is deleted again", () => deletes() === 3 && fake.routes.size === 0);
  await settled(fake, loop);
  assert.equal(deletes(), 3, "once the node lets go of it again, no delete follows");
});

test("follow leaves out a deleted thread's pylon its node no longer lists, and diffs it afresh when the node lists it again", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true });
  const snapshots: { lists: boolean; known: PylonId[]; unlisted: PylonId[] }[] = [];
  const loop = run(t, registry, fake.probe, {
    ingest: (event, eventNode, known, now, unlisted) => {
      if (event.type === "snapshot") snapshots.push({ lists: event.observation.pylons.some((p) => p.pylonId === thread.pylonId), known: [...known.keys()], unlisted: [...unlisted] });
      return realIngest(event, eventNode, known, now, unlisted);
    },
  });
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  registry.threads.setThreadStatus(thread.id, "deleted");
  await until("the pylon is gone", () => !fake.pylons.has(thread.pylonId) && registry.threads.pylon(thread.pylonId)?.submitted === null);
  await settled(fake, loop);
  fake.announce();
  await settled(fake, loop);
  assert.deepEqual(snapshots.at(-1), { lists: false, known: [], unlisted: [] }, "a snapshot that no longer lists the pylon leaves it out");

  const from = snapshots.length;
  fake.pylons.set(thread.pylonId, stoppedPylon(thread.pylonId, { sessions: null }));
  fake.announce();
  await until("the listed pylon is ingested", () => snapshots.slice(from).some((s) => s.lists));
  assert.deepEqual(snapshots.slice(from).find((s) => s.lists), { lists: true, known: [thread.pylonId], unlisted: [thread.pylonId] }, "its sessions are written again, as for a pylon never listed");
});

test("a deleted thread's pylon removed by hand while the control plane was down has its sessions cleared", async (t) => {
  const path = tempDb();
  const fake = fakeNode({ autoFinish: true });
  const before = openRegistry(path);
  const thread = seed(before);
  const first = polled(startLoop({ guide: undefined, registry: before, probes: [fake.probe], ingest: realIngest, policy: soloPolicy, previewPorts, intervalMs: 10, reconnectMs: 10, log: assert.fail }));
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  fake.setSessions(thread.pylonId, [{ id: "t1", state: "running", terminal: "t1", harness: "claude-code", harnessSessionId: "s1", status: "idle", title: "review" }]);
  before.threads.setThreadStatus(thread.id, "archived");
  await until("the pause is folded in", () => before.threads.pylon(thread.pylonId)?.pauses === 1 && before.threads.sessions(thread.pylonId)[0]?.state === "paused");
  await first.close();
  before.threads.setThreadStatus(thread.id, "deleted");
  fake.pylons.delete(thread.pylonId);
  before.close();

  const after = openRegistry(path);
  run(t, after, fake.probe, { ingest: realIngest });
  await until("the paused session is cleared", () => after.threads.sessions(thread.pylonId).length === 0);
});

test("a deleted thread's ports go back after a restart between its delete and their release", async (t) => {
  const registry = openRegistry(tempDb());
  const thread = seed(registry);
  registry.threads.allocatePreviews(thread.pylonId, ["web"], previewPorts);
  registry.threads.setThreadStatus(thread.id, "deleted");
  const fake = fakeNode({ autoFinish: true });
  run(t, registry, fake.probe);
  await until("the port is released", () => registry.threads.previews(thread.pylonId).length === 0);
  assert.deepEqual(fake.submitted, []);
});

test("a deleted thread whose pylon was retried just before the delete settles the retry, though its pylon is gone", async (t) => {
  const registry = openRegistry(tempDb());
  const thread = seed(registry);
  registry.threads.savePylon({ ...registry.threads.pylon(thread.pylonId)!, failed: "gave up" });
  assert.ok(registry.threads.retryPylon(thread.pylonId));
  registry.threads.setThreadStatus(thread.id, "deleted");
  const fake = fakeNode({ autoFinish: true });
  const loop = run(t, registry, fake.probe);
  await until("the retry is settled", () => registry.threads.pylon(thread.pylonId)?.retrying === false);
  await settled(fake, loop);
  assert.deepEqual(registry.threads.pylonIdsToTick(node, []), [], "once settled, the pass leaves the pylon out");
  assert.deepEqual(fake.submitted, []);
});

test("a deleted thread whose Claude launch was cut off has the launch failed, though its pylon is gone", async (t) => {
  const registry = openRegistry(tempDb());
  const thread = seed(registry, {}, "hello");
  registry.threads.setThreadStatus(thread.id, "deleted");
  workerAt(registry, thread.id, "starting", { session: "6f1c2a9e-3b7d-4e05-8c21-9d4b7a1e5f30" });
  const fake = fakeNode({ autoFinish: true });
  run(t, registry, fake.probe);
  await until("worker failed", () => registry.threads.worker(thread.id)?.state === "failed");
  assert.deepEqual(fake.submitted, []);
});

test("a pass over archived threads whose pylons are gone reads none of them, nor any thread for the holds on its node", async (t) => {
  const { registry, shift } = shiftedRegistry();
  seedRegistry(registry, { nodes: [node] });
  const threads = Array.from({ length: 40 }, () => addThread(registry, { node, boot: { image } }));
  for (const [i, thread] of threads.entries()) await archivedAgo(registry, shift, thread, i % 2 === 0 ? archivedDiskHoldMs.person : 60_000);
  const reads: string[] = [];
  const counted: Registry = {
    ...registry,
    threads: {
      ...registry.threads,
      thread: (id) => { reads.push(`thread ${id}`); return registry.threads.thread(id); },
      pylon: (id) => { reads.push(`pylon ${id}`); return registry.threads.pylon(id); },
      pylonsWithThreadsOn: (name) => { reads.push(`pylonsWithThreadsOn ${name}`); return registry.threads.pylonsWithThreadsOn(name); },
    },
  };
  const fake = fakeNode({ autoFinish: true });
  const loop = run(t, counted, fake.probe, { intervalMs: 60_000 });
  await until("the node is online", () => registry.nodes.node(node)?.state === "online");
  await settled(fake, loop);

  reads.length = 0;
  await loop.wake(node);
  assert.deepEqual(reads, []);
  assert.deepEqual(fake.submitted, []);
});

test("an archived thread's pylon that is gone is ticked again once its node lists or routes it, or a preview, disk delete, job or retry is left to settle", async (t) => {
  const { registry, shift } = shiftedRegistry();
  seedRegistry(registry, { nodes: [node] });
  const [listed, routed, previewed, cleaned, submitted, retried] = Array.from({ length: 6 }, () => addThread(registry, { node, boot: { image } }));
  for (const thread of [listed, routed, previewed, cleaned, submitted, retried]) await archivedAgo(registry, shift, thread!, archivedDiskHoldMs.person);
  const fake = fakeNode({ autoFinish: true });
  const loop = run(t, registry, fake.probe);
  await until("the node is online", () => registry.nodes.node(node)?.state === "online");
  await settled(fake, loop);
  assert.deepEqual(registry.threads.pylonIdsToTick(node, []), [], "none has anything left to settle");

  fake.pylons.set(listed!.pylonId, stoppedPylon(listed!.pylonId, { sessions: null }));
  fake.routes.set(10200, { httpsPort: 10200, pylonId: routed!.pylonId, service: "web" });
  fake.announce();
  await until("the listed and the routed pylon are deleted", () => !fake.pylons.has(listed!.pylonId) && fake.routes.size === 0
    && [listed!, routed!].every((th) => registry.threads.pylon(th.pylonId)?.submitted === null));
  assert.deepEqual(fake.submitted.map((job) => job.kind === "delete" && job.pylonId).sort(), [listed!.pylonId, routed!.pylonId].sort());

  registry.threads.allocatePreviews(previewed!.pylonId, ["web"], previewPorts);
  registry.threads.savePylon({ ...registry.threads.pylon(cleaned!.pylonId)!, failed: "gave up" });
  registry.threads.requestDiskDelete(cleaned!.pylonId, cleaned!.id);
  registry.threads.savePylon({ ...registry.threads.pylon(submitted!.pylonId)!, submitted: envelope({ kind: "delete", pylonId: submitted!.pylonId }, node, Date.now() - 31_000) });
  registry.threads.savePylon({ ...registry.threads.pylon(retried!.pylonId)!, failed: "gave up" });
  assert.ok(registry.threads.retryPylon(retried!.pylonId));
  void loop.wake(node);
  await until("each is settled", () => registry.threads.previews(previewed!.pylonId).length === 0
    && registry.threads.diskDeleteRequestedAt(cleaned!.pylonId) === undefined && registry.threads.pylon(cleaned!.pylonId)?.failed === null
    && registry.threads.pylon(submitted!.pylonId)?.submitted === null && registry.threads.pylon(retried!.pylonId)?.retrying === false);
  await settled(fake, loop);
  assert.equal(fake.submitted.length, 2, "nothing else is sent");
  const names = new Map(Object.entries({ listed, routed, previewed, cleaned, submitted, retried }).map(([k, v]) => [v!.pylonId, k]));
  assert.deepEqual(registry.threads.pylonIdsToTick(node, []).map((id) => names.get(id)), [], "and none is ticked once settled");
});

test("an archived thread's pylon that is gone, whose last job failed for good, is ticked until the planner records the failure", async (t) => {
  const { registry, shift } = shiftedRegistry();
  seedRegistry(registry, { nodes: [node] });
  const [final, exhausted, retried] = Array.from({ length: 3 }, () => addThread(registry, { node, boot: { image } }));
  for (const thread of [final, exhausted, retried]) await archivedAgo(registry, shift, thread!, 60_000, false);
  const failure = (code: JobErrorCode, count: number) => ({ count, last: { at: Date.now() - 60 * 60_000, code, message: "boom" } });
  registry.threads.savePylon({ ...registry.threads.pylon(final!.pylonId)!, attempts: failure("invalid", 1) });
  registry.threads.savePylon({ ...registry.threads.pylon(exhausted!.pylonId)!, attempts: failure("backend", 5) });
  registry.threads.savePylon({ ...registry.threads.pylon(retried!.pylonId)!, attempts: failure("backend", 1) });
  const fake = fakeNode({ autoFinish: true });
  const loop = run(t, registry, fake.probe, { log: () => {} });
  await until("the node is online", () => registry.nodes.node(node)?.state === "online");
  await settled(fake, loop);
  assert.deepEqual([final, exhausted, retried].map((th) => registry.threads.pylon(th!.pylonId)?.failed?.split(",")[0] ?? null),
    ["last job failed with invalid", "gave up after 5 failed attempts", null], "a failure the planner retries fails nothing");
  assert.deepEqual(registry.threads.pylonIdsToTick(node, []), [], "and once recorded, none is ticked");
  assert.deepEqual(fake.submitted, []);
});

test("an archived thread's pylon that is gone boots for a wake for reading, and for an unarchive with the git identity its project took since", async (t) => {
  const { registry, shift } = shiftedRegistry();
  seedRegistry(registry, { nodes: [node] });
  const [read, unarchived] = [addThread(registry, { node, boot: { image } }), addThread(registry, { node, boot: { image } })];
  await archivedAgo(registry, shift, read, 60_000, false);
  await archivedAgo(registry, shift, unarchived, archivedDiskHoldMs.person);
  const fake = fakeNode({ autoFinish: true });
  const loop = run(t, registry, fake.probe);
  await until("the node is online", () => registry.nodes.node(node)?.state === "online");
  await settled(fake, loop);
  assert.deepEqual(registry.threads.pylonIdsToTick(node, []), []);

  registry.usage.holdSettle(read.id, Date.now());
  void loop.wake(node);
  await until("the pylon is woken for reading", () => fake.pylons.get(read.pylonId)?.phase === "running");
  const wake = fake.submitted[0]!;
  assert.ok(wake.kind === "spawn" && wake.pylonId === read.pylonId && wake.relaunch === false);
  registry.usage.releaseUsageHold({ by: "settle" });

  const override = { name: "Work Person", email: "work@example.com" };
  registry.projects.editProject(unarchived.project, (p) => ({ ...p, gitIdentity: override }));
  registry.threads.setThreadStatus(unarchived.id, "active");
  registry.threads.recordActivity(unarchived.id, { human: Date.now() });
  await until("the unarchived pylon runs", () => fake.pylons.get(unarchived.pylonId)?.phase === "running");
  const boot = fake.submitted.find((job) => job.kind === "spawn" && job.pylonId === unarchived.pylonId)!;
  assert.ok(boot.kind === "spawn");
  assert.deepEqual(boot.boot.gitIdentity, override);
});

test("a used-up port range is logged, and the services that got a port are still published", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true });
  const logged: string[] = [];
  run(t, registry, fake.probe, { ingest: realIngest, previewPorts: { first: 10200, last: 10200 }, log: (line) => logged.push(line) });
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  fake.setServices(thread.pylonId, [web, { ...web, name: "api", port: 8001 }]);
  await until("web is published", () => registry.threads.previews(thread.pylonId)[0]?.ready === true);
  assert.deepEqual(fake.lives.get(thread.pylonId)?.previews, [{ service: "web", httpsPort: 10200 }]);
  assert.ok(logged.includes(`${thread.pylonId}: no https port is free for the preview of api: pylons on ${node} hold or ${node} serves every port from 10200 to 10200`), logged.join("\n"));
});

test("a node the loop starts following while it runs comes online and runs its threads' pylons", async (t) => {
  const registry = openRegistry(tempDb());
  const loop = run(t, registry, []);
  const thread = seed(registry);
  const fake = fakeNode({ autoFinish: true });
  assert.throws(() => loop.follow(fakeNode({ autoFinish: true, node: "unknown" as NodeName }).probe), /which the registry does not know/);
  loop.follow(fake.probe);
  loop.follow(fake.probe);
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  assert.equal(registry.nodes.node(node)?.state, "online");
  assert.deepEqual(fake.submitted.map((job) => job.kind), ["spawn"], "following it twice follows it once");
});

test("a node reporting a pylon the registry places on another node gets no ports for it", async (t) => {
  const registry = openRegistry(tempDb());
  const thread = seed(registry);
  const peer = "infra-testbench" as NodeName;
  registry.nodes.upsertNode({ name: peer, tailnetHost: "infra-testbench.tail.ts.net", tailnetNodeId: "nTESTBENCH" as TailnetNodeId });
  const home = fakeNode({ autoFinish: true });
  const elsewhere = fakeNode({ autoFinish: true, node: peer });
  const loop = polled(startLoop({ guide: undefined, registry, probes: [home.probe, elsewhere.probe], ingest: realIngest, policy: soloPolicy, previewPorts, intervalMs: 10, reconnectMs: 10, log: assert.fail }));
  t.after(async () => {
    await loop.close();
    registry.close();
  });
  await until("the pylon runs on its node", () => home.pylons.get(thread.pylonId)?.phase === "running");

  elsewhere.pylons.set(thread.pylonId, { ...home.pylons.get(thread.pylonId)!, services: [] } as PylonObservation);
  elsewhere.setServices(thread.pylonId, [web]);
  await until("the copy is listed as an orphan", () => nodePylons(registry, registry.nodes.node(peer)!)?.orphaned.includes(thread.pylonId) === true);
  await loop.wake(firebat);
  assert.deepEqual(registry.threads.previews(thread.pylonId), []);
  assert.deepEqual(home.submitted.map((job) => job.kind), ["spawn"]);
});

test("a boot asking for a held secret waits for a probe older than it, and boots once the upgraded probe has it", async (t) => {
  const registry = openRegistry(tempDb());
  const thread = seed(registry);
  const stored = registry.threads.pylon(thread.pylonId)!;
  registry.threads.savePylon({ ...stored, boot: { ...stored.boot, network: { allowedHosts: [], secrets: [chatgptTokenGrant] } } });
  const fake = fakeNode({ autoFinish: true });
  const loop = run(t, registry, fake.probe);
  await until("the node is online", () => registry.nodes.node(node)?.state === "online");
  await settled(fake, loop);
  assert.deepEqual(fake.submitted, [], "no spawn reaches a probe that does not take the held secret");
  assert.equal(registry.threads.pylon(thread.pylonId)!.failed, null);

  fake.upgrade([chatgptTokenGrant.name]);
  await settled(fake, loop);
  assert.deepEqual(fake.submitted, [], "no spawn reaches a probe that takes the held secret but has not got it");

  await fake.probe.putSecret(chatgptTokenGrant.name, "token");
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh"]);
  assert.equal(registry.threads.pylon(thread.pylonId)!.attempts.count, 0);
});

test("a boot held for a token its probe has not been handed says why, is its thread's attention once it has lasted, and both end with the boot", async (t) => {
  // 15 Nov: the control plane's sign-in was dead, no probe got the token, and every wake waited with nothing said anywhere.
  const { registry, shift } = shiftedRegistry();
  const thread = seed(registry);
  const stored = registry.threads.pylon(thread.pylonId)!;
  registry.threads.savePylon({ ...stored, boot: { ...stored.boot, network: { allowedHosts: [], secrets: [chatgptTokenGrant] } } });
  const fake = fakeNode({ autoFinish: true, heldSecrets: [chatgptTokenGrant.name] });
  const loop = run(t, registry, fake.probe);
  await until("the planner holds the boot", () => registry.threads.bootHold(thread.pylonId) !== undefined);
  const { since, ...held } = registry.threads.bootHold(thread.pylonId)!;
  assert.deepEqual(held, {
    why: "the control plane has not handed rj-firebat's probe NEXUS_CHATGPT_TOKEN, which the pylon is granted. That takes a moment after a probe starts, and never happens while the control plane's own sign-in fails, which `nexus doctor` says",
    lasting: false,
  });
  const before = registry.threads.attention(thread.id);
  assert.notEqual(before, "boot-held", "a hold the next handover ends is no one's to look at");

  shift.ms = holdShownAfterMs - 1_000;
  await settled(fake, loop);
  assert.equal(registry.threads.attention(thread.id), before);
  shift.ms = holdShownAfterMs;
  await settled(fake, loop);
  assert.equal(registry.threads.attention(thread.id), "boot-held");
  assert.deepEqual(registry.threads.bootHold(thread.pylonId), { ...held, since, lasting: true }, "the hold began when the planner first held the boot");
  assert.deepEqual(fake.submitted, []);

  await fake.probe.putSecret(chatgptTokenGrant.name, "token");
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  await until("the hold ends", () => registry.threads.bootHold(thread.pylonId) === undefined);
  assert.notEqual(registry.threads.attention(thread.id), "boot-held");
  assert.deepEqual(registry.threads.events("0", { kinds: ["attention.changed"] }).map((e) => e.payload.attention).filter((a) => a === "boot-held"), ["boot-held"], "told once, however many passes held it");
});

test("a boot asking for the ChatGPT token right after a probe restart boots once the handoff the restart set off arrives", async (t) => {
  const registry = openRegistry(tempDb());
  registry.nodes.upsertNode({ name: node, tailnetHost: "rj-firebat.tail.ts.net", tailnetNodeId: "nFIREBAT" as TailnetNodeId });
  const fake = fakeNode({ autoFinish: true, heldSecrets: [chatgptTokenGrant.name] });
  let token: string | undefined;
  const handoff = tokenHandoff({ grant: chatgptTokenGrant, probes: () => [fake.probe], token: async () => token, log: assert.fail });
  const heard: string[] = [];
  run(t, registry, fake.probe, {
    onSnapshot(n, observation) {
      heard.push(`heard ${n}`);
      handoff.observed(observation);
    },
    ingest: (event, ...rest) => {
      if (event.type === "snapshot") heard.push("ingested");
      return ingest(event, ...rest);
    },
  });
  await until("the node is online", () => registry.nodes.node(node)?.state === "online");
  token = "token";

  fake.restartProbe();
  const thread = seed(registry);
  const stored = registry.threads.pylon(thread.pylonId)!;
  registry.threads.savePylon({ ...stored, boot: { ...stored.boot, network: { allowedHosts: [], secrets: [chatgptTokenGrant] } } });
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh"]);
  assert.deepEqual(registry.nodes.node(node)?.observation?.grants?.secrets, [chatgptTokenGrant.name]);
  assert.ok(heard.length >= 4, "the loop heard more than one snapshot");
  assert.deepEqual(heard, heard.map((_, i) => i % 2 === 0 ? `heard ${node}` : "ingested"), "each snapshot is heard just before it is ingested");
  await handoff.close();
});

test("every new boot takes the configured git identity, but a checkpoint keeps its original grants", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true });
  const gitIdentity = { name: "Example Person", email: "person@example.com" };
  run(t, registry, fake.probe, { gitIdentity });
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  const fresh = fake.submitted.find((job) => job.kind === "spawn")!;
  assert.ok(fresh.kind === "spawn");
  assert.deepEqual(fresh.boot.gitIdentity, gitIdentity);
  const override = { name: "Work Person", email: "work@example.com" };
  registry.projects.editProject(thread.project, (p) => ({ ...p, gitIdentity: override, secrets: [{ name: "CLAUDE_CODE_OAUTH_TOKEN", hosts: ["api.anthropic.com"] }], logins: ["claude"] }));
  assert.deepEqual(registry.threads.pylon(thread.pylonId)!.boot.gitIdentity, gitIdentity, "a running pylon keeps its boot identity");
  registry.threads.setThreadStatus(thread.id, "archived");
  await until("the pause is folded in", () => registry.threads.pylon(thread.pylonId)?.pauses === 1);
  registry.threads.setThreadStatus(thread.id, "active");
  registry.threads.recordActivity(thread.id, { human: Date.now() });
  await until("the pylon runs again", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  const resume = fake.submitted.findLast((job) => job.kind === "spawn")!;
  assert.ok(resume.kind === "spawn" && resume.boot.source.kind === "resume");
  assert.deepEqual(resume.boot.gitIdentity, override);
  assert.deepEqual(resume.boot.network, fresh.boot.network);
});

test("a queued Claude worker launches once after its pylon runs", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true }, "/poteto-mode implement it");
  const commands: unknown[] = [];
  const probe: ProbeClient = { ...fake.probe, command: async (pylonId, command) => {
    assert.equal(pylonId, thread.pylonId);
    assert.equal(fake.pylons.get(pylonId)?.phase, "running");
    commands.push(command);
    return { kind: "open-session", terminal: "t1" };
  } };
  const loop = run(t, registry, probe);
  await until("worker started", () => registry.threads.worker(thread.id)?.state === "started");
  await loop.wake(node);
  assert.deepEqual(commands, [{ kind: "open-session", harness: "claude-code", title: "t", resume: (commands[0] as { resume: string }).resume, prompt: "/poteto-mode implement it", model: "claude-opus-5-5" }]);
});

test("a stalled Claude launch reports its screen and failed attention without resubmitting", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true }, "/poteto-mode hello");
  let launches = 0;
  const probe: ProbeClient = { ...fake.probe, command: async () => {
    launches++;
    return { kind: "open-session", terminal: "t1", stalled: "no UserPromptSubmit within 30 seconds. The terminal showed:\nChoose the text style" };
  } };
  const loop = run(t, registry, probe, { log: () => {} });
  await until("worker stalled", () => registry.threads.worker(thread.id)?.state === "stalled");
  await loop.wake(node);
  assert.equal(launches, 1);
  assert.match(registry.threads.worker(thread.id)!.message!, /Choose the text style/);
  assert.ok(registry.threads.events().some((e) => e.kind === "thread.failed" && String(e.payload.message).includes("Choose the text style")));
  assert.ok(registry.threads.events().some((e) => e.kind === "attention.changed" && e.payload.attention === "failed"));
});

test("a launch error that says the launch stalled is a failed launch, since only the result marks a stall", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true }, "hello");
  const probe: ProbeClient = { ...fake.probe, command: async () => {
    throw new Error("Claude launch stalled: no UserPromptSubmit within 30 seconds");
  } };
  run(t, registry, probe, { log: () => {} });
  await until("worker failed", () => registry.threads.worker(thread.id)?.state === "failed");
  assert.match(registry.threads.worker(thread.id)!.message!, /Claude launch stalled: no UserPromptSubmit/);
});

test("a submission receipt wins over a late launch error without a contradictory failed event", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true }, "hello");
  let launches = 0;
  const probe: ProbeClient = { ...fake.probe, command: async (_pylon, command) => {
    assert.equal(command.kind, "open-session");
    if (command.kind !== "open-session") throw new Error("wrong command");
    launches++;
    registry.threads.reportSession(node, { sequence: 1, pylon: thread.pylonId, time: Date.now(), event: { kind: "session.turn-started", session: command.resume! } });
    throw new Error("Herdr timed out waiting for readiness");
  } };
  const loop = run(t, registry, probe);
  await until("worker submitted", () => registry.threads.worker(thread.id)?.state === "started");
  await loop.wake(node);
  assert.equal(launches, 1);
  assert.equal(registry.threads.worker(thread.id)!.message, undefined);
  assert.equal(registry.threads.events().some((e) => e.kind === "thread.failed"), false);
  assert.equal(registry.threads.events().filter((e) => e.kind === "attention.changed").at(-1)?.payload.attention, "working");
});

test("a submission receipt wins over a late stalled result without a contradictory failed event", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true }, "hello");
  const probe: ProbeClient = { ...fake.probe, command: async (_pylon, command) => {
    if (command.kind !== "open-session") throw new Error("wrong command");
    registry.threads.reportSession(node, { sequence: 1, pylon: thread.pylonId, time: Date.now(), event: { kind: "session.turn-started", session: command.resume! } });
    return { kind: "open-session", terminal: "t1", stalled: "no UserPromptSubmit within 30 seconds" };
  } };
  const loop = run(t, registry, probe);
  await until("worker submitted", () => registry.threads.worker(thread.id)?.state === "started");
  await loop.wake(node);
  assert.equal(registry.threads.worker(thread.id)!.state, "started");
  assert.equal(registry.threads.events().some((e) => e.kind === "thread.failed"), false);
});

test("a failed launch persists the same diagnostic it publishes and never resubmits", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true }, "hello");
  let launches = 0;
  const probe: ProbeClient = { ...fake.probe, command: async () => {
    launches++;
    throw new Error("seeding Claude state failed: invalid JSON");
  } };
  const loop = run(t, registry, probe, { log: () => {} });
  await until("worker failed", () => registry.threads.worker(thread.id)?.state === "failed");
  await loop.wake(node);
  assert.equal(launches, 1);
  const worker = registry.threads.worker(thread.id)!;
  assert.match(worker.message!, /seeding Claude state failed: invalid JSON/);
  assert.equal(registry.threads.events().filter((e) => e.kind === "thread.failed").at(-1)?.payload.message, worker.message);
  assert.equal(registry.threads.events().filter((e) => e.kind === "attention.changed").at(-1)?.payload.attention, "failed");
});

/**
 * A probe whose command answers with `answers`, in order. A "restart" drops the connection, as a deploy's probe restart
 * does, with the observe link, and the probe is back 30 ms later.
 */
function restartingProbe(fake: ReturnType<typeof fakeNode>, answers: ("restart" | CommandResult)[], commands: PylonCommand[]): ProbeClient {
  return { ...fake.probe, command: async (_pylonId, command) => {
    commands.push(command);
    const answer = answers.shift() ?? assert.fail("the launch was sent once too often");
    if (answer !== "restart") return answer;
    fake.disconnect();
    setTimeout(() => fake.reconnect(), 30);
    throw Object.assign(new Error(`${node}: socket hang up`), { code: "unreachable" });
  } };
}

test("a Claude launch whose probe restarts mid-way is sent again under its session once the probe is back, and starts once", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true }, "/poteto-mode hello");
  const commands: PylonCommand[] = [];
  const logged: string[] = [];
  run(t, registry, restartingProbe(fake, ["restart", "restart", { kind: "open-session", terminal: "t1" }], commands), { log: (line) => logged.push(line) });
  await until("worker started", () => registry.threads.worker(thread.id)?.state === "started");
  assert.equal(commands.length, 3);
  assert.deepEqual(new Set(commands.map((c) => c.kind === "open-session" && c.resume)), new Set([registry.threads.worker(thread.id)!.session]), "every send names the session recorded before the first");
  assert.equal(registry.threads.events().some((e) => e.kind === "thread.failed"), false);
  assert.ok(logged.some((line) => line.includes("the Claude launch lost its probe (rj-firebat: socket hang up). Sending it again")));
});

test("a pass wakes a paused pylon while another's Claude launch on its node waits, and that launch still survives a probe restart", async (t) => {
  const registry = openRegistry(tempDb());
  seedRegistry(registry, { nodes: [node] });
  const paused = addThread(registry, { node, boot: { image }, thread: { id: "th-bbbbbbbbbbbb" as Thread["id"] } });
  const fake = fakeNode({ autoFinish: true });
  const commands: PylonCommand[] = [];
  const { promise: answered, resolve: answer } = Promise.withResolvers<void>();
  t.after(() => answer());
  const restarting = restartingProbe(fake, ["restart", { kind: "open-session", terminal: "t1" }], commands);
  const probe: ProbeClient = { ...restarting, command: async (pylonId, command) => {
    if (commands.length === 0) await answered;
    return restarting.command(pylonId, command);
  } };
  const logged: string[] = [];
  const loop = run(t, registry, probe, { log: (line) => logged.push(line) });
  await until("the pylon runs", () => fake.pylons.get(paused.pylonId)?.phase === "running");
  registry.threads.setThreadStatus(paused.id, "archived");
  await until("the pylon is paused", () => registry.threads.pylon(paused.pylonId)?.pauses === 1);

  // Its pylon sorts first, so a pass that waited on its launch would never reach the paused pylon.
  const builder = addThread(registry, { node, boot: { image }, thread: { id: "th-aaaaaaaaaaaa" as Thread["id"] }, workerPrompt: "hello" });
  await until("the launch waits on the probe", () => registry.threads.worker(builder.id)?.state === "starting");
  registry.threads.setThreadStatus(paused.id, "active");
  registry.threads.recordActivity(paused.id, { human: Date.now() });
  await until("the wake's pass ends", watch(loop.wake(node)));
  assert.deepEqual(fake.submitted.filter((job) => "pylonId" in job && job.pylonId === paused.pylonId).map((job) => job.kind === "spawn" ? `spawn ${job.boot.source.kind}` : job.kind), ["spawn fresh", "pause", "spawn resume"]);
  assert.equal(commands.length, 0, "the launch has not been answered");

  answer();
  await until("worker started", () => registry.threads.worker(builder.id)?.state === "started");
  assert.deepEqual(commands.map((c) => c.kind === "open-session" && c.resume), [registry.threads.worker(builder.id)!.session, registry.threads.worker(builder.id)!.session]);
  assert.ok(logged.some((line) => line.includes("the Claude launch lost its probe")));
});

test("a Claude launch whose probe stays away fails once the wait is over", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true }, "hello");
  const commands: PylonCommand[] = [];
  const probe: ProbeClient = { ...fake.probe, command: async (_pylonId, command) => {
    commands.push(command);
    fake.disconnect();
    throw Object.assign(new Error(`${node}: socket hang up`), { code: "unreachable" });
  } };
  run(t, registry, probe, { log: () => {}, workerLaunchRetryMs: 200 });
  await until("worker failed", () => registry.threads.worker(thread.id)?.state === "failed");
  assert.equal(commands.length, 1);
  assert.match(registry.threads.worker(thread.id)!.message!, /socket hang up, and the probe did not come back within 0\.2 seconds$/);
  assert.ok(registry.threads.events().some((e) => e.kind === "thread.failed"));
});

test("a Claude launch a control plane restart cut off goes again under its session", async (t) => {
  const registry = openRegistry(tempDb());
  const thread = seed(registry, {}, "hello");
  workerAt(registry, thread.id, "starting", { session: "6f1c2a9e-3b7d-4e05-8c21-9d4b7a1e5f30" });
  const fake = fakeNode({ autoFinish: true });
  const commands: PylonCommand[] = [];
  run(t, registry, restartingProbe(fake, [{ kind: "open-session", terminal: "t1" }], commands));
  await until("worker started", () => registry.threads.worker(thread.id)?.state === "started");
  assert.deepEqual(commands.map((c) => c.kind === "open-session" && c.resume), ["6f1c2a9e-3b7d-4e05-8c21-9d4b7a1e5f30"]);
});

test("a control plane that opens on an observation stored from a probe older than routes, grants, held secrets and counting boots its pylon from the probe's first snapshot", async (t) => {
  const registry = openRegistry(tempDb());
  const thread = seed(registry);
  registry.threads.ingested({
    node, observedAt: "2027-01-01T00:00:00Z", probeBootId: "boot-0", capacity: { memoryGiB: 64, committedMemoryGiB: 0, diskFreeGiB: 100 }, artifacts: [image], jobs: [],
    pylons: [{ pylonId: thread.pylonId, phase: "stopped", checkpoint: null }],
  } as never, []);
  const fake = fakeNode({ autoFinish: true });
  run(t, registry, fake.probe);
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  assert.deepEqual(fake.submitted.map((job) => job.kind), ["spawn"]);
});

test("a Claude launch a control plane restart cut off before it recorded a session fails, sent never", async (t) => {
  const path = tempDb();
  const registry = openRegistry(path);
  const thread = seed(registry, {}, "hello");
  // An older control plane recorded a starting launch before its session.
  const raw = new DatabaseSync(path);
  raw.prepare("UPDATE workers SET state = 'starting' WHERE thread = ?").run(thread.id);
  raw.close();
  const fake = fakeNode({ autoFinish: true });
  const sent: PylonCommand[] = [];
  run(t, registry, restartingProbe(fake, [], sent));
  await until("worker failed", () => registry.threads.worker(thread.id)?.state === "failed");
  assert.equal(registry.threads.worker(thread.id)!.message, "Claude launch was interrupted; attach to check before starting another session");
  assert.deepEqual(sent, []);
});

test("retry of a failed job stops its still-running boot before resuming its newest disk", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true });
  const loop = run(t, registry, fake.probe, { log: () => {} });
  await until("the first boot runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  await until("the first spawn is settled", () => registry.threads.pylon(thread.pylonId)?.submitted === null);
  await settled(fake, loop);
  const old = fake.pylons.get(thread.pylonId)!;
  assert.equal(old.phase, "running");
  registry.threads.savePylon({ ...registry.threads.pylon(thread.pylonId)!, failed: "Guest command got no answer within 40000 ms" });
  assert.equal(registry.threads.retryPylon(thread.pylonId), true);
  void loop.wake(node);
  await until("retry boots again", () => fake.submitted.length === 3 && fake.pylons.get(thread.pylonId)?.phase === "running");
  await settled(fake, loop);
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "pause", "spawn resume"]);
  assert.equal((fake.submitted[1] as Extract<Job, { kind: "pause" }>).retry, true);
  const current = fake.pylons.get(thread.pylonId)!;
  assert.equal(current.phase, "running");
  if (current.phase === "running" && old.phase === "running") assert.notEqual(current.bootedAt, old.bootedAt);
});


for (const phase of ["booting", "stopping"] as const) test(`retry recovers a controller still ${phase} after its old job was lost`, async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true });
  const loop = run(t, registry, fake.probe, { log: () => {} });
  await until("the first spawn is settled", () => fake.pylons.get(thread.pylonId)?.phase === "running" && registry.threads.pylon(thread.pylonId)?.submitted === null);
  await settled(fake, loop);
  registry.threads.savePylon({ ...registry.threads.pylon(thread.pylonId)!, failed: "Guest command got no answer within 40000 ms" });
  fake.pylons.set(thread.pylonId, { pylonId: thread.pylonId, phase });
  fake.forgetJobs();
  await until("the controller's transitional state is observed", () => registry.nodes.node(node)?.observation?.pylons.find((p) => p.pylonId === thread.pylonId)?.phase === phase);
  assert.equal(registry.threads.retryPylon(thread.pylonId), true);
  void loop.wake(node);
  await until("retry boots again", () => fake.submitted.length === 3 && fake.pylons.get(thread.pylonId)?.phase === "running");
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "pause", "spawn resume"]);
  assert.equal((fake.submitted[1] as Extract<Job, { kind: "pause" }>).retry, true);
});

test("a git read again settles once the registry holds the snapshot that read it, not an older one", async (t) => {
  const registry = seedRegistry(openRegistry(":memory:"), { nodes: [node] });
  t.after(() => registry.close());
  const queued: ProbeEvent[] = [];
  let push: (() => void) | null = null;
  const send = (event: ProbeEvent) => { queued.push(event); push?.(); };
  const asked: PylonId[] = [];
  const probe = {
    node,
    async *observe(signal: AbortSignal) {
      while (!signal.aborted) {
        while (queued.length > 0) yield queued.shift()!;
        await new Promise<void>((resolve) => { push = resolve; signal.addEventListener("abort", () => resolve(), { once: true }); });
      }
    },
    async readGit(pylonId: PylonId) {
      asked.push(pylonId);
      return "2026-11-04T10:00:01.000Z";
    },
  } as unknown as ProbeClient;
  const loop = startLoop({ guide: undefined, registry, probes: [probe], ingest: realIngest, policy: soloPolicy, previewPorts, intervalMs: 60_000, log: assert.fail });
  t.after(() => loop.close());
  send({ type: "snapshot", observation: testObservation(node, { observedAt: "2026-11-04T10:00:00.000Z" }) });
  await until("the first snapshot is ingested", () => registry.nodes.node(node)?.observation?.observedAt === "2026-11-04T10:00:00.000Z");
  const read = watch(loop.readGit(node, "pylon-th-1" as PylonId));
  send({ type: "snapshot", observation: testObservation(node, { observedAt: "2026-11-04T10:00:00.500Z" }) });
  await until("the older snapshot is ingested", () => registry.nodes.node(node)?.observation?.observedAt === "2026-11-04T10:00:00.500Z");
  assert.equal(await read(), false, "an older snapshot holds the old git read");
  send({ type: "snapshot", observation: testObservation(node, { observedAt: "2026-11-04T10:00:01.000Z" }) });
  await until("the read settles", read);
  assert.equal(registry.nodes.node(node)?.observation?.observedAt, "2026-11-04T10:00:01.000Z");
  assert.deepEqual(asked, ["pylon-th-1"]);
});

test("woken settles once the loop ingests the node's next event, so a wait for a pylon to run sees what it brought", async (t) => {
  const registry = seedRegistry(openRegistry(":memory:"), { nodes: [node] });
  t.after(() => registry.close());
  const queued: ProbeEvent[] = [];
  let push: (() => void) | null = null;
  const send = (event: ProbeEvent) => { queued.push(event); push?.(); };
  const probe = {
    node,
    async *observe(signal: AbortSignal) {
      while (!signal.aborted) {
        while (queued.length > 0) yield queued.shift()!;
        await new Promise<void>((resolve) => { push = resolve; signal.addEventListener("abort", () => resolve(), { once: true }); });
      }
    },
  } as unknown as ProbeClient;
  const loop = startLoop({ guide: undefined, registry, probes: [probe], ingest: realIngest, policy: soloPolicy, previewPorts, intervalMs: 60_000, log: assert.fail });
  t.after(() => loop.close());
  send({ type: "snapshot", observation: testObservation(node, { observedAt: "2026-11-04T10:00:00.000Z" }) });
  await until("the first snapshot is ingested", () => registry.nodes.node(node)?.observation?.observedAt === "2026-11-04T10:00:00.000Z");
  const woken = watch(loop.woken());
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(await woken(), false, "nothing woke the loop yet");
  send({ type: "snapshot", observation: testObservation(node, { observedAt: "2026-11-04T10:00:01.000Z" }) });
  await until("the loop wakes", woken);
  assert.equal(registry.nodes.node(node)?.observation?.observedAt, "2026-11-04T10:00:01.000Z", "the registry holds the event by then");
});

test("a removed person's pylon that failed while it ran is paused once a snapshot shows it running, though none had at the restart", async (t) => {
  const registry = openRegistry(tempDb());
  const bob = "bob@example.com" as Person;
  const thread = seed(registry, { owner: bob });
  const fake = fakeNode({ autoFinish: false });
  const first = polled(startLoop({ guide: undefined, registry, probes: [fake.probe], ingest, policy: soloPolicy, previewPorts, intervalMs: 10, reconnectMs: 10, log: () => {} }));
  await until("the spawn runs", () => fake.running().length === 1);
  fake.finish(fake.running()[0]!);
  await until("the pylon runs", () => fake.pylons.get(thread.pylonId)?.phase === "running");
  first.close();
  registry.threads.savePylon({ ...registry.threads.pylon(thread.pylonId)!, failed: "relaunch failed: the guest did not answer" });
  observeNode(registry, { node, probeBootId: "boot-before-the-restart", artifacts: [image], pylons: [] });

  archiveOwnersLeft(registry, installPolicy(peopleOf({ "alice@example.com": "admin" })), () => {});
  assert.equal(registry.threads.thread(thread.id)!.status, "archived");
  assert.equal(observedPylon(registry, registry.threads.pylon(thread.pylonId)!), "absent", "at the restart no snapshot shows the pylon running");
  run(t, registry, fake.probe, { log: () => {}, onSnapshot: (at, observation) => retryFailedOfOwnersLeft(registry, at, observation, () => {}) });
  await until("the pause runs", () => fake.running().length === 1);
  assert.deepEqual(kinds(fake.submitted), ["spawn fresh", "pause"], "the planner pauses the running VM rather than leave it on bob's tokens");
});

test("a fresh spawn on a probe with initialLaunch fences the Claude session ID and shares it with the follow-up open-session", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true, initialLaunch: true, longPrompts: true }, "/poteto-mode ship it");
  const commands: unknown[] = [];
  const probe: ProbeClient = {
    ...fake.probe,
    command: async (pylonId, command) => {
      assert.equal(pylonId, thread.pylonId);
      commands.push(command);
      return { kind: "open-session", terminal: "t1" };
    },
  };
  const loop = run(t, registry, probe);
  await until("worker started", () => registry.threads.worker(thread.id)?.state === "started");
  await loop.wake(node);
  const spawn = fake.submitted.find((j) => j.kind === "spawn");
  assert.ok(spawn?.kind === "spawn" && spawn.initialSession !== undefined, "fresh spawn carries initialSession");
  const session = registry.threads.worker(thread.id)!.session;
  assert.equal(spawn.initialSession.resume, session);
  assert.equal(spawn.initialSession.prompt, "/poteto-mode ship it");
  assert.equal(spawn.initialSession.model, "claude-opus-5-5");
  assert.deepEqual(commands, [{ kind: "open-session", ...spawn.initialSession }]);
});

// Exercises loop.ts's WorkerDriver dispatch with a synthetic terminal harness; production initialSessionSchema still restricts probes to built-in terminal harnesses.
test("a fresh spawn's initialSession uses the thread worker's harness rather than hardcoding claude-code", async (t) => {
  const registry = openRegistry(tempDb());
  seedRegistry(registry, { nodes: [node] });
  const harnesses = {
    "alt-terminal": {
      label: "Alt Terminal",
      menu: { text: "New Alt", place: 99 },
      activity: "hooks" as const,
      signIn: null,
      session: { command: "alt", flags: [], oneTerminal: true, prompt: true },
      setup: { files: [] },
      shared: false,
      install: { kind: "none" as const },
      worker: { driver: "terminal" as const },
    },
  };
  const thread = testThread();
  registry.threads.createThread(thread, testPylon(thread, { node, boot: { image, harnesses } }), { worker: { prompt: "ship it", harness: "alt-terminal" } });
  const fake = fakeNode({ autoFinish: true, initialLaunch: true, longPrompts: true });
  const commands: PylonCommand[] = [];
  const probe: ProbeClient = { ...fake.probe, command: async (_, command) => { commands.push(command); return { kind: "open-session", terminal: "t1" }; } };
  const loop = run(t, registry, probe);
  await until("worker started", () => registry.threads.worker(thread.id)?.state === "started");
  await loop.wake(node);
  const spawn = fake.submitted.find((j) => j.kind === "spawn");
  assert.ok(spawn?.kind === "spawn" && spawn.initialSession !== undefined, "terminal worker spawn carries initialSession");
  const session = registry.threads.worker(thread.id)!.session;
  assert.deepEqual(spawn.initialSession, { harness: "alt-terminal", title: thread.title, resume: session, prompt: "ship it" });
  assert.deepEqual(commands, [{ kind: "open-session", ...spawn.initialSession }]);
});

test("an ACP worker's fresh spawn carries no initialSession, and its launch sends its first prompt through its driver once, under its session", async (t) => {
  const registry = openRegistry(tempDb());
  seedRegistry(registry, { nodes: [node] });
  const harnesses = harnessDefinitionsSchema.parse({ "fake-acp": { label: "Fake ACP", session: { command: "node" }, install: { kind: "none" }, worker: { driver: "acp", argv: ["node", "fake-acp-agent.mjs"] } } });
  const thread = testThread();
  registry.threads.createThread(thread, testPylon(thread, { node, boot: { image, harnesses } }), { worker: { prompt: "fix the bug", harness: "fake-acp" } });
  const fake = fakeNode({ autoFinish: true, initialLaunch: true, longPrompts: true });
  const commands: PylonCommand[] = [];
  const probe: ProbeClient = { ...fake.probe, command: async (_, command) => { commands.push(command); return { kind: "send-worker", outcome: "sent", terminal: "/home/user/.nexus/workers/s.jsonl", resumed: true }; } };
  const loop = run(t, registry, probe);
  await until("worker started", () => registry.threads.worker(thread.id)?.state === "started");
  await loop.wake(node);
  const spawn = fake.submitted.find((j) => j.kind === "spawn");
  assert.ok(spawn?.kind === "spawn");
  assert.equal(spawn.initialSession, undefined, "an initialSession is a prompted Claude launch");
  const { session } = registry.threads.worker(thread.id)!;
  assert.deepEqual(commands, [{ kind: "send-worker", harness: "fake-acp", session, text: "fix the bug", requestId: `launch:${session}` }]);
});

test("an ACP worker a handoff started launches once its seed is applied, and its launch names the session the seed placed for the bridge to load", async (t) => {
  const registry = openRegistry(tempDb());
  seedRegistry(registry, { nodes: [node] });
  const harnesses = harnessDefinitionsSchema.parse({ "fake-acp": { label: "Fake ACP", session: { command: "node" }, install: { kind: "none" }, worker: { driver: "acp", argv: ["node", "fake-acp-agent.mjs"] } } });
  const thread = testThread();
  const handoff = {
    from: { host: "laptop", path: "/work/acme" }, git: { head: "1".repeat(40), index: "2".repeat(40), worktree: "3".repeat(40) },
    conversation: { harness: "fake-acp", session: "s-laptop", files: [{ path: "s-laptop.jsonl" }] }, session: "s-laptop", seeded: null,
  } satisfies WorkerHandoff;
  registry.threads.createThread(thread, testPylon(thread, { node, boot: { image, harnesses } }), { worker: { prompt: "recall", harness: "fake-acp", handoff } });
  const fake = fakeNode({ autoFinish: true, initialLaunch: true, longPrompts: true });
  const commands: PylonCommand[] = [];
  const probe: ProbeClient = { ...fake.probe, command: async (_, command) => { commands.push(command); return { kind: "send-worker", outcome: "sent", terminal: "/home/user/.nexus/workers/s-laptop.jsonl", resumed: true }; } };
  const loop = run(t, registry, probe);
  await until("the pylon runs", () => fake.submitted.some((j) => j.kind === "spawn"));
  await loop.wake(node);
  assert.deepEqual([registry.threads.worker(thread.id)!.state, commands], ["seeding", []], "no launch goes before the seed");

  registry.threads.seedWorker(thread.id, null, null, { kind: "notice", at: 1, tone: "info", text: "continues" }, 1);
  await loop.wake(node);
  await until("worker started", () => registry.threads.worker(thread.id)?.state === "started");
  assert.deepEqual(commands, [{ kind: "send-worker", harness: "fake-acp", session: "s-laptop", text: "recall", requestId: "launch:s-laptop", load: "s-laptop" }]);
});

test("a probe without initialLaunch receives no initialSession on spawn", async (t) => {
  const { registry, thread, fake } = opened({ autoFinish: true }, "/poteto-mode older probe");
  const probe: ProbeClient = { ...fake.probe, command: async () => ({ kind: "open-session", terminal: "t1" }) };
  const loop = run(t, registry, probe);
  await until("worker started", () => registry.threads.worker(thread.id)?.state === "started");
  await loop.wake(node);
  const spawn = fake.submitted.find((j) => j.kind === "spawn");
  assert.ok(spawn?.kind === "spawn");
  assert.equal(spawn.initialSession, undefined);
});
