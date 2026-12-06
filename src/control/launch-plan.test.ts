/**
 * What trunk launches for each kind of start, as launch-plan.snapshot.json records it: the spawn job's boot inputs,
 * PYLON.md and pylon.json, its initialSession, each open-session command, and the reviewers' starts. A start goes in
 * through the API, the reconcile loop spawns its pylon against a fake probe, and a review of the builder's pull request
 * starts its reviewers through the same API. src/probe/guest/launch-plan.test.ts feeds the recorded sessions to the
 * probe. NEXUS_UPDATE_LAUNCH_PLAN=1 rewrites the snapshot, and its diff shows what a change moved.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { alice, image, node, project as kitProject, sharedProject, testApi } from "../test-support/api-kit.ts";
import { tailnet } from "../test-support/people.ts";
import { runningPylon, tempDir, testObservation, until } from "../test-support/kit.ts";
import { testPr } from "../test-support/registry-kit.ts";
import { loginStore } from "./logins.ts";
import { openRegistry } from "./registry.ts";
import { operator, peopleOf, solo } from "./people.ts";
import { startLoop, type Loop } from "./loop.ts";
import { ingest } from "./reconcile.ts";
import { reviewLoop, type ReviewDeps, type ReviewLoop } from "./review.ts";
import { heard } from "./agent-conversation.ts";
import { Refusal } from "./refusal.ts";
import type { Start } from "./start-request.ts";
import type { Thread } from "./thread-store.ts";
import type { ImageId, JobId, Person, PylonId, ThreadId } from "../ids.ts";
import type { Job, JobStatus } from "../protocol/jobs.ts";
import type { PylonCommand } from "../protocol/commands.ts";
import type { NodeObservation, ProbeEvent, PylonObservation } from "../protocol/observations.ts";
import type { ProbeClient } from "../protocol/client.ts";
import type { OverlayFile } from "../protocol/spawn.ts";
import { claudeGrants } from "../protocol/secret-grants.ts";
import { pylonGuideFile, pylonInfoFile } from "../../images/pylon/nexus-contract.ts";

const snapshotFile = join(import.meta.dirname, "launch-plan.snapshot.json");
const updating = process.env["NEXUS_UPDATE_LAUNCH_PLAN"] === "1";
const login = tailnet.alice.UserProfile!.LoginName as Person;
const claudeGrant = claudeGrants[0]!;
/** A registry migrated once, which each row opens a copy of, since the migrations take most of a row's time. */
const registries = await tempDir("nexus-launch-plan-");
const migrated = join(registries, "migrated.db");
openRegistry(migrated).close();

/**
 * One kind of start: the body `nexus start` sends, whether the install is shared, whether the project grants a Claude
 * token (on a shared install, whether the owner signed in to Claude), whether the owner synced a first-prompt prefix,
 * whether the project asks for a second review, whether the builder's pull request is reviewed, and control.json's guideFile text.
 */
interface Row { body: { project: string; title?: string; message?: string; claude?: string }; shared: boolean; grant: boolean; prefix: boolean; second: boolean; review: boolean; guide?: string }

/** A node's probe that runs every job at once and boots each spawned pylon, recording the jobs and commands it takes. */
function fakeProbe() {
  const jobs: Job[] = [];
  const commands: [PylonId, PylonCommand][] = [];
  const statuses = new Map<JobId, JobStatus>();
  const pylons = new Map<PylonId, PylonObservation>();
  const streams = new Set<(event: ProbeEvent | null) => void>();
  const observation = (): NodeObservation => testObservation(node, {
    artifacts: [image.id as ImageId], pylons: [...pylons.values()], jobs: [...statuses.values()], grants: { secrets: ["STRIPE_KEY", "NEXUS_CHATGPT_TOKEN", claudeGrant.name], gitSsh: true },
  });
  const emit = (event: ProbeEvent | null) => { for (const push of streams) push(event); };
  const probe = {
    node,
    async submit(env) {
      const known = statuses.get(env.jobId);
      if (known !== undefined) return { accepted: known };
      jobs.push(env.job);
      const subject = "pylonId" in env.job ? env.job.pylonId : "";
      const startedAt = new Date().toISOString();
      const running: JobStatus = { jobId: env.jobId, subject: subject as PylonId, kind: env.job.kind, state: "running", startedAt };
      statuses.set(env.jobId, running);
      setTimeout(() => {
        if (env.job.kind === "spawn") pylons.set(env.job.pylonId, runningPylon(env.job.pylonId, { liveHash: env.job.liveHash, bootedAt: new Date().toISOString(), sessions: [] }));
        const done: JobStatus = { jobId: env.jobId, subject: subject as PylonId, kind: env.job.kind, state: "succeeded", finishedAt: new Date().toISOString() };
        statuses.set(env.jobId, done);
        emit({ type: "job", status: done });
        emit({ type: "snapshot", observation: observation() });
      }, 5);
      return { accepted: running };
    },
    async job(jobId) { return statuses.get(jobId) ?? "unknown"; },
    async *observe(signal) {
      const queue: (ProbeEvent | null)[] = [{ type: "snapshot", observation: observation() }];
      let notify = () => {};
      const push = (event: ProbeEvent | null) => { queue.push(event); notify(); };
      streams.add(push);
      signal.addEventListener("abort", () => push(null));
      try {
        for (;;) {
          while (queue.length > 0) {
            const event = queue.shift()!;
            if (event === null) return;
            yield event;
          }
          await new Promise<void>((resolve) => { notify = resolve; });
        }
      } finally {
        streams.delete(push);
      }
    },
    async command(pylonId, command) {
      commands.push([pylonId, command]);
      if (command.kind === "open-session") return { kind: "open-session", terminal: "t1" };
      throw new Error(`the fake probe takes no ${command.kind} command`);
    },
  } satisfies Partial<ProbeClient>;
  return { probe: probe as unknown as ProbeClient, observation, jobs, commands };
}

/** What the loop launched for `thread`: its spawn's boot inputs, guide, info file and initial session, and its open-session commands. */
function launched(thread: Thread, jobs: readonly Job[], commands: readonly [PylonId, PylonCommand][]) {
  const spawn = jobs.find((job) => job.kind === "spawn" && job.pylonId === thread.pylonId);
  assert.ok(spawn?.kind === "spawn", `no spawn of ${thread.pylonId}`);
  const file = (path: string) => spawn.live.overlay.find((f: OverlayFile) => f.path === path)!.content;
  return {
    boot: spawn.boot,
    "pylon.json": JSON.parse(file(pylonInfoFile)) as unknown,
    "PYLON.md": file(pylonGuideFile).split("\n"),
    initialSession: spawn.initialSession ?? null,
    "open-session": commands.filter(([pylonId, command]) => pylonId === thread.pylonId && command.kind === "open-session").map(([, command]) => command),
  };
}

/** The reviewer's start as the review loop asked for it, with what the loop launched for it and its pylon.json, which the seed reads. */
function reviewerLaunch(start: Start, reviewer: Thread, jobs: readonly Job[], commands: readonly [PylonId, PylonCommand][]) {
  const { request, caller, owner, role } = start;
  const { "pylon.json": info, initialSession, "open-session": opened } = launched(reviewer, jobs, commands);
  return { start: { request, caller, owner, role }, "pylon.json": info, initialSession, "open-session": opened };
}

async function launchPlan(t: import("node:test").TestContext, row: Row) {
  // Before the API kit's, which closes the registry the loops write to, since the hooks run in the order they were added.
  let loop: Loop | undefined;
  let reviews: ReviewLoop | undefined;
  t.after(async () => { await reviews?.close(); await loop?.close(); });
  const people = row.shared ? peopleOf({ [login]: "admin" }) : solo;
  // The kit signs every person of a shared install in to Claude and GitHub. This store has GitHub alone.
  const logins = row.shared && !row.grant ? loginStore(await tempDir("nexus-launch-plan-logins-", t)) : undefined;
  if (logins !== undefined) await logins.set(login, { kind: "github", token: "ghp_aliceMadeUp", identity: { name: login, email: login } });
  const db = join(registries, `${randomUUID()}.db`);
  copyFileSync(migrated, db);
  const s = await testApi(t, { people, db, guide: row.guide, ...logins === undefined ? {} : { logins } });
  if (row.shared) s.callAs(alice);
  const owner = row.shared ? login : operator;
  // A project on a shared install cannot grant a Claude token, since the pylon boots on its owner's login.
  const project = { ...row.shared ? sharedProject : kitProject, secrets: [...kitProject.secrets, ...row.grant && !row.shared ? [claudeGrant] : []] };
  assert.equal((await s.call("POST", "/v1/projects", project)).status, 201);
  if (row.second) assert.equal((await s.call("PATCH", "/v1/projects/acme", { secondReview: { always: true } })).status, 200);
  assert.equal((await s.call("POST", "/v1/images", image)).status, 201);
  s.registry.images.setCurrentImage(image.id as ImageId);
  if (row.prefix) await s.setups.sync(owner, { files: [], leftOut: [], bundle: null, promptPrefix: { "claude-code": "/work-mode" } }, 1);

  const { probe, observation, jobs, commands } = fakeProbe();
  s.registry.threads.ingested(observation(), []);
  loop = startLoop({ registry: s.registry, probes: [probe], ingest, previewPorts: { first: 10200, last: 10299 }, people, guide: row.guide });

  const { body } = row;
  const started = await s.call("POST", "/v1/threads", body);
  if (started.status !== 201) return { start: { body, status: started.status, error: started.body.error } };
  const builder = started.body as Thread;
  // The kit's wake reaches no loop, and the loop wakes itself only on the probe's events.
  void loop.wake(node);
  /** Whether the loop spawned the thread's pylon and sent its Claude launch, if it has one. */
  const launchedFor = (id: ThreadId | undefined) => {
    const thread = id === undefined ? undefined : s.registry.threads.thread(id);
    return thread !== undefined && jobs.some((job) => job.kind === "spawn" && job.pylonId === thread.pylonId)
      && (s.registry.threads.claudeWorker(thread.id) === undefined || commands.some(([pylonId]) => pylonId === thread.pylonId));
  };
  await until("the builder's pylon spawns and its Claude launch is sent", () => launchedFor(builder.id), 10_000);
  const recorded = { start: { body, status: started.status, owner: builder.owner, title: builder.title, agent: s.registry.threads.agent(builder).kind }, ...launched(builder, jobs, commands) };
  if (!row.review) return recorded;

  const pr = testPr({ repo: "acme/repo", number: 7, title: "Fix the checkout" });
  s.registry.prWatches.savePrWatch(builder.id, { links: [{ pr, seen: [], failed: false }], commentWakes: 0, pending: null, error: null });
  const files = [{ path: "src/checkout.ts", previous: null, patch: "@@ -0,0 +1 @@\n+export {};" }];
  const reviewerStarts: Start[] = [];
  const deps: ReviewDeps = {
    registry: s.registry, harnessModel: "gpt-6-astra", people, lands: null, now: Date.now,
    startThread: async (start) => { reviewerStarts.push(start); const thread = await s.startThread(start); void loop!.wake(node); return thread; },
    github: {
      find: async () => [7], files: async () => files, change: async () => files, behind: async () => false, has: async () => false, label: async () => ({ kind: "labelled" }),
      poll: async () => ({ pr, detail: { head: "1".repeat(40), branch: "fix-checkout", base: "main", body: "Fixes the checkout.", mergeCommit: null }, failures: [], comments: [] }),
    },
    inbox: async () => "delivered",
    agentState: async (target, since) => ({ ...heard(target, s.registry.threads.claudeEntries(target.id), since), replies: [], failure: null }),
    personWrote: async () => false, brief: async () => null,
    runs: () => { const none = { start: async () => ({ refused: "no check here", room: false }), step: () => ({ kind: "void" as const }), result: () => null, discard: () => {} }; return { checks: none, live: none }; },
    release: { self: undefined, repo: "ramtinJ95/nexus", branch: "main" }, wake: () => {}, log: () => {},
  };
  reviews = reviewLoop(deps);
  let refused: string | null = null;
  try {
    await reviews.start(builder.id, { land: null });
  } catch (err) {
    if (!(err instanceof Refusal)) throw err;
    refused = err.message;
  }
  const review = () => s.registry.reviews.review(builder.id);
  if (refused === null) {
    await until("the review starts its reviewers and the loop launches them", async () => {
      if (!review()!.reviewerStarted || review()!.second?.kind === "starting") await reviews!.poll();
      const r = review()!;
      return r.reviewerStarted && launchedFor(r.reviewer) && (r.second === undefined || r.second.kind === "none" || (r.second.kind === "worker" && launchedFor(r.second.thread)));
    }, 10_000);
  }
  const r = review();
  if (r === null) return { ...recorded, reviewer: { refused }, secondReviewer: null };
  const thread = (id: ThreadId) => s.registry.threads.thread(id)!;
  const startOf = (id: ThreadId) => reviewerStarts.find((start) => start.request.title === thread(id).title)!;
  const { second } = r;
  return {
    ...recorded,
    reviewer: { kind: r.reviewerKind, model: r.models.reviewer, ...reviewerLaunch(startOf(r.reviewer), thread(r.reviewer), jobs, commands) },
    secondReviewer: second?.kind === "worker" ? { kind: "claude", model: second.model, ...reviewerLaunch(startOf(second.thread), thread(second.thread), jobs, commands) } : second ?? null,
  };
}

/** Each random ID or token, in order of first appearance, as a fixed one of its shape, so the snapshot holds still. */
function withFixedIds(value: unknown): unknown {
  const seen = new Map<string, string>();
  const fixed = (shape: string, n: number) => shape.replace(/N+$/, (ns) => String(n).padStart(ns.length, "0"));
  const shapes: [RegExp, string][] = [
    [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "00000000-0000-4000-8000-NNNNNNNNNNNN"],
    [/(?<=\brv-[0-9a-f]{8}:)[0-9a-f]{12}\b/g, "NNNNNNNNNNNN"],
    [/\brv-[0-9a-f]{8}\b/g, "rv-NNNNNNNN"],
    [/\bth-[0-9a-f]{12}\b/g, "th-NNNNNNNNNNNN"],
  ];
  let text = JSON.stringify(value);
  for (const [pattern, shape] of shapes) {
    let count = 0;
    text = text.replace(pattern, (id) => {
      if (!seen.has(id)) seen.set(id, fixed(shape, ++count));
      return seen.get(id)!;
    });
  }
  return JSON.parse(text);
}

const either = (set: boolean, name: string) => set ? name : `no ${name}`;
/** Builder, Claude grant, install, prefix and second review, each both ways, with the builder's pull request reviewed. */
const matrix: [string, Row][] = (["nexus agent", "claude worker"] as const).flatMap((builder) => [true, false].flatMap((grant) => [false, true].flatMap((shared) =>
  [true, false].flatMap((prefix) => [true, false].map((second): [string, Row] => [
    [builder, either(grant, "claude grant"), shared ? "shared" : "solo", either(prefix, "prefix"), either(second, "second review")].join(", "),
    { body: { project: "acme", title: "Fix checkout", ...builder === "claude worker" ? { claude: "fix the checkout" } : { message: "fix the checkout" } }, shared, grant, prefix, second, review: true },
  ])))));
/** The starts that name no agent: --message alone and --title alone, on each kind of install. */
const noAgent: [string, Row][] = [false, true].flatMap((shared) => (["message", "title"] as const).map((flag): [string, Row] => [
  `--${flag} alone, ${shared ? "shared" : "solo"}`,
  { body: { project: "acme", ...flag === "message" ? { message: "fix the checkout" } : { title: "Fix checkout" } }, shared, grant: false, prefix: false, second: false, review: false },
]));
/** A guideFile in place of the built-in review section. */
const guided: [string, Row][] = [[
  "claude worker, claude grant, solo, guideFile",
  { body: { project: "acme", title: "Fix checkout", claude: "fix the checkout" }, shared: false, grant: true, prefix: false, second: false, review: false, guide: "## Review before a pull request\n\nHave the operator's reviewer check your diff before you open a pull request.\n" },
]];

test("each kind of start launches what launch-plan.snapshot.json records", { concurrency: true }, async (t) => {
  const plans = new Map<string, unknown>();
  const rows = [...matrix, ...noAgent, ...guided];
  await Promise.all(rows.map(([name, row]) => t.test(name, async (t) => { plans.set(name, withFixedIds(await launchPlan(t, row))); })));
  const actual = Object.fromEntries(rows.map(([name]) => [name, plans.get(name)]));
  if (updating) writeFileSync(snapshotFile, `${JSON.stringify(actual, null, 2)}\n`);
  const snapshot = JSON.parse(readFileSync(snapshotFile, "utf8")) as Record<string, unknown>;
  for (const name of new Set([...Object.keys(actual), ...Object.keys(snapshot)])) {
    assert.deepEqual(actual[name], snapshot[name], `${name}: the launch plan moved. If that is meant, rerun with NEXUS_UPDATE_LAUNCH_PLAN=1 and review its diff`);
  }
});
