import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fenceMs, fenceText } from "../../contract/handback.ts";
import type { CommandResult, PylonCommand } from "../../protocol/commands.ts";
import type { SessionRow } from "../reconcile.ts";
import { stoppedPylon, testObservation, until } from "../../test-support/kit.ts";
import { claudeSession, node, observeRunning, sent, withClaude, withThread } from "../../test-support/api-kit.ts";
import { workerAt } from "../../test-support/registry-kit.ts";
import { workerHandback } from "../handback.ts";

const terminal: SessionRow = { id: "t1", state: "running", terminal: "t1", harness: "claude-code", harnessSessionId: claudeSession, status: "working", title: "Claude worker", message: null };

/** A Claude worker thread whose probe answers each command a handback's stop and cancel send. */
async function claudeWorker(t: import("node:test").TestContext) {
  const s = await withClaude(t);
  const route = `/v1/threads/${s.thread.id}/handback`;
  /** Records the sessions the probe's next snapshot lists. */
  const observe = (sessions: SessionRow[]) => s.registry.threads.apply({ record: "sessions", pylonId: s.thread.pylonId, sessions });
  let swept = ["0\n"];
  const answer = async (command: PylonCommand): Promise<CommandResult> => {
    switch (command.kind) {
      case "interrupt-worker": return { kind: "interrupt-worker", outcome: "interrupted" };
      case "close-session": return { kind: "close-session", outcome: "closed" };
      case "open-session": return { kind: "open-session", terminal: "t2" };
      case "exec": return { kind: "exec", exitCode: 0, output: swept.shift() ?? "0\n", truncated: false };
      default: return assert.fail(`unexpected ${command.kind}`);
    }
  };
  s.probeAnswers(answer);
  return {
    ...s, route, observe, answer,
    /** What the sweeps the next begins run print, one each. */
    sweeps(printed: string[]) { swept = printed; },
    begin: () => s.call("POST", route, { phase: "begin" }),
    kinds: () => s.commands.map(([, c]) => c.kind),
  };
}

test("a handback begins only for a worker whose launch answered, in a thread that is open, and its steps are checked", async (t) => {
  const s = await claudeWorker(t);
  const pending = (await s.call("POST", "/v1/threads", { project: "acme", title: "Later", claude: "fix it" })).body.id;
  const refusal = async (thread: string, body: unknown) => {
    const answer = await s.call("POST", `/v1/threads/${thread}/handback`, body);
    return [answer.status, answer.body.error];
  };
  assert.deepEqual(await refusal(pending, { phase: "begin" }), [409, `thread ${pending}'s worker has not launched yet, so it has no work to hand back yet`]);
  workerAt(s.registry, pending, "starting", { session: "s2" });
  assert.deepEqual(await refusal(pending, { phase: "begin" }), [409, `thread ${pending}'s worker has not launched yet, so it has no work to hand back yet`]);
  assert.equal(s.registry.threads.worker(pending)!.state, "starting");

  const harness = await withThread(t);
  const other = await harness.call("POST", `/v1/threads/${harness.thread.id}/handback`, { phase: "begin" });
  assert.deepEqual([other.status, other.body.error], [409, `thread ${harness.thread.id} has no Claude worker`]);

  for (const body of [{}, { phase: "end" }, { phase: "end", to: { host: "laptop", path: "work/acme" } }, { phase: "end", to: { host: "laptop", path: "/work/../acme" } }, { phase: "begin", to: { host: "laptop", path: "/work" } }, { phase: "pause" }]) {
    assert.equal((await s.call("POST", s.route, body)).status, 400, JSON.stringify(body));
  }
  assert.equal(s.commands.length, 0, "nothing reaches the pylon");

  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/archive`)).status, 200);
  const archived = await s.begin();
  assert.equal(archived.status, 409);
  assert.match(archived.body.error, /is archived/);
  assert.equal(s.registry.threads.worker(s.thread.id)!.state, "started");
});

test("a begin fences the worker for 30 minutes and renews it, counts as the person's activity, wakes the pylon, and the thread says until when", async (t) => {
  const s = await claudeWorker(t);
  s.woken.length = 0;
  const before = Date.now();
  const first = await s.begin();
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual([first.body.thread, first.body.stopped], [s.thread.id, true]);
  assert.ok(first.body.until >= before + fenceMs && first.body.until <= Date.now() + fenceMs);
  assert.deepEqual(s.woken, [node]);
  assert.ok(s.registry.threads.thread(s.thread.id)!.lastHumanActivityAt >= before);

  const detail = (await s.call("GET", `/v1/threads/${s.thread.id}`)).body;
  assert.deepEqual([detail.worker.state, detail.worker.handback], ["handing-back", { until: first.body.until }]);
  const page = (await s.raw(`/threads/${s.thread.id}`)).body.toString();
  assert.ok(page.includes(`Handing back until <time datetime="${new Date(first.body.until).toISOString()}" data-local>`), "the dashboard says it");
  assert.ok(page.includes(`</time>: ${fenceText}.`));

  await new Promise((resolve) => setTimeout(resolve, 5));
  const again = await s.begin();
  assert.ok(again.body.until > first.body.until, "a begin on a fenced worker renews its fence");
  assert.equal(s.registry.threads.worker(s.thread.id)!.handback!.until, again.body.until);
});

test("a begin stops the worker's session, and answers stopped only once a call of it found no terminal running it and no process it left", async (t) => {
  const s = await claudeWorker(t);
  s.observe([terminal, { ...terminal, id: "t9", terminal: "t9", harnessSessionId: "another", title: "Another" }]);
  s.sweeps(["2\n", "0\n"]);
  const first = await s.begin();
  assert.equal(first.body.stopped, false, "it closed a terminal running the session, and killed what the session left");
  const sweep = s.commands.find(([, c]) => c.kind === "exec")![1] as Extract<PylonCommand, { kind: "exec" }>;
  assert.deepEqual(s.commands.map(([, c]) => c), [
    { kind: "interrupt-worker", session: claudeSession },
    { kind: "close-session", terminal: "t1", session: { harness: "claude-code", harnessSessionId: claudeSession, title: "Claude worker" } },
    { kind: "exec", argv: ["sh", "-c", sweep.argv[2], "sweep", `CLAUDE_CODE_SESSION_ID=${claudeSession}`], cwd: "/", timeoutMs: 15_000 },
  ], "only the worker's own terminal is closed");

  s.commands.length = 0;
  const second = await s.begin();
  assert.equal(second.body.stopped, false, "the snapshot still lists the terminal, and the sweep killed something");
  s.observe([{ ...terminal, id: "t9", terminal: "t9", harnessSessionId: "another", title: "Another" }]);
  s.commands.length = 0;
  const third = await s.begin();
  assert.equal(third.body.stopped, true);
  assert.deepEqual(s.kinds(), ["interrupt-worker", "exec"]);

  s.sweeps(["sh: tr: not found\n"]);
  assert.equal((await s.begin()).body.stopped, false, "a sweep that cannot say what it killed stops nothing for sure");
  assert.match(s.logged.at(-1)!, /stopping its worker for a handback failed: its sweep of the session's processes exited 0: sh: tr: not found/);
  s.probeAnswers(async (command) => command.kind === "interrupt-worker" ? Promise.reject(new Error("probe unreachable")) : s.answer(command));
  assert.equal((await s.begin()).body.stopped, false);
  assert.match(s.logged.at(-1)!, /probe unreachable/);
});

test("the sweep a begin runs kills each process that carries the session in its environment, and no other", { skip: process.platform !== "linux" }, async (t) => {
  const s = await claudeWorker(t);
  const run = promisify(execFile);
  s.probeAnswers(async (command) => {
    if (command.kind !== "exec") return s.answer(command);
    const { stdout } = await run(command.argv[0]!, command.argv.slice(1), { cwd: command.cwd, timeout: command.timeoutMs });
    return { kind: "exec", exitCode: 0, output: stdout, truncated: false };
  });
  const background = (value: string) => {
    const child = spawn("sleep", ["300"], { detached: true, stdio: "ignore", env: { ...process.env, CLAUDE_CODE_SESSION_ID: value } });
    child.unref();
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
    return child;
  };
  const left = background(claudeSession);
  const kept = background(`${claudeSession}0`);
  assert.equal((await s.begin()).body.stopped, false, "it killed the process the session left");
  await until("the session's process is gone", () => left.signalCode === "SIGKILL");
  assert.equal((await s.begin()).body.stopped, true);
  assert.equal(kept.exitCode === null && kept.signalCode === null, true, "a process of another session is left running");
});

test("a begin waits for a message already on its way to the session, which is typed before the stop", async (t) => {
  const s = await claudeWorker(t);
  const atProbe = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let answered = false;
  let typedBeforeStop: boolean | undefined;
  s.probeAnswers(async (command) => {
    if (command.kind === "send-worker") {
      atProbe.resolve();
      await release.promise;
      answered = true;
      return sent("sent");
    }
    if (command.kind === "interrupt-worker") typedBeforeStop ??= answered;
    return s.answer(command);
  });
  const message = s.call("POST", `/v1/threads/${s.thread.id}/messages`, { text: "one more thing", requestId: "msg:1" });
  await atProbe.promise;
  const begun = s.begin();
  await until("the begin fenced the worker", () => s.registry.threads.worker(s.thread.id)!.state === "handing-back");
  const refused = await s.call("POST", `/v1/threads/${s.thread.id}/messages`, { text: "and another", requestId: "msg:2" });
  assert.deepEqual([refused.status, refused.body.code], [409, "handing-back"]);
  release.resolve();
  assert.equal((await message).status, 202);
  const answer = await begun;
  assert.equal(answer.body.stopped, true);
  assert.equal(typedBeforeStop, true, "the message was typed before the begin interrupted anything");
  assert.equal(s.registry.threads.workerMessage(s.thread.id, "msg:1")?.state, "sent");
  assert.deepEqual(s.kinds(), ["send-worker", "interrupt-worker", "exec"]);
});

test("a begin settles a message whose answer was lost by asking what became of it, and stops nothing for sure while it cannot", async (t) => {
  const s = await claudeWorker(t);
  s.registry.threads.setWorkerMessage(s.thread.id, "msg:lost", { state: "sending" }, { sender: "person", sha256: "0".repeat(64) });
  s.registry.threads.setWorkerMessage(s.thread.id, "msg:failed", { state: "sending" }, { sender: "person", sha256: "1".repeat(64) });
  let outcome = async (): Promise<CommandResult> => Promise.reject(Object.assign(new Error("the probe is restarting"), { code: "unavailable" }));
  s.probeAnswers(async (command) => command.kind !== "send-worker-outcome" ? s.answer(command)
    : command.requestId === "msg:failed" ? { kind: "send-worker-outcome", send: "failed" } : outcome());
  assert.equal((await s.begin()).body.stopped, false);
  assert.equal(s.registry.threads.workerMessage(s.thread.id, "msg:lost")?.state, "sending");
  assert.ok(!s.kinds().includes("interrupt-worker"), "nothing is stopped before every message is settled");

  outcome = async () => ({ kind: "send-worker-outcome", send: { outcome: "queued", terminal: "t1", resumed: false } });
  s.commands.length = 0;
  assert.equal((await s.begin()).body.stopped, true, "a send that failed partway types nothing more, so it is settled too");
  assert.deepEqual(s.registry.threads.workerMessage(s.thread.id, "msg:lost"), { state: "sent", result: { session: claudeSession, outcome: "queued", resumed: false } });
  assert.deepEqual(s.kinds(), ["send-worker-outcome", "send-worker-outcome", "interrupt-worker", "exec"]);
});

test("a begin while the pylon is paused fences the worker and wakes it, and says stopped only once it runs", async (t) => {
  const s = await claudeWorker(t);
  s.registry.threads.ingested(testObservation(node, { pylons: [stoppedPylon(s.thread.pylonId)] }), []);
  s.woken.length = 0;
  const paused = await s.begin();
  assert.deepEqual([paused.status, paused.body.stopped, s.woken], [200, false, [node]]);
  assert.equal(s.commands.length, 0);
  observeRunning(s, {});
  assert.equal((await s.begin()).body.stopped, true);
});

test("an end archives the thread, says where its work went, and lifts the fence, and only a begun handback ends", async (t) => {
  const s = await claudeWorker(t);
  const to = { host: "laptop", path: "/work/acme" };
  const early = await s.call("POST", s.route, { phase: "end", to });
  assert.equal(early.status, 409);
  assert.equal(early.body.error, `thread ${s.thread.id}'s worker is not handing back, so no handback of it can end. Begin one first`);
  assert.equal(s.registry.threads.thread(s.thread.id)!.status, "active");

  await s.begin();
  s.woken.length = 0;
  s.commands.length = 0;
  const before = Date.now();
  const ended = await s.call("POST", s.route, { phase: "end", to });
  assert.equal(ended.status, 200);
  assert.deepEqual([ended.body.thread, ended.body.stopped], [s.thread.id, true]);
  assert.ok(ended.body.until >= before && ended.body.until <= Date.now(), "it answers when the fence lifted");
  assert.equal(s.registry.threads.thread(s.thread.id)!.status, "archived");
  assert.equal(s.registry.threads.worker(s.thread.id)!.state, "started");
  assert.deepEqual(s.woken, [node], "the planner is woken to pause the pylon");
  assert.equal(s.commands.length, 0, "nothing brings the session back");
  const notices = () => s.registry.threads.workerEntries(s.thread.id).filter((e) => e.kind === "notice").map((e) => e.kind === "notice" && e.text);
  assert.deepEqual(notices(), ["Handed back to laptop:/work/acme"]);

  const again = await s.call("POST", s.route, { phase: "end", to });
  assert.equal(again.status, 200, "an end run again finds its work done");
  assert.deepEqual(notices(), ["Handed back to laptop:/work/acme"]);
  assert.equal((await s.call("POST", s.route, { phase: "cancel" })).status, 200, "a cancel of an ended handback leaves it as it is");
  assert.equal(s.commands.length, 0);
});

test("a cancel lifts the fence and reopens the worker's session, and a cancel of a worker not fenced changes nothing", async (t) => {
  const s = await claudeWorker(t);
  assert.equal((await s.call("POST", s.route, { phase: "cancel" })).status, 200);
  assert.equal(s.commands.length, 0);
  await s.begin();
  s.commands.length = 0;
  const before = Date.now();
  const cancelled = await s.call("POST", s.route, { phase: "cancel" });
  assert.equal(cancelled.status, 200);
  assert.ok(cancelled.body.until >= before && cancelled.body.until <= Date.now());
  assert.equal(s.registry.threads.worker(s.thread.id)!.state, "started");
  assert.deepEqual(s.commands.map(([, c]) => c), [{ kind: "open-session", harness: "claude-code", title: "Claude worker", resume: claudeSession, model: "claude-opus-5-5" }]);
  s.probeAnswers(async (command) => command.kind === "send-worker" ? sent("sent") : s.answer(command));
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/messages`, { text: "go on", requestId: "msg:1" })).status, 202, "the worker takes messages again");
});

test("a fence whose end passed lifts as a cancel does, and one still up is left", async (t) => {
  const s = await claudeWorker(t);
  const commands: PylonCommand[] = [];
  const probe = { async command(_: unknown, command: PylonCommand) { commands.push(command); return s.answer(command); } };
  const handbacks = workerHandback({ registry: s.registry, probes: new Map([[node, probe]]), wake() {}, log: assert.fail });
  assert.ok(s.registry.threads.fenceWorker(s.thread.id, Date.now() + 60_000));
  await handbacks.expire();
  assert.equal(s.registry.threads.worker(s.thread.id)!.state, "handing-back");
  assert.ok(s.registry.threads.fenceWorker(s.thread.id, Date.now() - 1));
  await handbacks.expire();
  assert.equal(s.registry.threads.worker(s.thread.id)!.state, "started");
  assert.deepEqual(commands, [{ kind: "open-session", harness: "claude-code", title: "Claude worker", resume: claudeSession, model: "claude-opus-5-5" }]);
  await handbacks.expire();
  assert.equal(commands.length, 1);
});
