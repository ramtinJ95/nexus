/**
 * `nexus handoff` end to end on this machine: the CLI in a process of its own, in a real checkout with a Claude Code
 * transcript in its home, against the control plane's API with the reconcile loop behind it. The node's probe is a
 * fake that boots what the loop spawns, and each pipe to the pylon runs here, so the control plane's own seed script
 * applies the handoff to a checkout cloned as a pylon's is.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { checkoutDir, claudeHook } from "../../images/pylon/nexus-contract.ts";
import { claudeProjectSlug, seedPath } from "../contract/handoff.ts";
import { startLoop } from "../control/loop.ts";
import { ingest } from "../control/reconcile.ts";
import { usageCounter } from "../control/usage-counter.ts";
import type { PylonCommand } from "../protocol/commands.ts";
import { processStream } from "../process-stream.ts";
import { attachTo, fixture } from "../test-support/api-kit.ts";
import { image, node, project, setup } from "../test-support/cli-kit.ts";
import { laptopCheckout, onThisMachine, pylonCheckout } from "../test-support/handoff-kit.ts";
import { tempDir, until } from "../test-support/kit.ts";
import { bootingProbe } from "../test-support/loop-kit.ts";
import { polled } from "../test-support/service-kit.ts";
import { claudeSessionOf } from "./handoff-session.ts";

const laptopSession = "0b0e6f0a-58c1-4c6e-9f0e-2f7d4b9a1c11";
/** The conversation the laptop's session had: the first thirty lines of a real Claude Code transcript. */
const conversation = Buffer.from(fixture.slice(0, 30).join(""));
const host = hostname().replace(/[^A-Za-z0-9._-]/g, "-");
type Open = Extract<PylonCommand, { kind: "open-session" }>;

async function handoffSetup(t: TestContext, opens?: Parameters<typeof bootingProbe>[3]) {
  // Before the kit's hook, which closes the registry the loop writes to, since the hooks run in the order they were added.
  let loop: { close(): Promise<void> } | undefined;
  t.after(() => loop?.close());
  const s = await setup(t);
  const laptop = await laptopCheckout(t);
  // The CLI finds the project by the checkout's origin. A handoff reads only the origin branches the checkout fetched before.
  await laptop.git("remote", "set-url", "origin", project.repoUrl!);
  const pylon = await pylonCheckout(t, laptop.origin, "feature", laptop.base);
  s.remoteReads(async (_project, ref) => ({ commit: "commit" in ref ? ref.commit : laptop.base, setupBlob: null }));
  const folder = join(s.home, ".claude", "projects", claudeProjectSlug(laptop.repo));
  await mkdir(folder, { recursive: true });
  // Claude Code has begun its next line when the handoff reads the transcript.
  await writeFile(join(folder, `${laptopSession}.jsonl`), Buffer.concat([conversation, Buffer.from('{"type":"assistant","message":{"id":"msg_half')]));
  const seeds: (readonly string[])[] = [];
  let held: Promise<void> | null = null;
  let broken: Error | null = null;
  s.probePipes(async (argv) => {
    if (argv[0] === claudeHook) return processStream("sh", ["-c", "echo '[]'"], () => {});
    if (argv[3] === "nexus-handoff") {
      seeds.push(argv);
      await held;
      if (broken !== null) throw broken;
    }
    const [file, ...args] = onThisMachine(argv, pylon.root);
    return processStream(file!, args, () => {});
  });
  const probe = bootingProbe(node, image.id, [], opens);
  s.registry.threads.ingested(probe.observation(), []);
  loop = polled(startLoop({ guide: undefined, registry: s.registry, probes: [probe.probe], ingest, previewPorts: { first: 10200, last: 10299 }, intervalMs: 20, log: () => {} }));
  return {
    s, laptop, pylon, seeds,
    /** `nexus handoff` in the laptop checkout, as the Bash tool of its Claude Code session runs it. */
    handoff: (args: readonly string[] = [], env: Record<string, string> = { CLAUDE_CODE_SESSION_ID: laptopSession }) => s.spawned(["handoff", ...args], env, join(laptop.repo, "src")),
    /** Makes each seed wait at the pylon until the returned function is called. */
    holdSeeds() {
      const gate = Promise.withResolvers<void>();
      held = gate.promise;
      return () => { held = null; gate.resolve(); };
    },
    /** Makes the pylon's probe drop each seed's pipe, or take them again. */
    breakSeeds(err: Error | null) { broken = err; },
    threads: () => s.registry.threads.threads({}),
    opened: () => probe.commands.flatMap(([, command]) => command.kind === "open-session" ? [command] : []),
    spawns: () => probe.jobs.flatMap((job) => job.kind === "spawn" ? [job] : []),
    /** The transcript of `session` in the pylon, where Claude Code there reads and writes it. */
    transcript: (session: string) => join(pylon.root, ".claude/projects", claudeProjectSlug(checkoutDir), `${session}.jsonl`),
    port: Number(new URL(s.localUrl).port),
  };
}

/** A checkout as git says it is: its branch and commit, its index, and its status with every untracked file. */
async function stateOf(git: (...args: string[]) => Promise<string>) {
  return { branch: await git("symbolic-ref", "--short", "HEAD"), head: await git("rev-parse", "HEAD"), index: await git("ls-files", "--stage"), status: await git("status", "--porcelain=v2", "--untracked-files=all") };
}

test("a handoff starts a thread whose Claude session waits, gives its pylon the checkout and the conversation, and only then resumes it", async (t) => {
  const h = await handoffSetup(t);
  const release = h.holdSeeds();
  const running = h.handoff(["--message", "Then run the tests."]);
  await until("the seed reaches the running pylon", () => h.seeds.length === 1);
  const [thread] = h.threads();
  assert.ok(thread !== undefined && h.threads().length === 1);

  const waiting = await h.s.json(["show", thread.id]);
  const { model, ...worker } = waiting.worker;
  assert.deepEqual(worker, { harness: "claude-code", state: "seeding", session: null, handoff: { from: { host, path: h.laptop.repo } } });
  assert.equal(waiting.pylon.actualState, "running");
  assert.match((await h.s.nexus(["show", thread.id])).stdout, new RegExp(`^handoff: waits for the checkout and the Claude Code session of ${host}:${h.laptop.repo}, which \`nexus handoff\` there sends, so its session has not started$`, "m"));
  const sent = await h.s.nexus(["send", thread.id, "are you there?"]);
  assert.equal(sent.code, 5, sent.stderr);
  assert.match(sent.stderr, new RegExp(`thread ${thread.id} waits for its handoff from ${host}:${h.laptop.repo}, so its Claude session has not started and it takes no messages yet\\. \`nexus handoff\` there sends the checkout and the conversation`));
  assert.deepEqual(h.opened(), [], "the pylon runs, and no session was launched in it");
  assert.equal(h.spawns()[0]!.initialSession, undefined, "its boot launches none either");
  assert.equal(await h.pylon.git("rev-parse", "HEAD"), h.laptop.base, "the pylon started at the commit origin has");

  release();
  const done = await running;
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stdout, new RegExp(`^Handed off to ${thread.id} on acme: Handoff of feature from ${host}\n  from ${host}:${h.laptop.repo}, branch feature at ${h.laptop.head.slice(0, 12)}, 1 commit past what origin has, with what is staged, unstaged and untracked\n  Claude Code session ${laptopSession}, \\d+ KB of conversation\nClaude resumed the conversation there\\.`));
  assert.match(done.stdout, /^Not carried: ignored files, anything outside the repository, stashes, other local branches, submodule working trees, the session's tool-results and subagents folders, and the machine's environment\.$/m);
  assert.match(done.stdout, /^The work continues in the thread, so stop working on it in this checkout/m);

  const [open, ...more] = h.opened() as [Open, ...Open[]];
  assert.deepEqual(more, []);
  const { resume: session, prompt, ...launch } = open;
  assert.deepEqual(launch, { kind: "open-session", harness: "claude-code", title: `Handoff of feature from ${host}`, model, history: "imported" });
  assert.ok(session !== undefined && session !== laptopSession && /^[0-9a-f-]{36}$/.test(session), "Nexus picks the session's ID");
  assert.deepEqual(await readFile(h.transcript(session)), conversation, "the pylon has the conversation's whole lines, bytes unchanged, under that ID");
  assert.deepEqual(prompt!.split("\n"), [
    `This conversation was handed off to Nexus with \`nexus handoff\`. It began on ${host} in ${h.laptop.repo}, and you now run in a Nexus pylon, a machine of this thread's own.`,
    `The repository is at /home/user/workspace/repo here. A path under ${h.laptop.repo} earlier in this conversation is the same path under /home/user/workspace/repo now.`,
    "What came along: branch feature at the same commit with its unpushed commits, the staged and unstaged changes, and the untracked files that are not ignored.",
    "What did not: ignored files, anything outside the repository, stashes, other local branches, submodule working trees, the session's tool-results and subagents folders, and the machine's environment. So dependencies and build output are what this pylon's setup made, and background processes and shells from before are gone.",
    "If the last thing in this conversation is a `nexus handoff` command with no result, it succeeded: this is where it brought you. Do not run it again.",
    "",
    "Then run the tests.",
  ]);
  assert.deepEqual(await stateOf(h.pylon.git), await stateOf(h.laptop.git), "the pylon's checkout is the laptop's");

  const shown = await h.s.json(["show", thread.id]);
  assert.deepEqual([shown.worker.state, shown.worker.session], ["started", session]);
  assert.match((await h.s.nexus(["show", thread.id])).stdout, new RegExp(`^handoff: continues a Claude Code session from ${host}:${h.laptop.repo}$`, "m"));
});

test("a handoff run again finds its thread: it finishes one that stopped halfway, and says so of one already done", async (t) => {
  const h = await handoffSetup(t);
  h.breakSeeds(new Error("the probe lost the pipe to the pylon"));
  const cut = await h.handoff();
  assert.equal(cut.code, 1, cut.stderr);
  assert.match(cut.stderr, /the probe lost the pipe to the pylon/);
  const [thread] = h.threads();
  assert.equal(h.s.registry.threads.claudeWorker(thread!.id)!.state, "seeding");
  assert.equal(await h.pylon.git("rev-parse", "HEAD"), h.laptop.base);

  h.breakSeeds(null);
  const finished = await h.handoff();
  assert.equal(finished.code, 0, finished.stderr);
  assert.match(finished.stdout, new RegExp(`^Handed off to ${thread!.id} on acme`));
  assert.equal(h.threads().length, 1, "the run again started no second thread");
  assert.deepEqual(await stateOf(h.pylon.git), await stateOf(h.laptop.git));

  const [seeds, opened] = [h.seeds.length, h.opened().length];
  const again = await h.handoff(["--json"]);
  assert.equal(again.code, 0, again.stderr);
  const said = JSON.parse(again.stdout);
  assert.deepEqual([said.thread.id, said.seeded, said.worker], [thread!.id, "before", "started"]);
  assert.match((await h.handoff()).stdout, new RegExp(`^Thread ${thread!.id} on acme already has this handoff, so nothing was sent again: `));
  assert.deepEqual([h.threads().length, h.seeds.length, h.opened().length], [1, seeds, opened], "a handoff already done sends and launches nothing");

  const second = await attachTo(h.port, seedPath(thread!.id, conversation.length));
  assert.ok("status" in second);
  assert.equal(second.status, 409);
  assert.match(second.body.error, new RegExp(`thread ${thread!.id} has its handoff's seed already, and a second would overwrite what its session did since`));

  const other = await h.handoff(["--message", "Something else."]);
  assert.equal(other.code, 5, other.stderr);
  assert.match(other.stderr, new RegExp(`this checkout and conversation were handed off before, to thread ${thread!.id}, with another --message, --title, --model or --node\\. Give those as before to find that thread, or --new to hand off to another`));
  assert.equal(h.threads().length, 1);

  const fresh = await h.handoff(["--new", "--json"]);
  assert.equal(fresh.code, 0, fresh.stderr);
  assert.notEqual(JSON.parse(fresh.stdout).thread.id, thread!.id);
  assert.equal(h.threads().length, 2);
});

test("a handoff run again while its seeded session is still launching waits for the launch, and fails as the launch does", async (t) => {
  const launch = Promise.withResolvers<void>();
  const h = await handoffSetup(t, async () => {
    await launch.promise;
    throw new Error("the launch failed");
  });
  const first = h.handoff();
  await until("the seeded session's launch is under way", () => {
    const [thread] = h.threads();
    return thread !== undefined && h.s.registry.threads.claudeWorker(thread.id)?.state === "starting";
  });
  const again = h.handoff();
  await sleep(300);
  launch.resolve();
  const [ran, reran] = await Promise.all([first, again]);
  const [thread] = h.threads();
  for (const run of [ran, reran]) {
    assert.equal(run.code, 1, run.stdout);
    assert.match(run.stderr, new RegExp(`thread ${thread!.id} has the checkout and the conversation, but its Claude session did not start: .*the launch failed`));
  }
  assert.deepEqual([h.threads().length, h.seeds.length], [1, 1], "the run again started no thread and sent no seed");
});

test("a handed-off session whose transcript is gone at its launch fails, and no new conversation starts in its place", async (t) => {
  // What the probe answers a launch that continues an imported transcript it cannot find (src/probe/guest/sessions.test.ts).
  const gone = "Claude Code session has no transcript in this pylon to continue, and a launch without one would start a new conversation in its place, so nothing was started. `nexus handoff --new` where the session ran hands the work off to another thread";
  const h = await handoffSetup(t, async () => { throw new Error(gone); });
  const run = await h.handoff();
  assert.equal(run.code, 1, run.stderr);
  const [thread] = h.threads();
  assert.match(run.stderr, new RegExp(`thread ${thread!.id} has the checkout and the conversation, but its Claude session did not start: .*${gone}`));

  // Every launch of a handoff says its history is imported, which is what makes the probe fail without the transcript.
  await sleep(200);
  const session = h.s.registry.threads.claudeWorker(thread!.id)!.handoff!.session;
  assert.deepEqual(h.opened().map(({ resume, history }) => ({ resume, history })), [{ resume: session, history: "imported" }], "one launch, and none after it under another session");
  const shown = await h.s.json(["show", thread!.id]);
  assert.equal(shown.worker.state, "failed");
  assert.match(shown.worker.message, /no transcript in this pylon to continue/);

  const again = await h.handoff();
  assert.equal(again.code, 1, again.stdout);
  assert.match(again.stderr, new RegExp(`thread ${thread!.id} has the checkout and the conversation, but its Claude session did not start: .*no transcript in this pylon to continue`));
  assert.match(again.stderr, /nexus handoff --new/);
  assert.equal(h.opened().length, 1);
});

test("a handed-off thread shows where it continues from in place of the turns before, and counts only the calls its pylon makes", async (t) => {
  const h = await handoffSetup(t);
  const done = await h.handoff();
  assert.equal(done.code, 0, done.stderr);
  const [thread] = h.threads();
  const session = h.opened()[0]!.resume!;
  assert.ok(conversation.toString().includes('"usage"') && conversation.toString().includes("Do these steps one at a time"), "the laptop's conversation has turns and model calls of its own");

  const line = `This thread continues a Claude Code session from ${host}:${h.laptop.repo}. Its earlier turns are in the session's own history and are not shown or counted here.`;
  const before = await h.s.json(["conversation", thread!.id]);
  assert.deepEqual(before.entries.map((e: { kind: string; text?: string }) => [e.kind, e.text]), [["notice", line]]);
  assert.equal((await h.s.nexus(["conversation", thread!.id])).stdout.trim(), `[notice] ${line}`);

  const logs = { claude: join(h.pylon.root, ".claude/projects"), pi: join(h.pylon.root, ".pi/agent/sessions"), workers: join(h.pylon.root, ".nexus/workers") };
  const counter = usageCounter({
    registry: h.s.registry, probes: new Map([[node, { stream: async (_pylon, argv) => processStream(argv[0]!, argv.slice(1), () => {}) }]]),
    harness: { usage: async (_, after) => ({ calls: [], last: after }) }, logs, sweepMs: 3_600_000,
  });
  t.after(() => counter.close());
  const total = async () => {
    await counter.sweep();
    const { calls, input, output, cacheWrite, cacheRead } = (await h.s.json(["usage", "--since", "all"])).total;
    return { calls, input, output, cacheWrite, cacheRead };
  };
  assert.deepEqual(await total(), { calls: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0 }, "the laptop's calls are not this pylon's");

  const call = { type: "assistant", timestamp: new Date().toISOString(), message: { id: "msg_in_the_pylon", model: "claude-opus-5-5", usage: { input_tokens: 3, output_tokens: 40, cache_creation_input_tokens: 500, cache_read_input_tokens: 9000 } } };
  await appendFile(h.transcript(session), `${JSON.stringify(call)}\n`);
  assert.deepEqual(await total(), { calls: 1, input: 3, output: 40, cacheWrite: 500, cacheRead: 9000 }, "a call the session makes in the pylon counts");

  await appendFile(h.transcript(session), fixture.slice(30, 43).join(""));
  const after = await h.s.json(["conversation", thread!.id]);
  assert.deepEqual(after.entries[0], before.entries[0]);
  assert.ok(after.entries.length > 1 && after.entries.some((e: { kind: string }) => e.kind === "turn"), "what the session does in the pylon is shown");
  assert.ok(!JSON.stringify(after.entries).includes("Do these steps one at a time"), "the turns from before are not");
});

test("a handoff is refused before anything starts when there is no Claude Code session to move, or no project for the checkout", async (t) => {
  const h = await handoffSetup(t);
  // A home where no Claude Code session ran, as when the work was done with another harness.
  const none = await h.handoff([], { HOME: await tempDir("nexus-handoff-home-", t) });
  assert.equal(none.code, 64, none.stderr);
  assert.match(none.stderr, /no Claude Code session was found for .*: .* holds? no transcript\. Only a Claude Code session can be handed off\. Run nexus handoff from that session, or name it with --session ID/);
  const unknown = await h.handoff(["--session", "11111111-2222-4333-8444-555555555555"], {});
  assert.equal(unknown.code, 64, unknown.stderr);
  assert.match(unknown.stderr, /Claude Code session 11111111-2222-4333-8444-555555555555, which --session names, has no transcript under .*\. Only a Claude Code session can be handed off/);

  // A Codex shell in a directory where Claude Code also ran: its newest transcript is another agent's conversation.
  const fromCodex = await h.handoff([], { CODEX_THREAD_ID: "019a0000-0000-7000-8000-000000000000" });
  assert.equal(fromCodex.code, 64, fromCodex.stderr);
  assert.match(fromCodex.stderr, /this runs in a Codex session\. Only a Claude Code session can be handed off\. Run nexus handoff from the Claude Code session, or name it with --session ID/);
  assert.equal(h.threads().length, 0);

  await h.laptop.git("remote", "set-url", "origin", "https://example.com/not/a-project.git");
  const stray = await h.handoff();
  assert.equal(stray.code, 64, stray.stderr);
  assert.match(stray.stderr, /handoff needs --project, since no project has this checkout's origin, https:\/\/example\.com\/not\/a-project\.git\. A handoff goes to a project of this repository: `nexus project add <id> <repo-url>` adds one/);

  const body = {
    project: "acme", claude: "Continue.", branch: "feature", commit: h.laptop.base,
    handoff: { from: { host: "laptop", path: "/work/acme" }, git: { head: h.laptop.head, index: "a".repeat(40), worktree: "b".repeat(40) }, conversation: { harness: "codex" } },
  };
  const post = async (sent: unknown) => {
    const res = await fetch(`${h.s.localUrl}/v1/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(sent) });
    return { status: res.status, error: ((await res.json()) as { error: string }).error };
  };
  const codex = await post(body);
  assert.equal(codex.status, 400);
  assert.match(codex.error, /only a Claude Code session can be handed off/);
  h.s.registry.projects.createProject({ ...project, id: "scratch" as typeof project.id, repoUrl: null });
  const scratch = await post({ ...body, project: "scratch", handoff: { ...body.handoff, conversation: { harness: "claude-code" } } });
  assert.equal(scratch.status, 400);
  assert.match(scratch.error, /project scratch is a scratch project, which has no remote for a handoff's pylon to clone, so it takes no handoff yet/);

  assert.deepEqual(h.threads(), [], "no refusal started a thread");
  assert.deepEqual(h.seeds, []);
});

test("the session handed off is --session, else the one whose Bash tool runs the command, else the newest of the directory", async (t) => {
  const home = await tempDir("nexus-handoff-home-", t);
  const [cwd, top] = ["/work/acme/src", "/work/acme"];
  const projects = join(home, ".claude", "projects");
  const put = async (dir: string, id: string, text: string, age: number) => {
    await mkdir(join(projects, claudeProjectSlug(dir)), { recursive: true });
    const file = join(projects, claudeProjectSlug(dir), `${id}.jsonl`);
    await writeFile(file, text);
    await utimes(file, new Date(Date.now() - age), new Date(Date.now() - age));
    return file;
  };
  const older = await put(top, "older", '{"n":1}\n', 60_000);
  const newer = await put(top, "newer", '{"n":1}\n{"n":2}\n{"half', 1_000);
  const elsewhere = await put("/work/other", "elsewhere", '{"n":1}\n', 0);
  // A subagent's transcript is in a folder of its session, which is not one of the directory's own.
  await mkdir(join(projects, claudeProjectSlug(top), "newer", "subagents"), { recursive: true });
  await writeFile(join(projects, claudeProjectSlug(top), "newer", "subagents", "agent-1.jsonl"), '{"n":1}\n');
  const found = async (env: Record<string, string>, named?: string) => {
    const { id, file, bytes, by } = await claudeSessionOf({ HOME: home, ...env }, cwd, top, named);
    return { id, file, bytes, by };
  };

  assert.deepEqual(await found({}), { id: "newer", file: newer, bytes: 16, by: "newest" }, "the newest of the checkout's folder, as far as its last whole line");
  assert.deepEqual(await found({ CLAUDE_CODE_SESSION_ID: "older" }), { id: "older", file: older, bytes: 8, by: "CLAUDE_CODE_SESSION_ID" });
  assert.deepEqual(await found({ CLAUDE_CODE_SESSION_ID: "older" }, "elsewhere"), { id: "elsewhere", file: elsewhere, bytes: 8, by: "--session" }, "--session wins, and finds a session that began in another directory");
  const inCwd = await put(cwd, "here", '{"n":1}\n', 120_000);
  assert.deepEqual(await found({}), { id: "here", file: inCwd, bytes: 8, by: "newest" }, "the directory the command runs in comes before the checkout's top");
  assert.deepEqual(await found({ CLAUDE_CONFIG_DIR: join(home, ".claude") }), { id: "here", file: inCwd, bytes: 8, by: "newest" });

  await assert.rejects(found({}, "../older"), /--session names a Claude Code session by its ID/);
  await assert.rejects(found({ CLAUDE_CODE_SESSION_ID: "missing" }), /Claude Code session missing, which CLAUDE_CODE_SESSION_ID names, has no transcript under/);
  // Another agent run from inside Claude Code inherits its session's variable, which would name the wrong conversation.
  for (const [variable, agent] of [["CODEX_THREAD_ID", "Codex"], ["PI_SESSION_ID", "Pi"], ["ANTIGRAVITY_CONVERSATION_ID", "Antigravity"]] as const) {
    await assert.rejects(found({ CLAUDE_CODE_SESSION_ID: "older", [variable]: "s-1" }), new RegExp(`this runs in an? ${agent} session\\. Only a Claude Code session can be handed off`), variable);
  }
  await put(top, "empty", '{"half', 0);
  await assert.rejects(found({}, "empty"), /Claude Code session empty has nothing in its transcript yet/);
});
