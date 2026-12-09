import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { bundleIdOf } from "../setup-bundle.ts";
import type { Person } from "../foundation/ids.ts";
import type { SetupBundle } from "../contract/setup.ts";
import { tempDir } from "../test-support/kit.ts";
import { personJsonPath } from "./person-files.ts";
import { keyedReadWriteLock, setupStore } from "./setups.ts";

const dir = await tempDir("nexus-setups-");
const alice = "alice@example.com" as Person;

test("reads of a key run side by side, a write waits for the reads ahead of it and runs alone, and a read asked after a waiting write waits for it", async () => {
  const lock = keyedReadWriteLock<Person>();
  const order: string[] = [];
  const held = (name: string) => {
    const done = Promise.withResolvers<void>();
    return { done, work: async () => { order.push(`${name} began`); await done.promise; order.push(`${name} ended`); } };
  };
  const [r1, r2, w, r3] = [held("read 1"), held("read 2"), held("write"), held("read 3")];
  const running = [lock.read(alice, r1.work), lock.read(alice, r2.work), lock.write(alice, w.work), lock.read(alice, r3.work)];
  const other = lock.write("bob@example.com" as Person, async () => { order.push("bob's write"); });
  await other;
  assert.deepEqual(order, ["read 1 began", "read 2 began", "bob's write"], "both reads run at once, and another key waits for neither");
  r1.done.resolve();
  r2.done.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order.slice(3), ["read 1 ended", "read 2 ended", "write began"], "the write runs once both reads end, and the read after it waits");
  w.done.resolve();
  r3.done.resolve();
  await Promise.all(running);
  assert.deepEqual(order.slice(6), ["write ended", "read 3 began", "read 3 ended"]);
});

test("a failed write lets the next waiter run", async () => {
  const lock = keyedReadWriteLock<Person>();
  await assert.rejects(lock.write(alice, async () => { throw new Error("the disk is full"); }), /the disk is full/);
  assert.equal(await lock.read(alice, async () => "read"), "read");
});

/** A bundle of `mib` MiB that compresses poorly, as built plugins do. */
const bigBundle = (mib: number): SetupBundle => ({
  plugins: [], skills: { "claude-code": ["big"] },
  files: Array.from({ length: mib }, (_, i) => ({ path: `skills/claude-code/big/part-${i}.txt`, content: randomBytes(768 * 1024).toString("base64") })),
});

/** The longest the event loop went without running a timer while `work` ran, in ms. */
async function longestStall(work: () => Promise<unknown>): Promise<number> {
  let last = performance.now();
  let longest = 0;
  const ticker = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 1);
  try {
    last = performance.now();
    await work();
    longest = Math.max(longest, performance.now() - last);
  } finally {
    clearInterval(ticker);
  }
  return longest;
}

test("a put of a bundle of several MiB is compressed off the event loop, and its archive reads back", async () => {
  const store = setupStore(join(dir, randomUUID()));
  const bundle = bigBundle(6);
  const id = bundleIdOf(bundle);
  const json = JSON.stringify(bundle);
  const started = performance.now();
  gzipSync(json);
  const syncMs = performance.now() - started;
  const stall = await longestStall(() => store.putBundle(alice, bundle, id));
  assert.ok(stall < syncMs / 2, `the event loop stalled ${stall.toFixed(1)} ms, and compressing on it takes ${syncMs.toFixed(1)} ms`);
  await store.sync(alice, { files: [], leftOut: [], bundle: { id, plugins: [], skills: { "claude-code": ["big"] }, leftOut: [], bytes: 0, sha256: "0".repeat(64) } }, 0);
  const frozen = await store.frozen(alice);
  assert.deepEqual(frozen.bundle, { id, sha256: "0".repeat(64) }, "a start's read holds the bundle's ID and sha256, not its archive");
  const archive = await store.bundleArchive(alice, id);
  assert.deepEqual(JSON.parse(gunzipSync(archive!).toString("utf8")).files.length, 6);
  assert.deepEqual((await store.bundle(alice, id))?.bundle.skills, { "claude-code": ["big"] });
});

test("a start's read during a sync sees the setup from before it or after it, never a mix, and the archive of a bundle a sync dropped reads as null", async () => {
  const store = setupStore(join(dir, randomUUID()));
  const [b1, b2] = [{ plugins: [], skills: { "claude-code": ["one"] }, files: [] }, { plugins: [], skills: { "claude-code": ["two"] }, files: [] }];
  const [id1, id2] = [bundleIdOf(b1), bundleIdOf(b2)];
  const ref = (id: typeof id1) => ({ id, plugins: [], skills: {}, leftOut: [], bytes: 0, sha256: id.repeat(4) });
  await store.putBundle(alice, b1, id1);
  await store.sync(alice, { files: [{ path: "a", content: "1" }], leftOut: [], bundle: ref(id1) }, 0);
  await store.putBundle(alice, b2, id2);
  const [before, , after] = await Promise.all([store.frozen(alice), store.sync(alice, { files: [{ path: "a", content: "2" }], leftOut: [], bundle: ref(id2) }, 1), store.frozen(alice)]);
  assert.deepEqual([before.files[0]?.content, before.bundle?.id], ["1", id1]);
  assert.deepEqual([after.files[0]?.content, after.bundle?.id], ["2", id2]);
  assert.equal(await store.bundleArchive(alice, id1), null);
  assert.notEqual(await store.bundleArchive(alice, id2), null);
});

test("a put of a bundle a sync is dropping meanwhile waits for the sync and writes the archive again, so a sync naming it then is stored", async () => {
  const store = setupStore(join(dir, randomUUID()));
  const [b1, b2] = [{ plugins: [], skills: { "claude-code": ["one"] }, files: [] }, { plugins: [], skills: { "claude-code": ["two"] }, files: [] }];
  const [id1, id2] = [bundleIdOf(b1), bundleIdOf(b2)];
  const ref = (id: typeof id1) => ({ id, plugins: [], skills: {}, leftOut: [], bytes: 0, sha256: id.repeat(4) });
  await store.putBundle(alice, b1, id1);
  await store.sync(alice, { files: [], leftOut: [], bundle: ref(id1) }, 0);
  await store.putBundle(alice, b2, id2);
  // The sync naming the first bundle drops the second, while the person's next put of the second runs beside it.
  await Promise.all([store.sync(alice, { files: [], leftOut: [], bundle: ref(id1) }, 1), store.putBundle(alice, b2, id2)]);
  assert.notEqual(await store.bundleArchive(alice, id2), null, "the put came after the drop, so the archive is there");
  await store.sync(alice, { files: [], leftOut: [], bundle: ref(id2) }, 2);
  assert.equal((await store.frozen(alice)).bundle?.id, id2);
});

test("promptPrefix persists by harness on its own, stays when omitted, and clears on explicit null or {}", async () => {
  const storeDir = join(dir, randomUUID());
  const store = setupStore(storeDir);
  const op = "operator" as Person;
  const prefixes = { "claude-code": "/work-mode", pi: "/plan" };
  await store.sync(op, { files: [], leftOut: [], bundle: null, promptPrefix: prefixes }, 1);
  assert.deepEqual(await store.stored(op), { files: [], leftOut: [], bundle: null, promptPrefix: prefixes });
  assert.deepEqual(await store.frozen(op), { files: [], bundle: null, promptPrefix: prefixes });
  // A sync omitting promptPrefix preserves the stored prefixes.
  await store.sync(op, { files: [{ path: ".claude/CLAUDE.md", content: "hi\n" }], leftOut: [], bundle: null }, 2);
  assert.deepEqual((await store.stored(op)).promptPrefix, prefixes);
  assert.deepEqual((await store.frozen(op)).promptPrefix, prefixes);
  await store.sync(op, { files: [], leftOut: [], bundle: null, promptPrefix: null }, 3);
  assert.deepEqual(await store.stored(op), { files: [], leftOut: [], bundle: null });
  assert.deepEqual(await store.frozen(op), { files: [], bundle: null, promptPrefix: null });
  await store.sync(op, { files: [{ path: ".claude/CLAUDE.md", content: "hi\n" }], leftOut: [], bundle: null, promptPrefix: prefixes }, 4);
  await store.sync(op, { files: [{ path: ".claude/CLAUDE.md", content: "hi\n" }], leftOut: [], bundle: null, promptPrefix: {} }, 5);
  assert.equal((await store.stored(op)).promptPrefix, undefined);
});

test("a setup stored before 0.102.0 keeps its claudePromptPrefix as Claude Code's prefix, which the next sync stores so", async () => {
  const at = join(dir, randomUUID());
  await mkdir(at, { recursive: true });
  const file = personJsonPath(at, alice);
  await writeFile(file, `${JSON.stringify({ files: { ".claude/CLAUDE.md": { content: "hi\n", changedAt: 1 } }, leftOut: [], bundle: null, claudePromptPrefix: "/work-mode" })}\n`);
  const store = setupStore(at);
  assert.deepEqual((await store.stored(alice)).promptPrefix, { "claude-code": "/work-mode" });
  assert.deepEqual((await store.frozen(alice)).promptPrefix, { "claude-code": "/work-mode" });
  await store.sync(alice, { files: [{ path: ".claude/CLAUDE.md", content: "hi\n" }], leftOut: [], bundle: null }, 2);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { files: { ".claude/CLAUDE.md": { content: "hi\n", changedAt: 1 } }, leftOut: [], bundle: null, promptPrefix: { "claude-code": "/work-mode" } });
  await writeFile(file, `${JSON.stringify({ files: {}, leftOut: [], claudePromptPrefix: null })}\n`);
  assert.equal((await setupStore(at).stored(alice)).promptPrefix, undefined);
});

test("a bundle stored before 0.100.0, with Claude Code's skills as an array and Codex's as codexSkills, shows each under its harness", async () => {
  const at = join(dir, randomUUID());
  await mkdir(at, { recursive: true });
  const id = bundleIdOf({ plugins: [], skills: { codex: ["grilling"] }, files: [] });
  const old = { id, plugins: [], skills: ["tdd"], codexSkills: ["grilling"], leftOut: [], bytes: 7, sha256: "0".repeat(64) };
  await writeFile(personJsonPath(at, alice), `${JSON.stringify({ files: {}, leftOut: [], bundle: old })}\n`);
  assert.deepEqual((await setupStore(at).stored(alice)).bundle, { id, plugins: [], skills: { "claude-code": ["tdd"], codex: ["grilling"] }, leftOut: [], bytes: 7 });
  await writeFile(personJsonPath(at, alice), `${JSON.stringify({ files: {}, leftOut: [], bundle: { ...old, skills: [], codexSkills: undefined } })}\n`);
  assert.deepEqual((await setupStore(at).stored(alice)).bundle?.skills, {});
});
