import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { tempDir } from "../test-support/kit.ts";
import { hookFailsBoot } from "../guest-contract.ts";
import type { OwnerSetup } from "../protocol/spawn.ts";
import { bundleParts, guideImport, ownerSetupHook, ownerSetupKeep } from "./owner-setup.ts";
import { bundleIdOf, canonicalBundle } from "../setup-bundle.ts";
import { bundleIdFrom } from "../foundation/ids.ts";
import { canonicalSha256 } from "../foundation/canonical-sha256.ts";
import type { SetupBundle } from "../contract/setup.ts";
import { bootHooks } from "./pylon-boot.ts";
import { claudeGrants, githubTokenGrant, ownerGrants } from "../protocol/secret-grants.ts";
import { home as pylonHomeDir, ownSetupDir } from "../../images/pylon/nexus-contract.ts";

const imageSettings = { hooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: "/usr/local/bin/nexus-claude-hook session.turn-ended" }] }] }, enabledPlugins: { "shepherdr@pstack": true }, theme: "dark", model: "opus" };
const setup: OwnerSetup = {
  person: "alice@example.com",
  files: [
    { path: ".claude/settings.json", content: JSON.stringify({ model: "sonnet", env: { MCP_TOKEN: "${MCP_TOKEN}", WHERE: "${HOME}" } }) },
    { path: ".claude/CLAUDE.md", content: "alice-wrote-this\n" },
    { path: ".claude/rules/style.md", content: "short sentences\n" },
    { path: ".codex/config.toml", content: 'model = "gpt-6"\n' },
  ],
};

async function pylonHome(t: import("node:test").TestContext, files = setup.files) {
  const dir = await tempDir("nexus-owner-setup-", t);
  const [home, own] = [join(dir, "home"), join(dir, "own")];
  await mkdir(join(home, ".claude"), { recursive: true });
  await writeFile(join(home, ".claude/settings.json"), `${JSON.stringify(imageSettings, null, 2)}\n`);
  await writeFile(join(home, ".claude/CLAUDE.md"), `${guideImport}\n`);
  for (const file of files) {
    await mkdir(dirname(join(own, "files", file.path)), { recursive: true });
    await writeFile(join(own, "files", file.path), file.content);
  }
  /** A boot's hooks in their order: the keep, then `dotfiles`, a stand-in for the layer's install, then the apply. */
  const boot = (env: Record<string, string> = { MCP_TOKEN: "placeholder-0001" }, owner = setup, dotfiles = "true") => {
    const hooks = [ownerSetupKeep({ home, own }), dotfiles, ownerSetupHook(owner, ["MCP_TOKEN"], { home, own })];
    const run = spawnSync("sh", ["-c", hooks.join("\n")], { env: { PATH: process.env.PATH!, ...env }, encoding: "utf8" });
    return { code: run.status, out: run.stdout.trim() };
  };
  const read = (path: string) => readFile(join(home, path), "utf8");
  return { home, own, boot, read };
}

test("every boot builds the owner's files from what was staged and the image's own settings, so a second boot gives the same files", async (t) => {
  const pylon = await pylonHome(t);
  const first = pylon.boot();
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /^own setup: kept the image's Claude Code settings and plugin records\nown setup: applied 4 files of alice@example\.com in \d+ ms$/);
  const after = await Promise.all(setup.files.map((f) => pylon.read(f.path)));
  // A dotfiles layer's install between boots rewrites settings.json, and the next boot still merges from the image's copy.
  await writeFile(join(pylon.home, ".claude/settings.json"), `${JSON.stringify({ hooks: {}, model: "haiku" })}\n`);
  assert.equal(pylon.boot().code, 0);
  assert.deepEqual(await Promise.all(setup.files.map((f) => pylon.read(f.path))), after, "the second boot's files are the first's");

  const settings = JSON.parse(after[0]!);
  assert.deepEqual(settings.hooks, imageSettings.hooks, "Nexus's own hooks stay");
  assert.deepEqual(settings.enabledPlugins, imageSettings.enabledPlugins, "the image's plugins stay");
  assert.equal(settings.theme, "dark", "an image key the owner did not set stays");
  assert.equal(settings.model, "sonnet", "the owner's key goes over the image's");
  assert.deepEqual(settings.env, { MCP_TOKEN: "placeholder-0001", WHERE: "${HOME}" }, "only the owner's own secret is filled, with this boot's placeholder");
  assert.equal(after[1], `${guideImport}\n\nalice-wrote-this\n`, "CLAUDE.md is the owner's text with the pylon guide's import kept");
  assert.equal(after[2], "short sentences\n");
  assert.equal(after[3], 'model = "gpt-6"\n');

  assert.equal(pylon.boot({ MCP_TOKEN: "placeholder-0002" }).code, 0);
  assert.equal(JSON.parse(await pylon.read(".claude/settings.json")).env.MCP_TOKEN, "placeholder-0002", "a later boot fills its own placeholder");
});

test("a dotfiles install that replaces settings.json on the first boot leaves the image's own as the base, hooks and all", async (t) => {
  const pylon = await pylonHome(t);
  const install = `printf '{"hooks": {}, "model": "haiku", "theme": "light"}\\n' > ${pylon.home}/.claude/settings.json`;
  assert.equal(pylon.boot(undefined, setup, install).code, 0);
  const settings = JSON.parse(await pylon.read(".claude/settings.json"));
  assert.deepEqual(settings.hooks, imageSettings.hooks, "Nexus's own hooks, which the install dropped, are back");
  assert.equal(settings.theme, "dark", "the image's value, kept before the install");
  assert.equal(settings.model, "sonnet");
  assert.equal(JSON.parse(await readFile(join(pylon.own, "image/settings.json"), "utf8")).theme, "dark");
});

test("a file the hook cannot apply fails the boot with a line that names the file and the owner", async (t) => {
  const pylon = await pylonHome(t);
  const missing = pylon.boot({});
  assert.equal(missing.code, hookFailsBoot);
  assert.equal(missing.out.split("\n").at(-1), "own setup: ~/.claude/settings.json of alice@example.com could not be applied: this boot has no placeholder for its secret MCP_TOKEN");
  const unstaged = pylon.boot({ MCP_TOKEN: "p" }, { ...setup, files: [...setup.files, { path: ".codex/AGENTS.md", content: "x" }] });
  assert.equal(unstaged.code, hookFailsBoot);
  assert.equal(unstaged.out.split("\n").at(-1), "own setup: ~/.codex/AGENTS.md of alice@example.com could not be applied: the overlay did not stage it (ENOENT)");

  const broken = await pylonHome(t, [{ path: ".claude/settings.json", content: "[]" }]);
  const refused = broken.boot({}, { ...setup, files: [{ path: ".claude/settings.json", content: "[]" }] });
  assert.equal(refused.code, hookFailsBoot);
  assert.equal(refused.out.split("\n").at(-1), "own setup: ~/.claude/settings.json of alice@example.com could not be applied: the synced file is not a JSON object");
});

test("a boot applies the owner's files right after the dotfiles pull and before the agents' logins, and a boot with none has no such hook", () => {
  const network = { allowedHosts: [], secrets: [ownerGrants.claude, ownerGrants.github, { name: "MCP_TOKEN", hosts: ["mcp.example.com"], owner: true as const }] };
  const hooks = bootHooks({ network, ownerSetup: setup });
  assert.match(hooks[0]!, /own setup: kept the image/, "the image's settings are kept before the dotfiles' install");
  assert.match(hooks[1]!, /dotfiles:/);
  assert.match(hooks[2]!, /own setup: applied/);
  assert.match(hooks[2]!, /"secrets":\["MCP_TOKEN"\]/, "only the owner's own secrets, not their logins, fill a file");
  assert.ok(!hooks[2]!.includes("alice-wrote-this"), "the hook names the files, and the overlay carries their content");
  assert.ok(hooks.slice(3).every((hook) => !hook.includes("own setup")));
  assert.ok(!bootHooks({ network, ownerSetup: { ...setup, files: setup.files.filter((f) => f.path !== ".claude/settings.json") } })[0]!.includes("own setup"), "no copy is kept for a setup without settings");
  assert.ok(bootHooks({ network }).every((hook) => !hook.includes("own setup")));
});

const pluginHooks = { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/bin/hello" }] }] } };
const bundle: SetupBundle = canonicalBundle({
  plugins: [{ id: "hello@alice-tools", version: "1.0.0" }, { id: "mine@claude-mods", version: "2.0.0" }],
  skills: { "claude-code": ["quiz", "teach"] },
  files: [
    { path: "plugins/alice-tools/hello/.claude-plugin/plugin.json", content: '{"name": "hello"}\n' },
    { path: "plugins/alice-tools/hello/hooks/hooks.json", content: `${JSON.stringify(pluginHooks)}\n` },
    { path: "plugins/alice-tools/hello/bin/hello", content: "#!/bin/sh\necho hello\n", executable: true },
    { path: "plugins/claude-mods/mine/.claude-plugin/plugin.json", content: '{"name": "mine"}\n' },
    { path: "skills/claude-code/teach/SKILL.md", content: "alice's teach\n" },
    { path: "skills/claude-code/quiz/SKILL.md", content: "alice's quiz\n" },
  ],
});
const archive = gzipSync(JSON.stringify(bundle));
const ref = { id: bundleIdOf(bundle), sha256: createHash("sha256").update(archive).digest("hex") };
const imageWithPlugins = {
  ...imageSettings,
  enabledPlugins: { "pstack@cursor-plugins": true, "shepherdr@claude-mods": true },
  extraKnownMarketplaces: { "cursor-plugins": { source: { source: "directory", path: "/opt/nexus/agent-setup/marketplaces/cursor-plugins" } }, "claude-mods": { source: { source: "directory", path: "/opt/nexus/agent-setup/marketplaces/claude-mods" } } },
};
const imageInstalled = { version: 2, plugins: {
  "pstack@cursor-plugins": [{ scope: "user", installPath: "/home/user/.claude/plugins/cache/cursor-plugins/pstack/0.15.36", version: "0.15.36" }],
  "shepherdr@claude-mods": [{ scope: "user", installPath: "/home/user/.claude/plugins/cache/claude-mods/shepherdr/0.3.0", version: "0.3.0" }],
} };
const imageKnown = {
  "cursor-plugins": { source: { source: "directory", path: "/opt/nexus/agent-setup/marketplaces/cursor-plugins" }, installLocation: "/opt/nexus/agent-setup/marketplaces/cursor-plugins" },
  "claude-mods": { source: { source: "directory", path: "/opt/nexus/agent-setup/marketplaces/claude-mods" }, installLocation: "/opt/nexus/agent-setup/marketplaces/claude-mods" },
};

/** A pylon home with the image's plugins and a skill, handed alice's bundle in parts as a backend writes them, and maybe her files. */
async function bundleHome(t: import("node:test").TestContext, files: OwnerSetup["files"] = []) {
  const pylon = await pylonHome(t, files);
  const put = async (path: string, value: unknown) => {
    await mkdir(dirname(join(pylon.home, path)), { recursive: true });
    await writeFile(join(pylon.home, path), typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
  };
  await put(".claude/settings.json", imageWithPlugins);
  await put(".claude/plugins/installed_plugins.json", imageInstalled);
  await put(".claude/plugins/known_marketplaces.json", imageKnown);
  await put(".claude/skills/teach/SKILL.md", "the image's teach\n");
  await put(".claude/skills/teach/extra.md", "only the image's teach has this\n");
  const handParts = async (parts = bundleParts(ref.id, archive, pylon.own)) => {
    for (const part of parts) {
      await mkdir(dirname(part.path), { recursive: true });
      await writeFile(part.path, part.content, { mode: part.mode });
    }
  };
  await handParts();
  const owner: OwnerSetup = { person: setup.person, files, bundle: ref };
  const boot = (env: Record<string, string> = { MCP_TOKEN: "placeholder-0001" }, dotfiles = "true") => pylon.boot(env, owner, dotfiles);
  const records = async () => ({
    installed: JSON.parse(await pylon.read(".claude/plugins/installed_plugins.json")),
    known: JSON.parse(await pylon.read(".claude/plugins/known_marketplaces.json")),
    settings: JSON.parse(await pylon.read(".claude/settings.json")),
  });
  return { ...pylon, handParts, boot, records, unpacked: join(pylon.own, "bundle", ref.id) };
}

test("the first boot unpacks the bundle, and every boot's plugin records, settings and marketplaces name the same plugins, a same-named image marketplace replaced whole", async (t) => {
  const pylon = await bundleHome(t);
  const first = pylon.boot();
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, new RegExp(`^own setup: kept the image's Claude Code settings and plugin records\nown setup: unpacked bundle ${ref.id} of alice@example\\.com \\(6 files\\) in \\d+ ms$`));
  assert.deepEqual(await readdir(join(pylon.own, "bundle")), [ref.id], "the parts are gone once unpacked");

  const { installed, known, settings } = await pylon.records();
  const ours = ["hello@alice-tools", "mine@claude-mods", "pstack@cursor-plugins"];
  assert.deepEqual(Object.keys(installed.plugins).sort(), ours, "the image's shepherdr@claude-mods goes with its marketplace");
  assert.deepEqual(Object.keys(settings.enabledPlugins).sort(), ours);
  assert.ok(Object.values(settings.enabledPlugins).every((on) => on === true));
  assert.deepEqual(Object.keys(known).sort(), ["alice-tools", "claude-mods", "cursor-plugins"]);
  assert.deepEqual(Object.keys(settings.extraKnownMarketplaces).sort(), ["alice-tools", "claude-mods", "cursor-plugins"]);
  assert.deepEqual(installed.plugins["pstack@cursor-plugins"], imageInstalled.plugins["pstack@cursor-plugins"], "the image's other marketplaces stay as they were");
  assert.deepEqual(known["cursor-plugins"], imageKnown["cursor-plugins"]);
  for (const id of ["hello@alice-tools", "mine@claude-mods"]) {
    const [name, market] = id.split("@") as [string, string];
    const [install] = installed.plugins[id];
    assert.equal(install.installPath, join(pylon.unpacked, "plugins", market, name));
    assert.equal(install.scope, "user");
    assert.equal(known[market].installLocation, join(pylon.unpacked, "plugins", market));
    assert.deepEqual(known[market].source, { source: "directory", path: known[market].installLocation });
    assert.deepEqual(settings.extraKnownMarketplaces[market], { source: known[market].source });
    const listed = JSON.parse(await readFile(join(known[market].installLocation, ".claude-plugin/marketplace.json"), "utf8"));
    assert.equal(listed.name, market);
    assert.deepEqual(listed.plugins.find((p: { name: string }) => p.name === name), { name, source: `./${name}` });
    assert.equal(JSON.parse(await readFile(join(install.installPath, ".claude-plugin/plugin.json"), "utf8")).name, name);
  }
  assert.deepEqual(settings.hooks, imageSettings.hooks, "Nexus's own hooks stay while a bundled plugin's hooks/hooks.json is in place");
  assert.deepEqual(JSON.parse(await readFile(join(pylon.unpacked, "plugins/alice-tools/hello/hooks/hooks.json"), "utf8")), pluginHooks);
  assert.equal((await stat(join(pylon.unpacked, "plugins/alice-tools/hello/bin/hello"))).mode & 0o777, 0o755, "an executable stays executable");
  assert.equal(await pylon.read(".claude/skills/teach/SKILL.md"), "alice's teach\n", "a bundled skill replaces the image's of its name");
  await assert.rejects(pylon.read(".claude/skills/teach/extra.md"), /ENOENT/);
  assert.equal(await pylon.read(".claude/skills/quiz/SKILL.md"), "alice's quiz\n");

  const before = await pylon.records();
  const again = pylon.boot();
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, new RegExp(`^own setup: applied bundle ${ref.id} of alice@example\\.com in \\d+ ms$`), "a later boot needs no parts and unpacks nothing");
  assert.deepEqual(await pylon.records(), before, "a second boot gives the same records");
  await pylon.handParts();
  assert.equal(pylon.boot().code, 0, "a wake on a node that holds the bundle is handed its parts again");
  assert.deepEqual(await readdir(join(pylon.own, "bundle")), [ref.id], "and removes them");
  assert.deepEqual(await pylon.records(), before);
});

test("a wake leaves the skills and files it would write as they are, and puts back a skill changed since, whole", async (t) => {
  const pylon = await bundleHome(t, [{ path: ".claude/commands/review.md", content: "check tests first\n" }]);
  assert.equal(pylon.boot().code, 0);
  const stamp = async (path: string) => { const { ino, mtimeMs, mode } = await stat(join(pylon.home, path)); return { ino, mtimeMs, mode }; };
  const paths = [".claude/skills/teach/SKILL.md", ".claude/skills/quiz/SKILL.md", ".claude/commands/review.md", ".claude/settings.json", ".claude/plugins/installed_plugins.json"];
  const before = await Promise.all(paths.map(stamp));
  const again = pylon.boot();
  assert.equal(again.code, 0, again.out);
  assert.deepEqual(await Promise.all(paths.map(stamp)), before, "nothing was written again");

  // As a dotfiles install or the person might between boots.
  await writeFile(join(pylon.home, ".claude/skills/teach/SKILL.md"), "someone else's teach\n");
  await writeFile(join(pylon.home, ".claude/skills/quiz/notes.md"), "not the bundle's\n");
  await writeFile(join(pylon.home, ".claude/commands/review.md"), "edited\n");
  assert.equal(pylon.boot().code, 0);
  assert.equal(await pylon.read(".claude/skills/teach/SKILL.md"), "alice's teach\n");
  await assert.rejects(pylon.read(".claude/skills/quiz/notes.md"), /ENOENT/, "a skill is the bundle's whole, with nothing beside it");
  assert.equal(await pylon.read(".claude/commands/review.md"), "check tests first\n");
  await chmod(join(pylon.home, ".claude/skills/quiz/SKILL.md"), 0o755);
  assert.equal(pylon.boot().code, 0);
  assert.equal((await stat(join(pylon.home, ".claude/skills/quiz/SKILL.md"))).mode & 0o777, 0o644, "a file of other mode is copied again");
});

test("a wake writes its own file over a link a dotfiles install left to a file of the same text and mode, and leaves the linked file as it is", async (t) => {
  const pylon = await pylonHome(t);
  assert.equal(pylon.boot().code, 0);
  const dotfile = join(pylon.own, "dotfiles-style.md");
  await writeFile(dotfile, "short sentences\n");
  await chmod(dotfile, 0o644);
  const link = join(pylon.home, ".claude/rules/style.md");
  const again = pylon.boot(undefined, setup, `rm -f '${link}' && ln -s '${dotfile}' '${link}'`);
  assert.equal(again.code, 0, again.out);
  assert.ok((await lstat(link)).isFile(), "the synced file is the pylon's own, not a link into the dotfiles");
  assert.equal(await pylon.read(".claude/rules/style.md"), "short sentences\n");
  await writeFile(link, "edited on the pylon\n");
  assert.equal(await readFile(dotfile, "utf8"), "short sentences\n", "the dotfiles' file is not written through the link");
});

test("a synced settings.json goes over the image's with the bundle's plugins enabled, whatever the dotfiles' install wrote", async (t) => {
  const pylon = await bundleHome(t, [{ path: ".claude/settings.json", content: JSON.stringify({ model: "sonnet" }) }]);
  const booted = pylon.boot(undefined, `printf '{"enabledPlugins": {"x@y": true}}\\n' > ${pylon.home}/.claude/settings.json`);
  assert.equal(booted.code, 0, booted.out);
  assert.match(booted.out, /unpacked bundle .*\nown setup: applied 1 files of alice@example\.com in \d+ ms$/);
  const { settings } = await pylon.records();
  assert.equal(settings.model, "sonnet");
  assert.equal(settings.theme, "dark");
  assert.deepEqual(settings.hooks, imageSettings.hooks);
  assert.deepEqual(Object.keys(settings.enabledPlugins).sort(), ["hello@alice-tools", "mine@claude-mods", "pstack@cursor-plugins"], "the install's plugin is not the image's");
});

test("a boot that finds neither the bundle's parts nor a copy unpacked before fails, naming the bundle and the owner, and so do parts of other bytes", async (t) => {
  const pylon = await bundleHome(t);
  await rm(join(pylon.own, "bundle"), { recursive: true });
  const missing = pylon.boot();
  assert.equal(missing.code, hookFailsBoot);
  assert.equal(missing.out.split("\n").at(-1), `own setup: bundle ${ref.id} of alice@example.com could not be applied: this boot was handed none of its parts, and this disk holds no copy unpacked before`);
  await pylon.handParts(bundleParts(ref.id, gzipSync(JSON.stringify({ ...bundle, skills: { "claude-code": ["quiz"] } })), pylon.own));
  const other = pylon.boot();
  assert.equal(other.code, hookFailsBoot);
  assert.match(other.out.split("\n").at(-1)!, new RegExp(`^own setup: bundle ${ref.id} of alice@example\\.com could not be applied: its parts hash to [0-9a-f]{64}, not ${ref.sha256}$`));
  await assert.rejects(readFile(join(pylon.unpacked, "bundle.json")), /ENOENT/, "nothing counts as unpacked");
});

test("any other error applying the bundle fails the boot by name rather than exiting 1, which a backend ignores", async (t) => {
  const pylon = await bundleHome(t);
  assert.equal(pylon.boot().code, 0);
  await rm(join(pylon.unpacked, "skills"), { recursive: true });
  const broken = pylon.boot();
  assert.equal(broken.code, hookFailsBoot);
  assert.match(broken.out.split("\n").at(-1)!, new RegExp(`^own setup: bundle ${ref.id} of alice@example\\.com could not be applied: ENOENT`));
});

test("a boot whose owner synced only a bundle keeps the image's records and applies it after the dotfiles pull, and parts of a large bundle are each at most 1 MiB", () => {
  const network = { allowedHosts: [], secrets: [ownerGrants.claude, ownerGrants.github] };
  const hooks = bootHooks({ network, ownerSetup: { person: setup.person, files: [], bundle: ref } });
  assert.match(hooks[0]!, /own setup: kept the image/, "the image's settings and plugin records are kept before the dotfiles' install");
  assert.match(hooks[1]!, /dotfiles:/);
  assert.ok(hooks[2]!.includes(`"bundle":{"id":"${ref.id}","sha256":"${ref.sha256}"}`));
  const parts = bundleParts(ref.id, Buffer.alloc(3 << 20, 1));
  assert.deepEqual(parts.map((p) => [p.path, p.mode, p.owner, p.content.length]), ["00", "01", "02", "03"].map((n) => [`/home/user/.nexus/own/bundle/${ref.id}.${n}`, 0o600, "user", 1 << 20]), "3 MiB is 4 MiB of base64");
  assert.equal(Buffer.from(parts.map((p) => p.content).join(""), "base64").length, 3 << 20);
});

const plugin = { id: "hello@alice-tools", version: "1.0.0" };
const pluginFile = { path: "plugins/alice-tools/hello/.claude-plugin/plugin.json", content: '{"name": "hello"}\n' };
/** The same plugin and skills as a bundle lists them now, and as one stored before 0.100.0 did, which a pylon still boots with. */
const archives = {
  now: canonicalBundle({
    plugins: [plugin],
    skills: { "claude-code": ["teach"], codex: ["grilling"] },
    files: [
      pluginFile,
      { path: "skills/claude-code/teach/SKILL.md", content: "claude teach\n" },
      { path: "skills/codex/grilling/SKILL.md", content: "codex grilling\n" },
      { path: "skills/codex/grilling/scripts/run.sh", content: "#!/bin/sh\necho ok\n", executable: true },
    ],
  }),
  "before 0.100.0": {
    plugins: [plugin],
    skills: ["teach"],
    codexSkills: ["grilling"],
    files: [
      pluginFile,
      { path: "skills/teach/SKILL.md", content: "claude teach\n" },
      { path: "codex-skills/grilling/SKILL.md", content: "codex grilling\n" },
      { path: "codex-skills/grilling/scripts/run.sh", content: "#!/bin/sh\necho ok\n", executable: true },
    ],
  },
};

for (const [when, archive] of Object.entries(archives)) {
  test(`on a clean base image without plugin records, a bundle stored ${when} unpacks plugins, Claude skills, Codex skills (to ~/.agents/skills), and custom Claude commands`, async (t) => {
    const files = [{ path: ".claude/commands/review.md", content: "check tests first\n" }];
    const pylon = await pylonHome(t, files);
    const gz = gzipSync(JSON.stringify(archive));
    const bRef = { id: bundleIdFrom(canonicalSha256(archive)), sha256: createHash("sha256").update(gz).digest("hex") };
    for (const part of bundleParts(bRef.id, gz, pylon.own)) {
      await mkdir(dirname(part.path), { recursive: true });
      await writeFile(part.path, part.content, { mode: part.mode });
    }
    await mkdir(join(pylon.home, ".agents/skills/grilling"), { recursive: true });
    await writeFile(join(pylon.home, ".agents/skills/grilling/stale.md"), "stale\n");

    const owner: OwnerSetup = { person: setup.person, files, bundle: bRef };
    for (const boot of ["first", "wake"]) {
      const booted = pylon.boot({}, owner);
      assert.equal(booted.code, 0, `${boot}: ${booted.out}`);
      assert.equal(await pylon.read(".claude/commands/review.md"), "check tests first\n");
      assert.equal(await pylon.read(".claude/skills/teach/SKILL.md"), "claude teach\n");
      assert.equal(await pylon.read(".agents/skills/grilling/SKILL.md"), "codex grilling\n");
      await assert.rejects(pylon.read(".agents/skills/grilling/stale.md"), /ENOENT/, "bundled codex skill replaces any prior copy");
      assert.equal((await stat(join(pylon.home, ".agents/skills/grilling/scripts/run.sh"))).mode & 0o777, 0o755);
      const installed = JSON.parse(await pylon.read(".claude/plugins/installed_plugins.json"));
      assert.deepEqual(Object.keys(installed.plugins), ["hello@alice-tools"]);
      const settings = JSON.parse(await pylon.read(".claude/settings.json"));
      assert.deepEqual(settings.hooks, imageSettings.hooks, "Nexus hooks are preserved");
      assert.equal(settings.enabledPlugins["hello@alice-tools"], true);
    }
  });
}

test("a bundle that holds skills of a harness no pylon takes skills of fails the boot by name", async (t) => {
  const pylon = await pylonHome(t, []);
  const archive = { plugins: [], skills: { pi: ["teach"] }, files: [{ path: "skills/pi/teach/SKILL.md", content: "x\n" }] };
  const gz = gzipSync(JSON.stringify(archive));
  const bRef = { id: bundleIdFrom(canonicalSha256(archive)), sha256: createHash("sha256").update(gz).digest("hex") };
  for (const part of bundleParts(bRef.id, gz, pylon.own)) {
    await mkdir(dirname(part.path), { recursive: true });
    await writeFile(part.path, part.content, { mode: part.mode });
  }
  const booted = pylon.boot({}, { person: setup.person, files: [], bundle: bRef });
  assert.equal(booted.code, hookFailsBoot);
  assert.equal(booted.out.split("\n").at(-1), `own setup: bundle ${bRef.id} of alice@example.com could not be applied: it holds skills of pi, whose skills this pylon takes none of`);
});

test("on a solo boot, project secret grants fill synced settings and Codex http_headers references while shared boots keep filling owner grants only", async (t) => {
  const soloFiles: OwnerSetup["files"] = [
    { path: ".claude/settings.json", content: JSON.stringify({ env: { STRIPE_KEY: "${STRIPE_KEY}", WHERE: "${HOME}", GH: "${GH_TOKEN}" } }) },
    { path: ".codex/config.toml", content: '[mcp_servers.stripe.http_headers]\nAuthorization = "Bearer ${STRIPE_KEY}"\n' },
  ];
  const soloOwner: OwnerSetup = { person: "operator", files: soloFiles };
  const soloNetwork = {
    allowedHosts: ["api.stripe.com"],
    secrets: [githubTokenGrant, claudeGrants[0]!, { name: "STRIPE_KEY", hosts: ["api.stripe.com"] }],
  };
  const soloHooks = bootHooks({ network: soloNetwork, ownerSetup: soloOwner });
  assert.match(soloHooks[2]!, /"secrets":\["STRIPE_KEY"\]/, "solo boot fills non-login project grants only");

  // Run the actual keep and own-setup commands produced by bootHooks against a temp home, observing the files a pylon gets.
  const pylon = await pylonHome(t, soloFiles);
  const runHook = (hook: string, env: Record<string, string>) => {
    const rewritten = hook.replaceAll(ownSetupDir, pylon.own).replaceAll(pylonHomeDir, pylon.home);
    return spawnSync("bash", ["-c", `runuser() { bash -c "$4"; }; ${rewritten}`], { env: { PATH: process.env.PATH!, ...env }, encoding: "utf8" });
  };
  assert.equal(runHook(soloHooks[0]!, {}).status, 0);
  // In the final hook, replace the herdr-core check with a no-op since no core runs in this unit test.
  const applyOnly = soloHooks[2]!.replace(/if .*?herdr-core: did not start.*?; fi/, "true");
  const booted = runHook(applyOnly, { STRIPE_KEY: "GONDOLIN_SECRET_stripe01", GH_TOKEN: "GONDOLIN_SECRET_gh01" });
  assert.equal(booted.status, 0, `${booted.stdout}\n${booted.stderr}`);

  const settings = JSON.parse(await pylon.read(".claude/settings.json"));
  assert.deepEqual(settings.env, { STRIPE_KEY: "GONDOLIN_SECRET_stripe01", WHERE: "${HOME}", GH: "${GH_TOKEN}" });
  assert.equal(await pylon.read(".codex/config.toml"), '[mcp_servers.stripe.http_headers]\nAuthorization = "Bearer GONDOLIN_SECRET_stripe01"\n');

  const missingPlaceholder = runHook(applyOnly, {});
  assert.equal(missingPlaceholder.status, hookFailsBoot);
  assert.match(missingPlaceholder.stdout, /own setup: ~\/\.claude\/settings\.json of operator could not be applied: this boot has no placeholder for its secret STRIPE_KEY/);

  // A shared boot still fills only owner: true grants, never a project grant.
  const sharedNetwork = {
    allowedHosts: [],
    secrets: [ownerGrants.claude, ownerGrants.github, { name: "MCP_TOKEN", hosts: ["mcp.example.com"], owner: true as const }, { name: "STRIPE_KEY", hosts: ["api.stripe.com"] }],
  };
  const sharedHooks = bootHooks({ network: sharedNetwork, ownerSetup: setup });
  assert.match(sharedHooks[2]!, /"secrets":\["MCP_TOKEN"\]/, "shared boot leaves project grants out of synced file expansion");
});
