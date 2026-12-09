import { test } from "node:test";
import assert from "node:assert/strict";
import { DeployDraining, turnGate } from "./drain.ts";
import { gateTurns, turnStarting } from "./harness-policy.ts";
import type { HarnessHost } from "./harness/host.ts";

test("a draining gate refuses exactly the five methods that start a turn, and passes the rest through", async () => {
  assert.deepEqual(turnStarting, ["startThread", "send", "retry", "startJudgment", "sendJudgment"]);
  const called: string[] = [];
  const methods = ["startThread", "send", "latestTurn", "abort", "retry", "watch", "deleteThread", "usage", "startJudgment", "sendJudgment", "judgmentReplies", "abortJudgment", "close"] as const;
  const raw = Object.fromEntries(methods.map((m) => [m, async (...args: unknown[]) => { called.push(`${m}(${args.join(",")})`); return m; }])) as unknown as HarnessHost;
  let draining = false;
  const harness = gateTurns(raw, turnGate(() => draining));
  assert.equal(await harness.send("t1", "hi", "r1", "followUp"), "send");
  draining = true;
  const refused: (typeof methods)[number][] = [];
  for (const m of methods) {
    const call = (harness[m] as (...args: unknown[]) => Promise<unknown>)("x");
    if (await call.then(() => false, (err: unknown) => err instanceof DeployDraining)) refused.push(m);
  }
  assert.deepEqual(called, ["send(t1,hi,r1,followUp)", ...methods.filter((m) => !refused.includes(m)).map((m) => `${m}(x)`)]);
  assert.deepEqual(refused, [...turnStarting]);
});
