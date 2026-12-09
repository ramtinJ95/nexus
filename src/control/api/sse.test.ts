/** A thread's event stream and the event log's followers. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { eventStreams, maxStreams, maxStreamsPerCaller, type EventStreamTimers } from "./sse.ts";
import { until, watch } from "../../test-support/kit.ts";
import { openRegistry } from "../registry.ts";
import type { TailnetNodeId } from "../../foundation/ids.ts";
import { laptop, phone, streamsAs, testApi, withThread, deployCommit, deployment, reporterHeaders } from "../../test-support/api-kit.ts";

/** An allowed caller that holds no stream of the test's. */
const testbench = "nTESTBENCH" as TailnetNodeId;

test("a follow from the latest event gets a reply's events and none from before it", async (t) => {
  const s = await withThread(t);
  s.registry.threads.recordReply(s.thread.id, Date.now());
  const kinds = ["attention.changed", "thread.turn-ended", "session.turn-started", "session.turn-ended", "session.waiting", "session.ended"];
  const stream = s.events(`/v1/events?follow=true&since=latest&${kinds.map((k) => `kind=${k}`).join("&")}`);
  t.after(() => stream.close());
  await stream.response;
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/seen`, {})).status, 204);
  s.registry.threads.recordReply(s.thread.id, Date.now());
  assert.deepEqual([(await stream.next()).payload, (await stream.next()).kind, (await stream.next()).payload], [{ attention: null }, "thread.turn-ended", { attention: "reply" }]);
  assert.deepEqual((await s.call("GET", "/v1/events?since=latest")).body, [], "nothing comes after the latest event");
});

test("a thread's event stream sends the whole view, then each part a commit changed, and stops its watch when the client leaves", async (t) => {
  const s = await withThread(t);
  const { thread, fake } = s;
  const transcript = fake.transcript(thread.id);
  transcript.docs["pi.inbox"] = { items: [] };
  const stream = s.events(`/v1/threads/${thread.id}/events`);
  const res = await stream.response;
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers["content-type"], "text/event-stream");
  assert.deepEqual(await stream.next(), { entries: [], docs: { "pi.inbox": { items: [] } }, busy: { working: false, queued: 0 } }, "the first event is the whole view, with what its run does");

  transcript.docs["pi.live"] = { run: { taskId: 1, inputs: [] }, generation: { message: { role: "assistant", content: [{ type: "text", text: "Hal" }] } } };
  fake.commit(thread.id);
  assert.deepEqual(await stream.next(), { docs: { "pi.live": transcript.docs["pi.live"] }, busy: { working: true, queued: 0 } }, "a commit to the live document sends only it, whole, and the run it starts");
  transcript.docs["pi.live"] = { run: { taskId: 1, inputs: [] }, generation: { message: { role: "assistant", content: [{ type: "text", text: "Half" }] } } };
  fake.commit(thread.id);
  assert.equal((await stream.next()).docs["pi.live"].generation.message.content[0].text, "Half", "the partial is a snapshot, not a delta");

  assert.equal((await s.call("POST", `/v1/threads/${thread.id}/messages`, { text: "and then?", requestId: "msg:1" })).status, 202);
  const appended = await stream.next();
  assert.deepEqual(Object.keys(appended), ["entries"]);
  assert.deepEqual(appended.entries.map((e: any) => e.model[0].content), ["and then?"]);
  delete transcript.docs["pi.live"];
  fake.commit(thread.id);
  assert.deepEqual(await stream.next(), { docs: { "pi.live": null }, busy: { working: false, queued: 0 } }, "a document that is gone is null, and the run it held ends");

  assert.equal(fake.watching(thread.id), 1);
  stream.close();
  await until("the stream's watch stopped when its client left", () => fake.watching(thread.id) === 0);
  assert.deepEqual(s.calls.filter(([call]) => call === "watch" || call === "unwatch"), [["watch", thread.id], ["unwatch", thread.id]]);
});

test("a client that reads slowly gets the latest view in fewer events, and never holds the harness up", async (t) => {
  const s = await withThread(t);
  const { thread, fake } = s;
  const transcript = fake.transcript(thread.id);
  const stream = s.events(`/v1/threads/${thread.id}/events`);
  await stream.next();
  stream.pause();
  const commits = 40;
  // Each commit a megabyte, so the paused client's socket fills after a few.
  for (let i = 1; i <= commits; i++) {
    transcript.docs["pi.live"] = { seq: i, output: "x".repeat(1 << 20) };
    fake.commit(thread.id);
    await new Promise((resolve) => setImmediate(resolve));
  }
  stream.resume();
  const seen: number[] = [];
  while (seen.at(-1) !== commits) seen.push((await stream.next()).docs["pi.live"].seq);
  assert.ok(seen.length < commits, `the backed-up events were merged: ${seen.length} events for ${commits} commits`);
  assert.deepEqual(seen, [...seen].sort((a, b) => a - b), "events stay in commit order");
  stream.close();
});

test("a thread's streams end when it is deleted, and a deleted thread, a stranger or one stream too many is refused", async (t) => {
  const s = await withThread(t);
  const { thread, fake } = s;
  s.callAs("nSTRANGER" as TailnetNodeId);
  assert.equal((await s.events(`/v1/threads/${thread.id}/events`).response).statusCode, 403);
  s.callAs(laptop);
  assert.equal((await s.call("POST", `/v1/threads/${thread.id}/events`)).status, 405);

  const open = await streamsAs(s, [laptop, phone], `/v1/threads/${thread.id}/events`);
  const extra = await s.events(`/v1/threads/${thread.id}/events`).response;
  assert.equal(extra.statusCode, 503, "past the most streams the control plane serves");
  open.pop()!.close();
  await until("a closed stream frees its place", () => fake.watching(thread.id) === maxStreams - 1);
  s.callAs(phone);
  const page = s.events(`/threads/${thread.id}/stream`);
  assert.ok((await page.next()).convo !== undefined, "the dashboard's stream counts against the same limit");
  s.callAs(laptop);
  open.push(page);

  assert.equal((await s.call("DELETE", `/v1/threads/${thread.id}`)).status, 200);
  await Promise.all(open.map((stream) => stream.ended));
  await until("every stream of the deleted thread stopped its watch", () => fake.watching(thread.id) === 0);
  assert.equal((await s.events(`/v1/threads/${thread.id}/events`).response).statusCode, 409);
  assert.equal((await s.events("/v1/threads/th-missing/events").response).statusCode, 404);
});

/** Backs up a paused client's socket with ten commits of a megabyte each. */
async function backUp(s: Awaited<ReturnType<typeof withThread>>) {
  const transcript = s.fake.transcript(s.thread.id);
  // One frame must exceed loopback's autotuned socket buffers even when intermediate commits coalesce.
  for (let i = 0; i < 3; i++) {
    transcript.docs["pi.live"] = { seq: i, output: "x".repeat(16 << 20) };
    s.fake.commit(s.thread.id);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test("a client that stops reading is dropped after the stall limit, with its watch and its place", async (t) => {
  const s = await withThread(t, { streamStallMs: 1000 });
  const { thread, fake } = s;
  const stream = s.events(`/v1/threads/${thread.id}/events`);
  await stream.next();
  stream.pause();
  await backUp(s);
  assert.equal(fake.watching(thread.id), 1, "a slow client is not dropped at once");
  await until("the dropped stream stopped its watch", () => fake.watching(thread.id) === 0);
  stream.resume();
  assert.equal(await stream.ended, "dropped");
  const again = s.events(`/v1/threads/${thread.id}/events`);
  assert.ok((await again.next()).entries !== undefined, "a client that still listens connects again and gets the whole view");
  again.close();
});

test("deleting a thread whose client stopped reading frees the stream at once, writes nothing after the end, and drops the client", async (t) => {
  const s = await withThread(t, { streamStallMs: 1000 });
  const { thread, fake } = s;
  const transcript = fake.transcript(thread.id);
  const stream = s.events(`/v1/threads/${thread.id}/events`);
  await stream.next();
  stream.pause();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await backUp(s);
  assert.equal((await s.call("DELETE", `/v1/threads/${thread.id}`)).status, 200);
  transcript.docs["pi.live"] = { seq: 10 };
  fake.commit(thread.id);
  assert.equal(fake.watching(thread.id), 0, "the delete stopped the watch at once, though the client has not read the end yet");
  t.mock.timers.tick(1000);
  stream.resume();
  assert.equal(await stream.ended, "dropped", "a client that never read up to the end was dropped after the stall limit");
  assert.equal((await s.call("GET", "/v1/projects")).status, 200, "the control plane is still up");
});

test("a stream whose thread is deleted while its watch opens stops that watch", async (t) => {
  const s = await withThread(t);
  const { thread, fake } = s;
  const release = fake.holdWatches();
  const stream = s.events(`/v1/threads/${thread.id}/events`);
  await until("the stream asked for its watch", () => s.calls.some(([call]) => call === "watch"));
  assert.equal((await s.call("DELETE", `/v1/threads/${thread.id}`)).status, 200);
  release();
  await stream.ended;
  await until("the watch that opened after the delete was stopped", () => fake.watching(thread.id) === 0);
  assert.deepEqual(s.calls.filter(([call]) => call === "watch" || call === "unwatch"), [["watch", thread.id], ["unwatch", thread.id]]);
});

test("an event follower gets each event as an id and its data as it commits, then the watermark as a ping, and a plain read gets them as JSON", async (t) => {
  const s = await testApi(t);
  const first = s.registry.threads.appendEvent("release.changed", null, { state: "pending" });
  const unrelated = s.registry.threads.appendEvent("thread.failed", null, {});
  const plain = await s.raw("/v1/events?kind=release.changed");
  assert.equal(plain.status, 200);
  assert.deepEqual([plain.headers["content-type"], plain.headers["cache-control"]], ["application/json", "no-store"]);
  assert.deepEqual(JSON.parse(plain.body.toString()), [first]);

  const chunks: string[] = [];
  const res = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    request({ host: "127.0.0.1", port: s.port, path: "/v1/events?follow=true&kind=release.changed", headers: { host: `127.0.0.1:${s.port}` } }, resolve).on("error", reject).end();
  });
  t.after(() => res.destroy());
  res.setEncoding("utf8");
  res.on("data", (chunk: string) => chunks.push(chunk));
  assert.equal(res.statusCode, 200);
  assert.deepEqual([res.headers["content-type"], res.headers["cache-control"]], ["text/event-stream", "no-store"]);
  const frame = (event: { id: string }) => `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`;
  const ping = (id: string) => `id: ${id}\n: ping\n\n`;
  await until("the first batch arrived", () => chunks.join("").length >= (frame(first) + ping(unrelated.id)).length);
  assert.equal(chunks.join(""), frame(first) + ping(unrelated.id), "the watermark passes the unrelated event the filter left out");
  const second = s.registry.threads.appendEvent("release.changed", null, { state: "installing" });
  const expected = frame(first) + ping(unrelated.id) + frame(second) + ping(second.id);
  await until("the next event arrived", () => chunks.join("").length >= expected.length);
  assert.equal(chunks.join(""), expected);
  const skipped = s.registry.threads.appendEvent("thread.failed", null, {});
  await until("the watermark moved", () => chunks.join("").length >= (expected + ping(skipped.id)).length);
  assert.equal(chunks.join(""), expected + ping(skipped.id), "an event the filter leaves out moves the watermark past it as it commits");
});

test("an event follower is handed each event as it commits, not by a later read of the log", async (t) => {
  const s = await testApi(t);
  const read = s.registry.threads.eventBatch;
  let reads = 0;
  s.registry.threads.eventBatch = (...args) => { reads++; return read(...args); };
  const stream = s.events("/v1/events?follow=true&since=latest&kind=release.changed");
  t.after(() => stream.close());
  assert.equal((await stream.response).statusCode, 200);
  const opened = reads;
  const events = [s.registry.threads.appendEvent("release.changed", null, { n: 1 }), s.registry.threads.appendEvent("release.changed", null, { n: 2 })];
  assert.deepEqual([(await stream.next()).id, (await stream.next()).id], events.map((e) => e.id));
  assert.equal(reads, opened, "the commits themselves handed the follower its events");
});

test("an event follower gets the events another connection to the registry commits, in order with this process's own", async (t) => {
  const s = await testApi(t);
  const stream = s.events("/v1/events?follow=true&since=latest&kind=release.changed");
  t.after(() => stream.close());
  assert.equal((await stream.response).statusCode, 200);
  const other = openRegistry(s.db);
  t.after(() => other.close());
  const theirs = other.threads.appendEvent("release.changed", null, { from: "other" });
  const ours = s.registry.threads.appendEvent("release.changed", null, { from: "this" });
  assert.deepEqual([(await stream.next()).id, (await stream.next()).id], [theirs.id, ours.id], "the other connection's event before this process's, which came after it");
  // Commits before the next batch is handed over go in one batch, so the other connection's lies within it.
  const within = [s.registry.threads.appendEvent("release.changed", null, { n: 1 }), other.threads.appendEvent("release.changed", null, { n: 2 }), s.registry.threads.appendEvent("release.changed", null, { n: 3 })];
  assert.deepEqual([(await stream.next()).id, (await stream.next()).id, (await stream.next()).id], within.map((e) => e.id), "and one committed between two of this process's in a batch");
});

test("an event follower that ends while its client is behind writes nothing when what it sent before drains", () => {
  const { open, followEvents } = eventStreams(60_000);
  // A response whose socket is full, so each write leaves the follower behind until the response drains.
  const writes: string[] = [];
  let full = true;
  const res = Object.assign(new EventEmitter(), {
    closed: false, writableEnded: false,
    get writableNeedDrain() { return full; },
    writeHead() { return res; },
    write(text: string) {
      assert.equal(res.writableEnded, false, `a write after the end: ${text}`);
      writes.push(text);
      return !full;
    },
    end() { res.writableEnded = true; },
    destroy() {},
  });
  const event = { id: "1", time: 1, thread: null, project: null, kind: "release.changed" as const, payload: {} };
  let reads = 0;
  followEvents(res as unknown as ServerResponse, laptop, { events: [event], watermark: "1" }, () => { reads++; return { events: [{ ...event, id: "2" }], watermark: "2" }; }, () => () => {}, () => true);
  assert.deepEqual(writes, [`id: 1\ndata: ${JSON.stringify(event)}\n\n`], "the follower stopped behind its client");
  for (const stream of open) stream.end();
  full = false;
  res.emit("drain");
  assert.equal(reads, 0, "the ended follower read nothing more");
  assert.equal(writes.length, 1);
});

test("an event follower open across a deploy drain gets every event in order, and the drain neither ends nor refuses it", async (t) => {
  const pings: (() => void)[] = [];
  const streamTimers: EventStreamTimers = {
    setTimeout,
    clearTimeout,
    setInterval(fn) {
      pings.push(fn);
      return fn as unknown as NodeJS.Timeout;
    },
    clearInterval(id) {
      const i = pings.indexOf(id as unknown as () => void);
      if (i !== -1) pings.splice(i, 1);
    },
  };
  const s = await testApi(t, { deployment, streamTimers });
  const stream = s.events("/v1/events?follow=true");
  t.after(() => stream.close());
  assert.equal((await s.call("PUT", "/v1/release", { commit: deployCommit })).status, 200);
  s.callAs("nFIREBAT" as TailnetNodeId);
  const report = (state: string) => s.call("POST", "/v1/deployer/report", { role: "control", commit: null, target: deployCommit, state, reason: null }, reporterHeaders);
  assert.equal((await report("waiting-for-idle")).status, 200);
  assert.equal((await s.call("POST", "/v1/deployer/drain", { commit: deployCommit }, reporterHeaders)).body.idle, true);
  assert.equal((await report("installing")).status, 200);
  s.callAs(laptop);
  assert.equal((await s.call("POST", "/v1/threads", {})).status, 409, "the drain holds");
  const during = s.events("/v1/events?follow=true&kind=release.changed");
  t.after(() => during.close());
  s.callAs("nFIREBAT" as TailnetNodeId);
  assert.equal((await s.call("POST", "/v1/deployer/drain", { commit: deployCommit, release: true }, reporterHeaders)).status, 200);
  assert.equal((await report("healthy")).status, 200);
  const states = async (reader: typeof stream, n: number) => {
    const seen: unknown[] = [];
    while (seen.length < n) seen.push((await reader.next()).payload.state ?? null);
    return seen;
  };
  assert.deepEqual(await states(stream, 4), [null, "waiting-for-idle", "installing", "healthy"], "the release asked for, then each report, in order");
  assert.deepEqual(await states(during, 4), [null, "waiting-for-idle", "installing", "healthy"], "a follower opened during the drain is served from the start");
  const ended = watch(stream.ended);
  for (const ping of [...pings]) ping();
  assert.equal(await ended(), false, "the follower stays open past the next ping");
});

test("a slow event follower gets every event once and in order, and one that stops reading is dropped after the stall limit with its place", async (t) => {
  const stalls: { fn: () => void; cleared: boolean }[] = [];
  const armed = () => stalls.filter((entry) => !entry.cleared);
  const streamTimers: EventStreamTimers = {
    setTimeout(fn) {
      const entry = { fn, cleared: false };
      stalls.push(entry);
      return entry as unknown as NodeJS.Timeout;
    },
    clearTimeout(id) {
      if (id !== undefined) (id as unknown as { cleared: boolean }).cleared = true;
    },
  };
  const s = await testApi(t, { streamStallMs: 1000, streamTimers });
  const slow = s.events("/v1/events?follow=true&kind=release.changed");
  t.after(() => slow.close());
  const firstId = s.registry.threads.appendEvent("release.changed", null, { n: 0 }).id;
  assert.equal((await slow.next()).id, firstId);
  slow.pause();
  // A megabyte each, so the paused client's socket fills in a few events and the follower stops partway through a batch.
  const ids = [firstId];
  for (let n = 1; n <= 12; n++) ids.push(s.registry.threads.appendEvent("release.changed", null, { n, pad: "x".repeat(1 << 20) }).id);
  // Each commit is sent as it comes, so wait until the server arms the stall timer, then resume before it fires.
  await until("the slow follower stalled", () => armed().length === 1);
  slow.resume();
  const seen = [firstId];
  while (seen.length < ids.length) seen.push((await slow.next()).id);
  assert.deepEqual(seen, ids, "each event once, in order");
  await until("draining cleared the stall timer", () => armed().length === 0);

  // From the latest event, so only the events below fill its socket and its stall starts once every place is taken.
  const stalled = s.events("/v1/events?follow=true&since=latest");
  await stalled.response;
  stalled.pause();
  // From the latest event too: a replay of the twelve megabytes above to each of them would outlast the stall limit
  // on a slow machine, and drop one before every place is taken.
  const others = [
    ...await streamsAs(s, [laptop], "/v1/events?follow=true&since=latest&kind=release.changed", maxStreamsPerCaller - 2),
    ...await streamsAs(s, [phone], "/v1/events?follow=true&since=latest&kind=release.changed"),
  ];
  t.after(() => { for (const other of others) other.close(); });
  assert.equal((await s.events("/v1/events?follow=true&kind=release.changed").response).statusCode, 503, "every place is taken");
  for (let n = 0; n < 24; n++) s.registry.threads.appendEvent("thread.failed", null, { n, pad: "x".repeat(1 << 20) });
  await until("the stalled follower armed its stall timer", () => armed().length === 1);
  armed()[0]!.fn();
  stalled.resume();
  assert.equal(await stalled.ended, "dropped", "the follower that stopped reading was dropped, which gave its place to the next");
  let freed!: ReturnType<typeof s.events>;
  await until("a place opened for the next follower", async () => {
    freed = s.events("/v1/events?follow=true&kind=release.changed");
    if ((await freed.response).statusCode === 200) return true;
    freed.close();
    return false;
  });
  t.after(() => freed.close());
});

test("event followers share the streams' places with thread streams, past which each is refused with its own error, and a thread's delete leaves them open", async (t) => {
  const s = await withThread(t);
  const { thread } = s;
  const followers = [...await streamsAs(s, [laptop], "/v1/events?follow=true"), ...await streamsAs(s, [phone], "/v1/events?follow=true", maxStreamsPerCaller - 1)];
  t.after(() => { for (const follower of followers) follower.close(); });
  s.callAs(phone);
  const page = s.events(`/v1/threads/${thread.id}/events`);
  await page.next();
  s.callAs(testbench);
  const follow = await s.call("GET", "/v1/events?follow=true");
  assert.deepEqual(follow, { status: 503, body: { error: "too many streams", code: null, retryable: false } });
  const threadStream = await s.call("GET", `/v1/threads/${thread.id}/events`);
  assert.deepEqual(threadStream, { status: 503, body: { error: `${maxStreams} streams are open, the most this control plane serves at once`, code: null, retryable: false } });
  assert.deepEqual(await s.call("GET", "/v1/events?since=-1&follow=true"), { status: 400, body: { error: "invalid event cursor", code: null, retryable: false } }, "a bad cursor is refused before the place is counted");
  s.callAs(laptop);
  assert.equal((await s.call("DELETE", `/v1/threads/${thread.id}`)).status, 200);
  assert.equal(await page.ended, "end");
  const after = s.registry.threads.appendEvent("release.changed", null, {});
  for (const follower of followers) assert.equal((await follower.next()).id, after.id, "every follower is still open after the delete");
  s.callAs(testbench);
  assert.equal((await s.events("/v1/events?follow=true").response).statusCode, 200, "the deleted thread's stream gave its place back, and the followers kept theirs");
});

test("one caller holds its share of the streams, past which its next is refused with its own error while another caller's opens", async (t) => {
  const s = await withThread(t);
  const held = await streamsAs(s, [laptop], "/v1/events?follow=true");
  t.after(() => { for (const stream of held) stream.close(); });
  const share = { status: 503, body: { error: `${maxStreamsPerCaller} streams of ${laptop} are open, the most one caller holds at once`, code: null, retryable: false } };
  assert.deepEqual(await s.call("GET", "/v1/events?follow=true"), share, "an event follower past the caller's share");
  assert.deepEqual(await s.call("GET", `/v1/threads/${s.thread.id}/events`), share, "a thread stream past the caller's share");
  s.callAs(phone);
  const other = s.events(`/threads/${s.thread.id}/stream`);
  t.after(() => other.close());
  assert.ok((await other.next()).convo !== undefined, "another caller's stream opens");
});

test("an event cursor older than what the log retains is refused with 409", async (t) => {
  const s = await testApi(t);
  for (let i = 0; i < 10_002; i++) s.registry.threads.appendEvent("release.changed", null, {});
  s.registry.threads.retainEvents();
  for (const path of ["/v1/events?since=1", "/v1/events?since=1&follow=true"]) {
    assert.deepEqual(await s.call("GET", path), { status: 409, body: { error: "event cursor expired; retained events cannot fill the gap", code: null, retryable: false } });
  }
});

test("an event read that fails for any other reason answers 500, not the expired cursor's 409", async (t) => {
  const s = await testApi(t);
  s.registry.threads.eventBatch = () => { throw new Error("database disk image is malformed"); };
  assert.deepEqual(await s.call("GET", "/v1/events?since=0"), { status: 500, body: { error: "database disk image is malformed", code: null, retryable: false } });
});

test("event followers replay a disconnect gap with since and filter without losing order", async (t) => {
  const s = await testApi(t);
  const first = s.registry.threads.appendEvent("release.changed", null, { state: "pending" });
  const stream = s.events("/v1/events?follow=true&kind=release.changed");
  assert.equal((await stream.next()).id, first.id);
  stream.close();
  const second = s.registry.threads.appendEvent("release.changed", null, { state: "installing" });
  s.registry.threads.appendEvent("thread.failed", null, {});
  const third = s.registry.threads.appendEvent("release.changed", null, { state: "healthy" });
  const resumed = s.events(`/v1/events?follow=true&kind=release.changed&since=${first.id}`);
  t.after(() => resumed.close());
  assert.deepEqual([await resumed.next(), await resumed.next()].map((e) => e.id), [second.id, third.id]);
  const fourth = s.registry.threads.appendEvent("release.changed", null, { state: "pending" });
  assert.equal((await resumed.next()).id, fourth.id);
  assert.equal((await s.call("GET", "/v1/events?since=-1")).status, 400);
  assert.equal((await s.call("GET", "/v1/events?kind=unknown")).status, 400);
});

test("a quiet filtered stream scans past unrelated events and survives retention rollover", async (t) => {
  const s = await testApi(t);
  const reading = s.events("/v1/events?follow=true&kind=session.turn-ended");
  t.after(() => reading.close());
  let last = "0";
  for (let batch = 0; batch < 3; batch++) {
    for (let i = 0; i < 5000; i++) {
      last = s.registry.threads.appendEvent("release.changed", null, {}).id;
      if (i % 100 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    await until("the stream sent its scanned watermark", () => reading.cursor() === last);
  }
  assert.equal(reading.queued(), 0, "no matching events yet");
  reading.close();
  const matching = s.registry.threads.appendEvent("session.turn-ended", null, {});
  const resumed = s.events(`/v1/events?follow=true&kind=session.turn-ended&since=${reading.cursor()}`);
  t.after(() => resumed.close());
  assert.equal((await resumed.next()).id, matching.id);
});
