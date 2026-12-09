import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const src = resolve(import.meta.dirname, "..");
const files = readdirSync(import.meta.dirname).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"));
const specifier = /(?:\bfrom\s+|\bimport\s+|\bimport\s*\(\s*)["']([^"']+)["']/g;

test("src/util is a browser-safe leaf: no node: imports and nothing outside src/util, type-only imports included", () => {
  const outside = files.flatMap((file) => [...readFileSync(join(import.meta.dirname, file), "utf8").matchAll(specifier)]
    .map((match) => match[1]!)
    .filter((target) => {
      if (!target.startsWith(".")) return true;
      return dirname(relative(src, resolve(import.meta.dirname, target))) !== "util";
    })
    .map((target) => `${file} imports ${target}`));
  assert.deepEqual(outside, []);
});
