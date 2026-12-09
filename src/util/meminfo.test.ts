import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMeminfoKiB } from "./meminfo.ts";

test("parseMeminfoKiB extracts kB fields and ignores non-kB or malformed lines", () => {
  const parsed = parseMeminfoKiB([
    "MemTotal:       16384000 kB",
    "MemFree:         2048000 kB",
    "MemAvailable:    8192000  kB",
    "HugePages_Total:       0",
    "MalformedLine",
    "",
  ].join("\n"));
  assert.equal(parsed.get("MemTotal"), 16384000);
  assert.equal(parsed.get("MemFree"), 2048000);
  assert.equal(parsed.get("MemAvailable"), 8192000);
  assert.equal(parsed.has("HugePages_Total"), false);
  assert.equal(parsed.size, 3);
});
