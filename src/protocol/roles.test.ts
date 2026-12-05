import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { defaultClaudeModel, defaultHarnessModel } from "./models.ts";
import { resolveRoles, sharedRoles, soloRoles, type Agent, type ResolvedSeat, type Runnable } from "./roles.ts";

/** One row of the launch-plan snapshot: what the start did, and whom its review started. */
interface Recorded {
  start: { body: { claude?: string }; status: number; agent?: "harness" | "claude" };
  reviewer?: { kind: "harness" | "claude"; model: string } | { refused: string } | null;
  secondReviewer?: { kind: "claude"; model: string } | { kind: "none"; why: string } | null;
}

const agentOf = { harness: "nexus", claude: "claude-code" } as const satisfies Record<string, Agent>;
const seen = (seat: ResolvedSeat | null) => seat === null ? null : "why" in seat ? "refused" : `${seat.agent} on ${seat.model}`;

test("the default seats resolve to what trunk launched for each start of R0's matrix", async () => {
  const snapshot = JSON.parse(await readFile(new URL("../control/launch-plan.snapshot.json", import.meta.url), "utf8")) as Record<string, Recorded>;
  const rows = Object.entries(snapshot);
  assert.equal(rows.length, 36);
  for (const [label, row] of rows) {
    const facts = label.split(", ");
    const shared = facts.includes("shared");
    const grant = facts.includes("claude grant");
    const nexus = shared ? { why: "shared" } : { model: defaultHarnessModel.modelId };
    const claude = grant ? { model: defaultClaudeModel } : { why: "no Claude login" };
    const roles = shared ? sharedRoles : soloRoles;
    const requested = row.start.body.claude === undefined ? undefined : { agent: "claude-code" as const };
    const reviewable: Runnable = { nexus, "claude-code": claude };
    const startable: Runnable = { nexus, "claude-code": shared ? claude : { model: defaultClaudeModel } };
    const seats = resolveRoles(roles, reviewable, requested);
    const started = resolveRoles(roles, startable, requested);

    assert.equal(seen(started.builder), row.start.status === 201 ? `${agentOf[row.start.agent!]} on ${row.start.agent === "claude" ? defaultClaudeModel : defaultHarnessModel.modelId}` : "refused", `${label}: builder`);
    if (row.reviewer != null) {
      assert.equal(seen(seats.reviewer), "refused" in row.reviewer ? "refused" : `${agentOf[row.reviewer.kind]} on ${row.reviewer.model}`, `${label}: reviewer`);
    }
    if (facts.includes("second review") && row.reviewer != null && !("refused" in row.reviewer)) {
      const second = row.secondReviewer!;
      assert.equal(seen(seats.secondReviewer), second === null ? null : second.kind === "none" ? "refused" : `claude-code on ${second.model}`, `${label}: second reviewer`);
    }
  }
});

test("each reviewer runs at high effort, and a seat's own model wins over its agent's", () => {
  const agents: Runnable = { nexus: { model: "gpt-6-astra" }, "claude-code": { model: "claude-sonnet-5-5" } };
  assert.deepEqual(resolveRoles(soloRoles, agents).secondReviewer, { agent: "claude-code", model: defaultClaudeModel, effort: "high" });
  assert.deepEqual(resolveRoles(soloRoles, agents).reviewer, { agent: "claude-code", model: "claude-sonnet-5-5", effort: "high" });
  assert.deepEqual(resolveRoles(soloRoles, agents, { agent: "claude-code" }).reviewer, { agent: "nexus", model: "gpt-6-astra", effort: "high" });
});

test("a reviewer of the other family that cannot run says why, and the builder's own family never stands in", () => {
  const agents: Runnable = { nexus: { model: "gpt-6-astra" }, "claude-code": { why: "no Claude token" } };
  assert.deepEqual(resolveRoles(soloRoles, agents).reviewer, { why: "no Claude token" });
});
