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
import { harnessDefinitionsSchema } from "../../protocol/agent-kinds.ts";
import type { PylonRecord } from "../tick.ts";
import type { JobId } from "../../foundation/ids.ts";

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

  for (const body of [{}, { phase: "end" }, { phase: "end", to: { host: "laptop", path: "work/acme" }, fence: "f1" }, { phase: "end", to: { host: "laptop", path: "/work/acme" } }, { phase: "end", to: { host: "laptop", path: "/work/../acme" } }, { phase: "begin", to: { host: "laptop", path: "/work" } }, { phase: "pause" }]) {
    assert.equal((await s.call("POST", s.route, body)).status, 400, JSON.stringify(body));
  }
  assert.equal(s.commands.length, 0, "nothing reaches the pylon");

  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/archive`)).status, 200);
  const archived = await s.begin();
  assert.equal(archived.status, 409);
  assert.match(archived.body.error, /is archived/);
  assert.equal(s.registry.threads.worker(s.thread.id)!.state, "started");
});

test("a handback of a worker behind the ACP bridge is refused, since the bridge's cancel does not stop the prompts it queued", async (t) => {
  const harnesses = harnessDefinitionsSchema.parse({ "fake-acp": { label: "Fake ACP", session: { command: "node" }, install: { kind: "none" }, worker: { driver: "acp", argv: ["node", "agent.mjs"] } } });
  const s = await withThread(t, { harnesses });
  const started = await s.call("POST", "/v1/threads", { project: "acme", agent: "fake-acp", message: "fix the bug" });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  workerAt(s.registry, started.body.id, "started", { session: "5b1c7e0a-acp0-4f00-9d00-000000000001" });
  const answer = await s.call("POST", `/v1/threads/${started.body.id}/handback`, { phase: "begin" });
  assert.deepEqual([answer.status, answer.body.error], [409, `thread ${started.body.id}'s Fake ACP worker runs behind the ACP bridge, whose cancel does not stop the prompts it queued, so a handback cannot stop it yet`]);
  assert.equal(s.registry.threads.worker(started.body.id)!.state, "started");
  assert.equal(s.commands.length, 0);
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
  assert.equal(typeof first.body.fence, "string");
  assert.deepEqual([detail.worker.state, detail.worker.handback], ["handing-back", { until: first.body.until, fence: first.body.fence }]);
  const page = (await s.raw(`/threads/${s.thread.id}`)).body.toString();
  assert.ok(page.includes(`Handing back until <time datetime="${new Date(first.body.until).toISOString()}" data-local>`), "the dashboard says it");
  assert.ok(page.includes(`</time>: ${fenceText}.`));

  await new Promise((resolve) => setTimeout(resolve, 5));
  const again = await s.begin();
  assert.ok(again.body.until > first.body.until, "a begin on a fenced worker renews its fence");
  assert.equal(again.body.fence, first.body.fence, "a renewal keeps the fence's ID");
  assert.equal(s.registry.threads.worker(s.thread.id)!.handback!.until, again.body.until);
  assert.equal((await s.call("POST", s.route, { phase: "cancel" })).body.fence, null);
  assert.notEqual((await s.begin()).body.fence, first.body.fence, "a begin after a cancel sets a fence with a new ID");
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
    { kind: "exec", argv: ["sudo", "-n", "sh", "-c", sweep.argv[4]], cwd: "/", timeoutMs: 15_000 },
  ], "only the worker's own terminal is closed");
  assert.ok(sweep.argv[4]!.includes(`id='${claudeSession}' mark='CLAUDE_CODE_SESSION_ID=${claudeSession}'`), "the sweep names the session in its text");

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

const run = promisify(execFile);
/** Whether this machine runs the sweep as a pylon does, as root through sudo without a password. */
const sudo = process.platform === "linux" && await run("sudo", ["-n", "true"]).then(() => true, () => false);

/** Answers each sweep a begin asks for by running its script here with `shell`, through `prefix` in place of the pylon's sudo. */
function sweepsHere(s: Awaited<ReturnType<typeof claudeWorker>>, prefix: string[], shell = "sh", env?: NodeJS.ProcessEnv) {
  s.probeAnswers(async (command) => {
    if (command.kind !== "exec") return s.answer(command);
    assert.deepEqual(command.argv.slice(0, 4), ["sudo", "-n", "sh", "-c"]);
    const argv = [...prefix, shell, ...command.argv.slice(3)];
    const done = await run(argv[0]!, argv.slice(1), { cwd: command.cwd, timeout: command.timeoutMs, env }).catch((err: { code: number; stdout: string }) => err);
    return { kind: "exec", exitCode: "code" in done ? done.code : 0, output: done.stdout, truncated: false };
  });
}

test("the sweep a begin runs kills each process that runs the session or carries it in its environment, and no other", { skip: !sudo }, async (t) => {
  const s = await claudeWorker(t);
  sweepsHere(s, ["sudo", "-n"]);
  const background = (args: string[], value: string) => {
    // node keeps every argument on its command line, where a shell's `-c` may exec its last command and drop them.
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 300_000)", ...args], { detached: true, stdio: "ignore", env: { ...process.env, CLAUDE_CODE_SESSION_ID: value } });
    child.unref();
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
    return child;
  };
  // The agent itself, which the snapshot may not list yet, names its session on its command line, as `claude --resume <id>` does.
  const agent = background(["claude", "--resume", claudeSession], "");
  const left = background([], claudeSession);
  const kept = background(["claude", "--resume", `${claudeSession}0`, `--note=${claudeSession}`], `${claudeSession}0`);
  assert.equal((await s.begin()).body.stopped, false, "it killed the session's agent and the process the session left");
  await until("the session's processes are gone", () => left.signalCode === "SIGKILL" && agent.signalCode === "SIGKILL");
  assert.equal((await s.begin()).body.stopped, true, s.logged.join("\n"));
  assert.equal(kept.exitCode === null && kept.signalCode === null, true, "a process of another session is left running");
});

test("a sweep that cannot read or kill a process that still runs, or has no tr to read with, stops nothing for sure", { skip: process.platform !== "linux" || process.getuid?.() === 0 }, async (t) => {
  const s = await claudeWorker(t);
  // Run as this user, the sweep cannot read the environment of init, which root runs.
  sweepsHere(s, []);
  assert.equal((await s.begin()).body.stopped, false);
  assert.match(s.logged.at(-1)!, /its sweep of the session's processes exited 3: could not read or kill: (\d+ )*1( |$)/);
  sweepsHere(s, [], "/bin/sh", { PATH: "/nonexistent" });
  assert.equal((await s.begin()).body.stopped, false);
  assert.match(s.logged.at(-1)!, /exited 3: no tr to read processes with$/);
});

test("a begin answers stopped only once no wake submitted before the fence can bring the session back", async (t) => {
  const s = await claudeWorker(t);
  const pylon = s.registry.threads.pylon(s.thread.pylonId)!;
  const spawn = (relaunch?: false): PylonRecord["submitted"] => ({
    jobId: "j1" as JobId, node, issuedAt: "2027-01-01T00:00:00.000Z", notAfter: "2027-01-01T00:00:30.000Z",
    job: { kind: "spawn", pylonId: s.thread.pylonId, boot: { ...pylon.boot, source: pylon.firstBoot }, live: pylon.live, liveHash: pylon.liveHash, ...(relaunch === undefined ? {} : { relaunch }) },
  });
  s.registry.threads.savePylon({ ...pylon, submitted: spawn() });
  assert.equal((await s.begin()).body.stopped, false, "the spawn relaunches the sessions it recorded");
  // The spawn lands while the stop runs, and its relaunch starts after the sweep looked.
  s.probeAnswers(async (command) => {
    if (command.kind === "exec") s.registry.threads.savePylon({ ...pylon, submitted: null });
    return s.answer(command);
  });
  assert.equal((await s.begin()).body.stopped, false, "a stop that began while the spawn was on its way says nothing");
  s.probeAnswers(s.answer);
  s.registry.threads.savePylon({ ...pylon, submitted: spawn(false) });
  assert.equal((await s.begin()).body.stopped, true, "a spawn that relaunches nothing cannot");
  s.registry.threads.savePylon({ ...pylon, submitted: null });
  assert.equal((await s.begin()).body.stopped, true);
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
  const early = await s.call("POST", s.route, { phase: "end", to, fence: "f1" });
  assert.equal(early.status, 409);
  assert.equal(early.body.error, `thread ${s.thread.id}'s worker is not handing back, so no handback of it can end. Begin one first`);
  assert.equal(s.registry.threads.thread(s.thread.id)!.status, "active");

  const { fence } = (await s.begin()).body;
  s.woken.length = 0;
  s.commands.length = 0;
  const before = Date.now();
  const ended = await s.call("POST", s.route, { phase: "end", to, fence });
  assert.equal(ended.status, 200);
  assert.deepEqual([ended.body.thread, ended.body.stopped], [s.thread.id, true]);
  assert.ok(ended.body.until >= before && ended.body.until <= Date.now(), "it answers when the fence lifted");
  assert.equal(s.registry.threads.thread(s.thread.id)!.status, "archived");
  assert.equal(s.registry.threads.worker(s.thread.id)!.state, "started");
  assert.deepEqual(s.woken, [node], "the planner is woken to pause the pylon");
  assert.equal(s.commands.length, 0, "nothing brings the session back");
  const notices = () => s.registry.threads.workerEntries(s.thread.id).filter((e) => e.kind === "notice").map((e) => e.kind === "notice" && e.text);
  assert.deepEqual(notices(), ["Handed back to laptop:/work/acme"]);

  assert.equal(s.registry.threads.thread(s.thread.id)!.handback, fence, "the archive keeps the fence's ID");

  const again = await s.call("POST", s.route, { phase: "end", to, fence });
  assert.equal(again.status, 200, "an end run again finds its work done");
  assert.deepEqual(notices(), ["Handed back to laptop:/work/acme"]);
  const other = await s.call("POST", s.route, { phase: "end", to, fence: "f2" });
  assert.deepEqual([other.status, other.body.error], [409, `thread ${s.thread.id} was archived, and not by this handback's end, so it cannot end`]);
  assert.equal(s.registry.threads.thread(s.thread.id)!.handback, fence, "an end run again leaves the archive's handback as it is");
  assert.equal((await s.call("POST", s.route, { phase: "cancel" })).status, 200, "a cancel of an ended handback leaves it as it is");
  assert.equal(s.commands.length, 0);
  s.registry.threads.setThreadStatus(s.thread.id, "active");
  s.registry.threads.setThreadStatus(s.thread.id, "archived");
  assert.equal(s.registry.threads.thread(s.thread.id)!.handback, undefined, "an archive no handback's end made has no handback");
});

test("a begin, an end or a cancel of a fence that was lifted changes nothing, even once another fence is set, and a begin or an end of it is refused", async (t) => {
  const s = await claudeWorker(t);
  const to = { host: "laptop", path: "/work/acme" };
  const { fence: stale } = (await s.begin()).body;
  await s.call("POST", s.route, { phase: "cancel" });
  const lifted = await s.call("POST", s.route, { phase: "end", to, fence: stale });
  assert.deepEqual([lifted.status, lifted.body.error], [409, `thread ${s.thread.id}'s worker is not handing back, so no handback of it can end. Begin one first`]);
  const { fence } = (await s.begin()).body;
  const late = await s.call("POST", s.route, { phase: "end", to, fence: stale });
  assert.deepEqual([late.status, late.body.error], [409, `the fence of thread ${s.thread.id}'s worker this handback held was lifted, and another was set since, so this handback cannot end. Run it again`]);
  assert.deepEqual([s.registry.threads.thread(s.thread.id)!.status, s.registry.threads.worker(s.thread.id)!.handback?.fence], ["active", fence], "the fence set since holds");
  const renewed = await s.call("POST", s.route, { phase: "begin", fence: stale });
  assert.deepEqual([renewed.status, renewed.body.error], [409, `the handback fence of thread ${s.thread.id}'s worker this begin renews was lifted, so it sets no other`]);
  assert.equal((await s.call("POST", s.route, { phase: "begin", fence })).body.fence, fence, "a begin of the fence that holds renews it");
  assert.equal((await s.call("POST", s.route, { phase: "cancel", fence: stale })).status, 200);
  assert.equal(s.registry.threads.worker(s.thread.id)!.handback?.fence, fence, "a cancel of the lifted fence leaves the one set since");
  assert.equal((await s.call("POST", s.route, { phase: "cancel", fence })).status, 200);
  assert.equal(s.registry.threads.worker(s.thread.id)!.state, "started", "a cancel of the fence that holds lifts it");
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

test("a cancel and a begin of one thread run one at a time, so no session reopens behind a fence that stopped it", async (t) => {
  const s = await claudeWorker(t);
  await s.begin();
  const opening = Promise.withResolvers<void>();
  const open = Promise.withResolvers<void>();
  let reopened = false;
  s.probeAnswers(async (command) => {
    if (command.kind === "open-session") {
      opening.resolve();
      await open.promise;
      reopened = true;
    }
    return s.answer(command);
  });
  const cancel = s.call("POST", s.route, { phase: "cancel" });
  await opening.promise;
  // A second caller of the registry, as the expiry poller is, shares the order.
  const other = workerHandback({ registry: s.registry, probes: new Map(), wake() {}, log: assert.fail });
  const begin = s.begin();
  const expire = other.expire();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(s.registry.threads.worker(s.thread.id)!.state, "started", "the begin waits for the cancel's reopen");
  open.resolve();
  assert.equal((await cancel).status, 200);
  await Promise.all([begin, expire]);
  assert.ok(reopened);
  assert.equal(s.registry.threads.worker(s.thread.id)!.state, "handing-back");
  assert.deepEqual(s.kinds().slice(-3), ["open-session", "interrupt-worker", "exec"], "the begin stops the session after the cancel reopened it");
});

test("a begin that waited behind an end finds the thread archived, and fences nothing", async (t) => {
  const s = await claudeWorker(t);
  const interrupting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  s.probeAnswers(async (command) => {
    if (command.kind === "interrupt-worker") {
      interrupting.resolve();
      await release.promise;
    }
    return s.answer(command);
  });
  const first = s.begin();
  await interrupting.promise;
  // The route's guard passed for both while the thread was open; they queue in this order behind the first begin.
  const other = workerHandback({ registry: s.registry, probes: new Map(), wake() {}, log: assert.fail });
  const thread = s.registry.threads.thread(s.thread.id)!;
  const end = other.end(thread, { host: "laptop", path: "/work/acme" }, s.registry.threads.worker(s.thread.id)!.handback!.fence);
  const second = other.begin(thread);
  release.resolve();
  assert.equal((await first).status, 200);
  assert.equal((await end).until <= Date.now(), true);
  await assert.rejects(second, { message: `thread ${s.thread.id} is archived, so its work cannot be handed back` });
  assert.equal(s.registry.threads.thread(s.thread.id)!.status, "archived");
  assert.equal(s.registry.threads.worker(s.thread.id)!.state, "started");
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
