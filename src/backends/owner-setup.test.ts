import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tempDir } from "../test-support/kit.ts";
import { hookFailsBoot } from "../guest-contract.ts";
import type { OwnerSetup } from "../protocol/spawn.ts";
import { guideImport, ownerSetupHook, ownerSetupKeep } from "./owner-setup.ts";
import { bootHooks } from "./pylon-boot.ts";
import { ownerGrants } from "../protocol/secret-grants.ts";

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
  assert.match(first.out, /^own setup: kept the image's settings\.json\nown setup: applied 4 files of alice@example\.com in \d+ ms$/);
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
