import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setup } from "../test-support/cli-kit.ts";
import { alice, bob } from "../test-support/api-kit.ts";
import { tailnet } from "../test-support/people.ts";
import { peopleOf } from "../control/people.ts";
import { setupFiles } from "../setup-files.ts";

const people = peopleOf({ [tailnet.alice.UserProfile!.LoginName]: "admin", [tailnet.bob.UserProfile!.LoginName]: "engineer" });
const value = "alice-mcp-made-up-0000";
const put = async (home: string, path: string, content: string) => {
  await mkdir(dirname(join(home, path)), { recursive: true });
  await writeFile(join(home, path), content);
};

test("alice syncs her setup, sees each key left out and each secret named, and bob and an admin read only paths and sizes", async (t) => {
  const s = await setup(t, { people });
  s.callAs(alice);
  await put(s.home, ".claude/CLAUDE.md", "alice-wrote-this\n");
  await put(s.home, ".claude/settings.json", JSON.stringify({ model: "sonnet", hooks: { Stop: [] }, env: { MCP_TOKEN: value } }));
  await put(s.home, ".claude/.credentials.json", '{"claudeAiOauth": {"accessToken": "sk-ant-oat01-made-up"}}');

  const unmapped = await s.nexus(["setup", "sync"]);
  assert.equal(unmapped.code, 64, unmapped.stderr);
  assert.equal(unmapped.stdout, "Nothing was uploaded:\n  ~/.claude/settings.json: env.MCP_TOKEN holds what looks like a secret, and you have no secret MCP_TOKEN. Add it with nexus secret set MCP_TOKEN <host>... and sync again, or remove it from the file\n");
  assert.deepEqual((await s.json(["setup", "show"])).files, [], "nothing was stored");

  assert.equal((await s.nexus(["secret", "set", "MCP_TOKEN", "mcp.alice.example"], undefined, `${value}\n`)).code, 0);
  const synced = await s.nexus(["setup", "sync"]);
  assert.equal(synced.code, 0, synced.stderr);
  assert.match(synced.stdout, /^Synced\. A running pylon keeps the setup it started with\.\nThe setup of alice@example\.com, which each of their pylons gets from its start:\nPath +Bytes +Changed\n~\/\.claude\/CLAUDE\.md +17 +\S+\n~\/\.claude\/settings\.json +\d+ +\S+\nLeft out:\n  ~\/\.claude\/settings\.json hooks: the scripts its hooks run are not synced, and a hook that fails can stop every tool call\nReplaced by the name of your secret:\n  ~\/\.claude\/settings\.json env\.MCP_TOKEN: \$\{MCP_TOKEN\}\n$/);

  s.callAs(bob);
  assert.equal((await s.nexus(["setup", "show"])).stdout, "bob@example.com has no setup stored. Run nexus setup sync on their own machine\n");
  assert.equal((await s.nexus(["setup", "show", "alice@example.com"])).code, 3, "an engineer may not read another person's");
  s.callAs(alice);
  const shown = await s.json(["setup", "show", "alice@example.com"]);
  assert.deepEqual(shown.files.map((f: { path: string }) => f.path), [".claude/CLAUDE.md", ".claude/settings.json"]);
  assert.deepEqual(shown.leftOut.map((l: { key: string }) => l.key), ["hooks"]);
  for (const run of [unmapped, synced]) assert.ok(!`${run.stdout}${run.stderr}`.includes(value) && !`${run.stdout}${run.stderr}`.includes("sk-ant"), "no output holds a value");
});

test("setup sync reads the same files of the four built-in harnesses as before their definitions held the list, then Antigravity's first-run answers, and its help lists them", async (t) => {
  const before = [
    { path: ".claude/CLAUDE.md", what: "Claude Code's memory for every project" },
    { path: ".claude/settings.json", what: "Claude Code's settings, less the keys setupLeftOut names" },
    { path: ".claude/rules", what: "Claude Code's rules, each .md file under the folder", folder: true },
    { path: ".claude/commands", what: "Claude Code's custom slash commands, each .md file under the folder", folder: true },
    { path: ".codex/config.toml", what: "Codex's config" },
    { path: ".codex/AGENTS.md", what: "Codex's instructions for every project" },
  ];
  assert.deepEqual(setupFiles, [...before, { path: ".gemini/antigravity-cli/cache/onboarding.json", what: "Antigravity's answers to its first-run screens" }]);
  const s = await setup(t);
  const help = (await s.nexus(["setup", "sync", "--help"])).stdout;
  assert.ok(help.includes([
    "    It reads these files of your home and nothing else, so it never reads a credentials file:",
    "      ~/.claude/CLAUDE.md: Claude Code's memory for every project",
    "      ~/.claude/settings.json: Claude Code's settings, less the keys setupLeftOut names",
    "      ~/.claude/rules/**/*.md: Claude Code's rules, each .md file under the folder",
    "      ~/.claude/commands/**/*.md: Claude Code's custom slash commands, each .md file under the folder",
    "      ~/.codex/config.toml: Codex's config",
    "      ~/.codex/AGENTS.md: Codex's instructions for every project",
    "      ~/.gemini/antigravity-cli/cache/onboarding.json: Antigravity's answers to its first-run screens",
    "    On a shared install,",
  ].join("\n")), help);
});

test("setup sync's help lists every file it reads, and a solo install syncs files, bundles and --prompt-prefix under operator", async (t) => {
  const s = await setup(t);
  const help = (await s.nexus(["setup", "sync", "--help"])).stdout;
  for (const file of setupFiles) assert.ok(help.includes(`~/${file.path}`), file.path);
  assert.ok(help.includes("--prompt-prefix"), help);

  assert.equal((await s.nexus(["setup", "show"])).stdout, "operator has no setup stored. Run nexus setup sync on their own machine\n");
  await put(s.home, ".claude/CLAUDE.md", "solo\n");
  await put(s.home, ".claude/skills/teach/SKILL.md", "teach\n");
  await put(s.home, ".agents/skills/grill/SKILL.md", "grill\n");

  const synced = await s.nexus(["setup", "sync", "--prompt-prefix", "claude-code=/work-mode"]);
  assert.equal(synced.code, 0, synced.stderr);
  assert.match(synced.stdout, /The setup of operator, which each of their pylons gets from its start:\nFirst-prompt prefix of claude-code workers: \/work-mode\n/);
  assert.ok(synced.stdout.includes("~/.claude/CLAUDE.md"), synced.stdout);
  assert.ok(synced.stdout.includes("  skill teach\n  codex skill grill\n"), synced.stdout);
  assert.deepEqual((await s.json(["setup", "show"])).bundle.skills, { "claude-code": ["teach"], codex: ["grill"] });

  // Re-running setup sync without --prompt-prefix preserves the stored prefix.
  const resynced = await s.nexus(["setup", "sync"]);
  assert.equal(resynced.code, 0, resynced.stderr);
  assert.deepEqual((await s.json(["setup", "show"])).promptPrefix, { "claude-code": "/work-mode" });

  // Each harness takes its own prefix, and the ones given replace those stored. A prefix names its harness.
  assert.equal((await s.nexus(["setup", "sync", "--prompt-prefix", "pi=/plan", "--prompt-prefix", "codex=/go"])).code, 0);
  assert.deepEqual((await s.json(["setup", "show"])).promptPrefix, { pi: "/plan", codex: "/go" });
  const bare = await s.nexus(["setup", "sync", "--prompt-prefix", "/work-mode"]);
  assert.equal(bare.code, 64);
  assert.match(bare.stderr, /--prompt-prefix: expected HARNESS=PREFIX, such as claude-code=\/work-mode/);

  // Passing --prompt-prefix "" clears the prefix while keeping the rest of the setup.
  const cleared = await s.nexus(["setup", "sync", "--prompt-prefix", ""]);
  assert.equal(cleared.code, 0, cleared.stderr);
  const after = await s.json(["setup", "show"]);
  assert.equal("promptPrefix" in after, false);
  assert.deepEqual(after.files.map((f: { path: string }) => f.path), [".claude/CLAUDE.md"]);
});

test("alice's sync packs her plugins and skills into one bundle and prints its ID, the plugins that bring hooks, and each item left out by path, as show does", async (t) => {
  const s = await setup(t, { people });
  s.callAs(alice);
  const plugin = ".claude/plugins/cache/alice-tools/hello/1.0.0";
  await put(s.home, ".claude/plugins/installed_plugins.json", JSON.stringify({ version: 2, plugins: {
    "hello@alice-tools": [{ scope: "user", installPath: join(s.home, plugin), version: "1.0.0" }],
    "nexus@claude-mods": [{ scope: "user", installPath: join(s.home, ".claude/plugins/cache/claude-mods/nexus/1.0.0"), version: "1.0.0" }],
  } }));
  await put(s.home, ".claude/settings.json", JSON.stringify({ enabledPlugins: { "hello@alice-tools": true, "nexus@claude-mods": true } }));
  await put(s.home, `${plugin}/.claude-plugin/plugin.json`, '{"name": "hello"}\n');
  await put(s.home, `${plugin}/hooks/hooks.json`, '{"hooks": {"SessionStart": [{"hooks": [{"type": "command", "command": "${CLAUDE_PLUGIN_ROOT}/bin/hello"}]}]}}\n');
  await put(s.home, `${plugin}/bin/hello`, "#!/bin/sh\necho hello\n");
  await chmod(join(s.home, plugin, "bin/hello"), 0o755);
  await put(s.home, `${plugin}/.mcp.json`, '{"mcpServers": {"hello": {"command": "${CLAUDE_PLUGIN_ROOT}/bin/server"}}}\n');
  await writeFile(join(s.home, plugin, "bin/server"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0]));
  await put(s.home, ".claude/plugins/cache/claude-mods/nexus/1.0.0/README.md", "nexus\n");
  await put(s.home, ".claude/skills/teach/SKILL.md", "teach\n");
  await put(s.home, ".claude/commands/review.md", "review command\n");
  await put(s.home, ".agents/skills/grilling/SKILL.md", "grilling\n");

  const synced = await s.nexus(["setup", "sync"]);
  assert.equal(synced.code, 0, synced.stderr);
  assert.ok(synced.stdout.includes("~/.claude/commands/review.md"), synced.stdout);
  const bundle = /Plugins and skills, in bundle (bnd-[0-9a-f]{12}) of \d+ bytes gzipped:\n/.exec(synced.stdout);
  assert.ok(bundle !== null, synced.stdout);
  const listed = [
    "  claude plugin hello@alice-tools 1.0.0, brings hooks, which run beside Nexus's own; its manifest names bin/server, which was left out, so it may not work in a pylon",
    "  skill teach",
    "  codex skill grilling",
    "Left out of the bundle:",
    "  bin/server of claude plugin hello@alice-tools: it is not UTF-8 text, and a bundle carries text only",
    "  claude plugin nexus@claude-mods: recursive inside a pylon",
  ].join("\n");
  assert.ok(synced.stdout.includes(`${bundle[0]}${listed}\n`), synced.stdout);
  const shown = await s.nexus(["setup", "show"]);
  assert.ok(shown.stdout.includes(`${bundle[0]}${listed}\n`), shown.stdout);
  assert.equal((await s.json(["setup", "show"])).bundle.id, bundle[1]);

  await put(s.home, `${plugin}/.mcp.json`, JSON.stringify({ mcpServers: { hello: { env: { MCP_TOKEN: value } } } }));
  assert.equal((await s.nexus(["secret", "set", "MCP_TOKEN", "mcp.alice.example"], undefined, `${value}\n`)).code, 0);
  const refused = await s.nexus(["setup", "sync"]);
  assert.equal(refused.code, 64, refused.stderr);
  assert.equal(refused.stdout, `Nothing was uploaded:\n  ~/${plugin}/.mcp.json: mcpServers.hello.env.MCP_TOKEN holds what looks like a secret, and a plugin's or a skill's files carry none, not even one of yours. Remove it from the file\n`);
  assert.equal((await s.json(["setup", "show"])).bundle.id, bundle[1], "a refused sync keeps the bundle stored before");
  assert.ok(!refused.stdout.includes(value));
});

test("a skill is bundled until leaveOut in the CLI config names it, and then the sync and show list it as left out, with why", async (t) => {
  const s = await setup(t);
  await put(s.home, ".claude/skills/teach/SKILL.md", "teach\n");
  await put(s.home, ".claude/skills/anki-cards/SKILL.md", "anki\n");

  const bundled = await s.nexus(["setup", "sync"]);
  assert.equal(bundled.code, 0, bundled.stderr);
  assert.ok(bundled.stdout.includes("  skill anki-cards\n  skill teach\n"), bundled.stdout);
  assert.ok(!bundled.stdout.includes("Left out of the bundle:"), bundled.stdout);

  await put(s.home, ".config/nexus/cli.json", JSON.stringify({ leaveOut: [{ kind: "skill", name: "anki-cards", why: "Mac-only" }] }));
  const left = await s.nexus(["setup", "sync"]);
  assert.equal(left.code, 0, left.stderr);
  const listed = "  skill teach\nLeft out of the bundle:\n  skill anki-cards: Mac-only\n";
  assert.ok(left.stdout.includes(listed), left.stdout);
  assert.ok((await s.nexus(["setup", "show"])).stdout.includes(listed));
  assert.deepEqual((await s.json(["setup", "show"])).bundle.skills, { "claude-code": ["teach"] });
});
