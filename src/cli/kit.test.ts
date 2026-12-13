import { test } from "node:test";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { createServer } from "node:http";
import { formatError, localTime, table, when } from "./format.ts";
import { request, restartMs, ridingRestarts, type Api } from "./client.ts";
import type { Result } from "./command.ts";
import { followWithReconnect, pollUntil } from "./wait.ts";
import { CliError, OutdatedControl } from "./errors.ts";
import { call } from "./http.ts";
import { workerEntryText, workerText } from "./conversation-text.ts";
import type { WorkerEntry } from "../contract/worker-entry.ts";
import { createServer as createTcpServer, type Socket } from "node:net";
import { deadPort, listening } from "../test-support/kit.ts";
import { allCommands } from "./commands/index.ts";
import { apiIdleMs, apiPingMs, pylonWaitMs } from "../contract/route.ts";
import { pylonRoutes, type Preview } from "../contract/pylon.ts";
import { threadRoutes } from "../contract/threads.ts";

const commands = await allCommands();


/** A stderr that claims a terminal, and the chunks written to it. */
function terminal() {
  const written: string[] = [];
  const stderr = Object.assign(new Writable({ decodeStrings: false, write(chunk: string, _encoding, done) { written.push(chunk); done(); } }), { isTTY: true });
  return { written, stderr };
}
test("a call takes its route's idle timeout, and a route with none takes the transport's default", async () => {
  const asked: { path: string; idleMs: number | undefined }[] = [];
  const api: Api = async (_method, path, _body, idleMs) => {
    asked.push({ path, idleMs });
    return null;
  };
  await request(api, pylonRoutes.files, { thread: "th-1", query: { path: "" } });
  await request(api, pylonRoutes.changes, { thread: "th-1", query: { base: "start" } });
  await request(api, pylonRoutes.diff, { thread: "th-1", query: { base: "head" } });
  await request(api, pylonRoutes.openSession, { thread: "th-1", body: {} });
  await request(api, threadRoutes.message, { thread: "th-1", body: { text: "hi", requestId: "msg:1" } });
  await request(api, threadRoutes.show, { thread: "th-1" });
  assert.deepEqual(asked.map((a) => a.idleMs), [pylonWaitMs, pylonWaitMs, pylonWaitMs, pylonWaitMs, pylonWaitMs, undefined], JSON.stringify(asked));
});

test("the server pings a quiet stream or terminal before a client's idle timeout gives up on it", () => {
  assert.ok(apiPingMs < apiIdleMs);
  assert.ok(apiIdleMs < pylonWaitMs);
});

test("a time reads as how long ago or how soon, then the local time it names", () => {
  const now = Date.UTC(2026, 10, 10, 12);
  assert.equal(when(now - 42_000, now), `42s ago (${localTime(now - 42_000)})`);
  assert.equal(when(now - 3 * 3_600_000, now), `3h ago (${localTime(now - 3 * 3_600_000)})`);
  assert.equal(when(now - 2 * 86_400_000 - 1, now), `2d ago (${localTime(now - 2 * 86_400_000 - 1)})`);
  assert.equal(when(now + 20 * 60_000, now), `in 20m (${localTime(now + 20 * 60_000)})`);
  assert.equal(when(now, now), `0s ago (${localTime(now)})`);
  assert.match(localTime(now), /^\d{4}-\d\d-\d\d \d\d:\d\d$/);
});

test("a table pads its columns under a header, and colours a toned row whole without moving its columns", () => {
  assert.equal(table(["Name", "Size"], [["a", "1"], ["long name", "22"]]), "Name       Size\na          1\nlong name  22");
  assert.equal(table(["Name", "Size"], [["a", "1"], ["b", "2"]], (i) => i === 1 ? "failed" : null), "Name  Size\na     1\n\x1b[31mb     2\x1b[0m");
});

/** The control plane on a port nothing listens on yet, as during the restart a deploy causes, through the real transport. */
async function restarting(t: import("node:test").TestContext, port: number, scheme = "http") {
  const notes: string[] = [];
  let noted!: () => void;
  const first = new Promise<void>((resolve) => { noted = resolve; });
  const endpoint = { url: new URL(`${scheme}://127.0.0.1:${port}`), socks: null, idleMs: apiIdleMs };
  const api = ridingRestarts((method, path, body, idleMs) => call(endpoint, method, path, body, idleMs), (line) => { notes.push(line); noted(); });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  return { endpoint, notes, first, api };
}

test("a GET that meets a refused connection says so once and succeeds once the control plane answers again", async (t) => {
  const port = await deadPort(t);
  const { endpoint, notes, first, api } = await restarting(t, port);
  const reading = api("GET", "/v1/projects");
  await first;
  // The dead port cannot be freed and taken back without a window another test could listen in, so the next try reaches a server of its own.
  const server = createServer((_req, res) => res.writeHead(200, { "content-type": "application/json" }).end("[]"));
  endpoint.url = new URL(`http://127.0.0.1:${await listening(t, server)}`);
  t.mock.timers.tick(1_000);
  assert.deepEqual(await reading, []);
  assert.equal(notes.length, 1);
  assert.deepEqual(notes, [`nothing is listening on 127.0.0.1:${port}. Trying again for up to 15 s, as the control plane restarts on each deploy`]);
});

test("a GET gives up on a refused connection after the restart window, and any other request fails at once", async (t) => {
  const port = await deadPort(t);
  const { notes, first, api } = await restarting(t, port);
  const reading = api("GET", "/v1/projects");
  await first;
  t.mock.timers.tick(restartMs);
  const lookAt = "The control plane is down or restarting, or the URL is not its own: `nexus connect <host>` finds it again, and `systemctl status nexus-control` on its machine shows whether it runs";
  await assert.rejects(reading, (err: CliError) => err.kind === "unreachable" && err.message === `nothing is listening on 127.0.0.1:${port}. ${lookAt}`);
  await assert.rejects(api("POST", "/v1/threads", {}), (err: CliError) => err.kind === "unreachable" && err.message === `nothing is listening on 127.0.0.1:${port}. ${lookAt}`);
  assert.equal(notes.length, 1, "the POST tried once and said nothing");
});

test("a wait on a terminal says the state it knows before its first poll answers", async () => {
  const { written, stderr } = terminal();
  let answer!: (done: string) => void;
  const waiting = pollUntil({ deadlineMs: 60_000, everyMs: 1_000, timedOut: () => new CliError("failed", "timed out"), shown: { to: stderr, state: () => "installing", stopped: () => "stopped" } },
    () => new Promise<string>((resolve) => { answer = resolve; }));
  assert.deepEqual(written, ["installing\n"], "said while the first poll is out");
  answer("healthy");
  assert.equal(await waiting, "healthy");
});

test("a GET over TLS whose handshake the control plane drops tries again, as one whose connection it refuses does", async (t) => {
  const dropping = createTcpServer((socket) => socket.destroy());
  const { notes, first, api } = await restarting(t, await listening(t, dropping), "https");
  const reading = api("GET", "/v1/projects");
  await first;
  assert.match(notes[0]!, /^the TLS handshake with 127\.0\.0\.1 failed: .+\. Trying again for up to 15 s/);
  t.mock.timers.tick(restartMs);
  await assert.rejects(reading, (err: CliError) => err.kind === "unreachable" && err.restarting);
});

test("preview --wait on a terminal says the preview it published before its first poll answers", async () => {
  const { written, stderr } = terminal();
  const published: Preview = { pylon: "pylon-th-1", service: "port-3000", httpsPort: 10200, ready: false, failed: null, url: "https://rj-firebat.tail.ts.net:10200/", title: null, description: null } as Preview;
  let answer!: (detail: unknown) => void;
  const api: Api = async (method) => method === "POST" ? published : new Promise((resolve) => { answer = resolve; });
  const waiting = commands.preview!.run(api, ["th-1", "3000"], { wait: true }, null as never, { connect: null as never, versions: null as never, anyVersion: [], io: { ...process, stderr } });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(typeof answer, "function", "the first poll is out");
  assert.deepEqual(written, [`${published.url} is published, and not served yet\n`], "said while the first poll is out");
  answer({ ports: [{ port: 3000, service: "port-3000", preview: { ...published, ready: true } }] });
  assert.equal((await waiting as Result).text, published.url);
});

test("followWithReconnect backs off, resets on activity, stops on request, and rethrows fatal errors", async () => {
  const stop = new AbortController();
  const delays: number[] = [];
  let calls = 0;
  await followWithReconnect({
    signal: stop.signal,
    delayMs: (attempt) => (attempt + 1) * 100,
    sleep: async (ms) => { delays.push(ms); },
    onError(err) {
      if (err instanceof CliError && err.kind === "conflict") return "stop";
      if (err instanceof OutdatedControl) throw err;
    },
  }, async (reset) => {
    calls++;
    if (calls === 1) throw new CliError("unreachable", "dropped");
    if (calls === 2) {
      reset();
      throw new CliError("unreachable", "dropped again");
    }
    throw new CliError("conflict", "gone");
  });
  assert.equal(calls, 3);
  assert.deepEqual(delays, [100, 100], "reset() brought backoff back to attempt 0");

  await assert.rejects(
    followWithReconnect({
      signal: new AbortController().signal,
      sleep: async () => {},
      onError(err) { throw err; },
    }, async () => { throw new OutdatedControl("failed", "too old"); }),
    OutdatedControl,
  );
});

test("conversation-text names non-Claude workers from their harness definition and keeps Claude Code byte-identical", () => {
  const prompt = { kind: "prompt", at: 1, from: "other", text: "Check tests" } as const;
  assert.equal(workerEntryText(prompt, new Set()), "> [Claude Code] Check tests");
  assert.equal(workerEntryText(prompt, new Set(), undefined, "Codex"), "> [Codex] Check tests");
  const codexTranscript = workerText({
    kind: "worker", harness: "codex", session: "s-1", entries: [prompt], dropped: 0, working: true, usageLimit: null, readAt: 1,
  });
  assert.equal(codexTranscript, "> [Codex] Check tests\n\n(Codex is working)");
  const emptyCodex = workerText({
    kind: "worker", harness: "codex", session: null, entries: [], dropped: 0, working: false, usageLimit: null, readAt: null,
  });
  assert.equal(emptyCodex, "Codex's transcript has not been read yet. It is read while the pylon runs.");
});

test("a transcript entry of a kind a newer control plane added prints nothing, and the entries around it print as before", () => {
  const newer = { kind: "handoff", at: 2, to: "s-2" } as unknown as WorkerEntry;
  assert.equal(workerEntryText(newer, new Set()), "");
  const entries: WorkerEntry[] = [{ kind: "prompt", at: 1, from: "person", text: "Check tests" }, newer, { kind: "reply", at: 3, text: "They pass" }];
  assert.equal(workerText({ kind: "worker", harness: "codex", session: "s-1", entries, dropped: 0, working: false, usageLimit: null, readAt: 1 }), "> Check tests\n\nThey pass");
});

test("formatError attaches troubleshooting hints outside the socket layer", async (t) => {
  const sockets = new Set<Socket>();
  const server = createServer((req) => { sockets.add(req.socket); });
  const port = await listening(t, server);
  t.after(() => { for (const socket of sockets) socket.destroy(); });

  let err: unknown;
  try {
    await call({ url: new URL(`http://127.0.0.1:${port}`), socks: null, idleMs: 50 }, "POST", "/v1/threads", { project: "acme" });
  } catch (caught) {
    err = caught;
  }
  assert.ok(err instanceof CliError);
  assert.equal(err.kind, "unreachable");
  assert.deepEqual(err.hints, ["post-write", "control-busy"]);
  assert.doesNotMatch(err.message, /NEXUS_TIMEOUT|nexus show/);
  assert.equal(
    formatError(err),
    `the control plane at 127.0.0.1:${port} sent nothing for 0.05s after POST /v1/threads went out, so the request may have gone through. Check with nexus show <thread>, or nexus threads for a start, before you try again. It took the connection, so it is busy or stuck rather than unreachable. --timeout SECONDS or NEXUS_TIMEOUT waits longer`,
  );
});

test("troubleshooting hints survive eachThread, pollUntil and project add partial-failure wrappers", async () => {
  const busyPost = new CliError(
    "unreachable",
    "the control plane at 127.0.0.1:7470 sent nothing for 1s after POST /v1/threads/th-aaaaaaaaaaaa/archive went out, so the request may have gone through",
    null, null, false, false, null, ["post-write", "control-busy"],
  );
  const expectedBusyPost = formatError(busyPost);

  const archiveApi: Api = async (_method, path) => {
    if (path.includes("th-aaaaaaaaaaaa")) throw busyPost;
    return { id: "th-bbbbbbbbbbbb", status: "archived" };
  };
  const multi = await commands.archive!.run(archiveApi, ["th-aaaaaaaaaaaa", "th-bbbbbbbbbbbb"], {}, null as never, {
    connect: null as never, versions: null as never, anyVersion: [], io: process,
  }) as Result;
  assert.equal(multi.exit, "unreachable");
  assert.equal(multi.text, `th-aaaaaaaaaaaa: ${expectedBusyPost}\nArchived th-bbbbbbbbbbbb.`);
  assert.deepEqual((multi.json as { error?: string }[])[0]!.error, expectedBusyPost);

  const busyGet = new CliError("unreachable", "the control plane at 127.0.0.1:7470 sent nothing for 1s", null, null, false, false, null, ["control-busy"]);
  await assert.rejects(
    pollUntil({ deadlineMs: 0, everyMs: 0, timedOut: () => new CliError("failed", "timed out") }, async () => { throw busyGet; }),
    (err: CliError) => err instanceof CliError && err.message === `timed out\nThe last poll failed: ${formatError(busyGet)}`,
  );

  const projectAddApi: Api = async (method) => {
    if (method === "POST") return { id: "acme", defaultNode: "n1", repoUrl: null, standingRules: null };
    throw busyPost;
  };
  await assert.rejects(
    commands["project add"]!.run(projectAddApi, ["acme"], { scratch: true, "auto-review": "review" }, null as never, {
      connect: null as never, versions: null as never, anyVersion: [], io: process,
    }),
    (err: CliError) => err instanceof CliError
      && err.message === `Added project acme, but its auto review was not set: ${expectedBusyPost}. Set it with nexus project edit acme --auto-review`,
  );
});
