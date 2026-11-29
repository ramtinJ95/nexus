import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, lstat, mkdir, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tempDir } from "../test-support/kit.ts";
import { readSetup, type SetupIo } from "./setup-capture.ts";

/** Every token file of Claude Code and Codex, mode 000, so a read of one fails, besides the call it records. */
const credentials = [".claude/.credentials.json", ".codex/auth.json", ".codex/.credentials.json", ".claude.json"];

async function engineerHome(t: import("node:test").TestContext) {
  const home = await tempDir("nexus-setup-home-", t);
  const put = async (path: string, content: string) => {
    await mkdir(dirname(join(home, path)), { recursive: true });
    await writeFile(join(home, path), content);
  };
  await put(".claude/CLAUDE.md", "alice-wrote-this\n");
  await put(".claude/settings.json", '{"model": "sonnet"}\n');
  await put(".claude/rules/style.md", "short sentences\n");
  await put(".claude/rules/deep/review.md", "review first\n");
  await put(".claude/rules/notes.txt", "not a rule\n");
  await put(".codex/config.toml", 'model = "gpt-6"\n');
  await put(".codex/AGENTS.md", "codex rules\n");
  for (const path of [".claude/history.jsonl", ".claude/projects/p/s.jsonl", ".codex/history.jsonl", ".claude/settings.local.json"]) await put(path, "{}\n");
  for (const path of credentials) {
    await put(path, '{"token": "sk-ant-oat01-made-up"}\n');
    await chmod(join(home, path), 0o000);
  }
  /** The reader's calls, by path under the home. */
  const calls: string[] = [];
  const at = (path: string) => path.startsWith(home) ? path.slice(home.length + 1) : path;
  const io: SetupIo = {
    readFile: (path) => { calls.push(`read ${at(path)}`); return readFile(path); },
    readdir: ((path: string) => { calls.push(`list ${at(path)}`); return readdir(path); }) as SetupIo["readdir"],
    lstat: ((path: string) => { calls.push(`lstat ${at(path)}`); return lstat(path); }) as SetupIo["lstat"],
    stat: ((path: string) => { calls.push(`stat ${at(path)}`); return stat(path); }) as SetupIo["stat"],
    realpath: ((path: string) => { calls.push(`realpath ${at(path)}`); return realpath(path); }) as SetupIo["realpath"],
    readlink: ((path: string) => { calls.push(`readlink ${at(path)}`); return readlink(path); }) as SetupIo["readlink"],
  };
  return { home, put, calls, io };
}

test("the capture reads only the listed files, and never touches a credentials file", async (t) => {
  const h = await engineerHome(t);
  const read = await readSetup(h.home, h.io);
  assert.deepEqual(read, { kind: "read", files: [
    { path: ".claude/CLAUDE.md", content: "alice-wrote-this\n" },
    { path: ".claude/rules/deep/review.md", content: "review first\n" },
    { path: ".claude/rules/style.md", content: "short sentences\n" },
    { path: ".claude/settings.json", content: '{"model": "sonnet"}\n' },
    { path: ".codex/AGENTS.md", content: "codex rules\n" },
    { path: ".codex/config.toml", content: 'model = "gpt-6"\n' },
  ] });
  const opened = h.calls.filter((call) => call.startsWith("read ")).map((call) => call.slice("read ".length)).sort();
  assert.deepEqual(opened, [".claude/CLAUDE.md", ".claude/rules/deep/review.md", ".claude/rules/style.md", ".claude/settings.json", ".codex/AGENTS.md", ".codex/config.toml"]);
  for (const path of credentials) assert.ok(!h.calls.some((call) => call.endsWith(` ${path}`)), `nothing asked about ${path}`);
});

test("a listed file that is a link to a credentials file is refused by the link, without opening it", async (t) => {
  const h = await engineerHome(t);
  await symlink(join(h.home, ".claude/.credentials.json"), join(h.home, ".claude/rules/leak.md"));
  const read = await readSetup(h.home, h.io);
  assert.deepEqual(read, { kind: "refused", problems: [`~/.claude/rules/leak.md is a link through ${join(h.home, ".claude/.credentials.json")}, a credentials file, which nexus setup sync never reads`] });
  assert.ok(!h.calls.includes("read .claude/.credentials.json"));
});

test("a link through a credentials file, or to a file of ~/.codex the list does not name, is refused whatever its last target is called", async (t) => {
  const h = await engineerHome(t);
  const elsewhere = join(h.home, ".local/share/codex/login.json");
  await h.put(".local/share/codex/login.json", '{"tokens": "made-up"}\n');
  await chmod(elsewhere, 0o000);
  await rm(join(h.home, ".codex/auth.json"));
  await symlink(elsewhere, join(h.home, ".codex/auth.json"));
  await symlink(join(h.home, ".codex/auth.json"), join(h.home, ".claude/rules/leak.md"));
  await symlink(join(h.home, ".codex/history.jsonl"), join(h.home, ".claude/rules/history.md"));
  const read = await readSetup(h.home, h.io);
  assert.deepEqual(read, { kind: "refused", problems: [
    `~/.claude/rules/history.md is a link to ${join(await realpath(h.home), ".codex/history.jsonl")}, which is not on the list nexus setup sync reads`,
    `~/.claude/rules/leak.md is a link through ${join(h.home, ".codex/auth.json")}, a credentials file, which nexus setup sync never reads`,
  ] });
  assert.ok(!h.calls.some((call) => call.startsWith("read ") && /login\.json|auth\.json|history/.test(call)), "neither target was opened");
});

test("a relative link under a folder that is itself a link, through a linked folder and up, is read from where the file system points", async (t) => {
  const h = await engineerHome(t);
  await h.put("dotfiles/claude/rules/shared.md", "from the dotfiles\n");
  await h.put("dotfiles/agents/review.md", "review from the dotfiles\n");
  await mkdir(join(h.home, "vault/subdir"), { recursive: true });
  await symlink(join(h.home, "vault/subdir"), join(h.home, "dotfiles/claude/rules/jump"));
  await h.put("vault/agents/review.md", "review from the vault\n");
  await symlink("jump/../agents/review.md", join(h.home, "dotfiles/claude/rules/review.md"));
  await rm(join(h.home, ".claude/rules"), { recursive: true });
  await symlink(join(h.home, "dotfiles/claude/rules"), join(h.home, ".claude/rules"));
  const read = await readSetup(h.home, h.io);
  assert.equal(read.kind, "read", JSON.stringify(read));
  assert.deepEqual(read.kind === "read" ? read.files.filter((f) => f.path.startsWith(".claude/rules/")) : [], [
    { path: ".claude/rules/review.md", content: "review from the vault\n" },
    { path: ".claude/rules/shared.md", content: "from the dotfiles\n" },
  ]);
});

test("a file over the overlay's 1 MiB limit is refused by name, and nothing is read from it", async (t) => {
  const h = await engineerHome(t);
  await h.put(".codex/AGENTS.md", "x".repeat((1 << 20) + 1));
  const read = await readSetup(h.home, h.io);
  assert.deepEqual(read, { kind: "refused", problems: ["~/.codex/AGENTS.md is 1048577 bytes, over the 1048576-byte limit of a file a pylon is given"] });
  assert.ok(!h.calls.includes("read .codex/AGENTS.md"));
});

test("a home with none of the listed files has nothing to sync", async (t) => {
  assert.deepEqual(await readSetup(await tempDir("nexus-setup-empty-", t)), { kind: "read", files: [] });
});
