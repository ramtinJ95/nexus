import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { buildPinsSchema, imageIdOf, pinGroups, pinsSchema, type ImageRecipe } from "./images.ts";

const recipe: ImageRecipe = {
  files: [{ path: "Dockerfile", mode: 0o644, content: "FROM debian" }, { path: "gondolin.json", mode: 0o644, content: "{}" }],
  pins: {
    debianDigest: "sha256:d", node: "24.22.1", nodeSha256: "n", claudeCode: "2.0.0", pi: "1.4.0",
    piEnv: "0.1.0", piEnvSha256: "e", gondolin: "0.13.0", alpineKernel: "6.18.58-0-virt", dotfilesCommon: "abc", gh: "2.103.2",
    ghSha256: "g", neovim: "0.12.6", neovimSha256: "v",
  },
};

test("imageIdOf names the recipe's content and modes, whatever the order of its files and pins", () => {
  const id = imageIdOf(recipe);
  assert.match(id, /^img-[0-9a-f]{12}$/);
  const reordered: ImageRecipe = { files: [...recipe.files].reverse(), pins: Object.fromEntries(Object.entries(recipe.pins).reverse()) as ImageRecipe["pins"] };
  assert.equal(imageIdOf(reordered), id);
  assert.notEqual(imageIdOf({ ...recipe, files: [{ path: "Dockerfile", mode: 0o644, content: "FROM alpine" }, recipe.files[1]!] }), id);
  assert.notEqual(imageIdOf({ ...recipe, files: [{ ...recipe.files[0]!, mode: 0o755 }, recipe.files[1]!] }), id);
  assert.notEqual(imageIdOf({ ...recipe, pins: { ...recipe.pins, pi: "1.4.1" } }), id);
});

test("imageIdOf refuses a recipe with two files at one path", () => {
  assert.throws(() => imageIdOf({ ...recipe, files: [...recipe.files, { path: "Dockerfile", mode: 0o644, content: "" }] }), /two files at Dockerfile/);
});

test("a build needs Codex's version and both its tarballs' digests, and an image built before the pin still reads", async () => {
  const pins = JSON.parse(await readFile(new URL("../../images/pylon/pins.json", import.meta.url), "utf8")) as Record<string, unknown>;
  assert.equal(buildPinsSchema.parse(pins).codex, pins.codex);
  for (const name of ["codex", "codexSha256", "codexLinuxX64Sha256"]) {
    const { [name]: _, ...without } = pins;
    assert.equal(buildPinsSchema.safeParse(without).success, false, `a build without ${name} is refused`);
  }
  const { codex: _, codexSha256: __, codexLinuxX64Sha256: ___, ...before } = pins;
  assert.ok(pinsSchema.safeParse(before).success, "an image's manifest from before Codex was pinned");
  for (const name of ["go", "goSha256", "task", "taskSha256", "pnpm"]) {
    const { [name]: _, ...without } = pins;
    assert.equal(buildPinsSchema.safeParse(without).success, false, `a build without ${name} is refused`);
  }
  const { go: _g, goSha256: _gs, task: _t, taskSha256: _ts, pnpm: _p, ...beforeToolchains } = pins;
  assert.ok(pinsSchema.safeParse(beforeToolchains).success, "an image's manifest from before Go/task/pnpm were pinned");
});

test("every pin a build takes is in exactly one tool's group, so imagePins can override it", () => {
  const grouped: string[] = Object.values(pinGroups).flat();
  assert.deepEqual(grouped.toSorted(), Object.keys(buildPinsSchema.shape).toSorted());
});
