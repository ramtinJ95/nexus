/**
 * A handoff's two ends on this machine, for its tests: a laptop checkout with every kind of change a handoff carries,
 * and a pylon's checkout made as a pylon's first boot makes it, where the control plane's own seed script runs.
 */
import type { TestContext } from "node:test";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { checkoutDir, home } from "../../images/pylon/nexus-contract.ts";
import type { HandoffConversation } from "../contract/handoff.ts";
import type { HarnessDefinition } from "../protocol/harnesses.ts";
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

/** A Claude Code session's part of a handoff, as `nexus handoff` names one that ran in /work/acme. */
export const claudeConversation = (session: string): HandoffConversation => ({ harness: "claude-code", session, files: [{ path: `projects/-work-acme/${session}.jsonl` }] });

/** A harness of the tests' own, as control.json defines one: an ACP worker whose session is a `lines` file and a `sqlite` file under `.notes`. */
export const notesHarness: HarnessDefinition = {
  label: "Notes", menu: { text: "New Notes", place: 9 }, activity: "herdr", signIn: null, setup: { files: [] }, shared: true, install: { kind: "none" },
  session: { command: "notes", flags: [], oneTerminal: false, prompt: false, sessionEnv: "NOTES_SESSION", markEnv: "NOTES_AGENT" }, worker: { driver: "acp", argv: ["notes", "acp"] },
  conversation: { store: { path: ".notes", env: "NOTES_HOME" }, files: [{ path: "log/*/{id}.jsonl", snapshot: "lines" }, { path: "db/{id}.db", snapshot: "sqlite" }] },
};

/** A guest command's argv with the pylon's home turned into `root`, so the control plane's script runs on a checkout here. */
export const onThisMachine = (argv: readonly string[], root: string): string[] => argv.map((arg) => arg.startsWith(`${home}/`) ? join(root, arg.slice(home.length + 1)) : arg);

/** Every file under `folder` whose name holds `id`, as a path under it, whatever the name: a seed's `.seed` file too. */
export async function filesOf(folder: string, id: string): Promise<string[]> {
  return existsSync(folder) ? (await readdir(folder, { recursive: true })).filter((path) => path.includes(id)).sort() : [];
}

/**
 * A handback's two ends: a pylon's checkout whose branch `feature` has every kind of change a handback carries, and an
 * untracked `node_modules` link out of the worktree, as an agent makes one, and a clean laptop clone of the same
 * origin on `main` with an ignored `node_modules/` of its own.
 */
export async function handbackEnds(t: TestContext) {
  const root = await tempDir("nexus-handback-", t);
  const [origin, repo] = [join(root, "origin.git"), join(root, "laptop")];
  await run("git", ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  const seed = join(root, "seed");
  await run("git", ["init", "--quiet", "--initial-branch=main", seed]);
  const seeded = gitIn(seed);
  await mkdir(join(seed, "src"));
  await Promise.all([["src/app.ts", "export const a = 1;\n"], ["staged.txt", "before\n"], ["gone.txt", "to delete\n"], [".gitignore", "node_modules/\n*.log\n"]].map(([path, text]) => writeFile(join(seed, path!), text!)));
  await seeded("add", "--all");
  await seeded("commit", "--quiet", "-m", "base");
  await seeded("push", "--quiet", origin, "main");
  const base = await seeded("rev-parse", "HEAD");
  await run("git", ["clone", "--quiet", origin, repo]);
  await mkdir(join(repo, "node_modules"));
  await writeFile(join(repo, "node_modules", "kept.txt"), "the laptop's own\n");
  const pylon = await pylonCheckout(t, origin, "main", base);
  const p = pylon.git;
  const write = (path: string, text: string) => writeFile(join(pylon.repo, path), text);
  await p("switch", "--quiet", "-c", "feature");
  await write("src/app.ts", "export const a = 2;\n");
  await p("commit", "--quiet", "-am", "unpushed");
  await write("staged.txt", "staged\n");
  await p("add", "staged.txt");
  await write("src/app.ts", "export const a = 3;\n");
  await rm(join(pylon.repo, "gone.txt"));
  await write("untracked.txt", "new\n");
  await write("debug.log", "ignored\n");
  await mkdir(join(pylon.root, "shared-modules"));
  await symlink(join(pylon.root, "shared-modules"), join(pylon.repo, "node_modules"));
  return { root, origin, base, laptop: { repo, git: gitIn(repo) }, pylon };
}

/** An exec route's line as the pylon runs it, with the pylon's home turned into `root`, so it reads a pylon checkout made here. */
export const onThisPylon = (line: string, root: string): string => line.replaceAll(`'${home}/`, `'${root}/`);
