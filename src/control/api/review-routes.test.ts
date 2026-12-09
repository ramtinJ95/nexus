import { test } from "node:test";
import assert from "node:assert/strict";
import { callerOfAnswer, sharedProject, testApi, twoPeople, seedApi, laptop, phone, project, withThread, deployment, admitStep } from "../../test-support/api-kit.ts";
import { tailnet } from "../../test-support/people.ts";
import type { ThreadId, ProjectId, TailnetNodeId } from "../../foundation/ids.ts";
import type { Question } from "../../contract/reviews.ts";
import type { ReviewLoop } from "../review.ts";
import { Refusal } from "../refusal.ts";
import { testReview } from "../../test-support/registry-kit.ts";

const landingOff = { status: 403, body: { error: "Nexus never merges on a shared install, so it lands no pull request. An engineer merges it on GitHub", code: "landing-off", retryable: false } };

/** A shared install whose review loop records what reaches it, with a thread for alice, the admin, and one for bob, the engineer. */
async function shared(t: Parameters<typeof testApi>[0]) {
  const reached: string[] = [];
  const reviews = {
    start: async (_: ThreadId, request: { land: string | null }) => { reached.push(`start land=${request.land}`); throw new Refusal("conflict", "the review loop took it"); },
    land: () => { reached.push("land"); return {}; },
    answerHolds: (question: Question, option: string, by: string) => { reached.push(`answer ${option}`); return { ...question, answer: { option, by, at: 1 } }; },
  } as never as ReviewLoop;
  let caller = callerOfAnswer(tailnet.alice);
  const s = await testApi(t, { people: twoPeople, allowed: new Set(), whois: async () => caller, reviews });
  await seedApi(s, sharedProject);
  const alice = (await s.call("POST", "/v1/threads", { project: "acme", claude: "alice's" })).body.id as ThreadId;
  caller = callerOfAnswer(tailnet.bob);
  const bob = (await s.call("POST", "/v1/threads", { project: "acme", claude: "bob's" })).body.id as ThreadId;
  const callAs = (who: "alice" | "bob") => { caller = callerOfAnswer(who === "alice" ? tailnet.alice : tailnet.bob); };
  return { s, reached, threads: { alice, bob }, callAs };
}

test("on a shared install a review start that asks to land is refused with landing-off for the admin and the engineer, and one that does not starts", async (t) => {
  const { s, reached, threads, callAs } = await shared(t);
  for (const who of ["alice", "bob"] as const) {
    callAs(who);
    assert.deepEqual(await s.call("POST", `/v1/threads/${threads[who]}/review`, { land: true }), landingOff, `${who}'s review --land`);
  }
  assert.deepEqual((await s.call("POST", `/v1/threads/${threads.bob}/review`, {})).body.error, "the review loop took it");
  assert.deepEqual(reached, ["start land=null"]);
});

test("on a shared install nexus land is refused with landing-off for the admin and the engineer, and never tells the engineer to run install.sh --admit", async (t) => {
  const { s, reached, threads, callAs } = await shared(t);
  for (const who of ["alice", "bob"] as const) {
    callAs(who);
    const refused = await s.call("POST", `/v1/threads/${threads[who]}/land`, {});
    assert.deepEqual(refused, landingOff, `${who}'s land`);
    assert.doesNotMatch(refused.body.error, /--admit/);
  }
  assert.deepEqual(reached, [], "no landing reached the review loop");
});

test("on a shared install the Land answer to a holds question is refused with landing-off, and Leave it is still the admin's to give", async (t) => {
  const { s, reached, threads, callAs } = await shared(t);
  s.registry.questions.askQuestion({
    kind: "holds", id: "holds-rv-1-a", thread: threads.bob, text: "Land pull request #7?", options: ["Land", "Leave it"], reserved: "auth", answerer: "deployer", askedAt: 1,
    holds: { review: "rv-1", head: "a".repeat(40), base: "main", holds: [{ code: "reserved-path:auth", text: "Always needs the person: changes to login or auth." }] },
  });
  for (const who of ["alice", "bob"] as const) {
    callAs(who);
    assert.deepEqual(await s.call("POST", "/v1/questions/holds-rv-1-a/answer", { option: "Land" }), landingOff, `${who}'s Land`);
  }
  callAs("alice");
  assert.equal((await s.call("POST", "/v1/questions/holds-rv-1-a/answer", { option: "Leave it" })).status, 200);
  assert.deepEqual(reached, ["answer Leave it"]);
});

test("on a shared install the admin's switch of a project to land or yolo is refused with landing-off, and review is taken", async (t) => {
  const { s, callAs } = await shared(t);
  callAs("alice");
  for (const mode of ["land", "yolo"] as const) {
    assert.deepEqual(await s.call("PATCH", "/v1/projects/acme", { autoReview: { mode } }), landingOff, mode);
    assert.deepEqual(await s.call("PATCH", "/v1/projects/acme", { autoReview: { land: true } }), landingOff, "an older CLI's land");
  }
  assert.equal(s.registry.projects.project(sharedProject.id as never)!.autoReview ?? null, null);
  const review = await s.call("PATCH", "/v1/projects/acme", { autoReview: { mode: "review" } });
  assert.deepEqual([review.status, review.body.autoReview.mode], [200, "review"]);
});

test("a review needs the GitHub token's loop, and landing, at its start or later, needs a deployer", async (t) => {
  const off = await withThread(t);
  const refused = await off.call("POST", `/v1/threads/${off.thread.id}/review`, {});
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /github.tokenFile/);
  const asked: unknown[] = [];
  const reviews = {
    async start(builder: string, request: unknown) { asked.push(["start", builder, request]); return testReview(); },
    land(builder: string, by: string, head?: string) { asked.push(["land", builder, by, head]); return testReview(); },
  } as never as ReviewLoop;
  const s = await withThread(t, { reviews, deployment: { self: "nFIREBAT" as TailnetNodeId, deployers: new Set([laptop, "nFIREBAT" as TailnetNodeId]), keys: {} } });
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/review`, { rounds: 6 })).status, 400, "a review runs at most 5 rounds");
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/review`, { pr: 7, rounds: 5 })).status, 201);
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/review`, { land: true })).status, 201);
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/land`)).status, 200);
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/land`, { head: "a".repeat(40) })).status, 200, "the dashboard names the commit it confirmed");
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/land`, { head: "main" })).status, 400);
  s.callAs("nFIREBAT" as TailnetNodeId);
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/review`, { land: true })).status, 403, "the control node itself never lands, even listed as a deployer");
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/land`)).status, 403);
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/review`, {})).status, 403, "the control node never starts a review either, since a thread never drives another");
  s.callAs(phone);
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/review`, {})).status, 201, "a review that stops at approval needs no deploy right");
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/review`, { pr: 8, replace: true })).status, 201, "the person's word to replace a review that waits on them");
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/review`, { replace: "yes" })).status, 400);
  assert.deepEqual(asked, [
    ["start", s.thread.id, { pr: 7, rounds: 5, land: null, replace: false }],
    ["start", s.thread.id, { pr: undefined, rounds: undefined, land: laptop, replace: false }],
    ["land", s.thread.id, laptop, undefined],
    ["land", s.thread.id, laptop, "a".repeat(40)],
    ["start", s.thread.id, { pr: undefined, rounds: undefined, land: null, replace: false }],
    ["start", s.thread.id, { pr: 8, rounds: undefined, land: null, replace: true }],
  ]);
});

test("only a project edit turns on reviews of its own, landing needs a deployer, and the project records who turned it on", async (t) => {
  const s = await testApi(t, { deployment });
  assert.equal((await s.call("POST", "/v1/projects", project)).status, 201);
  assert.equal((await s.call("POST", "/v1/projects", { ...project, id: "other", autoReview: { mode: "land", enabledBy: laptop } })).status, 400, "a new project cannot name who turned it on");
  s.callAs("nFIREBAT" as TailnetNodeId);
  assert.deepEqual(await s.call("PATCH", "/v1/projects/acme", { autoReview: { land: false } }), { status: 403, body: { error: "caller may not edit a project: only a person may, never the control plane, infrastructure nodes or pylons", code: null, retryable: false } });
  s.callAs(phone);
  assert.deepEqual(await s.call("PATCH", "/v1/projects/acme", { autoReview: { land: true } }), { status: 403, body: { error: `caller may not land a pull request, which deploys: only deployers may, never infrastructure nodes or pylons${admitStep(phone, "deploy")}`, code: null, retryable: false } });
  const reviewing = await s.call("PATCH", "/v1/projects/acme", { autoReview: { land: false } });
  assert.deepEqual(reviewing.body.autoReview, { mode: "review", enabledBy: phone }, "reviewing alone lands nothing, so it needs no deployer");
  s.callAs(laptop);
  assert.deepEqual((await s.call("PATCH", "/v1/projects/acme", { autoReview: { land: true } })).body.autoReview, { mode: "land", enabledBy: laptop });
  assert.deepEqual((await s.call("PATCH", "/v1/projects/acme", { defaultBranch: "trunk" })).body.autoReview, { mode: "land", enabledBy: laptop }, "another edit keeps it");
  assert.equal((await s.call("PATCH", "/v1/projects/acme", { autoReview: { mode: "land", enabledBy: "nPHONE" } })).status, 400);
  s.callAs(phone);
  assert.equal((await s.call("PATCH", "/v1/projects/acme", { autoReview: { mode: "yolo" } })).status, 403, "yolo lands, so it needs a deployer as land does");
  assert.deepEqual((await s.call("PATCH", "/v1/projects/acme", { autoReview: { mode: "review" } })).body.autoReview, { mode: "review", enabledBy: phone });
  s.callAs(laptop);
  assert.deepEqual((await s.call("PATCH", "/v1/projects/acme", { autoReview: { mode: "yolo" } })).body.autoReview, { mode: "yolo", enabledBy: laptop });
  assert.equal((await s.call("PATCH", "/v1/projects/acme", { autoReview: { mode: "always" } })).status, 400);
  const off = await s.call("PATCH", "/v1/projects/acme", { autoReview: null });
  assert.equal(off.body.autoReview, undefined);
  assert.equal((await s.call("GET", "/v1/projects")).body.find((p: { id: string }) => p.id === "acme").autoReview, undefined);
});

test("a project saved before auto-review modes reads its land setting as a mode", async (t) => {
  const s = await testApi(t, { deployment });
  for (const [id, land] of [["lands", true], ["reviews", false]] as const) s.registry.projects.createProject({ ...project, id: id as ProjectId, autoReview: { land, enabledBy: laptop } } as never);
  const read = (await s.call("GET", "/v1/projects")).body as { id: string; autoReview: unknown }[];
  assert.deepEqual(read.map((p) => [p.id, p.autoReview]), [["lands", { mode: "land", enabledBy: laptop }], ["reviews", { mode: "review", enabledBy: laptop }]]);
});

test("a deployer's land names the holds it waives at the commit it confirmed, and the review loop decides whether they may be waived", async (t) => {
  const held = "Always needs the person: changes to login or auth, as it changes src/control/api.ts.";
  const head = "a".repeat(40);
  const landed: unknown[][] = [];
  const reviews = { land(...args: unknown[]) { landed.push(args); return testReview(); } } as never as ReviewLoop;
  const s = await withThread(t, { reviews, deployment: { self: "nFIREBAT" as TailnetNodeId, deployers: new Set([laptop]), keys: {} } });
  const land = (body: unknown) => s.call("POST", `/v1/threads/${s.thread.id}/land`, body);

  s.callAs("nFIREBAT" as TailnetNodeId);
  assert.equal((await land({ head, waive: [held] })).status, 403, "only a deployer waives");
  assert.deepEqual(landed, [], "a refused waiver never reaches the review loop");
  s.callAs(laptop);
  assert.equal((await land({ waive: [held] })).status, 400, "a waiver names the commit it confirmed");
  assert.equal((await land({ head, waive: [] })).status, 400, "a waiver names at least one hold");
  assert.equal((await land({ head, waive: [held] })).status, 200);
  assert.equal((await land({ head })).status, 200);
  assert.deepEqual(landed, [[s.thread.id, laptop, head, [held]], [s.thread.id, laptop, head, undefined]]);
});
