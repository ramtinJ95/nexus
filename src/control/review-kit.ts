/** Shared fixture and helpers for the review loop tests. */
import { peopleOf, solo, type People } from "./people.ts";
import { installPolicy } from "./install-policy.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { openRegistry, type Registry } from "./registry.ts";
import type { NodeName, PylonId, TailnetNodeId, ThreadId } from "../foundation/ids.ts";
import type { AutoReview, SecondReview } from "../contract/projects.ts";
import type { ProjectId } from "../foundation/ids.ts";
import { checkRuns } from "./gate.ts";
import { alice } from "../test-support/api-kit.ts";
import type { SecretGrant } from "../protocol/secret-grants.ts";
import type { RolesLayer } from "../protocol/roles.ts";
import type { HarnessDefinitions, HarnessId } from "../protocol/harnesses.ts";
import type { ChangedFile, LabelResult, MergeResult, PrSnapshot } from "./github.ts";
import type { AutomatedMessage, Inbox } from "./inbox.ts";
import { reviewSaid } from "./wording.ts";
import { ended } from "./review-model.ts";
import type { Review } from "../contract/reviews.ts";
import { reviewLoop, type ReviewDeps } from "./review.ts";
import { upgradeReview } from "./record-upgrade.ts";
import { agentReader, heard } from "./agent-conversation.ts";
import { transcriptStart, type WorkerEntry } from "./claude-transcript.ts";
import { tempDir, until, watch } from "../test-support/kit.ts";
import { testPr, testPylon, testThread, storedTranscripts } from "../test-support/registry-kit.ts";
import { checkCaller, verifyCaller } from "./agent-protocol.ts";
import type { CheckState } from "./gate.ts";
import type { Start, StartRequest } from "./start-request.ts";
import { NoRoom, Refusal } from "./refusal.ts";
import { releasePins } from "../image/recipe.ts";

export const pins = { release: await releasePins(), overrides: {} };

/** The lines the API words a review in. */
export const reviewSaidText = (r: Review) => reviewSaid(r).join("\n");

export const node = "node" as NodeName;

export const self = "nCONTROL" as TailnetNodeId;

export const head1 = "1".repeat(40);

export const head2 = "2".repeat(40);

export const merged = "m".repeat(40);

// One directory for the file, so each test's registry is closed before it is removed.
const registries = await tempDir("nexus-review-");

export const tempDb = () => join(registries, `${randomUUID()}.db`);

export const previous = "p".repeat(40);

/** `agentState` replaces the fake that reads replies and model failures from the fixture's maps. */
export function fixture(t: import("node:test").TestContext, options: { path?: string; repo?: string; releaseBranch?: string; shared?: boolean; people?: People; secrets?: SecretGrant[]; workerBuilder?: boolean; autoReview?: AutoReview; secondReview?: SecondReview; roles?: RolesLayer; projectRoles?: RolesLayer; harnesses?: HarnessDefinitions; builderHarness?: HarnessId; builderModel?: string | null; agentState?: (registry: Registry) => ReviewDeps["agentState"]; personWrote?: (registry: Registry) => ReviewDeps["personWrote"]; gate?: true; inbox?: (registry: Registry, fake: Inbox) => Inbox } = {}) {
  const policy = installPolicy(options.people ?? solo);
  const registry = openRegistry(options.path ?? ":memory:", undefined, undefined, options.roles, options.harnesses, policy);
  t.after(() => { try { registry.close(); } catch { /* closed by a restart */ } });
  const repo = options.repo ?? "ramtinJ95/nexus";
  const project = { id: "nexus" as ProjectId, repoUrl: `https://github.com/${repo}.git`, defaultBranch: "main", defaultNode: node, resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 }, allowedHosts: [], secrets: options.secrets ?? [], logins: [], preSetup: null, autoReview: options.autoReview ?? null, ...options.secondReview && { secondReview: options.secondReview }, ...options.projectRoles && { roles: options.projectRoles } };
  if (registry.projects.project(project.id) === undefined) {
    registry.nodes.upsertNode({ name: node, tailnetHost: "node.ts.net", tailnetNodeId: self });
    registry.projects.createProject(project);
  }
  /** A Claude worker thread, a harness thread, or with `bare` one with neither agent. */
  function add(id: string, isWorker: boolean, startedBy = "test", bare = false, harness?: HarnessId): ThreadId {
    if (registry.threads.thread(id as ThreadId) !== undefined) return id as ThreadId;
    const thread = testThread({ id: id as ThreadId, title: id, project: project.id, conversationId: isWorker || bare ? null : "1", startedBy, createdAt: 1, lastHumanActivityAt: 1 });
    const pylon = testPylon(thread, { node, boot: { repo: { kind: "clone", url: project.repoUrl, checkout: { branch: "feature", commit: "origin/feature" } }, dotfiles: { repo: project.repoUrl, ref: "main" } }, liveHash: "hash" });
    registry.threads.createThread(thread, pylon, isWorker ? { worker: { prompt: "fix it", model: harness !== undefined && options.builderModel === null ? undefined : options.builderModel ?? "claude-opus-5-5", harness } } : {});
    return thread.id;
  }
  const builder = add("th-builder", options.workerBuilder ?? true, "test", false, options.builderHarness);
  const pr = testPr({ repo, number: 7, title: "Add the cache" });
  registry.prWatches.savePrWatch(builder, { links: [{ pr, seen: [], failed: false }], commentWakes: 0, pending: null, error: null });

  let clock = 1_000_000;
  const replies = new Map<ThreadId, string[]>();
  const failures = new Map<ThreadId, string>();
  const sent: { to: ThreadId; message: AutomatedMessage }[] = [];
  const started: Start[] = [];
  let snapshot: PrSnapshot = { pr: { ...pr }, detail: { head: head1, branch: "feature", base: "main", body: "Adds a cache.\n\nNot checked live: the cache under real traffic.", mergeCommit: null }, failures: [], comments: [] };
  let files: ChangedFile[] = [{ path: "src/cache.ts", previous: null, patch: "@@ -0,0 +1 @@\n+export {};" }];
  /** The change at each head against the base, for a test that pins it. */
  const changes = new Map<string, ChangedFile[] | null>();
  /** Other pull requests than #7, by number. */
  const others = new Map<number, PrSnapshot>();
  const read = (n: number) => n === pr.number ? snapshot : others.get(n)!;
  const merges: string[] = [];
  let mergeAnswer: (sha: string) => MergeResult = () => ({ kind: "merged", commit: merged });
  /** The heads the base branch has moved past since, and each update of the branch the loop asked GitHub for, by head. */
  const behind = new Set<string>();
  const updates: string[] = [];
  let updateAnswer: (sha: string) => boolean = () => true;
  const labels = new Set<string>();
  const labelCalls: string[] = [];
  let labelAnswer: (name: string) => LabelResult = (name) => { labels.add(name); return { kind: "labelled" }; };
  let check: CheckState = { kind: "done", passed: true, output: "ok" };
  const checkThreads: ThreadId[] = [];
  const checkHeads: string[] = [];
  /** Check threads whose runs a restart lost, which the gate then reports as giving no verdict. */
  const forgotten = new Set<ThreadId>();
  let checkStartFails = false;
  /** Why every check start is refused, or null while none is. */
  let checkRefused: string | null = null;
  /** Whether a node has room for a check that asks for it, and whether each check start and poll asked for room or opened a run. */
  let checkRoom = true;
  const checkIfRoom: boolean[] = [];
  const steps: ThreadId[] = [];
  const discarded: ThreadId[] = [];
  let verifies = false;
  let live: CheckState = { kind: "done", passed: true, output: "fleet ok" };
  let refuse: string | null = null;
  let liveRoom = true;
  /** How many verify pylon starts fail next other than by a refusal. */
  let liveStartFails = 0;
  /**
   * The memory the node has free, which each pylon a start places takes: 4 GiB for a reviewer or check, which a start
   * beside the builder takes even past what is free unless it asks for room, and 8 GiB for a verify pylon.
   */
  let freeGiB = Infinity;
  /** Each pylon placed, in order, as `<role> of <builder>`. */
  const placed: string[] = [];
  const liveThreads: ThreadId[] = [];
  const archived: ThreadId[] = [];
  let delivery: "delivered" | "later" = "delivered";
  let delivering = 0;
  let held: { entered: () => void; released: Promise<void> } | null = null;
  let heldPoll: { skip: number; entered: () => void; released: Promise<void> } | null = null;
  let polls = 0;
  let onFiles = () => {};
  let onPoll = () => {};
  let onStart = async () => {};
  /** Why the control plane refuses a reviewer thread's start, by the start's model, or null to start it. */
  let refuseStart: (request: StartRequest) => string | null = () => null;
  /** Why a reviewer thread's start fails other than by a refusal, as when the harness is down, by the start's request, or null. */
  let failStart: (request: StartRequest) => string | null = () => null;
  /** Why no node has room for a reviewer thread's start now, by the start's request, or null. */
  let noRoomStart: (request: StartRequest) => string | null = () => null;
  const briefs = new Map<ThreadId, string>();
  const deployers = new Set(["nLAPTOP"]);
  const woken: ThreadId[] = [];
  const logged: string[] = [];
  const fakeInbox: Inbox = async (target, message) => { delivering++; if (held !== null) { held.entered(); await held.released; } if (delivery === "delivered") sent.push({ to: target.id, message }); return delivery; };
  const loop = () => reviewLoop({
    registry, harnessModel: "gpt-6-astra", policy,
    github: {
      find: async () => [7],
      async poll(_, n) { polls++; onPoll(); if (heldPoll !== null && heldPoll.skip-- <= 0) { heldPoll.entered(); await heldPoll.released; } return structuredClone(read(n)); },
      files: async () => { onFiles(); return files; },
      // Unless a test says otherwise, each head's change is its own, as a push of fixes makes it.
      change: async (_, __, head) => changes.has(head) ? changes.get(head)! : files.map((f) => ({ ...f, patch: f.patch && `${f.patch}\n+// ${head}` })),
      has: async (_, __, path) => path === ".nexus/verify" && verifies,
      behind: async (_, __, head) => behind.has(head),
      async label(_, __, name) { labelCalls.push(name); return labelAnswer(name); },
    },
    lands: options.shared ? null : { github: {
      async update(_, __, sha) { updates.push(sha); return updateAnswer(sha); },
      async merge(_, n, sha) {
        merges.push(sha);
        const answer = mergeAnswer(sha);
        if (answer.kind === "merged") {
          const s = read(n);
          const next = { ...s, pr: { ...s.pr, state: "merged" as const }, detail: { ...s.detail, mergeCommit: answer.commit } };
          if (n === pr.number) snapshot = next; else others.set(n, next);
        }
        return answer;
      },
    }, mayLand: (caller) => deployers.has(caller) },
    inbox: options.inbox?.(registry, fakeInbox) ?? fakeInbox,
    agentState: options.agentState?.(registry) ?? (async (target, since) => ({
      ...heard(target, registry.threads.agent(target).kind === "claude" ? registry.threads.workerEntries(target.id) : null, since),
      replies: replies.get(target.id) ?? [], failure: failures.get(target.id) ?? null,
    })),
    runs: () => ({
      checks: options.gate ? checkRuns({
        registry, probes: new Map(), wake: () => {},
        startThread: async () => { const id = add(`th-check-${checkThreads.length + 1}`, false, checkCaller); checkThreads.push(id); return registry.threads.thread(id)!; },
      }) : {
        async start(builder, __, head, ifRoom) {
          if (checkStartFails) throw new Error("no node took the check pylon");
          if (checkRefused !== null) return { refused: checkRefused, room: false };
          if (ifRoom && (!checkRoom || freeGiB < 4)) return { refused: "no node has room for this pylon: node is overcommitted", room: true };
          checkIfRoom.push(ifRoom === true);
          freeGiB -= 4;
          placed.push(`check of ${builder.id}`);
          const id = add(`th-check-${checkThreads.length + 1}`, false, checkCaller); checkThreads.push(id); checkHeads.push(head); return { thread: id };
        },
        step: (id) => { steps.push(id); return forgotten.has(id) ? { kind: "void" } : check; },
        result: (id) => forgotten.has(id) || check.kind !== "done" ? null : check,
        discard(id) { discarded.push(id); registry.threads.setThreadStatus(id, "deleted"); },
      },
      live: {
        async start(builder) {
          if (liveStartFails > 0) { liveStartFails--; throw new Error("the harness is unreachable"); }
          if (refuse !== null) return { refused: refuse, room: false };
          if (!liveRoom || freeGiB < 8) return { refused: "no node can run this pylon: node is overcommitted", room: true };
          freeGiB -= 8;
          placed.push(`verify pylon of ${builder.id}`);
          const id = add(`th-verify-${liveThreads.length + 1}`, false, verifyCaller); liveThreads.push(id); return { thread: id };
        },
        step: () => live,
        result: () => live.kind === "done" ? live : null,
        discard(id) { archived.push(id); registry.threads.setThreadStatus(id, "archived"); },
      },
    }),
    release: { self, repo: "ramtinJ95/nexus", branch: options.releaseBranch ?? "main" },
    wake: (target) => { woken.push(target.id); },
    log: (message) => { logged.push(message); },
    now: () => clock,
    personWrote: options.personWrote?.(registry) ?? agentReader(registry, { async watch() { throw new Error("no harness thread here"); } }, storedTranscripts).personWrote,
    brief: async (target) => { const agent = registry.threads.agent(target); return agent.kind === "claude" ? agent.worker.prompt : briefs.get(target.id) ?? null; },
    async startThread(start) {
      const refused = refuseStart(start.request);
      if (refused !== null) throw new Refusal("conflict", refused, refused.includes("probe cannot start") ? "probe-too-old" : null);
      const short = noRoomStart(start.request);
      if (short !== null) throw new NoRoom("conflict", short);
      const failed = failStart(start.request);
      if (failed !== null) throw new Error(failed);
      started.push(start);
      freeGiB -= 4;
      const id = add(start.id ?? `th-reviewer-${started.length}`, start.request.claude !== undefined, start.caller);
      const number = Number(/#(\d+)/.exec(start.request.title)?.[1]);
      placed.push(`${start.request.title.startsWith("Second") ? "second reviewer" : "reviewer"} of ${registry.reviews.reviews().find((r) => r.pr.number === number)?.builder}`);
      await onStart();
      return registry.threads.thread(id)!;
    },
  });
  const reply = (id: ThreadId, text: string) => {
    failures.delete(id);
    replies.set(id, [...replies.get(id) ?? [], text]);
    clock += 1_000;
    registry.threads.recordReply(id, clock);
    clock += 61_000;
  };
  /** A turn that ended because the agent's model failed with `error`, with no reply. */
  const failedTurn = (id: ThreadId, error: string) => {
    failures.set(id, error);
    clock += 1_000;
    registry.threads.recordReply(id, clock);
    clock += 61_000;
  };
  return {
    registry, builder, pr, loop, add, sent, started, merges, replies, reply, failedTurn, deployers, woken, logged, others,
    get snapshot() { return snapshot; }, set snapshot(s) { snapshot = s; },
    /** How many times the loop has read the PR from GitHub. */
    get polls() { return polls; },
    set files(f: ChangedFile[]) { files = f; },
    changes,
    /** Runs while the loop reads the PR's changed files. */
    set onFiles(hook: () => void) { onFiles = hook; },
    /** Runs at each read of a pull request, so a test can fail it. */
    set onPoll(hook: () => void) { onPoll = hook; },
    /** Runs once a reviewer thread exists, before startThread returns it. */
    set onStart(hook: () => Promise<void>) { onStart = hook; },
    set refuseStart(why: (request: StartRequest) => string | null) { refuseStart = why; },
    set failStart(why: (request: StartRequest) => string | null) { failStart = why; },
    set noRoomStart(why: (request: StartRequest) => string | null) { noRoomStart = why; },
    /** A harness thread's first message. A Claude worker's is its prompt. */
    briefs,
    set mergeAnswer(a: (sha: string) => MergeResult) { mergeAnswer = a; },
    behind, updates, set updateAnswer(a: (sha: string) => boolean) { updateAnswer = a; },
    labels, labelCalls, set labelAnswer(a: (name: string) => LabelResult) { labelAnswer = a; },
    set check(c: CheckState) { check = c; },
    checkThreads, checkHeads, discarded,
    /** A restart: the gate holds no run for any check thread started so far. */
    forgetChecks() { for (const id of checkThreads) forgotten.add(id); },
    set checkStartFails(fails: boolean) { checkStartFails = fails; },
    set checkRefused(why: string | null) { checkRefused = why; },
    set checkRoom(room: boolean) { checkRoom = room; },
    checkIfRoom, steps,
    /** Whether the PR's head has a .nexus/verify, the live check's state, and why no node takes a verify pylon. */
    set verifies(v: boolean) { verifies = v; },
    set live(c: CheckState) { live = c; },
    set refuse(why: string | null) { refuse = why; },
    /** Whether a node has room for a verify pylon. */
    set liveRoom(room: boolean) { liveRoom = room; },
    set freeGiB(gib: number) { freeGiB = gib; },
    set liveStartFails(n: number) { liveStartFails = n; },
    /** Room that frees, as a pylon that pauses gives back. */
    free(gib: number) { freeGiB += gib; },
    placed,
    liveThreads, archived,
    set delivery(d: "delivered" | "later") { delivery = d; },
    /** How many deliveries the loop has begun, including one still held. */
    get delivering() { return delivering; },
    /** Holds every delivery until the returned release is called, so a test can act while a pass waits on the inbox. */
    holdDeliveries() {
      const entered = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      held = { entered: entered.resolve, released: released.promise };
      return { entered: entered.promise, release() { held = null; released.resolve(); } };
    },
    /** Holds every read of the PR from GitHub after the first `skip` until the returned release is called. */
    holdPolls(skip = 0) {
      const entered = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      heldPoll = { skip, entered: entered.resolve, released: released.promise };
      return { entered: entered.promise, release() { heldPoll = null; released.resolve(); } };
    },
    tick(ms: number) { clock += ms; },
    get now() { return clock; },
    review: () => registry.reviews.review(builder)!,
    watched(state: "open" | "merged" | "closed") { registry.prWatches.savePrWatch(builder, { links: [{ pr: { ...pr, state }, seen: [], failed: false }], commentWakes: 0, pending: null, error: null }); },
    attention: () => registry.threads.events("0", { kinds: ["attention.changed"], thread: builder }).map((e) => e.payload.attention),
    /** The statuses of the builder and of the review's reviewer. */
    statuses: () => [builder, registry.reviews.review(builder)!.reviewer].map((id) => registry.threads.thread(id)!.status),
  };
}

/**
 * A phase as the person reads it: a needs-person phase has one hold per reason, in its order, and shows its reasons,
 * not the loop's cause.
 */
export function shown(phase: Review["phase"]) {
  if (phase.kind !== "needs-person") return phase;
  const { holds, cause: _, ...rest } = phase;
  assert.deepEqual(holds.map((h) => h.text), phase.reasons, "one hold per reason, in the same order");
  return rest;
}

/** A read of the Claude builder's transcript that finds `entries`, and the pylon's reports of `kinds` for its session. */
export function workerRead(f: ReturnType<typeof fixture>, entries: WorkerEntry[], kinds: readonly ("session.turn-started" | "session.heartbeat")[]) {
  const from = f.registry.threads.workerTranscript(f.builder)?.cursor ?? transcriptStart;
  f.registry.threads.appendWorkerRead(f.builder, { session: "s1", from, entries, cursor: { ...from, offset: from.offset + 1 }, reset: false, readAt: f.now });
  for (const kind of kinds) {
    f.registry.threads.reportSession(node, { sequence: (f.registry.threads.eventReceipt(node) ?? 0) + 1, time: f.now, pylon: "pylon-th-builder" as PylonId, event: { kind, session: "s1", at: f.now } });
  }
}

export const archive = (registry: ReturnType<typeof openRegistry>, id: ThreadId) => registry.threads.setThreadStatus(id, "archived");

/** Saves a record in a shape an older control plane wrote, as the registry's upgrade when it opens leaves it. */
export const saveOlder = (f: { registry: Registry }, record: unknown) => f.registry.reviews.saveReview(upgradeReview(record as Review));

export const verdict = (r: Review, fields: Record<string, unknown>) => `Done.\n\`\`\`nexus-review\n${JSON.stringify({ token: r.expect, verdict: "approve", findings: [], reserved: [], notCheckedLive: "the cache under real traffic", ...fields })}\n\`\`\``;

export const answers = (r: Review, list: unknown[]) => `Fixed.\n\`\`\`nexus-review-answers\n${JSON.stringify({ token: r.expect, answers: list })}\n\`\`\``;

export const serious = { id: "F1", priority: "P1", where: "src/cache.ts:1", summary: "The cache never expires", detail: "Add a TTL." };

/** The builder's answer that leaves the statement of what could not be checked live to the person, and the hold that makes. */
export const declined = (r: Review) => answers(r, [{ id: "STATEMENT", action: "rejected", reason: "The person knows the fleet" }]);

export const undeclared = `No live check ran at ${head1}, and the builder did not add to the pull request's description what could not be checked live: The person knows the fleet`;

export const healthy = (f: ReturnType<typeof fixture>, commit: string) => {
  for (const role of ["control", "probe"] as const) f.registry.releases.reportRelease({ node, role, commit, target: commit, state: "healthy", reason: null, observedAt: Date.now() });
};

/** `commit` as the desired release, which every service reports healthy. */
export const released = (f: ReturnType<typeof fixture>, commit: string) => {
  f.registry.releases.setDesiredRelease({ commit, requestedBy: "person", requestedAt: 1 });
  healthy(f, commit);
};

/** A review of the fixture's pull request whose reviewer has its first request. */
export async function reviewing(f: ReturnType<typeof fixture>, options: Parameters<ReturnType<ReturnType<typeof fixture>["loop"]>["start"]>[1] = { land: null }) {
  const loop = f.loop();
  await loop.start(f.builder, options);
  await loop.poll();
  return loop;
}

/** A review the project's auto-review opens for the fixture's pull request, after the loop's next pass. */
export async function autoReviewing(f: ReturnType<typeof fixture>) {
  const loop = f.loop();
  await loop.auto(f.registry.threads.thread(f.builder)!, f.pr);
  await loop.poll();
  return loop;
}

/** A review whose reviewer asked for changes in round 1, so its builder has the findings. */
export async function changesAsked(f: ReturnType<typeof fixture>, options: Parameters<ReturnType<ReturnType<typeof fixture>["loop"]>["start"]>[1] = { land: null }) {
  const loop = await reviewing(f, options);
  f.reply(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }));
  await loop.poll();
  return loop;
}

export async function approved(f: ReturnType<typeof fixture>, land: string | null) {
  const loop = await reviewing(f, { land });
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  return loop;
}

/** A second builder in `f`'s project whose PR #8 at `head2` merges as `merged2`, and whose review `f`'s loop starts. */
export const merged2 = "n".repeat(40);

export async function secondBuilder(f: ReturnType<typeof fixture>, loop: ReturnType<ReturnType<typeof fixture>["loop"]>) {
  const builder = f.add("th-builder-2", true);
  const pr = { ...f.pr, number: 8, url: "https://github.com/ramtinJ95/nexus/pull/8" };
  f.registry.prWatches.savePrWatch(builder, { links: [{ pr, seen: [], failed: false }], commentWakes: 0, pending: null, error: null });
  f.others.set(8, { ...f.snapshot, pr: { ...pr }, detail: { ...f.snapshot.detail, head: head2, branch: "second" } });
  f.mergeAnswer = (sha) => ({ kind: "merged", commit: sha === head1 ? merged : merged2 });
  await loop.start(builder, { land: "nLAPTOP" });
  return builder;
}

export const conflicting = (f: ReturnType<typeof fixture>) => { f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, conflict: true } }; };

export const rebased = (f: ReturnType<typeof fixture>) => { f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, conflict: false }, detail: { ...f.snapshot.detail, head: head2 } }; };

/** Why a waiver at `from` did not carry to `to`, when GitHub shows no patch for the registry change at either. */
export const unshownChange = (from: string, to: string) => `Nexus cannot tell whether the change at ${to.slice(0, 12)} is the one nLAPTOP pressed Land for at ${from.slice(0, 12)}, as GitHub shows no patch for src/control/schema.ts, so that waiver does not carry over. Look at the change again, and press Land to waive the holds at ${to.slice(0, 12)}.`;

export const reservedHolds = [
  "Always needs the person: anything irreversible, as it changes src/control/schema.ts.",
];

/** A push of `head` to the PR's branch, as GitHub and then the PR watch's next read see it. */
export const pushed = (f: ReturnType<typeof fixture>, head: string) => {
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, conflict: false }, detail: { ...f.snapshot.detail, head } };
  f.registry.prWatches.savePrWatch(f.builder, { ...f.registry.prWatches.prWatch(f.builder)!, links: [{ pr: { ...f.pr, head }, seen: [], failed: false }] });
};

/** Ends three turns of `id` in a row without the block the loop waits for. */
export const silent = async (f: ReturnType<typeof fixture>, id: ThreadId) => {
  for (let i = 0; i < 3; i++) { f.reply(id, "I looked and it seems fine."); await f.loop().poll(); }
};

export const imageHold = "Always needs the person: pylon image rebuilds, as it changes images/pylon/Dockerfile.";

export const dockerfile: ChangedFile[] = [{ path: "images/pylon/Dockerfile", previous: null, patch: "@@ -1 +1 @@\n-FROM a\n+FROM b" }];

/** The builder's questions about its review's holds, oldest first. */
export const holdQuestions = (f: ReturnType<typeof fixture>) => f.registry.questions.questions(f.builder).filter((q) => q.kind === "holds");

export const openHolds = (f: ReturnType<typeof fixture>) => holdQuestions(f).filter((q) => q.answer === null);

export const yolo = { mode: "yolo" as const, enabledBy: "nLAPTOP" };

export const claudeToken: SecretGrant[] = [{ name: "CLAUDE_CODE_OAUTH_TOKEN", hosts: ["api.anthropic.com"] }];

export const secondOf = (r: Review) => {
  assert.equal(r.second?.kind, "worker");
  return r.second as Extract<NonNullable<Review["second"]>, { kind: "worker" }>;
};

export const secondVerdict = (r: Review, fields: Record<string, unknown>) => verdict({ ...r, expect: secondOf(r).expect }, fields);

export const sharedReview = { people: peopleOf({ "alice@example.com": "engineer" }), shared: true, secrets: claudeToken } as const;

export const inLine = "node has 16 of 16 GiB of memory committed, and the pylon needs 4 GiB, so it waits for memory, 4 GiB short. The room is held by alice@example.com's th-builder (th-builder)";

export const capped = "alice@example.com already runs 2 pylons, and may run 2 at once: th-builder (th-builder), th-reviewer (th-reviewer). Archiving one of them frees its place";
