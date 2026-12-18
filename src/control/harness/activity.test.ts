import { test } from "node:test";
import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ConversationId, DocumentObserver, LiveState, TaskId, WatchCall } from "@earendil-works/pi-durable";
import { trackActivity, type AgentFacts } from "./activity.ts";

const conversationId = 7 as ConversationId;
const taskId = 42 as TaskId;
const busy: LiveState = { run: { taskId: 1 as TaskId, inputs: [], turns: 0 } };
const limited: LiveState = { runFailure: { taskId, inputs: [], reason: "restart_limit" } };

/** One conversation's pi.live watch, whose changes the test delivers. */
function fakeLive(initial: LiveState) {
  let listener: ((call: WatchCall<LiveState>, c: typeof context) => Promise<void>) | undefined;
  const observer = {
    watchDoc: async () => ({
      value: initial,
      start: (l: typeof listener) => { listener = l; },
      stop: async () => ({}),
    }),
  } as unknown as DocumentObserver;
  return { observer, change: (value: LiveState) => listener!({ kind: "value", value, ops: [], retired: false }, context) };
}

const ignore = { onChange: () => {} };

test("a present run is a running turn, and each pi.live change is activity", async () => {
  let clock = 1000;
  const activity = trackActivity({ ...ignore, now: () => clock });
  const live = fakeLive({});
  await activity.track(live.observer, "t1", conversationId, false, context);
  assert.deepEqual(activity.facts("t1"), { agentTurnRunning: false, lastAgentActivityAt: 0 });
  clock = 2000;
  await live.change(busy);
  assert.deepEqual(activity.facts("t1"), { agentTurnRunning: true, lastAgentActivityAt: 2000 });
  clock = 3000;
  await live.change({});
  assert.deepEqual(activity.facts("t1"), { agentTurnRunning: false, lastAgentActivityAt: 3000 });
});

test("a run the restart limit ended is parked until a later run starts", async () => {
  const activity = trackActivity(ignore);
  const live = fakeLive(busy);
  await activity.track(live.observer, "t1", conversationId, false, context);
  await live.change(limited);
  assert.equal(activity.facts("t1").agentTurnRunning, false);
  assert.deepEqual(activity.parked("t1"), [taskId]);
  await live.change({ ...limited, ...busy });
  assert.equal(activity.facts("t1").agentTurnRunning, true);
  assert.deepEqual(activity.parked("t1"), [], "a run started in the commit that ended the last one keeps its failure, and runs");
});

test("a thread is parked at track when its last run ended at the restart limit, and not for another failure", async () => {
  const activity = trackActivity(ignore);
  await activity.track(fakeLive(limited).observer, "t1", conversationId, false, context);
  await activity.track(fakeLive({ runFailure: { taskId, inputs: [], reason: "model_error" } }).observer, "t2", 8 as ConversationId, false, context);
  assert.deepEqual([activity.parked("t1"), activity.parked("t2")], [[taskId], []]);
});

test("an unknown thread is an error, not an idle thread", () => {
  assert.throws(() => trackActivity(ignore).facts("nope"), /tracks no thread nope/);
});

test("each flip of a running turn is reported once, and the end of a run carries its time", async () => {
  let clock = 1000;
  const reports: [string, AgentFacts][] = [];
  const activity = trackActivity({ onChange: (threadId, facts) => reports.push([threadId, facts]), now: () => clock });
  const live = fakeLive(busy);
  await activity.track(live.observer, "t1", conversationId, false, context);
  clock = 2000;
  await live.change(busy);
  clock = 3000;
  await live.change({});
  await live.change({});
  assert.deepEqual(reports, [
    ["t1", { agentTurnRunning: true, lastAgentActivityAt: 1000 }],
    ["t1", { agentTurnRunning: false, lastAgentActivityAt: 3000 }],
  ]);
});

test("a thread is reported at once only when the registry holds a different turn, as a change made now", async () => {
  const reports: [string, AgentFacts][] = [];
  const activity = trackActivity({ onChange: (threadId, facts) => reports.push([threadId, facts]), now: () => 5000 });
  await activity.track(fakeLive(busy).observer, "t1", conversationId, true, context);
  await activity.track(fakeLive({}).observer, "t2", 8 as ConversationId, true, context);
  assert.deepEqual(reports, [["t2", { agentTurnRunning: false, lastAgentActivityAt: 5000 }]]);
});

test("an untracked thread is unknown again", async () => {
  const activity = trackActivity(ignore);
  await activity.track(fakeLive({}).observer, "t1", conversationId, false, context);
  await activity.untrack("t1");
  assert.throws(() => activity.facts("t1"), /tracks no thread t1/);
});

test("only a turn ending records a reply, not streaming", async () => {
  const replies: unknown[] = [];
  const tracker = trackActivity({ ...ignore, now: () => 2000, onReply: (id, at) => replies.push([id, at]) });
  const live = fakeLive({});
  await tracker.track(live.observer, "t1", conversationId, false, context);
  await live.change(busy);
  await live.change(busy);
  assert.deepEqual(replies, []);
  await live.change({});
  await live.change({});
  assert.deepEqual(replies, [["t1", 2000]]);
  await tracker.close();
});

test("a run the restart limit ended records no reply, live or at track", async () => {
  const replies: unknown[] = [];
  const tracker = trackActivity({ ...ignore, onReply: (id) => replies.push(id) });
  const live = fakeLive(busy);
  await tracker.track(live.observer, "t1", conversationId, false, context);
  await live.change(limited);
  await tracker.track(fakeLive(limited).observer, "t2", 8 as ConversationId, true, context);
  assert.deepEqual(replies, []);
  await tracker.close();
});

test("the parked state is reported at track and then only when it flips, not on every pi.live change", async () => {
  const parked: unknown[] = [];
  const tracker = trackActivity({ ...ignore, onParked: (id, is) => parked.push([id, is]) });
  const live = fakeLive(busy);
  await tracker.track(live.observer, "t1", conversationId, false, context);
  assert.deepEqual(parked, [["t1", false]], "the first report always goes out");
  await live.change(busy);
  await live.change(busy);
  assert.deepEqual(parked, [["t1", false]]);
  await live.change(limited);
  await live.change(limited);
  assert.deepEqual(parked, [["t1", false], ["t1", true]]);
  await live.change(busy);
  await live.change(busy);
  assert.deepEqual(parked, [["t1", false], ["t1", true], ["t1", false]]);
  await tracker.close();
});
