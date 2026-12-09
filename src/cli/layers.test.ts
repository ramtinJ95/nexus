import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { allSpecifiers, runtimeSpecifiers } from "../test-support/specifiers.ts";

const src = resolve(import.meta.dirname, "..");
const files = readdirSync(import.meta.dirname, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"));

test("src/cli imports nothing from src/control, types included, so the CLI renders what the API serves", () => {
  const control = files.flatMap((file) => allSpecifiers(readFileSync(join(import.meta.dirname, file), "utf8"))
    .map((specifier) => relative(src, resolve(dirname(join(import.meta.dirname, file)), specifier)))
    .filter((target) => target.startsWith("control/"))
    .map((target) => `${file} imports ${target}`));
  assert.deepEqual(control, []);
});

test("src/cli/errors.ts does no Node I/O and imports nothing from src/cli/", () => {
  const source = readFileSync(join(import.meta.dirname, "errors.ts"), "utf8");
  const bad = allSpecifiers(source)
    .filter((specifier) => specifier.startsWith("node:") || specifier.startsWith("./"));
  assert.deepEqual(bad, []);
});

test("main.ts is the only file in src/cli/ (outside commands/) that imports commands/", () => {
  const importers = files
    .filter((file) => !file.startsWith("commands/"))
    .filter((file) => allSpecifiers(readFileSync(join(import.meta.dirname, file), "utf8"))
      .some((specifier) => specifier.startsWith("./commands/")));
  assert.deepEqual(importers, ["main.ts"]);
});

test("no non-interactive CLI module eagerly imports prompt.ts, node:readline or node:stream/consumers", () => {
  const eager = files
    .filter((file) => file !== "prompt.ts")
    .flatMap((file) => runtimeSpecifiers(readFileSync(join(import.meta.dirname, file), "utf8"), { dynamic: false })
      .filter((specifier) => specifier === "node:readline" || specifier === "node:stream/consumers" || specifier.endsWith("/prompt.ts") || specifier === "./prompt.ts")
      .map((specifier) => `${file} statically imports ${specifier}`));
  assert.deepEqual(eager, []);
});
