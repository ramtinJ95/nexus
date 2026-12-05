import { after, test } from "node:test";
import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { tempDir } from "./kit.ts";

// Made at load, as src/test-support/api-kit.ts makes its database directory.
const dir = await tempDir("nexus-temp-dir-");
// node:test runs the file's after hooks once the tests it holds so far end, so a top-level await between tests, as
// src/cli/nexus-watch.test.ts has, lets them run before the tests after it exist.
const hooksRan = new Promise<void>((resolve) => { after(() => resolve()); });

test("a test before a top-level await", () => {});

await hooksRan;

test("a directory made at load outlives the file's after hooks, though node runs them before the file's last test", async () => {
  assert.ok((await stat(dir)).isDirectory());
});
