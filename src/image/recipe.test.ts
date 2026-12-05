import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { agentSetupManifest, formatAgentSetup, parseAgentSetup } from "../../images/pylon/agent-setup/manifest.ts";
import { imageIdOf, imagePinsSchema } from "../protocol/images.ts";
import { tempDir } from "../test-support/kit.ts";
import { AgentSetupFileError, loadImageRecipe, pylonRecipeDir, recipePaths } from "./recipe.ts";

const repo = join(import.meta.dirname, "../..");

test("every file under images/pylon is a declared recipe file, build.sh or pins.json", async () => {
  const entries = await readdir(pylonRecipeDir, { recursive: true, withFileTypes: true });
  const files = entries.filter((e) => !e.isDirectory()).map((e) => relative(pylonRecipeDir, join(e.parentPath, e.name)).split(sep).join("/"));
  assert.deepEqual(files.sort(), [...recipePaths, "build.sh", "pins.json"].sort());
});

test("the checked-in recipe is every file git tracks under images/pylon but build.sh and pins.json, with git's mode", async () => {
  const tracked = execFileSync("git", ["ls-files", "-s", "--", "images/pylon"], { cwd: repo, encoding: "utf8" }).trim().split("\n").map((line) => {
    const [meta, path] = line.split("\t") as [string, string];
    return { path: path.slice("images/pylon/".length), mode: meta.startsWith("100755") ? 0o755 : 0o644 } as const;
  }).filter((f) => f.path !== "build.sh" && f.path !== "pins.json");
  const expected = {
    files: await Promise.all(tracked.map(async (f) => ({
      ...f, content: await readFile(join(repo, "images/pylon", f.path), "utf8"),
    }))),
    pins: JSON.parse(await readFile(join(pylonRecipeDir, "pins.json"), "utf8")),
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
  assert.deepEqual(overridden, { ...released, pins: { ...released.pins, claudeCode: "9.9.9" } });
  assert.notEqual(imageIdOf(overridden), imageIdOf(released));
  assert.deepEqual(await loadImageRecipe(pylonRecipeDir, recipePaths, { imagePins: {} }), released);
});

test("imagePins that names one pin of a tool's group must give every pin of it, and the refusal names what is missing", () => {
  const digest = "a".repeat(64);
  const partial = imagePinsSchema.safeParse({ codex: "0.200.0", codexSha256: digest });
  assert.equal(partial.success, false);
  assert.match(partial.error!.message, /overriding codex needs every pin of its group, codex, codexSha256, codexLinuxX64Sha256, so it also needs codexLinuxX64Sha256/);
  assert.ok(imagePinsSchema.safeParse({ codex: "0.200.0", codexSha256: digest, codexLinuxX64Sha256: digest }).success);
  assert.equal(imagePinsSchema.safeParse({ herdr: "0.9.5" }).success, false, "a pin no build installs");
});
