import { test } from "node:test";
import assert from "node:assert/strict";
import { testPr, testPylon, testThread } from "../test-support/registry-kit.ts";
import type { NodeName, ProjectId, TailnetNodeId, ThreadId } from "../foundation/ids.ts";
import { harnesses, withBuiltIns, type HarnessDefinition, type HarnessDefinitions } from "../protocol/harnesses.ts";
import type { Agent, RolesLayer } from "../protocol/roles.ts";
import type { SecretGrant } from "../protocol/secret-grants.ts";
import { installPolicy, soloPolicy, type InstallPolicy } from "./install-policy.ts";
import { owedReviews, type OwedFacts } from "./owed-review.ts";
import { peopleOf, solo } from "./people.ts";
import { threadStage } from "./pipeline.ts";
import { openRegistry } from "./registry.ts";
import { reviewLoop } from "./review.ts";
import { reviewerFor } from "./review-seats.ts";
import { owedOf } from "./work-model.ts";

const pr = testPr();
const claudeToken: SecretGrant[] = [{ name: "CLAUDE_CODE_OAUTH_TOKEN", hosts: ["api.anthropic.com"] }];
const customWorker: HarnessDefinition = {
  label: "MyPi",
  menu: { text: "New MyPi", place: 5 },
  activity: "herdr",
  signIn: null,
  session: null,
  setup: { files: [] },
  shared: false,
  install: { kind: "none" },
  worker: { driver: "acp", argv: ["mypi", "acp"] },
  models: { family: "google" },
};

/** An active harness builder's one open pull request, in a project that reviews on its own and grants no secrets. */
const facts = (over: { roles?: RolesLayer | undefined; projectRoles?: RolesLayer | undefined; agent?: Agent | undefined; secrets?: SecretGrant[] | undefined; definitions?: HarnessDefinitions | undefined; policy?: InstallPolicy | undefined } = {}): OwedFacts => ({
  status: "active", serves: false, agent: over.agent ?? "nexus", roles: over.roles, harnesses: over.definitions ?? harnesses, policy: over.policy ?? soloPolicy,
  project: { autoReview: { mode: "review", enabledBy: "nLAPTOP" }, secrets: over.secrets ?? [], roles: over.projectRoles },
  prs: [pr], review: null, reviewed: () => false,
});

test("a harness builder with no Claude token is owed a review its seats can run, from the project or the install", () => {
  assert.deepEqual(owedReviews(facts()), [{ kind: "unmoved", pr, why: "no review of it can start: its builder runs in the harness, and its project grants no Claude token for a reviewer on another model. Grant CLAUDE_CODE_OAUTH_TOKEN for api.anthropic.com to the project (`nexus project edit`)" }]);
  assert.deepEqual(owedReviews(facts({ projectRoles: { reviewer: { agent: "nexus" } } })), [{ kind: "due", pr }], "the project's Nexus seat");
  assert.deepEqual(owedReviews(facts({ roles: { reviewer: { agent: "nexus" } } })), [{ kind: "due", pr }], "the install's Nexus seat");
});

test("a reviewer seat that names Claude Code is owed nothing it can start without a Claude token, whatever the builder", () => {
  const why = "no review of it can start: its reviewer seat names Claude Code, and its project grants no Claude token. Grant CLAUDE_CODE_OAUTH_TOKEN for api.anthropic.com to the project (`nexus project edit`)";
  const seat: RolesLayer = { reviewer: { agent: "claude-code" } };
  assert.deepEqual(owedReviews(facts({ agent: "claude-code", projectRoles: seat })), [{ kind: "unmoved", pr, why }]);
  assert.deepEqual(owedReviews(facts({ agent: "claude-code", roles: seat, projectRoles: {} })), [{ kind: "unmoved", pr, why }], "the install's seat, which the project leaves");
  assert.deepEqual(owedReviews(facts({ agent: "claude-code", roles: { reviewer: { agent: "nexus" } }, projectRoles: seat })), [{ kind: "unmoved", pr, why }], "the project's seat over the install's");
  assert.deepEqual(owedReviews(facts({ agent: "claude-code", projectRoles: seat, secrets: claudeToken })), [{ kind: "due", pr }], "a Claude token lets it start");
});

test("Codex and Antigravity builders are owed a due review exactly when reviewerFor returns a seat", () => {
  assert.deepEqual(owedReviews(facts({ agent: "codex" })), [{
    kind: "unmoved",
    pr,
    why: "no review of it can start: its builder runs codex, and its project grants no Claude token for a reviewer on another model. Grant CLAUDE_CODE_OAUTH_TOKEN for api.anthropic.com to the project (`nexus project edit`)",
  }], "pins refusal text for a non-nexus openai-family builder without a Claude token");
  const cases: { label: string; agent: Agent; secrets?: SecretGrant[]; roles?: RolesLayer; projectRoles?: RolesLayer }[] = [
    { label: "codex builder, default other-family, no Claude token (same openai family as nexus)", agent: "codex" },
    { label: "codex builder, default other-family, with Claude token", agent: "codex", secrets: claudeToken },
    { label: "codex builder, explicit nexus reviewer, no Claude token", agent: "codex", projectRoles: { reviewer: { agent: "nexus" } } },
    { label: "codex builder, explicit antigravity reviewer with model", agent: "codex", projectRoles: { reviewer: { agent: "antigravity", model: "gemini-4-neon" } } },
    { label: "codex builder, explicit antigravity reviewer without model", agent: "codex", projectRoles: { reviewer: { agent: "antigravity" } } },
    { label: "antigravity builder, default other-family, no Claude token (google != openai, picks nexus)", agent: "antigravity" },
    { label: "antigravity builder, default other-family, with Claude token", agent: "antigravity", secrets: claudeToken },
    { label: "antigravity builder, explicit codex reviewer with model", agent: "antigravity", roles: { reviewer: { agent: "codex", model: "gpt-6-astra" } } },
    { label: "antigravity builder, explicit claude-code reviewer without token", agent: "antigravity", projectRoles: { reviewer: { agent: "claude-code" } } },
    { label: "antigravity builder, explicit claude-code reviewer with token", agent: "antigravity", projectRoles: { reviewer: { agent: "claude-code" } }, secrets: claudeToken },
  ];
  for (const c of cases) {
    const resolved = reviewerFor({ agent: c.agent, model: "gpt-6-astra" }, c.secrets ?? [], "gpt-6-astra", soloPolicy, [c.roles, c.projectRoles]);
    const owed = owedReviews(facts({ agent: c.agent, secrets: c.secrets, roles: c.roles, projectRoles: c.projectRoles }));
    assert.equal(owed.length, 1, c.label);
    if ("why" in resolved) {
      assert.equal(owed[0]!.kind, "unmoved", `${c.label}: expected unmoved when reviewerFor refuses (${resolved.why})`);
    } else {
      assert.deepEqual(owed, [{ kind: "due", pr }], `${c.label}: expected due when reviewerFor returns ${resolved.agent}`);
    }
  }
});

test("custom control.json harnesses agree across registry attention, pipeline stage, owedOf, and reviewLoop start", async (t) => {
  const custom = { mypi: customWorker };
  const definitions = withBuiltIns(custom);
  const node = "node-1" as NodeName;
  const self = "nSELF" as TailnetNodeId;
  const setup = (projectRoles?: RolesLayer, builderHarness?: string) => {
    const registry = openRegistry(":memory:", () => 1_000, undefined, undefined, custom);
    t.after(() => registry.close());
    registry.nodes.upsertNode({ name: node, tailnetHost: "node.ts.net", tailnetNodeId: self });
    registry.projects.createProject({
      id: "acme" as ProjectId, repoUrl: "https://github.com/acme/repo.git", defaultBranch: "main", defaultNode: node,
      resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 }, allowedHosts: [], secrets: [], logins: [], preSetup: null,
      autoReview: { mode: "review", enabledBy: "nLAPTOP" }, ...projectRoles && { roles: projectRoles },
    });
    const thread = testThread({ id: "th-builder" as ThreadId, title: "builder", project: "acme" as ProjectId, conversationId: builderHarness === undefined ? "1" : null, createdAt: 1, lastHumanActivityAt: 1 });
    const pylon = testPylon(thread, { node, boot: { repo: { kind: "clone", url: "https://github.com/acme/repo.git", checkout: { branch: "feature", commit: "origin/feature" } }, dotfiles: { repo: "https://github.com/acme/repo.git", ref: "main" } }, liveHash: "hash" });
    registry.threads.createThread(thread, pylon, builderHarness === undefined ? {} : { worker: { prompt: "fix it", harness: builderHarness } });
    const watched = testPr({ repo: "acme/repo", number: 7, title: "Custom harness PR" });
    registry.prWatches.savePrWatch(thread.id, { links: [{ pr: watched, seen: [], failed: false }], commentWakes: 0, pending: null, error: null });
    const loop = reviewLoop({
      registry, harnessModel: "gpt-6-astra", policy: installPolicy(solo),
      github: {
        find: async () => [7],
        poll: async () => ({ pr: watched, detail: { head: "a".repeat(40), branch: "feature", base: "main", body: "desc", mergeCommit: null }, failures: [], comments: [] }),
        files: async () => [],
        change: async () => [],
        has: async () => false,
        behind: async () => false,
        label: async () => ({ kind: "labelled" }),
      },
      inbox: async () => "delivered",
      agentState: async () => ({ replies: [], mayAnswer: true, over: null, ended: null, failure: null }),
      brief: async () => null,
      personWrote: async () => false,
      runs: () => ({ checks: { start: async () => ({ refused: "none", room: false }), step: () => ({ kind: "waiting" }), result: () => null, discard: () => {} }, live: { start: async () => ({ refused: "none", room: false }), step: () => ({ kind: "waiting" }), result: () => null, discard: () => {} } }),
      startThread: async () => { throw new Error("not expected to boot"); },
      release: { self, repo: "ramtinJ95/nexus", branch: "main" },
      lands: null,
      wake: () => {},
      log: () => {},
      now: () => 1_000,
    });
    t.after(() => loop.close());
    return { registry, thread: registry.threads.thread(thread.id)!, watched, loop };
  };

  // Case 1: custom builder harness (`mypi`, google family) with default other-family reviewer -> nexus (due everywhere).
  const customBuilder = setup(undefined, "mypi");
  assert.deepEqual(owedOf(customBuilder.registry, customBuilder.thread), [{ kind: "due", pr: customBuilder.watched }]);
  assert.deepEqual(customBuilder.registry.threads.needs(customBuilder.thread), [], "registry owing sees no unreviewed need");
  assert.equal(threadStage(customBuilder.registry, customBuilder.thread.id, 1_000).phase.kind, "reviewing", "pipeline stage sees PR waiting for due review");
  assert.deepEqual(reviewerFor({ agent: "mypi", model: "mypi's default model" }, [], "gpt-6-astra", soloPolicy, [], definitions), { agent: "nexus", model: "gpt-6-astra" });
  const started1 = await customBuilder.loop.start(customBuilder.thread.id, { land: null });
  assert.equal(started1.reviewerKind, "harness");

  // Case 2: harness builder with custom reviewer seat naming `mypi` + explicit model -> mypi (due everywhere).
  const customReviewer = setup({ reviewer: { agent: "mypi", model: "mypi-1" } });
  assert.deepEqual(owedOf(customReviewer.registry, customReviewer.thread), [{ kind: "due", pr: customReviewer.watched }]);
  assert.deepEqual(customReviewer.registry.threads.needs(customReviewer.thread), [], "registry owing accepts configured custom reviewer seat");
  assert.equal(threadStage(customReviewer.registry, customReviewer.thread.id, 1_000).phase.kind, "reviewing", "pipeline stage accepts configured custom reviewer seat");
  assert.deepEqual(reviewerFor({ agent: "nexus", model: "gpt-6-astra" }, [], "gpt-6-astra", soloPolicy, [{ reviewer: { agent: "mypi", model: "mypi-1" } }], definitions), { agent: "mypi", model: "mypi-1" });
  const started2 = await customReviewer.loop.start(customReviewer.thread.id, { land: null });
  assert.equal(started2.reviewerKind, "worker");
  assert.equal(started2.reviewerHarness, "mypi");
  assert.equal(started2.models.reviewer, "mypi-1");

  // Case 3: custom reviewer seat omitting model -> unmoved in registry attention, pipeline stage, owedOf, and refused at start.
  const noModel = setup({ reviewer: { agent: "mypi" } });
  const owed3 = owedOf(noModel.registry, noModel.thread);
  assert.equal(owed3[0]?.kind, "unmoved");
  assert.equal(noModel.registry.threads.needs(noModel.thread)[0]?.kind, "unreviewed");
  assert.equal(threadStage(noModel.registry, noModel.thread.id, 1_000).phase.kind, "held");
  await assert.rejects(() => noModel.loop.start(noModel.thread.id, { land: null }), /knows no default model of mypi/);
});

test("on a shared install, a Codex or Claude builder with an open unreviewed PR in an autoReview project owes nothing and carries no unreviewed need", (t) => {
  const sharedPolicy = installPolicy(peopleOf({ "alice@example.com": "admin" }));
  assert.deepEqual(owedReviews(facts({ agent: "codex", policy: sharedPolicy })), [], "Codex builder owes nothing on a shared install");
  assert.deepEqual(owedReviews(facts({ agent: "claude-code", policy: sharedPolicy })), [], "Claude builder owes nothing on a shared install");

  const node = "node-1" as NodeName;
  const self = "nSELF" as TailnetNodeId;
  for (const harness of ["codex", "claude-code"] as const) {
    const registry = openRegistry(":memory:", () => 1_000, undefined, undefined, undefined, sharedPolicy);
    t.after(() => registry.close());
    registry.nodes.upsertNode({ name: node, tailnetHost: "node.ts.net", tailnetNodeId: self });
    registry.projects.createProject({
      id: "acme" as ProjectId, repoUrl: "https://github.com/acme/repo.git", defaultBranch: "main", defaultNode: node,
      resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 }, allowedHosts: [], secrets: [], logins: [], preSetup: null,
      autoReview: { mode: "review", enabledBy: "nLAPTOP" },
    });
    const thread = testThread({ id: `th-${harness}` as ThreadId, title: harness, project: "acme" as ProjectId, conversationId: null, createdAt: 1, lastHumanActivityAt: 1 });
    const pylon = testPylon(thread, { node, boot: { repo: { kind: "clone", url: "https://github.com/acme/repo.git", checkout: { branch: "feature", commit: "origin/feature" } }, dotfiles: { repo: "https://github.com/acme/repo.git", ref: "main" } }, liveHash: "hash" });
    registry.threads.createThread(thread, pylon, { worker: { prompt: "fix it", harness } });
    const watched = testPr({ repo: "acme/repo", number: 7, title: `${harness} PR` });
    registry.prWatches.savePrWatch(thread.id, { links: [{ pr: watched, seen: [], failed: false }], commentWakes: 0, pending: null, error: null });
    const stored = registry.threads.thread(thread.id)!;
    assert.deepEqual(owedOf(registry, stored), [], `${harness}: owedOf returns [] on a shared install`);
    assert.deepEqual(registry.threads.needs(stored), [], `${harness}: registry carries no unreviewed need on a shared install`);
  }
});
