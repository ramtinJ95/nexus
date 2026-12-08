import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const src = resolve(import.meta.dirname, "..");
const files = readdirSync(import.meta.dirname).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"));
const specifier = /(?:\bfrom\s+|\bimport\s+|\bimport\s*\(\s*)["']([^"']+)["']/g;

test("src/foundation is a Node-only leaf: imports only Node, zod, src/util, and itself, type-only imports included", () => {
  const outside = files.flatMap((file) => [...readFileSync(join(import.meta.dirname, file), "utf8").matchAll(specifier)]
    .map((match) => match[1]!)
    .filter((target) => !target.startsWith("node:") && target !== "zod")
    .filter((target) => {
      if (!target.startsWith(".")) return true;
      const dir = dirname(relative(src, resolve(import.meta.dirname, target)));
      return dir !== "foundation" && dir !== "util";
    })
    .map((target) => `${file} imports ${target}`));
  assert.deepEqual(outside, []);
});
