/**
 * The git half of a handoff on real repositories: the CLI's snapshot of a laptop checkout, and the control plane's
 * seed script applying it to a checkout cloned as a pylon's is.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { buffer } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { acpBridge, checkoutDir, claudeProjects, helpersDir, home } from "../../images/pylon/nexus-contract.ts";
import { secretsProfile } from "../guest-contract.ts";
import { applyArgv, placesOf, seededBy, transcriptIn } from "../control/handoff.ts";
import type { WorkerHandoff } from "../control/claude-worker.ts";
import { codexProvider, harnesses, withBuiltIns } from "../protocol/harnesses.ts";
import { tempDir } from "../test-support/kit.ts";
import { claudeConversation, filesOf, gitIn, laptopCheckout, notesHarness, onThisMachine, pylonCheckout } from "../test-support/handoff-kit.ts";
import { launchers } from "../probe/guest/launchers.ts";
import { checkoutOf, snapshot } from "./handoff-git.ts";

const run = promisify(execFile);
/** The pylon's bridge and an agent's ACP server as the files here, put in after the pylon's home is, since this checkout may be under a home of the same path. */
const onDisk: Record<string, string> = {
  [acpBridge]: fileURLToPath(new URL("../../images/pylon/nexus-acp-bridge.mjs", import.meta.url)),
  "fake-acp-agent.mjs": fileURLToPath(new URL("../test-support/fake-acp-agent.mjs", import.meta.url)),
  [`${helpersDir}/nexus-pi-acp.mjs`]: fileURLToPath(new URL("../../images/pylon/nexus-pi-acp.mjs", import.meta.url)),
};
const session = "0b0e6f0a-58c1-4c6e-9f0e-2f7d4b9a1c11";
const transcript = Buffer.from(`${JSON.stringify({ type: "user", message: { role: "user", content: "fix the app" } })}\n${JSON.stringify({ type: "assistant", message: { role: "assistant", content: "x".repeat(6000) } })}\n`);

/**
 * Runs the seed script on this machine's pylon checkout, with `root` as the home of the user it runs as and as the
 * root of a handoff folder outside it, files of `bytes` each in the handoff's order, and `sent` on its stdin. The
 * secrets profile a pylon VM writes is `nexus-secrets.sh` under `root`. Answers its exit code and output.
 */
async function apply(root: string, handoff: WorkerHandoff, branch: string, bytes: readonly number[], sent: readonly Buffer[], known = withBuiltIns(), env: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; output: string }> {
  const files = placesOf(handoff, known).map((place, i) => ({ place, bytes: bytes[i]! }));
  const from = handoff.from.path.startsWith(`${home}/`) ? handoff.from.path : join(root, handoff.from.path);
  const [file, ...args] = onThisMachine(applyArgv({ ...handoff, from: { ...handoff.from, path: from } }, branch, files, known), root).map((arg) => onDisk[arg] ?? arg.replaceAll(secretsProfile, join(root, "nexus-secrets.sh")));
  const child = spawn(file!, args, { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, HOME: root, ...env } });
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
  const handoff: WorkerHandoff = { from: { host: "laptop", path: "/work/acme" }, git: { head: state.head, index: state.index, worktree: state.worktree }, conversation: claudeConversation("laptop-session"), session, seeded: null };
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
  assert.deepEqual(await filesOf(join(pylon.root, ".claude"), session), [], "nor left beside it");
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
  const handoff: WorkerHandoff = { from: { host: "laptop", path: "/work/acme" }, git: { head: state.head, index: state.index, worktree: state.worktree }, conversation: claudeConversation("laptop-session"), session, seeded: null };
  const applied = await apply(pylon.root, handoff, state.branch, [transcript.length], [transcript, bytes]);
  assert.equal(applied.code, 0, applied.output);
  assert.deepEqual(await stateOf(pylon.repo), await stateOf(laptop.repo));
});

test("a harness's files land at their paths under its store, in the home of the user the script runs as, and applying them twice gives the same state", async (t) => {
  const { laptop, state, pack, handoff: claude } = await handedOff(t);
  const pylon = await pylonCheckout(t, laptop.origin, state.branch, state.base);
  // An agent that offers no session/list, so the script asks it nothing more.
  const known = withBuiltIns({ notes: { ...notesHarness, worker: { driver: "acp", argv: [process.execPath, "fake-acp-agent.mjs"] } } });
  const unlisted = { NEXUS_FAKE_ACP_NO_LIST: "1" };
  const handoff: WorkerHandoff = { ...claude, conversation: { harness: "notes", session: "n-1", files: [{ path: "log/2026/n-1.jsonl" }, { path: "db/n-1.db" }] }, session: "n-1" };
  const db = Buffer.from("SQLite format 3\u0000 and its pages");
  assert.deepEqual(placesOf(handoff, known), [".notes/log/2026/n-1.jsonl", ".notes/db/n-1.db"]);

  const applied = await apply(pylon.root, handoff, state.branch, [transcript.length, db.length], [transcript, db, pack], known, unlisted);
  assert.equal(applied.code, 0, applied.output);
  const facts = async () => ({ git: await stateOf(pylon.repo), log: await readFile(join(pylon.root, ".notes/log/2026/n-1.jsonl")), db: await readFile(join(pylon.root, ".notes/db/n-1.db")) });
  const once = await facts();
  assert.deepEqual([once.log, once.db], [transcript, db], "each file is at its path under the store, bytes unchanged");
  assert.deepEqual(once.git, await stateOf(laptop.repo));
  assert.ok(!existsSync(join(pylon.root, ".claude")), "nothing is placed as Claude Code's is");
  assert.equal(seededBy(transcript.length, applied.output)?.offset, transcript.length);

  const again = await apply(pylon.root, handoff, state.branch, [transcript.length, db.length], [transcript, db, pack], known, unlisted);
  assert.equal(again.code, 0, again.output);
  assert.deepEqual(await facts(), once, "applying the seed twice gives the same state");

  const checkoutOnly: WorkerHandoff = { ...claude, conversation: undefined, session: "fresh" };
  const alone = await apply(pylon.root, checkoutOnly, state.branch, [], [pack]);
  assert.equal(alone.code, 0, alone.output);
  assert.deepEqual(seededBy(0, alone.output), { offset: 0, skipping: false, before: createHash("sha256").digest("hex") }, "a handoff of the checkout alone seeds no file");
  assert.throws(() => placesOf(handoff, withBuiltIns()), /this control plane's definition of notes no longer says where its conversation goes/);

  const store = ".no'tes\nspill";
  const odd = withBuiltIns({ notes: { ...notesHarness, conversation: { ...notesHarness.conversation!, store: { path: store } } } });
  const cut = await apply(pylon.root, handoff, state.branch, [transcript.length, db.length], [transcript, db, pack.subarray(0, pack.length - 20)], odd);
  assert.equal(cut.code, 65, cut.output);
  assert.deepEqual(await filesOf(join(pylon.root, store), "n-1"), [], "a seed that fails leaves no file under a store whose path holds a quote and a line break");
});

/**
 * A `sudo` on `PATH` that logs what it is asked, takes only `-n`, and runs the command as root would reach the folder
 * `NEXUS_LOCKED` names: open to it for the command, and back to mode `NEXUS_LOCKED_MODE` after.
 */
async function stubSudo(t: TestContext) {
  const bin = await tempDir("nexus-handoff-sudo-", t);
  await writeFile(join(bin, "sudo"), `#!/bin/sh\necho "$*" >> "${bin}/log"\n[ "$1" = -n ] || exit 1\nshift\nchmod 700 "$NEXUS_LOCKED"\n"$@"\ncode=$?\nchmod "$NEXUS_LOCKED_MODE" "$NEXUS_LOCKED"\nexit $code\n`, { mode: 0o755 });
  return { env: { PATH: `${bin}:${process.env.PATH}` }, asked: async () => existsSync(join(bin, "log")) ? (await readFile(join(bin, "log"), "utf8")).trimEnd().split("\n") : [] };
}

test("the handoff folder becomes a link to the pylon's checkout, a second seed changes nothing, and a folder already at its path fails the seed", async (t) => {
  const { laptop, state, pack, handoff } = await handedOff(t);
  const pylon = await pylonCheckout(t, laptop.origin, state.branch, state.base);
  const sudo = await stubSudo(t);
  const seed = (path: string) => apply(pylon.root, { ...handoff, from: { host: "laptop", path } }, state.branch, [transcript.length], [transcript, pack], withBuiltIns(), sudo.env);
  const link = join(pylon.root, "work/acme");

  const applied = await seed("/work/acme");
  assert.equal(applied.code, 0, applied.output);
  assert.equal(await readlink(link), pylon.repo);
  assert.deepEqual(await stateOf(link), await stateOf(laptop.repo), "git at the handoff folder finds the laptop's checkout");
  assert.deepEqual(await sudo.asked(), [], "a path the script may make is made directly");
  const linked = async () => { const at = await lstat(link); return { ino: at.ino, ctimeMs: at.ctimeMs, mtimeMs: at.mtimeMs, symlink: at.isSymbolicLink(), target: await readlink(link) }; };
  const made = await linked();
  const again = await seed("/work/acme");
  assert.equal(again.code, 0, again.output);
  assert.deepEqual(await linked(), made, "a second seed leaves the link as it was");

  const entries = await readdir(pylon.root);
  const same = await seed(checkoutDir);
  assert.equal(same.code, 0, same.output);
  assert.ok(!(await lstat(pylon.repo)).isSymbolicLink());
  assert.deepEqual(await readdir(pylon.root), entries, "a handoff folder that is the checkout makes nothing");

  await mkdir(join(pylon.root, "work/folder"));
  await writeFile(join(pylon.root, "work/file"), "here before\n");
  for (const path of ["/work/folder", "/work/file"]) {
    const taken = await seed(path);
    assert.equal(taken.code, 1, taken.output);
    assert.match(taken.output, new RegExp(`nexus handoff: ${join(pylon.root, path)}, the folder the handoff came from, is already here and is not a link to ${pylon.repo}, so the paths under it cannot reach the checkout\n$`));
    assert.equal(seededBy(transcript.length, taken.output), null);
    assert.deepEqual(await filesOf(join(pylon.root, ".claude"), `${session}.jsonl.seed`), [], "a seed that fails after the checkout changed leaves nothing beside the file the seed before it put in place");
  }
  const inside = await seed(`${checkoutDir}/nested`);
  assert.equal(inside.code, 66, "the handoff folder is the handoff's own, so a rerun is refused the same way");
  assert.match(inside.output, /nested, the folder the handoff came from, is inside the pylon's checkout, so it cannot be a link to it\n$/);
  assert.ok(!existsSync(join(pylon.repo, "nested")));
});

test("a handoff folder whose making is refused is made through sudo -n, and one its user cannot reach fails the seed", { skip: process.getuid?.() === 0 && "nothing is refused to root" }, async (t) => {
  const { laptop, state, pack, handoff } = await handedOff(t);
  const pylon = await pylonCheckout(t, laptop.origin, state.branch, state.base);
  const sudo = await stubSudo(t);
  const seed = (path: string, locked: string, mode: string) => apply(pylon.root, { ...handoff, from: { host: "laptop", path } }, state.branch, [transcript.length], [transcript, pack], withBuiltIns(), { ...sudo.env, NEXUS_LOCKED: locked, NEXUS_LOCKED_MODE: mode });
  const locked = join(pylon.root, "locked");
  await mkdir(locked, { mode: 0o555 });

  const applied = await seed("/locked/laptop/acme", locked, "555");
  assert.equal(applied.code, 0, applied.output);
  assert.deepEqual(await sudo.asked(), [`-n mkdir -p ${locked}/laptop`]);
  assert.equal(await readlink(join(locked, "laptop/acme")), pylon.repo);

  // As /root is to a pylon's user: root makes the link, and the user cannot pass the folder above it.
  const sealed = join(pylon.root, "sealed");
  await mkdir(sealed, { mode: 0o600 });
  const unreachable = await seed("/sealed/acme", sealed, "600");
  await Promise.all([chmod(locked, 0o700), chmod(sealed, 0o700)]);
  assert.equal(unreachable.code, 1, unreachable.output);
  assert.match(unreachable.output, new RegExp(`nexus handoff: ${sealed}/acme links to the checkout, but \\S+ cannot reach it through the folders above it\n$`));
  assert.equal(await readlink(join(sealed, "acme")), pylon.repo);
});

test("an ACP worker's session gets the folder its agent lists it in, made empty when it does not resolve, and an agent that lists no such session fails the seed", async (t) => {
  const { laptop, state, pack, handoff: claude } = await handedOff(t);
  const pylon = await pylonCheckout(t, laptop.origin, state.branch, state.base);
  const fake = { ...notesHarness, worker: { driver: "acp", argv: [process.execPath, "fake-acp-agent.mjs"] }, conversation: { store: { path: ".fake-acp-agent" }, files: [{ path: "{id}.jsonl", snapshot: "lines" }] } } as const;
  const known = withBuiltIns({ fake });
  const seed = async (cwd: string, file = "f-1.jsonl", env: NodeJS.ProcessEnv = {}) => {
    const conversation = Buffer.from(`${JSON.stringify({ cwd })}\n${JSON.stringify({ prompt: "remember lantern", reply: "ok", tools: [] })}\n`);
    const handoff: WorkerHandoff = { ...claude, conversation: { harness: "fake", session: "f-1", files: [{ path: file }] }, session: "f-1" };
    return apply(pylon.root, handoff, state.branch, [conversation.length], [conversation, pack], known, env);
  };
  const main = join(pylon.root, "laptop/main");

  const applied = await seed(main);
  assert.equal(applied.code, 0, applied.output);
  assert.deepEqual(await readdir(main), [], "the folder the session started in is made, empty");
  assert.equal(await readlink(join(pylon.root, "work/acme")), pylon.repo, "beside the link at the handoff folder");
  const made = await stat(main);
  const again = await seed(main);
  assert.equal(again.code, 0, again.output);
  assert.deepEqual(await stat(main), made, "a second seed leaves it as it was");

  const inside = await seed(join(pylon.root, "work/acme/src"));
  assert.equal(inside.code, 0, inside.output);
  assert.deepEqual(await readdir(join(pylon.root, "work")), ["acme"], "a folder under the handoff folder resolves through the link, so nothing is made");

  await rm(join(pylon.root, ".fake-acp-agent/f-1.jsonl"));
  const unlisted = await seed(join(pylon.root, "elsewhere"), "f-2.jsonl");
  assert.equal(unlisted.code, 1, unlisted.output);
  assert.match(unlisted.output, /nexus-acp-bridge: the agent lists no session f-1\nnexus handoff: the agent did not say which folder the session started in, so it cannot resume here\n$/);
  assert.ok(!existsSync(join(pylon.root, "elsewhere")));
  assert.deepEqual(await filesOf(join(pylon.root, ".fake-acp-agent"), "f-"), ["f-2.jsonl"], "a seed that fails after its files moved leaves them under their names, which a rerun moves the same bytes onto");

  const withoutList = await seed(join(pylon.root, "elsewhere"), "f-1.jsonl", { NEXUS_FAKE_ACP_NO_LIST: "1" });
  assert.equal(withoutList.code, 0, withoutList.output);
  assert.ok(!existsSync(join(pylon.root, "elsewhere")), "an agent without session/list gets the link only");
});

test("an agent that lists sessions only once signed in fails the seed with its refusal, and gets its folder once the boot's login has run", async (t) => {
  const { laptop, state, pack, handoff: claude } = await handedOff(t);
  const pylon = await pylonCheckout(t, laptop.origin, state.branch, state.base);
  const fake = { ...notesHarness, worker: { driver: "acp", argv: [process.execPath, "fake-acp-agent.mjs"] }, conversation: { store: { path: ".fake-acp-agent" }, files: [{ path: "{id}.jsonl", snapshot: "lines" }] } } as const;
  const tokenFile = join(pylon.root, ".gemini/antigravity-cli/antigravity-oauth-token");
  const main = join(pylon.root, "laptop/main");
  const seed = () => {
    const conversation = Buffer.from(`${JSON.stringify({ cwd: main })}\n${JSON.stringify({ prompt: "remember lantern", reply: "ok", tools: [] })}\n`);
    const handoff: WorkerHandoff = { ...claude, conversation: { harness: "fake", session: "f-1", files: [{ path: "f-1.jsonl" }] }, session: "f-1" };
    return apply(pylon.root, handoff, state.branch, [conversation.length], [conversation, pack], withBuiltIns({ fake }), { NEXUS_FAKE_ACP_SIGNED_OUT: tokenFile });
  };

  const refused = await seed();
  assert.equal(refused.code, 1, refused.output);
  assert.match(refused.output, /nexus-acp-bridge: the agent answered session\/list with an error: \{"code":-32000,"message":"Authentication required"\}\nnexus handoff: the agent did not say which folder the session started in, so it cannot resume here\n$/);
  assert.ok(!existsSync(main));

  // What a boot granted NEXUS_ANTIGRAVITY_TOKEN runs as Antigravity's login, here with a placeholder for its value.
  const login = await run("sh", ["-c", launchers.antigravity.login!], { env: { ...process.env, HOME: pylon.root, NEXUS_ANTIGRAVITY_TOKEN: "placeholder" } });
  assert.match(login.stdout, /agy: signed in to Google through NEXUS_ANTIGRAVITY_TOKEN/);
  const applied = await seed();
  assert.equal(applied.code, 0, applied.output);
  assert.deepEqual(await readdir(main), [], "the folder the session started in, which the agent now lists, is made");
});

test("an Antigravity seed runs the boot's login first, and a login that cannot write its token fails the seed with its own words before anything changes", { skip: process.getuid?.() === 0 && "nothing is refused to root" }, async (t) => {
  const { laptop, state, pack, handoff: claude } = await handedOff(t);
  const pylon = await pylonCheckout(t, laptop.origin, state.branch, state.base);
  const before = await stateOf(pylon.repo);
  const store = join(pylon.root, ".gemini/antigravity-cli");
  // The store, and so the conversation's folder, stays writable. Only the login's own temporary file is refused.
  await mkdir(store, { recursive: true });
  await writeFile(join(store, "antigravity-oauth-token.nexus-tmp"), "", { mode: 0o400 });
  await writeFile(join(pylon.root, "nexus-secrets.sh"), "export NEXUS_ANTIGRAVITY_TOKEN='placeholder'\n");
  const db = Buffer.from("db");
  const handoff: WorkerHandoff = { ...claude, conversation: { harness: "antigravity", session: "a-1", files: [{ path: "conversations/a-1.db" }] }, session: "a-1" };

  const seeded = await apply(pylon.root, handoff, state.branch, [db.length], [db, pack]);
  assert.equal(seeded.code, 1, seeded.output);
  assert.match(seeded.output, /nexus handoff: the agent's login failed before anything here changed, so it cannot be asked where the session started: [^]*PermissionError[^]*antigravity-oauth-token\.nexus-tmp/);
  assert.doesNotMatch(seeded.output, /session\/list|did not say which folder/, "it never asks the agent");
  assert.deepEqual(await stateOf(pylon.repo), before);
  assert.ok(!existsSync(join(store, "conversations")), "no file of the conversation is written");
  assert.ok(!existsSync(join(pylon.root, "work/acme")), "and the handoff folder is not linked");
});

test("a granted Antigravity seed, whose shell has no secret of its own, signs the agent in from the pylon's secrets profile and gets its folder", async (t) => {
  const { laptop, state, pack, handoff: claude } = await handedOff(t);
  const pylon = await pylonCheckout(t, laptop.origin, state.branch, state.base);
  await writeFile(join(pylon.root, "nexus-secrets.sh"), "export NEXUS_ANTIGRAVITY_TOKEN='placeholder'\n");
  // Antigravity's own definition and login, with the stand-in as its agent, which lists sessions once agy's token file exists.
  const { antigravity } = harnesses;
  const known = withBuiltIns({ antigravity: { ...antigravity, worker: { driver: "acp", argv: [process.execPath, "fake-acp-agent.mjs"] }, conversation: { store: { path: ".fake-acp-agent" }, files: [{ path: "{id}.jsonl", snapshot: "lines" }], listsSignedIn: true } } });
  const main = join(pylon.root, "laptop/main");
  const conversation = Buffer.from(`${JSON.stringify({ cwd: main })}\n${JSON.stringify({ prompt: "remember lantern", reply: "ok", tools: [] })}\n`);
  const handoff: WorkerHandoff = { ...claude, conversation: { harness: "antigravity", session: "a-1", files: [{ path: "a-1.jsonl" }] }, session: "a-1" };

  const seeded = await apply(pylon.root, handoff, state.branch, [conversation.length], [conversation, pack], known, { NEXUS_ANTIGRAVITY_TOKEN: undefined, NEXUS_FAKE_ACP_SIGNED_OUT: join(pylon.root, ".gemini/antigravity-cli/antigravity-oauth-token") });
  assert.equal(seeded.code, 0, seeded.output);
  assert.deepEqual(await readdir(main), [], "the agent, signed in, lists the folder the session started in, which is made");
});

test("an Antigravity seed trusts its handoff folder beside the checkout, once however often it runs, and leaves a settings file that is not an object with a list as it is", async (t) => {
  const { laptop, state, pack, handoff: claude } = await handedOff(t);
  const pylon = await pylonCheckout(t, laptop.origin, state.branch, state.base);
  await writeFile(join(pylon.root, "nexus-secrets.sh"), "export NEXUS_ANTIGRAVITY_TOKEN='placeholder'\n");
  const { antigravity } = harnesses;
  const known = withBuiltIns({ antigravity: { ...antigravity, worker: { driver: "acp", argv: [process.execPath, "fake-acp-agent.mjs"] }, conversation: { store: { path: ".fake-acp-agent" }, files: [{ path: "{id}.jsonl", snapshot: "lines" }], listsSignedIn: true } } });
  const folder = join(pylon.root, "work/acme");
  const conversation = Buffer.from(`${JSON.stringify({ cwd: folder })}\n${JSON.stringify({ prompt: "remember lantern", reply: "ok", tools: [] })}\n`);
  const handoff: WorkerHandoff = { ...claude, conversation: { harness: "antigravity", session: "a-1", files: [{ path: "a-1.jsonl" }] }, session: "a-1" };
  const seed = () => apply(pylon.root, handoff, state.branch, [conversation.length], [conversation, pack], known, { NEXUS_FAKE_ACP_SIGNED_OUT: join(pylon.root, ".gemini/antigravity-cli/antigravity-oauth-token") });
  const settings = join(pylon.root, ".gemini/antigravity-cli/settings.json");

  for (const run of ["first", "second"]) {
    const seeded = await seed();
    assert.equal(seeded.code, 0, seeded.output);
    assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), { trustedWorkspaces: [checkoutDir, folder] }, `after the ${run} seed, the handoff folder is listed once, by its own path and not the checkout it links to`);
  }

  await writeFile(settings, "[]");
  const refused = await seed();
  assert.equal(refused.code, 1, refused.output);
  assert.match(refused.output, /agy: ~\/\.gemini\/antigravity-cli\/settings\.json is not a JSON object with a list of trustedWorkspaces, so it is left as it is/);
  assert.equal(await readFile(settings, "utf8"), "[]");
});

/** A laptop's Pi session `id`, started in `cwd`, as Pi writes one: its header, a prompt and its reply. */
const piSession = (id: string, cwd: string) => Buffer.from([
  { type: "session", version: 3, id, timestamp: "2026-12-06T21:39:43.101Z", cwd },
  { type: "message", id: "673dad4c", parentId: null, timestamp: "2026-12-06T21:39:43.171Z", message: { role: "user", content: [{ type: "text", text: "remember PLUM" }] } },
  { type: "message", id: "21b4d416", parentId: "673dad4c", timestamp: "2026-12-06T21:39:44.002Z", message: { role: "assistant", content: [{ type: "text", text: "ok" }], provider: "openai-codex", model: "gpt-6-astra", usage: { input: 9, output: 1, cacheRead: 0, cacheWrite: 0 }, stopReason: "stop" } },
].map((record) => `${JSON.stringify(record)}\n`).join(""));

type AcpUpdate = { sessionUpdate: string; content?: { text: string } };

/**
 * Pi's ACP adapter as the pylon's bridge runs it, in the checkout with `root` as its home, and the stand-in for Pi in
 * `bin` as `pi`. Answers a request's answer with the updates the adapter sent before it.
 */
function piAdapter(t: TestContext, root: string, bin: string) {
  const child = spawn(process.execPath, [onDisk[`${helpersDir}/nexus-pi-acp.mjs`]!], { cwd: onThisMachine([checkoutDir], root)[0]!, env: { HOME: root, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin` }, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => child.kill("SIGKILL"));
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  return async (method: string, params: object = {}): Promise<{ result?: any; error?: { message: string }; updates: AcpUpdate[] }> => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params })}\n`);
    const updates: AcpUpdate[] = [];
    for (;;) {
      const message = JSON.parse((await lines.next()).value as string);
      if (message.id === id) return { ...message, updates };
      if (message.method === "session/update") updates.push(message.params.update);
    }
  };
}

test("a Pi session the seed copies loads in Pi's adapter, which never saw it, once the folder it started in resolves through the link or is made", async (t) => {
  const { laptop, state, pack, handoff: claude } = await handedOff(t);
  const pylon = await pylonCheckout(t, laptop.origin, state.branch, state.base);
  const bin = await tempDir("nexus-handoff-pi-", t);
  await symlink(fileURLToPath(new URL("../test-support/fake-pi-rpc.mjs", import.meta.url)), join(bin, "pi"));
  t.after(async () => {
    const pids = join(pylon.root, "fake-pi.pids");
    for (const pid of existsSync(pids) ? (await readFile(pids, "utf8")).trim().split("\n") : []) try { process.kill(Number(pid), "SIGKILL"); } catch {}
  });

  // The session started in the handoff folder, which L4's link makes, and then in a folder outside it, which L5 makes.
  for (const [n, recorded] of [[1, join(pylon.root, "work/acme")], [2, join(pylon.root, "laptop/main")]] as const) {
    const id = `01a24d4c-697d-7000-8000-00000000000${n}`;
    const file = `agent/sessions/--${recorded.slice(1).replaceAll("/", "-")}--/2026-12-06T21-39-43-101Z_${id}.jsonl`;
    const conversation = piSession(id, recorded);
    const copied = join(pylon.root, ".pi", file);
    await mkdir(dirname(copied), { recursive: true });
    await writeFile(copied, conversation);

    const bare = piAdapter(t, pylon.root, bin);
    await bare("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const listed = (await bare("session/list")).result.sessions.filter((s: { sessionId: string }) => s.sessionId === id);
    assert.deepEqual(listed.map((s: { cwd: string }) => s.cwd), [recorded], "the adapter lists a file it never saw, with the folder Pi recorded");
    const refused = await bare("session/load", { sessionId: id, cwd: pylon.repo, mcpServers: [] });
    assert.match(refused.error?.message ?? "", new RegExp(`^pi exited with 1: Stored session working directory does not exist: ${recorded}$`), "a plain copy, with nothing at that folder, is refused");
    await rm(copied);

    const handoff: WorkerHandoff = { ...claude, conversation: { harness: "pi", session: id, files: [{ path: file }] }, session: id };
    assert.deepEqual(placesOf(handoff, withBuiltIns()), [`.pi/${file}`]);
    const applied = await apply(pylon.root, handoff, state.branch, [conversation.length], [conversation, pack]);
    assert.equal(applied.code, 0, applied.output);
    assert.deepEqual(await readFile(copied), conversation, "the seed puts the file at its path under Pi's store");
    assert.ok(existsSync(recorded), "the seed makes the folder the session started in resolve");

    const seeded = piAdapter(t, pylon.root, bin);
    await seeded("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const loaded = await seeded("session/load", { sessionId: id, cwd: pylon.repo, mcpServers: [] });
    assert.equal(loaded.result?.sessionId, id, JSON.stringify(loaded.error));
    assert.deepEqual(loaded.updates.map((u) => [u.sessionUpdate, u.content?.text]), [["user_message_chunk", "remember PLUM"], ["agent_message_chunk", "ok"]], "the load replays the laptop's turns");
    assert.equal((await seeded("session/prompt", { sessionId: id, prompt: [{ type: "text", text: "go on" }] })).result.stopReason, "end_turn");
    assert.equal((await readFile(copied, "utf8")).trim().split("\n").length, 5, "the next turn goes on in the copied file");
  }
});

test("a Codex session lands with its two provider fields naming the pylon's provider and every other byte as it was, and one Codex cannot resume here lands nothing and says why", async (t) => {
  const { laptop, state, pack, handoff: claude } = await handedOff(t);
  const pylon = await pylonCheckout(t, laptop.origin, state.branch, state.base);
  // Its own worker without session/list, so the script asks it nothing more and needs no codex-acp.
  const known = withBuiltIns({ codex: { ...harnesses.codex, worker: { driver: "acp", argv: [process.execPath, "fake-acp-agent.mjs"] } } });
  const id = "019d0f3a-7c2e-7b51-9a43-5e8f1c2d3b4a";
  const file = `sessions/2026/12/06/rollout-2026-12-06T22-36-01-${id}.jsonl`;
  const handoff: WorkerHandoff = { ...claude, conversation: { harness: "codex", session: id, files: [{ path: file }] }, session: id };
  const quoted = `"model_provider":"openai" and "model_provider_id":"openai", in naïve 東京 text`;
  const rollout = (provider: string, source = "cli") => Buffer.from([
    { timestamp: "2026-12-06T21:36:01.107Z", type: "session_meta", payload: { id, cwd: "/work/acme", originator: "codex_cli_rs", source, model_provider: provider, base_instructions: { text: quoted } } },
    { type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: { model: "gpt-5.5", model_provider_id: provider } } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: quoted }] } },
    { type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: { model: "gpt-5.5-mini", model_provider_id: provider } } },
    { type: "turn_context", payload: { cwd: "/work/acme", model: "gpt-5.5-mini" } },
  ].map((line) => `${JSON.stringify(line)}\n`).join(""));
  const seed = (bytes: Buffer) => apply(pylon.root, handoff, state.branch, [bytes.length], [bytes, pack], known, { NEXUS_FAKE_ACP_NO_LIST: "1" });
  const landed = join(pylon.root, ".codex", file);

  for (const refused of [rollout("openai", "exec"), Buffer.from(`${JSON.stringify({ type: "user", message: "hi" })}\n`), ...[`"model_provider": "openai"`, `"model_provider_id" :"openai"`].map((spaced) => Buffer.from(rollout("openai").toString().replace(spaced.replace(/ /g, ""), spaced)))]) {
    const seeded = await seed(refused);
    assert.equal(seeded.code, 66, seeded.output);
    assert.deepEqual(await filesOf(join(pylon.root, ".codex"), id), [], "a file Codex cannot resume here never lands, under any name");
    assert.equal(await pylon.git("rev-parse", "HEAD"), state.base, "and the checkout is as it was");
    assert.equal(seededBy(refused.length, seeded.output), null);
    assert.match(seeded.output, new RegExp(`^nexus handoff: ${landed} cannot land here: `));
  }
  assert.match((await seed(rollout("openai", "exec"))).output, /: `codex exec` made this session, and codex-acp, which runs a pylon's Codex, does not list such sessions, so it cannot resume there\. A session of Codex's interactive terminal moves\n$/);
  assert.match((await seed(Buffer.from("{\"type\":\"user\"}\n"))).output, /: its first line is not the session_meta of a Codex session that names its model_provider, so it cannot be pointed at this pylon's provider, nexus-chatgpt\n$/);

  const cut = await apply(pylon.root, handoff, state.branch, [rollout("openai").length], [rollout("openai"), pack.subarray(0, pack.length - 20)], known);
  assert.equal(cut.code, 65, cut.output);
  await mkdir(join(pylon.root, "work"), { recursive: true });
  await writeFile(join(pylon.root, "work/acme"), "here before\n");
  const taken = await seed(rollout("openai"));
  assert.equal(taken.code, 1, taken.output);
  assert.notEqual(await pylon.git("rev-parse", "HEAD"), state.base, "this one failed after the checkout changed");
  assert.deepEqual(await filesOf(join(pylon.root, ".codex"), id), [], "a seed that fails at a later step leaves no file of the session either");
  await rm(join(pylon.root, "work/acme"));

  const applied = await seed(rollout("openai"));
  assert.equal(applied.code, 0, applied.output);
  assert.deepEqual(await readFile(landed), rollout(codexProvider), "only the two fields that name the provider change");
  assert.deepEqual(await stateOf(pylon.repo), await stateOf(laptop.repo));
  const again = await seed(rollout("openai"));
  assert.equal(again.code, 0, again.output);
  assert.deepEqual(await readFile(landed), rollout(codexProvider), "a second seed gives the same file");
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
