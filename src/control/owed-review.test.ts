import { test } from "node:test";
import assert from "node:assert/strict";
import { testPr } from "../test-support/registry-kit.ts";
import type { Agent, RolesLayer } from "../protocol/roles.ts";
import type { SecretGrant } from "../protocol/secret-grants.ts";
import { soloPolicy } from "./install-policy.ts";
import { owedReviews, type OwedFacts } from "./owed-review.ts";
import { reviewerFor } from "./review-seats.ts";

const pr = testPr();
const claudeToken: SecretGrant[] = [{ name: "CLAUDE_CODE_OAUTH_TOKEN", hosts: ["api.anthropic.com"] }];

/** An active harness builder's one open pull request, in a project that reviews on its own and grants no secrets. */
const facts = (over: { roles?: RolesLayer | undefined; projectRoles?: RolesLayer | undefined; agent?: Agent | undefined; secrets?: SecretGrant[] | undefined } = {}): OwedFacts => ({
  status: "active", serves: false, agent: over.agent ?? "nexus", roles: over.roles,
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
