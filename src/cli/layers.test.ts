import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const src = resolve(import.meta.dirname, "..");
const files = readdirSync(import.meta.dirname, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"));
/** `import … from`, `import type … from`, a bare `import "x"`, or a dynamic `import("x")`. */
const anyImport = /^import\s[^;]*?\bfrom\s+["']([^"']+)["']|^import\s+["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']/gm;
/** Static value imports only (excludes `import type` and dynamic `import()`). */
const staticValueImport = /^import\s+(?!type\b)[^;]*?\bfrom\s+["']([^"']+)["']|^import\s+["']([^"']+)["']/gm;

test("src/cli imports nothing from src/control, types included, so the CLI renders what the API serves", () => {
  const control = files.flatMap((file) => [...readFileSync(join(import.meta.dirname, file), "utf8").matchAll(anyImport)]
    .map((match) => relative(src, resolve(dirname(join(import.meta.dirname, file)), match[1] ?? match[2] ?? match[3]!)))
    .filter((target) => target.startsWith("control/"))
    .map((target) => `${file} imports ${target}`));
  assert.deepEqual(control, []);
});

test("src/cli/errors.ts does no Node I/O and imports nothing from src/cli/", () => {
  const source = readFileSync(join(import.meta.dirname, "errors.ts"), "utf8");
  const bad = [...source.matchAll(anyImport)]
    .map((match) => match[1] ?? match[2] ?? match[3]!)
    .filter((specifier) => specifier.startsWith("node:") || specifier.startsWith("./"));
  assert.deepEqual(bad, []);
});

test("main.ts is the only file in src/cli/ (outside commands/) that imports commands/", () => {
  const importers = files
    .filter((file) => !file.startsWith("commands/"))
    .filter((file) => [...readFileSync(join(import.meta.dirname, file), "utf8").matchAll(anyImport)]
      .some((match) => (match[1] ?? match[2] ?? match[3]!).startsWith("./commands/")));
  assert.deepEqual(importers, ["main.ts"]);
});

test("no non-interactive CLI module eagerly imports prompt.ts, node:readline or node:stream/consumers", () => {
  const eager = files
    .filter((file) => file !== "prompt.ts")
    .flatMap((file) => [...readFileSync(join(import.meta.dirname, file), "utf8").matchAll(staticValueImport)]
      .map((match) => match[1] ?? match[2]!)
      .filter((specifier) => specifier === "node:readline" || specifier === "node:stream/consumers" || specifier.endsWith("/prompt.ts") || specifier === "./prompt.ts")
      .map((specifier) => `${file} statically imports ${specifier}`));
  assert.deepEqual(eager, []);
});
