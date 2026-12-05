import { test } from "node:test";
import assert from "node:assert/strict";
import { testPr } from "../test-support/registry-kit.ts";
import type { RolesLayer } from "../protocol/roles.ts";
import type { SecretGrant } from "../protocol/secret-grants.ts";
import { owedReviews, type OwedFacts } from "./owed-review.ts";

const pr = testPr();
const claudeToken: SecretGrant[] = [{ name: "CLAUDE_CODE_OAUTH_TOKEN", hosts: ["api.anthropic.com"] }];

/** An active harness builder's one open pull request, in a project that reviews on its own and grants no secrets. */
const facts = (over: { roles?: RolesLayer; projectRoles?: RolesLayer; claude?: boolean; secrets?: SecretGrant[] } = {}): OwedFacts => ({
  status: "active", serves: false, claude: over.claude ?? false, roles: over.roles,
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
  assert.deepEqual(owedReviews(facts({ claude: true, projectRoles: seat })), [{ kind: "unmoved", pr, why }]);
  assert.deepEqual(owedReviews(facts({ claude: true, roles: seat, projectRoles: {} })), [{ kind: "unmoved", pr, why }], "the install's seat, which the project leaves");
  assert.deepEqual(owedReviews(facts({ claude: true, roles: { reviewer: { agent: "nexus" } }, projectRoles: seat })), [{ kind: "unmoved", pr, why }], "the project's seat over the install's");
  assert.deepEqual(owedReviews(facts({ claude: true, projectRoles: seat, secrets: claudeToken })), [{ kind: "due", pr }], "a Claude token lets it start");
});
