/**
 * A handoff through the API: the start that makes a thread whose worker waits, and the seed route that ends the wait.
 * The pylon's script is stood in for here. src/cli/nexus-handoff.test.ts runs the real one end to end.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { WebSocket } from "ws";
import { seedPath, type Handoff } from "../../contract/handoff.ts";
import { harnesses, type HarnessDefinitions } from "../../protocol/harnesses.ts";
import { continuesFrom } from "../handoff.ts";
import { processStream } from "../../backends/process-stream.ts";
import { attachTo, node, observeNode, observeRunning, project, seedApi, testApi } from "../../test-support/api-kit.ts";
import { notesHarness as notes } from "../../test-support/handoff-kit.ts";
import type { Thread } from "../../contract/threads.ts";

const commit = "c".repeat(40);
const conversation = { harness: "claude-code", session: "laptop-1", files: [{ path: "projects/-work-acme/laptop-1.jsonl" }] };
const handoff = { from: { host: "laptop", path: "/work/acme" }, git: { head: "1".repeat(40), index: "2".repeat(40), worktree: "3".repeat(40) }, conversation };
const start = { project: "acme", claude: "Then run the tests.", branch: "feature", commit, handoff, requestId: "handoff:one" };
const hash = "ab".repeat(32);

async function handedOff(t: TestContext) {
  const s = await testApi(t);
  await seedApi(s);
  observeNode(s, node, { total: 64, committed: 0 });
  const started = await s.call("POST", "/v1/threads", start);
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const c = { ...s, thread: started.body as Thread };
  return { ...c, running: () => observeRunning(c, {}) };
}

/** Sends `bytes` down the seed route, naming `files`, and answers what came back and the exit it was told. */
async function seed(port: number, thread: string, files: readonly number[], bytes: Buffer) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${seedPath(thread, files)}`, { perMessageDeflate: false });
  await once(ws, "open");
  const out: Buffer[] = [];
  let exit: number | undefined;
  ws.on("message", (data, binary) => { if (binary) out.push(Buffer.from(data as Buffer)); else exit = (JSON.parse(data.toString()) as { code: number }).code; });
  ws.send(bytes, { binary: true });
  ws.send('{"type":"eof"}');
  await once(ws, "close");
  return { exit, output: Buffer.concat(out).toString() };
}

test("a handback of a worker that waits for its handoff's seed is refused, and leaves it waiting", async (t) => {
  const s = await handedOff(t);
  const refused = await s.call("POST", `/v1/threads/${s.thread.id}/handback`, { phase: "begin" });
  assert.deepEqual([refused.status, refused.body.error], [409, `thread ${s.thread.id}'s worker waits for its handoff's seed, so it has no work to hand back yet`]);
  assert.equal(s.registry.threads.worker(s.thread.id)!.state, "seeding");
});

test("a handoff start makes a thread whose Claude worker waits for its seed and takes no message, and a repeat of it answers the same thread", async (t) => {
  const s = await handedOff(t);
  const worker = (await s.call("GET", `/v1/threads/${s.thread.id}`)).body.worker;
  assert.deepEqual({ state: worker.state, session: worker.session, handoff: worker.handoff }, { state: "seeding", session: null, handoff: { from: handoff.from, git: handoff.git } });
  const stored = s.registry.threads.worker(s.thread.id)!;
  assert.match(stored.handoff!.session, /^[0-9a-f-]{36}$/, "Nexus picks the session the conversation continues under");
  assert.ok(stored.prompt.startsWith("This conversation was handed off to Nexus with `nexus handoff`. It began on laptop in /work/acme") && stored.prompt.endsWith("\n\nThen run the tests."));
  assert.deepEqual(s.registry.threads.pylon(s.thread.pylonId)!.boot.repo, { kind: "clone", url: "git@example.com:acme.git", checkout: { branch: "feature", commit } }, "its pylon clones at the commit origin has");

  const message = await s.call("POST", `/v1/threads/${s.thread.id}/messages`, { text: "are you there?", requestId: "msg:1" });
  assert.equal(message.status, 409);
  assert.equal(message.body.error, `thread ${s.thread.id} waits for its handoff from laptop:/work/acme, so its worker has not started and it takes no messages yet. \`nexus handoff\` there sends the checkout and the conversation, and run again it finishes a handoff that stopped halfway`);
  assert.notEqual(message.body.retryable, true, "no retry of the message ends the wait");

  const again = await s.call("POST", "/v1/threads", start);
  assert.equal(again.status, 201);
  assert.equal(again.body.id, s.thread.id);
  assert.equal(s.registry.threads.worker(s.thread.id)!.handoff!.session, stored.handoff!.session);
  const other = await s.call("POST", "/v1/threads", { ...start, claude: "Something else." });
  assert.equal(other.status, 409);
  assert.match(other.body.error, new RegExp(`request ID handoff:one started thread ${s.thread.id} with another body`));
  assert.equal(s.registry.threads.threads().length, 1);
});

test("a handoff start is refused, with nothing started, for what a pylon could not continue", async (t) => {
  const s = await testApi(t);
  await seedApi(s);
  const unreported = await s.call("POST", "/v1/threads", start);
  assert.equal(unreported.status, 409);
  assert.match(unreported.body.error, /probe has not reported yet, so whether it can continue a handed-off session is unknown/);
  observeNode(s, node, { total: 64, committed: 0 });

  const refused = async (body: unknown, error: RegExp) => {
    const r = await s.call("POST", "/v1/threads", body);
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.match(r.body.error, error);
  };
  const { claude: _, ...noMessage } = start;
  await refused({ ...noMessage, title: "No message" }, /handoff starts a worker on the work, so it needs agent with the message the worker gets first, or claude for a Claude Code worker/);
  await refused({ ...start, handoff: { ...handoff, conversation: { ...conversation, harness: "codex" } } }, /handoff moves a codex session, which only a codex worker continues, so its agent is codex/);
  await refused({ ...noMessage, agent: "antigravity", message: "Then run the tests." }, /handoff moves a claude-code session, which only a claude-code worker continues, so its agent is claude-code/);
  await refused({ ...noMessage, agent: "shell", message: "Go.", handoff: { ...handoff, conversation: { ...conversation, harness: "shell" } } }, /agent: a shell session cannot be a worker/);
  for (const path of ["projects/-work-acme/other.jsonl", "projects/../laptop-1.jsonl", "projects/x/y/laptop-1.jsonl", "/home/someone/.claude/projects/x/laptop-1.jsonl"]) {
    await refused({ ...start, handoff: { ...handoff, conversation: { ...conversation, files: [{ path }] } } }, /handoff: the files of claude-code session laptop-1 are projects\/\*\/laptop-1\.jsonl under its store, where \* is one folder or part of a name, and the start named /);
  }
  await refused({ ...start, handoff: { ...handoff, conversation: { ...conversation, files: [...conversation.files, { path: "projects/x/laptop-1.jsonl" }] } } }, /handoff: the files of claude-code session laptop-1 are/);
  for (const session of ["../x", "n_7"]) await refused({ ...start, handoff: { ...handoff, conversation: { ...conversation, session } } }, /expected a session ID/);
  // The seed gives git the branch and the object IDs, so none may read as an option or a path.
  await refused({ ...start, branch: "--upload-pack=evil" }, /handoff needs branch, the checkout's branch by its git name, and commit/);
  await refused({ ...start, branch: "a..b" }, /handoff needs branch/);
  await refused({ ...start, commit: "c0ffee" }, /handoff needs branch, .* and commit, the full ID of the commit the pylon clones at/);
  await refused({ ...start, handoff: { ...handoff, git: { ...handoff.git, worktree: "HEAD" } } }, /expected a full git object ID, 40 hex digits/);
  await refused({ ...start, handoff: { ...handoff, from: { host: "laptop", path: "work/acme" } } }, /expected an absolute path/);
  // The seed makes the handoff folder a link, so it names one folder one way.
  for (const path of ["/", "/work/acme/", "/work//acme", "/work/./acme", "/work/../acme"]) await refused({ ...start, handoff: { ...handoff, from: { host: "laptop", path } } }, /expected a normal path below \/, with no empty, \. or \.\. folder/);
  await refused({ ...start, handoff: { ...handoff, script: "rm -rf /" } }, /handoff/);

  const { importedHistory: __, ...older } = s.registry.nodes.node(node)!.observation!;
  s.registry.threads.ingested(older, []);
  const old = await s.call("POST", "/v1/threads", start);
  assert.equal(old.status, 409);
  assert.equal(old.body.code, "probe-too-old");
  assert.match(old.body.error, /probe cannot continue a handed-off session from its files, so it needs this release of Nexus on its probe/);
  assert.deepEqual(s.registry.threads.threads(), []);
});

test("a handoff of a session whose agent the pylon's boot would not sign in is refused, with nothing started, and starts once the project grants its sign-in", async (t) => {
  const s = await testApi(t);
  const token = { name: "NEXUS_ANTIGRAVITY_TOKEN", hosts: ["daily-cloudcode-pa.googleapis.com"] };
  await seedApi(s);
  observeNode(s, node, { total: 64, committed: 0 }, { heldSecrets: [token.name] });
  const { claude: message, ...rest } = start;
  const moved = { ...rest, agent: "antigravity", message, handoff: { ...handoff, conversation: { harness: "antigravity", session: "a-1", files: [{ path: "conversations/a-1.db" }] } } };
  const refused = await s.call("POST", "/v1/threads", moved);
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, "no-login");
  assert.equal(refused.body.error, "the seed of this handoff asks Antigravity where its session started, and a pylon signs Antigravity in only through NEXUS_ANTIGRAVITY_TOKEN, which project acme does not grant its pylons. Grant project acme NEXUS_ANTIGRAVITY_TOKEN, then hand off again");
  assert.deepEqual(s.registry.threads.threads(), []);

  const granted = await s.call("PATCH", "/v1/projects/acme", { secrets: [...project.secrets, token] });
  assert.equal(granted.status, 200, JSON.stringify(granted.body));
  const started = await s.call("POST", "/v1/threads", moved);
  assert.equal(started.status, 201, JSON.stringify(started.body));
  assert.equal(s.registry.threads.worker((started.body as Thread).id)!.harness, "antigravity");

  // Pi's adapter lists a session from its file, signed in or not, so a project without the chatgpt login still takes one.
  assert.equal((await s.call("PATCH", "/v1/projects/acme", { logins: [] })).status, 200);
  const pi = await s.call("POST", "/v1/threads", { ...moved, agent: "pi", requestId: "handoff:pi", handoff: { ...handoff, conversation: { harness: "pi", session: "p-1", files: [{ path: "agent/sessions/--work-acme--/2026-12-06T21-39-43-101Z_p-1.jsonl" }] } } });
  assert.equal(pi.status, 201, JSON.stringify(pi.body));
});

test("a handoff start that names its worker as agent claude-code, with the message, starts the same worker", async (t) => {
  const s = await testApi(t);
  await seedApi(s);
  observeNode(s, node, { total: 64, committed: 0 });
  const { claude: message, ...rest } = start;
  const named = await s.call("POST", "/v1/threads", { ...rest, agent: "claude-code", message });
  assert.equal(named.status, 201, JSON.stringify(named.body));
  const { harness, state, prompt, handoff: moved } = s.registry.threads.worker((named.body as Thread).id)!;
  assert.deepEqual({ harness, state, from: moved?.from }, { harness: "claude-code", state: "seeding", from: handoff.from });
  assert.ok(prompt.endsWith(`\n\n${message}`), prompt);
});

test("the seed route wakes a pylon that does not run and is refused until it does, and takes only a thread that waits for a seed", async (t) => {
  const s = await handedOff(t);
  s.probePipes(async () => assert.fail("no pipe opens to a pylon that does not run"));
  const early = await attachTo(s.port, seedPath(s.thread.id, [5]));
  assert.ok("status" in early);
  assert.deepEqual([early.status, early.body.code, early.body.retryable], [409, "not-running", true]);
  assert.deepEqual(s.woken.slice(-1), [node], "asking wakes the pylon");
  assert.ok(s.registry.threads.thread(s.thread.id)!.lastHumanActivityAt !== null, "as a person's request does");

  for (const query of ["", "?transcript=5", "?files=", "?files=0", "?files=-5", "?files=1e3", `?files=${2 ** 31}`, "?files=5,5"]) {
    const bad = await attachTo(s.port, `/v1/threads/${s.thread.id}/seed${query}`);
    assert.ok("status" in bad);
    assert.equal(bad.status, 400, query);
    assert.match(bad.body.error, /files must be the size in bytes of each of the conversation's files/);
  }
  const page = await attachTo(s.port, seedPath(s.thread.id, [5]), { origin: "https://evil.example" });
  assert.ok("status" in page);
  assert.equal(page.status, 403);

  const plain = await s.call("POST", "/v1/threads", { project: "acme", claude: "fix it" });
  const other = await attachTo(s.port, seedPath(plain.body.id, [5]));
  assert.ok("status" in other);
  assert.equal(other.status, 409);
  assert.equal(other.body.error, `thread ${plain.body.id} was not started by a handoff, so it takes no seed`);
});

test("a seed the pylon's script applied ends the wait at where its transcript ends, and one it did not leaves the thread waiting", async (t) => {
  const s = await handedOff(t);
  s.running();
  const ran: (readonly string[])[] = [];
  let script = "cat > /dev/null; echo 'fatal: early EOF'; echo 'nexus handoff: the pack of the checkout'\\''s objects did not come whole'; exit 65";
  s.probePipes(async (argv) => {
    ran.push(argv);
    return processStream("sh", ["-c", script], () => {});
  });
  const waiting = () => s.registry.threads.worker(s.thread.id)!.state;
  const { session } = s.registry.threads.worker(s.thread.id)!.handoff!;

  const cut = await seed(s.port, s.thread.id, [5], Buffer.from("hello"));
  assert.equal(cut.exit, 65);
  assert.match(cut.output, /fatal: early EOF\nnexus handoff: the pack of the checkout's objects did not come whole/, "the client reads what the pylon said");
  assert.equal(waiting(), "seeding");
  // What the pylon is asked to run is the control plane's script, given the start's values as arguments of their own.
  const [sh, c, text, name, ...args] = ran[0]!;
  assert.deepEqual([sh, c, name], ["sh", "-c", "nexus-handoff"]);
  assert.ok(text!.includes("git index-pack --stdin") && !text!.includes("feature") && !text!.includes(handoff.git.head), "the script holds no value a client gave");
  assert.deepEqual(args, ["/home/user/workspace/repo", "feature", handoff.git.head, handoff.git.index, handoff.git.worktree, "4096", "/work/acme", "", "", `/home/user/.claude/projects/-home-user-workspace-repo/${session}.jsonl`, "5"]);

  script = "cat > /dev/null; echo done";
  const unsaid = await seed(s.port, s.thread.id, [5], Buffer.from("hello"));
  assert.equal(unsaid.exit, 70, "a script that does not say what it seeded is not taken as a seed");
  assert.equal(waiting(), "seeding");
  assert.ok(s.logged.some((line) => line.includes("a seed the pylon applied was not recorded")), s.logged.join("\n"));
  script = `cat > /dev/null; echo 'seeded 9 ${hash}'`;
  assert.equal((await seed(s.port, s.thread.id, [5], Buffer.from("hello"))).exit, 70, "nor one that says another size than the route was asked for");
  assert.equal(waiting(), "seeding");

  script = `cat > /dev/null; echo 'seeded 5 ${hash}'`;
  const woken = s.woken.length;
  const applied = await seed(s.port, s.thread.id, [5], Buffer.from("hello"));
  assert.equal(applied.exit, 0);
  const worker = s.registry.threads.worker(s.thread.id)!;
  assert.equal(worker.state, "pending", "the launch may go");
  assert.deepEqual(worker.handoff!.seeded, { offset: 5, skipping: false, before: hash });
  assert.ok(s.woken.length > woken, "and the node is woken for it");
  assert.deepEqual(s.registry.threads.workerTranscript(s.thread.id), { session, cursor: { offset: 5, skipping: false, before: hash }, dropped: 0, readAt: s.registry.threads.workerTranscript(s.thread.id)!.readAt });
  assert.deepEqual(s.registry.threads.workerEntries(s.thread.id).map((e) => e.kind === "notice" ? e.text : e.kind), [
    "This thread continues the Claude Code session from laptop:/work/acme. Its earlier turns are in the session's own history and are not shown or counted here.",
  ]);

  const second = await attachTo(s.port, seedPath(s.thread.id, [5]));
  assert.ok("status" in second);
  assert.equal(second.status, 409);
  assert.equal(second.body.error, `thread ${s.thread.id} has its handoff's seed already, and a second would overwrite what its session did since`);
  assert.equal(ran.length, 4);
});

test("a handoff of a harness without a function of its own keeps its session's ID, and its seed places each file at its path under the store", async (t) => {
  const s = await testApi(t, { harnesses: { notes } });
  await seedApi(s);
  observeNode(s, node, { total: 64, committed: 0 });
  const moved = { harness: "notes", session: "n-7", files: [{ path: "log/2026/n-7.jsonl" }, { path: "db/n-7.db" }] };
  const { claude: message, ...rest } = start;
  const started = await s.call("POST", "/v1/threads", { ...rest, agent: "notes", message, handoff: { ...handoff, conversation: moved } });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const id = (started.body as Thread).id;
  const worker = s.registry.threads.worker(id)!;
  assert.deepEqual([worker.harness, worker.state, worker.handoff!.session], ["notes", "seeding", "n-7"], "its files keep their names, so the session keeps its ID");
  assert.match(worker.prompt, /\nYou may resume in the folder this session started in on laptop\. When that folder is outside \/work\/acme, the work is not in it here: it is in \/home\/user\/workspace\/repo\.\n/);
  const swapped = await s.call("POST", "/v1/threads", { ...rest, agent: "notes", message, requestId: "handoff:two", handoff: { ...handoff, conversation: { ...moved, files: [...moved.files].reverse() } } });
  assert.equal(swapped.status, 400);
  assert.match(swapped.body.error, /handoff: the files of notes session n-7 are log\/\*\/n-7\.jsonl, db\/n-7\.db under its store/);

  observeRunning({ ...s, thread: started.body as Thread }, {});
  const ran: (readonly string[])[] = [];
  s.probePipes(async (argv) => {
    ran.push(argv);
    return processStream("sh", ["-c", `cat > /dev/null; echo 'seeded 5 ${hash}'`], () => {});
  });
  const applied = await seed(s.port, id, [5, 3], Buffer.from("hello"));
  assert.equal(applied.exit, 0);
  assert.deepEqual(ran[0]!.slice(4), [
    "/home/user/workspace/repo", "feature", handoff.git.head, handoff.git.index, handoff.git.worktree, "4096", "/work/acme", "", "", ".notes/log/2026/n-7.jsonl", "5", ".notes/db/n-7.db", "3",
    "--", "node", "/usr/local/bin/nexus-acp-bridge.mjs", "recorded", "n-7", "--", "notes", "acp",
  ], "each place is under the store, which the script puts under its user's home, and then the bridge's command that asks the agent where the session started");
  const seeded = s.registry.threads.worker(id)!;
  assert.deepEqual([seeded.state, seeded.handoff!.seeded], ["pending", { offset: 5, skipping: false, before: hash }], "the handoff keeps where its first file ends");
  assert.equal(s.registry.threads.workerTranscript(id)!.cursor.offset, 0, "the reader of an ACP worker's log does not start after the files the seed wrote");
  assert.deepEqual(s.registry.threads.workerEntries(id).map((e) => e.kind === "notice" ? e.text : e.kind), [
    "This thread continues the Notes session from laptop:/work/acme. Its earlier turns are in the session's own history and are not shown or counted here.",
  ]);
});

test("the notice of a handed-off conversation reads right for every built-in harness that carries one", () => {
  const carried: Handoff = { ...handoff, conversation: { harness: "claude-code", session: "laptop-1", files: [conversation.files[0]!] } };
  const notices = Object.values(harnesses as HarnessDefinitions).filter((h) => h.conversation !== undefined).map((h) => continuesFrom(carried, h.label));
  assert.deepEqual(notices, ["Claude Code", "pi", "Codex", "Antigravity"].map((label) =>
    `This thread continues the ${label} session from laptop:/work/acme. Its earlier turns are in the session's own history and are not shown or counted here.`));
});

test("a handoff of the checkout alone starts its worker fresh on the message, once a seed of no files has applied the checkout", async (t) => {
  const s = await testApi(t);
  await seedApi(s);
  observeNode(s, node, { total: 64, committed: 0 });
  const { conversation: _, ...checkout } = handoff;
  const { claude: message, ...rest } = start;
  const started = await s.call("POST", "/v1/threads", { ...rest, agent: "antigravity", message, handoff: checkout });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const id = (started.body as Thread).id;
  const worker = s.registry.threads.worker(id)!;
  assert.deepEqual([worker.harness, worker.state, worker.prompt], ["antigravity", "seeding", message], "its first prompt is the message, with no note that a session moved");
  const waiting = await s.call("POST", `/v1/threads/${id}/messages`, { text: "are you there?", requestId: "msg:1" });
  assert.equal(waiting.status, 409);
  assert.match(waiting.body.error, /so its worker has not started and it takes no messages yet\. `nexus handoff` there sends the checkout, and run again/);

  observeRunning({ ...s, thread: started.body as Thread }, {});
  const ran: (readonly string[])[] = [];
  s.probePipes(async (argv) => {
    ran.push(argv);
    return processStream("sh", ["-c", `cat > /dev/null; echo 'seeded 0 ${createHash("sha256").digest("hex")}'`], () => {});
  });
  const named = await attachTo(s.port, seedPath(id, [5]));
  assert.ok("status" in named);
  assert.equal(named.status, 400, "a seed of the checkout alone names no file");
  const applied = await seed(s.port, id, [], Buffer.from("pack"));
  assert.equal(applied.exit, 0);
  assert.equal(ran[0]!.length, 13, "the script is given no file");
  assert.equal(s.registry.threads.worker(id)!.state, "pending");
  assert.deepEqual(s.registry.threads.workerEntries(id).map((e) => e.kind === "notice" ? e.text : e.kind), ["This thread continues work from laptop:/work/acme in a new Antigravity session."]);
});
