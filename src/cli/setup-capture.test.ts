import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, lstat, mkdir, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tempDir } from "../test-support/kit.ts";
import { readBundle, readSetup, type SetupIo } from "./setup-capture.ts";
import { bundleIdOf } from "../setup-bundle.ts";
import { leaveOuts, type LeaveOut } from "../setup-rules.ts";

const withAnki: readonly LeaveOut[] = [...leaveOuts, { kind: "skill", name: "anki-cards", why: "Mac-only" }];

/** Every token file of Claude Code, Codex and Antigravity, mode 000, so a read of one fails, besides the call it records. */
const credentials = [".claude/.credentials.json", ".codex/auth.json", ".codex/.credentials.json", ".claude.json", ".gemini/antigravity-cli/antigravity-oauth-token"];

async function engineerHome(t: import("node:test").TestContext) {
  const home = await realpath(await tempDir("nexus-setup-home-", t));
  const put = async (path: string, content: string) => {
    await mkdir(dirname(join(home, path)), { recursive: true });
    await writeFile(join(home, path), content);
  };
  await put(".claude/CLAUDE.md", "alice-wrote-this\n");
  await put(".claude/settings.json", '{"model": "sonnet"}\n');
  await put(".claude/rules/style.md", "short sentences\n");
  await put(".claude/rules/deep/review.md", "review first\n");
  await put(".claude/rules/notes.txt", "not a rule\n");
  await put(".claude/commands/review.md", "review command\n");
  await put(".claude/commands/team/deploy.md", "deploy command\n");
  await put(".claude/commands/scratch.txt", "not a command\n");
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
    { path: ".claude/commands/review.md", content: "review command\n" },
    { path: ".claude/commands/team/deploy.md", content: "deploy command\n" },
    { path: ".claude/rules/deep/review.md", content: "review first\n" },
    { path: ".claude/rules/style.md", content: "short sentences\n" },
    { path: ".claude/settings.json", content: '{"model": "sonnet"}\n' },
    { path: ".codex/AGENTS.md", content: "codex rules\n" },
    { path: ".codex/config.toml", content: 'model = "gpt-6"\n' },
  ] });
  const opened = h.calls.filter((call) => call.startsWith("read ")).map((call) => call.slice("read ".length)).sort();
  assert.deepEqual(opened, [".claude/CLAUDE.md", ".claude/commands/review.md", ".claude/commands/team/deploy.md", ".claude/rules/deep/review.md", ".claude/rules/style.md", ".claude/settings.json", ".codex/AGENTS.md", ".codex/config.toml"]);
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

const pluginDir = ".claude/plugins/cache/alice-tools/hello/1.0.0";
const github = `ghp_${"a".repeat(36)}`;

/** A home with Claude Code's own record of two enabled plugins, one of them nexus's, one plugin turned off, and four skills. */
async function pluginHome(t: import("node:test").TestContext) {
  const engineer = await engineerHome(t);
  const { put } = engineer;
  const install = (id: string, path: string) => [{ scope: "user", installPath: join(engineer.home, path), version: "1.0.0", installedAt: "2026-11-01T00:00:00.000Z" }].map((i) => [id, [i]]);
  await put(".claude/plugins/installed_plugins.json", JSON.stringify({ version: 2, plugins: Object.fromEntries([
    ...install("hello@alice-tools", pluginDir), ...install("nexus@claude-mods", ".claude/plugins/cache/claude-mods/nexus/1.0.0"), ...install("off@alice-tools", ".claude/plugins/cache/alice-tools/off/1.0.0"),
  ]) }));
  await put(".claude/settings.json", JSON.stringify({ model: "sonnet", enabledPlugins: { "hello@alice-tools": true, "nexus@claude-mods": true, "off@alice-tools": false }, skillOverrides: { quiet: "off" } }));
  await put(`${pluginDir}/.claude-plugin/plugin.json`, '{"name": "hello"}\n');
  await put(`${pluginDir}/.mcp.json`, '{"mcpServers": {"hello": {"command": "${CLAUDE_PLUGIN_ROOT}/bin/server"}}}\n');
  await put(`${pluginDir}/hooks/hooks.json`, '{"hooks": {"SessionStart": [{"hooks": [{"type": "command", "command": "${CLAUDE_PLUGIN_ROOT}/bin/hello"}]}]}}\n');
  await put(`${pluginDir}/bin/hello`, "#!/bin/sh\necho hello\n");
  await chmod(join(engineer.home, pluginDir, "bin/hello"), 0o755);
  await writeFile(join(engineer.home, pluginDir, "bin/server"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 1]));
  await writeFile(join(engineer.home, pluginDir, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff]));
  await put(`${pluginDir}/.in_use`, "");
  await put(".claude/plugins/cache/claude-mods/nexus/1.0.0/README.md", "nexus\n");
  await put(".claude/plugins/cache/alice-tools/off/1.0.0/README.md", "off\n");
  for (const skill of ["teach", "anki-cards", "quiet"]) await put(`.claude/skills/${skill}/SKILL.md`, `${skill}\n`);
  await put(".claude/skills/teach/notes/one.md", "one\n");
  await put(".claude/skills/scratch/notes.md", "no SKILL.md, so no skill\n");
  return engineer;
}

test("the bundle holds the enabled plugins and the skills, and leaves out what the rules name, a skill turned off and each file that is not text, by path", async (t) => {
  const { home, io, calls } = await pluginHome(t);
  const packed = await readBundle(home, new Set(), withAnki, io);
  assert.equal(packed.kind, "packed", JSON.stringify(packed));
  if (packed.kind !== "packed") return;
  assert.deepEqual(packed.bundle.plugins, [{ id: "hello@alice-tools", version: "1.0.0" }]);
  assert.deepEqual(packed.bundle.skills, { "claude-code": ["teach"] });
  assert.deepEqual(packed.bundle.files.map((f) => [f.path, f.executable === true]), [
    ["plugins/alice-tools/hello/.claude-plugin/plugin.json", false],
    ["plugins/alice-tools/hello/.mcp.json", false],
    ["plugins/alice-tools/hello/bin/hello", true],
    ["plugins/alice-tools/hello/hooks/hooks.json", false],
    ["skills/claude-code/teach/SKILL.md", false],
    ["skills/claude-code/teach/notes/one.md", false],
  ]);
  assert.deepEqual(packed.leftOut, [
    { what: "claude plugin hello@alice-tools", path: "bin/server", why: "it is not UTF-8 text, and a bundle carries text only" },
    { what: "claude plugin hello@alice-tools", path: "logo.png", why: "it is not UTF-8 text, and a bundle carries text only" },
    { what: "claude plugin nexus@claude-mods", why: "recursive inside a pylon" },
    { what: "skill anki-cards", why: "Mac-only" },
    { what: "skill quiet", why: "skillOverrides turns it off" },
  ]);
  const opened = calls.filter((c) => c.startsWith("read ") || c.startsWith("list "));
  assert.ok(opened.every((c) => /^(?:(?:read|list) \.claude\/(plugins\/installed_plugins\.json|settings\.json|skills|plugins\/cache\/alice-tools\/hello\/|skills\/teach)|list \.(?:codex|agents)\/skills$)/.test(c)), opened.join("\n"));
});

test("Nexus's own leave-outs alone pack a skill a person's config would leave out", async (t) => {
  const { home, io } = await pluginHome(t);
  const packed = await readBundle(home, new Set(), leaveOuts, io);
  assert.equal(packed.kind, "packed", JSON.stringify(packed));
  if (packed.kind !== "packed") return;
  assert.deepEqual(packed.bundle.skills, { "claude-code": ["anki-cards", "teach"] });
  assert.ok(packed.bundle.files.some((f) => f.path === "skills/claude-code/anki-cards/SKILL.md"));
  assert.deepEqual(packed.leftOut.filter((l) => l.path === undefined), [
    { what: "claude plugin nexus@claude-mods", why: "recursive inside a pylon" },
    { what: "skill quiet", why: "skillOverrides turns it off" },
  ]);
});

test("the same setup gives the same bundle ID however its folders list their files", async (t) => {
  const { home, io } = await pluginHome(t);
  const first = await readBundle(home, new Set(), leaveOuts, io);
  const again = await readBundle(home, new Set(), leaveOuts, io);
  const reversed = await readBundle(home, new Set(), leaveOuts, { ...io, readdir: (async (path: string) => (await readdir(path)).reverse()) as SetupIo["readdir"] });
  assert.ok(first.kind === "packed" && again.kind === "packed" && reversed.kind === "packed");
  assert.equal(bundleIdOf(again.bundle), bundleIdOf(first.bundle));
  assert.equal(bundleIdOf(reversed.bundle), bundleIdOf(first.bundle));
  assert.deepEqual(reversed.bundle, first.bundle, "the bundle is canonical");
});

test("the reader reads in parallel, at most 32 calls at once, and answers the same however its calls finish", async (t) => {
  const { home, io, put } = await pluginHome(t);
  for (let i = 0; i < 40; i++) await put(`.claude/skills/teach/notes/n${i}.md`, `note ${i}\n`);
  for (let i = 0; i < 45; i++) await put(`.claude/rules/r${i}.md`, `rule ${i}\n`);
  await symlink(join(home, ".codex/history.jsonl"), join(home, ".claude/rules/history.md"));
  await writeFile(join(home, ".claude/rules/binary.md"), Buffer.from([0xff, 0xfe]));
  await put(`${pluginDir}/a.env`, "API_TOKEN=opaque-private-value-1\n");
  await put(".claude/skills/teach/notes/z.yaml", "password: opaque-private-value-2\n");
  const plainSetup = await readSetup(home, io);
  const plainBundle = await readBundle(home, new Set(), leaveOuts, io);
  assert.equal(plainSetup.kind === "refused" ? plainSetup.problems.length : 0, 3, JSON.stringify(plainSetup));
  assert.equal(plainBundle.kind === "refused" ? plainBundle.problems.length : 0, 2, JSON.stringify(plainBundle));

  let inFlight = 0;
  let most = 0;
  /** Each call of `io`, finished after a random wait, so calls end in an order unlike the one they began in. */
  const jittered = Object.fromEntries(Object.entries(io).map(([name, call]: [string, (...args: unknown[]) => Promise<unknown>]) => [name, async (...args: unknown[]) => {
    most = Math.max(most, ++inFlight);
    try {
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 3));
      return await call(...args);
    } finally {
      inFlight--;
    }
  }])) as unknown as SetupIo;
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(await readSetup(home, jittered), plainSetup);
    assert.deepEqual(await readBundle(home, new Set(), leaveOuts, jittered), plainBundle);
  }
  assert.ok(most > 1 && most <= 32, `${most} calls were in flight at once`);
});

test("a secret in a plugin's or skill's file refuses the bundle, naming the file and the key, even one under the name of the person's own secret", async (t) => {
  const { home, io, put } = await pluginHome(t);
  await put(`${pluginDir}/.mcp.json`, JSON.stringify({ mcpServers: { hello: { env: { MCP_TOKEN: "alice-mcp-made-up-0000", DOCS_API_KEY: "docs-made-up-0000" } } } }));
  await put(".claude/skills/teach/notes/one.md", `export GH=${github}\n`);
  const refused = await readBundle(home, new Set(["MCP_TOKEN"]), leaveOuts, io);
  assert.deepEqual(refused, { kind: "refused", problems: [
    `~/${pluginDir}/.mcp.json: mcpServers.hello.env.MCP_TOKEN holds what looks like a secret, and a plugin's or a skill's files carry none, not even one of yours. Remove it from the file`,
    `~/${pluginDir}/.mcp.json: mcpServers.hello.env.DOCS_API_KEY holds what looks like a secret, and a plugin's or a skill's files carry none, not even one of yours. Remove it from the file`,
    "~/.claude/skills/teach/notes/one.md: line 1 holds what looks like a secret under GH. Remove it from the file",
    "~/.claude/skills/teach/notes/one.md: line 1 holds what looks like a token. Remove it from the file",
  ] });
});

test("a skill whose SKILL.md is a link out of its folder is left out whole, since Claude Code loads no skill without one", async (t) => {
  const { home, io, put } = await pluginHome(t);
  await put(".claude/skills/outside/notes.md", "outside\n");
  await symlink(join(home, ".claude/CLAUDE.md"), join(home, ".claude/skills/outside/SKILL.md"));
  await put(".claude/CLAUDE.md", "mine\n");
  const packed = await readBundle(home, new Set(), withAnki, io);
  assert.equal(packed.kind, "packed", JSON.stringify(packed));
  if (packed.kind !== "packed") return;
  assert.deepEqual(packed.bundle.skills, { "claude-code": ["teach"] });
  assert.ok(!packed.bundle.files.some((f) => f.path.startsWith("skills/claude-code/outside/")));
  assert.deepEqual(packed.leftOut.filter((l) => l.what === "skill outside").map((l) => l.why).at(-1), "its SKILL.md was left out, and Claude Code loads no skill without one");
});

test("a value under a secret's key in a plugin's .env, YAML or shell file refuses the bundle however short, and the same line in its code does not", async (t) => {
  const { home, io, put } = await pluginHome(t);
  await put(`${pluginDir}/.env`, "API_TOKEN=opaque-private-value-123456\n");
  await put(`${pluginDir}/config.yaml`, "password: opaque-private-value-123456\n");
  await put(`${pluginDir}/bin/run.sh`, "SECRET=opaque-private-value-123456\n");
  await put(`${pluginDir}/lib/ask.ts`, "const token = crypto.randomUUID();\n");
  await put(`${pluginDir}/short.env`, "PASSWORD=hunter2\nAPI_TOKEN=${API_TOKEN}\n");
  await put(`${pluginDir}/pin.yaml`, "password: abc123\npin_secret: 1234\n");
  const refused = await readBundle(home, new Set(), leaveOuts, io);
  assert.deepEqual(refused.kind === "refused" ? refused.problems : refused, [
    `~/${pluginDir}/.env: line 1 holds what looks like a secret under API_TOKEN. Remove it from the file`,
    `~/${pluginDir}/bin/run.sh: line 1 holds what looks like a secret under SECRET. Remove it from the file`,
    `~/${pluginDir}/config.yaml: line 1 holds what looks like a secret under password. Remove it from the file`,
    `~/${pluginDir}/pin.yaml: line 1 holds what looks like a secret under password. Remove it from the file`,
    `~/${pluginDir}/pin.yaml: line 2 holds what looks like a secret under pin_secret. Remove it from the file`,
    `~/${pluginDir}/short.env: line 1 holds what looks like a secret under PASSWORD. Remove it from the file`,
  ]);
});

test("a link to a file inside its folder is followed, one to a folder or outside is left out, and one through a credentials file refuses the bundle", async (t) => {
  const { home, io, put } = await pluginHome(t);
  await symlink("hello", join(home, pluginDir, "bin/hi"));
  await symlink(join(home, ".claude/skills/teach/notes"), join(home, pluginDir, "notes"));
  await symlink(join(home, ".claude/CLAUDE.md"), join(home, pluginDir, "memory.md"));
  const packed = await readBundle(home, new Set(), leaveOuts, io);
  assert.equal(packed.kind, "packed", JSON.stringify(packed));
  if (packed.kind !== "packed") return;
  assert.deepEqual(packed.bundle.files.find((f) => f.path.endsWith("bin/hi")), { path: "plugins/alice-tools/hello/bin/hi", content: "#!/bin/sh\necho hello\n", executable: true });
  assert.deepEqual(packed.leftOut.filter((l) => l.path === "notes" || l.path === "memory.md").map((l) => l.why), [
    `it is a link to ${join(await realpath(home), ".claude/CLAUDE.md")}, outside the folder`,
    "it is a link to a folder, which a bundle does not follow",
  ]);
  await symlink(join(home, ".claude/.credentials.json"), join(home, pluginDir, "token.json"));
  await put(".claude/skills/linked/SKILL.md", "linked\n");
  const refused = await readBundle(home, new Set(), leaveOuts, io);
  assert.equal(refused.kind, "refused");
  assert.match(refused.kind === "refused" ? refused.problems.join("\n") : "", /token\.json is a link through .*\.credentials\.json, a credentials file/);
});

test("a plugin installed outside ~/.claude/plugins and a bundle over its limit are refused by name", async (t) => {
  const { home, io, put } = await pluginHome(t);
  const installed = JSON.parse(await readFile(join(home, ".claude/plugins/installed_plugins.json"), "utf8"));
  installed.plugins["hello@alice-tools"][0].installPath = join(home, "elsewhere/hello");
  await put("elsewhere/hello/README.md", "hello\n");
  await put(".claude/plugins/installed_plugins.json", JSON.stringify(installed));
  assert.deepEqual(await readBundle(home, new Set(), leaveOuts, io), { kind: "refused", problems: [`claude plugin hello@alice-tools: its installPath ${join(home, "elsewhere/hello")} is not a folder under ~/.claude/plugins, which is all nexus setup sync reads of a plugin`] });

  const big = await pluginHome(t);
  for (let i = 0; i < 5; i++) await big.put(`.claude/skills/teach/big-${i}.md`, "x".repeat(3_400_000));
  const over = await readBundle(big.home, new Set(), leaveOuts, big.io);
  assert.equal(over.kind, "refused");
  assert.match(over.kind === "refused" ? over.problems[0]! : "", /^the bundle is 170\d{5} bytes of files, over the 16777216 a bundle carries\. The largest files are ~\/\.claude\/skills\/teach\/big-/);
});

test("codex skills are packed from ~/.codex/skills and ~/.agents/skills, skipping .system, deduplicating with ~/.codex/skills first, and enforcing leave-out and secret rules", async (t) => {
  const { home, io, put } = await engineerHome(t);
  await put(".codex/skills/.system/skill-installer/SKILL.md", "system\n");
  await put(".codex/skills/shared/SKILL.md", "from codex\n");
  await put(".codex/skills/codex-only/SKILL.md", "codex only\n");
  await put(".codex/skills/codex-only/scripts/run.sh", "#!/bin/sh\necho ok\n");
  await chmod(join(home, ".codex/skills/codex-only/scripts/run.sh"), 0o755);
  await put(".agents/skills/shared/SKILL.md", "from agents\n");
  await put(".agents/skills/agents-only/SKILL.md", "agents only\n");
  await put(".agents/skills/anki-cards/SKILL.md", "mac only\n");
  await put(".agents/skills/not-a-skill/README.md", "no SKILL.md\n");

  const packed = await readBundle(home, new Set(), withAnki, io);
  assert.equal(packed.kind, "packed", JSON.stringify(packed));
  if (packed.kind !== "packed") return;
  assert.deepEqual(packed.bundle.plugins, []);
  assert.deepEqual(packed.bundle.skills, { codex: ["agents-only", "codex-only", "shared"] });
  assert.deepEqual(packed.bundle.files, [
    { path: "skills/codex/agents-only/SKILL.md", content: "agents only\n" },
    { path: "skills/codex/codex-only/SKILL.md", content: "codex only\n" },
    { path: "skills/codex/codex-only/scripts/run.sh", content: "#!/bin/sh\necho ok\n", executable: true },
    { path: "skills/codex/shared/SKILL.md", content: "from codex\n" },
  ]);
  assert.deepEqual(packed.leftOut, [{ what: "codex skill anki-cards", why: "Mac-only" }]);

  await put(".agents/skills/agents-only/notes.md", `export GH=${github}\n`);
  const refused = await readBundle(home, new Set(), withAnki, io);
  assert.equal(refused.kind, "refused");
  assert.match(refused.kind === "refused" ? refused.problems.join("\n") : "", /~\/\.agents\/skills\/agents-only\/notes\.md: line 1 holds what looks like a token/);
});

test("a Stow-managed skill directory whose SKILL.md and sibling files are symlinks into a single dotfiles folder packs cleanly while links outside it are still left out", async (t) => {
  const { home, io, put } = await engineerHome(t);
  await put("dotfiles/skills/stowed/SKILL.md", "stowed skill\n");
  await put("dotfiles/skills/stowed/notes/extra.md", "extra\n");
  await put("dotfiles/other/secret.md", "other\n");
  await mkdir(join(home, ".agents/skills/stowed/notes"), { recursive: true });
  await symlink(join(home, "dotfiles/skills/stowed/SKILL.md"), join(home, ".agents/skills/stowed/SKILL.md"));
  await symlink(join(home, "dotfiles/skills/stowed/notes/extra.md"), join(home, ".agents/skills/stowed/notes/extra.md"));
  await symlink(join(home, "dotfiles/other/secret.md"), join(home, ".agents/skills/stowed/escaped.md"));

  const packed = await readBundle(home, new Set(), leaveOuts, io);
  assert.equal(packed.kind, "packed", JSON.stringify(packed));
  if (packed.kind !== "packed") return;
  assert.deepEqual(packed.bundle.skills, { codex: ["stowed"] });
  assert.deepEqual(packed.bundle.files, [
    { path: "skills/codex/stowed/SKILL.md", content: "stowed skill\n" },
    { path: "skills/codex/stowed/notes/extra.md", content: "extra\n" },
  ]);
  assert.equal(packed.leftOut.length, 1);
  assert.equal(packed.leftOut[0]!.path, "escaped.md");
  assert.match(packed.leftOut[0]!.why, /outside the folder/);
});

test("antigravity-oauth-token is never read, and a symlink named for or pointing through it is refused in setup and bundle captures", async (t) => {
  const h = await pluginHome(t);
  await h.put(".gemini/antigravity-cli/cache/onboarding.json", '{"done": true}\n');
  const clean = await readSetup(h.home, h.io);
  assert.equal(clean.kind, "read", JSON.stringify(clean));
  if (clean.kind !== "read") return;
  assert.ok(clean.files.some((f) => f.path === ".gemini/antigravity-cli/cache/onboarding.json"));
  assert.ok(!h.calls.some((call) => call.includes("antigravity-oauth-token")), "antigravity-oauth-token is not touched");

  // A symlink named antigravity-oauth-token pointing outside ~/.gemini would otherwise bypass the agent-dir check.
  const elsewhere = join(h.home, ".local/share/antigravity/login.json");
  await h.put(".local/share/antigravity/login.json", '{"access_token": "made-up"}\n');
  await chmod(elsewhere, 0o000);
  await rm(join(h.home, ".gemini/antigravity-cli/antigravity-oauth-token"));
  await symlink(elsewhere, join(h.home, ".gemini/antigravity-cli/antigravity-oauth-token"));
  await symlink(join(h.home, ".gemini/antigravity-cli/antigravity-oauth-token"), join(h.home, ".claude/rules/agy-leak.md"));
  const refusedSetup = await readSetup(h.home, h.io);
  assert.deepEqual(refusedSetup, { kind: "refused", problems: [
    `~/.claude/rules/agy-leak.md is a link through ${join(h.home, ".gemini/antigravity-cli/antigravity-oauth-token")}, a credentials file, which nexus setup sync never reads`,
  ] });
  assert.ok(!h.calls.some((call) => call.startsWith("read ") && /antigravity-oauth-token|login\.json/.test(call)), "neither target was opened by readSetup");

  await symlink(join(h.home, ".gemini/antigravity-cli/antigravity-oauth-token"), join(h.home, pluginDir, "agy-token.json"));
  const refusedBundle = await readBundle(h.home, new Set(), leaveOuts, h.io);
  assert.equal(refusedBundle.kind, "refused");
  assert.match(refusedBundle.kind === "refused" ? refusedBundle.problems.join("\n") : "", /agy-token\.json is a link through .*antigravity-oauth-token, a credentials file/);
  assert.ok(!h.calls.some((call) => call.startsWith("read ") && /antigravity-oauth-token|login\.json/.test(call)), "neither target was opened by readBundle");
});
