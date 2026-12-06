import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { defaultClaudeModel, defaultHarnessModel } from "./models.ts";
import { familyIn, resolveRoles, sharedRoles, soloRoles, type Agent, type ResolvedSeat, type RolesLayer, type Runnable } from "./roles.ts";
import { harnesses, withBuiltIns } from "./harnesses.ts";

/** One row of the launch-plan snapshot: what the start did, and whom its review started. */
interface Recorded {
  start: { body: { claude?: string }; status: number; agent?: "harness" | "claude" };
  reviewer?: { kind: "harness" | "worker"; model: string } | { refused: string } | null;
  secondReviewer?: { kind: "worker"; model: string } | { kind: "none"; why: string } | null;
}

const agentOf = { harness: "nexus", claude: "claude-code", worker: "claude-code" } as const satisfies Record<string, Agent>;
const seen = (seat: ResolvedSeat | null) => seat === null ? null : "why" in seat ? "refused" : `${seat.agent} on ${seat.model}`;

test("the default seats resolve to what trunk launched for each start of R0's matrix", async () => {
  const snapshot = JSON.parse(await readFile(new URL("../control/launch-plan.snapshot.json", import.meta.url), "utf8")) as Record<string, Recorded>;
  const rows = Object.entries(snapshot);
  assert.equal(rows.length, 37);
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

const runs: Runnable = { nexus: { model: "gpt-6-astra" }, "claude-code": { model: defaultClaudeModel } };
const sonnet: RolesLayer = { reviewer: { agent: "claude-code", model: "claude-sonnet-5-5" } };

test("the install's seats win over its mode's, the project's win over the install's, and a seat no layer names stays", () => {
  const claude = { agent: "claude-code" } as const;
  assert.deepEqual(resolveRoles(soloRoles, runs, claude, [sonnet]).reviewer, { agent: "claude-code", model: "claude-sonnet-5-5" });
  assert.deepEqual(resolveRoles(soloRoles, runs, claude, [sonnet, { reviewer: { agent: "nexus" } }]).reviewer, { agent: "nexus", model: "gpt-6-astra" });
  assert.deepEqual(resolveRoles(soloRoles, runs, claude, [sonnet, undefined]).reviewer, { agent: "claude-code", model: "claude-sonnet-5-5" }, "a project with no seats keeps the install's");
  assert.deepEqual(resolveRoles(soloRoles, runs, claude, [sonnet, {}]).secondReviewer, { agent: "claude-code", model: defaultClaudeModel, effort: "high" });
  assert.deepEqual(resolveRoles(sharedRoles, runs, undefined, [{ secondReviewer: { agent: "claude-code", model: "claude-sonnet-5-5" } }]).secondReviewer, { agent: "claude-code", model: "claude-sonnet-5-5" });
});

test("a project's reviewer seat may name the builder's own family", () => {
  assert.deepEqual(resolveRoles(soloRoles, runs, { agent: "claude-code" }, [undefined, { reviewer: { agent: "claude-code" } }]).reviewer, { agent: "claude-code", model: defaultClaudeModel });
  assert.deepEqual(resolveRoles(soloRoles, runs, { agent: "nexus" }, [undefined, { reviewer: { agent: "nexus" } }]).reviewer, { agent: "nexus", model: "gpt-6-astra" });
});

test("a reviewer seat whose agent cannot run says why, and so does a second seat", () => {
  const noClaude: Runnable = { ...runs, "claude-code": { why: "no Claude token" } };
  assert.deepEqual(resolveRoles(soloRoles, noClaude, { agent: "nexus" }, [sonnet]).reviewer, { why: "no Claude token" });
  assert.deepEqual(resolveRoles(soloRoles, noClaude, undefined, [undefined, { secondReviewer: { agent: "claude-code", model: "claude-sonnet-5-5" } }]).secondReviewer, { why: "no Claude token" });
});

test("a layer's null second seat seats no second reviewer, and a higher layer can seat one again", () => {
  assert.equal(resolveRoles(soloRoles, runs, undefined, [{ secondReviewer: null }]).secondReviewer, null);
  assert.deepEqual(resolveRoles(soloRoles, runs, undefined, [{ secondReviewer: null }, { secondReviewer: { agent: "claude-code" } }]).secondReviewer, { agent: "claude-code", model: defaultClaudeModel });
});

test("each seat says where it came from: the default, control.json, the project, or the start that named the builder", () => {
  assert.deepEqual(resolveRoles(soloRoles, runs).from, { builder: "default", reviewer: "default", secondReviewer: "default" });
  assert.deepEqual(resolveRoles(soloRoles, runs, { agent: "claude-code" }, [sonnet, undefined]).from, { builder: "start", reviewer: "control.json", secondReviewer: "default" });
  assert.deepEqual(resolveRoles(soloRoles, runs, undefined, [sonnet, { reviewer: { agent: "nexus" }, secondReviewer: null }]).from, { builder: "default", reviewer: "project", secondReviewer: "project" });
  assert.deepEqual(resolveRoles(soloRoles, runs, undefined, [{ secondReviewer: null }, {}]).from.secondReviewer, "control.json", "a null seat is a seat its layer named");
});

test("other-family compares the definitions' model families: a builder of Claude's family, one of another, and one that names none", () => {
  const families = familyIn(withBuiltIns({
    "as-claude": { ...harnesses.shell, label: "As Claude", models: { family: "anthropic" } },
    "as-gpt": { ...harnesses.shell, label: "As GPT", models: { family: "openai" } },
    gemini: { ...harnesses.shell, label: "Gemini", models: { family: "google" } },
    unnamed: { ...harnesses.shell, label: "Unnamed" },
  }));
  const reviewer = (agent: string, agents = runs) => resolveRoles(soloRoles, agents, { agent }, [], families).reviewer;
  assert.deepEqual(reviewer("as-claude"), { agent: "nexus", model: "gpt-6-astra", effort: "high" }, "a builder of Claude's family gets the Nexus agent");
  assert.deepEqual(reviewer("as-gpt"), { agent: "claude-code", model: defaultClaudeModel, effort: "high" }, "a builder of the Nexus agent's family gets Claude");
  assert.deepEqual(reviewer("gemini"), { agent: "nexus", model: "gpt-6-astra", effort: "high" }, "a builder of a third family gets the first that differs");
  assert.deepEqual(reviewer("gemini", { ...runs, nexus: { why: "shared" } }), { agent: "claude-code", model: defaultClaudeModel, effort: "high" }, "and the next that differs when the first cannot run");
  assert.deepEqual(reviewer("as-gpt", { ...runs, "claude-code": { why: "no Claude token" } }), { why: "no Claude token" }, "the builder's own family never stands in");
  assert.match((reviewer("unnamed") as { why: string }).why, /names no model family/);
  assert.deepEqual(resolveRoles(soloRoles, runs, { agent: "antigravity" }).reviewer, { agent: "nexus", model: "gpt-6-astra", effort: "high" }, "the built-in Antigravity runs Google's models");
});

test("a builder seat from control.json or the project names the start's builder, and the start that names one wins", () => {
  const fake = { builder: { agent: "fake", model: "m-1" } } as const satisfies RolesLayer;
  const agents: Runnable = { ...runs, fake: { model: undefined } };
  assert.deepEqual(resolveRoles(soloRoles, agents, undefined, [fake]).builder, { agent: "fake", model: "m-1" });
  assert.deepEqual(resolveRoles(soloRoles, agents, undefined, [fake]).from.builder, "control.json");
  assert.deepEqual(resolveRoles(soloRoles, agents, undefined, [undefined, fake]).from.builder, "project");
  assert.deepEqual(resolveRoles(soloRoles, agents, { agent: "nexus" }, [fake]).builder, { agent: "nexus", model: "gpt-6-astra" });
  assert.match((resolveRoles(soloRoles, agents, undefined, [{ builder: { agent: "fake" } }]).builder as { why: string }).why, /no model/, "an agent whose default Nexus does not know runs only on its seat's model");
  assert.match((resolveRoles(soloRoles, runs, undefined, [fake]).builder as { why: string }).why, /cannot run/, "an agent with no entry cannot run");
});
