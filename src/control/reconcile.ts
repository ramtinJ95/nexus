/**
 * The control plane's lifecycle policy, as pure functions. The shell around it (the registry, the tick
 * loop, the probe clients) only feeds facts in and sends the returned job out.
 *
 * Single sources of truth:
 * - The desired phase is derived from the thread and its activity on every tick. It is never stored, so
 *   nothing can forget to update it. A wake is just new activity.
 * - The actual state shown in the dashboard is derived from the last observation and the job in flight.
 * - Drift between a running pylon and its LiveSpec is detected by hash, not by a generation counter.
 * - The planner runs only for pylons in the registry. A pylon a node reports that the registry does not
 *   know is an orphan. The dashboard lists it from the node's observation, and only a human deletes it.
 */
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { retryable } from "../protocol/jobs.ts";
import { heldSecrets, logTailBounds } from "../protocol/observations.ts";
import { isBundleId, type ArtifactId, type CheckpointId, type JobId, type LiveHash, type NodeName, type Person, type PylonId } from "../foundation/ids.ts";
import type { Job, JobEnvelope, JobErrorCode, JobStatus } from "../protocol/jobs.ts";
import type {
  TerminalStatus, NodeObservation, PausedSession, ProbeEvent, PylonObservation, RunningFacts, SessionFact,
} from "../protocol/observations.ts";
import { nodeGrants, requiredArtifacts, type BootInputs, type LiveSpec, type PylonSource } from "../protocol/spawn.ts";
import { harnessNamed, type HarnessId } from "../protocol/harnesses.ts";
import { startedByNexus } from "./agent-protocol.ts";

export type ThreadStatus = "active" | "idle" | "archived" | "deleted";
export const openStatuses = ["active", "idle"] as const satisfies readonly ThreadStatus[];
/** A thread that does not exist is not open. */
export const isOpenStatus = (status: ThreadStatus | undefined): status is (typeof openStatuses)[number] => status === "active" || status === "idle";
/** `reading` runs an archived thread's pylon for the usage backfill without bringing its sessions back. */
export type DesiredPhase = "running" | "reading" | "paused" | "deleted";

export interface ActivityFacts {
  status: ThreadStatus;
  sessionTurnRunning?: boolean;
  sessionActiveUntil?: number;
  /** A feature expects to message the thread's agent before this, such as a review whose reviewer is reading its pull request. */
  awaitedUntil?: number;
  agentTurnRunning: boolean; // the pi-durable turn for this thread, known locally
  lastAgentActivityAt: number; // pi-durable turns, Claude hooks and other observed sessions in `working`
  lastHumanActivityAt: number; // messages, attached terminals, preview hits, dashboard opens
  /**
   * Its pylon was made and has never booted, as a start that waits for room or for its owner's cap. Its thread wants it
   * until it boots, however long that takes with no one active, and the idle rules apply once it has.
   */
  awaitingFirstBoot?: boolean;
}

/**
 * An archived thread's disk, as its archive row, the newest backup and the usage module say: whether its usage is read
 * now, and how far it was read, which the disk's delete waits on.
 */
export interface ArchiveFacts {
  /** When the thread was archived, present only while it is. */
  archivedAt?: number;
  /** The usage backfill, or the settle of this archive, reads this archived thread's pylon now. */
  readingUsage?: boolean;
  /** When this archive's settle read every transcript on its pylon to the end, in a wake for reading after its pause. */
  usageSettledAt?: number;
  /** This archive's last settle that failed, why, and how many failed in a row. Present only while it is unsettled. */
  settleFailure?: { reason: string; at: number; count: number };
  /** When the newest backup the control plane has seen verify began, for an archived thread, whose disk waits on one. */
  backedUpAt?: number;
  /** Why this archive's next settle waits, such as no room on its node, while it is unsettled and waits. */
  settleWaiting?: string;
  /** Why this archive's usage cannot be read, as of a failed pylon, so its disk goes at the end of its hold with it unread. */
  usageUnread?: string;
}

/** What decides when an archived thread's disk goes: its status, its archive, and who started it, which sets its hold. */
export type DiskFacts = Pick<ActivityFacts, "status"> & ArchiveFacts & { startedBy: string };

const hour = 60 * 60_000;
/** Idle pause thresholds: 5 minutes after agent activity, 10 minutes after human activity. */
export const idlePolicy = { agentIdleMs: 5 * 60_000, humanIdleMs: 10 * 60_000 } as const;
/**
 * How long an archived thread keeps its pylon's disk at least, by who started the thread: a person, who may unarchive
 * it, or Nexus, whose reviewer, check and verify threads nobody unarchives, as the person decided on 2026-12-06.
 */
export const archivedDiskHoldMs = { person: 24 * hour, nexus: hour } as const;
/** The hold of the disk of an archived thread `startedBy` started. A starter that is not Nexus gets the person's, the longer. */
export const diskHoldMs = (startedBy: string): number => archivedDiskHoldMs[startedByNexus(startedBy) ? "nexus" : "person"];
/**
 * An archive's usage not read this long after its archive will not be read on its own. Settles wake one archived pylon
 * at a time, so a read may wait hours for its turn, and the deadline counts from the archive whatever the disk's hold.
 */
export const settleOverdueMs = 48 * hour;
/** Settles of one archive that failed this many times in a row will not succeed on their own: its pylon failed, or its disk does not boot or read. */
export const settleFailuresFail = 3;

/**
 * Why an archived thread's disk outlives its hold, or null once it may go: the token usage on it was read to its
 * end after its pylon last ran, and a backup that began after that read verified, so the numbers are in the registry
 * and in a backup of it before the only copy of their transcripts goes. A disk whose usage cannot be read, as a failed
 * pylon's, is not kept for it, as the person decided on 2026-11-02.
 */
export function diskKept(a: ArchiveFacts): string | null {
  if (a.usageUnread !== undefined) return null;
  const f = a.settleFailure;
  if (a.usageSettledAt === undefined) {
    return `its token usage is not read to its end yet${f === undefined ? "" : `, and reading it failed ${f.count === 1 ? "once" : `${f.count} times in a row`}, the last because ${f.reason}`}${a.settleWaiting === undefined ? "" : `. Its next read waits, as ${a.settleWaiting}`}`;
  }
  if (a.backedUpAt === undefined || a.backedUpAt <= a.usageSettledAt) return "it waits for a backup that begins after its token usage was read";
  return null;
}

/** Why the archived thread's disk is kept past its hold at `now`, or null while it is under it or may go. */
export function keptPastHold(a: DiskFacts, now: number): string | null {
  return a.status === "archived" && a.archivedAt !== undefined && now - a.archivedAt >= diskHoldMs(a.startedBy) ? diskKept(a) : null;
}

/** Whether the archive's usage will not be read without the person: its settles keep failing, or it is overdue. */
export function settleStuck(a: DiskFacts, now: number): boolean {
  return keptPastHold(a, now) !== null && a.usageSettledAt === undefined
    && ((a.settleFailure?.count ?? 0) >= settleFailuresFail || now - a.archivedAt! >= settleOverdueMs);
}

export function desiredPhase(a: ActivityFacts & DiskFacts, now: number): DesiredPhase {
  if (a.status === "deleted") return "deleted";
  if (a.status === "archived") {
    return a.archivedAt !== undefined && now - a.archivedAt >= diskHoldMs(a.startedBy) && diskKept(a) === null ? "deleted"
      : a.readingUsage === true ? "reading" : "paused";
  }
  if (a.awaitingFirstBoot === true) return "running";
  // A preview hit on a paused pylon updates lastHumanActivityAt, which is what wakes it.
  const busy = a.agentTurnRunning || (a.sessionActiveUntil ?? 0) > now || (a.awaitedUntil ?? 0) > now
    || now - a.lastAgentActivityAt < idlePolicy.agentIdleMs
    || now - a.lastHumanActivityAt < idlePolicy.humanIdleMs;
  return busy ? "running" : "paused";
}

/** The pylon is to be up: running, or booted to read an archived thread's usage. */
export const wantsToRun = (a: ActivityFacts & DiskFacts, now: number) => ["running", "reading"].includes(desiredPhase(a, now));

export interface PlanInput {
  pylonId: PylonId;
  node: NodeName;
  nodeOnline: boolean;
  desired: DesiredPhase;
  /** Everything a boot needs except its source, which the planner picks from the observation. */
  boot: Omit<BootInputs, "source">;
  firstBoot: Extract<PylonSource, { kind: "template" | "fresh" }>;
  live: LiveSpec;
  liveHash: LiveHash;
  nextCheckpoint: CheckpointId; // minted by the registry, used only if this step is a pause
  observed: PylonObservation | "absent";
  /** The node's gateway routes a preview port to the pylon. A paused pylon keeps its routes, and only a delete removes them. */
  previewsRouted: boolean;
  nodeArtifacts: ReadonlySet<ArtifactId>;
  /** The secrets the node holds: those in its secret file, and the held secrets the control plane has handed its probe. */
  nodeSecrets: ReadonlySet<string>;
  inFlight: JobStatus | null; // for this pylon, or for an artifact this pylon is waiting on
  /** Consecutive failed jobs, and the last one's. A success clears both. */
  attempts: Attempts;
  /** A human retried the pylon after the planner gave up, and no job has succeeded nor the planner finished or given up since. */
  retrying: boolean;
  /** The planner's verdict when it gave up on the pylon, until a human retry. */
  failed: string | null;
  /**
   * Why the node has no memory to boot the pylon now (placement.ts wakeShort), or null. Asked only of a step that boots,
   * since it reads every pylon on the node, and asking it of each pylon of a pass made the pass grow with their square.
   */
  noRoom(): string | null;
  /** The boot, by its `bootedAt`, whose transcripts a settle sealed. */
  sealedBoot?: string;
  /** Online nodes other than `node` that hold the artifact. */
  holders(artifact: ArtifactId): readonly NodeName[];
  /** The registry's recorded archive hash, which fetch-artifact verifies the copy against. */
  artifactSha256(artifact: ArtifactId): string;
}

/**
 * `message` is the job's message and the end of its log, bounded by failureMessage. `job` is the kind of job that failed,
 * absent in a record from before it was kept.
 */
export interface FailedAttempt { at: number; code: JobErrorCode; message: string; job?: Job["kind"] }
export interface Attempts { count: number; last: FailedAttempt | null }
export const noAttempts: Readonly<Attempts> = Object.freeze({ count: 0, last: null });

/**
 * A failure of an `uncounted` step, its job's or the planner giving up, neither counts against the pylon nor fails it. It
 * goes to the usage module, which woke the pylon only to read it.
 */
export type PlanStep =
  | { kind: "done" }
  | { kind: "wait"; reason: "node-offline" | "in-flight" | "backoff" | "transitioning" }
  /** A boot or a wake that waits for something no retry brings. `why` goes on after "its boot waits, as ", for the thread's detail, its attention and the CLI. */
  | { kind: "wait"; reason: "held-secret" | "no-room"; why: string }
  | { kind: "submit"; job: Job; uncounted?: true }
  | { kind: "fail"; code: JobErrorCode; reason: string; uncounted?: true }; // the registry marks the pylon failed until a human retries

export const maxAttempts = 5;
/** The job error codes the planner never retries, so a pylon whose last job failed with one fails on its next tick. */
export const finalCodes = (Object.keys(retryable) as JobErrorCode[]).filter((code) => !retryable[code]);
const backoffScheduleMs = [5_000, 15_000, 45_000, 120_000, 120_000] as const;
/** How long a delete the planner gave up on waits before it goes again. */
export const deleteRetryMs = 10 * 60_000;
/** The consecutive failed deletes that end `attempts`. tick.ts counts a delete's first failure from one, whatever failed before it. */
export const deleteAttempts = (attempts: Attempts): Attempts => attempts.last?.job === "delete" ? attempts : noAttempts;
/** Wait after the `attempt`th consecutive failure, counting from 1. */
export function backoffMs(attempt: number): number {
  if (!Number.isInteger(attempt) || attempt < 1) throw new RangeError(`attempt must be a positive integer, got ${attempt}`);
  return backoffScheduleMs[Math.min(attempt, backoffScheduleMs.length) - 1]!;
}

/** A rule returns null when it does not apply. planPylon returns the first step a rule gives, in this order. */
type Rule = (input: PlanInput, now: number) => PlanStep | null;

const done: PlanStep = { kind: "done" };
const wait = (reason: "node-offline" | "in-flight" | "backoff" | "transitioning"): PlanStep => ({ kind: "wait", reason });
const held = (reason: "held-secret" | "no-room", why: string): PlanStep => ({ kind: "wait", reason, why });
const submit = (job: Job): PlanStep => ({ kind: "submit", job });
const fail = (code: JobErrorCode, reason: string): PlanStep => ({ kind: "fail", code, reason });

function bootSource(input: PlanInput): PylonSource {
  const o = input.observed;
  return o !== "absent" && o.phase === "stopped" && o.checkpoint !== null ? { kind: "resume", checkpoint: o.checkpoint } : input.firstBoot;
}

const planRules: readonly Rule[] = [
  // 1. Nothing moves to another node on its own, because the disk lives there.
  (i) => i.nodeOnline ? null : wait("node-offline"),
  (i) => i.inFlight?.state === "running" ? wait("in-flight") : null,
  // 3. Delete counts only its own failures, so a pylon whose boots used up the budget, or failed for good, is deleted all
  // the same. A pylon removed by hand is absent but may still have previews published, which only a delete removes.
  (i, now) => {
    if (i.desired !== "deleted") return null;
    if (i.observed === "absent" && !i.previewsRouted) return done;
    const { count, last } = deleteAttempts(i.attempts);
    if (last === null) return submit({ kind: "delete", pylonId: i.pylonId });
    // The verdict is given once, so its event notifies once. Only a delete frees the pylon's room, and a deleted thread
    // has no retry, so a delete that gave up still goes again, slowly.
    const verdict = `gave up deleting after ${maxAttempts} failed attempts, the last with ${last.code}: ${last.message}. It is tried again every ${deleteRetryMs / 60_000} min`;
    if (count === maxAttempts && i.failed !== verdict || count > maxAttempts && i.failed === null) return fail(last.code, verdict);
    if (now < last.at + (count >= maxAttempts ? deleteRetryMs : backoffMs(count))) return wait("backoff");
    return submit({ kind: "delete", pylonId: i.pylonId });
  },
  // A wake for reading retries no failure. Its own go to the usage hold, which gives up on the read (PlanStep).
  ({ desired, attempts: { last } }) => desired === "reading" && last !== null ? wait("backoff") : null,
  ({ attempts: { last } }) => last !== null && !retryable[last.code] ? fail(last.code, `last job failed with ${last.code}, which is not retryable: ${last.message}`) : null,
  ({ attempts: { count, last } }) => last !== null && count >= maxAttempts ? fail(last.code, `gave up after ${count} failed attempts, the last with ${last.code}: ${last.message}`) : null,
  ({ attempts: { count, last } }, now) => last !== null && now < last.at + backoffMs(count) ? wait("backoff") : null,
  // A failed job or interrupted retry can leave a live controller running, unavailable or stuck stopping.
  (i) => i.retrying && i.observed !== "absent" && ["running", "booting", "stopping"].includes(i.observed.phase)
    ? submit({ kind: "pause", pylonId: i.pylonId, checkpoint: i.nextCheckpoint, retry: true }) : null,
  ({ observed: o }) => o !== "absent" && (o.phase === "booting" || o.phase === "stopping" || o.phase === "deleting") ? wait("transitioning") : null,
  // A sealed boot's transcripts are read-only and its user's processes were killed, so it runs no work: it pauses, and
  // the spawn after boots the disk again, without the seal.
  (i) => i.desired === "running" && i.observed !== "absent" && i.observed.phase === "running" && i.sealedBoot !== undefined && i.observed.bootedAt === i.sealedBoot
    ? submit({ kind: "pause", pylonId: i.pylonId, checkpoint: i.nextCheckpoint }) : null,
  // 6. A broken pylon that retryRefusal refuses is never paused either, because the pause could save what broke it.
  (i) => {
    if (i.desired !== "paused") return null;
    if (i.observed === "absent" || i.observed.phase === "stopped") return done;
    // A broken pylon fails, idle or not, so a boot that broke is told: a pause would remove a fresh one whose setup failed
    // and leave its thread with no pylon and nothing said. A human retry still pauses it onto its newest disk.
    if (i.observed.phase === "broken" && !i.retrying) return brokenFailure(i.observed, retryRefusal(i.observed));
    const refused = retryRefusal(i.observed);
    if (i.observed.phase === "broken" && refused !== null) return brokenFailure(i.observed, refused);
    return submit({ kind: "pause", pylonId: i.pylonId, checkpoint: i.nextCheckpoint });
  },
  // 7a. A broken disk is never booted over or replaced on its own. After a human retry it is paused as 6 pauses an idle
  // one: the pause settles it on its newest disk and discards the broken VM, and the next spawn resumes that disk. A VM
  // whose setup failed on this boot is removed by the pause, as it has no checkpoint, so the next spawn boots fresh.
  (i) => {
    if (i.observed === "absent" || i.observed.phase !== "broken") return null;
    const refused = retryRefusal(i.observed);
    if (!i.retrying || refused !== null) return brokenFailure(i.observed, refused);
    return submit({ kind: "pause", pylonId: i.pylonId, checkpoint: i.nextCheckpoint });
  },
  // 7b. Templates are built before planPylon runs. See chooseTemplate in control/templates.ts.
  // A running VM ignores its boot inputs, so it needs no artifacts, even after its template is collected.
  (i) => {
    if (i.observed !== "absent" && i.observed.phase === "running") return null;
    // A start, or a move, put the owner's bundle on the node, which the backend checks, and a node's observation may list
    // it only later. A bundle no other node holds is left to that check, and one another node holds is fetched from it.
    const missing = requiredArtifacts({ ...i.boot, source: bootSource(i) }).find((id) => !i.nodeArtifacts.has(id) && (!isBundleId(id) || i.holders(id).length > 0));
    if (missing === undefined) return null;
    const from = i.holders(missing)[0];
    if (from === undefined) return fail("artifact-missing", `no online node holds ${missing}`);
    const sha256 = isBundleId(missing) ? i.boot.ownerSetup!.bundle!.sha256 : i.artifactSha256(missing);
    return submit({ kind: "fetch-artifact", artifact: missing, from, sha256 });
  },
  // 7c. A pylon woken for reading needs nothing of `live`, and its probe reports no liveHash for a spawn that did not
  // bring the sessions back, so the spawn once its thread runs again brings them back.
  ({ observed: o, liveHash, desired }) => o !== "absent" && o.phase === "running" && (o.liveHash === liveHash || desired === "reading") ? done : null,
  // 7d. A probe older than a held secret fails the spawn for good, as in a deploy that upgrades the control plane first,
  // and one that has not been handed it yet, as after a restart, would boot a pylon whose first requests are refused.
  // An owner's grant of the same name is handed for its one pylon, never to the node, so it holds no boot.
  (i) => {
    const missing = nodeGrants(i.boot).find((s) => heldSecrets.includes(s.name) && !i.nodeSecrets.has(s.name));
    return missing === undefined ? null : held("held-secret", secretNotHandedOver(i.node, missing.name));
  },
  // 7e. A boot or a wake never commits more memory than its node has. It waits, with no attempt counted, until a pause or a delete frees it.
  (i) => {
    const short = i.noRoom();
    return short === null ? null : held("no-room", short);
  },
  (i) => submit({ kind: "spawn", pylonId: i.pylonId, boot: { ...i.boot, source: bootSource(i) }, live: i.live, liveHash: i.liveHash, ...(i.desired === "reading" ? { relaunch: false } : {}) }),
];

/**
 * Why rule 7d holds a boot. The handover takes a moment after a probe starts, and never comes while the control plane's
 * own sign-in gives no token, which `nexus doctor`'s login check says.
 */
export const secretNotHandedOver = (node: NodeName, name: string) =>
  `the control plane has not handed ${node}'s probe ${name}, which the pylon is granted. That takes a moment after a probe starts, and never happens while the control plane's own sign-in fails, which \`nexus doctor\` says`;

/**
 * Why a human retry of a pylon observed this way cannot help, or null when it can. A disk that holds a failed setup
 * would fail its resume the same way, and a cause this control plane does not know gives it nothing to decide on.
 */
export function retryRefusal(observed: PylonObservation | "absent"): string | null {
  if (observed === "absent" || observed.phase !== "broken") return null;
  switch (observed.cause) {
    case "saved-setup": return "Its disk holds the failed setup, and every boot of that disk fails the same way, so a retry cannot help. Start again from the project";
    case "unknown": return "The node did not say why the pylon broke in a way this control plane understands. Upgrade Nexus on the node and the control plane, or start again from the project";
    default: return null;
  }
}

const brokenFailure = (observed: Extract<PylonObservation, { phase: "broken" }>, refused: string | null): PlanStep =>
  fail("backend", failureMessage(`pylon is broken: ${observed.detail}${refused === null ? "" : `. ${refused}`}`, observed.logTail));

const maxMessageChars = 500;

/**
 * A failure's message and the last lines of its log, trimmed and bounded by logTailBounds as the node reads a controller
 * log. The record carries it into the planner's reason, so the API, the dashboard and the loop's log say why without
 * the node's logs.
 */
export function failureMessage(message: string, logTail: string): string {
  const log = logTail.trim().split("\n").slice(-logTailBounds.lines).join("\n").slice(-logTailBounds.chars);
  return [message.trim().slice(0, maxMessageChars), log].filter((part) => part !== "").join("\n");
}

export function planPylon(input: PlanInput, now: number): PlanStep {
  for (const rule of planRules) {
    const step = rule(input, now);
    if (step === null) continue;
    return input.desired === "reading" && (step.kind === "submit" || step.kind === "fail") ? { ...step, uncounted: true } : step;
  }
  throw new Error("unreachable: the last plan rule always returns a step");
}

/**
 * `absent` means only that the node does not have the pylon: not created yet, deleted, or lost. Nothing
 * records a deletion, so the thread's status, not this state, says whether the pylon is gone for good.
 */
export type ActualState = "spawning" | "running" | "pausing" | "paused" | "deleting" | "absent" | "failed" | "unknown";

const inFlightState: Partial<Record<Job["kind"], ActualState>> = { spawn: "spawning", pause: "pausing", delete: "deleting" };
const observedState: { readonly [P in PylonObservation["phase"] | "absent"]: ActualState } = {
  booting: "spawning", running: "running", stopping: "pausing", stopped: "paused", deleting: "deleting", absent: "absent",
  broken: "failed", // the backend says the VM was interrupted or failed. The planner pauses or fails it.
};

/** What the data model calls Pylon.actualState, computed rather than stored. */
export function actualState(observed: PylonObservation | "absent", inFlight: JobStatus | null, nodeOnline: boolean, gaveUp: boolean): ActualState {
  // Offline shows the last observation in the dashboard, marked stale.
  if (!nodeOnline) return "unknown";
  if (gaveUp) return "failed";
  const fromJob = inFlight?.state === "running" ? inFlightState[inFlight.kind] : undefined;
  return fromJob ?? observedState[observed === "absent" ? "absent" : observed.phase];
}

const envelopeTtlMs = 30_000;
export function envelope(job: Job, node: NodeName, now: number): JobEnvelope {
  return {
    jobId: randomUUID() as JobId,
    node,
    issuedAt: new Date(now).toISOString(),
    notAfter: new Date(now + envelopeTtlMs).toISOString(),
    job,
  };
}

/** Record writes derived from one probe event. The control plane is the only writer of every record. */
export type RegistryWrite =
  | { record: "node"; node: NodeName; state: "online" | "offline"; capacity: NodeObservation["capacity"] }
  /** The pylon's whole list: a session it does not list is gone. Adopts terminals opened by hand, such as in herdr-app. */
  | { record: "sessions"; pylonId: PylonId; sessions: readonly SessionRow[] }
  /** The pylon paused without saying what its wake brings back, so every session it had is paused. */
  | { record: "sessions-paused"; pylonId: PylonId }
  /**
   * The pylon runs again, but its sessions are not read yet. Each paused one runs in the terminal it had, with its
   * status unknown, and one that had no terminal, which its last wake failed to bring back, is failed until a read says
   * otherwise.
   */
  | { record: "sessions-resumed"; pylonId: PylonId }
  | { record: "output"; pylonId: PylonId; kind: "branch" | "diff" | "preview" | "file"; ref: string }
  | { record: "preview"; pylonId: PylonId; service: string; httpsPort: number; ready: boolean }
  | { record: "activity"; pylonId: PylonId; human: number | null; agent: number | null }
  | { record: "job"; status: JobStatus };

/**
 * A session as the registry keeps it, but its pylon: running in a terminal, paused with its pylon, or failed to come
 * back from the last wake (SessionFact). `status` is null where the observation has none, so the row keeps the
 * status it last had.
 */
export type SessionRow = { id: string; harness: HarnessId; harnessSessionId: string | null; title: string | null } & (
  | { state: "running"; terminal: string; status: TerminalStatus; message: null }
  | { state: "paused"; terminal: string | null; status: null; message: null }
  | { state: "failed"; terminal: string | null; status: null; message: string });

/** Whether a preview hit by `login` on a pylon counts as human activity on its thread. */
export type PreviewHitter = (pylonId: PylonId, login: string | null) => boolean;
/** A solo install's operator owns every thread, so every hit counts. A shared install counts its thread's owner's hits alone. */
export const previewHitter = (people: { shared: boolean }, ownerOf: (pylonId: PylonId) => Person | undefined): PreviewHitter =>
  people.shared ? (pylonId, login) => login !== null && login === ownerOf(pylonId) : () => true;

/**
 * `node` is the probe the event came from. `known` maps each registry pylon on that node the pass would tick to the
 * last observation ingested for it, or "absent". A deleted or archived thread's pylon that the node neither lists nor
 * routes is left out once nothing is left to settle. Every write is an upsert, so ingesting an event twice is harmless.
 *
 * - Nothing is written for a pylon missing from `known`, an orphan, not even a preview hit.
 * - A snapshot is the whole node, so a known pylon it omits is ingested as "absent".
 * - Sessions are written as the pylon's whole list whenever it differs from the previous observation's, and whenever
 *   the pylon is in `unlisted`, as loop.ts names each pylon whose list this control plane has not written since it
 *   started or since it was last left out of `known`. The previous observation may be one an older control plane stored, whose rows do not match it: one from
 *   before paused sessions deleted a paused pylon's rows. A running
 *   pylon lists its terminals and the sessions its last wake failed to bring back. A stopped one lists, as paused, what
 *   its pause recorded, under the IDs they ran under, or says nothing (null), and then every session it had is
 *   paused. A booting, stopping, deleting or broken pylon says nothing, so its rows stand until the next list. An
 *   absent pylon has none. Running sessions the probe could not read (null) write nothing, and loop.ts stores the last
 *   list read in their place, except on the pylon's first running observation, or its first since this control plane
 *   started: a pylon that runs has no paused session, so that one resumes them (sessions-resumed) until the first list
 *   after the wake replaces them.
 * - Outputs are diffed against the previous observation, and derived here, not reported by the probe as outputs: a branch with pushedAs is "branch" with
 *   that ref, a dirty tree is "diff" with the head as ref (one per head), a ready preview is "preview" with
 *   the service as ref, and a declared output keeps its kind with its declaration id as ref. Outputs are
 *   never retracted, so only new ones are written.
 * - A preview is ready while a running pylon reports it published and warmed on its port. It stops being ready
 *   when the report drops it or the pylon stops running.
 * - A working session is agent activity, unless its harness's hooks report its activity, as Claude Code's do. One of a
 *   harness this build does not know counts. An attached client is human activity. Both are at `now`, the time the
 *   control plane received the event. A preview hit is human activity at its own time.
 * - A preview hit counts only when `counts` says its login may keep the pylon awake: on a shared install only its
 *   thread's owner's, as previewHitter builds it, so a teammate browsing a preview leaves the idle clock alone.
 * - A stopped or broken pylon newly marked wakeAfterBoot is agent activity at `now`: the node's shutdown paused it while
 *   it ran, so it runs again for agentIdleMs, resumed from that checkpoint, and then sleeps under the idle policy. An
 *   archived thread ignores activity, so its pylon stays paused. Agent, not human, because a boot is not a person, and
 *   human activity says someone works on the thread. A marked pylon in `unlisted` counts again, so a control plane
 *   that stopped between ingesting the mark and the spawn still wakes it once it starts.
 */
export function ingest(event: ProbeEvent, node: NodeName, known: ReadonlyMap<PylonId, PylonObservation | "absent">, now: number, unlisted: ReadonlySet<PylonId> = new Set(), counts: PreviewHitter = () => true): readonly RegistryWrite[] {
  const observed = (pylon: PylonObservation): RegistryWrite[] => {
    const previous = known.get(pylon.pylonId);
    return previous === undefined ? [] : pylonWrites(pylon.pylonId, previous, pylon, now, unlisted.has(pylon.pylonId));
  };
  switch (event.type) {
    case "session-event": return [];
    case "snapshot": {
      const o = event.observation;
      if (o.node !== node) throw new Error(`a snapshot from ${node}'s probe names node ${o.node}`);
      const listed = new Set(o.pylons.map((p) => p.pylonId));
      return [
        { record: "node", node, state: "online", capacity: o.capacity },
        ...o.jobs.map((status): RegistryWrite => ({ record: "job", status })),
        ...o.pylons.flatMap(observed),
        ...[...known].filter(([id]) => !listed.has(id)).flatMap(([id, previous]) => pylonWrites(id, previous, "absent", now, unlisted.has(id))),
      ];
    }
    case "pylon": return observed(event.pylon);
    case "job": return [{ record: "job", status: event.status }];
    case "preview-hit": return known.has(event.pylonId) && counts(event.pylonId, event.login) ? [{ record: "activity", pylonId: event.pylonId, human: Date.parse(event.at), agent: null }] : [];
  }
}

type Facts = Pick<RunningFacts, "sessions" | "git" | "previews" | "declaredOutputs" | "attachedClients">;
const notRunning: Facts = { sessions: [], git: null, previews: [], declaredOutputs: [], attachedClients: 0 };
const factsOf = (o: PylonObservation | "absent"): Facts => o !== "absent" && o.phase === "running" ? o : notRunning;

/** The pylon's sessions as the observation says, `paused` for a stopped pylon that says nothing, and null when it says nothing. */
function sessionsOf(o: PylonObservation | "absent"): readonly SessionRow[] | "paused" | null {
  if (o === "absent") return [];
  const common = (s: SessionFact | PausedSession) => ({ id: s.id, harness: s.harness, harnessSessionId: s.harnessSessionId, title: s.title ?? null });
  switch (o.phase) {
    case "running": return o.sessions?.map((s): SessionRow => s.state === "failed"
      ? { ...common(s), state: "failed", terminal: s.terminal, status: null, message: s.message }
      : { ...common(s), state: "running", terminal: s.terminal, status: s.status, message: null }) ?? null;
    case "stopped": {
      const paused = o.sessions;
      return paused === null ? "paused" : paused.map((s): SessionRow => ({ ...common(s), state: "paused", terminal: s.terminal, status: null, message: null }));
    }
    default: return null;
  }
}

function pylonWrites(pylonId: PylonId, previous: PylonObservation | "absent", current: PylonObservation | "absent", now: number, unlisted: boolean): RegistryWrite[] {
  const before = factsOf(previous);
  const after = factsOf(current);
  const writes: RegistryWrite[] = [];

  const sessions = sessionsOf(current);
  if (sessions !== null && (unlisted || !isDeepStrictEqual(sessionsOf(previous), sessions))) {
    writes.push(sessions === "paused" ? { record: "sessions-paused", pylonId } : { record: "sessions", pylonId, sessions });
  } else if (current !== "absent" && current.phase === "running" && current.sessions === null && (unlisted || previous === "absent" || previous.phase !== "running")) {
    writes.push({ record: "sessions-resumed", pylonId });
  }

  const had = new Set(outputsOf(before).map(({ kind, ref }) => `${kind} ${ref}`));
  for (const { kind, ref } of outputsOf(after)) {
    if (!had.has(`${kind} ${ref}`)) writes.push({ record: "output", pylonId, kind, ref });
  }

  const wasReady = readyPreviews(before);
  const isReady = readyPreviews(after);
  for (const [key, p] of isReady) if (!wasReady.has(key)) writes.push({ record: "preview", pylonId, ...p, ready: true });
  for (const [key, p] of wasReady) if (!isReady.has(key)) writes.push({ record: "preview", pylonId, ...p, ready: false });

  // A boot that just finished is agent activity, so its idle clocks start once it runs: a fresh setup can outlast the
  // human idle time, and a pylon that came up idle by them was paused as its worker took its first prompt.
  const booted = current !== "absent" && current.phase === "running" && (previous === "absent" || previous.phase !== "running" || previous.bootedAt !== current.bootedAt);
  const woke = booted || markedForWake(current) && (unlisted || !markedForWake(previous));
  const agent = woke || after.sessions?.some((s) => harnessNamed(s.harness)?.activity !== "hooks" && s.state === "running" && s.status === "working") ? now : null;
  const human = after.attachedClients > 0 ? now : null;
  if (agent !== null || human !== null) writes.push({ record: "activity", pylonId, human, agent });
  return writes;
}

const markedForWake = (o: PylonObservation | "absent") => o !== "absent" && (o.phase === "stopped" || o.phase === "broken") && o.wakeAfterBoot === true;

const readyPreviews = (f: Facts) => new Map(f.previews.map(({ service, httpsPort }) => [`${service} ${httpsPort}`, { service, httpsPort }]));

function outputsOf(f: Facts): { kind: Extract<RegistryWrite, { record: "output" }>["kind"]; ref: string }[] {
  return [
    ...(f.git?.branches ?? []).flatMap((b) => b.pushedAs === null ? [] : [{ kind: "branch" as const, ref: b.pushedAs }]),
    ...(f.git?.dirty ? [{ kind: "diff" as const, ref: f.git.head }] : []),
    ...f.previews.map((p) => ({ kind: "preview" as const, ref: p.service })),
    ...f.declaredOutputs.map((d) => ({ kind: d.kind, ref: d.id })),
  ];
}
