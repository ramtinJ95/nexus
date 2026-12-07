/**
 * The git half of a handoff on real repositories: the CLI's snapshot of a laptop checkout, and the control plane's
 * seed script applying it to a checkout cloned as a pylon's is.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { claudeProjects } from "../../images/pylon/nexus-contract.ts";
import { applyArgv, placesOf, seededBy, transcriptIn } from "../control/handoff.ts";
import type { WorkerHandoff } from "../control/claude-worker.ts";
import { withBuiltIns } from "../protocol/harnesses.ts";
import { tempDir } from "../test-support/kit.ts";
import { claudeConversation, gitIn, laptopCheckout, notesHarness, onThisMachine, pylonCheckout } from "../test-support/handoff-kit.ts";
import { checkoutOf, snapshot } from "./handoff-git.ts";

const run = promisify(execFile);
const session = "0b0e6f0a-58c1-4c6e-9f0e-2f7d4b9a1c11";
const transcript = Buffer.from(`${JSON.stringify({ type: "user", message: { role: "user", content: "fix the app" } })}\n${JSON.stringify({ type: "assistant", message: { role: "assistant", content: "x".repeat(6000) } })}\n`);

/**
 * Runs the seed script on this machine's pylon checkout, with `root` as the home of the user it runs as, files of
 * `bytes` each in the handoff's order, and `sent` on its stdin. Answers its exit code and output.
 */
async function apply(root: string, handoff: WorkerHandoff, branch: string, bytes: readonly number[], sent: readonly Buffer[], known = withBuiltIns()): Promise<{ code: number | null; output: string }> {
  const files = placesOf(handoff, known).map((place, i) => ({ place, bytes: bytes[i]! }));
  const [file, ...args] = onThisMachine(applyArgv(handoff, branch, files), root);
  const child = spawn(file!, args, { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, HOME: root } });
  child.stdin.on("error", () => undefined);
  for (const chunk of sent) child.stdin.write(chunk);
  child.stdin.end();
  const [output, code] = await Promise.all([buffer(child.stdout), new Promise<number | null>((resolve) => child.on("close", resolve))]);
  return { code, output: output.toString() };
}

/** What a checkout is, as git says it: its branch and commit, its index, and its status with every untracked file. */
async function stateOf(repo: string) {
  const git = gitIn(repo);
  return {
    branch: await git("symbolic-ref", "--short", "HEAD"), head: await git("rev-parse", "HEAD"),
    index: await git("ls-files", "--stage"), status: await git("status", "--porcelain=v2", "--untracked-files=all"),
  };
}

async function handedOff(t: TestContext) {
  const laptop = await laptopCheckout(t);
  const scratch = await tempDir("nexus-handoff-scratch-", t);
  const checkout = await checkoutOf(join(laptop.repo, "src"));
  const { state, pack } = await snapshot(checkout, scratch);
  const packed = pack();
  const [bytes] = await Promise.all([buffer(packed.bytes), packed.done]);
  const handoff: WorkerHandoff = { from: { host: "laptop", path: state.top }, git: { head: state.head, index: state.index, worktree: state.worktree }, conversation: claudeConversation("laptop-session"), session, seeded: null };
  return { laptop, state, pack: bytes, handoff };
}

test("a pylon seeded from a laptop checkout has its branch, commit, index and working tree, untracked files and deletions included", async (t) => {
  const { laptop, state, pack, handoff } = await handedOff(t);
  assert.deepEqual([state.branch, state.head, state.base, state.ahead], ["feature", laptop.head, laptop.base, 1]);
  const pylon = await pylonCheckout(t, laptop.origin, state.branch, state.base);
  assert.equal(await pylon.git("rev-parse", "HEAD"), laptop.base, "the pylon boots at the commit origin has");

  const applied = await apply(pylon.root, handoff, state.branch, [transcript.length], [transcript, pack]);
  assert.equal(applied.code, 0, applied.output);

  const [there, here] = [await stateOf(pylon.repo), await stateOf(laptop.repo)];
  assert.deepEqual(there, here);
  assert.deepEqual([there.branch, there.head], ["feature", laptop.head]);
  assert.deepEqual(there.status.split("\n").map((line) => line.replace(/^1 (\S+) .* (\S+)$/, "$1 $2")), [".D gone.txt", ".M src/app.ts", "M. staged.txt", "? untracked.txt"]);
  const text = (repo: string, path: string) => readFile(join(repo, path), "utf8");
  for (const path of ["src/app.ts", "staged.txt", "untracked.txt", ".gitignore"]) assert.equal(await text(pylon.repo, path), await text(laptop.repo, path), path);
  assert.equal(await text(pylon.repo, "src/app.ts"), "export const a = 3;\n");
  assert.equal(await pylon.git("show", ":staged.txt"), "staged");
  assert.equal(await pylon.git("show", "HEAD:src/app.ts"), "export const a = 2;");
  assert.ok(!existsSync(join(pylon.repo, "gone.txt")), "a deletion is carried");
  assert.ok(!existsSync(join(pylon.repo, "debug.log")), "an ignored file is not");
  assert.ok(!existsSync(join(pylon.repo, "setup-left-this.txt")), "an untracked file the laptop lacks is removed");
  assert.equal(await pylon.git("rev-parse", "refs/nexus/base"), laptop.base, "the Changes view still diffs against what the pylon booted at");

  const written = onThisMachine([transcriptIn(claudeProjects, session)], pylon.root)[0]!;
  assert.equal(written, join(pylon.root, ".claude/projects/-home-user-workspace-repo", `${session}.jsonl`));
  assert.deepEqual(await readFile(written), transcript, "the transcript is written whole, bytes unchanged, under the session Nexus picked");
  assert.deepEqual(seededBy(transcript.length, applied.output), { offset: transcript.length, skipping: false, before: createHash("sha256").update(transcript.subarray(-4096)).digest("hex") });

  await writeFile(join(pylon.repo, "stray.txt"), "left by a seed that stopped halfway\n");
  const again = await apply(pylon.root, handoff, state.branch, [transcript.length], [transcript, pack]);
  assert.equal(again.code, 0, again.output);
  assert.deepEqual(await stateOf(pylon.repo), here, "applying a seed twice gives the same state");
  assert.equal(again.output.trimEnd().split("\n").at(-1), applied.output.trimEnd().split("\n").at(-1));
});

test("taking the snapshot leaves the laptop's index, working tree and object store as they were", async (t) => {
  const laptop = await laptopCheckout(t);
  const facts = async () => ({
    ...await stateOf(laptop.repo), indexFile: createHash("sha256").update(await readFile(join(laptop.repo, ".git", "index"))).digest("hex"),
    objects: await laptop.git("count-objects", "-v"), files: (await run("find", [laptop.repo, "-newer", join(laptop.repo, ".git", "HEAD"), "-not", "-path", "*/.git/*"])).stdout,
  });
  const before = await facts();
  const { state, pack } = await snapshot(await checkoutOf(laptop.repo), await tempDir("nexus-handoff-scratch-", t));
  const packed = pack();
  await Promise.all([buffer(packed.bytes), packed.done]);
  assert.deepEqual(await facts(), before);
  await assert.rejects(laptop.git("cat-file", "-e", state.worktree), "the working tree's tree was written to the scratch folder, not the repository");
});

test("a change of the same size, made in the second the index was written, is still carried once that second has passed", async (t) => {
  const laptop = await laptopCheckout(t);
  const file = join(laptop.repo, "racy.txt");
  const second = async (path: string) => Math.floor((await stat(path)).mtimeMs / 1000);
  // git takes an entry as old as its index for one to compare by content, which a copy of the index made later must keep.
  for (let tries = 0; ; tries++) {
    await writeFile(file, "one\n");
    await laptop.git("add", "racy.txt");
    await writeFile(file, "two\n");
    if (await second(file) === await second(join(laptop.repo, ".git", "index"))) break;
    assert.ok(tries < 5, "the write and the index never fell in one second");
  }
  await sleep(1_100);
  const scratch = await tempDir("nexus-handoff-scratch-", t);
  const { state } = await snapshot(await checkoutOf(laptop.repo), scratch);
  const env = { ...process.env, GIT_OBJECT_DIRECTORY: join(scratch, "objects"), GIT_ALTERNATE_OBJECT_DIRECTORIES: join(laptop.repo, ".git", "objects") };
  const text = async (tree: string) => (await run("git", ["cat-file", "-p", `${tree}:racy.txt`], { cwd: laptop.repo, env })).stdout;
  assert.deepEqual([await text(state.index), await text(state.worktree)], ["one\n", "two\n"]);
});

test("a seed that does not come whole changes nothing in the pylon", async (t) => {
  const { laptop, state, pack, handoff } = await handedOff(t);
  const pylon = await pylonCheckout(t, laptop.origin, state.branch, state.base);
  const before = await stateOf(pylon.repo);
  const written = onThisMachine([transcriptIn(claudeProjects, session)], pylon.root)[0]!;

  const short = await apply(pylon.root, handoff, state.branch, [transcript.length + 10], [transcript]);
  assert.equal(short.code, 65);
  assert.match(short.output, /nexus handoff: \S+\.jsonl came as \d+ of \d+ bytes/);
  const cut = await apply(pylon.root, handoff, state.branch, [transcript.length], [transcript, pack.subarray(0, pack.length - 20)]);
  assert.equal(cut.code, 65);
  assert.match(cut.output, /nexus handoff: the pack of the checkout's objects did not come whole/);
  const none = await apply(pylon.root, handoff, state.branch, [transcript.length], [transcript]);
  assert.equal(none.code, 65);

  assert.deepEqual(await stateOf(pylon.repo), before);
  assert.ok(!existsSync(written), "no transcript is put in place");
  assert.equal(seededBy(transcript.length, short.output), null);
});

test("a checkout with nothing unpushed and nothing changed hands off an empty pack at its own commit", async (t) => {
  const laptop = await laptopCheckout(t);
  await laptop.git("stash", "--quiet", "--include-untracked");
  await laptop.git("push", "--quiet", "origin", "feature");
  const { state, pack } = await snapshot(await checkoutOf(laptop.repo), await tempDir("nexus-handoff-scratch-", t));
  assert.deepEqual([state.base, state.ahead], [laptop.head, 0]);
  const packed = pack();
  const [bytes] = await Promise.all([buffer(packed.bytes), packed.done]);
  const pylon = await pylonCheckout(t, laptop.origin, state.branch, state.base);
  const handoff: WorkerHandoff = { from: { host: "laptop", path: state.top }, git: { head: state.head, index: state.index, worktree: state.worktree }, conversation: claudeConversation("laptop-session"), session, seeded: null };
  const applied = await apply(pylon.root, handoff, state.branch, [transcript.length], [transcript, bytes]);
  assert.equal(applied.code, 0, applied.output);
  assert.deepEqual(await stateOf(pylon.repo), await stateOf(laptop.repo));
});

test("a harness's files land at their paths under its store, in the home of the user the script runs as, and applying them twice gives the same state", async (t) => {
  const { laptop, state, pack, handoff: claude } = await handedOff(t);
  const pylon = await pylonCheckout(t, laptop.origin, state.branch, state.base);
  const known = withBuiltIns({ notes: notesHarness });
  const handoff: WorkerHandoff = { ...claude, conversation: { harness: "notes", session: "n-1", files: [{ path: "log/2026/n-1.jsonl" }, { path: "db/n-1.db" }] }, session: "n-1" };
  const db = Buffer.from("SQLite format 3\u0000 and its pages");
  assert.deepEqual(placesOf(handoff, known), [".notes/log/2026/n-1.jsonl", ".notes/db/n-1.db"]);

  const applied = await apply(pylon.root, handoff, state.branch, [transcript.length, db.length], [transcript, db, pack], known);
  assert.equal(applied.code, 0, applied.output);
  const facts = async () => ({ git: await stateOf(pylon.repo), log: await readFile(join(pylon.root, ".notes/log/2026/n-1.jsonl")), db: await readFile(join(pylon.root, ".notes/db/n-1.db")) });
  const once = await facts();
  assert.deepEqual([once.log, once.db], [transcript, db], "each file is at its path under the store, bytes unchanged");
  assert.deepEqual(once.git, await stateOf(laptop.repo));
  assert.ok(!existsSync(join(pylon.root, ".claude")), "nothing is placed as Claude Code's is");
  assert.equal(seededBy(transcript.length, applied.output)?.offset, transcript.length);

  const again = await apply(pylon.root, handoff, state.branch, [transcript.length, db.length], [transcript, db, pack], known);
  assert.equal(again.code, 0, again.output);
  assert.deepEqual(await facts(), once, "applying the seed twice gives the same state");

  const checkoutOnly: WorkerHandoff = { ...claude, conversation: undefined, session: "fresh" };
  const alone = await apply(pylon.root, checkoutOnly, state.branch, [], [pack]);
  assert.equal(alone.code, 0, alone.output);
  assert.deepEqual(seededBy(0, alone.output), { offset: 0, skipping: false, before: createHash("sha256").digest("hex") }, "a handoff of the checkout alone seeds no file");
  assert.throws(() => placesOf(handoff, withBuiltIns()), /this control plane's definition of notes no longer says where its conversation goes/);
});

test("a checkout a handoff cannot carry is refused with what to do about it", async (t) => {
  const outside = await tempDir("nexus-handoff-none-", t);
  await assert.rejects(checkoutOf(outside), /is not in a git checkout\. Run nexus handoff in the repository/);

  const detached = await laptopCheckout(t);
  await detached.git("checkout", "--quiet", "--detach");
  await assert.rejects(checkoutOf(detached.repo), /HEAD is detached .* git switch -c <branch>/);

  const merging = await laptopCheckout(t);
  await merging.git("stash", "--quiet", "--include-untracked");
  await merging.git("switch", "--quiet", "main");
  await writeFile(join(merging.repo, "src", "app.ts"), "export const a = 9;\n");
  await merging.git("commit", "--quiet", "-am", "diverged");
  await assert.rejects(merging.git("merge", "--quiet", "feature"));
  await assert.rejects(checkoutOf(merging.repo), /a merge is in progress .* git merge --abort/);
  await merging.git("merge", "--abort");
  await assert.rejects(merging.git("rebase", "--quiet", "feature"));
  await assert.rejects(checkoutOf(merging.repo), /a rebase is in progress .* git rebase --abort/);
  await merging.git("rebase", "--abort");
  await assert.rejects(merging.git("cherry-pick", "feature"));
  await assert.rejects(checkoutOf(merging.repo), /a cherry-pick is in progress .* git cherry-pick --abort/);
  await merging.git("cherry-pick", "--abort");
  await merging.git("bisect", "start");
  await assert.rejects(checkoutOf(merging.repo), /a bisect is in progress .* git bisect reset/);

  const unpushed = await laptopCheckout(t);
  await unpushed.git("update-ref", "-d", "refs/remotes/origin/main");
  await assert.rejects(checkoutOf(unpushed.repo), /no commit in feature's history is on origin, .* git fetch origin/);
  await unpushed.git("remote", "remove", "origin");
  await assert.rejects(checkoutOf(unpushed.repo), /has no origin remote, .* scratch project/);
});
