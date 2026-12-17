/**
 * `nexus handoff` end to end on this machine: the CLI in a process of its own, in a real checkout with a Claude Code
 * transcript in its home, against the control plane's API with the reconcile loop behind it. Then how the CLI finds a
 * session from the harness definitions, with a definition of the tests' own beside the built-ins. The node's probe is a
 * fake that boots what the loop spawns, and each pipe to the pylon runs here, so the control plane's own seed script
 * applies the handoff to a checkout cloned as a pylon's is.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFile, chmod, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable, Writable } from "node:stream";
import { checkoutDir, claudeHook } from "../../images/pylon/nexus-contract.ts";
import type { HarnessView } from "../contract/config.ts";
import { claudeProjectSlug, seedPath } from "../contract/handoff.ts";
import { startLoop } from "../control/loop.ts";
import { soloPolicy } from "../control/install-policy.ts";
import { ingest } from "../control/reconcile.ts";
import { usageCounter } from "../control/usage-counter.ts";
import type { PylonCommand } from "../protocol/commands.ts";
import { withBuiltIns } from "../protocol/harnesses.ts";
import { processStream } from "../backends/process-stream.ts";
import { attachTo, fixture } from "../test-support/api-kit.ts";
import { image, node, project, setup } from "../test-support/cli-kit.ts";
import { filesOf, gitIn, laptopCheckout, notesHarness, onThisMachine, pylonCheckout } from "../test-support/handoff-kit.ts";
import { tempDir, until } from "../test-support/kit.ts";
import { bootingProbe } from "../test-support/loop-kit.ts";
import { polled } from "../test-support/service-kit.ts";
import { handoffCommands } from "./commands/handoff.ts";
import { atLeast, minControlVersion, versionParts } from "./config.ts";
import { checkoutOf } from "./handoff-git.ts";
import { carried, sessionOf } from "./handoff-session.ts";
import { main } from "./main.ts";
import { CliError, UsageError } from "./errors.ts";

const laptopSession = "0b0e6f0a-58c1-4c6e-9f0e-2f7d4b9a1c11";
/** The conversation the laptop's session had: the first thirty lines of a real Claude Code transcript. */
const conversation = Buffer.from(fixture.slice(0, 30).join(""));
const host = hostname().replace(/[^A-Za-z0-9._-]/g, "-");
type Open = Extract<PylonCommand, { kind: "open-session" }>;

async function handoffSetup(t: TestContext, opens?: Parameters<typeof bootingProbe>[3]) {
  // Before the kit's hook, which closes the registry the loop writes to, since the hooks run in the order they were added.
  let loop: ReturnType<typeof startLoop> | undefined;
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
    // The laptop's checkout is on this machine too, so the pylon's handoff folder is the same path under the pylon's root.
    const [file, ...args] = onThisMachine(argv, pylon.root).map((arg) => arg === laptop.repo ? join(pylon.root, arg) : arg);
    return processStream(file!, args, () => {});
  });
  const probe = bootingProbe(node, image.id, [], opens);
  s.registry.threads.ingested(probe.observation(), []);
  loop = polled(startLoop({ guide: undefined, registry: s.registry, probes: [probe.probe], ingest, policy: soloPolicy, previewPorts: { first: 10200, last: 10299 }, intervalMs: 20, log: () => {} }));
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
    tick: () => loop!.wake(node),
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
  assert.deepEqual(worker, { harness: "claude-code", state: "seeding", session: null, handoff: { from: { host, path: h.laptop.repo }, git: { head: h.laptop.head, index: await h.laptop.git("write-tree"), worktree: worker.handoff.git.worktree } } });
  assert.match(worker.handoff.git.worktree, /^[0-9a-f]{40}$/);
  assert.equal(waiting.pylon.actualState, "running");
  assert.match((await h.s.nexus(["show", thread.id])).stdout, new RegExp(`^handoff: waits for the checkout and the session of ${host}:${h.laptop.repo}, which \`nexus handoff\` there sends, so its worker has not started$`, "m"));
  const sent = await h.s.nexus(["send", thread.id, "are you there?"]);
  assert.equal(sent.code, 5, sent.stderr);
  assert.match(sent.stderr, new RegExp(`thread ${thread.id} waits for its handoff from ${host}:${h.laptop.repo}, so its worker has not started and it takes no messages yet\\. \`nexus handoff\` there sends the checkout and the conversation`));
  assert.deepEqual(h.opened(), [], "the pylon runs, and no session was launched in it");
  assert.equal(h.spawns()[0]!.initialSession, undefined, "its boot launches none either");
  assert.equal(await h.pylon.git("rev-parse", "HEAD"), h.laptop.base, "the pylon started at the commit origin has");

  release();
  const done = await running;
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stdout, new RegExp(`^Handed off to ${thread.id} on acme: Handoff of feature from ${host}\n  from ${host}:${h.laptop.repo}, branch feature at ${h.laptop.head.slice(0, 12)}, 1 commit past what origin has, with what is staged, unstaged and untracked\n  Claude Code session ${laptopSession}, \\d+ KB of conversation\nClaude Code resumed the conversation there\\.`));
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
    `The repository is at /home/user/workspace/repo here. A path under ${h.laptop.repo} earlier in this conversation still resolves here, and the checkout's own path is /home/user/workspace/repo.`,
    "What came along: branch feature at the same commit with its unpushed commits, the staged and unstaged changes, and the untracked files that are not ignored.",
    "What did not: ignored files, anything outside the repository, stashes, other local branches, submodule working trees, the session's tool-results and subagents folders, and the machine's environment. So dependencies and build output are what this pylon's setup made, and background processes and shells from before are gone.",
    "If the last thing in this conversation is a `nexus handoff` command with no result, it succeeded: this is where it brought you. Do not run it again.",
    "",
    "Then run the tests.",
  ]);
  assert.deepEqual(await stateOf(h.pylon.git), await stateOf(h.laptop.git), "the pylon's checkout is the laptop's");
  assert.deepEqual(await stateOf(gitIn(join(h.pylon.root, h.laptop.repo))), await stateOf(h.laptop.git), "and is at the laptop's path too");

  const shown = await h.s.json(["show", thread.id]);
  assert.deepEqual([shown.worker.state, shown.worker.session], ["started", session]);
  assert.match((await h.s.nexus(["show", thread.id])).stdout, new RegExp(`^handoff: continues work handed off from ${host}:${h.laptop.repo}$`, "m"));
});

test("a handoff run again finds its thread: it finishes one that stopped halfway, and says so of one already done", async (t) => {
  const h = await handoffSetup(t);
  h.breakSeeds(new Error("the probe lost the pipe to the pylon"));
  const cut = await h.handoff();
  assert.equal(cut.code, 1, cut.stderr);
  assert.match(cut.stderr, /the probe lost the pipe to the pylon/);
  const [thread] = h.threads();
  assert.equal(h.s.registry.threads.worker(thread!.id)!.state, "seeding");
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

  const second = await attachTo(h.port, seedPath(thread!.id, [conversation.length]));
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

test("a session the pylon refuses leaves no file of it there, under any name, and the command does not say to run it again", async (t) => {
  const h = await handoffSetup(t);
  const id = "c0dec0de";
  const rollout = join(h.s.home, ".codex", "sessions/2026/12/08", `rollout-2026-12-08T10-00-00-${id}.jsonl`);
  await mkdir(dirname(rollout), { recursive: true });
  await writeFile(rollout, `${JSON.stringify({ type: "session_meta", payload: { id, cwd: h.laptop.repo, source: "exec", model_provider: "openai" } })}\n`);
  const refused = await h.handoff(["--harness", "codex", "--session", id, "--message", "Say OK."], {});
  assert.equal(refused.code, 1, refused.stderr);
  const [thread] = h.threads();
  assert.match(refused.stderr, new RegExp(`the pylon of ${thread!.id} refused the handoff \\(exit 66\\):\nnexus handoff: \\S+${id}\\.jsonl cannot land here: \`codex exec\` made this session`));
  assert.doesNotMatch(refused.stderr, /run again/);
  assert.deepEqual(await filesOf(join(h.pylon.root, ".codex"), id), []);
  assert.equal(await h.pylon.git("rev-parse", "HEAD"), h.laptop.base, "and the checkout is as it was");
});

test("a seed that fails at a later step leaves no file of the session beside its place, says to run it again, and run again finishes the handoff", async (t) => {
  const h = await handoffSetup(t);
  // Another git in the pylon holds the index, so the seed fails once its file is written, at the checkout.
  const lock = join(h.pylon.repo, ".git", "index.lock");
  await writeFile(lock, "");
  const failed = await h.handoff();
  assert.equal(failed.code, 1, failed.stderr);
  const [thread] = h.threads();
  assert.match(failed.stderr, new RegExp(`the pylon of ${thread!.id} did not take the handoff \\(exit 128\\)\\. \`nexus handoff\` run again sends it again:\n`));
  assert.deepEqual(await filesOf(join(h.pylon.root, ".claude"), ".jsonl"), [], "the transcript, under the session Nexus picked, is not beside its place either");

  await rm(lock);
  const finished = await h.handoff();
  assert.equal(finished.code, 0, finished.stderr);
  assert.match(finished.stdout, new RegExp(`^Handed off to ${thread!.id} on acme`));
  assert.deepEqual(await stateOf(h.pylon.git), await stateOf(h.laptop.git));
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
    return thread !== undefined && h.s.registry.threads.worker(thread.id)?.state === "starting";
  });
  const connectsBefore = h.s.proxy.connects.length;
  const again = h.handoff();
  // `again` opens one pooled GET connection and one fresh POST /v1/threads connection before polling the launching worker.
  await until("the second handoff submitted its start request", () => h.s.proxy.connects.length >= connectsBefore + 2);
  const requestsAfterPost = h.s.requests();
  await until("the second handoff read the launching thread state", () => h.s.requests() > requestsAfterPost);
  launch.resolve();
  const [ran, reran] = await Promise.all([first, again]);
  const [thread] = h.threads();
  for (const run of [ran, reran]) {
    assert.equal(run.code, 1, run.stdout);
    assert.match(run.stderr, new RegExp(`thread ${thread!.id} has the checkout and the conversation, but its Claude Code session did not start: .*the launch failed`));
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
  assert.match(run.stderr, new RegExp(`thread ${thread!.id} has the checkout and the conversation, but its Claude Code session did not start: .*${gone}`));

  // Every launch of a handoff says its history is imported, which is what makes the probe fail without the transcript.
  await h.tick();
  await h.tick();
  const session = h.s.registry.threads.worker(thread!.id)!.handoff!.session;
  assert.deepEqual(h.opened().map(({ resume, history }) => ({ resume, history })), [{ resume: session, history: "imported" }], "one launch, and none after it under another session");
  const shown = await h.s.json(["show", thread!.id]);
  assert.equal(shown.worker.state, "failed");
  assert.match(shown.worker.message, /no transcript in this pylon to continue/);

  const again = await h.handoff();
  assert.equal(again.code, 1, again.stdout);
  assert.match(again.stderr, new RegExp(`thread ${thread!.id} has the checkout and the conversation, but its Claude Code session did not start: .*no transcript in this pylon to continue`));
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

  const line = `This thread continues the Claude Code session from ${host}:${h.laptop.repo}. Its earlier turns are in the session's own history and are not shown or counted here.`;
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

test("a handoff is refused before anything starts when no session or several are found, its agent's conversation cannot move, or no project has the checkout", async (t) => {
  const h = await handoffSetup(t);
  const none = await h.handoff([], {});
  assert.equal(none.code, 64, none.stderr);
  assert.match(none.stderr, /this runs in no agent session Nexus knows, since none of CLAUDE_CODE_SESSION_ID, PI_SESSION_ID, CODEX_THREAD_ID, ANTIGRAVITY_CONVERSATION_ID is set\. Name the session with --harness H --session ID, where H is one of claude-code, pi, codex, antigravity, or move this checkout alone with --agent A --message M/);
  const unknown = await h.handoff(["--harness", "claude-code", "--session", "11111111-2222-4333-8444-555555555555"], {});
  assert.equal(unknown.code, 64, unknown.stderr);
  assert.match(unknown.stderr, /Claude Code session 11111111-2222-4333-8444-555555555555, which --session names, has no file projects\/\*\/11111111-2222-4333-8444-555555555555\.jsonl under .*\/\.claude\. Hand it off from the machine it ran on, or name another with --session ID/);

  // Pi run from Claude Code's Bash tool inherits CLAUDE_CODE_SESSION_ID, which names Claude Code's session, not Pi's.
  const nested = await h.handoff([], { CLAUDE_CODE_SESSION_ID: laptopSession, PI_SESSION_ID: "019a0000-0000-7000-8000-000000000001" });
  assert.equal(nested.code, 64, nested.stderr);
  assert.match(nested.stderr, /this runs inside 2 agent sessions at once, as when one agent is started from inside another, which inherits its variable: CLAUDE_CODE_SESSION_ID names a Claude Code session, and PI_SESSION_ID names a pi session\. Nothing moved\. Name the agent whose conversation moves with --harness, as --harness claude-code/);
  // Pi's exec_command tool, from @howaboua/pi-codex-conversion, run from Claude Code's Bash tool: Pi marks the command
  // and gives it no PI_SESSION_ID, so Claude Code's variable stands alone.
  const unnamed = await h.handoff([], { CLAUDE_CODE_SESSION_ID: laptopSession, CLAUDECODE: "1", AI_AGENT: "pi", PI_CODING_AGENT: "true" });
  assert.equal(unnamed.code, 64, unnamed.stderr);
  assert.match(unnamed.stderr, /PI_CODING_AGENT says pi runs this command, or started the agent that does, and pi did not name its session to this command, since PI_SESSION_ID is not set\. CLAUDE_CODE_SESSION_ID names a Claude Code session, not a pi session, so it is not taken\. Nothing moved\. Name the session with --harness pi --session ID, or move this checkout alone with --agent A --message M/);
  const named = await h.handoff(["--harness", "claude-code"], { CLAUDE_CODE_SESSION_ID: laptopSession, CLAUDECODE: "1", AI_AGENT: "pi", PI_CODING_AGENT: "true" });
  assert.equal(named.code, 64, named.stderr);
  assert.match(named.stderr, /PI_CODING_AGENT says pi runs this command, .* CLAUDE_CODE_SESSION_ID names a Claude Code session, not a pi session, so it is not taken\. Nothing moved\. Name the session with --harness pi --session ID/);
  const fromPi = await h.handoff([], { PI_SESSION_ID: "019a0000-0000-7000-8000-000000000000", PI_CODING_AGENT: "true" });
  assert.equal(fromPi.code, 64, fromPi.stderr);
  assert.match(fromPi.stderr, /pi session 019a0000-0000-7000-8000-000000000000, which PI_SESSION_ID names, has no file agent\/sessions\/\*\/\*_019a0000-0000-7000-8000-000000000000\.jsonl under /);
  const alone = await h.handoff(["--agent", "antigravity"], {});
  assert.equal(alone.code, 64, alone.stderr);
  assert.match(alone.stderr, /--agent antigravity starts a new worker with no conversation to continue, so it needs --message M or --message-file PATH/);
  const both = await h.handoff(["--agent", "antigravity", "--session", laptopSession, "--message", "Go."], {});
  assert.equal(both.code, 64, both.stderr);
  assert.match(both.stderr, /--agent moves this checkout alone to a new worker and leaves the conversation behind, so it takes neither --harness nor --session/);
  const shell = await h.handoff(["--agent", "shell", "--message", "Go."], {});
  assert.equal(shell.code, 64, shell.stderr);
  assert.match(shell.stderr, /shell cannot be a thread's worker\. A worker runs claude-code, pi, codex, antigravity/);
  assert.equal(h.threads().length, 0);

  await h.laptop.git("remote", "set-url", "origin", "https://example.com/not/a-project.git");
  const stray = await h.handoff();
  assert.equal(stray.code, 64, stray.stderr);
  assert.match(stray.stderr, /handoff needs --project, since no project has this checkout's origin, https:\/\/example\.com\/not\/a-project\.git\. A handoff goes to a project of this repository: `nexus project add <id> <repo-url>` adds one/);

  const conversation = { harness: "claude-code", session: laptopSession, files: [{ path: `projects/-work-acme/${laptopSession}.jsonl` }] };
  const body = {
    project: "acme", claude: "Continue.", branch: "feature", commit: h.laptop.base,
    handoff: { from: { host: "laptop", path: "/work/acme" }, git: { head: h.laptop.head, index: "a".repeat(40), worktree: "b".repeat(40) }, conversation: { ...conversation, harness: "codex" } },
  };
  const post = async (sent: unknown) => {
    const res = await fetch(`${h.s.localUrl}/v1/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(sent) });
    return { status: res.status, error: ((await res.json()) as { error: string }).error };
  };
  const codex = await post(body);
  assert.equal(codex.status, 400);
  assert.match(codex.error, /handoff moves a codex session, which only a codex worker continues/);
  h.s.registry.projects.createProject({ ...project, id: "scratch" as typeof project.id, repoUrl: null });
  const scratch = await post({ ...body, project: "scratch", handoff: { ...body.handoff, conversation } });
  assert.equal(scratch.status, 400);
  assert.match(scratch.error, /project scratch is a scratch project, which has no remote for a handoff's pylon to clone, so it takes no handoff yet/);

  assert.deepEqual(h.threads(), [], "no refusal started a thread");
  assert.deepEqual(h.seeds, []);
});

test("a handoff with --agent moves the checkout alone, and its worker starts fresh on the message", async (t) => {
  const h = await handoffSetup(t);
  const done = await h.handoff(["--agent", "claude-code", "--message", "Read the diff, then run the tests."], {});
  assert.equal(done.code, 0, done.stderr);
  const [thread] = h.threads();
  assert.match(done.stdout, new RegExp(`^Handed off to ${thread!.id} on acme: Handoff of feature from ${host}\n  from ${host}:${h.laptop.repo}, branch feature at ${h.laptop.head.slice(0, 12)}, 1 commit past what origin has, with what is staged, unstaged and untracked\n  no conversation: a new Claude Code worker starts on the message\nClaude Code started on the message there\\.`));
  const [open, ...more] = h.opened() as [Open, ...Open[]];
  assert.deepEqual(more, []);
  assert.equal(open.history, undefined, "it resumes no conversation");
  assert.equal(open.prompt, "Read the diff, then run the tests.");
  assert.deepEqual(await stateOf(h.pylon.git), await stateOf(h.laptop.git), "the pylon's checkout is the laptop's");
  assert.equal(h.seeds[0]!.length, 13, "its seed carries no file");
  const said = JSON.parse((await h.handoff(["--agent", "claude-code", "--message", "Read the diff, then run the tests.", "--json"], {})).stdout);
  assert.deepEqual([said.thread.id, said.session, said.seeded], [thread!.id, null, "before"]);
});

/** The built-ins and `notes` as the CLI reads them, each a `HarnessView`. */
const known: readonly HarnessView[] = Object.entries(withBuiltIns({ notes: notesHarness })).map(([id, d]) => ({
  id, label: d.label, worker: d.worker !== undefined, sessionEnv: d.session?.sessionEnv ?? null, markEnv: d.session?.markEnv ?? null, conversation: d.conversation ?? null,
}));

test("a command an agent marks without naming its session is refused, and another agent's session variable is not taken for that agent's", async (t) => {
  const home = await tempDir("nexus-handoff-marks-", t);
  const transcript = join(home, ".claude", "projects", claudeProjectSlug("/work/acme"), "older.jsonl");
  await mkdir(join(transcript, ".."), { recursive: true });
  await writeFile(transcript, '{"n":1}\n');
  const found = async (env: Record<string, string>, named: { harness?: string; session?: string } = {}) => {
    const { harness, id, by } = await sessionOf({ HOME: home, ...env }, known, { harness: named.harness, session: named.session });
    return { harness: harness.id, id, by };
  };
  const refused = (env: Record<string, string>, message: RegExp, named: { harness?: string; session?: string } = {}) => assert.rejects(found(env, named), (err: unknown) => {
    assert.ok(err instanceof UsageError, String(err));
    assert.match(err.message, message);
    return true;
  });
  // What a command of each agent saw in a pylon on 2026-12-07: Claude Code 2.1.337's Bash tool, and pi 1.5.0's default
  // exec_command tool, which names no session, and its built-in bash tool, which does.
  const claude = { CLAUDE_CODE_SESSION_ID: "older", CLAUDECODE: "1", AI_AGENT: "claude-code_2-1-337_agent" };
  const piUnnamed = { AI_AGENT: "pi", PI_CODING_AGENT: "true" };
  const piNamed = { ...piUnnamed, PI_SESSION_ID: "p-1" };

  await refused({ ...claude, ...piUnnamed }, /^PI_CODING_AGENT says pi runs this command, or started the agent that does, and pi did not name its session to this command, since PI_SESSION_ID is not set\. CLAUDE_CODE_SESSION_ID names a Claude Code session, not a pi session, so it is not taken\. Nothing moved\. Name the session with --harness pi --session ID, or move this checkout alone with --agent A --message M$/);
  await refused(piUnnamed, /^PI_CODING_AGENT says pi runs this command, .* since PI_SESSION_ID is not set\. Nothing moved\. Name the session with --harness pi --session ID/);
  assert.deepEqual(await found(claude), { harness: "claude-code", id: "older", by: "CLAUDE_CODE_SESSION_ID" });
  await refused(piNamed, /^pi session p-1, which PI_SESSION_ID names, has no file agent\/sessions\/\*\/\*_p-1\.jsonl under /);
  await refused({ ...claude, ...piNamed }, /^this runs inside 2 agent sessions at once, .*: CLAUDE_CODE_SESSION_ID names a Claude Code session, and PI_SESSION_ID names a pi session\. Nothing moved/);
  assert.deepEqual(await found({ ...claude, ...piUnnamed }, { harness: "claude-code", session: "older" }), { harness: "claude-code", id: "older", by: "--session" });
  await refused({ ...claude, ...piUnnamed }, /^PI_CODING_AGENT says pi runs this command, .* CLAUDE_CODE_SESSION_ID names a Claude Code session, not a pi session, so it is not taken\. Nothing moved/, { harness: "claude-code" });
  assert.deepEqual(await found({ ...claude, ...piNamed }, { harness: "claude-code" }), { harness: "claude-code", id: "older", by: "CLAUDE_CODE_SESSION_ID" }, "with both named, --harness picks one as L3 says");

  await refused({ ...claude, NOTES_AGENT: "1" }, /^NOTES_AGENT says Notes runs this command, or started the agent that does, and Notes did not name its session to this command, since NOTES_SESSION is not set\. CLAUDE_CODE_SESSION_ID names a Claude Code session, not a Notes session, so it is not taken\. Nothing moved\. Name the session with --harness notes --session ID/);
  await refused({ NOTES_SESSION: "n-1", NOTES_AGENT: "1" }, /^Notes session n-1, which NOTES_SESSION names, has no file/);
  const unmoved = known.map((h) => h.id === "notes" ? { ...h, conversation: null } : h);
  await assert.rejects(sessionOf({ HOME: home, NOTES_SESSION: "n-1" }, unmoved, { harness: undefined, session: undefined }), /this is a Notes session, and its conversation cannot be handed off, since notes's definition says where none of its files are\. --agent A --message M moves this checkout alone to a new worker of agent A, which starts on M/);
});

test("the session handed off is named by the one agent variable set, or by --harness and --session, and its files are found under its store", async (t) => {
  const home = await tempDir("nexus-handoff-home-", t);
  const projects = join(home, ".claude", "projects");
  const put = async (path: string, text: string) => {
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, text);
    return path;
  };
  const older = await put(join(projects, claudeProjectSlug("/work/acme"), "older.jsonl"), '{"n":1}\n');
  const elsewhere = await put(join(projects, claudeProjectSlug("/work/other"), "elsewhere.jsonl"), '{"n":1}\n{"n":2}\n{"half');
  const found = async (env: Record<string, string>, named: { harness?: string; session?: string } = {}) => {
    const { harness, id, by, files } = await sessionOf({ HOME: home, ...env }, known, { harness: named.harness, session: named.session });
    return { harness: harness.id, id, by, files };
  };
  const lines = (path: string, file: string, bytes: number) => ({ path, file, snapshot: "lines", bytes });

  assert.deepEqual(await found({ CLAUDE_CODE_SESSION_ID: "older" }), { harness: "claude-code", id: "older", by: "CLAUDE_CODE_SESSION_ID", files: [lines("projects/-work-acme/older.jsonl", older, 8)] });
  assert.deepEqual((await found({ CLAUDE_CODE_SESSION_ID: "older" }, { session: "elsewhere" })).files, [lines("projects/-work-other/elsewhere.jsonl", elsewhere, 16)], "--session names another, in any folder, as far as its last whole line");
  await assert.rejects(found({ CLAUDE_CODE_SESSION_ID: "older", NOTES_SESSION: "n-1" }), /this runs inside 2 agent sessions at once.*CLAUDE_CODE_SESSION_ID names a Claude Code session, and NOTES_SESSION names a Notes session\. Nothing moved\. Name the agent whose conversation moves with --harness/);
  await assert.rejects(found({}), /this runs in no agent session Nexus knows, since none of CLAUDE_CODE_SESSION_ID, .*NOTES_SESSION is set\. Name the session with --harness H --session ID/);
  await assert.rejects(found({ CLAUDE_CODE_SESSION_ID: "" }), /this runs in no agent session Nexus knows/, "an empty variable names no session");
  assert.equal((await found({ CLAUDE_CODE_SESSION_ID: "older", NOTES_SESSION: "n-1" }, { harness: "claude-code" })).id, "older");
  await assert.rejects(found({}, { harness: "claude-code" }), /--harness claude-code names the agent, and CLAUDE_CODE_SESSION_ID, which Claude Code names its session in, is not set here\. Name the session with --session ID/);
  await assert.rejects(found({}, { harness: "nope", session: "x" }), /--harness nope names no harness this control plane knows\. The harnesses are claude-code, pi, codex, antigravity, shell, notes/);
  const pi = await put(join(home, ".pi", "agent", "sessions", "--work-acme--", "2026-12-06T21-39-43-101Z_p-1.jsonl"), '{"type":"session"}\n');
  assert.deepEqual(await found({ PI_SESSION_ID: "p-1" }), { harness: "pi", id: "p-1", by: "PI_SESSION_ID", files: [lines("agent/sessions/--work-acme--/2026-12-06T21-39-43-101Z_p-1.jsonl", pi, 19)] });

  const moved = await tempDir("nexus-handoff-claude-", t);
  await assert.rejects(found({ CLAUDE_CODE_SESSION_ID: "older", CLAUDE_CONFIG_DIR: moved }), new RegExp(`Claude Code session older, which CLAUDE_CODE_SESSION_ID names, has no file projects/\\*/older\\.jsonl under ${moved}, which CLAUDE_CONFIG_DIR names`));
  const there = await put(join(moved, "projects", claudeProjectSlug("/work/acme"), "older.jsonl"), '{"moved":1}\n');
  assert.deepEqual((await found({ CLAUDE_CODE_SESSION_ID: "older", CLAUDE_CONFIG_DIR: moved })).files, [lines("projects/-work-acme/older.jsonl", there, 12)]);

  await assert.rejects(found({}, { harness: "claude-code", session: "../older" }), /--session names a Claude Code session by its ID/);
  await put(join(projects, claudeProjectSlug("/work/third"), "older.jsonl"), '{"n":1}\n');
  await assert.rejects(found({ CLAUDE_CODE_SESSION_ID: "older" }), /Claude Code session older, which CLAUDE_CODE_SESSION_ID names, has 2 files projects\/\*\/older\.jsonl under .*, so which one moves is unclear/);
  await put(join(projects, claudeProjectSlug("/work/acme"), "empty.jsonl"), '{"half');
  await assert.rejects(found({ CLAUDE_CODE_SESSION_ID: "empty" }), /Claude Code session empty has nothing in .*empty\.jsonl yet/);
});

test("a sqlite file is carried as a backup, which holds the rows its write-ahead log alone holds while its agent runs", async (t) => {
  const store = await tempDir("nexus-handoff-notes-", t);
  const scratch = await tempDir("nexus-handoff-scratch-", t);
  await mkdir(join(store, "log", "2026"), { recursive: true });
  await mkdir(join(store, "db"));
  await writeFile(join(store, "log", "2026", "n-1.jsonl"), '{"turn":1}\n{"turn":2}\n{"tu');
  // The agent's connection stays open and never checkpoints, so its rows are only in n-1.db-wal.
  const agent = new DatabaseSync(join(store, "db", "n-1.db"));
  t.after(() => agent.close());
  agent.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE turns (text TEXT);");
  agent.exec("INSERT INTO turns VALUES ('remember the word ladle'), ('and the word spoon');");
  await copyFile(join(store, "db", "n-1.db"), join(scratch, "alone.db"));
  const alone = new DatabaseSync(join(scratch, "alone.db"), { readOnly: true });
  assert.deepEqual(alone.prepare("SELECT name FROM sqlite_master").all(), [], "a copy of the database file alone lacks them");
  alone.close();

  const session = await sessionOf({ HOME: "/nowhere", NOTES_SESSION: "n-1", NOTES_HOME: store }, known, { harness: undefined, session: undefined });
  assert.deepEqual(session.files.map(({ path, snapshot }) => [path, snapshot]), [["log/2026/n-1.jsonl", "lines"], ["db/n-1.db", "sqlite"]]);
  const [log, db] = await carried(session, scratch);
  assert.deepEqual([log!.file, log!.bytes], [join(store, "log", "2026", "n-1.jsonl"), 22], "a lines file ends at its last line break");
  assert.equal(db!.path, "db/n-1.db");
  assert.ok(db!.file.startsWith(scratch), "the backup is a file of its own, not the agent's");
  const copy = new DatabaseSync(db!.file, { readOnly: true });
  t.after(() => copy.close());
  assert.deepEqual(copy.prepare("SELECT text FROM turns").all().map((r) => r.text), ["remember the word ladle", "and the word spoon"]);
  assert.equal((await readFile(db!.file)).length, db!.bytes);
});

test("handoff reads the checkout from injected io.cwd instead of process.cwd", async (t) => {
  const outside = await tempDir("nexus-handoff-outside-", t);
  const out: string[] = [];
  const err: string[] = [];
  const sink = (chunks: string[]) => new Writable({ write(chunk: Buffer, _encoding, done) { chunks.push(chunk.toString("utf8")); done(); } });
  const code = await main(["handoff"], {
    stdin: Readable.from([]), stdout: sink(out), stderr: sink(err), env: { PATH: process.env.PATH!, HOME: outside }, cwd: () => outside,
  });
  assert.equal(code, 64);
  assert.equal(out.join(""), "");
  assert.match(err.join(""), new RegExp(`${outside.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is not in a git checkout`));
});

test("checkoutOf surfaces spawn errors such as ENOENT instead of reporting not a git checkout", async (t) => {
  const dir = await tempDir("nexus-handoff-missing-", t);
  await assert.rejects(checkoutOf(join(dir, "does-not-exist")), { code: "ENOENT" });
});

test("sessionOf surfaces unreadable store folders instead of reporting no session file", async (t) => {
  const store = await tempDir("nexus-notes-eacces-", t);
  const locked = join(store, "log");
  await mkdir(locked, { recursive: true });
  await chmod(locked, 0o000);
  try {
    await assert.rejects(sessionOf({ HOME: "/nowhere", NOTES_SESSION: "n-1", NOTES_HOME: store }, known, { harness: undefined, session: undefined }), { code: "EACCES" });
  } finally {
    await chmod(locked, 0o700);
  }
  const fileAsDir = await tempDir("nexus-notes-enotdir-", t);
  await writeFile(join(fileAsDir, "log"), "not a directory\n");
  await assert.rejects(sessionOf({ HOME: "/nowhere", NOTES_SESSION: "n-1", NOTES_HOME: fileAsDir }, known, { harness: undefined, session: undefined }), UsageError);
});

test("handoff reads structured requestId conflict metadata without parsing English error text, and falls back to text-only 409 from an older control plane", async (t) => {
  const h = await handoffSetup(t);
  const runWith = async (onStart: (requestId: string) => CliError) => {
    const api = async (method: string, path: string, body?: unknown) => {
      if (method === "GET" && path === "/v1/harnesses") return [{ id: "claude-code", label: "Claude Code", worker: true, sessionEnv: "CLAUDE_CODE_SESSION_ID", markEnv: "CLAUDECODE", conversation: null }];
      if (method === "GET" && path === "/v1/projects") return [{ id: "acme", repoUrl: h.s.registry.projects.project("acme" as never)!.repoUrl }];
      if (method === "POST" && path === "/v1/threads") throw onStart((body as { requestId: string }).requestId);
      throw new Error(`unexpected ${method} ${path}`);
    };
    return await handoffCommands.handoff!.run(api as never, [], { agent: "claude-code", message: "Go." }, (() => Promise.resolve()) as never, {
      connect: () => Promise.reject(new Error("no ws")),
      versions: async () => ({ cli: "0.108.0", control: "0.108.0" }),
      anyVersion: [],
      io: { stdin: Readable.from([]), stdout: new Writable({ write(_c, _e, d) { d(); } }), stderr: new Writable({ write(_c, _e, d) { d(); } }), env: { PATH: process.env.PATH!, HOME: h.s.home }, cwd: () => h.laptop.repo },
    });
  };
  await assert.rejects(
    runWith(() => new CliError("conflict", "opaque localized message with no IDs", 409, null, false, false, { threadId: "th-abcdef012345" as never, status: "active", mismatch: true })),
    /this checkout and conversation were handed off before, to thread th-abcdef012345, with another --message, --title, --model or --node/,
  );
  await assert.rejects(
    runWith(() => new CliError("conflict", "opaque archived message", 409, null, false, false, { threadId: "th-abcdef012345" as never, status: "purged", mismatch: false })),
    /this checkout and conversation were handed off before, to thread th-abcdef012345, which is purged from the registry, so nothing was started/,
  );
  await assert.rejects(
    runWith((requestId) => new CliError("conflict", `request ID ${requestId} started thread th-1234567890ab, which is archived, so it starts nothing. Start a new thread under a new request ID`, 409)),
    /this checkout and conversation were handed off before, to thread th-1234567890ab, which is archived, so nothing was started/,
  );
});

test("handoff's prose-parsing 409 fallback is only needed while minControlVersion is below 0.108.0", () => {
  const parts = versionParts(minControlVersion);
  assert.ok(parts !== null, `invalid minControlVersion: ${minControlVersion}`);
  assert.ok(
    !atLeast(parts, [0, 108, 0]),
    `minControlVersion (${minControlVersion}) has reached 0.108.0, which sends structured conflict metadata on 409s: delete the prose-parsing 409 fallback in src/cli/commands/handoff.ts and its fallback test`,
  );
});
