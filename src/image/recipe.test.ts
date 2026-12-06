import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { agentSetupManifest, formatAgentSetup, parseAgentSetup } from "../../images/pylon/agent-setup/manifest.ts";
import { harnesses, type HarnessDefinition } from "../protocol/harnesses.ts";
import { imageIdOf, imagePinsSchema } from "../protocol/images.ts";
import { tempDir } from "../test-support/kit.ts";
import { deniedEntry } from "../protocol/models.ts";
import { AgentSetupFileError, harnessInstallFile, harnessInstallScript, loadImageRecipe, managedSettingsPath, pylonRecipeDir, readClaudeManagedSettings, recipePaths } from "./recipe.ts";

const repo = join(import.meta.dirname, "../..");

test("every file under images/pylon is a declared recipe file, build.sh or pins.json", async () => {
  const entries = await readdir(pylonRecipeDir, { recursive: true, withFileTypes: true });
  const files = entries.filter((e) => !e.isDirectory()).map((e) => relative(pylonRecipeDir, join(e.parentPath, e.name)).split(sep).join("/"));
  assert.deepEqual(files.sort(), [...recipePaths, "build.sh", "pins.json"].sort());
});

test("the checked-in recipe is every file git tracks under images/pylon but build.sh and pins.json, with git's mode, and the rendered harness install", async () => {
  const tracked = execFileSync("git", ["ls-files", "-s", "--", "images/pylon"], { cwd: repo, encoding: "utf8" }).trim().split("\n").map((line) => {
    const [meta, path] = line.split("\t") as [string, string];
    return { path: path.slice("images/pylon/".length), mode: meta.startsWith("100755") ? 0o755 : 0o644 } as const;
  }).filter((f) => f.path !== "build.sh" && f.path !== "pins.json");
  const pins = JSON.parse(await readFile(join(pylonRecipeDir, "pins.json"), "utf8"));
  const expected = {
    files: [
      ...await Promise.all(tracked.map(async (f) => ({
        ...f, content: await readFile(join(repo, "images/pylon", f.path), "utf8"),
      }))),
      { path: harnessInstallFile, mode: 0o644 as const, content: harnessInstallScript(harnesses, pins) },
    ],
    pins,
  };
  const recipe = await loadImageRecipe();
  assert.deepEqual(recipe, { ...expected, files: expected.files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) });
  assert.equal(imageIdOf(recipe), imageIdOf(expected));
});

const externalManifest = (version: string) => formatAgentSetup(parseAgentSetup(JSON.stringify({
  dotfiles: { url: "https://github.com/example/dotfiles", commit: "a".repeat(40) },
  claude: { marketplaces: [], plugins: [] },
  pi: {
    packages: [{ kind: "npm", name: "@example/pi-helper", version }],
    extensions: ["pi/extensions/sample.ts"],
    shepherdrProfiles: ["pi/shepherdr/reviewer"],
  },
  skills: [],
})));

test("an external agentSetupFile replaces agent-setup/manifest.json with mode 0644 and changes the image ID, while omitting it leaves the ID unchanged", async (t) => {
  const dir = await tempDir("nexus-external-manifest-", t);
  const external = join(dir, "agent-setup.json");
  const first = externalManifest("1.0.0");
  await writeFile(external, first, { mode: 0o600 });

  const defaultRecipe = await loadImageRecipe();
  const explicitAbsent = await loadImageRecipe(pylonRecipeDir, recipePaths, { agentSetupFile: undefined });
  assert.deepEqual(explicitAbsent, defaultRecipe);
  assert.equal(imageIdOf(explicitAbsent), imageIdOf(defaultRecipe));

  const withExternal = await loadImageRecipe(pylonRecipeDir, recipePaths, { agentSetupFile: external });
  const entry = withExternal.files.find((f) => f.path === agentSetupManifest);
  assert.deepEqual(entry, { path: agentSetupManifest, mode: 0o644, content: first });
  assert.notEqual(imageIdOf(withExternal), imageIdOf(defaultRecipe));

  // Executable host permissions on the external file never leak into the recipe's mode or ID.
  await chmod(external, 0o755);
  assert.equal(imageIdOf(await loadImageRecipe(pylonRecipeDir, recipePaths, { agentSetupFile: external })), imageIdOf(withExternal));

  const updated = externalManifest("1.0.1");
  await writeFile(external, updated);
  const withUpdated = await loadImageRecipe(pylonRecipeDir, recipePaths, { agentSetupFile: external });
  assert.equal(withUpdated.files.find((f) => f.path === agentSetupManifest)?.content, updated);
  assert.notEqual(imageIdOf(withUpdated), imageIdOf(withExternal));
  assert.notEqual(imageIdOf(withUpdated), imageIdOf(defaultRecipe));
});

test("a missing, non-regular, unreadable, or invalid external agentSetupFile throws AgentSetupFileError naming the file, while unrelated recipe errors do not", async (t) => {
  const dir = await tempDir("nexus-bad-manifest-", t);
  const missing = join(dir, "missing.json");
  await assert.rejects(
    loadImageRecipe(pylonRecipeDir, recipePaths, { agentSetupFile: missing }),
    (err: unknown) => err instanceof AgentSetupFileError && err.file === missing && err.message.includes(missing),
  );

  const sub = join(dir, "a-dir");
  await mkdir(sub);
  await assert.rejects(
    loadImageRecipe(pylonRecipeDir, recipePaths, { agentSetupFile: sub }),
    (err: unknown) => err instanceof AgentSetupFileError && err.file === sub && err.message.includes(sub) && /not a regular file/.test(err.message),
  );

  const badJson = join(dir, "bad-json.json");
  await writeFile(badJson, "{");
  await assert.rejects(
    loadImageRecipe(pylonRecipeDir, recipePaths, { agentSetupFile: badJson }),
    (err: unknown) => err instanceof AgentSetupFileError && err.file === badJson && err.message.includes(badJson),
  );

  const badSchema = join(dir, "bad-schema.json");
  await writeFile(badSchema, JSON.stringify({
    dotfiles: { url: "https://github.com/example/dotfiles", commit: "not-a-commit" },
    claude: { marketplaces: [], plugins: [] },
    pi: { packages: [], extensions: [], shepherdrProfiles: [] },
    skills: [],
  }));
  await assert.rejects(
    loadImageRecipe(pylonRecipeDir, recipePaths, { agentSetupFile: badSchema }),
    (err: unknown) => err instanceof AgentSetupFileError && err.file === badSchema && err.message.includes(badSchema) && /dotfiles\.commit/.test(err.message),
  );

  if (process.getuid?.() !== 0) {
    const unreadable = join(dir, "unreadable.json");
    await writeFile(unreadable, externalManifest("1.0.0"), { mode: 0o000 });
    t.after(() => chmod(unreadable, 0o600).catch(() => {}));
    await assert.rejects(
      loadImageRecipe(pylonRecipeDir, recipePaths, { agentSetupFile: unreadable }),
      (err: unknown) => err instanceof AgentSetupFileError && err.file === unreadable && err.message.includes(unreadable),
    );
  }

  // Unrelated recipe-load failures stay plain errors, never AgentSetupFileError.
  await assert.rejects(
    loadImageRecipe(join(dir, "no-such-recipe-dir"), recipePaths),
    (err: unknown) => err instanceof Error && !(err instanceof AgentSetupFileError),
  );
});

test("imagePins replaces the pins it names and keeps the rest of pins.json, which makes another image", async () => {
  const released = await loadImageRecipe();
  const overridden = await loadImageRecipe(pylonRecipeDir, recipePaths, { imagePins: imagePinsSchema.parse({ claudeCode: "9.9.9" }) });
  const pins = { ...released.pins, claudeCode: "9.9.9" };
  const files = released.files.map((f) => f.path === harnessInstallFile ? { ...f, content: harnessInstallScript(harnesses, pins) } : f);
  assert.deepEqual(overridden, { files, pins });
  assert.notEqual(imageIdOf(overridden), imageIdOf(released));
  assert.deepEqual(await loadImageRecipe(pylonRecipeDir, recipePaths, { imagePins: {} }), released);
});

test("control.json's harnesses join the install step after the built-ins, which makes another image", async () => {
  const released = await loadImageRecipe();
  const tool = definition({ kind: "npm", package: "@example/tool", version: "1.2.3", sha256: "a".repeat(64) });
  const added = await loadImageRecipe(pylonRecipeDir, recipePaths, { harnesses: { tool } });
  const files = released.files.map((f) => f.path === harnessInstallFile ? { ...f, content: harnessInstallScript({ ...harnesses, tool }, released.pins) } : f);
  assert.deepEqual(added, { files, pins: released.pins });
  assert.notEqual(imageIdOf(added), imageIdOf(released));
  assert.deepEqual(await loadImageRecipe(pylonRecipeDir, recipePaths, { harnesses: {} }), released);
});

test("imagePins that names one pin of a tool's group must give every pin of it, and the refusal names what is missing", () => {
  const digest = "a".repeat(64);
  const partial = imagePinsSchema.safeParse({ codex: "0.200.0", codexSha256: digest });
  assert.equal(partial.success, false);
  assert.match(partial.error!.message, /overriding codex needs every pin of its group, codex, codexSha256, codexLinuxX64Sha256, so it also needs codexLinuxX64Sha256/);
  assert.ok(imagePinsSchema.safeParse({ codex: "0.200.0", codexSha256: digest, codexLinuxX64Sha256: digest }).success);
  assert.equal(imagePinsSchema.safeParse({ herdr: "0.9.5" }).success, false, "a pin no build installs");
});

test("a model is denied when its ID, with or without claude-, starts with an entry followed by its end, - or [, in any case", () => {
  for (const model of ["fable", "Fable", "Fable[1m]", " fable[1m] ", "claude-fable-5-2", "CLAUDE-FABLE-5-2[1m]", "claude-fable-5-1"]) assert.equal(deniedEntry(["fable"], model), "fable", model);
  for (const model of ["claude-opus-5-5", "opus", "claude-sonnet-5-5[1m]", "haiku", "fabled-model", "claude-fabled", "claude-opus-fable"]) assert.equal(deniedEntry(["fable"], model), undefined, model);
  assert.equal(["fable"].includes("claude-fable-5-2"), false, "a lookup of the exact ID would let claude-fable-5-2 through");
  for (const model of ["claude-fable-5-2", "CLAUDE-FABLE-5-2", "claude-fable-5-2[1m]"]) assert.equal(deniedEntry(["claude-fable-5-2"], model), "claude-fable-5-2", model);
  for (const model of ["claude-fable-5-20", "claude-fable-5-1", "fable-5-2", "fable"]) assert.equal(deniedEntry(["claude-fable-5-2"], model), undefined, model);
  assert.equal(deniedEntry(["opus.5"], "opus-5"), undefined, "an entry is text, not a pattern");
  for (const model of ["fable", "claude-fable-5-2", "Fable[1m]"]) assert.equal(deniedEntry([], model), undefined, `{} denies no model: ${model}`);
});

test("an install without claudeManagedSettingsFile refuses no model, because the repository's managed settings are {}", async () => {
  const { content, policy } = await readClaudeManagedSettings();
  assert.equal(policy.file, join(pylonRecipeDir, managedSettingsPath));
  assert.equal(content, "{}\n");
  for (const model of ["claude-fable-5-1", "CLAUDE-FABLE-5-2[1m]", "fable", "Fable", " fable[1m] ", "claude-fable-5-2", "Fable[1m]", "claude-opus-5-5", "opus", "claude-sonnet-5-5[1m]", "haiku"]) assert.equal(deniedEntry(policy.deniedModels, model), undefined, model);
});

test("claudeManagedSettingsFile replaces the repository's managed settings in the recipe, and a file that is not managed settings refuses naming it", async (t) => {
  const dir = await tempDir("nexus-managed-settings-", t);
  const operator = join(dir, "operator.json");
  const settings = '{"availableModels": ["opus", "sonnet", "haiku"], "deniedModels": ["fable"], "enforceAvailableModels": true}\n';
  await writeFile(operator, settings);
  const read = await readClaudeManagedSettings(operator);
  assert.deepEqual(read, { content: settings, policy: { file: operator, deniedModels: ["fable"] } });
  const recipe = await loadImageRecipe(undefined, undefined, { claudeManagedSettings: read.content });
  assert.deepEqual(recipe.files.find((f) => f.path === managedSettingsPath), { path: managedSettingsPath, mode: 0o644, content: settings });
  assert.notEqual(imageIdOf(recipe), imageIdOf(await loadImageRecipe()));
  for (const [name, content, why] of [["broken.json", "{", /is not JSON/], ["string.json", '{"deniedModels": "fable"}', /invalid Claude Code managed settings/], ["blank.json", '{"deniedModels": [""]}', /invalid Claude Code managed settings/]] as const) {
    await writeFile(join(dir, name), content);
    await assert.rejects(readClaudeManagedSettings(join(dir, name)), (err: Error) => why.test(err.message) && err.message.includes(join(dir, name)), name);
  }
  await assert.rejects(readClaudeManagedSettings(join(dir, "missing.json")), /ENOENT.*missing\.json/);
});

/**
 * Runs an install script as the Dockerfile's step does, with a PATH whose npm, mkdir, tar and ln only log their
 * arguments, and whose curl logs and writes `download` to the file it names. sha256sum is the real one unless `fake` names it.
 */
async function runInstall(t: import("node:test").TestContext, script: string, download = "", fake: readonly string[] = []) {
  const root = await tempDir("nexus-harness-install-", t);
  const bin = join(root, "bin");
  await mkdir(bin);
  const log = join(root, "log");
  for (const name of ["npm", "mkdir", "tar", "ln", ...fake]) await writeFile(join(bin, name), `#!/bin/sh\necho "${name} $*" >> ${log}\n`, { mode: 0o755 });
  await writeFile(join(root, "download"), download);
  await writeFile(join(bin, "curl"), `#!/bin/sh\necho "curl $*" >> ${log}\ncp ${join(root, "download")} "$2"\n`, { mode: 0o755 });
  await writeFile(join(root, "install.sh"), script);
  const run = (argv: string[], env: Record<string, string> = {}) => {
    const { status } = spawnSync("sh", argv, { cwd: root, env: { PATH: `${bin}:/usr/bin:/bin`, ...env } });
    return { status, log: readFile(log, "utf8").catch(() => "").then((text) => text.trim().split("\n").filter((l) => l !== "")) };
  };
  return { run, script: join(root, "install.sh"), log };
}

test("the install step installs the Claude Code and pi that trunk's hand-written step did, at the pins, and Codex stays its own step", async (t) => {
  const recipe = await loadImageRecipe();
  const install = await runInstall(t, recipe.files.find((f) => f.path === harnessInstallFile)!.content, "", ["sha256sum"]);
  // The step the Dockerfile held before the definitions, with the build args buildImage passed it.
  const trunk = install.run(
    ["-c", 'npm install --global "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@earendil-works/pi-coding-agent@${PI_VERSION}"'],
    { CLAUDE_CODE_VERSION: recipe.pins.claudeCode, PI_VERSION: recipe.pins.pi },
  );
  assert.equal(trunk.status, 0);
  const [trunkInstall] = await trunk.log;
  await writeFile(install.log, "");
  const step = install.run([install.script]);
  assert.equal(step.status, 0);
  assert.deepEqual((await step.log).filter((line) => line.startsWith("npm ")), [trunkInstall]);
  assert.equal(trunkInstall, `npm install --global @anthropic-ai/claude-code@${recipe.pins.claudeCode} @earendil-works/pi-coding-agent@${recipe.pins.pi}`);
  assert.deepEqual(harnesses.codex.install, { kind: "recipe", name: "codex" });
  assert.match(recipe.files.find((f) => f.path === "Dockerfile")!.content, /^ARG CODEX_VERSION$/m, "Codex keeps its hand-written step");
});

test("an imagePins override of Claude Code reaches the install step", async (t) => {
  const recipe = await loadImageRecipe(pylonRecipeDir, recipePaths, { imagePins: imagePinsSchema.parse({ claudeCode: "9.9.9" }) });
  const install = await runInstall(t, recipe.files.find((f) => f.path === harnessInstallFile)!.content, "", ["sha256sum"]);
  const step = install.run([install.script]);
  assert.equal(step.status, 0);
  assert.deepEqual((await step.log).filter((line) => line.startsWith("npm ")), [`npm install --global @anthropic-ai/claude-code@9.9.9 @earendil-works/pi-coding-agent@${recipe.pins.pi}`]);
});

const definition = (install: HarnessDefinition["install"]): HarnessDefinition =>
  ({ label: "Example", menu: { text: "New example", place: 9 }, activity: "herdr", signIn: null, session: null, setup: { files: [] }, shared: true, install });

test("a new npm or archive definition installs from the same step, each download checked against its digest before anything installs", async (t) => {
  const bytes = "the downloaded bytes";
  const digest = createHash("sha256").update(bytes).digest("hex");
  const pins = (await loadImageRecipe()).pins;
  const definitions = {
    "claude-code": harnesses["claude-code"],
    tool: definition({ kind: "npm", package: "@example/tool", version: "1.2.3", sha256: digest }),
    agent: definition({ kind: "archive", url: "https://example.com/agent-linux-x64.tar.gz", sha256: digest, bin: "agent-1.0/bin/agent" }),
    codex: harnesses.codex,
    shell: harnesses.shell,
  };
  const install = await runInstall(t, harnessInstallScript(definitions, pins), bytes);
  const step = install.run([install.script]);
  assert.equal(step.status, 0);
  assert.deepEqual(await step.log, [
    "curl -fsSLo tool.tgz https://registry.npmjs.org/@example/tool/-/tool-1.2.3.tgz",
    "curl -fsSLo agent.archive https://example.com/agent-linux-x64.tar.gz",
    `npm install --global @anthropic-ai/claude-code@${pins.claudeCode} ./tool.tgz`,
    "mkdir -p /opt/nexus/harnesses/agent",
    "tar -xf agent.archive -C /opt/nexus/harnesses/agent --no-same-owner",
    "ln -s /opt/nexus/harnesses/agent/agent-1.0/bin/agent /usr/local/bin/agent",
  ]);

  const tampered = await runInstall(t, harnessInstallScript(definitions, pins), "other bytes");
  const refused = tampered.run([tampered.script]);
  assert.notEqual(refused.status, 0);
  assert.deepEqual(await refused.log, ["curl -fsSLo tool.tgz https://registry.npmjs.org/@example/tool/-/tool-1.2.3.tgz"], "nothing installs after a digest fails");
});
