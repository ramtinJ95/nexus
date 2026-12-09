/**
 * nexus watch and nexus conversation, against the control plane's real API with a fake harness behind it. src/test-
 * support/cli-kit.ts says when a test runs the CLI in its own process and when as a child.
 */
import { operator } from "../control/people.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import type { Thread } from "../control/thread-store.ts";
import { claudeWorkerAt } from "../test-support/registry-kit.ts";
import type { TailnetNodeId } from "../foundation/ids.ts";
import { transcriptStart, type WorkerEntry } from "../control/claude-transcript.ts";
import { tempDir, until } from "../test-support/kit.ts";
import { cli, node, setup, at, claudeWatched } from "../test-support/cli-kit.ts";
import { watchCommands } from "./commands/watch.ts";

/** The JSON lines a watch prints, one at a time. */
function watchLines(t: TestContext, s: Awaited<ReturnType<typeof setup>>, args: readonly string[], interval = 50) {
  return jsonLines(t, s, ["watch", ...args, "--json", "--interval", String(interval)]);
}

/** How long a wait for output or an exit takes to fail. It only ends a hang: a loaded suite can take seconds over what takes milliseconds alone. */
const hangMs = 60_000;

/** What `work` answers, or once `hangMs` pass a failure that says what is missing, given how long it waited. */
async function within<T>(work: Promise<T>, missing: (waited: string) => string): Promise<T> {
  const timeout = AbortSignal.timeout(hangMs);
  return await Promise.race([work, once(timeout, "abort").then(() => assert.fail(missing(`within ${hangMs / 1000} s`)))]);
}

/** The JSON lines a run of the CLI prints, one at a time, or its text lines with `parse` as given. */
function jsonLines(t: TestContext, s: Awaited<ReturnType<typeof setup>>, args: readonly string[], parse: (line: string) => any = JSON.parse) {
  const child = spawn(process.execPath, [cli, ...args], { env: s.env() });
  t.after(() => { child.kill(); });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const exit = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  /**
   * The lines up to and with the first that `wanted` takes, or with `wanted` null every line until the output ends.
   * A wait that misses its line fails naming `what` it waited for.
   */
  async function upTo(what: string, wanted: ((line: any) => boolean) | null): Promise<any[]> {
    const raw: string[] = [];
    const read: any[] = [];
    const missed = (how: string) => `${args[0]} ${how}. It printed meanwhile:\n${raw.join("\n")}\nstderr: ${stderr}`;
    return await within((async () => {
      for (;;) {
        const line = await lines.next();
        if (line.done) {
          assert.ok(wanted === null, missed(`ended before it printed ${what}`));
          return read;
        }
        raw.push(line.value);
        read.push(parse(line.value));
        if (wanted?.(read.at(-1)) === true) return read;
      }
    })(), (waited) => missed(`printed no ${what} ${waited}`));
  }
  return {
    child,
    next: async (what = "line"): Promise<any> => (await upTo(what, () => true))[0],
    upTo: (what: string, wanted: (line: any) => boolean) => upTo(what, wanted),
    rest: (what: string) => upTo(what, null),
    /** The code and signal the command exits with. */
    exited: () => within(exit, (waited) => `${args[0]} did not exit ${waited}. stderr: ${stderr}`),
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

/**
 * One whole run of the CLI. It runs as a child, not in this process as the kit's runs do, so a run that never ends
 * fails the wait for it, and the test's end kills it rather than leave it to keep this process alive.
 */
async function ran(t: TestContext, s: Awaited<ReturnType<typeof setup>>, args: readonly string[]) {
  const run = jsonLines(t, s, args, (line) => line);
  await run.rest("end of its output");
  const [code] = await run.exited();
  return { code, stdout: run.stdout(), stderr: run.stderr() };
}

/** An entry as pi-durable serves it, holding one user message. */
const userEntry = (id: number, text: string) => ({ id, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: text, timestamp: 0 }] }) as never;

/** The run in flight with this partial answer, as pi-durable's live document holds it. */
const streaming = (partial: string) => ({ run: { taskId: 1, inputs: [] }, tools: [], generation: { message: { role: "assistant", content: [{ type: "text", text: partial }] } } });
const claudeRecords = {
  prompt: { type: "user", timestamp: at(1), origin: { kind: "human" }, message: { role: "user", content: "Count the lines of hello.py" } },
  call: { type: "assistant", timestamp: at(2), message: { model: "claude-opus-5-5", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "wc -l hello.py" } }] } },
  failed: { type: "user", timestamp: at(3), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "wc: hello.py: No such file", is_error: true }] } },
  reply: { type: "assistant", timestamp: at(4), message: { model: "claude-opus-5-5", content: [{ type: "text", text: "There is no hello.py." }] } },
  pr: { type: "pr-link", sessionId: "s1", prNumber: 7, prUrl: "https://github.com/octocat/Spoon-Knife/pull/7", prRepository: "octocat/Spoon-Knife", timestamp: at(5) },
};
const jsonl = (...records: object[]) => records.map((r) => `${JSON.stringify(r)}\n`).join("");

/** Runs `args` with its output in a file under a shell, kills the shell once the output has `ready`, and answers how long the orphan outlived it. */
async function orphanLife(t: TestContext, s: Awaited<ReturnType<typeof setup>>, args: readonly string[], ready: string): Promise<{ elapsedMs: number; requestsAfterKill: number }> {
  const out = join(await tempDir("nexus-orphan-", t), "out");
  const sh = spawn("sh", ["-c", `"$0" "$@" > "${out}" 2>&1 & echo $!; wait`, process.execPath, cli, ...args], { env: s.env() });
  t.after(() => { sh.kill("SIGKILL"); });
  const [pidLine] = await within(once(sh.stdout, "data"), (waited) => `the shell printed no line with the PID of what it started ${waited}`) as [Buffer];
  const pid = Number(pidLine.toString().trim());
  t.after(() => { try { process.kill(pid); } catch {} });
  await until(`${args[0]} printed ${ready}`, async () => (await readFile(out, "utf8").catch(() => "")).includes(ready));
  const requestsAtKill = s.requests();
  sh.kill("SIGKILL");
  await within(once(sh, "exit"), (waited) => `the killed shell did not exit ${waited}`);
  const killed = Date.now();
  await until(`the orphaned ${args[0]} exited`, async () => {
    try {
      process.kill(pid, 0);
      // A container's PID 1 may leave an exited orphan as a zombie.
      return /\) Z /.test(await readFile(`/proc/${pid}/stat`, "utf8").catch(() => ""));
    } catch { return true; }
  });
  return { elapsedMs: Date.now() - killed, requestsAfterKill: s.requests() - requestsAtKill };
}

test("watch prints the backlog, then each new entry and state change, and ends when the thread is deleted", async (t) => {
  const s = await setup(t);
  const thread: Thread = await s.json(["start", "--project", "acme", "--message", "hi"]);
  const watch = watchLines(t, s, [thread.id]);

  const first = await watch.next();
  assert.deepEqual([first.type, first.entries.map((e: any) => [e.entry.id, e.entry.kind, e.text])], ["reset", [[1, "pi.user", "> hi"]]], "the first poll prints the context whole");
  const state = { type: "state", thread: thread.id, status: "active", run: "idle", parkedTasks: 0, queued: 0, pylon: "unknown", failed: null, ports: [] };
  assert.deepEqual(await watch.next(), state);
  const quiet = { type: "live", thread: thread.id, queued: [], tools: [], partial: null, retry: null };
  assert.deepEqual(await watch.next(), quiet, "the run in flight follows the first state");

  s.fake.transcript(thread.id).messages.push({
    role: "assistant", content: [{ type: "text", text: "On it." }, { type: "toolCall", id: "c1", name: "bash", arguments: { command: "npm test" } }],
    stopReason: "toolUse", timestamp: Date.now(),
  } as never);
  s.fake.commit(thread.id);
  const answer = await watch.next();
  assert.deepEqual([answer.type, answer.entry.id, answer.text], ["entry", 2, 'On it.\n[tool] bash {"command":"npm test"}']);

  s.fake.transcript(thread.id).docs["pi.live"] = {
    run: { taskId: 1, inputs: [] },
    tools: [{ callId: "c1", status: "running", output: "PASS 3/9" }, { callId: "c0", status: "done", output: "old" }],
    generation: { message: { role: "assistant", content: [{ type: "text", text: "Tests are " }, { type: "text", text: "running." }] }, retry: { error: "overloaded" } },
  };
  s.fake.transcript(thread.id).docs["pi.inbox"] = { items: [{ id: 9, mode: "followUp", content: "and then?" }, { id: 10, mode: "write", content: "x" }] };
  s.fake.commit(thread.id);
  assert.deepEqual(await watch.next(), { ...state, run: "working", queued: 1 });
  assert.deepEqual(await watch.next(), {
    ...quiet, queued: ["and then?"], tools: [{ callId: "c1", output: "PASS 3/9" }], partial: "Tests are running.", retry: "overloaded",
  }, "live carries the queued texts, the running tools' output, the streaming answer and a pending retry");

  await s.json(["delete", thread.id]);
  assert.deepEqual(await watch.next(), { ...state, run: "idle", status: "deleted", queued: 0 }, "a deleted thread has no conversation to be busy");
  assert.deepEqual(await watch.exited(), [0, null]);
});

test("a watch whose consumer is killed outright exits, though an idle thread never writes to the dead pipe", async (t) => {
  const s = await setup(t);
  const thread: Thread = await s.json(["start", "--project", "acme", "--title", "idle"]);
  const out = join(await tempDir("nexus-orphan-", t), "watch.jsonl");
  // The shell starts the watch with its output in a file, so killing the shell leaves no pipe for the watch to find closed.
  const sh = spawn("sh", ["-c", `"$0" "$1" watch "$2" --json --interval 50 > "$3" 2>&1 & echo $!; wait`, process.execPath, cli, thread.id, out], { env: s.env() });
  t.after(() => { sh.kill("SIGKILL"); });
  const [pidLine] = await within(once(sh.stdout, "data"), (waited) => `the shell printed no line with the PID of what it started ${waited}`) as [Buffer];
  const pid = Number(pidLine.toString().trim());
  t.after(() => { try { process.kill(pid); } catch {} });
  const alive = async () => {
    try {
      process.kill(pid, 0);
      // A container's PID 1 may leave an exited orphan as a zombie.
      const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
      return !/\) Z /.test(stat);
    } catch { return false; }
  };
  // The deadlines only end a hang: a loaded suite can take seconds over what takes milliseconds alone.
  for (const deadline = Date.now() + 60_000; !(await readFile(out, "utf8").catch(() => "")).includes('"type":"state"');) {
    assert.ok(Date.now() < deadline, "the watch printed the thread's state");
    await new Promise((r) => setTimeout(r, 50));
  }
  sh.kill("SIGKILL");
  await within(once(sh, "exit"), (waited) => `the killed shell did not exit ${waited}`);
  for (const deadline = Date.now() + 60_000; await alive();) {
    assert.ok(Date.now() < deadline, "the orphaned watch exited");
    await new Promise((r) => setTimeout(r, 50));
  }
});

test("watch prints the whole context again when it changes other than by an append", async (t) => {
  const s = await setup(t);
  const thread: Thread = await s.json(["start", "--project", "acme", "--message", "one"]);
  await s.json(["send", thread.id, "two"]);
  const transcript = s.fake.transcript(thread.id);
  const watch = watchLines(t, s, [thread.id]);
  const ids = (event: any) => [event.type, event.entries?.map((e: any) => e.entry.id) ?? event.entry.id];
  assert.deepEqual(ids(await watch.next()), ["reset", [1, 2]]);
  assert.equal((await watch.next()).type, "state");
  assert.equal((await watch.next()).type, "live");

  // A new head marker leads the active context, ahead of entries older than itself.
  transcript.entries = [userEntry(12, "summary"), userEntry(10, "one")];
  s.fake.commit(thread.id);
  const reordered = await watch.next();
  assert.deepEqual(ids(reordered), ["reset", [12, 10]]);
  assert.deepEqual(reordered.entries.map((e: any) => e.text), ["> summary", "> one"]);
  transcript.entries = [...transcript.entries, userEntry(14, "three")];
  s.fake.commit(thread.id);
  assert.deepEqual(ids(await watch.next()), ["entry", 14], "an append to the new context is one entry");

  // A compaction drops what it summarized.
  transcript.entries = [userEntry(15, "compacted"), userEntry(14, "three")];
  s.fake.commit(thread.id);
  assert.deepEqual(ids(await watch.next()), ["reset", [15, 14]]);
  transcript.entries = [userEntry(15, "compacted")];
  s.fake.commit(thread.id);
  assert.deepEqual(ids(await watch.next()), ["reset", [15]], "a context that lost its last entry is printed whole");
});

test("watch prints each commit of the run as it streams, between polls, and an answer's entry before the live event that drops it", async (t) => {
  const s = await setup(t);
  const thread: Thread = await s.json(["start", "--project", "acme", "--message", "hi"]);
  // One poll in the whole test, so everything after the first prints comes from the stream.
  const watch = watchLines(t, s, [thread.id], 600_000);
  assert.equal((await watch.next()).type, "reset");
  assert.equal((await watch.next()).type, "state");
  assert.equal((await watch.next()).partial, null);

  const transcript = s.fake.transcript(thread.id);
  transcript.docs["pi.live"] = streaming("The");
  s.fake.commit(thread.id);
  assert.deepEqual(await watch.next(), { type: "state", thread: thread.id, status: "active", run: "working", parkedTasks: 0, queued: 0, pylon: "unknown", failed: null, ports: [] });
  assert.equal((await watch.next()).partial, "The");
  for (const partial of ["The build", "The build passes", "The build passes."]) {
    transcript.docs["pi.live"] = streaming(partial);
    s.fake.commit(thread.id);
    assert.deepEqual(await watch.next(), { type: "live", thread: thread.id, queued: [], tools: [], partial, retry: null }, "each commit of the partial is one live event");
  }

  // pi-durable commits the answer and clears the live document together.
  transcript.messages.push({ role: "assistant", content: [{ type: "text", text: "The build passes." }], stopReason: "stop", timestamp: Date.now() } as never);
  transcript.docs["pi.live"] = {};
  s.fake.commit(thread.id);
  const answer = await watch.next();
  assert.deepEqual([answer.type, answer.text], ["entry", "The build passes."]);
  assert.equal((await watch.next()).run, "idle");
  assert.equal((await watch.next()).partial, null, "the partial goes once its entry is printed");
});

test("watch opens a dropped stream again, reports the outage once, and prints the state again when the control plane is back", async (t) => {
  const s = await setup(t);
  const thread: Thread = await s.json(["start", "--project", "acme", "--message", "hi"]);
  const watch = watchLines(t, s, [thread.id]);
  assert.equal((await watch.next()).type, "reset");
  const state = await watch.next();
  assert.equal((await watch.next()).type, "live");
  assert.equal(s.fake.watching(thread.id), 1);

  const restart = await s.stop();
  const errors = [await watch.next()];
  // The poll and the stream both retry while it is down, every 50 ms.
  const tried = s.proxy.connects.length;
  await until("the watch retried a few times", () => s.proxy.connects.length >= tried + 6);
  await restart();
  const since = await watch.upTo("state after the outage", (line) => line.type !== "error");
  errors.push(...since.slice(0, -1));
  const back = since.at(-1);
  assert.ok(errors.every((e) => e.type === "error" && e.kind === "unreachable"), JSON.stringify(errors));
  assert.equal(new Set(errors.map((e) => e.message)).size, errors.length, "each message is reported once, whichever source failed with it");
  assert.deepEqual(back, state, "the state again says the control plane is back");

  s.fake.transcript(thread.id).docs["pi.live"] = streaming("Back");
  s.fake.commit(thread.id);
  assert.equal((await watch.next()).run, "working");
  assert.equal((await watch.next()).partial, "Back", "the stream follows the control plane that came back");
  assert.equal(s.fake.watching(thread.id), 1, "the old stream's watch stopped when its connection dropped");
});

test("watch follows a Claude worker's transcript: the entries whole, then each new one as Claude writes it, and whether Claude works", async (t) => {
  const s = await setup(t);
  const c = await claudeWatched(t, s);
  await writeFile(c.transcript, jsonl(claudeRecords.prompt));
  // The conversation route reads the transcript, so the stream's first frame holds what that read found.
  assert.equal((await s.json(["conversation", c.thread.id])).entries.length, 1);
  const watch = watchLines(t, s, [c.thread.id]);

  assert.deepEqual(await watch.next(), {
    type: "worker-reset", thread: c.thread.id, session: "s1", dropped: 0,
    entries: [{ entry: { kind: "prompt", at: Date.parse(at(1)), text: "Count the lines of hello.py", from: "person" }, text: "> Count the lines of hello.py" }],
  });
  const state = { type: "state", thread: c.thread.id, status: "active", run: "idle", parkedTasks: 0, queued: 0, pylon: "running", failed: null, ports: [] };
  assert.deepEqual(await watch.next(), state);
  const quiet = { type: "live", thread: c.thread.id, queued: [], tools: [], partial: null, retry: null };
  assert.deepEqual(await watch.next(), quiet);

  c.report("session.turn-started");
  assert.deepEqual(await watch.next(), { ...state, run: "working" });
  await appendFile(c.transcript, jsonl(claudeRecords.call));
  c.report("session.turn-started");
  const call = await watch.next();
  assert.deepEqual([call.type, call.entry.kind, call.text], ["worker-entry", "tool", '[tool] Bash {"command":"wc -l hello.py"}']);
  assert.deepEqual(await watch.next(), { ...quiet, tools: [{ callId: "t1", output: "" }] }, "the turn's call runs until its result");

  await appendFile(c.transcript, jsonl(claudeRecords.failed, claudeRecords.reply, claudeRecords.pr, { ...claudeRecords.pr, timestamp: at(6) }));
  c.report("session.turn-ended");
  const texts: string[] = [];
  let idle = false;
  await watch.upTo("fourth entry and the idle state", (line) => {
    if (line.type === "worker-entry") texts.push(line.text);
    idle ||= line.type === "state" && line.run === "idle";
    return texts.length >= 4 && idle;
  });
  assert.deepEqual(texts, ["[tool error] wc: hello.py: No such file", "There is no hello.py.", "[pull request] Opened pull request #7: https://github.com/octocat/Spoon-Knife/pull/7", ""],
    "a pull request Claude Code names again prints nothing the second time");

  const restart = await s.stop();
  await restart();
  await appendFile(c.transcript, jsonl({ ...claudeRecords.reply, timestamp: at(7), message: { model: "claude-opus-5-5", content: [{ type: "text", text: "Done." }] } }));
  c.report("session.turn-ended");
  const since = await watch.upTo("entry Claude wrote since", (line) => line.type === "worker-entry");
  assert.ok(!since.some((line) => line.type === "worker-reset"), "a reconnect prints no entry again");
  assert.equal(since.at(-1).text, "Done.", "only the entry Claude wrote since");

  await s.json(["delete", c.thread.id]);
  await watch.upTo("deleted state", (line) => line.type === "state" && line.status === "deleted");
  assert.deepEqual(await watch.exited(), [0, null]);
});

test("watch prints one new entry past the kept 3,000 of a Claude transcript, across a reconnect too", async (t) => {
  const s = await setup(t);
  const thread: Thread = await s.json(["start", "--project", "acme", "--claude", "count the lines"]);
  claudeWorkerAt(s.registry, thread.id, "started", { session: "s1" });
  const prompt = (n: number): WorkerEntry => ({ kind: "prompt", at: n, text: `prompt ${n}`, from: "person" });
  let offset = 0;
  const read = (entries: WorkerEntry[]) => {
    const from = { ...transcriptStart, offset };
    offset += entries.length;
    assert.ok(s.registry.threads.appendClaudeRead(thread.id, { session: "s1", from, entries, cursor: { ...transcriptStart, offset }, reset: false, readAt: Date.now() }));
  };
  let sequence = 0;
  const report = (kind: "session.turn-started" | "session.turn-ended") => s.registry.threads.reportSession(node, { sequence: ++sequence, pylon: thread.pylonId, time: Date.now(), event: { kind, session: "s1" } });
  read(Array.from({ length: 3000 }, (_, i) => prompt(i)));
  const watch = watchLines(t, s, [thread.id]);
  const first = await watch.next();
  assert.deepEqual([first.type, first.entries.length, first.dropped], ["worker-reset", 3000, 0]);
  const next = async (what: string) => {
    const since = await watch.upTo("new entry", (line) => line.type === "worker-entry");
    assert.ok(!since.some((line) => line.type === "worker-reset"), what);
    return since.at(-1).entry;
  };

  read([prompt(3000)]);
  report("session.turn-started");
  assert.deepEqual(await next("an entry past the kept 3,000 is no reset"), prompt(3000));
  const restart = await s.stop();
  await restart();
  read([prompt(3001)]);
  report("session.turn-ended");
  assert.deepEqual(await next("a reconnect at the limit prints no entry again"), prompt(3001));
  const reread = await s.json(["conversation", thread.id]);
  assert.deepEqual([reread.entries.length, reread.dropped], [3000, 2]);
});

test("watch's text says a Claude transcript was replaced only when it printed some of it, not when the worker's first session starts", async (t) => {
  const s = await setup(t);
  const c = await claudeWatched(t, s, false);
  const watch = jsonLines(t, s, ["watch", c.thread.id, "--interval", "50"], (line) => line);
  assert.equal(await watch.next(), "-- active, pylon running");
  await writeFile(c.transcript, jsonl(claudeRecords.prompt));
  claudeWorkerAt(s.registry, c.thread.id, "started", { session: "s1" });
  c.report("session.turn-started");
  const printed = await watch.upTo("line > Count the lines of hello.py", (line) => line === "> Count the lines of hello.py");
  assert.ok(!printed.some((line) => line.includes("replaced")), printed.join("\n"));
});

test("watch ends with the API's exit code when it refuses the stream", async (t) => {
  const s = await setup(t);
  const thread: Thread = await s.json(["start", "--project", "acme", "--title", "x"]);
  s.callAs("nSTRANGER" as TailnetNodeId);
  const res = await ran(t, s, ["watch", thread.id, "--json", "--interval", "50"]);
  assert.equal(res.code, 3, res.stderr);
  assert.equal(JSON.parse(res.stderr).kind, "refused");
});

test("a bare thread has no conversation to print, send to or watch", async (t) => {
  const s = await setup(t);
  const bare = await s.startThread({ request: { project: "acme", title: "Check" }, caller: "nLAPTOP", owner: operator, role: "check" });
  const refused = { code: 5, stdout: "", stderr: `nexus: thread ${bare.id} has no conversation\n` };
  const run = async (args: string[]) => {
    const { code, stdout, stderr } = await s.nexus(args);
    return { code, stdout, stderr };
  };
  assert.deepEqual(await run(["conversation", bare.id]), refused);
  assert.deepEqual(await run(["send", bare.id, "hi"]), refused);
  assert.deepEqual(await run(["abort", bare.id]), refused);
  const watch = watchLines(t, s, [bare.id]);
  const printed = [await watch.next()];
  await s.json(["delete", bare.id]);
  printed.push(...await watch.upTo("deleted state", (line) => line.type === "state" && line.status === "deleted"));
  assert.deepEqual((await watch.exited())[0], 0);
  assert.deepEqual(printed.map((l) => `${l.type} ${l.status ?? ""}`), ["reset ", "state active", "live ", "state deleted"], "a bare thread's watch prints its state and an empty conversation, and ends once it is deleted");
});

test("a watch or events --follow whose parent is killed exits within about a second, however long the watch's interval", async (t) => {
  const s = await setup(t);
  const thread: Thread = await s.json(["start", "--project", "acme", "--title", "idle"]);
  // Loose real-time bounds for a real child process checking process.ppid every 1 s, with an interval far above the hang guard.
  const watchExit = await orphanLife(t, s, ["watch", thread.id, "--json", "--interval", "3600000"], '"type":"state"');
  assert.ok(watchExit.elapsedMs < 10_000, `the orphaned watch took ${watchExit.elapsedMs} ms to exit`);
  assert.equal(watchExit.requestsAfterKill, 0, "the watch exited without waiting out its interval");
  s.registry.threads.appendEvent("release.changed", null, { state: "pending" });
  const eventsExit = await orphanLife(t, s, ["events", "--follow"], "release.changed");
  assert.ok(eventsExit.elapsedMs < 10_000, `the orphaned events --follow took ${eventsExit.elapsedMs} ms to exit`);
});

test("a watch whose reader closed the pipe exits 0 when the thread's deletion ends it", async (t) => {
  const s = await setup(t);
  const thread: Thread = await s.json(["start", "--project", "acme", "--title", "closing"]);
  const watch = watchLines(t, s, [thread.id]);
  assert.equal((await watch.next()).type, "reset");
  watch.child.stdout.destroy();
  await s.json(["delete", thread.id]);
  assert.deepEqual(await watch.exited(), [0, null]);
});

/** The agent's answer, as pi-durable commits it once its run ends. */
const answered = (s: Awaited<ReturnType<typeof setup>>, id: string, text: string) => {
  s.fake.transcript(id).messages.push({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: 0 } as never);
  delete s.fake.transcript(id).docs["pi.live"];
  s.fake.commit(id);
};

test("send --watch --json prints the send's reply as one line, then the watch stream, and exits 0 once the run that took the message replied", async (t) => {
  const s = await setup(t);
  const thread: Thread = await s.json(["start", "--project", "acme", "--message", "hi"]);
  const sending = jsonLines(t, s, ["send", thread.id, "Count the lines", "--watch", "--json", "--interval", "50"]);
  const next = () => sending.next();

  assert.equal((await next()).type, undefined, "the send's reply comes first, as one line");
  const reset = await next();
  assert.deepEqual([reset.type, reset.entries.map((e: any) => e.text)], ["reset", ["> hi", "> Count the lines"]], "the stream is the watch's, backlog and all");
  assert.equal((await next()).run, "idle");
  await next();

  s.fake.transcript(thread.id).docs["pi.live"] = streaming("Counting");
  s.fake.commit(thread.id);
  await sending.upTo("working state", (line) => line.type === "state" && line.run === "working");
  answered(s, thread.id, "hello.py has 3 lines.");
  await sending.upTo("answer's entry", (line) => line.type === "entry");
  s.registry.threads.recordReply(thread.id, Date.UTC(2026, 10, 9));
  assert.deepEqual(await sending.exited(), [0, null]);
});

test("send --watch prints the run from the sent message on, though the reply came before the watch opened", async (t) => {
  const s = await setup(t);
  const thread: Thread = await s.json(["start", "--project", "acme", "--message", "hi"]);
  const release = s.fake.holdWatches();
  const sent = ran(t, s, ["send", thread.id, "Count the lines", "--watch", "--interval", "50"]);
  await until("the message reached the agent", async () => s.fake.transcript(thread.id).messages.length === 2);
  answered(s, thread.id, "hello.py has 3 lines.");
  s.registry.threads.recordReply(thread.id, Date.UTC(2026, 10, 9));
  release();
  const res = await sent;
  assert.equal(res.code, 0, res.stderr);
  assert.equal(res.stdout, `Sent to ${thread.id}.\n> Count the lines\nhello.py has 3 lines.\n-- active, pylon unknown\n-- It replied.\n`);
});

test("watch --until-idle exits 10 when the run parks, 12 when the thread asks the person, and 11 when the worker fails", async (t) => {
  const s = await setup(t);
  const firstState = async (watch: ReturnType<typeof watchLines>) => {
    await watch.upTo("first state", (line) => line.type === "state");
  };

  const parks: Thread = await s.json(["start", "--project", "acme", "--message", "hi"]);
  const parking = watchLines(t, s, [parks.id, "--until-idle"]);
  await firstState(parking);
  s.fake.park(parks.id, 2);
  assert.deepEqual(await parking.exited(), [10, null]);

  const asks: Thread = await s.json(["start", "--project", "acme", "--message", "hi"]);
  s.registry.questions.askQuestion({ kind: "judgment", id: "qn-before", thread: asks.id, text: "Asked before the watch", options: ["Yes"], reserved: null, answerer: "person", askedAt: 1, failure: 0 });
  const asking = watchLines(t, s, [asks.id, "--until-idle"]);
  await firstState(asking);
  s.registry.questions.askQuestion({ kind: "judgment", id: "qn-new", thread: asks.id, text: "Start the next brief?", options: ["Yes", "No"], reserved: null, answerer: "person", askedAt: 2, failure: 0 });
  assert.deepEqual(await asking.exited(), [12, null], "a question asked since the watch began ends it at once, while an older one ends it only at the run's end");

  const c = await claudeWatched(t, s, false);
  const failing = watchLines(t, s, [c.thread.id, "--until-idle"]);
  await firstState(failing);
  claudeWorkerAt(s.registry, c.thread.id, "failed", { message: "claude exited" });
  assert.deepEqual(await failing.exited(), [11, null]);
});

test("conversation --last prints only the newest reply, and --last N the newest N entries", async (t) => {
  const s = await setup(t);
  const thread: Thread = await s.json(["start", "--project", "acme", "--message", "hi"]);
  answered(s, thread.id, "First answer.");
  s.fake.transcript(thread.id).messages.push(
    { role: "user", content: "And the tests?", timestamp: 0 } as never,
    { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "npm test" } }], stopReason: "toolUse", timestamp: 0 } as never,
  );
  s.fake.commit(thread.id);
  answered(s, thread.id, "They pass.");

  const reply = await s.nexus(["conversation", thread.id, "--last"]);
  assert.deepEqual([reply.code, reply.stdout], [0, "They pass.\n"]);
  const three = await s.nexus(["conversation", thread.id, "--last", "3"]);
  assert.deepEqual([three.code, three.stdout], [0, '> And the tests?\n\n[tool] bash {"command":"npm test"}\n\nThey pass.\n']);
  assert.deepEqual((await s.json(["conversation", thread.id, "--last"])).entries.map((e: any) => e.id), [5], "--json keeps the view's shape, with only the entries picked");
  assert.equal((await s.nexus(["conversation", thread.id, "3"])).code, 64, "a count needs --last");
});

test("start --watch follows the first message's run until it replies, and needs a first message to wait for", async (t) => {
  const s = await setup(t);
  assert.equal((await ran(t, s, ["start", "--project", "acme", "--title", "quiet", "--watch"])).code, 64);
  assert.equal((await s.nexus(["start", "--project", "acme", "--message", "hi", "--interval", "50"])).code, 64);
  assert.deepEqual(await s.json(["threads"]), [], "a bad flag starts nothing");
  const release = s.fake.holdWatches();
  const started = ran(t, s, ["start", "--project", "acme", "--message", "Count the lines", "--watch", "--interval", "50"]);
  let id = "";
  await until("the thread started", async () => {
    id = (await s.json(["threads"]))[0]?.id ?? "";
    return id !== "" && s.fake.transcript(id).messages.length === 1;
  });
  answered(s, id, "hello.py has 3 lines.");
  s.registry.threads.recordReply(id as never, Date.UTC(2026, 10, 9));
  release();
  const res = await started;
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /^Started th-[0-9a-f]+ on acme: Count the lines\nSent the first message\.\n> Count the lines\nhello\.py has 3 lines\.\n-- active, pylon unknown\n-- It replied\.\n$/);
});

const apiErrors = (await readFile(new URL("../fixtures/claude-api-errors.jsonl", import.meta.url), "utf8")).split("\n").filter((line) => line !== "").map((line) => JSON.parse(line));
/** The first fixture record stops a turn on its usage limit, and the fourth on an overloaded model, at `at(3)` here. */
const usageStop = { ...apiErrors[0], timestamp: at(3) };
const modelError = { ...apiErrors[3], timestamp: at(3) };

/**
 * A Claude worker's turn from `at(2)` to `at(4)`, which writes `records`, watched with --until-idle from before it
 * starts. The pylon's reads are held from the turn's records until the stream says the turn ended. `before` runs
 * before the watch starts, and `then` once the reads go on. Answers the text of each entry printed and the exit code.
 */
async function claudeTurn(t: TestContext, s: Awaited<ReturnType<typeof setup>>, records: object[], before = (_: string) => {}, then = async (_: Awaited<ReturnType<typeof claudeWatched>>) => {}) {
  const c = await claudeWatched(t, s);
  await writeFile(c.transcript, jsonl(claudeRecords.prompt));
  assert.equal((await s.json(["conversation", c.thread.id])).entries.length, 1);
  before(c.thread.id);
  const watch = watchLines(t, s, [c.thread.id, "--until-idle"]);
  await watch.upTo("first live event", (line) => line.type === "live");
  c.report("session.turn-started", Date.parse(at(2)));
  await watch.upTo("working state", (line) => line.type === "state" && line.run === "working");

  const release = c.holdReads();
  await appendFile(c.transcript, jsonl(...records));
  c.report("session.turn-ended", Date.parse(at(4)));
  const lines = await watch.upTo("idle state", (line) => line.type === "state" && line.run === "idle");
  release();
  await then(c);
  lines.push(...await watch.rest("rest of the run and the end of the output"));
  return { texts: lines.flatMap((l) => l.type === "worker-entry" && l.text !== "" ? [l.text] : []), code: (await watch.exited())[0] };
}

test("watch --until-idle prints the reply a Claude turn wrote before it exits, though the stream says the turn ended before the transcript is read", async (t) => {
  const s = await setup(t);
  assert.deepEqual(await claudeTurn(t, s, [claudeRecords.reply]), { texts: ["There is no hello.py."], code: 0 });
});

test("watch --until-idle prints a Claude reply before it exits 12 on a decision the person owes from before the wait", async (t) => {
  const s = await setup(t);
  const asked = (thread: string) => s.registry.questions.askQuestion({ kind: "judgment", id: "qn-old", thread: thread as never, text: "Start the next brief?", options: ["Yes"], reserved: null, answerer: "person", askedAt: 1, failure: 0 });
  assert.deepEqual(await claudeTurn(t, s, [claudeRecords.reply], asked), { texts: ["There is no hello.py."], code: 12 });
});

test("watch --until-idle exits 12 when a Claude turn stops on its usage limit, since the person resumes it after the reset", async (t) => {
  const s = await setup(t);
  assert.equal((await claudeTurn(t, s, [usageStop])).code, 12);
});

/**
 * A Claude worker's turn from `at(2)` to `at(4)` that dies on a model error, watched in text with --until-idle.
 * `before` runs before the watch starts, and `act` once the watch says it waits for Nexus to resume the turn.
 * Answers the watch's lines and its exit code.
 */
async function claudeDeath(t: TestContext, s: Awaited<ReturnType<typeof setup>>, before: (thread: string) => void, act: (c: Awaited<ReturnType<typeof claudeWatched>>) => Promise<void>) {
  const c = await claudeWatched(t, s);
  await writeFile(c.transcript, jsonl(claudeRecords.prompt));
  assert.equal((await s.json(["conversation", c.thread.id])).entries.length, 1);
  before(c.thread.id);
  const watch = jsonLines(t, s, ["watch", c.thread.id, "--until-idle", "--interval", "50"], (line) => line);
  const printed: string[] = [];
  const upTo = async (what: string, wanted: (line: string) => boolean) => { printed.push(...await watch.upTo(what, wanted)); };
  await upTo("line with pylon running", (line) => line.includes("pylon running"));
  c.report("session.turn-started", Date.parse(at(2)));
  await upTo("line ending agent working", (line) => line.endsWith("agent working"));
  await appendFile(c.transcript, jsonl(modelError));
  c.report("session.turn-ended", Date.parse(at(4)));
  await upTo("line -- Its turn died: ... Waiting for Nexus to resume it", (line) => line.startsWith("-- Its turn died:") && line.endsWith("Waiting for Nexus to resume it"));
  await act(c);
  printed.push(...await watch.rest("line that ends the wait, and the end of the output"));
  return { printed, code: (await watch.exited())[0] };
}

test("watch --until-idle waits on a Claude turn that died before Nexus records its resume, and exits 0 on the resumed turn's reply", async (t) => {
  const s = await setup(t);
  const { printed, code } = await claudeDeath(t, s, () => {}, async (c) => {
    s.registry.threads.saveClaudeResume(c.thread.id, { state: "waiting", turn: Date.parse(at(3)), count: 1, from: 0, due: 0 });
    c.report("session.turn-started", Date.parse(at(5)));
    await appendFile(c.transcript, jsonl({ ...claudeRecords.reply, timestamp: at(6), message: { model: "claude-opus-5-5", content: [{ type: "text", text: "Done." }] } }));
    c.report("session.turn-ended", Date.parse(at(7)));
  });
  assert.equal(code, 0, printed.join("\n"));
  assert.deepEqual(printed.slice(-2), ["Done.", "-- It replied."]);
});

test("watch --until-idle exits 12 when Nexus gives the resume it waits on to the person, with no turn since", async (t) => {
  const s = await setup(t);
  const resuming = (thread: string) => s.registry.threads.saveClaudeResume(thread as never, { state: "waiting", turn: Date.parse(at(3)), count: 1, from: 0, due: 0 });
  const { printed, code } = await claudeDeath(t, s, resuming, async (c) => {
    s.registry.threads.saveClaudeResume(c.thread.id, { state: "person", turn: Date.parse(at(3)), count: 3, why: "it died three times in a row" });
  });
  assert.equal(code, 12, printed.join("\n"));
  assert.equal(printed.at(-1), "-- Its turn died, and Nexus does not resume it: it died three times in a row");
});

test("watch --until-idle waits while the person's message answers the dead turn, and exits 12 once Nexus says it started no turn", async (t) => {
  const s = await setup(t);
  const resuming = (thread: string) => s.registry.threads.saveClaudeResume(thread as never, { state: "waiting", turn: Date.parse(at(3)), count: 1, from: 0, due: 0 });
  const { printed, code } = await claudeDeath(t, s, resuming, async (c) => {
    s.registry.threads.saveClaudeResume(c.thread.id, { state: "answered", turn: Date.parse(at(3)), count: 0, from: 0, at: 0 });
    s.registry.threads.saveClaudeResume(c.thread.id, { state: "person", turn: Date.parse(at(3)), count: 0, why: "You wrote to it since, and no turn started within 10 minutes." });
  });
  assert.equal(code, 12, printed.join("\n"));
  assert.equal(printed.at(-1), "-- Its turn died, and Nexus does not resume it: You wrote to it since, and no turn started within 10 minutes.");
});

/** A Claude worker's thread as a fake API's detail reads it: its turn died at 900, and its reply came at 1,000. */
const ordered = {
  thread: "th-ordered",
  died: { at: 900, cause: "model-error", reason: "API Error: 529 Overloaded" },
  waiting: { state: "waiting", turn: 900, count: 1, from: 0, due: 0 },
  person: { state: "person", turn: 900, count: 3, why: "it died three times in a row" },
};
const orderedDetail = ({ reply = 1_000 as number | null, died = null as object | null, resume = ordered.waiting as object, working = false, deleted = false } = {}) => ({
  thread: { id: ordered.thread, status: deleted ? "deleted" : "active", working, ...working ? { sessionTurnRunning: true } : {}, ...died === null ? {} : { turnDied: died } },
  pylon: { actualState: "running", failed: null }, ports: [], agent: null, worker: { state: "started" },
  questions: [], attention: null, lastReplyAt: reply, resume,
});

/**
 * `watch --until-idle` in this process against a fake API, for orders of events the real API cannot be made to give:
 * a read of the thread's detail that answers after one sent later, or a stream frame that comes after the run's end
 * was read. `detail` answers the nth read of the detail, and `conversation` each read of the transcript. `frame` sends
 * the stream a frame. The thread reads deleted once the test ends, and every held answer comes then, so the watch ends.
 */
function fakeWatch(t: TestContext, detail: (n: number) => unknown, conversation: () => unknown = () => undefined) {
  const printed: string[] = [];
  const waits: { wanted: (line: string) => boolean; resolve: () => void }[] = [];
  const output = new Writable({
    write(chunk, _encoding, done) {
      for (const line of String(chunk).split("\n").filter((l) => l !== "")) {
        printed.push(line);
        for (const wait of waits.filter((w) => w.wanted(line))) wait.resolve();
      }
      done();
    },
  });
  let reads = 0;
  let over = false;
  const holds: (() => void)[] = [];
  const api = async (_method: string, path: string) => {
    if (path.endsWith("/conversation")) {
      await conversation();
      return { kind: "worker", session: "s1", entries: [], dropped: 0, working: false, readAt: 2_000 };
    }
    return over ? orderedDetail({ deleted: true }) : await detail(++reads);
  };
  const frame = { reset: false, session: "s1", entries: [], dropped: 0, working: false };
  let send: (frame: unknown) => Promise<void> = async () => { throw new Error("the stream has not opened"); };
  const follow = async (_path: string, onEvent: (data: unknown) => void | Promise<void>, signal: AbortSignal) => {
    send = async (data) => { await onEvent(data); };
    await onEvent({ ...frame, reset: true });
    await once(signal, "abort");
  };
  const code = watchCommands.watch!.run(api as never, [ordered.thread], { interval: "10", "until-idle": true }, follow as never, { io: { stdout: output } } as never) as Promise<number>;
  t.after(async () => {
    over = true;
    for (const release of holds.splice(0)) release();
    await within(code.catch(() => {}), (waited) => `the watch did not end after the test ${waited}`);
  });
  return {
    printed,
    /** A promise that settles once `release` is called, or once the test ends. */
    hold() {
      const held = Promise.withResolvers<void>();
      holds.push(held.resolve);
      return held;
    },
    printedLine: (what: string, wanted: (line: string) => boolean) => within(new Promise<void>((resolve) => {
      if (printed.some(wanted)) resolve();
      else waits.push({ wanted, resolve });
    }), (waited) => `the watch printed no ${what} ${waited}. It printed:\n${printed.join("\n")}`),
    sendFrame: () => send(frame),
    code: () => within(code, (waited) => `the watch did not end ${waited}. It printed:\n${printed.join("\n")}`),
  };
}

const diesWaiting = (line: string) => line.startsWith("-- Its turn died:") && line.endsWith("Waiting for Nexus to resume it");
const handedOver = "-- Its turn died, and Nexus does not resume it: it died three times in a row";

test("watch --until-idle exits 12 on a dead turn Nexus gives the person, though the stream's frame after the run's end prints before the poll reads the death", async (t) => {
  let frameSent = false;
  // Only the run end's read shows the death, until the frame that follows it has printed.
  const w = fakeWatch(t, (n) => n === 1 ? orderedDetail({ reply: null }) : n === 2 ? orderedDetail() : orderedDetail({ died: ordered.died, resume: frameSent ? ordered.person : ordered.waiting }));
  await w.printedLine("line that it waits for Nexus to resume the turn", diesWaiting);
  await w.sendFrame();
  frameSent = true;
  assert.equal(await w.code(), 12, w.printed.join("\n"));
  assert.equal(w.printed.at(-1), handedOver);
});

test("watch --until-idle exits 12 on a dead turn Nexus gives the person, though a poll sent before the run's end was read answers after it", async (t) => {
  const pollSent = Promise.withResolvers<void>();
  let released = false;
  // Read 3 is the poll after the reply, sent before the transcript's read and answered once the watch waits on the
  // death. Read 4 is the run end's. The death goes to the person only once read 3 answered.
  const w = fakeWatch(t, async (n) => {
    if (n === 1) return orderedDetail({ reply: null });
    if (n === 2) return orderedDetail();
    if (n === 3) {
      pollSent.resolve();
      await late.promise;
      return orderedDetail();
    }
    return orderedDetail({ died: ordered.died, resume: released ? ordered.person : ordered.waiting });
  }, () => pollSent.promise);
  const late = w.hold();
  await w.printedLine("line that it waits for Nexus to resume the turn", diesWaiting);
  released = true;
  late.resolve();
  assert.equal(await w.code(), 12, w.printed.join("\n"));
  assert.equal(w.printed.at(-1), handedOver);
});

test("watch --until-idle waits on a turn that started, though the run end's read of the reply answers after a poll that saw it start", async (t) => {
  const second = { ...ordered.died, at: 1_900 };
  // Read 3 is the run end's, held until polls sent after it saw the next turn working. Then that turn dies and Nexus
  // gives its resume to the person, which ends the wait with 12. Ending at read 3's reply would exit 0.
  const w = fakeWatch(t, async (n) => {
    if (n === 1) return orderedDetail({ reply: null });
    if (n === 2) return orderedDetail();
    if (n === 3) {
      await settled.promise;
      return orderedDetail();
    }
    if (n === 4) return orderedDetail({ working: true });
    if (n === 5) {
      settled.resolve();
      return orderedDetail({ working: true });
    }
    return orderedDetail({ reply: 2_000, died: second, resume: { ...ordered.person, turn: 1_900 } });
  });
  const settled = w.hold();
  assert.equal(await w.code(), 12, w.printed.join("\n"));
  assert.equal(w.printed.at(-1), handedOver);
});

test("watch --until-idle exits 12 on a dead turn Nexus gives the person, though the run end's read fails after a poll saw it", async (t) => {
  // Read 3 is the run end's, which fails once polls sent after it saw the death handed to the person.
  const w = fakeWatch(t, async (n) => {
    if (n === 1) return orderedDetail({ reply: null });
    if (n === 2) return orderedDetail();
    if (n === 3) {
      await failing.promise;
      throw new Error("the control plane went away");
    }
    if (n === 5) failing.resolve();
    return orderedDetail({ died: ordered.died, resume: ordered.person });
  });
  const failing = w.hold();
  assert.equal(await w.code(), 12, w.printed.join("\n"));
  assert.equal(w.printed.at(-1), handedOver);
});

test("watch --until-idle exits 12 when a Claude turn died and Nexus gave its resume to the person", async (t) => {
  const s = await setup(t);
  const handed = (thread: string) => s.registry.threads.saveClaudeResume(thread as never, { state: "person", turn: Date.parse(at(3)), count: 3, why: "it died three times in a row" });
  assert.equal((await claudeTurn(t, s, [modelError], handed)).code, 12);
});

test("watch --until-idle waits through a Claude turn that died while Nexus resumes it, and exits 0 on the resumed turn's reply", async (t) => {
  const s = await setup(t);
  const resuming = (thread: string) => s.registry.threads.saveClaudeResume(thread as never, { state: "waiting", turn: Date.parse(at(3)), count: 1, from: 0, due: 0 });
  const resumed = async (c: Awaited<ReturnType<typeof claudeWatched>>) => {
    c.report("session.turn-started", Date.parse(at(5)));
    await appendFile(c.transcript, jsonl({ ...claudeRecords.reply, timestamp: at(6), message: { model: "claude-opus-5-5", content: [{ type: "text", text: "Done." }] } }));
    c.report("session.turn-ended", Date.parse(at(7)));
  };
  const { texts, code } = await claudeTurn(t, s, [modelError], resuming, resumed);
  assert.equal(code, 0);
  assert.equal(texts.at(-1), "Done.");
});

test("watch --until-idle prints a pi reply whose commits its stream missed before it exits", async (t) => {
  const s = await setup(t);
  const thread: Thread = await s.json(["start", "--project", "acme", "--message", "hi"]);
  const watch = watchLines(t, s, [thread.id, "--until-idle"]);
  await watch.upTo("first live event", (line) => line.type === "live");
  s.fake.holdCommits();
  s.fake.transcript(thread.id).docs["pi.live"] = streaming("Counting");
  s.fake.commit(thread.id);
  answered(s, thread.id, "hello.py has 3 lines.");
  s.registry.threads.recordReply(thread.id, Date.UTC(2026, 10, 9));
  const entries = (await watch.rest("reply's entry and the end of the output")).filter((l) => l.type === "entry").map((l) => l.text);
  assert.deepEqual(entries, ["hello.py has 3 lines."]);
  assert.deepEqual(await watch.exited(), [0, null]);
});

test("watch --until-idle ends on what the thread's detail says, though the conversation's stream never opens", async (t) => {
  const s = await setup(t);
  const thread: Thread = await s.json(["start", "--project", "acme", "--message", "hi"]);
  s.fake.holdWatches();
  const watch = ran(t, s, ["watch", thread.id, "--until-idle", "--interval", "50"]);
  await until("the watch asked for the stream", async () => s.fake.calls.some(([call, id]) => call === "watch" && id === thread.id));
  s.fake.park(thread.id, 1);
  const res = await watch;
  assert.deepEqual([res.code, res.stdout], [10, `-- 1 parked tasks hold the run, which \`nexus retry ${thread.id}\` retries\n`]);
});

test("conversation names the worker from WorkerConversation.harness without calling thread show, and defaults to Claude when omitted", async () => {
  for (const [harness, expected] of [["codex", "Codex"], [undefined, "Claude"]] as const) {
    const paths: string[] = [];
    const api = async (_method: string, path: string) => {
      paths.push(path);
      return { kind: "worker", ...(harness === undefined ? {} : { harness }), session: null, entries: [], dropped: 0, readAt: null, working: false, usageLimit: null };
    };
    const result = await watchCommands.conversation!.run(api as never, ["th-1"], {}, (() => Promise.resolve()) as never, {} as never);
    assert.deepEqual(paths, ["/v1/threads/th-1/conversation"], "makes no extra thread show request");
    assert.ok(result !== undefined && typeof result !== "number");
    assert.match(result.text, new RegExp(expected));
  }
});
