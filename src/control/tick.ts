/**
 * One reconcile tick for one pylon. It settles the job in flight, asks planPylon for the next step against
 * the node's latest observation, and submits it. The caller owns where the record lives: the control
 * plane's loop saves it to the registry, and the slice test keeps it in memory.
 */
import { envelope, failureMessage, noAttempts, planPylon, type FailedAttempt, type PlanInput, type PlanStep } from "./reconcile.ts";
import type { DesiredPhase } from "../contract/threads.ts";
import { checkpointId, type CheckpointId, type JobId, type NodeName, type ThreadId } from "../foundation/ids.ts";
import type { InitialSession, Job, JobEnvelope, JobStatus } from "../protocol/jobs.ts";
import type { NodeObservation } from "../protocol/observations.ts";
import type { ProbeError } from "../protocol/http.ts";
import type { ProbeClient } from "../protocol/client.ts";
import { observedIn } from "./node-store.ts";

export interface PylonRecord {
  thread: string;
  pylonId: PlanInput["pylonId"];
  node: PlanInput["node"];
  /** Derived from the thread on every tick. The registry never stores it. */
  desired: DesiredPhase;
  boot: PlanInput["boot"];
  firstBoot: PlanInput["firstBoot"];
  live: PlanInput["live"];
  liveHash: PlanInput["liveHash"];
  /** Completed pauses. The next checkpoint is numbered after them. */
  pauses: number;
  /**
   * Saved before it is sent, so a control plane that restarts mid-submit still asks the probe about it. `uncounted` is
   * the step's (PlanStep), which the envelope the probe gets does not carry.
   */
  submitted: (JobEnvelope & { uncounted?: true }) | null;
  attempts: PlanInput["attempts"];
  /** Set when the planner gives up. Only a human clears it, through the API's pylon retry. */
  failed: string | null;
  /**
   * Set by the API's pylon retry. Cleared when a job succeeds or the planner finishes or gives up, so one retry
   * settles a broken instance at most once, and a later breakage still waits for a human.
   */
  retrying: PlanInput["retrying"];
  /** When its first spawn succeeded. Absent until then, which keeps its thread wanting it (ActivityFacts.awaitingFirstBoot). */
  bootedAt?: number;
}

export function newPylonRecord(fields: Omit<PylonRecord, "pauses" | "submitted" | "attempts" | "failed" | "retrying">): PylonRecord {
  return { ...fields, pauses: 0, submitted: null, attempts: noAttempts, failed: null, retrying: false };
}

export const nextCheckpoint = (pylon: PylonRecord): CheckpointId => checkpointId(pylon.thread as ThreadId, pylon.pauses + 1);

export interface TickContext {
  probe: ProbeClient;
  /** The node's latest observation, or null while its probe is unreachable. */
  observation: NodeObservation | null;
  holders: PlanInput["holders"];
  artifactSha256: PlanInput["artifactSha256"];
  /** Called after every change to the record, including just before a submit. */
  save(pylon: PylonRecord): void;
  /**
   * The desired phase as it stands now, read again after a wait on the probe, so no plan acts on one it overturned. A
   * tick that does not wait plans on the desired phase its pylon came with.
   */
  desired: () => DesiredPhase;
  /** The boot whose transcripts a settle sealed, read again with the desired phase. */
  sealedBoot: () => string | undefined;
  /** An uncounted step failed (PlanStep). */
  uncountedFailed(failure: FailedAttempt): void;
  /** Why the pylon's node has no memory to boot it now, or null, read against the observation the tick plans on. */
  noRoom(observation: NodeObservation): string | null;
  /**
   * Called right before a fresh `spawn` is submitted to a probe that advertises `initialLaunch`, to fence and return the
   * thread's initial prompted Claude session, if any.
   */
  initialSession?: () => InitialSession | undefined;
  /** Whether a spawn brings back the pylon's sessions. One whose thread's worker hands back leaves them for a later spawn. */
  relaunches?: () => boolean;
}

export async function tick(pylon: PylonRecord, ctx: TickContext): Promise<PlanStep> {
  const failed = failedStep(pylon);
  if (failed !== null) return failed;

  const { probe } = ctx;
  let { observation } = ctx;
  let inFlight: JobStatus | null = null;
  let waited = false;
  if (observation !== null && pylon.submitted !== null) {
    waited = true;
    try {
      const settled = await settle(pylon, ctx, observation);
      if (settled === "wait") return { kind: "wait", reason: "in-flight" };
      if (settled === null) ctx.save(pylon);
      inFlight = settled;
    } catch (err) {
      if ((err as ProbeError).code !== "unreachable") throw err;
      observation = null;
    }
  }
  if (waited) pylon.desired = ctx.desired();
  const failedNow = failedStep(pylon);
  if (failedNow !== null) return failedNow;
  const sealedBoot = ctx.sealedBoot();

  const step = planPylon({
    pylonId: pylon.pylonId,
    node: pylon.node,
    nodeOnline: observation !== null,
    desired: pylon.desired,
    boot: pylon.boot,
    firstBoot: pylon.firstBoot,
    live: pylon.live,
    liveHash: pylon.liveHash,
    nextCheckpoint: nextCheckpoint(pylon),
    observed: observedIn(observation, pylon.pylonId) ?? "absent",
    previewsRouted: observation?.previewRoutes.some((r) => r.pylonId === pylon.pylonId) ?? false,
    nodeArtifacts: new Set(observation?.artifacts ?? []),
    nodeSecrets: new Set(observation?.grants.secrets ?? []),
    inFlight,
    attempts: pylon.attempts,
    retrying: pylon.retrying,
    failed: pylon.failed,
    noRoom: () => observation === null ? null : ctx.noRoom(observation),
    ...(sealedBoot === undefined ? {} : { sealedBoot }),
    holders: ctx.holders,
    artifactSha256: ctx.artifactSha256,
  }, Date.now());

  if (step.kind === "fail" && step.uncounted) {
    ctx.uncountedFailed({ at: Date.now(), code: step.code, message: step.reason });
    return { kind: "wait", reason: "backoff" };
  }
  if (step.kind === "fail") {
    pylon.failed = step.reason;
    pylon.retrying = false;
    ctx.save(pylon);
  }
  if (step.kind === "done" && pylon.retrying) {
    pylon.retrying = false;
    ctx.save(pylon);
  }
  if (step.kind !== "submit") return step;
  const planned = step.job.kind === "spawn" && ctx.relaunches?.() === false ? { ...step.job, relaunch: false as const } : step.job;
  const initialSession = planned.kind === "spawn" && planned.relaunch !== false && observation?.initialLaunch === true
    && !observation.pylons.some((p) => p.pylonId === pylon.pylonId)
    ? ctx.initialSession?.()
    : undefined;
  const job = planned.kind === "spawn" && initialSession !== undefined ? { ...planned, initialSession } : planned;
  const submitted = job === step.job ? step : { ...step, job };

  const sent = await submitJob(probe, job, pylon.node, (env) => {
    pylon.submitted = step.uncounted ? { ...env, uncounted: true } : env;
    ctx.save(pylon);
  });
  if (sent === "accepted") return submitted;
  pylon.submitted = null;
  if (sent !== "retry") recordFailure(pylon, ctx, { at: Date.now(), code: "invalid", message: failureMessage(sent.invalid, ""), job: job.kind }, step.uncounted === true);
  ctx.save(pylon);
  return submitted;
}

/** Delete still reaches the planner, whose rule 3 counts only failed deletes. */
function failedStep(pylon: PylonRecord): PlanStep | null {
  return pylon.failed !== null && pylon.desired !== "deleted" ? { kind: "fail", code: pylon.attempts.last?.code ?? "backend", reason: pylon.failed } : null;
}

/**
 * Sends the job in a new envelope, which `record` saves first, so a send that throws leaves it recorded and the next
 * pass asks the probe about it. "retry" is a refusal that says nothing against the job, busy, expired or draining,
 * which a later pass sends again without counting an attempt.
 */
export async function submitJob(probe: Pick<ProbeClient, "submit">, job: Job, node: NodeName, record: (env: JobEnvelope) => void): Promise<"accepted" | { invalid: string } | "retry"> {
  const env = envelope(job, node, Date.now());
  record(env);
  const reply = await probe.submit(env);
  if ("accepted" in reply) return "accepted";
  switch (reply.rejected) {
    case "invalid": return { invalid: reply.message };
    case "busy": case "expired": case "draining": return "retry";
  }
}

/**
 * The status of a sent job: `listed`, the one the node's observation lists, or else the probe's. When the probe does
 * not know the job it is "wait" while the envelope may still be accepted, and "expired" once it never can be: it was
 * never accepted, or was lost in a probe restart.
 */
export async function jobOutcome(probe: Pick<ProbeClient, "job">, jobId: JobId, notAfter: string, listed?: JobStatus): Promise<JobStatus | "wait" | "expired"> {
  // Only a lookup that began after notAfter proves the envelope can no longer be accepted.
  const askedAt = Date.now();
  const status = listed ?? await probe.job(jobId);
  if (status !== "unknown") return status;
  return askedAt > Date.parse(notAfter) ? "expired" : "wait";
}

/**
 * Folds the submitted job's outcome into the record, and returns its status while it still runs. Returns
 * "wait" when nothing may be planned yet:
 * - The job finished after the observation was read. Planning against that observation would send the job
 *   again, so the tick waits for one that lists the result (see NodeObservation.jobs).
 * - The probe does not know the job, but its envelope has not expired. A control plane that died mid-submit
 *   may have a request still on its way, and a new job planned now could land before it.
 */
async function settle(pylon: PylonRecord, ctx: TickContext, observation: NodeObservation): Promise<JobStatus | "wait" | null> {
  const env = pylon.submitted!;
  const listed = observation.jobs.find((j) => j.jobId === env.jobId);
  const status = await jobOutcome(ctx.probe, env.jobId, env.notAfter, listed);
  if (status === "wait") return "wait";
  if (status === "expired") {
    // It did not fail, so no attempt is counted.
    pylon.submitted = null;
    return null;
  }
  if (status.state === "running") return status;
  if (listed === undefined) return "wait";
  pylon.submitted = null;
  if (status.state === "failed") {
    recordFailure(pylon, ctx, { at: Date.now(), code: status.code, message: failureMessage(status.message, status.logTail), job: env.job.kind }, env.uncounted === true);
    return null;
  }
  pylon.attempts = noAttempts;
  pylon.retrying = false;
  if (status.kind === "pause") pylon.pauses += 1;
  if (status.kind === "spawn") pylon.bootedAt ??= Date.now();
  return null;
}

function recordFailure(pylon: PylonRecord, ctx: TickContext, failure: FailedAttempt, uncounted: boolean) {
  if (uncounted) ctx.uncountedFailed(failure);
  else pylon.attempts = { count: failure.job === "delete" && pylon.attempts.last?.job !== "delete" ? 1 : pylon.attempts.count + 1, last: failure };
}

/** One snapshot from a new observe stream, whose first event is always a snapshot. Null when the probe is unreachable. */
export async function snapshot(probe: ProbeClient): Promise<NodeObservation | null> {
  const abort = new AbortController();
  try {
    for await (const event of probe.observe(abort.signal)) {
      if (event.type !== "snapshot") throw new Error(`observe began with a ${event.type} event, not a snapshot`);
      return event.observation;
    }
  } catch (err) {
    if ((err as ProbeError).code !== "unreachable") throw err;
    return null;
  } finally {
    abort.abort();
  }
  return null;
}
