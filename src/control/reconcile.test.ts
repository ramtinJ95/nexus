import { test } from "node:test";
import assert from "node:assert/strict";
import {
  actualState, archivedDiskMs, backoffMs, desiredPhase, diskKept, envelope, idlePolicy, ingest, planPylon,
  type ActivityFacts, type ArchiveFacts, type DesiredPhase, type PlanInput, type PlanStep, type RegistryWrite, type SessionRow,
} from "./reconcile.ts";
import type { ArtifactId, CheckpointId, ImageId, JobId, LiveHash, NodeName, PylonId, TemplateId } from "../ids.ts";
import { encodeSubmitReply, jobSubject, parseJobEnvelope, parseSubmitReply, type Job, type JobErrorCode, type JobStatus } from "../protocol/jobs.ts";
import {
  encodeProbeEvent, minProbeContract, parseProbeEvent, probeContract, type PausedSession, type ProbeEvent,
  type PylonObservation, type RunningFacts, type SessionFact,
} from "../protocol/observations.ts";
import { chatgptTokenGrant } from "../protocol/secret-grants.ts";
import { requiredArtifacts, type BootInputs, type PylonSource } from "../protocol/spawn.ts";
import { runningPylon, stoppedPylon, testCapacity, testObservation } from "../test-support/kit.ts";

const now = 1_800_000_000_000;
const pylonId = "pylon-t1" as PylonId;
const node = "rj-firebat" as NodeName;
const peer = "infra-testbench" as NodeName;
const image: ImageId = "img-aaaaaaaaaaaa";
const template: TemplateId = "tpl-bbbbbbbbbbbb";
const lastCheckpoint: CheckpointId = "ckpt-t1-1";
const nextCheckpoint: CheckpointId = "ckpt-t1-2";
const liveHash = "hash-current" as LiveHash;

const boot: Omit<BootInputs, "source"> = {
  pylonId,
  image,
  resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 },
  network: { allowedHosts: [], secrets: [] },
  repo: { kind: "clone", url: "git@example.com:r.git", checkout: { branch: "main", commit: "c0ffee" } },
  dotfiles: { repo: "https://example.com/dotfiles.git", ref: "main" },
};
const live = { previews: [], overlay: [] };

const running = (hash: LiveHash | null): PylonObservation => runningPylon(pylonId, { liveHash: hash, bootedFrom: { image, checkpoint: null } });
const stopped = (checkpoint: CheckpointId | null, sessions: readonly PausedSession[] | null = null): PylonObservation => stoppedPylon(pylonId, { checkpoint, sessions });
const broken: PylonObservation = { pylonId, phase: "broken", detail: "qcow2 header unreadable", cause: "controller", logTail: "" };
const brokenSetup: PylonObservation = { pylonId, phase: "broken", detail: "Setup exited 128. Read controller logs", cause: "setup", logTail: "" };
const brokenSavedSetup: PylonObservation = { ...brokenSetup, cause: "saved-setup" };
const brokenUnknown: PylonObservation = { ...broken, cause: "unknown" };
const phase = (p: "booting" | "stopping" | "deleting"): PylonObservation => ({ pylonId, phase: p });

const fresh: PylonSource & { kind: "fresh" } = { kind: "fresh", preSetup: null };
const fromTemplate: PylonSource & { kind: "template" } = { kind: "template", template };
const spawn = (source: PylonSource): PlanStep => ({ kind: "submit", job: { kind: "spawn", pylonId, boot: { ...boot, source }, live, liveHash } });
const spawnForReading = (source: PylonSource): PlanStep => ({ kind: "submit", job: { kind: "spawn", pylonId, boot: { ...boot, source }, live, liveHash, relaunch: false }, uncounted: true });
const asking = (names: readonly string[], owner = false): Omit<BootInputs, "source"> => ({ ...boot, network: { allowedHosts: [], secrets: names.map((name) => ({ name, hosts: ["api.example.com"], ...owner ? { owner: true as const } : {} })) } });
const spawnAsking = (names: readonly string[], source: PylonSource, owner = false): PlanStep => ({ kind: "submit", job: { kind: "spawn", pylonId, boot: { ...asking(names, owner), source }, live, liveHash } });
const pause: PlanStep = { kind: "submit", job: { kind: "pause", pylonId, checkpoint: nextCheckpoint } };
const del: PlanStep = { kind: "submit", job: { kind: "delete", pylonId } };
const gaveUpDeleting = (code: JobErrorCode) => `gave up deleting after 5 failed attempts, the last with ${code}: the probe's ${code} message. It is tried again every 10 min`;
const fetch = (artifact: ArtifactId, from: NodeName): PlanStep => ({ kind: "submit", job: { kind: "fetch-artifact", artifact, from, sha256: `sha-${artifact}` } });
const done: PlanStep = { kind: "done" };
const wait = (reason: "node-offline" | "in-flight" | "backoff" | "transitioning"): PlanStep => ({ kind: "wait", reason });
const noRoom = "rj-firebat has 30 of 31.2 GiB of memory committed, and the pylon needs 4 GiB";
const notHandedOver = "the control plane has not handed rj-firebat's probe NEXUS_CHATGPT_TOKEN, which the pylon is granted. That takes a moment after a probe starts, and never happens while the control plane's own sign-in fails, which `nexus doctor` says";
const held = (reason: "held-secret" | "no-room"): PlanStep => ({ kind: "wait", reason, why: reason === "no-room" ? noRoom : notHandedOver });

const jobInFlight = (state: "running" | "succeeded"): JobStatus => state === "running"
  ? { jobId: "j1" as JobId, subject: pylonId, kind: "spawn", state, startedAt: "2027-01-01T00:00:00Z" }
  : { jobId: "j1" as JobId, subject: pylonId, kind: "spawn", state, finishedAt: "2027-01-01T00:00:00Z" };

/** [count, failed this many ms before now, last code, and the kind of job that failed when the record keeps it]. */
type Attempts = readonly [number, number | null, JobErrorCode | null, Job["kind"]?];

interface Row {
  desired: DesiredPhase;
  observed: PylonObservation | "absent";
  inFlight: "running" | "succeeded" | null;
  attempts: Attempts;
  online: boolean;
  /** Artifacts already on the pylon's node. */
  present: readonly ArtifactId[];
  expect: PlanStep;
  firstBoot?: typeof fresh | typeof fromTemplate;
  holders?: Partial<Record<ArtifactId, readonly NodeName[]>>;
  previewsRouted?: boolean;
  /** A human retried the pylon. */
  retrying?: boolean;
  /** The planner's verdict when it gave up. */
  failed?: string;
  /** Why the node has no memory to boot the pylon. */
  noRoom?: string;
  /** The secrets the boot asks for, and the secrets the node holds. */
  secrets?: { asked: readonly string[]; holds: readonly string[]; owner?: true };
}

const none: Attempts = [0, null, null];
const imageOnly = [image] as const;

const rows: Record<string, Row> = {
  // 1
  "node offline waits": { desired: "running", observed: "absent", inFlight: null, attempts: none, online: false, present: imageOnly, expect: wait("node-offline") },
  "node offline waits even for delete": { desired: "deleted", observed: running(liveHash), inFlight: null, attempts: none, online: false, present: imageOnly, expect: wait("node-offline") },
  // 2
  "a running job waits": { desired: "paused", observed: running(liveHash), inFlight: "running", attempts: none, online: true, present: imageOnly, expect: wait("in-flight") },
  "a finished job does not block": { desired: "running", observed: running(liveHash), inFlight: "succeeded", attempts: none, online: true, present: imageOnly, expect: done },
  // 3
  "delete of an absent pylon is done": { desired: "deleted", observed: "absent", inFlight: null, attempts: none, online: true, present: [], expect: done },
  "delete of an absent pylon whose previews the node still routes submits delete": { desired: "deleted", observed: "absent", previewsRouted: true, inFlight: null, attempts: none, online: true, present: [], expect: del },
  "delete of a running pylon submits delete": { desired: "deleted", observed: running(liveHash), inFlight: null, attempts: none, online: true, present: imageOnly, expect: del },
  "delete ignores the attempt budget": { desired: "deleted", observed: stopped(lastCheckpoint), inFlight: null, attempts: [5, 1_000, "setup-failed"], online: true, present: imageOnly, expect: del },
  "delete ignores the failures of the boots before it": { desired: "deleted", observed: running(liveHash), inFlight: null, attempts: [5, 1_000, "deadline", "spawn"], online: true, present: imageOnly, expect: del },
  "delete waits out the backoff of its own failure": { desired: "deleted", observed: phase("booting"), inFlight: null, attempts: [2, 14_000, "deadline", "delete"], online: true, present: imageOnly, expect: wait("backoff") },
  "delete goes again once its backoff is over": { desired: "deleted", observed: phase("booting"), inFlight: null, attempts: [2, 15_000, "deadline", "delete"], online: true, present: imageOnly, expect: del },
  "delete gives up after five failed deletes in a row": { desired: "deleted", observed: phase("booting"), inFlight: null, attempts: [5, 1_000, "deadline", "delete"], online: true, present: imageOnly, expect: { kind: "fail", code: "deadline", reason: gaveUpDeleting("deadline") } },
  "a delete that gave up after a boot's verdict gives its own": { desired: "deleted", observed: phase("booting"), inFlight: null, attempts: [5, 1_000, "deadline", "delete"], failed: "gave up after 5 failed attempts, the last with deadline: spawn passed its deadline", online: true, present: imageOnly, expect: { kind: "fail", code: "deadline", reason: gaveUpDeleting("deadline") } },
  "a pylon removed by hand whose previews a failing delete never unpublished gives up too": { desired: "deleted", observed: "absent", previewsRouted: true, inFlight: null, attempts: [5, 1_000, "backend", "delete"], online: true, present: [], expect: { kind: "fail", code: "backend", reason: gaveUpDeleting("backend") } },
  "a delete the planner gave up on goes again only after 10 min": { desired: "deleted", observed: phase("booting"), inFlight: null, attempts: [5, 599_000, "deadline", "delete"], failed: gaveUpDeleting("deadline"), online: true, present: imageOnly, expect: wait("backoff") },
  "a delete the planner gave up on goes again after 10 min": { desired: "deleted", observed: phase("booting"), inFlight: null, attempts: [5, 600_000, "deadline", "delete"], failed: gaveUpDeleting("deadline"), online: true, present: imageOnly, expect: del },
  "a delete that keeps failing after the verdict keeps it, so it notifies once": { desired: "deleted", observed: phase("booting"), inFlight: null, attempts: [7, 600_000, "backend", "delete"], failed: gaveUpDeleting("deadline"), online: true, present: imageOnly, expect: del },
  "a deleted pylon that is gone needs nothing, whatever its deletes failed": { desired: "deleted", observed: "absent", inFlight: null, attempts: [5, 1_000_000, "backend", "delete"], online: true, present: [], expect: done },
  "a wake its node has no memory for waits, with no attempt counted": { desired: "running", observed: stopped(lastCheckpoint), inFlight: null, attempts: none, online: true, present: imageOnly, noRoom, expect: held("no-room") },
  "a first boot its node has no memory for waits": { desired: "running", observed: "absent", inFlight: null, attempts: none, online: true, present: imageOnly, noRoom, expect: held("no-room") },
  "a pause goes on though the node has no memory to spare": { desired: "paused", observed: running(liveHash), inFlight: null, attempts: none, online: true, present: imageOnly, noRoom: "short", expect: pause },
  "a delete goes on though the node has no memory to spare": { desired: "deleted", observed: running(liveHash), inFlight: null, attempts: none, online: true, present: imageOnly, noRoom: "short", expect: del },
  "delete does not wait for a transition": { desired: "deleted", observed: phase("stopping"), inFlight: null, attempts: none, online: true, present: imageOnly, expect: del },
  "a failed wake for reading waits rather than failing, whatever its code": { desired: "reading", observed: stopped(lastCheckpoint), inFlight: null, attempts: [1, 600_000, "setup-failed"], online: true, present: imageOnly, expect: wait("backoff") },
  "a wake for reading that failed past the attempt budget still waits": { desired: "reading", observed: stopped(lastCheckpoint), inFlight: null, attempts: [5, 600_000, "backend"], online: true, present: imageOnly, expect: wait("backoff") },
  "a failed wake for reading still waits within its backoff": { desired: "reading", observed: stopped(lastCheckpoint), inFlight: null, attempts: [1, 1_000, "setup-failed"], online: true, present: imageOnly, expect: wait("backoff") },
  "a wake for reading whose failure went to the usage hold leaves no attempt, so its pause goes out at once": { desired: "paused", observed: running(null), inFlight: null, attempts: none, online: true, present: imageOnly, expect: pause },
  "a wake for reading whose failure went to the usage hold leaves no attempt, so a later wake boots at once": { desired: "running", observed: stopped(lastCheckpoint), inFlight: null, attempts: none, online: true, present: imageOnly, expect: spawn({ kind: "resume", checkpoint: lastCheckpoint }) },
  // 4
  "a non-retryable code fails": { desired: "running", observed: "absent", inFlight: null, attempts: [1, 60_000, "setup-failed"], online: true, present: imageOnly, expect: { kind: "fail", code: "setup-failed", reason: "last job failed with setup-failed, which is not retryable: the probe's setup-failed message" } },
  "five failed attempts fail": { desired: "running", observed: "absent", inFlight: null, attempts: [5, 600_000, "backend"], online: true, present: imageOnly, expect: { kind: "fail", code: "backend", reason: "gave up after 5 failed attempts, the last with backend: the probe's backend message" } },
  "backoff waits": { desired: "running", observed: "absent", inFlight: null, attempts: [2, 10_000, "backend"], online: true, present: imageOnly, expect: wait("backoff") },
  "an elapsed backoff retries": { desired: "running", observed: "absent", inFlight: null, attempts: [1, 5_000, "deadline"], online: true, present: imageOnly, expect: spawn(fresh) },
  "backoff also holds a pause": { desired: "paused", observed: running(liveHash), inFlight: null, attempts: [3, 44_000, "checkpoint-failed"], online: true, present: imageOnly, expect: wait("backoff") },
  // 5
  "booting waits": { desired: "running", observed: phase("booting"), inFlight: null, attempts: none, online: true, present: imageOnly, expect: wait("transitioning") },
  "stopping waits": { desired: "running", observed: phase("stopping"), inFlight: null, attempts: none, online: true, present: imageOnly, expect: wait("transitioning") },
  "deleting waits": { desired: "paused", observed: phase("deleting"), inFlight: null, attempts: none, online: true, present: imageOnly, expect: wait("transitioning") },
  // 6
  "paused and absent is done": { desired: "paused", observed: "absent", inFlight: null, attempts: none, online: true, present: [], expect: done },
  "paused and absent is done though the node still routes its previews": { desired: "paused", observed: "absent", previewsRouted: true, inFlight: null, attempts: none, online: true, present: [], expect: done },
  "paused and stopped is done": { desired: "paused", observed: stopped(lastCheckpoint), inFlight: null, attempts: none, online: true, present: imageOnly, expect: done },
  "paused and running submits pause": { desired: "paused", observed: running(liveHash), inFlight: null, attempts: none, online: true, present: imageOnly, expect: pause },
  "paused and broken fails with the reason, so a boot that broke is told": { desired: "paused", observed: broken, inFlight: null, attempts: none, online: true, present: imageOnly, expect: { kind: "fail", code: "backend", reason: "pylon is broken: qcow2 header unreadable" } },
  "paused and broken by a setup that failed on this boot fails, and is not removed unseen": { desired: "paused", observed: brokenSetup, inFlight: null, attempts: none, online: true, present: imageOnly, expect: { kind: "fail", code: "backend", reason: "pylon is broken: Setup exited 128. Read controller logs" } },
  "paused and broken after a human retry submits pause, which removes a VM whose setup failed": { desired: "paused", observed: brokenSetup, inFlight: null, attempts: none, online: true, present: imageOnly, retrying: true, expect: pause },
  "paused and broken with a saved setup fails, since a pause would save the failure": { desired: "paused", observed: brokenSavedSetup, inFlight: null, attempts: none, online: true, present: imageOnly, expect: { kind: "fail", code: "backend", reason: "pylon is broken: Setup exited 128. Read controller logs. Its disk holds the failed setup, and every boot of that disk fails the same way, so a retry cannot help. Start again from the project" } },
  "paused and broken for a reason the node did not say fails rather than pausing": { desired: "paused", observed: brokenUnknown, inFlight: null, attempts: none, online: true, present: imageOnly, expect: { kind: "fail", code: "backend", reason: "pylon is broken: qcow2 header unreadable. The node did not say why the pylon broke in a way this control plane understands. Upgrade Nexus on the node and the control plane, or start again from the project" } },
  // 7a
  "running and stopped resumes from the checkpoint": { desired: "running", observed: stopped(lastCheckpoint), inFlight: null, attempts: none, online: true, present: imageOnly, expect: spawn({ kind: "resume", checkpoint: lastCheckpoint }) },
  "running and stopped without a checkpoint boots the first source": { desired: "running", observed: stopped(null), inFlight: null, attempts: none, online: true, present: imageOnly, expect: spawn(fresh) },
  "running and broken fails, never booting over the disk": { desired: "running", observed: broken, inFlight: null, attempts: none, online: true, present: imageOnly, expect: { kind: "fail", code: "backend", reason: "pylon is broken: qcow2 header unreadable" } },
  "a broken pylon's failure ends with the last lines of its controller log, trimmed": { desired: "running", observed: { ...broken, logTail: "\nqemu: booting\nError: Guest command got no answer within 13000 ms\n" }, inFlight: null, attempts: none, online: true, present: imageOnly, expect: { kind: "fail", code: "backend", reason: "pylon is broken: qcow2 header unreadable\nqemu: booting\nError: Guest command got no answer within 13000 ms" } },
  "a retried broken pylon pauses, to resume its newest disk": { desired: "running", observed: broken, inFlight: null, attempts: none, online: true, present: imageOnly, retrying: true, expect: pause },
  "a retried pylon whose setup failed on this boot pauses, which removes the VM and its failure": { desired: "running", observed: brokenSetup, inFlight: null, attempts: none, online: true, present: imageOnly, retrying: true, expect: pause },
  "a retried pylon whose disk holds a failed setup fails, since a resume would fail the same way": { desired: "running", observed: brokenSavedSetup, inFlight: null, attempts: none, online: true, present: imageOnly, retrying: true, expect: { kind: "fail", code: "backend", reason: "pylon is broken: Setup exited 128. Read controller logs. Its disk holds the failed setup, and every boot of that disk fails the same way, so a retry cannot help. Start again from the project" } },
  "a retried pylon that is not broken plans as usual": { desired: "running", observed: "absent", inFlight: null, attempts: none, online: true, present: imageOnly, retrying: true, expect: spawn(fresh) },
  "a retried pylon whose probe cannot say why it broke fails, never pausing it": { desired: "running", observed: brokenUnknown, inFlight: null, attempts: none, online: true, present: imageOnly, retrying: true, expect: { kind: "fail", code: "backend", reason: "pylon is broken: qcow2 header unreadable. The node did not say why the pylon broke in a way this control plane understands. Upgrade Nexus on the node and the control plane, or start again from the project" } },
  "a retried broken pylon still waits out its backoff": { desired: "running", observed: broken, inFlight: null, attempts: [1, 1_000, "backend"], online: true, present: imageOnly, retrying: true, expect: wait("backoff") },
  "reading and stopped resumes from the checkpoint without bringing the sessions back": { desired: "reading", observed: stopped(lastCheckpoint), inFlight: null, attempts: none, online: true, present: imageOnly, expect: spawnForReading({ kind: "resume", checkpoint: lastCheckpoint }) },
  "reading and broken gives up like running, uncounted, which is why the backfill wakes only a stopped pylon": { desired: "reading", observed: broken, inFlight: null, attempts: none, online: true, present: imageOnly, expect: { kind: "fail", code: "backend", reason: "pylon is broken: qcow2 header unreadable", uncounted: true } },
  // 7b
  "a missing image is fetched before the template, from the first holder": {
    desired: "running", observed: "absent", inFlight: null, attempts: none, online: true, present: [], firstBoot: fromTemplate,
    holders: { [image]: [peer, "third-node" as NodeName], [template]: [peer] }, expect: fetch(image, peer),
  },
  "a missing template is fetched once the image is present": {
    desired: "running", observed: "absent", inFlight: null, attempts: none, online: true, present: imageOnly, firstBoot: fromTemplate,
    holders: { [template]: [peer] }, expect: fetch(template, peer),
  },
  "no holder fails artifact-missing": {
    desired: "running", observed: "absent", inFlight: null, attempts: none, online: true, present: [], firstBoot: fromTemplate,
    holders: { [template]: [peer] }, expect: { kind: "fail", code: "artifact-missing", reason: `no online node holds ${image}` },
  },
  "a resume needs only the image": { desired: "running", observed: stopped(lastCheckpoint), inFlight: null, attempts: none, online: true, present: imageOnly, firstBoot: fromTemplate, expect: spawn({ kind: "resume", checkpoint: lastCheckpoint }) },
  // 7c
  "running with a matching liveHash is done": { desired: "running", observed: running(liveHash), inFlight: null, attempts: none, online: true, present: imageOnly, expect: done },
  "running with an older liveHash re-submits spawn": { desired: "running", observed: running("hash-old" as LiveHash), inFlight: null, attempts: none, online: true, present: imageOnly, expect: spawn(fresh) },
  "a running pylon whose template is gone re-submits spawn without fetching": { desired: "running", observed: running("hash-old" as LiveHash), inFlight: null, attempts: none, online: true, present: imageOnly, firstBoot: fromTemplate, expect: spawn(fromTemplate) },
  "a running pylon with a matching liveHash needs no artifacts": { desired: "running", observed: running(liveHash), inFlight: null, attempts: none, online: true, present: [], firstBoot: fromTemplate, expect: done },
  "liveHash null after a probe restart re-submits spawn": { desired: "running", observed: running(null), inFlight: null, attempts: none, online: true, present: imageOnly, expect: spawn(fresh) },
  "reading and running is done whatever its liveHash, as a spawn for reading reports none": { desired: "reading", observed: running(null), inFlight: null, attempts: none, online: true, present: imageOnly, expect: done },
  "a pylon read with its sessions left out gets a spawn that brings them back once its thread runs": { desired: "running", observed: running(null), inFlight: null, attempts: none, online: true, present: imageOnly, expect: spawn(fresh) },
  "absent boots from the template": { desired: "running", observed: "absent", inFlight: null, attempts: none, online: true, present: [image, template], firstBoot: fromTemplate, expect: spawn(fromTemplate) },
  // 7d
  "a boot asking for a held secret waits for a probe that has not got it": { desired: "running", observed: "absent", inFlight: null, attempts: none, online: true, present: imageOnly, secrets: { asked: ["GH_TOKEN", chatgptTokenGrant.name], holds: ["GH_TOKEN"] }, expect: held("held-secret") },
  "a wake asking for a held secret waits for a probe that has not got it": { desired: "running", observed: stopped(lastCheckpoint), inFlight: null, attempts: none, online: true, present: imageOnly, secrets: { asked: [chatgptTokenGrant.name], holds: [] }, expect: held("held-secret") },
  "a boot asking for a held secret boots on a probe that has it": { desired: "running", observed: "absent", inFlight: null, attempts: none, online: true, present: imageOnly, secrets: { asked: [chatgptTokenGrant.name], holds: [chatgptTokenGrant.name] }, expect: spawnAsking([chatgptTokenGrant.name], fresh) },
  "a running pylon with an older liveHash waits for a probe that has not got its held secret": { desired: "running", observed: running("hash-old" as LiveHash), inFlight: null, attempts: none, online: true, present: imageOnly, secrets: { asked: [chatgptTokenGrant.name], holds: [] }, expect: held("held-secret") },
  "a running pylon with a matching liveHash is done, whether or not its probe has its held secret": { desired: "running", observed: running(liveHash), inFlight: null, attempts: none, online: true, present: imageOnly, secrets: { asked: [chatgptTokenGrant.name], holds: [] }, expect: done },
  "a pylon whose probe has not got its held secret still pauses": { desired: "paused", observed: running(liveHash), inFlight: null, attempts: none, online: true, present: imageOnly, secrets: { asked: [chatgptTokenGrant.name], holds: [] }, expect: pause },
  "an owner's grant of a held secret's name boots on a probe that holds none for the node": { desired: "running", observed: "absent", inFlight: null, attempts: none, online: true, present: imageOnly, secrets: { asked: [chatgptTokenGrant.name], holds: [], owner: true }, expect: spawnAsking([chatgptTokenGrant.name], fresh, true) },
  "a boot asking only for a file secret boots, and the probe judges it": { desired: "running", observed: "absent", inFlight: null, attempts: none, online: true, present: imageOnly, secrets: { asked: ["GH_TOKEN"], holds: [] }, expect: spawnAsking(["GH_TOKEN"], fresh) },
};

function input(row: Row): PlanInput {
  const [count, failedAgo, lastCode, job] = row.attempts;
  const attempt = lastCode === null ? null : { at: now - failedAgo!, code: lastCode, message: `the probe's ${lastCode} message`, ...job === undefined ? {} : { job } };
  return {
    pylonId, node, live, liveHash, nextCheckpoint,
    boot: asking(row.secrets?.asked ?? [], row.secrets?.owner === true),
    nodeOnline: row.online,
    desired: row.desired,
    firstBoot: row.firstBoot ?? fresh,
    observed: row.observed,
    previewsRouted: row.previewsRouted ?? false,
    nodeArtifacts: new Set(row.present),
    nodeSecrets: new Set(row.secrets?.holds ?? []),
    inFlight: row.inFlight === null ? null : jobInFlight(row.inFlight),
    attempts: { count, last: attempt },
    retrying: row.retrying ?? false,
    failed: row.failed ?? null,
    noRoom: () => row.noRoom ?? null,
    holders: (id) => row.holders?.[id] ?? [],
    artifactSha256: (id) => `sha-${id}`,
  };
}

for (const [name, row] of Object.entries(rows)) {
  test(`planPylon: ${name}`, () => {
    let asked = 0;
    const step = planPylon({ ...input(row), noRoom: () => { asked++; return row.noRoom ?? null; } }, now);
    assert.deepEqual(step, row.expect);
    const boots = step.kind === "submit" && step.job.kind === "spawn" || step.kind === "wait" && step.reason === "no-room";
    assert.equal(asked, boots ? 1 : 0, "only a step that boots asks for the node's room");
  });
}

test("planPylon: a boot whose owner has a bundle the node has not listed yet spawns, since its start put it there and the backend checks it", () => {
  const owned = { ...boot, ownerSetup: { person: "alice@example.com", files: [], bundle: { id: "bnd-0123456789ab" as const, sha256: "b".repeat(64) } } };
  const row = rows["absent boots from the template"]!;
  assert.deepEqual(planPylon({ ...input(row), boot: owned }, now), { kind: "submit", job: { kind: "spawn", pylonId, boot: { ...owned, source: fromTemplate }, live, liveHash } });
  assert.deepEqual(requiredArtifacts({ ...owned, source: fromTemplate }), [image, template, "bnd-0123456789ab"], "the backend holds the bundle while it creates the pylon");
  assert.deepEqual(requiredArtifacts({ ...owned, source: { kind: "resume", checkpoint: lastCheckpoint } }), [image], "a wake boots the copy its disk unpacked");
});

test("planPylon: a pylon the failure judgment moved fetches its owner's bundle from the node it failed on, with the sha256 its boot keeps", () => {
  const bundle = "bnd-0123456789ab" as const;
  const owned = { ...boot, ownerSetup: { person: "alice@example.com", files: [], bundle: { id: bundle, sha256: "b".repeat(64) } } };
  const row = rows["absent boots from the template"]!;
  assert.deepEqual(planPylon({ ...input(row), boot: owned, holders: (id) => id === bundle ? [peer] : [] }, now), { kind: "submit", job: { kind: "fetch-artifact", artifact: bundle, from: peer, sha256: "b".repeat(64) } });
});

test("backoffMs follows 5 s, 15 s, 45 s, 2 min, 2 min", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6].map(backoffMs), [5_000, 15_000, 45_000, 120_000, 120_000, 120_000]);
  assert.throws(() => backoffMs(0), RangeError);
});

test("desiredPhase", () => {
  const long = now - 3_600_000;
  const facts = (f: Partial<ActivityFacts & ArchiveFacts>): ActivityFacts & ArchiveFacts => ({ status: "active", agentTurnRunning: false, lastAgentActivityAt: long, lastHumanActivityAt: long, ...f });
  const cases: [Partial<ActivityFacts & ArchiveFacts>, DesiredPhase][] = [
    [{ status: "deleted", agentTurnRunning: true }, "deleted"],
    [{ status: "archived", lastHumanActivityAt: now }, "paused"],
    [{ status: "archived", readingUsage: true }, "reading"],
    [{ status: "deleted", readingUsage: true }, "deleted"],
    [{ readingUsage: true }, "paused"],
    [{ agentTurnRunning: true }, "running"],
    [{ status: "idle", lastAgentActivityAt: now - idlePolicy.agentIdleMs + 1 }, "running"],
    [{ lastAgentActivityAt: now - idlePolicy.agentIdleMs }, "paused"],
    [{ lastHumanActivityAt: now - idlePolicy.humanIdleMs + 1 }, "running"],
    [{ lastHumanActivityAt: now - idlePolicy.humanIdleMs }, "paused"],
    [{ awaitedUntil: now + 1 }, "running"],
    [{ awaitedUntil: now }, "paused"],
    [{ status: "archived", awaitedUntil: now + 1 }, "paused"],
    [{}, "paused"],
  ];
  for (const [f, expected] of cases) assert.equal(desiredPhase(facts(f), now), expected, JSON.stringify(f));

  const archived = facts({ status: "archived", archivedAt: 0, lastHumanActivityAt: 0, lastAgentActivityAt: 0, usageSettledAt: 100, backedUpAt: 101 });
  assert.equal(desiredPhase(archived, archivedDiskMs - 60_000), "paused", "23h59m after the archive the disk stays");
  assert.equal(desiredPhase(archived, archivedDiskMs), "deleted", "24 hours after it, its usage read and backed up after, the pylon goes");
  assert.equal(desiredPhase({ ...archived, readingUsage: true }, archivedDiskMs - 60_000), "reading");
  assert.equal(desiredPhase({ ...archived, readingUsage: true }, archivedDiskMs), "deleted", "the usage backfill boots no expired disk");
  for (const status of ["active", "idle"] as const) {
    for (const activity of [{}, { agentTurnRunning: true }, { lastHumanActivityAt: archivedDiskMs }]) {
      assert.notEqual(desiredPhase({ ...archived, status, ...activity }, archivedDiskMs * 2), "deleted", `${status} ${JSON.stringify(activity)}`);
    }
  }
});

test("an archived disk outlives its 24 hours until its token usage is read to the end and a backup that began after that read verified", () => {
  const archived: ActivityFacts & ArchiveFacts = { status: "archived", agentTurnRunning: false, lastAgentActivityAt: 0, lastHumanActivityAt: 0, archivedAt: 0 };
  const read = { ...archived, usageSettledAt: archivedDiskMs + 5 };
  const failed = { reason: "its pylon did not boot within 10 minutes", at: 7, count: 2 };
  const cases: [string, ActivityFacts & ArchiveFacts, DesiredPhase, RegExp | null][] = [
    ["never read", archived, "paused", /^its token usage is not read to its end yet$/],
    ["read twice in vain", { ...archived, settleFailure: failed }, "paused", /not read to its end yet, and reading it failed 2 times in a row, the last because its pylon did not boot within 10 minutes$/],
    ["read once in vain", { ...archived, settleFailure: { ...failed, count: 1 } }, "paused", /reading it failed once, the last because/],
    ["backed up but never read", { ...archived, backedUpAt: archivedDiskMs + 6 }, "paused", /not read to its end yet/],
    ["read, with no backup", read, "paused", /^it waits for a backup that begins after its token usage was read$/],
    ["read after the newest backup began", { ...read, backedUpAt: archivedDiskMs + 4 }, "paused", /waits for a backup/],
    ["read as the newest backup began", { ...read, backedUpAt: archivedDiskMs + 5 }, "paused", /waits for a backup/],
    ["read, then backed up", { ...read, backedUpAt: archivedDiskMs + 6 }, "deleted", null],
  ];
  for (const [name, facts, phase, why] of cases) {
    assert.equal(desiredPhase(facts, 2 * archivedDiskMs), phase, name);
    const kept = diskKept(facts);
    if (why === null) assert.equal(kept, null, name);
    else assert.match(kept ?? "", why, name);
  }
  assert.equal(desiredPhase({ ...archived, readingUsage: true }, 2 * archivedDiskMs), "reading", "a disk kept past its 24 hours can still be woken to be read");
});

test("requiredArtifacts lists the image first", () => {
  assert.deepEqual(requiredArtifacts({ ...boot, source: fromTemplate }), [image, template]);
  assert.deepEqual(requiredArtifacts({ ...boot, source: fresh }), [image]);
  assert.deepEqual(requiredArtifacts({ ...boot, source: { kind: "resume", checkpoint: lastCheckpoint } }), [image]);
});

test("actualState", () => {
  const pausing: JobStatus = { jobId: "j" as JobId, subject: pylonId, kind: "pause", state: "running", startedAt: "" };
  assert.equal(actualState(running(liveHash), pausing, false, false), "unknown");
  assert.equal(actualState(running(liveHash), pausing, true, true), "failed");
  assert.equal(actualState(running(liveHash), pausing, true, false), "pausing");
  assert.equal(actualState(running(liveHash), null, true, false), "running");
  assert.equal(actualState(stopped(lastCheckpoint), null, true, false), "paused");
  assert.equal(actualState("absent", null, true, false), "absent");
  assert.equal(actualState(phase("booting"), null, true, false), "spawning");
});

test("envelope expires 30 s after issue", () => {
  const env = envelope({ kind: "delete", pylonId }, node, now);
  assert.match(env.jobId, /^[0-9a-f-]{36}$/);
  assert.equal(env.node, node);
  assert.equal(Date.parse(env.notAfter) - Date.parse(env.issuedAt), 30_000);
  assert.equal(Date.parse(env.issuedAt), now);
  assert.notEqual(envelope({ kind: "delete", pylonId }, node, now).jobId, env.jobId);
});

test("a probe takes a spawn whose repo is a clone or empty, and refuses one whose repo has no kind", () => {
  const spawnBody = (repo: unknown) => JSON.stringify(envelope({ kind: "spawn", pylonId, boot: { ...boot, repo, source: { kind: "fresh", preSetup: null } } as BootInputs, live, liveHash }, node, now));
  const clone = { kind: "clone", url: "git@example.com:r.git", checkout: { branch: "main", commit: "c0ffee" } };
  assert.deepEqual(parseJobEnvelope(spawnBody(clone)).job, { kind: "spawn", pylonId, boot: { ...boot, repo: clone, source: { kind: "fresh", preSetup: null } }, live, liveHash });
  const empty = { kind: "empty", branch: "main" };
  const scratch = parseJobEnvelope(spawnBody(empty)).job;
  assert.ok(scratch.kind === "spawn" && scratch.boot.repo.kind === "empty" && scratch.boot.repo.branch === "main");
  assert.throws(() => parseJobEnvelope(spawnBody({ url: clone.url, checkout: clone.checkout })), { message: "envelope.job.boot.repo.kind: Invalid discriminator value. Expected 'clone' | 'empty'" });
  assert.throws(() => parseJobEnvelope(spawnBody({ kind: "fork", branch: "main" })), { message: "envelope.job.boot.repo.kind: Invalid discriminator value. Expected 'clone' | 'empty'" });
  assert.throws(() => parseJobEnvelope(spawnBody({ kind: "empty" })), { message: "envelope.job.boot.repo.branch: Invalid input: expected string, received undefined" });
  assert.throws(() => parseJobEnvelope(spawnBody({ kind: "clone", url: clone.url })), { message: "envelope.job.boot.repo.checkout: Invalid input: expected object, received undefined" });
});

test("a probe takes a spawn that boots without its sessions, and refuses any other relaunch", () => {
  const spawnBody = (relaunch: unknown) => JSON.stringify(envelope({ kind: "spawn", pylonId, boot: { ...boot, source: fresh }, live, liveHash, relaunch } as Job, node, now));
  const parsed = parseJobEnvelope(spawnBody(false)).job;
  assert.ok(parsed.kind === "spawn" && parsed.relaunch === false);
  const plain = parseJobEnvelope(spawnBody(undefined)).job;
  assert.ok(plain.kind === "spawn" && plain.relaunch === undefined);
  assert.throws(() => parseJobEnvelope(spawnBody(true)), { message: "envelope.job.relaunch: Invalid input: expected false" });
});

test("jobSubject", () => {
  assert.equal(jobSubject({ kind: "pause", pylonId, checkpoint: nextCheckpoint }), pylonId);
  assert.equal(jobSubject({ kind: "build-image", image, recipe: { files: [], pins: {} as never } }), image);
  assert.equal(jobSubject({ kind: "drop-artifact", artifact: template }), template);
});

test("submit replies round-trip through the wire encoding", () => {
  const status: JobStatus = { jobId: "j" as JobId, subject: pylonId, kind: "delete", state: "succeeded", finishedAt: "2027-01-01T00:00:00Z" };
  for (const reply of [{ accepted: status }, { rejected: "busy", inFlight: "k" as JobId }, { rejected: "expired" }, { rejected: "invalid", message: "bad" }] as const) {
    const { status: code, body } = encodeSubmitReply(reply);
    assert.deepEqual(parseSubmitReply(code, body), reply);
  }
});

test("a snapshot parses with the preview routes it sent, and one whose routes are not a list is refused", () => {
  const observation = { node, observedAt: "2027-01-01T00:00:00Z", probeBootId: "b", events: [], capacity: { cpus: 16, committedCpus: 0, memoryGiB: 64, committedMemoryGiB: 0, diskFreeGiB: 100, committedDiskGiB: 0 }, artifacts: [], jobs: [], pylons: [] };
  const routes = [{ httpsPort: 10200, pylonId, service: "web" }];
  const current = parseProbeEvent(encodeProbeEvent({ type: "snapshot", observation: { ...observation, grants: { secrets: [], gitSsh: false }, previewRoutes: routes, heldSecrets: [] } }));
  assert.ok(current.type === "snapshot");
  assert.deepEqual(current.observation.previewRoutes, routes);
  assert.throws(() => parseProbeEvent(encodeProbeEvent({ type: "snapshot", observation: { ...observation, previewRoutes: {} } } as unknown as ProbeEvent)), { message: "event.observation.previewRoutes: Invalid input: expected array, received object" });
});

test("a snapshot as the probe every node runs sends it, claudeLaunchRepeatable and all, parses with every fact it sent", () => {
  const observation = {
    ...testObservation(node, {
      observedAt: "2027-01-01T00:00:00Z", capacity: testCapacity({ committedCpus: 2, committedMemoryGiB: 4, committedDiskGiB: 10 }),
      pylons: [stoppedPylon(pylonId, { checkpoint: lastCheckpoint })], previewRoutes: [{ httpsPort: 10200, pylonId, service: "web" }],
      grants: { secrets: ["GH_TOKEN"], gitSsh: true }, heldSecrets: ["NEXUS_CHATGPT_TOKEN"],
    }),
    claudeLaunchRepeatable: true,
  };
  const parsed = parseProbeEvent(encodeProbeEvent({ type: "snapshot", observation }));
  assert.ok(parsed.type === "snapshot");
  const { claudeLaunchRepeatable: _, ...facts } = observation;
  assert.deepEqual(Object.fromEntries(Object.keys(facts).map((key) => [key, (parsed.observation as unknown as Record<string, unknown>)[key]])), facts);
});

test("a broken pylon whose cause this control plane does not know parses with its cause unknown", () => {
  const snapshot = (pylon: Record<string, unknown>) => encodeProbeEvent({ type: "snapshot", observation: {
    node, observedAt: "2027-01-01T00:00:00Z", probeBootId: "b", events: [], capacity: { cpus: 16, committedCpus: 0, memoryGiB: 64, committedMemoryGiB: 0, diskFreeGiB: 100, committedDiskGiB: 0 }, artifacts: [], jobs: [], pylons: [pylon], previewRoutes: [], heldSecrets: [],
  } } as unknown as ProbeEvent);
  const current = parseProbeEvent(snapshot({ pylonId, phase: "broken", detail: "Setup exited 128. Read controller logs", cause: "saved-setup", logTail: "" }));
  assert.ok(current.type === "snapshot" && current.observation.pylons[0]?.phase === "broken" && current.observation.pylons[0].cause === "saved-setup");
  const newer = parseProbeEvent(snapshot({ pylonId, phase: "broken", detail: "x", cause: "cosmic-ray", logTail: "" }));
  assert.ok(newer.type === "snapshot" && newer.observation.pylons[0]?.phase === "broken" && newer.observation.pylons[0].cause === "unknown");
});

test("a stopped pylon parses with the sessions its pause recorded", () => {
  const event = (pylon: Record<string, unknown>) => parseProbeEvent(JSON.stringify({ type: "pylon", pylon }));
  const recorded = [{ id: "failed-0123456789ab", terminal: null, harness: "pi", harnessSessionId: null, title: "plan" }];
  assert.deepEqual(event({ pylonId, phase: "stopped", checkpoint: lastCheckpoint, sessions: recorded }), { type: "pylon", pylon: { pylonId, phase: "stopped", checkpoint: lastCheckpoint, sessions: recorded } });
});

test("a snapshot from a probe below the contract this control plane reads is refused", () => {
  assert.ok(probeContract >= minProbeContract, "a probe of this release meets its own floor");
  const observation = testObservation(node);
  const frame = (contract: unknown) => JSON.stringify({ type: "snapshot", ...contract === undefined ? {} : { contract }, observation });
  assert.deepEqual(parseProbeEvent(frame(minProbeContract)), { type: "snapshot", observation });
  const { events: _, previewRoutes: __, ...older } = observation;
  assert.throws(() => parseProbeEvent(JSON.stringify({ type: "snapshot", observation: older })), { message: new RegExp(`^${node} runs a probe of no contract, older than`) }, "an older probe's shape gets the contract's refusal, not a field's");
  for (const contract of [undefined, minProbeContract - 1, "1"]) {
    assert.throws(() => parseProbeEvent(frame(contract)), { message: new RegExp(`^${node} runs a probe of (contract \\d+|no contract), older than the ${minProbeContract} this control plane reads\\. Upgrade it with nexus deploy$`) }, String(contract));
  }
});

const working: SessionFact = { id: "t1", state: "running", terminal: "t1", harness: "claude-code", harnessSessionId: "s1", status: "working", title: "review" };
const idleShell: SessionFact = { id: "t2", state: "running", terminal: "t2", harness: "shell", harnessSessionId: null, status: "idle" };
const workingRow: SessionRow = { id: "t1", state: "running", terminal: "t1", harness: "claude-code", harnessSessionId: "s1", title: "review", status: "working", message: null };
const idleShellRow: SessionRow = { id: "t2", state: "running", terminal: "t2", harness: "shell", harnessSessionId: null, title: null, status: "idle", message: null };
const pausedReview: PausedSession = { id: "t1", terminal: "t1", harness: "claude-code", harnessSessionId: "s1", title: "review" };
const pausedReviewRow: SessionRow = { ...pausedReview, state: "paused", status: null, message: null };
const runningWith = (facts: Partial<RunningFacts>): PylonObservation => ({ ...running(liveHash), ...facts } as PylonObservation);
const knows = (previous: PylonObservation | "absent" = "absent") => new Map([[pylonId, previous]]);

test("ingest: a new running pylon writes its sessions, derived outputs and activity", () => {
  const observed = runningWith({
    sessions: [working, idleShell],
    attachedClients: 1,
    git: { head: "h1", branch: "feature", dirty: true, branches: [{ name: "feature", head: "h1", pushedAs: "origin/feature" }, { name: "local", head: "h0", pushedAs: null }] },
    previews: [{ service: "web", httpsPort: 8443 }],
    declaredOutputs: [{ id: "o1", kind: "file", path: "shot.png", title: "Shot", sha256: "s" }, { id: "o2", kind: "diff", base: "h0", sha256: "d", title: null }],
  });
  assert.deepEqual(ingest({ type: "pylon", pylon: observed }, node, knows(), now), [
    { record: "sessions", pylonId, sessions: [workingRow, idleShellRow] },
    { record: "output", pylonId, kind: "branch", ref: "origin/feature" },
    { record: "output", pylonId, kind: "diff", ref: "h1" },
    { record: "output", pylonId, kind: "preview", ref: "web" },
    { record: "output", pylonId, kind: "file", ref: "o1" },
    { record: "output", pylonId, kind: "diff", ref: "o2" },
    { record: "preview", pylonId, service: "web", httpsPort: 8443, ready: true },
    { record: "activity", pylonId, human: now, agent: now },
  ] satisfies RegistryWrite[]);
});

test("ingest: an unchanged observation writes only the activity it still shows", () => {
  const observed = runningWith({ sessions: [{ ...working, harness: "pi" }], git: { head: "h1", branch: "main", dirty: true, branches: [] } });
  assert.deepEqual(ingest({ type: "pylon", pylon: observed }, node, knows(observed), now), [{ record: "activity", pylonId, human: null, agent: now }]);
  const staleClaude = runningWith({ sessions: [working] });
  assert.deepEqual(ingest({ type: "pylon", pylon: staleClaude }, node, knows(staleClaude), now), []);
  const quiet = runningWith({ sessions: [idleShell] });
  assert.deepEqual(ingest({ type: "pylon", pylon: quiet }, node, knows(quiet), now), []);
});

test("ingest: a session of a harness this control plane does not know, such as a newer probe's, is active while Herdr says it works", () => {
  for (const harness of ["codex", "toString"]) {
    for (const [status, agent] of [["working", now], ["idle", null]] as const) {
      const observed = runningWith({ sessions: [{ ...working, harness: harness as never, status }] });
      assert.deepEqual(ingest({ type: "pylon", pylon: observed }, node, knows(observed), now), agent === null ? [] : [{ record: "activity", pylonId, human: null, agent }], `${harness} ${status}`);
    }
  }
});

test("ingest: Herdr's working status is agent activity for pi and a shell, but never for Claude Code, whose hooks report its own", () => {
  for (const [harness, agent] of [["claude-code", null], ["pi", now], ["shell", now]] as const) {
    const observed = runningWith({ sessions: [{ ...working, harness }] });
    assert.deepEqual(ingest({ type: "pylon", pylon: observed }, node, knows(observed), now), agent === null ? [] : [{ record: "activity", pylonId, human: null, agent }], harness);
  }
});

test("ingest: changed and closed sessions, and a dirty tree at a new head", () => {
  const before = runningWith({ sessions: [working, idleShell], git: { head: "h1", branch: "main", dirty: true, branches: [] } });
  const after = runningWith({ sessions: [{ ...working, status: "done" }], git: { head: "h2", branch: "main", dirty: true, branches: [] } });
  assert.deepEqual(ingest({ type: "pylon", pylon: after }, node, knows(before), now), [
    { record: "sessions", pylonId, sessions: [{ ...workingRow, status: "done" }] },
    { record: "output", pylonId, kind: "diff", ref: "h2" },
  ] satisfies RegistryWrite[]);
});

test("ingest: sessions the probe could not read write nothing", () => {
  const before = runningWith({ sessions: [working, idleShell] });
  assert.deepEqual(ingest({ type: "pylon", pylon: runningWith({ sessions: null }) }, node, knows(before), now), []);
});

test("ingest: a pausing pylon keeps its sessions, makes its previews not ready, and retracts no output", () => {
  const before = runningWith({ sessions: [idleShell], previews: [{ service: "web", httpsPort: 8443 }] });
  assert.deepEqual(ingest({ type: "pylon", pylon: phase("stopping") }, node, knows(before), now), [
    { record: "preview", pylonId, service: "web", httpsPort: 8443, ready: false },
  ] satisfies RegistryWrite[]);
  const sessionWrites = (pylon: PylonObservation) => ingest({ type: "pylon", pylon }, node, knows(before), now).filter((w) => w.record.startsWith("session"));
  for (const p of ["booting", "deleting"] as const) assert.deepEqual(sessionWrites(phase(p)), [], `${p} writes no sessions`);
  assert.deepEqual(sessionWrites(broken), [], "a broken pylon writes no sessions either");
});

test("ingest: a stopped pylon lists what its pause recorded as paused, under the IDs they ran under", () => {
  const paneless: PausedSession = { id: "failed-0123456789ab", terminal: null, harness: "pi", harnessSessionId: "/s.jsonl", title: "plan" };
  assert.deepEqual(ingest({ type: "pylon", pylon: stopped(lastCheckpoint, [pausedReview, paneless]) }, node, knows(phase("stopping")), now), [
    { record: "sessions", pylonId, sessions: [pausedReviewRow, { ...paneless, state: "paused", status: null, message: null }] },
  ] satisfies RegistryWrite[]);
  const after = stopped(lastCheckpoint, [pausedReview]);
  assert.deepEqual(ingest({ type: "pylon", pylon: after }, node, knows(after), now), [], "the same list again writes nothing");
});

test("ingest: a stopped pylon that says nothing of its sessions pauses every session it had", () => {
  assert.deepEqual(ingest({ type: "pylon", pylon: stopped(lastCheckpoint) }, node, knows(phase("stopping")), now), [{ record: "sessions-paused", pylonId }]);
  assert.deepEqual(ingest({ type: "pylon", pylon: stopped(lastCheckpoint) }, node, knows(stopped(lastCheckpoint)), now), []);
});

test("ingest: a stopped pylon newly marked for a wake after its node's boot is agent activity now, and the mark seen again is not", () => {
  const woken: PylonObservation = { ...stoppedPylon(pylonId, { checkpoint: lastCheckpoint, sessions: null }), wakeAfterBoot: true };
  assert.deepEqual(ingest({ type: "pylon", pylon: woken }, node, knows(runningWith({ sessions: [] })), now), [
    { record: "sessions-paused", pylonId },
    { record: "activity", pylonId, human: null, agent: now },
  ] satisfies RegistryWrite[]);
  for (const previous of [stopped(lastCheckpoint), "absent" as const]) {
    assert.deepEqual(ingest({ type: "pylon", pylon: woken }, node, knows(previous), now).filter((w) => w.record === "activity"), [{ record: "activity", pylonId, human: null, agent: now }], JSON.stringify(previous));
  }
  assert.deepEqual(ingest({ type: "pylon", pylon: woken }, node, knows(woken), now), [], "the same mark seen again");
  assert.deepEqual(ingest({ type: "snapshot", observation: testObservation(node, { pylons: [woken] }) }, node, knows(woken), now).filter((w) => w.record === "activity"), []);
});

test("ingest: a marked pylon this control plane has not listed since it started is agent activity again, so a restart between the mark and the spawn still wakes it", () => {
  const woken: PylonObservation = { ...stoppedPylon(pylonId, { checkpoint: lastCheckpoint, sessions: null }), wakeAfterBoot: true };
  assert.deepEqual(ingest({ type: "pylon", pylon: woken }, node, knows(woken), now, new Set([pylonId])).filter((w) => w.record === "activity"), [{ record: "activity", pylonId, human: null, agent: now }]);
  assert.deepEqual(ingest({ type: "pylon", pylon: stopped(lastCheckpoint) }, node, knows(stopped(lastCheckpoint)), now, new Set([pylonId])).filter((w) => w.record === "activity"), [], "no mark, no activity");
});

test("ingest: a broken pylon newly marked for a wake is agent activity too, and a pylon without the mark is none", () => {
  const woken: PylonObservation = { ...broken, wakeAfterBoot: true };
  assert.deepEqual(ingest({ type: "pylon", pylon: woken }, node, knows(runningWith({ sessions: [] })), now), [{ record: "activity", pylonId, human: null, agent: now }]);
  assert.deepEqual(ingest({ type: "pylon", pylon: woken }, node, knows(woken), now), []);
  assert.deepEqual(ingest({ type: "pylon", pylon: broken }, node, knows(runningWith({ sessions: [] })), now), []);
  assert.deepEqual(ingest({ type: "pylon", pylon: stopped(lastCheckpoint) }, node, knows(runningWith({ sessions: [] })), now), [{ record: "sessions-paused", pylonId }]);
});

test("ingest: an unlisted pylon's list is written though the previous observation has the same one, and only a list is", () => {
  const paused = stopped(lastCheckpoint, [pausedReview]);
  assert.deepEqual(ingest({ type: "pylon", pylon: paused }, node, knows(paused), now), []);
  assert.deepEqual(ingest({ type: "pylon", pylon: paused }, node, knows(paused), now, new Set([pylonId])), [{ record: "sessions", pylonId, sessions: [pausedReviewRow] }]);
  assert.deepEqual(ingest({ type: "pylon", pylon: phase("booting") }, node, knows(paused), now, new Set([pylonId])), [], "a pylon that says nothing writes nothing");
});

test("ingest: the first list after a wake replaces the paused sessions with their terminals, and reports a failed one as failed", () => {
  const moved: SessionFact = { ...working, id: "t3", terminal: "t3", status: "idle" };
  const failed: SessionFact = { id: "failed-0123456789ab", state: "failed", terminal: null, harness: "pi", harnessSessionId: "/s.jsonl", status: "unknown", title: "plan", message: "pi exited 1" };
  assert.deepEqual(ingest({ type: "pylon", pylon: phase("booting") }, node, knows(stopped(lastCheckpoint, [pausedReview])), now), []);
  assert.deepEqual(ingest({ type: "pylon", pylon: runningWith({ sessions: [moved, failed] }) }, node, knows(phase("booting")), now), [
    { record: "sessions", pylonId, sessions: [
      { ...workingRow, id: "t3", terminal: "t3", status: "idle" },
      { id: "failed-0123456789ab", state: "failed", terminal: null, harness: "pi", harnessSessionId: "/s.jsonl", title: "plan", status: null, message: "pi exited 1" },
    ] },
    { record: "activity", pylonId, human: null, agent: now },
  ] satisfies RegistryWrite[]);
});

test("ingest: a pylon that runs again before its sessions are read resumes the paused ones, once", () => {
  const unread = runningWith({ sessions: null });
  assert.deepEqual(ingest({ type: "pylon", pylon: unread }, node, knows(phase("booting")), now), [{ record: "sessions-resumed", pylonId }, { record: "activity", pylonId, human: null, agent: now }], "a boot that just finished is agent activity");
  assert.deepEqual(ingest({ type: "pylon", pylon: unread }, node, knows(stopped(lastCheckpoint, [pausedReview])), now), [{ record: "sessions-resumed", pylonId }, { record: "activity", pylonId, human: null, agent: now }], "a wake between two observations");
  assert.deepEqual(ingest({ type: "pylon", pylon: unread }, node, knows(unread), now), [], "a later unread list writes nothing");
  assert.deepEqual(ingest({ type: "pylon", pylon: unread }, node, knows(runningWith({ sessions: [working] })), now, new Set([pylonId])), [{ record: "sessions-resumed", pylonId }], "a restarted control plane resumes them too, since an older one may have left them paused");
});

test("ingest: a deleted pylon drops its sessions", () => {
  assert.deepEqual(ingest({ type: "snapshot", observation: testObservation(node, {
    observedAt: "2027-01-01T00:00:00Z", probeBootId: "b1", capacity: testCapacity({ committedMemoryGiB: 8, diskFreeGiB: 500 }),
  }) }, node, knows(phase("deleting")), now).filter((w) => w.record === "sessions"), [{ record: "sessions", pylonId, sessions: [] }]);
});

test("ingest: a preview is ready while the running pylon lists it on its port", () => {
  const web = { service: "web", httpsPort: 8443 };
  const before = runningWith({ previews: [web] });
  assert.deepEqual(ingest({ type: "pylon", pylon: before }, node, knows(before), now), [], "an unchanged report writes nothing");
  assert.deepEqual(ingest({ type: "pylon", pylon: runningWith({ previews: [{ service: "api", httpsPort: 8444 }] }) }, node, knows(before), now), [
    { record: "output", pylonId, kind: "preview", ref: "api" },
    { record: "preview", pylonId, service: "api", httpsPort: 8444, ready: true },
    { record: "preview", pylonId, ...web, ready: false },
  ] satisfies RegistryWrite[]);
});

test("ingest: a pylon the registry does not know is an orphan, and nothing is written for it", () => {
  const stranger = { ...runningWith({ sessions: [working] }), pylonId: "pylon-x" as PylonId };
  assert.deepEqual(ingest({ type: "pylon", pylon: stranger }, node, knows(), now), []);
});

test("ingest: a snapshot writes the node, its jobs, its pylons, and closes known pylons it omits", () => {
  const status: JobStatus = { jobId: "j" as JobId, subject: pylonId, kind: "spawn", state: "running", startedAt: "2027-01-01T00:00:00Z" };
  const gone = "pylon-gone" as PylonId;
  const observation = testObservation(node, {
    observedAt: "2027-01-01T00:00:00Z", probeBootId: "b1", capacity: testCapacity({ committedMemoryGiB: 8, diskFreeGiB: 500 }),
    artifacts: [image], jobs: [status], pylons: [runningWith({ attachedClients: 2 }), { pylonId: "pylon-x" as PylonId, phase: "booting" }],
  });
  const known = new Map<PylonId, PylonObservation | "absent">([[pylonId, "absent"], [gone, { ...runningWith({ sessions: [idleShell] }), pylonId: gone }]]);
  assert.deepEqual(ingest({ type: "snapshot", observation }, node, known, now), [
    { record: "node", node, state: "online", capacity: observation.capacity },
    { record: "job", status },
    { record: "activity", pylonId, human: now, agent: now },
    { record: "sessions", pylonId: gone, sessions: [] },
  ] satisfies RegistryWrite[]);
  assert.throws(() => ingest({ type: "snapshot", observation }, peer, known, now), /names node rj-firebat/);
});

test("ingest: job events and preview hits", () => {
  const status: JobStatus = { jobId: "j" as JobId, subject: pylonId, kind: "pause", state: "succeeded", finishedAt: "2027-01-01T00:00:00Z" };
  assert.deepEqual(ingest({ type: "job", status }, node, knows(), now), [{ record: "job", status }]);
  assert.deepEqual(ingest({ type: "preview-hit", pylonId, service: "web", at: "2027-01-01T00:00:05Z", login: "ramtin" }, node, knows(), now), [
    { record: "activity", pylonId, human: Date.parse("2027-01-01T00:00:05Z"), agent: null },
  ]);
});

test("ingest: a preview hit for a pylon the registry does not know writes nothing, not even activity", () => {
  const stranger = "pylon-x" as PylonId;
  assert.deepEqual(ingest({ type: "preview-hit", pylonId: stranger, service: "web", at: "2027-01-01T00:00:05Z", login: null }, node, knows(), now), []);
});

/** desiredPhase as reconcile.ts had it at 2739948, when ActivityFacts carried the archive's facts, kept as the proof's baseline. */
function desiredPhaseAt2739948(a: ActivityFacts & ArchiveFacts, now: number): DesiredPhase {
  if (a.status === "deleted") return "deleted";
  if (a.status === "archived") {
    return a.archivedAt !== undefined && now - a.archivedAt >= archivedDiskMs && diskKept(a) === null ? "deleted"
      : a.readingUsage === true ? "reading" : "paused";
  }
  const busy = a.agentTurnRunning || (a.sessionActiveUntil ?? 0) > now || (a.awaitedUntil ?? 0) > now
    || now - a.lastAgentActivityAt < idlePolicy.agentIdleMs
    || now - a.lastHumanActivityAt < idlePolicy.humanIdleMs;
  return busy ? "running" : "paused";
}

test("desiredPhase gives every fixture of activity and archive facts the phase it gave before the archive's facts left ActivityFacts", () => {
  const at = 3 * archivedDiskMs;
  const optional = <K extends keyof ArchiveFacts | keyof ActivityFacts>(key: K, ...values: unknown[]) => [{}, ...values.map((v) => ({ [key]: v }))];
  const axes: Partial<ActivityFacts & ArchiveFacts>[][] = [
    [{}, { agentTurnRunning: true }],
    optional("sessionActiveUntil", at - 1, at + 1),
    optional("awaitedUntil", at - 1, at + 1),
    [{}, { lastAgentActivityAt: at - idlePolicy.agentIdleMs + 1 }, { lastHumanActivityAt: at - idlePolicy.humanIdleMs + 1 }],
    optional("archivedAt", at - archivedDiskMs + 1, at - archivedDiskMs, 0),
    optional("readingUsage", true, false),
    optional("usageSettledAt", 10, at),
    optional("backedUpAt", 5, 11, at + 1),
    optional("usageUnread", "its pylon failed"),
    optional("settleFailure", { reason: "its pylon did not boot within 10 minutes", at: 7, count: 3 }),
    optional("settleWaiting", "rj-firebat is offline"),
  ];
  const statuses = (["active", "idle", "archived", "deleted"] as const).map((status): ActivityFacts & ArchiveFacts => ({ status, agentTurnRunning: false, lastAgentActivityAt: 0, lastHumanActivityAt: 0 }));
  const fixtures = axes.reduce<(ActivityFacts & ArchiveFacts)[]>((all, axis) => all.flatMap((f) => axis.map((v) => ({ ...f, ...v } as ActivityFacts & ArchiveFacts))), statuses);
  assert.equal(fixtures.length, 4 * 2 * 3 * 3 * 3 * 4 * 3 * 3 * 4 * 2 * 2 * 2);
  for (const f of fixtures) assert.equal(desiredPhase(f, at), desiredPhaseAt2739948(f, at), JSON.stringify(f));
});
