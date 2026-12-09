import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { allSpecifiers } from "../test-support/specifiers.ts";

const src = resolve(import.meta.dirname, "..");
const protocol = readdirSync(import.meta.dirname).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"));

test("src/protocol imports only Node, zod, the image's guest contract, src/util, src/foundation, and itself, type-only imports included", () => {
  const outside = new Set(protocol.flatMap((file) => allSpecifiers(readFileSync(join(import.meta.dirname, file), "utf8"))
    .filter((target) => !target.startsWith("node:") && target !== "zod")
    .map((target) => relative(src, resolve(import.meta.dirname, target)))
    .filter((target) => dirname(target) !== "protocol" && dirname(target) !== "util" && dirname(target) !== "foundation")));
  assert.deepEqual([...outside].sort(), ["../images/pylon/nexus-contract.ts"]);
});
