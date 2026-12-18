/**
 * `nexus handback` end to end on this machine: the CLI in a process of its own, in a laptop checkout, against the
 * control plane's API. The node's probe answers what the fence asks of the pylon, and each exec runs here, on a pylon
 * checkout made as a pylon's first boot makes it, so the snapshot script and `git fetch` over the CLI's own exec are
 * the real ones. A `git` in front of the real one on the CLI's PATH kills the CLI at a chosen step, as a crash would.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { CommandResult, PylonCommand } from "../protocol/commands.ts";
import { fenceMs } from "../contract/handback.ts";
import type { Thread } from "../contract/threads.ts";
import { processStream } from "../backends/process-stream.ts";
import { workerHandback } from "../control/handback.ts";
import { cli, observeRunning, setup, project, type Run } from "../test-support/cli-kit.ts";
import { gitIn, handbackEnds, onThisPylon } from "../test-support/handoff-kit.ts";
import { tempDir } from "../test-support/kit.ts";
import { workerAt } from "../test-support/registry-kit.ts";
import { git as gitAt } from "./handoff-git.ts";
import { checkoutDir } from "../../images/pylon/nexus-contract.ts";
import { claudeProjectSlug } from "../contract/handoff.ts";
import { resumeId } from "./handback-session.ts";

const run = promisify(execFile);
const host = hostname().replace(/[^A-Za-z0-9._-]/g, "-");
const realGit = (await run("sh", ["-c", "command -v git"])).stdout.trim();

/** Writes `text` to `file`, with the folders around it. */
async function put(file: string, text: string): Promise<string> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
  return file;
}

/** A thread whose Claude worker runs in a pylon whose checkout is `ends.pylon`, and a laptop checkout to hand it back to. */
/** Where a run is killed: before or after the CLI's git call whose words match, or as its snapshot or the copy of its conversation reaches the pylon. */
type Crash = { before?: string; after?: string; snapshot?: true; copy?: true };

async function handbackSetup(t: TestContext, clock?: () => number) {
  const s = await setup(t, clock === undefined ? {} : { clock });
  const ends = await handbackEnds(t);
  // The CLI matches the thread's project by the checkout's origin.
  await ends.laptop.git("remote", "set-url", "origin", project.repoUrl!);
  // A fetch that prunes would take the landing ref with it, which the handback's fetch must not.
  await ends.laptop.git("config", "fetch.prune", "true");
  const thread: Thread = await s.json(["start", "--project", "acme", "--claude", "fix it"]);
  workerAt(s.registry, thread.id, "started", { session: "s1" });
  observeRunning(s, thread, [], []);
  t.after(() => rm(`/tmp/nexus-handback-${thread.id}`, { recursive: true, force: true }));
  const shims = await tempDir("nexus-handback-shims-", t);
  const pidFile = join(shims, "pid");
  // The CLI's own git: it records the CLI's PID, and kills the CLI before or after a call whose words match a regular expression.
  await writeFile(join(shims, "git"), [
    "#!/bin/sh",
    `echo "$PPID" > ${pidFile}`,
    'if [ -n "${CRASH_BEFORE:-}" ] && printf "%s" "$*" | grep -Eq -- "$CRASH_BEFORE"; then kill -KILL "$PPID"; exit 1; fi',
    `${realGit} "$@"`,
    "code=$?",
    'if [ -n "${CRASH_AFTER:-}" ] && printf "%s" "$*" | grep -Eq -- "$CRASH_AFTER"; then kill -KILL "$PPID"; fi',
    'exit "$code"',
  ].join("\n"));
  await chmod(join(shims, "git"), 0o755);
  let crashAtSnapshot = false;
  let crashAtCopy = false;
  let copying = (line: string) => line;
  let snapshotting = async () => {};
  let fetching = async () => {};
  const execs: string[] = [];
  s.probePipes(async (argv) => {
    const line = argv[2]!;
    execs.push(line);
    if (line.startsWith("script=$(cat)")) await snapshotting();
    if (line.includes("git-upload-pack")) await fetching();
    if ((crashAtSnapshot && line.startsWith("script=$(cat)")) || (crashAtCopy && line.startsWith("head -c "))) {
      crashAtSnapshot = crashAtCopy = false;
      process.kill(Number(await readFile(pidFile, "utf8")), "SIGKILL");
    }
    return processStream("sh", ["-c", onThisPylon(line.startsWith("head -c ") ? copying(line) : line, ends.pylon.root)], () => {});
  });
  s.probeAnswers(async (command: PylonCommand): Promise<CommandResult> => {
    switch (command.kind) {
      case "interrupt-worker": return { kind: "interrupt-worker", outcome: "interrupted" };
      case "close-session": return { kind: "close-session", outcome: "closed" };
      case "open-session": return { kind: "open-session", terminal: "t2" };
      case "exec": return { kind: "exec", exitCode: 0, output: "0\n", truncated: false };
      default: return assert.fail(`unexpected ${command.kind}`);
    }
  });
  return {
    s, ends, thread, execs,
    /** Runs `then` as each snapshot reaches the pylon, before it runs. */
    onSnapshot(then: () => Promise<void>) { snapshotting = then; },
    /** Runs `then` as each fetch reaches the pylon, before it runs. */
    onFetch(then: () => Promise<void>) { fetching = then; },
    /** Runs what `change` makes of each copy of a conversation, as the pylon would. */
    onCopy(change: (line: string) => string) { copying = change; },
    /** Writes the transcript of the worker's pylon session `session`, s1 unless given. */
    transcript: (text: string, session = "s1") => put(join(ends.pylon.root, ".claude/projects", claudeProjectSlug(checkoutDir), `${session}.jsonl`), text),
    /** Where a handback of the thread puts the conversation of its pylon session `session` here, for the folder `dir`. */
    placed: (dir: string, session = "s1", id: string = thread.id) => join(s.home, ".claude/projects", claudeProjectSlug(dir), `${resumeId(id, session)}.jsonl`),
    /** `nexus handback` in `cwd`, the laptop checkout unless given, killed where `crash` says. */
    handback: (args: readonly string[] = [], crash: Crash = {}, cwd = ends.laptop.repo, id: string = thread.id) => {
      crashAtSnapshot = crash.snapshot === true;
      crashAtCopy = crash.copy === true;
      return s.spawned(["handback", id, ...args], {
        PATH: `${shims}:${process.env.PATH}`, ...crash.before === undefined ? {} : { CRASH_BEFORE: crash.before }, ...crash.after === undefined ? {} : { CRASH_AFTER: crash.after },
      }, cwd);
    },
    worker: () => s.registry.threads.worker(thread.id)!,
    status: () => s.registry.threads.thread(thread.id)!.status,
    kinds: () => s.commands.map((c) => c.kind),
  };
}

/** A checkout as the brief compares it: its branch, its commit, what is staged and unstaged, its status, and the content of each file the work changed. */
async function factsOf(repo: string) {
  const git = gitIn(repo);
  const read = (path: string) => readFile(join(repo, path), "utf8").catch(() => null);
  return {
    branch: await git("symbolic-ref", "--short", "HEAD"), head: await git("rev-parse", "HEAD"), staged: await git("diff", "--cached"), unstaged: await git("diff"),
    status: (await git("status", "--porcelain=v2", "--untracked-files=all")).split("\n").filter((line) => line !== "? node_modules"),
    files: { app: await read("src/app.ts"), staged: await read("staged.txt"), gone: await read("gone.txt"), untracked: await read("untracked.txt") },
  };
}

test("a handback lands the pylon's branch, commit, index and working tree in a clean checkout, leaves the node_modules link and the laptop's own node_modules, and archives the thread", async (t) => {
  const h = await handbackSetup(t);
  const pylon = await factsOf(h.ends.pylon.repo);
  const done = await h.handback(["--json"]);
  assert.equal(done.code, 0, done.stderr);
  const out = JSON.parse(done.stdout);
  assert.deepEqual(out, { thread: h.thread.id, from: h.ends.pylon.repo, to: { host, path: h.ends.laptop.repo }, branch: "feature", head: pylon.head, dropped: ["node_modules"], landed: "now", kept: false, conversation: null });
  assert.match(done.stderr, /Left in the pylon, as links that point outside its worktree: node_modules/);
  assert.match(done.stderr, /^conversation not carried: the pylon has no transcript of Claude Code session s1$/m);
  assert.deepEqual(await factsOf(h.ends.laptop.repo), pylon);
  assert.equal(await readFile(join(h.ends.laptop.repo, "node_modules", "kept.txt"), "utf8"), "the laptop's own\n", "the laptop's ignored node_modules is as it was");
  assert.equal(existsSync(join(h.ends.laptop.repo, "debug.log")), false, "the pylon's ignored file stays there");
  assert.equal(h.status(), "archived");
  assert.deepEqual(h.kinds(), ["interrupt-worker", "exec"], "the fence stopped the worker, and nothing reopened it");
  assert.equal(await h.ends.laptop.git("for-each-ref", "--format=%(refname)", `refs/nexus/handback/${h.thread.id}/`), ["end", "head", "index", "worktree"].map((ref) => `refs/nexus/handback/${h.thread.id}/${ref}`).join("\n"), "the landing ref is gone, and the end sent is recorded");
  const end = JSON.parse(await h.ends.laptop.git("cat-file", "blob", `refs/nexus/handback/${h.thread.id}/end`));
  assert.deepEqual(end, { fence: h.s.registry.threads.thread(h.thread.id)!.handback, head: pylon.head, resume: null }, "the archive keeps the fence's ID the end recorded here named");

  const again = await h.handback();
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, new RegExp(`^Thread ${h.thread.id} was handed back already: refs/nexus/handback/${h.thread.id} holds its work, at ${pylon.head.slice(0, 12)}, so nothing was done\\.$`, "m"));
});

test("a handback lands back in the checkout the thread was handed off from, as it was then, and moves its branch on", async (t) => {
  const h = await handbackSetup(t);
  const laptop = h.ends.laptop;
  // The laptop as it was when it handed the work off: on feature at origin's commit, with a change and an untracked file.
  await laptop.git("switch", "--quiet", "-c", "feature");
  await writeFile(join(laptop.repo, "src/app.ts"), "export const a = 9;\n");
  await writeFile(join(laptop.repo, "notes.txt"), "the laptop's\n");
  const handedOff = { head: await laptop.git("rev-parse", "HEAD"), index: await laptop.git("write-tree"), worktree: await worktreeTree(laptop.repo) };
  h.s.remoteReads(async (_project, ref) => ({ commit: "commit" in ref ? ref.commit : h.ends.base, setupBlob: null }));
  const started = await fetch(`${h.s.localUrl}/v1/threads`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
    project: "acme", agent: "claude-code", message: "go on", branch: "feature", commit: h.ends.base, handoff: { from: { host, path: laptop.repo }, git: handedOff },
  }) });
  const answer = await started.text();
  assert.equal(started.status, 201, answer);
  const id = (JSON.parse(answer) as Thread).id;
  h.s.registry.threads.seedWorker(id, null, null, { kind: "notice", at: 1, tone: "info", text: "continues" }, 1);
  workerAt(h.s.registry, id, "started", { session: "s2" });
  observeRunning(h.s, h.s.registry.threads.thread(id)!, [], []);
  t.after(() => rm(`/tmp/nexus-handback-${id}`, { recursive: true, force: true }));

  const dirty = await h.handback();
  assert.equal(dirty.code, 64, "the other thread's handoff is not this checkout's");
  assert.match(dirty.stderr, new RegExp(`${laptop.repo} has changes of its own \\(git status lists them\\), and a handback overwrites only a checkout with nothing new in it: a clean one, or the one the thread was handed off from as it was then\\. Commit or stash them, or give --worktree DIR to land in a new worktree`));
  assert.deepEqual(h.kinds(), [], "nothing reached the pylon");

  // Killed as it lands, the person edits notes.txt, which the landing would delete: a rerun keeps the edit.
  const killed = await h.handback([], { after: "^checkout --quiet --force -B" }, laptop.repo, id);
  assert.equal(killed.code, null, killed.stderr);
  await writeFile(join(laptop.repo, "notes.txt"), "edited after the crash\n");
  const edited = await h.handback([], {}, laptop.repo, id);
  assert.equal(edited.code, 64, edited.stderr);
  assert.match(edited.stderr, new RegExp(`a file appeared or changed in ${laptop.repo} since a handback began landing there, and finishing it would overwrite or delete it: notes\\.txt\\.`));
  await writeFile(join(laptop.repo, "notes.txt"), "the laptop's\n");

  const done = await h.handback([], {}, laptop.repo, id);
  assert.equal(done.code, 0, done.stderr);
  assert.deepEqual(await factsOf(laptop.repo), await factsOf(h.ends.pylon.repo));
  assert.equal(existsSync(join(laptop.repo, "notes.txt")), false, "the thread's state is what lands, and it had no notes.txt");
});

/** The tree of a checkout's working tree with its untracked files that are not ignored, written outside its objects, as a handoff writes it. */
async function worktreeTree(repo: string): Promise<string> {
  const scratch = await mkdtemp(join(tmpdir(), "nexus-handback-tree-"));
  try {
    await run("cp", [join(repo, ".git", "index"), join(scratch, "index")]);
    const env = { ...process.env, GIT_INDEX_FILE: join(scratch, "index"), GIT_OBJECT_DIRECTORY: scratch, GIT_ALTERNATE_OBJECT_DIRECTORIES: join(repo, ".git", "objects") };
    await run("git", ["add", "--all"], { cwd: repo, env });
    return (await run("git", ["write-tree"], { cwd: repo, env })).stdout.trim();
  } finally {
    await rm(scratch, { recursive: true });
  }
}

test("a handback refuses, before it touches the thread, a checkout of another repository, one with changes, one mid-merge, one on a detached HEAD, a folder that is no worktree, a bad branch name, and an archived thread it never landed", async (t) => {
  const h = await handbackSetup(t);
  const { repo, git } = h.ends.laptop;
  const refused = async (args: string[], words: string, cwd?: string) => {
    const r = await h.handback(args, {}, cwd);
    assert.equal(r.code, 64, r.stderr);
    assert.match(r.stderr, new RegExp(words), r.stderr);
  };
  await git("remote", "set-url", "origin", "https://github.com/someone/else.git");
  await refused([], `${repo}'s origin, https://github.com/someone/else.git, is not the repository of acme, thread ${h.thread.id}'s project, ${project.repoUrl}\\. Run nexus handback in a checkout of it`);
  await git("remote", "set-url", "origin", project.repoUrl!);
  await writeFile(join(repo, "src/app.ts"), "export const a = 5;\n");
  await refused([], `${repo} has changes of its own`);
  await git("checkout", "--quiet", "--", "src/app.ts");
  await writeFile(join(repo, ".git", "MERGE_HEAD"), `${h.ends.base}\n`);
  await refused([], `a merge is in progress in ${repo}, and a handback lands only in a settled checkout\\. Finish it, or end it with git merge --abort, then hand back again`);
  await rm(join(repo, ".git", "MERGE_HEAD"));
  await mkdir(join(h.ends.root, "busy"));
  await writeFile(join(h.ends.root, "busy", "x"), "x\n");
  await refused(["--worktree", join(h.ends.root, "busy")], `--worktree ${join(h.ends.root, "busy")} is a folder that is not empty and not a worktree of ${repo}\\. Name a new folder`);
  await git("checkout", "--quiet", "--detach");
  await refused([], `HEAD is detached in ${repo}, and a handback moves it to a branch, which would leave its commit on none\\. Switch to a branch there, or give --worktree DIR to land in a new worktree`);
  await git("checkout", "--quiet", "main");
  await refused(["--branch", "bad..name"], "--branch bad\\.\\.name is not a branch name git takes as it is written");
  await refused(["--branch", "@{-1}"], "--branch @\\{-1\\} is not a branch name git takes as it is written");
  await refused([], `${join(h.ends.root, "busy")} is not in a git checkout\\. Run nexus handback in a checkout of the repository the work goes to`, join(h.ends.root, "busy"));
  assert.deepEqual([h.kinds(), h.execs], [[], []], "nothing reached the pylon");
  assert.equal(h.worker().state, "started");

  assert.equal((await h.s.nexus(["archive", h.thread.id])).code, 0);
  await refused([], `thread ${h.thread.id} is archived, and no handback here recorded archiving it\\. \`nexus unarchive ${h.thread.id}\` brings it back, and then nexus handback can`);
});

test("a handback the pylon's worktree refuses lifts the fence, and the worker goes on: a detached HEAD, a merge, a changed submodule, a nested repository, and worktrees with no plain pick", async (t) => {
  const h = await handbackSetup(t);
  const p = h.ends.pylon.git;
  const refusedThere = async (words: string, args: string[] = []) => {
    const opened = h.kinds().filter((kind) => kind === "open-session").length;
    const r = await h.handback(args);
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, new RegExp(words), r.stderr);
    assert.match(r.stderr, new RegExp(`The fence of ${h.thread.id} is lifted, and its worker goes on\\.`));
    assert.equal(h.worker().state, "started");
    assert.equal(h.kinds().filter((kind) => kind === "open-session").length, opened + 1, "the worker's session came back");
    assert.equal(await h.ends.laptop.git("for-each-ref", `refs/nexus/handback/`), "", "nothing was fetched");
  };
  const head = await p("rev-parse", "HEAD");
  await p("checkout", "--quiet", "--detach");
  await refusedThere(`nexus handback: HEAD is detached in ${h.ends.pylon.repo}, and a handback lands on a branch\\. Name one there with git switch -c <branch>, then hand back again`);
  await p("checkout", "--quiet", "feature");

  await writeFile(join(h.ends.pylon.repo, ".git", "MERGE_HEAD"), `${head}\n`);
  await refusedThere(`nexus handback: a merge is in progress in ${h.ends.pylon.repo}, and a handback carries only a settled worktree\\. Finish it there, or end it with git merge --abort, then hand back again`);
  await rm(join(h.ends.pylon.repo, ".git", "MERGE_HEAD"));

  await run("git", ["init", "--quiet", join(h.ends.pylon.repo, "vendor", "lib")]);
  await refusedThere(`nexus handback: a handback carries no repository inside the worktree, and these untracked folders of ${h.ends.pylon.repo} are repositories\\. Move them out, or ignore them, then hand back again:\n  vendor/lib`);
  await rm(join(h.ends.pylon.repo, "vendor"), { recursive: true });

  const sub = join(h.ends.root, "sub.git");
  await run("git", ["init", "--quiet", "--bare", "--initial-branch=main", sub]);
  const subSeed = join(h.ends.root, "sub-seed");
  await run("git", ["clone", "--quiet", sub, subSeed]);
  await writeFile(join(subSeed, "f.txt"), "one\n");
  await gitIn(subSeed)("add", "f.txt");
  await gitIn(subSeed)("commit", "--quiet", "-m", "sub");
  await gitIn(subSeed)("push", "--quiet", "origin", "HEAD:main");
  await p("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", sub, "lib");
  await writeFile(join(h.ends.pylon.repo, "lib", "f.txt"), "two\n");
  await refusedThere(`nexus handback: a handback carries no submodule's own work, and these submodules of ${h.ends.pylon.repo} have changes or are at another commit than HEAD names\\. Commit, push and record them, or reset them, then hand back again:\n  lib`);
  await gitIn(join(h.ends.pylon.repo, "lib"))("checkout", "--quiet", "--", "f.txt");

  const other = join(h.ends.pylon.root, "workspace", "fix1");
  await p("worktree", "add", "--quiet", "-b", "fix1", other, h.ends.base);
  await writeFile(join(other, "fix.txt"), "a fix\n");
  await refusedThere(`nexus handback: of the pylon's worktrees, 2 differ from origin by changed files or unpushed commits, so which one the work is in is not plain\\. --path P names it\\. Its worktrees:\n  ${h.ends.pylon.repo} on feature: \\d+ changed, 1 unpushed\n  ${other} on fix1: 1 changed, 0 unpushed`);
  const picked = await h.handback(["--path", other.replace(h.ends.pylon.root, "/home/user"), "--keep", "--json"]);
  assert.equal(picked.code, 0, picked.stderr);
  assert.equal(JSON.parse(picked.stdout).branch, "fix1");
  assert.equal(await readFile(join(h.ends.laptop.repo, "fix.txt"), "utf8"), "a fix\n");
});

test("a handback refuses a branch it cannot move and a path it would overwrite, with nothing here changed, and lifts the fence", async (t) => {
  const h = await handbackSetup(t);
  const { repo, git } = h.ends.laptop;
  const refusedHere = async (words: string, args: string[] = []) => {
    const r = await h.handback(args);
    assert.equal(r.code, 64, r.stderr);
    assert.match(r.stderr, new RegExp(words), r.stderr);
    assert.match(r.stderr, new RegExp(`The fence of ${h.thread.id} is lifted, and its worker goes on\\.`));
    assert.equal(h.worker().state, "started");
    assert.deepEqual([await git("symbolic-ref", "--short", "HEAD"), await git("status", "--porcelain")], ["main", ""], "the checkout is as it was");
    assert.equal(await git("for-each-ref", `refs/nexus/handback/${h.thread.id}/landing`), "", "no landing began");
  };
  const elsewhere = join(h.ends.root, "elsewhere");
  await git("worktree", "add", "--quiet", "-b", "feature", elsewhere, h.ends.base);
  await refusedHere(`branch feature is checked out in ${elsewhere}, so the handback cannot move it\\. --branch NAME lands the work on another branch`);
  await git("worktree", "remove", elsewhere);
  await git("branch", "--quiet", "--force", "feature", h.ends.base);
  await git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "--allow-empty", "-m", "laptop only");
  await git("branch", "--quiet", "--force", "feature", "HEAD");
  await git("reset", "--quiet", "--hard", h.ends.base);
  await refusedHere(`branch feature here is at [0-9a-f]{12}, which is not in the history of the thread's [0-9a-f]{12}, so moving it would drop commits\\. --branch NAME lands the work on another branch`);
  await git("branch", "--quiet", "-D", "feature");
  // An untracked file of the pylon's that the laptop has, and ignores.
  await writeFile(join(repo, ".git", "info", "exclude"), "untracked.txt\n");
  await writeFile(join(repo, "untracked.txt"), "the laptop's own\n");
  await refusedHere(`the thread's work writes a path that ${repo} ignores and has, and landing would overwrite or delete it: untracked\\.txt\\. Move it aside, or give --worktree DIR to land in a new worktree`);

  const landed = await h.handback(["--branch", "from-thread"]);
  assert.equal(landed.code, 64, "the collision holds under another branch name too");
  await rm(join(repo, "untracked.txt"));
  // A disk that ignores case, as macOS's does, holds UNTRACKED.TXT where untracked.txt lands.
  await writeFile(join(repo, ".git", "info", "exclude"), "UNTRACKED.TXT\n");
  await writeFile(join(repo, "UNTRACKED.TXT"), "the laptop's own\n");
  await git("config", "core.ignorecase", "true");
  await refusedHere(`the thread's work writes a path that ${repo} ignores and has, and landing would overwrite or delete it: UNTRACKED\\.TXT\\.`);
  await git("config", "core.ignorecase", "false");
  await rm(join(repo, "UNTRACKED.TXT"));
  const done = await h.handback(["--branch", "from-thread"]);
  assert.equal(done.code, 0, done.stderr);
  assert.equal(await git("symbolic-ref", "--short", "HEAD"), "from-thread");
});

test("--worktree lands in a new worktree and leaves the checkout it runs in alone, and --keep lifts the fence instead of archiving", async (t) => {
  const h = await handbackSetup(t);
  const { repo, git } = h.ends.laptop;
  await writeFile(join(repo, "mine.txt"), "work of the laptop's own\n");
  const dir = join(h.ends.root, "landed");
  const done = await h.handback(["--worktree", dir, "--keep"]);
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stdout, new RegExp(`^Handed back ${h.thread.id} to ${host}:${dir}: branch feature at [0-9a-f]{12}, with what is staged, unstaged and untracked in the pylon's ${h.ends.pylon.repo}\nThread ${h.thread.id} goes on, since --keep, and its worker resumes\\.`));
  assert.deepEqual(await factsOf(dir), await factsOf(h.ends.pylon.repo));
  assert.deepEqual([await git("symbolic-ref", "--short", "HEAD"), await git("status", "--porcelain")], ["main", "?? mine.txt"]);
  assert.equal(h.status(), "active");
  assert.equal(h.worker().state, "started");
  assert.ok(h.kinds().includes("open-session"), "the worker's session came back");

  const again = await h.handback(["--worktree", dir, "--keep"]);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, new RegExp(`^${h.thread.id}'s work was in ${host}:${dir} already: branch feature at [0-9a-f]{12}`));

  // The thread goes on after --keep, and is archived by hand: what --keep copied is not the work handed back.
  assert.equal((await h.s.nexus(["archive", h.thread.id])).code, 0);
  const notHere = `thread ${h.thread.id} is archived, and no handback here recorded archiving it\\. \`nexus unarchive ${h.thread.id}\` brings it back, and then nexus handback can`;
  const archived = await h.handback(["--worktree", dir]);
  assert.equal(archived.code, 64, archived.stderr);
  assert.match(archived.stderr, new RegExp(notHere));

  // Brought back, it is handed back with nothing left to move, by a run killed once it sent its end: the rerun knows the end was its own.
  assert.equal((await h.s.nexus(["unarchive", h.thread.id])).code, 0);
  const killed = await h.handback(["--worktree", dir], { before: "^update-ref -d refs/[^ ]+/landing$" });
  assert.equal(killed.code, null, killed.stderr);
  assert.equal(h.status(), "archived");
  const done2 = await h.handback(["--worktree", dir]);
  assert.equal(done2.code, 0, done2.stderr);
  assert.match(done2.stdout, new RegExp(`^Thread ${h.thread.id} was handed back already`));

  // Brought back again and archived by hand, the archive is not the one the end made.
  assert.equal((await h.s.nexus(["unarchive", h.thread.id])).code, 0);
  assert.equal((await h.s.nexus(["archive", h.thread.id])).code, 0);
  const stale = await h.handback(["--worktree", dir]);
  assert.equal(stale.code, 64, stale.stderr);
  assert.match(stale.stderr, new RegExp(notHere));
});

test("a handback killed after any step is finished by the next run, which lands the same state", async (t) => {
  const crashes: [string, Crash][] = [
    ["the fence", { snapshot: true }], ["the snapshot", { before: "^fetch " }], ["the fetch", { after: "^fetch " }],
    ["the start of the copy of the conversation", { copy: true }],
    ["the landing ref", { after: "^update-ref refs/[^ ]+/landing " }], ["the checkout", { after: "^checkout --quiet --force -B" }], ["the working tree", { after: "^read-tree --reset -u" }],
    ["the clean", { after: "^clean -fdq" }], ["the index", { after: "^read-tree [0-9a-f]{40}$" }],
    ["the record of the end it sends", { after: "^update-ref refs/[^ ]+/end " }], ["the end", { before: "^update-ref -d refs/[^ ]+/landing$" }],
    ["the landing", { after: "^update-ref -d refs/[^ ]+/landing$" }],
  ];
  for (const [step, crash] of crashes) {
    await t.test(`killed after ${step}`, async (t) => {
      const h = await handbackSetup(t);
      await h.transcript('{"n":1}\n');
      const pylon = await factsOf(h.ends.pylon.repo);
      const killed = await h.handback([], crash);
      assert.equal(killed.code, null, `the run was killed: ${killed.stderr}`);
      if (h.status() !== "archived") assert.equal(h.worker().state, "handing-back", "a crash before the end leaves the fence up");
      const done = await h.handback();
      assert.equal(done.code, 0, done.stderr);
      assert.deepEqual(await factsOf(h.ends.laptop.repo), pylon);
      assert.equal(await readFile(join(h.ends.laptop.repo, "node_modules", "kept.txt"), "utf8"), "the laptop's own\n");
      assert.equal(await h.ends.laptop.git("for-each-ref", `refs/nexus/handback/${h.thread.id}/landing`), "");
      assert.equal(h.status(), "archived");
      assert.equal(await readFile(h.placed(h.ends.laptop.repo), "utf8"), '{"n":1}\n');
      assert.equal(existsSync(`${h.placed(h.ends.laptop.repo)}.part`), false);
      assert.equal((await h.handback()).code, 0, "a run after it says it was handed back already");
    });
  }
});

test("--cancel lifts the fence a dead run left, and the worker goes on", async (t) => {
  const h = await handbackSetup(t);
  const killed = await h.handback([], { snapshot: true });
  assert.equal(killed.code, null);
  assert.equal(h.worker().state, "handing-back");
  const lifted = await h.s.spawned(["handback", "--cancel", h.thread.id], {}, h.ends.laptop.repo);
  assert.equal(lifted.code, 0, lifted.stderr);
  assert.equal(lifted.stdout, `The handback fence of ${h.thread.id} is lifted, and its worker resumes.\n`);
  assert.equal(h.worker().state, "started");
  assert.ok(h.kinds().includes("open-session"));
  const both = await h.s.spawned(["handback", "--cancel", "--keep", h.thread.id], {}, h.ends.laptop.repo);
  assert.equal(both.code, 64);
  assert.match(both.stderr, /--cancel lifts a fence and copies nothing, so it takes no other flag/);
});

test("a handback keeps what the checkout ignored: a path the thread writes over is refused, and one the thread's .gitignore no longer ignores stays", async (t) => {
  const h = await handbackSetup(t);
  const { repo, git } = h.ends.laptop;
  const p = h.ends.pylon.git;
  // The thread commits secret.txt, then deletes it: the commit's checkout would write over the laptop's own.
  await writeFile(join(h.ends.pylon.repo, "secret.txt"), "the thread's\n");
  await p("add", "secret.txt");
  await p("commit", "--quiet", "-m", "a secret");
  await p("rm", "--quiet", "--cached", "secret.txt");
  await rm(join(h.ends.pylon.repo, "secret.txt"));
  await writeFile(join(repo, ".git", "info", "exclude"), "secret.txt\n");
  await writeFile(join(repo, "secret.txt"), "the laptop's own\n");
  const refused = await h.handback();
  assert.equal(refused.code, 64, refused.stderr);
  assert.match(refused.stderr, new RegExp(`the thread's work writes a path that ${repo} ignores and has, and landing would overwrite or delete it: secret\\.txt\\.`));
  await p("reset", "--quiet", "--hard", "HEAD~1");
  await writeFile(join(h.ends.pylon.repo, "staged.txt"), "staged\n");
  await p("add", "staged.txt");

  // The thread's .gitignore stops ignoring *.log, and the laptop has a log of its own.
  await writeFile(join(h.ends.pylon.repo, ".gitignore"), "node_modules/\n");
  await writeFile(join(repo, "local.log"), "the laptop's log\n");
  // An ignored file beside files the thread changes is no path the landing writes.
  await writeFile(join(repo, "src", "local.log"), "beside src/app.ts\n");
  // Killed after the end, before the landing ref went: the rerun sees the landing finished, though local.log is now untracked here.
  const killed = await h.handback([], { before: "^update-ref -d refs/[^ ]+/landing$" });
  assert.equal(killed.code, null, killed.stderr);
  const done = await h.handback();
  assert.equal(done.code, 0, done.stderr);
  assert.equal(h.status(), "archived");
  assert.equal(await readFile(join(repo, "local.log"), "utf8"), "the laptop's log\n", "what the checkout ignored before is not the landing's to clean");
  assert.equal(await readFile(join(repo, "src", "local.log"), "utf8"), "beside src/app.ts\n");
  assert.equal(await readFile(join(repo, "secret.txt"), "utf8"), "the laptop's own\n");
  assert.equal(await git("rev-parse", "HEAD"), await p("rev-parse", "HEAD"));
});

test("a landing that died is finished only where it began, on the branch it began on", async (t) => {
  const h = await handbackSetup(t);
  const { repo, git } = h.ends.laptop;
  const dir = join(h.ends.root, "landed");
  await writeFile(join(repo, "mine.txt"), "work of the laptop's own\n");
  const killed = await h.handback(["--worktree", dir], { after: "^update-ref refs/[^ ]+/landing " });
  assert.equal(killed.code, null, killed.stderr);
  const elsewhere = await h.handback();
  assert.equal(elsewhere.code, 64);
  assert.match(elsewhere.stderr, new RegExp(`a handback of ${h.thread.id} began landing in ${dir} and did not finish, so it lands there and nowhere else\\. Run nexus handback with --worktree ${dir} to finish it`));
  const renamed = await h.handback(["--worktree", dir, "--branch", "other"]);
  assert.equal(renamed.code, 64);
  assert.match(renamed.stderr, /began landing on branch feature and did not finish, so it lands on that branch\. Run nexus handback without --branch to finish it/);
  assert.equal(await git("status", "--porcelain"), "?? mine.txt", "the checkout it runs in is as it was");
  const done = await h.handback(["--worktree", dir]);
  assert.equal(done.code, 0, done.stderr);
  assert.deepEqual(await factsOf(dir), await factsOf(h.ends.pylon.repo));
});

/** Answers the sweeps of the begins as `first` has the first, and the rest as having killed nothing. */
function sweeping(h: Awaited<ReturnType<typeof handbackSetup>>, first: () => string) {
  let sweeps = 0;
  h.s.probeAnswers(async (command: PylonCommand): Promise<CommandResult> => {
    if (command.kind === "interrupt-worker") return { kind: "interrupt-worker", outcome: "interrupted" };
    if (command.kind !== "exec") return assert.fail(`unexpected ${command.kind}`);
    return { kind: "exec", exitCode: 0, output: sweeps++ === 0 ? first() : "0\n", truncated: false };
  });
}

for (const replaced of [false, true]) {
  test(`a run whose fence was lifted while its worker stopped copies nothing, and sets no fence${replaced ? ", and leaves the one another run set" : ""}`, async (t) => {
    const h = await handbackSetup(t);
    const handbacks = workerHandback({ registry: h.s.registry, probes: new Map(), wake() {}, log: assert.fail });
    let other: string | null = null;
    // The first sweep kills a process, so the first begin is not stopped, and a cancel lands behind it.
    sweeping(h, () => {
      setImmediate(async () => {
        const thread = h.s.registry.threads.thread(h.thread.id)!;
        await handbacks.cancel(thread);
        if (replaced) other = (await handbacks.begin(thread)).fence;
      });
      return "1\n";
    });
    const r = await h.handback();
    assert.notEqual(r.code, 0, r.stderr);
    assert.match(r.stderr, new RegExp(`the handback fence of thread ${h.thread.id}'s worker this begin renews was lifted, so it sets no other`));
    assert.deepEqual([h.worker().state, h.worker().handback?.fence ?? null], replaced ? ["handing-back", other] : ["started", null]);
    assert.deepEqual(h.execs, [], "nothing ran in the pylon");
  });
}

test("a run whose fence was replaced while the work moved stops, and leaves the fence that replaced it", async (t) => {
  const h = await handbackSetup(t);
  const handbacks = workerHandback({ registry: h.s.registry, probes: new Map(), wake() {}, log: assert.fail });
  let replaced: string | null = null;
  // Another run cancels this run's fence and sets its own as the work moves.
  h.onFetch(async () => {
    const thread = h.s.registry.threads.thread(h.thread.id)!;
    await handbacks.cancel(thread);
    replaced = (await handbacks.begin(thread)).fence;
  });
  const r = await h.handback();
  assert.notEqual(r.code, 0, r.stderr);
  assert.match(r.stderr, new RegExp(`the handback fence of ${h.thread.id} no longer holds`));
  assert.deepEqual([h.worker().state, h.worker().handback?.fence], ["handing-back", replaced], "the other run's fence holds");
});

test("a change made in the checkout while the work moved stops the landing, and the fence lifts", async (t) => {
  const h = await handbackSetup(t);
  const { repo, git } = h.ends.laptop;
  // The person saves a file while the pylon takes its snapshot.
  h.onSnapshot(() => writeFile(join(repo, "README.md"), "saved meanwhile\n"));
  const r = await h.handback();
  assert.equal(r.code, 64, r.stderr);
  assert.match(r.stderr, new RegExp(`${repo} has changes of its own`));
  assert.match(r.stderr, new RegExp(`The fence of ${h.thread.id} is lifted, and its worker goes on\\.`));
  assert.equal(await readFile(join(repo, "README.md"), "utf8"), "saved meanwhile\n");
  assert.equal(await git("symbolic-ref", "--short", "HEAD"), "main");
});

test("a landing that died is not finished once the thread has changed, and --cancel says what it left", async (t) => {
  const h = await handbackSetup(t);
  const { repo, git } = h.ends.laptop;
  const killed = await h.handback([], { after: "^update-ref refs/[^ ]+/landing " });
  assert.equal(killed.code, null, killed.stderr);
  const lifted = await h.s.spawned(["handback", "--cancel", h.thread.id], {}, repo);
  assert.equal(lifted.code, 0, lifted.stderr);
  assert.equal(lifted.stdout, `The handback fence of ${h.thread.id} is lifted, and its worker resumes.\nA landing of it in ${repo} did not finish, and ${repo} holds part of it. nexus handback finishes it there while the thread is as it was, and refuses once the thread has changed\n`);
  // The worker goes on, and changes its work.
  await writeFile(join(h.ends.pylon.repo, "later.txt"), "after the cancel\n");
  const changed = await h.handback();
  assert.equal(changed.code, 64, changed.stderr);
  assert.match(changed.stderr, new RegExp(`a handback of ${h.thread.id} began landing another state of the thread in ${repo}, and the thread has changed since, as after its fence was lifted\\. ${repo} holds part of that landing: look it over, then delete refs/nexus/handback/${h.thread.id}/landing with git update-ref -d, and run nexus handback again`));
  assert.equal(h.worker().state, "handing-back", "a landing began, so the fence stays");
  await git("update-ref", "-d", `refs/nexus/handback/${h.thread.id}/landing`);
  const done = await h.handback();
  assert.equal(done.code, 0, done.stderr);
  assert.deepEqual(await factsOf(repo), await factsOf(h.ends.pylon.repo));
});

test("a landing killed twice, the second time after the rerun's fetch, still has its landing ref, and the third run finishes it", async (t) => {
  const h = await handbackSetup(t);
  const first = await h.handback([], { after: "^read-tree --reset -u" });
  assert.equal(first.code, null, first.stderr);
  const second = await h.handback([], { after: "^fetch " });
  assert.equal(second.code, null, second.stderr);
  assert.notEqual(await h.ends.laptop.git("for-each-ref", `refs/nexus/handback/${h.thread.id}/landing`), "", "the rerun's fetch, with fetch.prune set, kept the landing ref");
  const done = await h.handback();
  assert.equal(done.code, 0, done.stderr);
  assert.deepEqual(await factsOf(h.ends.laptop.repo), await factsOf(h.ends.pylon.repo));
});

test("a resumed landing refuses to delete files that appeared since it began, and a new folder filled while the work moved is refused", async (t) => {
  const h = await handbackSetup(t);
  const { repo } = h.ends.laptop;
  await writeFile(join(h.ends.pylon.repo, ".gitignore"), "node_modules/\n");
  const killed = await h.handback([], { after: "^checkout --quiet --force -B" });
  assert.equal(killed.code, null, killed.stderr);
  assert.equal((await h.s.spawned(["handback", "--cancel", h.thread.id], {}, repo)).code, 0);
  await writeFile(join(repo, "mine.txt"), "written after the cancel\n");
  const refused = await h.handback();
  assert.equal(refused.code, 64, refused.stderr);
  assert.match(refused.stderr, new RegExp(`a file appeared or changed in ${repo} since a handback began landing there, and finishing it would overwrite or delete it: mine\\.txt\\. Move it aside, then run nexus handback again`));
  assert.equal(await readFile(join(repo, "mine.txt"), "utf8"), "written after the cancel\n");
  await rm(join(repo, "mine.txt"));
  // A file at a path the thread writes, which the landing had not written yet, is the person's too.
  await writeFile(join(repo, "untracked.txt"), "the laptop's own\n");
  // So is a file the checkout ignores now and the thread's .gitignore no longer would.
  await writeFile(join(repo, "late.log"), "written after the cancel\n");
  const both = await h.handback();
  assert.equal(both.code, 64, both.stderr);
  assert.match(both.stderr, new RegExp(`2 files appeared or changed in ${repo} since a handback began landing there, and finishing it would overwrite or delete them: untracked\\.txt, late\\.log\\.`));
  assert.equal(await readFile(join(repo, "untracked.txt"), "utf8"), "the laptop's own\n");
  const mine = await h.ends.laptop.git("hash-object", "untracked.txt");
  await assert.rejects(h.ends.laptop.git("cat-file", "-e", mine), "what was looked at is not written into the repository");
  await rm(join(repo, "untracked.txt"));
  await rm(join(repo, "late.log"));
  const done = await h.handback();
  assert.equal(done.code, 0, done.stderr);
  assert.deepEqual(await factsOf(repo), await factsOf(h.ends.pylon.repo));

  const other = await handbackSetup(t);
  const dir = join(other.ends.root, "landed");
  other.onSnapshot(async () => {
    await mkdir(dir);
    await writeFile(join(dir, "theirs.txt"), "put here meanwhile\n");
  });
  const filled = await other.handback(["--worktree", dir]);
  assert.equal(filled.code, 64, filled.stderr);
  assert.match(filled.stderr, new RegExp(`${dir} was empty when the handback began, and something was put in it while the work moved\\. Name a new folder`));
  assert.match(filled.stderr, new RegExp(`The fence of ${other.thread.id} is lifted`));
  assert.equal(await readFile(join(dir, "theirs.txt"), "utf8"), "put here meanwhile\n");
});

test("a thread archived by hand while its landing was unfinished is not called handed back, and the landing ref stays", async (t) => {
  const h = await handbackSetup(t);
  const { repo, git } = h.ends.laptop;
  const killed = await h.handback([], { after: "^read-tree --reset -u" });
  assert.equal(killed.code, null, killed.stderr);
  assert.equal((await h.s.spawned(["handback", "--cancel", h.thread.id], {}, repo)).code, 0);
  assert.equal((await h.s.nexus(["archive", h.thread.id])).code, 0);
  const status = await git("status", "--porcelain");
  const refused = await h.handback();
  assert.equal(refused.code, 64, refused.stderr);
  assert.match(refused.stderr, new RegExp(`thread ${h.thread.id} is archived, and no handback here recorded archiving it\\. A landing of it began in ${repo}, which holds part of it or all\\. \`nexus unarchive ${h.thread.id}\` brings it back, and then nexus handback finishes the landing, or \`git update-ref -d refs/nexus/handback/${h.thread.id}/landing\` keeps ${repo} as it is`));
  assert.equal(await git("status", "--porcelain"), status, "the checkout is as the dead run left it");
  assert.notEqual(await git("for-each-ref", `refs/nexus/handback/${h.thread.id}/landing`), "", "the landing ref stays");
});

test("a rerun after a crash finishes over ignored files whose folder the landing emptied and over any file name, and refuses a file put where an ignored folder was", async (t) => {
  const h = await handbackSetup(t);
  const { repo, git } = h.ends.laptop;
  // The laptop's own commit holds logs/.gitkeep, which the thread's commit lacks, so the landing leaves logs/ with only what git ignores.
  await mkdir(join(repo, "logs"));
  await writeFile(join(repo, "logs", ".gitkeep"), "");
  await git("add", "logs/.gitkeep");
  await git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "keep logs");
  await writeFile(join(repo, "logs", "debug.log"), "the laptop's log\n");
  await writeFile(join(repo, ".git", "info", "exclude"), "cache/\n");
  await mkdir(join(repo, "cache"));
  await writeFile(join(repo, "cache", "x"), "the laptop's cache\n");
  await writeFile(join(h.ends.pylon.repo, "__proto__"), "a name like any other\n");

  const killed = await h.handback([], { after: "^checkout --quiet --force -B" });
  assert.equal(killed.code, null, killed.stderr);
  await rm(join(repo, "cache"), { recursive: true });
  await writeFile(join(repo, "cache"), "a file where the folder was\n");
  const refused = await h.handback();
  assert.equal(refused.code, 64, refused.stderr);
  assert.match(refused.stderr, new RegExp(`a file appeared or changed in ${repo} since a handback began landing there, and finishing it would overwrite or delete it: cache\\.`));
  await rm(join(repo, "cache"));
  await mkdir(join(repo, "cache"));
  await writeFile(join(repo, "cache", "x"), "the laptop's cache\n");

  const again = await h.handback([], { after: "^read-tree [0-9a-f]{40}$" });
  assert.equal(again.code, null, again.stderr);
  const done = await h.handback();
  assert.equal(done.code, 0, done.stderr);
  assert.deepEqual(await factsOf(repo), await factsOf(h.ends.pylon.repo));
  assert.equal(await readFile(join(repo, "__proto__"), "utf8"), "a name like any other\n");
  assert.equal(await readFile(join(repo, "logs", "debug.log"), "utf8"), "the laptop's log\n");
  assert.equal(await readFile(join(repo, "cache", "x"), "utf8"), "the laptop's cache\n");
});

test("the fence is renewed while the work moves, past the end it had, and a fence lifted meanwhile stops the landing and is not set again", async (t) => {
  // The control plane's clock runs a fence short of this one, so each fence ends, as this clock sees it, 10 s after it is
  // set or renewed, and is renewed each 3 s or so: wide enough for a slow renewal on a loaded machine.
  const clock = () => Date.now() - fenceMs + 10_000;
  const h = await handbackSetup(t, clock);
  let left = 0;
  h.onSnapshot(async () => {
    await new Promise((done) => setTimeout(done, 12_000));
    left = h.worker().handback!.until - Date.now();
  });
  const done = await h.handback();
  assert.equal(done.code, 0, done.stderr);
  assert.ok(left > 0, `12 s into the move, the fence set to end 10 s after its begin had not ended, as this clock sees it: ${left} ms left`);
  assert.equal(h.status(), "archived");
  assert.deepEqual(await factsOf(h.ends.laptop.repo), await factsOf(h.ends.pylon.repo));
  assert.ok(h.kinds().filter((kind) => kind === "open-session").length === 0, "the fence never lifted, so the worker's session never came back");

  const other = await handbackSetup(t, () => Date.now() - fenceMs + 3_000);
  // A cancel from another terminal while the work moves: the next renewal names the fence, which lifted, so it sets none.
  other.onFetch(async () => {
    assert.equal((await other.s.spawned(["handback", "--cancel", other.thread.id], {}, other.ends.laptop.repo)).code, 0);
    await new Promise((done) => setTimeout(done, 3_000));
  });
  const refused = await other.handback();
  assert.equal(refused.code, 1, refused.stderr);
  assert.match(refused.stderr, new RegExp(`the handback fence of ${other.thread.id} no longer holds, so its worker may have changed the work since it was copied: the handback fence of thread ${other.thread.id}'s worker this begin renews was lifted, so it sets no other`));
  assert.equal(other.worker().state, "started", "no renewal fenced the worker again");
  assert.equal(await other.ends.laptop.git("symbolic-ref", "--short", "HEAD"), "main", "nothing landed");
  assert.equal(await other.ends.laptop.git("for-each-ref", `refs/nexus/handback/${other.thread.id}/landing`), "");
});

test("a --keep run killed after its cancel is finished by a rerun, over what the checkout ignored", async (t) => {
  const h = await handbackSetup(t);
  const { repo } = h.ends.laptop;
  await writeFile(join(h.ends.pylon.repo, ".gitignore"), "node_modules/\n");
  await writeFile(join(repo, "local.log"), "the laptop's log\n");
  const killed = await h.handback(["--keep"], { before: "^update-ref -d refs/[^ ]+/landing$" });
  assert.equal(killed.code, null, killed.stderr);
  assert.equal(h.worker().state, "started", "the cancel was made");
  const done = await h.handback(["--keep"]);
  assert.equal(done.code, 0, done.stderr);
  assert.equal(await readFile(join(repo, "local.log"), "utf8"), "the laptop's log\n");
  assert.equal(await h.ends.laptop.git("for-each-ref", `refs/nexus/handback/${h.thread.id}/landing`), "");
  assert.equal(h.status(), "active");
});

test("a branch that shares its name with a tag in the pylon lands as that branch", async (t) => {
  const h = await handbackSetup(t);
  const branch = await h.ends.pylon.git("symbolic-ref", "--short", "HEAD");
  await h.ends.pylon.git("tag", branch);
  const done = await h.handback(["--keep"]);
  assert.equal(done.code, 0, done.stderr);
  assert.equal(await h.ends.laptop.git("symbolic-ref", "HEAD"), `refs/heads/${branch}`);
  assert.equal(await h.ends.laptop.git("for-each-ref", "refs/heads/heads/"), "", "no branch named heads/...");
  // The laptop now has the tag too, and a rerun still knows its branch.
  await h.ends.laptop.git("tag", branch, h.ends.base);
  const again = await h.handback(["--keep"]);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, new RegExp(`^${h.thread.id}'s work was in ${host}:${h.ends.laptop.repo} already: branch ${branch} at`));
});

/** The fence the last end sent from the laptop checkout named, as it recorded it before sending it. */
const recordedFence = async (h: Awaited<ReturnType<typeof handbackSetup>>) =>
  (JSON.parse(await h.ends.laptop.git("cat-file", "blob", `refs/nexus/handback/${h.thread.id}/end`)) as { fence: string }).fence;
/** The end a dead run sent, as it reaches the control plane late. */
const lateEnd = (h: Awaited<ReturnType<typeof handbackSetup>>, fence: string) =>
  workerHandback({ registry: h.s.registry, probes: new Map(), wake() {}, log: assert.fail }).end(h.s.registry.threads.thread(h.thread.id)!, { host, path: h.ends.laptop.repo }, fence);

test("a rerun knows the archive of an end that arrived late by the fence's ID it recorded before sending it", async (t) => {
  let ahead = 0;
  const h = await handbackSetup(t, () => Date.now() + ahead);
  // Killed once it recorded the end it sends, as the end is on its way.
  const killed = await h.handback([], { after: "^update-ref refs/[^ ]+/end " });
  assert.equal(killed.code, null, killed.stderr);
  assert.equal(h.status(), "active");
  // The end arrives ten minutes later, while the fence the dead run held still holds.
  ahead = 10 * 60_000;
  await lateEnd(h, await recordedFence(h));
  assert.equal(h.status(), "archived");
  const done = await h.handback();
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stdout, new RegExp(`^Thread ${h.thread.id} was handed back already`));
  assert.equal(await h.ends.laptop.git("for-each-ref", `refs/nexus/handback/${h.thread.id}/landing`), "", "the landing the dead run began is done");
});

test("a dead run's end that arrives after a rerun recorded its own is the rerun's too, as the rerun renewed the same fence", async (t) => {
  const h = await handbackSetup(t);
  // The work is here already, so no run below writes a landing ref.
  assert.equal((await h.handback(["--keep"])).code, 0);
  const killed = await h.handback([], { after: "^update-ref refs/[^ ]+/end " });
  assert.equal(killed.code, null, killed.stderr);
  const first = await recordedFence(h);
  const rerun = await h.handback([], { after: "^update-ref refs/[^ ]+/end " });
  assert.equal(rerun.code, null, rerun.stderr);
  assert.equal(await recordedFence(h), first);
  await lateEnd(h, first);
  assert.equal(h.status(), "archived");
  const done = await h.handback();
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stdout, new RegExp(`^Thread ${h.thread.id} was handed back already`));
});

test("a dead run's end that arrives after its fence was lifted and another set archives nothing, and the run that set it lands the thread", async (t) => {
  const h = await handbackSetup(t);
  const killed = await h.handback([], { after: "^update-ref refs/[^ ]+/end " });
  assert.equal(killed.code, null, killed.stderr);
  const stale = await recordedFence(h);
  assert.equal((await h.handback(["--cancel"])).code, 0);
  const begun = await h.handback([], { snapshot: true });
  assert.equal(begun.code, null, begun.stderr);
  await assert.rejects(lateEnd(h, stale), { message: `the fence of thread ${h.thread.id}'s worker this handback held was lifted, and another was set since, so this handback cannot end. Run it again` });
  assert.equal(h.status(), "active");
  const pylon = await factsOf(h.ends.pylon.repo);
  const done = await h.handback();
  assert.equal(done.code, 0, done.stderr);
  assert.deepEqual(await factsOf(h.ends.laptop.repo), pylon);
  assert.equal(h.s.registry.threads.thread(h.thread.id)!.handback, await recordedFence(h));
  assert.notEqual(await recordedFence(h), stale);
});

test("a late end does not vouch for a checkout a rerun began landing again and did not finish", async (t) => {
  const h = await handbackSetup(t);
  const killed = await h.handback([], { after: "^update-ref refs/[^ ]+/end " });
  assert.equal(killed.code, null, killed.stderr);
  const fence = await recordedFence(h);
  // The rerun dies between its two tree moves, and the dead run's end arrives then.
  const rerun = await h.handback([], { after: "^read-tree --reset -u" });
  assert.equal(rerun.code, null, rerun.stderr);
  await lateEnd(h, fence);
  const refused = await h.handback();
  assert.equal(refused.code, 64, refused.stderr);
  assert.match(refused.stderr, new RegExp(`thread ${h.thread.id} is archived, and no handback here recorded archiving it\\. A landing of it began in ${h.ends.laptop.repo}`));
  assert.equal((await h.s.nexus(["unarchive", h.thread.id])).code, 0);
  const pylon = await factsOf(h.ends.pylon.repo);
  const done = await h.handback();
  assert.equal(done.code, 0, done.stderr);
  assert.deepEqual(await factsOf(h.ends.laptop.repo), pylon);
});

test("an archive made by hand after a handback's end is not that end's, however soon after it is made", async (t) => {
  const h = await handbackSetup(t);
  // Killed once its end archived the thread.
  const killed = await h.handback([], { before: "^update-ref -d refs/[^ ]+/landing$" });
  assert.equal(killed.code, null, killed.stderr);
  assert.equal(h.status(), "archived");
  // Brought back and archived by hand at once, well inside the fence the dead run held.
  assert.equal((await h.s.nexus(["unarchive", h.thread.id])).code, 0);
  assert.equal((await h.s.nexus(["archive", h.thread.id])).code, 0);
  const refused = await h.handback();
  assert.equal(refused.code, 64, refused.stderr);
  assert.match(refused.stderr, new RegExp(`thread ${h.thread.id} is archived, and no handback here recorded archiving it\\. A landing of it began in ${h.ends.laptop.repo}`));
});

/** `nexus handback` in a process of its own whose stdin and stdout claim a terminal, as a person's shell gives them. */
function atTerminal(h: Awaited<ReturnType<typeof handbackSetup>>, args: readonly string[], env: Record<string, string>): Promise<Run> {
  const tty = 'data:text/javascript,for (const s of [process.stdin, process.stdout]) Object.defineProperty(s, "isTTY", { value: true })';
  return new Promise((resolve) => {
    execFile(process.execPath, ["--import", tty, cli, "handback", h.thread.id, ...args], { env: h.s.env(env), cwd: h.ends.laptop.repo }, (err, stdout, stderr) => {
      resolve({ code: err === null ? 0 : (err as { code: number }).code, stdout, stderr });
    });
  });
}

/** A `claude` on the PATH that records its arguments and the folder it ran in, and exits 7. */
async function fakeClaude(t: TestContext) {
  const dir = await tempDir("nexus-handback-claude-", t);
  await writeFile(join(dir, "claude"), `#!/bin/sh\npwd -P > ${join(dir, "cwd")}\nprintf '%s\\0' "$@" > ${join(dir, "argv")}\nexit 7\n`);
  await chmod(join(dir, "claude"), 0o755);
  return {
    PATH: `${dir}:${process.env.PATH}`,
    ran: async () => existsSync(join(dir, "argv")) ? { cwd: (await readFile(join(dir, "cwd"), "utf8")).trim(), argv: (await readFile(join(dir, "argv"), "utf8")).split("\0").slice(0, -1) } : null,
  };
}

/** The first prompt a printed resume command carries, as the shell would read it. */
const promptOf = (command: string) => /claude --resume [0-9a-f-]{36} '((?:[^']|'\\'')*)'$/.exec(command)![1]!.replaceAll(`'\\''`, "'");

test("a handback copies a Claude worker's transcript to its last line break under an ID of the thread and its pylon session, and prints the resume, which a rerun offers again", async (t) => {
  const h = await handbackSetup(t);
  await h.transcript('{"type":"user","text":"remember zorblatt"}\n{"type":"assistant","text":"zorblatt it is"}\n{"type":"assi');
  const done = await h.handback(["--json"]);
  assert.equal(done.code, 0, done.stderr);
  const file = h.placed(h.ends.laptop.repo);
  const id = resumeId(h.thread.id, "s1");
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, "Claude Code takes it as a session ID");
  assert.equal(await readFile(file, "utf8"), '{"type":"user","text":"remember zorblatt"}\n{"type":"assistant","text":"zorblatt it is"}\n', "the line the agent was writing stays behind");
  assert.equal(existsSync(`${file}.part`), false);
  const out = JSON.parse(done.stdout);
  assert.deepEqual(out.conversation, { session: id, file, resume: out.conversation.resume });
  assert.ok((out.conversation.resume as string).startsWith(`cd '${h.ends.laptop.repo}' && claude --resume ${id} '`));
  const prompt = promptOf(out.conversation.resume);
  assert.match(prompt, new RegExp(`^This conversation was handed back from Nexus thread ${h.thread.id} with \`nexus handback\`\\. It ran in a Nexus pylon, in ${h.ends.pylon.repo}, and now runs on ${host} in ${h.ends.laptop.repo}\\.\n${h.ends.pylon.repo} and the pylon's other paths do not exist here\\.`));
  assert.match(prompt, /What came along: branch feature at the same commit/);
  assert.match(prompt, /What stayed in the pylon: the links node_modules, which point outside the worktree, ignored files/);
  assert.match(prompt, /is archived, so the work continues here alone\.\n\nContinue where you left off\.$/);
  const copies = h.execs.filter((line) => line.startsWith("head -c "));
  // The snapshot ran here, with the pylon's home at the fake pylon's root, so it measured the transcript there.
  assert.deepEqual(copies, [`head -c ${Buffer.byteLength(await readFile(file))} '${h.ends.pylon.root}/.claude/projects/${claudeProjectSlug(checkoutDir)}/s1.jsonl'`]);

  // Archived, a rerun moves nothing and offers the same resume, told what --message says.
  const again = await h.handback(["--message", "Say the word you were told to remember."]);
  assert.equal(again.code, 0, again.stderr);
  assert.match(again.stdout, new RegExp(`^Thread ${h.thread.id} was handed back already: .*\nIts conversation is in ${file}\\. Resume it with:\ncd '${h.ends.laptop.repo}' && claude --resume ${id} '`));
  assert.match(promptOf(again.stdout.trimEnd()), /\n\nSay the word you were told to remember\.$/);
  assert.equal(h.execs.filter((line) => line.startsWith("head -c ")).length, 1, "nothing was copied again");

  await rm(file);
  const gone = await h.handback();
  assert.equal(gone.code, 0, gone.stderr);
  assert.match(gone.stdout.trimEnd(), new RegExp(`Its conversation is no longer in ${file}, so there is none to resume\\.$`));
});

test("a copy whose size or hash is not the pylon's is refused before the landing, and the rerun copies it again", async (t) => {
  const h = await handbackSetup(t);
  await h.transcript('{"n":1}\n{"n":2}\n');
  const file = h.placed(h.ends.laptop.repo);
  const before = await factsOf(h.ends.laptop.repo);
  for (const [what, change] of [["a changed byte", (line: string) => `${line} | tr 1 9`], ["a short copy", (line: string) => `${line} | head -c 5`]] as const) {
    h.onCopy(change);
    const bad = await h.handback();
    assert.equal(bad.code, 1, `${what}: ${bad.stderr}`);
    assert.match(bad.stderr, /the copy of .*s1\.jsonl from the pylon of th-[0-9a-f]+ is \d+ bytes with SHA-256 [0-9a-f]{64}, and the pylon measured 16 bytes with SHA-256 [0-9a-f]{64}, so the conversation was not placed\. Run nexus handback again\.\nThe fence of th-[0-9a-f]+ is lifted, and its worker goes on\./);
    assert.equal(existsSync(file), false, what);
    assert.equal(existsSync(`${file}.part`), false, what);
    assert.deepEqual(await factsOf(h.ends.laptop.repo), before, "nothing landed");
    assert.equal(h.status(), "active");
  }
  h.onCopy((line) => line);
  const done = await h.handback();
  assert.equal(done.code, 0, done.stderr);
  assert.equal(await readFile(file, "utf8"), '{"n":1}\n{"n":2}\n');
});

test("with --keep the conversation is copied and its resume offered; a rerun keeps a copy in place, replaces one the pylon's grew from, and refuses one changed here", async (t) => {
  const h = await handbackSetup(t);
  const dir = join(h.ends.root, "landed");
  const file = h.placed(dir);
  await h.transcript('{"n":1}\n');
  const kept = await h.handback(["--worktree", dir, "--keep"]);
  assert.equal(kept.code, 0, kept.stderr);
  assert.equal(await readFile(file, "utf8"), '{"n":1}\n');
  assert.match(promptOf(kept.stdout.trimEnd()), /goes on in Nexus with its own copy of this conversation/);
  const copies = () => h.execs.filter((line) => line.startsWith("head -c ")).length;

  const same = await h.handback(["--worktree", dir, "--keep"]);
  assert.equal(same.code, 0, same.stderr);
  assert.equal(copies(), 1, "the copy in place with the right hash is kept");

  await h.transcript('{"n":1}\n{"n":2}\n');
  const grown = await h.handback(["--worktree", dir, "--keep"]);
  assert.equal(grown.code, 0, grown.stderr);
  assert.equal(await readFile(file, "utf8"), '{"n":1}\n{"n":2}\n');

  // Resumed here, the copy has a turn the pylon's has not, which a handback does not overwrite.
  await writeFile(file, '{"n":1}\n{"n":2}\n{"here":3}\n');
  await h.transcript('{"n":1}\n{"n":2}\n{"there":3}\n');
  const changed = await h.handback(["--worktree", dir, "--keep"]);
  assert.equal(changed.code, 64, changed.stderr);
  assert.match(changed.stderr, new RegExp(`${file} holds a conversation that is not the start of the thread's, as one resumed here after an earlier handback does, and placing the thread's would overwrite it\\. Move it aside, then run nexus handback again`));
  assert.equal(await readFile(file, "utf8"), '{"n":1}\n{"n":2}\n{"here":3}\n');
  assert.equal(existsSync(`${file}.part`), false);
});

test("a handback back to the checkout a Claude session was handed off from leaves that session's file alone", async (t) => {
  const h = await handbackSetup(t);
  // Even a pylon session under the laptop's own session ID resumes here under another.
  const original = await put(join(h.s.home, ".claude/projects", claudeProjectSlug(h.ends.laptop.repo), "s1.jsonl"), '{"laptop":1}\n');
  await h.transcript('{"laptop":1}\n{"pylon":2}\n');
  const done = await h.handback();
  assert.equal(done.code, 0, done.stderr);
  assert.equal(await readFile(original, "utf8"), '{"laptop":1}\n');
  assert.notEqual(h.placed(h.ends.laptop.repo), original);
  assert.equal(await readFile(h.placed(h.ends.laptop.repo), "utf8"), '{"laptop":1}\n{"pylon":2}\n');
});

test("at a terminal the resume runs claude in the landing folder; inside an agent or with --json it is printed", async (t) => {
  const h = await handbackSetup(t);
  await h.transcript('{"n":1}\n');
  const claude = await fakeClaude(t);
  const inAgent = await atTerminal(h, ["--keep"], { PATH: claude.PATH, CLAUDECODE: "1" });
  assert.equal(inAgent.code, 0, inAgent.stderr);
  assert.match(inAgent.stdout, /Resume it with:\ncd '.*' && claude --resume /);
  assert.equal(await claude.ran(), null, "Claude Code's mark is set, so the command is printed");
  const json = await atTerminal(h, ["--keep", "--json"], { PATH: claude.PATH });
  assert.equal(json.code, 0, json.stderr);
  assert.equal(await claude.ran(), null, "--json prints");

  const launched = await atTerminal(h, ["--message", "What word?"], { PATH: claude.PATH });
  assert.equal(launched.code, 7, `the CLI exits as claude did: ${launched.stderr}`);
  assert.match(launched.stdout, new RegExp(`Thread ${h.thread.id} is archived, so the work continues here\\.\nResuming its conversation here: claude --resume ${resumeId(h.thread.id, "s1")}\n$`));
  const ran = (await claude.ran())!;
  assert.equal(ran.cwd, h.ends.laptop.repo);
  assert.deepEqual(ran.argv.slice(0, 2), ["--resume", resumeId(h.thread.id, "s1")]);
  assert.match(ran.argv[2]!, new RegExp(`^This conversation was handed back from Nexus thread ${h.thread.id}[^]*\n\nWhat word\\?$`));
  assert.equal(ran.argv.length, 3);
});

test("--message goes with no --cancel", async (t) => {
  const h = await handbackSetup(t);
  const r = await h.handback(["--cancel", "--message", "go"]);
  assert.equal(r.code, 64, r.stderr);
  assert.match(r.stderr, /--cancel lifts a fence and copies nothing, so it takes no other flag/);
});

test("a conversation that cannot be written here, or that a session here writes to while it copies, is refused before the landing, and the fence lifts", async (t) => {
  const h = await handbackSetup(t);
  await h.transcript('{"n":1}\n');
  const file = h.placed(h.ends.laptop.repo);
  const before = await factsOf(h.ends.laptop.repo);
  await mkdir(dirname(file), { recursive: true });
  await chmod(dirname(file), 0o555);
  const unwritable = await h.handback();
  await chmod(dirname(file), 0o755);
  assert.equal(unwritable.code, 1, unwritable.stderr);
  assert.match(unwritable.stderr, new RegExp(`the conversation could not be written to ${file}\\.part, so it was not placed: EACCES[^\n]*\nThe fence of th-[0-9a-f]+ is lifted, and its worker goes on\\.`));
  assert.deepEqual(await factsOf(h.ends.laptop.repo), before, "nothing landed");
  assert.equal(h.worker().state, "started");

  const dir = join(h.ends.root, "landed");
  const kept = h.placed(dir);
  assert.equal((await h.handback(["--worktree", dir, "--keep"])).code, 0);
  await h.transcript('{"n":1}\n{"n":2}\n');
  // A session resumed here writes a turn while the thread's longer conversation is on its way.
  h.onCopy((line) => {
    appendFileSync(kept, '{"here":2}\n');
    return line;
  });
  const raced = await h.handback(["--worktree", dir, "--keep"]);
  assert.equal(raced.code, 64, raced.stderr);
  assert.match(raced.stderr, /holds a conversation that is not the start of the thread's/);
  assert.equal(await readFile(kept, "utf8"), '{"n":1}\n{"here":2}\n');
});

test("a copy that fails after a --keep landing leaves that landing known, so the rerun lands what the thread has since", async (t) => {
  const h = await handbackSetup(t);
  await h.transcript('{"n":1}\n');
  assert.equal((await h.handback(["--keep"])).code, 0);
  // The thread goes on: its work and its conversation change.
  await writeFile(join(h.ends.pylon.repo, "untracked.txt"), "newer\n");
  await h.transcript('{"n":1}\n{"n":2}\n');
  h.onCopy((line) => `${line} | tr 1 9`);
  const bad = await h.handback(["--keep"]);
  assert.equal(bad.code, 1, bad.stderr);
  h.onCopy((line) => line);
  const done = await h.handback(["--keep"]);
  assert.equal(done.code, 0, done.stderr);
  assert.deepEqual(await factsOf(h.ends.laptop.repo), await factsOf(h.ends.pylon.repo));
  assert.equal(await readFile(h.placed(h.ends.laptop.repo), "utf8"), '{"n":1}\n{"n":2}\n');
});
