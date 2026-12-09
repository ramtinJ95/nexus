import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { localPipes } from "../test-support/fake-guest.ts";
import { tempDir, until } from "../test-support/kit.ts";
import type { WorkerEntry } from "../contract/worker-entry.ts";
import { textLimits, transcriptStart as start } from "./claude-transcript.ts";
import { logEntry, readWorkerLog } from "./worker-log.ts";

const bridge = fileURLToPath(new URL("../../images/pylon/nexus-acp-bridge.mjs", import.meta.url));
const fakeAgent = fileURLToPath(new URL("../test-support/fake-acp-agent.mjs", import.meta.url));
const linuxOnly = { skip: process.platform !== "linux" && "the bridge listens on a Linux abstract socket" };

/** The first prompt of the fake agent's recorded tool turn, which edits a file with permission, then replies. */
const toolPrompt = (() => {
  const dir = new URL("../test-support/acp-fixtures/", import.meta.url);
  const name = readdirSync(dir).find((n) => n.startsWith("tool-"))!;
  return readFileSync(new URL(name, dir), "utf8").trim().split("\n").map((l) => JSON.parse(l))
    .find((l) => l.dir === ">" && l.msg.method === "session/prompt").msg.params.prompt[0].text as string;
})();

/** A folder of worker logs, read as the control plane reads a pylon's, over a local pipe. */
async function workers(t: TestContext) {
  const folder = await tempDir("nexus-worker-log-", t);
  const pipes = localPipes();
  const session = randomUUID();
  return { folder, session, file: join(folder, `${session}.jsonl`), ...pipes, read: (cursor = start, id: string = session) => readWorkerLog(pipes.open, id, cursor, folder) };
}

test("a log the bridge wrote for the fake agent's turn reads as every entry it wrote, with no line refused", linuxOnly, async (t) => {
  const home = await tempDir("nexus-worker-log-home-");
  const server = createServer((req, res) => { req.resume(); req.on("end", () => res.writeHead(200).end()); }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const trace = join(home, "trace.jsonl");
  const env = { ...process.env, HOME: home, NEXUS_API: `http://127.0.0.1:${(server.address() as { port: number }).port}`, PATH: `${dirname(process.execPath)}:${process.env.PATH}`, NEXUS_FAKE_ACP_SPEED: "20", NEXUS_FAKE_ACP_TRACE: trace };
  const session = randomUUID();
  const folder = join(home, ".nexus", "workers");
  t.after(async () => {
    const pids = (await readFile(trace, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).flatMap((line) => "pid" in line ? [line.pid as number] : []);
    for (const pid of pids) try { process.kill(pid, "SIGKILL"); } catch {}
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const bridgeUp = () => new Promise<boolean>((resolve) => {
      const socket = createConnection(`\0nexus-acp-${createHash("sha256").update(join(folder, session)).digest("hex").slice(0, 24)}`);
      socket.once("connect", () => { socket.destroy(); resolve(true); });
      socket.once("error", () => resolve(false));
    });
    await until("bridge exits", async () => pids.every((pid) => !alive(pid)) && !(await bridgeUp()), 5_000).catch(() => {});
    server.closeAllConnections();
    server.close();
    await rm(home, { recursive: true, force: true, maxRetries: 10 });
  });
  const text = join(home, "prompt.txt");
  await writeFile(text, toolPrompt);
  await new Promise<void>((resolve, reject) => execFile(process.execPath, [bridge, "send", session, text, "--workers", folder, "--", process.execPath, fakeAgent], { env, cwd: home }, (err) => err === null ? resolve() : reject(err)));
  const file = join(folder, `${session}.jsonl`);
  const written = async (): Promise<WorkerEntry[]> => (await readFile(file, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  await until("the turn ends", async () => (await written()).some((e) => e.kind === "turn"));

  const read = (await readWorkerLog(localPipes().open, session, start, folder))!;
  const entries = await written();
  assert.deepEqual(read.entries, entries);
  assert.deepEqual(new Set(entries.map((e) => e.kind)), new Set(["prompt", "tool", "result", "reply", "usage", "turn"]));
  assert.equal(read.cursor.offset, (await readFile(file)).length);
  assert.deepEqual([read.more, read.reset], [false, false]);
});

test("a log read across appends gives each entry once, and a replaced log resets the cursor and starts over", async (t) => {
  const w = await workers(t);
  const line = (e: WorkerEntry) => `${JSON.stringify(e)}\n`;
  const first: WorkerEntry[] = [{ kind: "prompt", at: 1, text: "fix it", from: "person" }, { kind: "reply", at: 2, text: "done" }];
  assert.equal(await w.read(), null, "a session whose bridge wrote nothing yet has no log");
  await writeFile(w.file, first.map(line).join("") + '{"kind":"turn"');
  const one = (await w.read())!;
  assert.deepEqual(one.entries, first, "a half-written line waits");
  assert.deepEqual(w.requests[1]?.slice(3, 5), [w.session, w.folder]);

  await writeFile(w.file, first.map(line).join("") + line({ kind: "turn", at: 3, durationMs: 2 }));
  const two = (await w.read(one.cursor))!;
  assert.deepEqual([two.entries, two.reset], [[{ kind: "turn", at: 3, durationMs: 2 }], false]);

  // A new log of the same length, as a restart that rewrote it would leave, is not the one the cursor stands in.
  const replaced: WorkerEntry[] = [{ kind: "prompt", at: 7, text: "fix that", from: "person" }, { kind: "reply", at: 8, text: "gone" }, { kind: "turn", at: 9, durationMs: 2 }];
  await writeFile(w.file, replaced.map(line).join(""));
  const three = (await w.read(two.cursor))!;
  assert.deepEqual([three.entries, three.reset], [replaced, true]);
  await writeFile(w.file, line(replaced[0]!));
  const four = (await w.read(three.cursor))!;
  assert.deepEqual([four.entries, four.reset], [[replaced[0]], true], "a log shorter than the cursor was replaced too");
});

test("a line the bridge would never write becomes a record entry that shows it, and reading goes on past it", async (t) => {
  const w = await workers(t);
  const over = (limit: number) => "x".repeat(limit + 1);
  const bad = [
    "not json at all",
    "[1,2]",
    JSON.stringify({ kind: "pull-request", at: 1, number: 7, url: "https://github.com/a/b/pull/7", repository: "a/b" }),
    JSON.stringify({ kind: "task", at: 1, toolUseId: null, status: "done", summary: "s", result: null }),
    JSON.stringify({ kind: "reply", at: 1 }),
    JSON.stringify({ kind: "reply", text: "no time" }),
    JSON.stringify({ kind: "reply", at: -1, text: "before the epoch" }),
    JSON.stringify({ kind: "reply", at: 1, text: over(textLimits.reply) }),
    JSON.stringify({ kind: "prompt", at: 1, text: over(textLimits.prompt), from: "person" }),
    JSON.stringify({ kind: "prompt", at: 1, text: "hi", from: "nexus" }),
    JSON.stringify({ kind: "prompt", at: 1, text: "hi", from: "person", images: [{ offset: 0, bytes: 1, sha256: "a", index: 0 }] }),
    JSON.stringify({ kind: "tool", at: 1, id: "t", name: "Write", input: { content: over(textLimits.input) } }),
    JSON.stringify({ kind: "result", at: 1, toolUseId: "t", output: "ok", isError: "no" }),
    JSON.stringify({ kind: "notice", at: 1, tone: "error", text: "limit", usageLimit: { resetsAt: null } }),
    JSON.stringify({ kind: "usage", at: 1, input: 1e10, output: 0, cacheWrite: 0, cacheRead: 0 }),
    JSON.stringify({ kind: "usage", at: 1, input: 1, output: 1 }),
    JSON.stringify({ kind: 7, at: 1 }),
    `{"kind":"tool","at":1,"id":"t","name":"x","input":{"a":${"[".repeat(20_000)}${"]".repeat(20_000)}}}`,
  ];
  const good: WorkerEntry = { kind: "reply", at: 5, text: "still read" };
  await writeFile(w.file, [...bad, JSON.stringify(good)].map((l) => `${l}\n`).join(""));
  const read = (await w.read())!;
  assert.equal(read.entries.length, bad.length + 1);
  assert.deepEqual(read.entries.at(-1), good);
  bad.forEach((line, i) => {
    const entry = read.entries[i]!;
    assert.equal(entry.kind, "record", line);
    const record = entry as Extract<WorkerEntry, { kind: "record" }>;
    assert.equal(record.at, null);
    assert.ok(record.summary.length <= textLimits.summary && line.startsWith(record.summary.replace(/…$/, "")), record.summary);
  });
  assert.deepEqual(read.entries.slice(0, 4).map((e) => (e as Extract<WorkerEntry, { kind: "record" }>).type), ["invalid", "invalid", "pull-request", "task"]);
  assert.deepEqual(logEntry(JSON.stringify({ kind: "k".repeat(1000), at: 1 })), { kind: "record", at: null, type: `${"k".repeat(textLimits.summary - 1)}…`, summary: `${JSON.stringify({ kind: "k".repeat(1000), at: 1 }).slice(0, textLimits.summary - 1)}…` });
});

test("a session ID that cannot name a log is refused before the pylon is asked", async (t) => {
  const w = await workers(t);
  for (const id of ["../etc/passwd", "*", "", "a b", "x".repeat(201)]) await assert.rejects(w.read(start, id), /is not an ACP worker's session ID/);
  assert.equal(w.requests.length, 0);
});
