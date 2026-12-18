import { test } from "node:test";
import assert from "node:assert/strict";
import { workerMoves, type WorkerMove } from "./thread-worker.ts";
import { fenceMs } from "../contract/handback.ts";
import { desiredPhase, idlePolicy } from "./reconcile.ts";
import type { WorkerState } from "../contract/threads.ts";
import type { LiveHash, ThreadId } from "../foundation/ids.ts";
import { runningPylon, stoppedPylon, testObservation } from "../test-support/kit.ts";
import { addThread, workerAt, seedRegistry, testNode, testPylon, testRegistry, testThread } from "../test-support/registry-kit.ts";
import type { Registry } from "./registry.ts";

/**
 * The states of a launch. A handoff's worker waits in `seeding` before them, which api/thread-routes-handoff.test.ts
 * covers, and a handback's fence sets and lifts `handing-back` beside them, which api/handback-routes.test.ts covers.
 */
type LaunchState = Exclude<WorkerState, "seeding" | "handing-back">;
const states: LaunchState[] = ["pending", "starting", "started", "stalled", "failed"];

/** Every state change the worker made before its states were a table, by what made it. */
const oldChanges: [from: LaunchState, to: LaunchState, by: string][] = [
  ["pending", "starting", "the launch is sent"],
  ["starting", "starting", "the launch is sent again under its session"],
  ["starting", "started", "the launch reached a turn"],
  ["starting", "stalled", "the launch did not reach a turn"],
  ["starting", "failed", "the launch failed, or a restart cut it off"],
  ["started", "started", "the launch answered after its session's turn started"],
  ["starting", "started", "a turn of the launch's session started"],
  ["stalled", "started", "a turn of the launch's session started"],
  ["failed", "started", "a turn of the launch's session started"],
];

function workerThread(t: Parameters<typeof testRegistry>[0], from: LaunchState): { registry: Registry; id: ThreadId } {
  const registry = seedRegistry(testRegistry(t));
  const { id } = addThread(registry, { workerPrompt: "fix it" });
  if (from !== "pending") workerAt(registry, id, from, { session: "s1", message: `it went ${from}` });
  return { registry, id };
}

const moveTo = (to: LaunchState): WorkerMove => to === "starting" ? { to, session: "s2" } : to === "started" ? { to } : { to: to as "stalled" | "failed", message: `went ${to}` };
const failedEvents = (registry: Registry) => registry.threads.events("0", { kinds: ["thread.failed"] }).map((e) => e.payload.message);

test("the worker's moves are the state changes it made before they were a table", () => {
  const table = states.flatMap((from) => workerMoves[from].map((to) => `${from} -> ${to}`)).sort();
  assert.deepEqual(table, [...new Set(oldChanges.map(([from, to]) => `${from} -> ${to}`))].sort());
});

for (const from of states) {
  for (const to of states.filter((s) => s !== "pending")) {
    const allowed = oldChanges.some(([f, t]) => f === from && t === to);
    test(`a ${from} worker ${allowed ? "moves" : "does not move"} to ${to}`, (t) => {
      const { registry, id } = workerThread(t, from);
      const before = registry.threads.worker(id)!;
      const failed = failedEvents(registry);
      assert.equal(registry.threads.moveWorker(id, moveTo(to)), allowed);
      const after = registry.threads.worker(id)!;
      if (!allowed) {
        assert.deepEqual(after, before, "a refused move changes nothing");
        assert.deepEqual(failedEvents(registry), failed, "a refused move appends no event");
        return;
      }
      assert.equal(after.state, to);
      assert.equal(after.session, to === "starting" ? "s2" : before.session, "only a launch names the session");
      assert.equal(after.message, to === "stalled" || to === "failed" ? `went ${to}` : undefined);
      assert.deepEqual(failedEvents(registry), to === "stalled" || to === "failed" ? [...failed, `went ${to}`] : failed, "a stall or failure appends its thread.failed");
    });
  }
}

test("a move of a thread with no worker changes nothing", (t) => {
  const registry = seedRegistry(testRegistry(t));
  const { id } = addThread(registry);
  assert.equal(registry.threads.moveWorker(id, { to: "starting", session: "s1" }), false);
  assert.equal(registry.threads.worker(id), undefined);
});

for (const from of states) {
  test(`a turn of the launch's session ${from === "pending" || from === "started" ? "leaves" : "starts"} a ${from} worker`, (t) => {
    const { registry, id } = workerThread(t, from);
    const pylon = registry.threads.thread(id)!.pylonId;
    let sequence = 0;
    const turn = (session: string) => registry.threads.reportSession(testNode, { sequence: ++sequence, pylon, time: Date.now(), event: { kind: "session.turn-started", session, at: Date.now() + sequence } });
    turn("another");
    assert.equal(registry.threads.worker(id)!.state, from, "another session's turn leaves the worker");
    turn("s1");
    const worker = registry.threads.worker(id)!;
    assert.equal(worker.state, from === "pending" ? "pending" : "started");
    if (from !== "pending") assert.equal(worker.message, undefined);
  });
}

test("a turn that dies when its pylon stops or its session ends names the worker's display name", (t) => {
  const registry = seedRegistry(testRegistry(t));
  const agy = testThread({ id: "th-agy1" as ThreadId, conversationId: null });
  registry.threads.createThread(agy, testPylon(agy), { worker: { prompt: "fix it", harness: "antigravity" } });
  workerAt(registry, agy.id, "started", { session: "s-agy" });
  registry.threads.reportSession(testNode, { sequence: 1, pylon: agy.pylonId, time: 1_000, event: { kind: "session.turn-started", session: "s-agy", at: 1_000 } });
  registry.threads.reportSession(testNode, { sequence: 2, pylon: agy.pylonId, time: 2_000, event: { kind: "session.ended", session: "s-agy", at: 2_000 } });
  assert.deepEqual(registry.threads.thread(agy.id)!.turnDied, {
    at: 2_000,
    cause: "session-ended",
    reason: "its Antigravity session ended during the turn",
  });

  const agyCut = testThread({ id: "th-agy2" as ThreadId, conversationId: null });
  registry.threads.createThread(agyCut, testPylon(agyCut), { worker: { prompt: "fix it too", harness: "antigravity" } });
  workerAt(registry, agyCut.id, "started", { session: "s-agy-2" });
  registry.threads.ingested(testObservation(testNode, { pylons: [runningPylon(agyCut.pylonId, { liveHash: "hash-1" as LiveHash })] }), []);
  registry.threads.reportSession(testNode, { sequence: 3, pylon: agyCut.pylonId, time: 1_000, event: { kind: "session.turn-started", session: "s-agy-2", at: 1_000 } });
  registry.threads.ingested(testObservation(testNode, { pylons: [stoppedPylon(agyCut.pylonId, { sessions: null })] }), []);
  assert.deepEqual(registry.threads.thread(agyCut.id)!.turnDied, {
    at: 1_000,
    cause: "session-ended",
    reason: "its pylon stopped during the turn, which ended its Antigravity session",
  });
});

test("a handback's fence takes a worker whose launch answered, renews its deadline, and no move or turn of its session lifts it", (t) => {
  for (const from of states) {
    const { registry, id } = workerThread(t, from);
    const before = registry.threads.worker(id)!;
    const fences = from === "started" || from === "stalled" || from === "failed";
    assert.equal(registry.threads.fenceWorker(id, 5_000), fences, from);
    if (!fences) {
      assert.deepEqual(registry.threads.worker(id), before, `a ${from} worker is left as it was`);
      continue;
    }
    const { message: _, ...kept } = before;
    const fence = registry.threads.worker(id)!.handback?.fence;
    assert.equal(typeof fence, "string");
    assert.deepEqual(registry.threads.worker(id), { ...kept, state: "handing-back", handback: { until: 5_000, fence } }, `a ${from} worker is fenced, its message cleared`);
    assert.equal(registry.threads.fenceWorker(id, 9_000), true);
    assert.deepEqual(registry.threads.worker(id)!.handback, { until: 9_000, fence }, "a second fence renews the deadline and keeps the fence's ID");
    for (const to of states.filter((s) => s !== "pending")) assert.equal(registry.threads.moveWorker(id, moveTo(to)), false, `no launch moves it to ${to}`);
    const pylon = registry.threads.thread(id)!.pylonId;
    registry.threads.reportSession(testNode, { sequence: 1, pylon, time: Date.now(), event: { kind: "session.turn-started", session: "s1", at: Date.now() } });
    assert.equal(registry.threads.worker(id)!.state, "handing-back", "a turn its session reports late does not lift the fence");
    assert.equal(registry.threads.liftFence(id), true);
    assert.deepEqual(registry.threads.worker(id), { ...kept, state: "started" });
    assert.equal(registry.threads.liftFence(id), false, "an unfenced worker has no fence to lift");
    assert.equal(registry.threads.fenceWorker(id, 9_000), true);
    assert.notEqual(registry.threads.worker(id)!.handback?.fence, fence, "a fence set after a lift has a new ID");
  }
});

test("a fenced worker's pylon stays wanted past the person's idle wait until the fence ends, and the end lifts the fence", (t) => {
  let now = 1_800_000_000_000;
  const registry = seedRegistry(testRegistry(t, ":memory:", () => now));
  const fenced = addThread(registry, { workerPrompt: "fix it", thread: { lastHumanActivityAt: now, lastAgentActivityAt: now } });
  const other = addThread(registry, { workerPrompt: "fix it", thread: { lastHumanActivityAt: now, lastAgentActivityAt: now } });
  for (const { id } of [fenced, other]) workerAt(registry, id, "started", { session: "s1" });
  const until = now + fenceMs;
  assert.ok(registry.threads.fenceWorker(fenced.id, until));
  now += idlePolicy.humanIdleMs + 60_000;
  const phase = (id: ThreadId) => desiredPhase(registry.threads.thread(id)!, now);
  assert.equal(registry.threads.thread(fenced.id)!.awaitedUntil, until);
  assert.deepEqual([phase(fenced.id), phase(other.id)], ["running", "paused"]);
  assert.deepEqual(registry.threads.pylonsWithHeldThreadsOn(testNode).map(({ thread }) => thread.id), [fenced.id], "the planner's pass over held pylons finds it");
  assert.deepEqual(registry.threads.fencesEndedBy(until - 1), [], "a fence that has not ended stays");
  assert.equal(registry.threads.liftEndedFence(fenced.id, until - 1), false);
  now = until;
  assert.equal(phase(fenced.id), "paused", "the hold ends with the fence");
  assert.deepEqual(registry.threads.fencesEndedBy(now), [fenced.id]);
  assert.ok(registry.threads.liftEndedFence(fenced.id, now));
  assert.equal(registry.threads.worker(fenced.id)!.state, "started");
});
