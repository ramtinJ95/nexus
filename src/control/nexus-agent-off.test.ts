/**
 * With no model login the control plane runs with its Nexus agent off. Each feature that needs the agent, or the ChatGPT
 * token of its login, refuses at the place the person asked, with the reason, and Claude Code works as before.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { image, node, project, seedApi, testApi } from "../test-support/api-kit.ts";
import { runningPylon, testObservation } from "../test-support/kit.ts";
import { agentOff } from "./harness-policy.ts";
import type { HarnessHost } from "./harness/host.ts";
import type { PylonId } from "../foundation/ids.ts";

/** The fixture's project without its chatgpt login, which needs the ChatGPT token the agent-off control plane lacks. */
const claudeOnly = { ...project, logins: [] };
const off = "The control plane has no openai login, so the Nexus agent is off and pylons get no ChatGPT token. Stop the control plane, sign it in with node src/control/login.ts as nexus-control, and start it again";

test("with the Nexus agent off, a queued start and a pipeline item on it are refused when they are added, and a Claude worker's are not", async (t) => {
  const s = await testApi(t, { queue: true, nexusAgentOff: off });
  await seedApi(s, claudeOnly);
  assert.equal((await s.call("PATCH", "/v1/projects/acme", { pipeline: { autoStart: false } })).status, 200);
  const started = await s.call("POST", "/v1/threads", { project: "acme", title: "first", claude: "fix it" });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  for (const [what, path, body] of [
    ["a queued message brief", "/v1/threads", { project: "acme", message: "Say hello", after: [started.body.id] }],
    ["a pipeline item with a message brief", "/v1/items", { project: "acme", message: "Say hello" }],
  ] as const) {
    const refused = await s.call("POST", path, body);
    assert.deepEqual([refused.status, refused.body.code, refused.body.error], [409, "no-login", `A start must name a pylon agent, and a message brief is the Nexus agent's first message. ${off}`], what);
  }
  assert.deepEqual(s.registry.queue.queuedThreads(), [], "nothing was queued");
  assert.deepEqual(s.registry.pipeline.items(), [], "no item was added");
  assert.equal((await s.call("POST", "/v1/threads", { project: "acme", claude: "fix it next", after: [started.body.id] })).status, 201, "a queued Claude worker is taken");
  assert.equal((await s.call("POST", "/v1/items", { project: "acme", claude: "fix it later" })).status, 201, "a Claude worker item is taken");
});

test("with the Nexus agent off, pi and Codex sessions, which sign in with its ChatGPT token, are refused with the reason, and Claude Code opens", async (t) => {
  const s = await testApi(t, { nexusAgentOff: off });
  await seedApi(s, claudeOnly);
  const started = await s.call("POST", "/v1/threads", { project: "acme", title: "work", claude: "fix it" });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const pylonId = started.body.pylonId as PylonId;
  s.registry.threads.ingested(testObservation(node, { pylons: [runningPylon(pylonId, { liveHash: s.registry.threads.pylon(pylonId)!.liveHash, bootedFrom: { image: image.id, checkpoint: null } })] }), []);
  const open = (harness: string) => s.call("POST", `/v1/threads/${started.body.id}/sessions`, { harness });
  for (const [harness, label] of [["pi", "pi"], ["codex", "Codex"]] as const) {
    const refused = await open(harness);
    assert.deepEqual([refused.status, refused.body.code, refused.body.error], [409, "no-login", `${label} signs in with the control plane's ChatGPT token, so no ${harness} session opens. ${off}`], harness);
  }
  assert.equal((await open("claude-code")).status, 201);
  assert.deepEqual(s.commands.filter(([, c]) => c.kind === "open-session").map(([, c]) => c.kind === "open-session" ? c.harness : null), ["claude-code"], "no refused session reached the probe");
});

test("with the Nexus agent off, a Claude worker in a project that grants the chatgpt login is refused, since its pylon would wait for the token", async (t) => {
  const s = await testApi(t, { nexusAgentOff: off });
  await seedApi(s, project);
  const refused = await s.call("POST", "/v1/threads", { project: "acme", title: "work", claude: "fix it" });
  assert.deepEqual([refused.status, refused.body.code, refused.body.error], [409, "no-login", `Project acme grants its pylons the chatgpt login, the control plane's ChatGPT token, so its pylons cannot boot. ${off}`]);
  assert.equal((await s.call("PATCH", "/v1/projects/acme", { logins: [] })).status, 200);
  assert.equal((await s.call("POST", "/v1/threads", { project: "acme", title: "work", claude: "fix it" })).status, 201, "without the login it starts");
});

test("with the Nexus agent off, the harness refuses each turn of a thread's conversation with the reason, and reads as before", async () => {
  const calls: string[] = [];
  const record = (method: string) => async () => { calls.push(method); return undefined as never; };
  const host = Object.fromEntries(["startThread", "send", "retry", "latestTurn", "watch", "abort", "usage", "deleteThread", "startJudgment", "sendJudgment", "judgmentReplies", "abortJudgment", "close"].map((m) => [m, record(m)])) as unknown as HarnessHost;
  const harness = agentOff(host, off);
  for (const [what, turn] of [
    ["A thread on the Nexus agent cannot start", () => harness.startThread({ threadId: "th-a", pylonId: "pylon-th-a" as PylonId })],
    ["The Nexus agent takes no message", () => harness.send("th-a", "hello", "m-1", "followUp")],
    ["A harness retry runs the Nexus agent, so it cannot run", () => harness.retry("th-a")],
  ] as const) {
    await assert.rejects(turn(), { kind: "conflict", code: "no-login", message: `${what}. ${off}` });
  }
  await harness.latestTurn("th-a");
  await harness.abort("th-a");
  assert.deepEqual(calls, ["latestTurn", "abort"], "only the reads and the abort reach the harness");
});
