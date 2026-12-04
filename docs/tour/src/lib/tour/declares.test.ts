import assert from "node:assert/strict";
import { test } from "node:test";

import { declaredOn } from "./declares.ts";

const script = [
  'import { startProbe } from "./server.ts";',
  "export async function runJob(job: Job) {",
  "  return startProbe(job);",
  "}",
  "export const planServe = (plan: Plan) => plan;",
  "export type Plan = { port: number };",
  "class Registry {",
  "  async openThread(id: string): Promise<Thread> {",
  "  }",
  "}",
  "const routes = {",
  "  wake: async (request) => request,",
  "};"
].join("\n");

test("a function, a variable, a type, a class and a method are found on their lines", () => {
  assert.equal(declaredOn("a.ts", script, "runJob"), 2);
  assert.equal(declaredOn("a.ts", script, "planServe"), 5);
  assert.equal(declaredOn("a.ts", script, "Plan"), 6);
  assert.equal(declaredOn("a.ts", script, "Registry"), 7);
  assert.equal(declaredOn("a.ts", script, "openThread"), 8);
  assert.equal(declaredOn("a.ts", script, "wake"), 12);
});

test("a file that only imports or calls a name does not declare it", () => {
  assert.equal(declaredOn("a.ts", script, "startProbe"), 0);
  assert.equal(declaredOn("a.ts", script, "request"), 0);
});

test("a comparison, an assignment of a value and a property that holds one are not declarations", () => {
  assert.equal(declaredOn("a.ts", "const ok = check(x, startProbe === y);", "startProbe"), 0);
  assert.equal(declaredOn("a.ts", "startProbe = (await load()).probe;", "startProbe"), 0);
  assert.equal(declaredOn("a.ts", "  startProbe: (deps.x ?? y),", "startProbe"), 0);
  assert.equal(declaredOn("a.ts", "const a = 1, startProbe = 2;", "startProbe"), 1);
  assert.equal(declaredOn("a.ts", "  startProbe: async (job: Job): Promise<void> => {", "startProbe"), 1);
});

test("a name is not found inside a longer one", () => {
  assert.equal(declaredOn("a.ts", "export function runJobs() {}", "runJob"), 0);
});

test("Python and shell declare names their own way", () => {
  assert.equal(declaredOn("a.py", "import os\n\nasync def serve(port):\n    pass\n", "serve"), 3);
  assert.equal(declaredOn("a.py", "serve(1)\n", "serve"), 0);
  assert.equal(declaredOn("a.sh", "#!/bin/sh\ninstalled() {\n  true\n}\n", "installed"), 2);
});

test("a kind of file the build cannot read names in answers null", () => {
  assert.equal(declaredOn("a.md", "# runJob", "runJob"), null);
});
