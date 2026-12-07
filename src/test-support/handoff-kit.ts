/**
 * A handoff's two ends on this machine, for its tests: a laptop checkout with every kind of change a handoff carries,
 * and a pylon's checkout made as a pylon's first boot makes it, where the control plane's own seed script runs.
 */
import type { TestContext } from "node:test";
import { execFile } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { checkoutDir, home } from "../../images/pylon/nexus-contract.ts";
import { repoInitCommand } from "../backends/pylon-boot.ts";
import { tempDir } from "./kit.ts";

const run = promisify(execFile);
const identity = ["-c", "user.name=t", "-c", "user.email=t@t"];
export const gitIn = (repo: string) => async (...args: string[]): Promise<string> => (await run("git", ["-C", repo, ...identity, ...args])).stdout.trimEnd();

/**
 * A remote and a checkout of it on branch `feature`: one commit origin has, one it does not, and on top a staged
 * change, an unstaged change, a deletion, an untracked file and an ignored file.
 */
export async function laptopCheckout(t: TestContext) {
  const root = await tempDir("nexus-handoff-", t);
  const [origin, repo] = [join(root, "origin.git"), join(root, "laptop")];
  await run("git", ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  await run("git", ["init", "--quiet", "--initial-branch=main", repo]);
  const git = gitIn(repo);
  await git("remote", "add", "origin", origin);
  const write = (path: string, text: string) => writeFile(join(repo, path), text);
  await mkdir(join(repo, "src"));
  await Promise.all([write("src/app.ts", "export const a = 1;\n"), write("staged.txt", "before\n"), write("gone.txt", "to delete\n"), write(".gitignore", "*.log\n")]);
  await git("add", "--all");
  await git("commit", "--quiet", "-m", "base");
  await git("push", "--quiet", "origin", "main");
  await git("fetch", "--quiet", "origin");
  const base = await git("rev-parse", "HEAD");
  await git("switch", "--quiet", "-c", "feature");
  await write("src/app.ts", "export const a = 2;\n");
  await git("commit", "--quiet", "-am", "unpushed");
  await write("staged.txt", "staged\n");
  await git("add", "staged.txt");
  await write("src/app.ts", "export const a = 3;\n");
  await rm(join(repo, "gone.txt"));
  await write("untracked.txt", "new\n");
  await write("debug.log", "ignored\n");
  return { root, origin, repo, git, base, head: await git("rev-parse", "HEAD") };
}

/** A pylon's checkout of `origin` at `commit` on `branch`, as its first boot clones it, with one file its setup left behind. */
export async function pylonCheckout(t: TestContext, origin: string, branch: string, commit: string) {
  const root = await tempDir("nexus-handoff-pylon-", t);
  const repo = join(root, checkoutDir.slice(home.length + 1));
  await mkdir(join(repo, ".."), { recursive: true });
  await run("sh", ["-c", repoInitCommand({ kind: "clone", url: origin, checkout: { branch, commit } }, repo)]);
  await writeFile(join(repo, "setup-left-this.txt"), "made by setup\n");
  return { root, repo, git: gitIn(repo) };
}

/** A guest command's argv with the pylon's home turned into `root`, so the control plane's script runs on a checkout here. */
export const onThisMachine = (argv: readonly string[], root: string): string[] => argv.map((arg) => arg.startsWith(`${home}/`) ? join(root, arg.slice(home.length + 1)) : arg);
