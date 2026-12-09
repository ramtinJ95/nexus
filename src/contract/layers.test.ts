import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const src = resolve(import.meta.dirname, "..");
const all = readdirSync(import.meta.dirname).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"));
/** The parsers need zod, so they stay in -parse.ts files, which only Node loads. */
const bundled = all.filter((file) => !file.endsWith("-parse.ts"));
const parsers = all.filter((file) => file.endsWith("-parse.ts"));
/** `import … from`, a bare `import "x"`, or a dynamic `import("x")`, but not `import type`. */
const runtimeImport = /^import\s+(?!type\s)[^;]*?\bfrom\s+["']([^"']+)["']|^import\s+["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']/gm;
/** Every static or dynamic import/export specifier, `import type` and `export type` included. */
const anySpecifier = /(?:\bfrom\s+|\bimport\s+|\bimport\s*\(\s*)["']([^"']+)["']/g;
const allowedDirs = new Set(["contract", "util", "protocol", "foundation"]);
const allowedPackages = new Set(["zod", "@earendil-works/pi-durable"]);

test("src/contract imports nothing at run time beyond itself and src/util, so a browser can bundle it, its parsers aside", () => {
  const outside = bundled.flatMap((file) => [...readFileSync(join(import.meta.dirname, file), "utf8").matchAll(runtimeImport)]
    .map((match) => match[1] ?? match[2] ?? match[3]!)
    .map((target) => target.startsWith(".") ? relative(src, resolve(import.meta.dirname, target)) : target)
    .filter((target) => dirname(target) !== "contract" && dirname(target) !== "util")
    .map((target) => `${file} imports ${target}`));
  assert.deepEqual(outside, []);
  assert.ok(["threads.ts", "route.ts", "pylon.ts", "streams.ts", "watch.ts", "release.ts", "reports.ts", "projects.ts", "reviews.ts"].every((file) => bundled.includes(file)));
});

test("src/contract is a leaf: no file, parsers included, imports outside contract, util, protocol, foundation, zod, or pi-durable, type-only imports included", () => {
  const outside = all.flatMap((file) => [...readFileSync(join(import.meta.dirname, file), "utf8").matchAll(anySpecifier)]
    .map((match) => match[1]!)
    .filter((target) => {
      if (!target.startsWith(".")) return !allowedPackages.has(target);
      return !allowedDirs.has(dirname(relative(src, resolve(import.meta.dirname, target))));
    })
    .map((target) => `${file} imports ${target}`));
  assert.deepEqual(outside, []);
  const parserRuntime = parsers.flatMap((file) => [...readFileSync(join(import.meta.dirname, file), "utf8").matchAll(runtimeImport)]
    .map((match) => match[1] ?? match[2] ?? match[3]!)
    .filter((target) => {
      if (!target.startsWith(".")) return target !== "zod";
      return !allowedDirs.has(dirname(relative(src, resolve(import.meta.dirname, target))));
    })
    .map((target) => `${file} imports ${target}`));
  assert.deepEqual(parserRuntime, []);
});
