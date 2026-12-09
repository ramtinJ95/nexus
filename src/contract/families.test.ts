import { test } from "node:test";
import assert from "node:assert/strict";
import { callOf } from "./route.ts";
import { nodeRoutes, usageRoutes } from "./reports.ts";
import { itemRoutes } from "./projects.ts";
import { questionRoutes } from "./reviews.ts";
import { systemRoutes } from "./system.ts";
import { execPath, execRoute } from "./attach.ts";

test("each query is the one the CLI and the dashboard built by hand", () => {
  assert.equal(callOf(usageRoutes.report, { query: { since: "7d" } }).path, "/v1/usage?since=7d");
  assert.equal(callOf(usageRoutes.report, { query: { since: "2026-10-01", project: "nexus", by: "model,day" } }).path, `/v1/usage?${new URLSearchParams({ since: "2026-10-01", project: "nexus", by: "model,day" })}`);
  assert.equal(callOf(nodeRoutes.metrics, { node: "rj-firebat", query: { from: 1000, to: 2000 } }).path, "/v1/nodes/rj-firebat/metrics?from=1000&to=2000");
  assert.equal(callOf(itemRoutes.list, { query: {} }).path, "/v1/items");
  assert.equal(callOf(itemRoutes.list, { query: { project: "nexus" } }).path, "/v1/items?project=nexus");
  assert.deepEqual(itemRoutes.list.query!.decode(new URLSearchParams("project=nexus")), { project: "nexus" });
  assert.deepEqual(itemRoutes.list.query!.decode(new URLSearchParams("")), {});
  for (const query of [{ cancelled: false as const }, { project: "nexus", cancelled: false as const }]) {
    const { path } = callOf(itemRoutes.list, { query });
    assert.deepEqual(itemRoutes.list.query!.decode(new URL(path, "http://nexus").searchParams), query, path);
  }
  assert.deepEqual(itemRoutes.list.query!.decode(new URLSearchParams("cancelled=true")), {});
  assert.equal(callOf(questionRoutes.answer, { question: "q/1", body: { option: "Land" } }).path, "/v1/questions/q%2F1/answer");
  assert.equal(callOf(systemRoutes.health, {}).path, "/v1/health");
  assert.equal(callOf(systemRoutes.whoami, {}).path, "/v1/whoami");
  assert.equal(callOf(systemRoutes.join, { body: { token: "t", deployKey: "0".repeat(64) } }).path, "/v1/join");
  assert.equal(execPath("th 1/x", "echo a&b=c"), "/v1/threads/th%201%2Fx/exec?line=echo%20a%26b%3Dc");
  assert.equal(execRoute.exec("/v1/threads/th-1/exec")?.[1], "th-1");
  assert.equal(execRoute.exec("/v1/threads/th-1/exec/extra"), null);
});
