import assert from "node:assert/strict";
import { chmod, mkdir, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { tempDir } from "../test-support/kit.ts";
import { bearerMatches, newProbeKey, parseProbeKey, readProbeKey, writeProbeKeyFile } from "./probe-key.ts";

test("newProbeKey generates a valid 64-hex key and parseProbeKey rejects short, padded, or malformed keys without echoing them", () => {
  const key = newProbeKey();
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(parseProbeKey("/etc/nexus/probe-key", `  ${key}\n`), key);
  assert.equal(parseProbeKey("/etc/nexus/probe-key", `${"A".repeat(42)}==`), `${"A".repeat(42)}==`);
  assert.throws(() => parseProbeKey("/etc/nexus/probe-key", `${"A".repeat(42)}===`), /32 to 256/);
  assert.throws(() => parseProbeKey("/etc/nexus/probe-key", "too-short-secret"), (err: Error) => /32 to 256/.test(err.message) && !err.message.includes("too-short-secret"));
  assert.throws(() => parseProbeKey("/etc/nexus/probe-key", "a".repeat(30) + " bad space"), (err: Error) => /32 to 256/.test(err.message) && !err.message.includes("bad space"));
});

test("bearerMatches checks Bearer prefix and matches in constant time", () => {
  const key = newProbeKey();
  const wrong = `${key.slice(0, -1)}${key.endsWith("0") ? "1" : "0"}`;
  assert.equal(bearerMatches(`Bearer ${key}`, key), true);
  assert.equal(bearerMatches(`Bearer ${wrong}`, key), false);
  assert.equal(bearerMatches(`Basic ${key}`, key), false);
  assert.equal(bearerMatches(key, key), false);
  assert.equal(bearerMatches(undefined, key), false);
  assert.equal(bearerMatches(`Bearer ${"a".repeat(300)}`, key), false);
});

test("writeProbeKeyFile writes mode 0600 and readProbeKey refuses world-readable files and directories", async () => {
  const dir = await tempDir("nexus-probe-key-");
  const key = newProbeKey();
  const path = join(dir, "nested", "probe-key");
  await writeProbeKeyFile(path, key);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(await readProbeKey(path), key);

  await chmod(path, 0o640);
  assert.equal(await readProbeKey(path), key);

  await chmod(path, 0o644);
  await assert.rejects(readProbeKey(path), /mode 644.*chmod o-rwx/);

  await chmod(path, 0o602);
  await assert.rejects(readProbeKey(path), /mode 602.*chmod o-rwx/);

  const subdir = join(dir, "a-dir");
  await mkdir(subdir, { mode: 0o700 });
  await assert.rejects(readProbeKey(subdir), /not a regular file/);

  await chmod(path, 0o600);
  const link = join(dir, "link-key");
  await symlink(path, link);
  await assert.rejects(readProbeKey(link), /not a regular file/);

  const bad = join(dir, "bad-key");
  await writeFile(bad, "short\n", { mode: 0o600 });
  await assert.rejects(readProbeKey(bad), /32 to 256/);
});
