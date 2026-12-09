import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const api = resolve(import.meta.dirname, "../api");
const files = readdirSync(import.meta.dirname).filter((file) => /\.[jt]s$/.test(file) && !/\.test\.[jt]s$/.test(file));
const specifier = /(?:\bfrom\s+|\bimport\s+|\bimport\s*\(\s*)["']([^"']+)["']/g;

test("src/control/dashboard does not import from src/control/api, type-only imports included", () => {
  const forbidden = files.flatMap((file) => [...readFileSync(join(import.meta.dirname, file), "utf8").matchAll(specifier)]
    .map((match) => match[1]!)
    .filter((target) => target.startsWith(".") && !relative(api, resolve(import.meta.dirname, target)).startsWith(".."))
    .map((target) => `${file} imports ${target}`));
  assert.deepEqual(forbidden, []);
});
