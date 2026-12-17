/**
 * The git half of `nexus handoff`: a checkout's exact state as objects a pylon can be given, read without changing
 * the checkout. Its index is copied and its new objects are written to a folder of the caller's, which borrows the
 * repository's own objects, so the checkout's index, working tree and object store are as they were.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, stat, utimes } from "node:fs/promises";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import { UsageError } from "./errors.ts";

const run = promisify(execFile);

/**
 * A checkout's state as a handoff carries it. `base` is the commit the thread's pylon clones at: the nearest one in
 * `head`'s history that origin has, as the checkout last fetched it. `index` and `worktree` are trees: what is staged,
 * and the working tree with its untracked files that are not ignored. `ahead` counts the commits from `base` to `head`.
 */
export interface CheckoutState { top: string; branch: string; head: string; base: string; ahead: number; index: string; worktree: string }

/** This machine's name as a handoff's `from.host` and a handback's `to.host` give it. */
export const thisHost = (): string => hostname().replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 255) || "unknown";

/** What git leaves in its folder while an operation waits to be finished, and how to end each. */
export const unfinished: readonly (readonly [file: string, what: string, abort: string])[] = [
  ["MERGE_HEAD", "merge", "git merge --abort"], ["rebase-merge", "rebase", "git rebase --abort"], ["rebase-apply", "rebase", "git rebase --abort"],
  ["CHERRY_PICK_HEAD", "cherry-pick", "git cherry-pick --abort"], ["REVERT_HEAD", "revert", "git revert --abort"], ["BISECT_LOG", "bisect", "git bisect reset"],
];

export async function git(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return (await run("git", args, { cwd, maxBuffer: 64 << 20, ...env === undefined ? {} : { env } })).stdout.trim();
}
/** What git printed, or `otherwise` when it exited with an error, as `rev-parse --verify` does for a missing ref. */
export const gitOr = <T>(cwd: string, args: readonly string[], otherwise: T) => git(cwd, args).catch((err: unknown) => {
  if (typeof (err as { code?: unknown }).code === "number") return otherwise;
  throw err;
});

/** How a refusal of a checkout names the command that refused it, so `nexus handoff` and `nexus handback` share them. */
const verbs = {
  handoff: { run: "Run nexus handoff in the repository the work is in", does: "a handoff carries only a settled checkout", again: "hand off again" },
  handback: { run: "Run nexus handback in a checkout of the repository the work goes to", does: "a handback lands only in a settled checkout", again: "hand back again" },
} as const;

/** The top folder of the checkout `cwd` is in, refused when it is not in one, or when an operation waits to be finished there. */
export async function settledTop(cwd: string, verb: keyof typeof verbs): Promise<string> {
  const words = verbs[verb];
  const top = await gitOr(cwd, ["rev-parse", "--show-toplevel"], null);
  if (top === null || top === "") throw new UsageError(`${cwd} is not in a git checkout. ${words.run}`);
  const paths = (await git(top, ["rev-parse", ...unfinished.flatMap(([file]) => ["--git-path", file])])).split("\n");
  const waiting = unfinished.find((_, i) => existsSync(resolve(top, paths[i]!)));
  if (waiting !== undefined) throw new UsageError(`a ${waiting[1]} is in progress in ${top}, and ${words.does}. Finish it, or end it with ${waiting[2]}, then ${words.again}`);
  return top;
}

/**
 * The checkout `cwd` is in, refused with what to do about it when a handoff cannot carry it: not a checkout, an
 * operation in progress, a detached or unborn `HEAD`, no origin, or no commit of its history on origin.
 */
export async function checkoutOf(cwd: string): Promise<Omit<CheckoutState, "index" | "worktree">> {
  const top = await settledTop(cwd, "handoff");
  const head = await gitOr(top, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], null);
  if (head === null) throw new UsageError(`${top} has no commit yet, so there is nothing to hand off`);
  const branch = await gitOr(top, ["symbolic-ref", "--quiet", "--short", "HEAD"], null);
  if (branch === null) throw new UsageError(`HEAD is detached in ${top}, and the pylon continues on a branch. Name one with git switch -c <branch>, then hand off again`);
  if (await gitOr(top, ["remote", "get-url", "origin"], null) === null) throw new UsageError(`${top} has no origin remote, and a handoff starts from a commit its project's remote has. A scratch project's work cannot be handed off yet`);
  const listed = (await git(top, ["rev-list", "--boundary", head, "--not", "--remotes=origin"])).split("\n").filter((line) => line !== "");
  const onOrigin = listed.filter((line) => line.startsWith("-")).map((line) => line.slice(1));
  if (listed.length > 0 && onOrigin.length === 0) {
    throw new UsageError(`no commit in ${branch}'s history is on origin, as this checkout last fetched it, so the pylon has nothing to clone. Push the branch it started from, or run git fetch origin, then hand off again`);
  }
  const ahead = (commit: string) => git(top, ["rev-list", "--count", head, `^${commit}`]).then(Number);
  // A history that merged several of origin's branches has one boundary for each, and the nearest leaves the least to send.
  const nearest = (await Promise.all(onOrigin.map(async (commit) => ({ commit, ahead: await ahead(commit) })))).sort((a, b) => a.ahead - b.ahead)[0];
  return { top, branch, head, base: nearest?.commit ?? head, ahead: nearest?.ahead ?? 0 };
}

/** The environment of a git that reads the checkout's objects and writes its index and new objects under `scratch`. */
async function scratchEnv(top: string, scratch: string): Promise<NodeJS.ProcessEnv> {
  const [objects, index] = (await git(top, ["rev-parse", "--git-path", "objects", "--git-path", "index"])).split("\n").map((path) => resolve(top, path));
  await mkdir(join(scratch, "objects"), { recursive: true });
  // A checkout with nothing staged yet has no index file, and git reads a missing one as empty.
  const copied = await stat(index!).then(async (was) => {
    await copyFile(index!, join(scratch, "index"));
    return was;
  }, (err: NodeJS.ErrnoException) => { if (err.code !== "ENOENT") throw err; return null; });
  // git compares by content each file changed no earlier than its index was written, since its size and times may
  // not show the change. A copy written now would be newer than every file, so it keeps the index's own time.
  if (copied !== null) await utimes(join(scratch, "index"), copied.atime, new Date(Math.floor(copied.mtimeMs / 1000) * 1000));
  return { ...process.env, GIT_INDEX_FILE: join(scratch, "index"), GIT_OBJECT_DIRECTORY: join(scratch, "objects"), GIT_ALTERNATE_OBJECT_DIRECTORIES: objects };
}

async function treesIn(top: string, env: NodeJS.ProcessEnv, verb: keyof typeof verbs): Promise<Pick<CheckoutState, "index" | "worktree">> {
  const tree = () => git(top, ["write-tree"], env);
  const index = await tree().catch((err: Error) => {
    throw new UsageError(`git could not write the index of ${top} as a tree, as when it holds unmerged paths. Resolve them (git status lists them), then ${verbs[verb].again}.\n${err.message.trim()}`);
  });
  await git(top, ["add", "--all"], env);
  return { index, worktree: await tree() };
}

/** The trees of the index and the working tree of the checkout at `top`, as a handoff carries them. `scratch` is an empty folder of the caller's, removed by it. */
export async function treesOf(top: string, scratch: string, verb: keyof typeof verbs): Promise<Pick<CheckoutState, "index" | "worktree">> {
  return await treesIn(top, await scratchEnv(top, scratch), verb);
}

/**
 * The trees of the checkout's index and working tree, and a pack of everything `head` and they hold that `base` does
 * not reach, which the pylon's clone of `base` lacks. `scratch` is an empty folder of the caller's, removed by it.
 */
export async function snapshot(checkout: Omit<CheckoutState, "index" | "worktree">, scratch: string): Promise<{ state: CheckoutState; pack(): { bytes: Readable; done: Promise<void> } }> {
  const { top, head, base } = checkout;
  const env = await scratchEnv(top, scratch);
  const { index, worktree } = await treesIn(top, env, "handoff");
  return {
    state: { ...checkout, index, worktree },
    pack() {
      const child = spawn("git", ["pack-objects", "--revs", "--stdout", "-q"], { cwd: top, env, stdio: ["pipe", "pipe", "pipe"] });
      let said = "";
      child.stderr.setEncoding("utf8").on("data", (text: string) => { said = (said + text).slice(-4096); });
      child.stdin.end(`${head}\n${index}\n${worktree}\n^${base}\n`);
      const done = new Promise<void>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`git pack-objects ${code === null ? "was killed" : `exited ${code}`}: ${said.trim()}`)));
      });
      done.catch(() => undefined);
      return { bytes: child.stdout, done };
    },
  };
}
