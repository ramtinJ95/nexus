import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test, type TestContext } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import fs, { chmod, mkdir, open, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { NodeName, ProjectId } from "../foundation/ids.ts";
import { tempDir } from "../test-support/kit.ts";
import { backup, check, failedRun, heldElsewhere, kept, nameOf, restore, restoreFile, runBackup, verify } from "./backup.ts";
import { backedUpAt, backupEveryMs, readBackupStatus } from "./backup-status.ts";
import { parseConfig } from "./config.ts";
import { openRegistry } from "./registry.ts";
import { harnessSchema } from "./schema.ts";

test("the timer backs up every 6 hours, the period the doctor's backup check and the kept count read, and a run keeps a week of backups", async () => {
  const timer = await readFile(resolve(import.meta.dirname, "../../deploy/nexus-backup.timer"), "utf8");
  assert.match(timer, /^OnCalendar=\*-\*-\* 00\/6:00:00$/m);
  assert.match(timer, /^RandomizedDelaySec=10min$/m);
  assert.match(timer, /^Persistent=true$/m);
  assert.equal(backupEveryMs, 6 * 60 * 60_000);
  assert.equal(kept, 28);
});

const project = (id: string) => ({
  id: id as ProjectId, repoUrl: "https://github.com/acme/repo.git", defaultBranch: "main", defaultNode: "node-a" as NodeName,
  resources: { cpus: 1, memoryGiB: 4, diskGiB: 10 }, allowedHosts: [], secrets: [], logins: [], preSetup: null,
});

/** A throwaway control plane's state: a registry and harness storage left open, its credentials and an /etc/nexus. */
async function controlPlane(t: TestContext) {
  const dir = await tempDir("nexus-backup-", t);
  const state = join(dir, "var-lib-nexus-control");
  const etc = join(dir, "etc-nexus");
  const root = join(dir, "backups");
  await mkdir(state);
  await mkdir(join(etc, "keys"), { recursive: true });
  const paths = { db: join(state, "registry.db"), storage: join(state, "harness.sqlite"), credentials: join(state, "harness-credentials.json") };
  const config = parseConfig(JSON.stringify({
    db: paths.db,
    listen: { host: "127.0.0.1", port: 0, hostnames: ["localhost"] },
    self: { tailnetNodeId: "nSelf" },
    nodes: [{ name: "node-a", tailnetHost: "node-a.example.ts.net", tailnetNodeId: "nSelf" }],
    callers: [],
    dotfiles: { repo: "https://github.com/acme/dotfiles.git", ref: "main" },
    harness: { storage: paths.storage, credentials: paths.credentials, model: { provider: "openai", modelId: "gpt-6-astra" } },
  }));
  await writeFile(paths.credentials, '{"deviceId":"d","credentials":{"openai":{}}}\n', { mode: 0o600 });
  await writeFile(join(etc, "control.json"), "{}\n", { mode: 0o644 });
  await writeFile(join(etc, "secrets.env"), "GH_TOKEN=b\n", { mode: 0o640 });
  await writeFile(join(etc, "keys", "git_ed25519"), "a key\n");
  await chmod(join(etc, "keys", "git_ed25519"), 0o400);
  const registry = openRegistry(paths.db);
  registry.projects.createProject(project("before"));
  const storage = await openNodeSqliteStorage(paths.storage);
  let running = true;
  const stop = async () => {
    if (!running) return;
    running = false;
    registry.close();
    await storage.close(context);
  };
  t.after(stop);
  const day = (n: number) => new Date(Date.UTC(2026, 9, n, 3, 0, 0));
  const run = (now: Date) => backup({ config, root, etc, now, keep: 7 });
  return { dir, root, etc, paths, config, registry, day, run, stop };
}

const tables = (path: string) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((r) => r.name); } finally { db.close(); }
};
const mode = async (path: string) => (await stat(path)).mode & 0o777;
const stopped = async () => "inactive";

test("a backup copies the live databases consistently and every file, private to root, with a manifest of each", async (t) => {
  const m = await controlPlane(t);
  const dir = await m.run(m.day(1));
  assert.equal(await mode(m.root), 0o700);
  assert.equal(await mode(dir), 0o700);
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.entries.map((e: { name: string }) => e.name).sort(), [
    "etc/control.json", "etc/keys/git_ed25519", "etc/secrets.env", "harness-credentials.json", "harness.sqlite", "registry.db",
  ]);
  for (const entry of manifest.entries) {
    assert.equal(await mode(join(dir, entry.name)), 0o600, entry.name);
    assert.equal(entry.size, (await stat(join(dir, entry.name))).size);
    assert.match(entry.sha256, /^[0-9a-f]{64}$/);
  }
  assert.equal(manifest.entries.find((e: { name: string }) => e.name === "etc/secrets.env").mode, 0o640);
  // The registry is still open, and its project lives in the WAL, not yet in the database file.
  const copy = openRegistry(join(dir, "registry.db"));
  assert.ok(copy.projects.project("before" as ProjectId));
  copy.close();
  assert.deepEqual(tables(join(dir, "harness.sqlite")), tables(m.paths.storage));
  assert.equal(await readFile(join(dir, "etc/keys/git_ed25519"), "utf8"), "a key\n");
});

test("check reports the newest complete backup's age and whether it verifies, and passes over an incomplete one", async (t) => {
  const m = await controlPlane(t);
  assert.deepEqual(await check({ root: m.root, now: m.day(1) }), { verified: false, reason: `no complete backup in ${m.root}` });
  await m.run(m.day(1));
  const second = await m.run(m.day(2));
  await mkdir(join(m.root, nameOf(m.day(3))));
  const now = new Date(m.day(2).getTime() + 90 * 60_000);
  assert.deepEqual(await check({ root: m.root, now }), { verified: true, name: nameOf(m.day(2)), createdAt: m.day(2).toISOString(), ageMs: 90 * 60_000 });
  await writeFile(join(second, "harness-credentials.json"), '{"deviceId":"e","credentials":{"openai":{}}}\n');
  const tampered = await check({ root: m.root, now });
  assert.equal(tampered.verified, false);
  assert.match(tampered.reason!, /harness-credentials\.json/);
});

test("a failed run's status names the newest backup that remains and whether it verifies, and no path, content or error text", async (t) => {
  const m = await controlPlane(t);
  assert.deepEqual(await failedRun(m.root, m.day(1)), { ranAt: m.day(1).toISOString(), succeeded: false, newest: null });
  const kept = await m.run(m.day(1));
  assert.deepEqual(await failedRun(m.root, m.day(2)), { ranAt: m.day(2).toISOString(), succeeded: false, newest: { name: nameOf(m.day(1)), verified: true, createdAt: m.day(1).toISOString() } });
  await writeFile(join(kept, "harness-credentials.json"), '{"deviceId":"e","credentials":{"openai":{}}}\n');
  assert.deepEqual(await failedRun(m.root, m.day(2)), { ranAt: m.day(2).toISOString(), succeeded: false, newest: { name: nameOf(m.day(1)), verified: false, createdAt: null } });
});

test("a backup run's own result decides the unit's: a status not written is logged after a good backup, and a config that does not read is recorded as a failed run", async (t) => {
  const m = await controlPlane(t);
  const configPath = join(m.dir, "control.json");
  await writeFile(configPath, JSON.stringify(m.config));
  await mkdir(join(m.dir, "elsewhere"));
  await symlink(join(m.dir, "elsewhere"), join(m.dir, "linked"));
  const logged: string[] = [];
  const run = (over: { configPath?: string; statusFile?: string; now: Date }) => runBackup({ configPath, root: m.root, etc: m.etc, statusFile: join(m.dir, "status", "status.json"), keep: 7, log: (line) => logged.push(line), ...over });
  const dir = await run({ statusFile: join(m.dir, "linked", "status.json"), now: m.day(1) });
  assert.equal(dir, join(m.root, nameOf(m.day(1))), "the backup succeeded though its status could not be written");
  assert.match(logged.join("\n"), /the status for nexus doctor was not written to .*linked\/status\.json: .*is a link/);
  const statusFile = join(m.dir, "status", "status.json");
  await run({ now: m.day(2) });
  assert.deepEqual(await readBackupStatus(statusFile), { ranAt: m.day(2).toISOString(), succeeded: true, newest: { name: nameOf(m.day(2)), verified: true, createdAt: m.day(2).toISOString() } });
  await assert.rejects(run({ configPath: join(m.dir, "missing.json"), now: m.day(3) }), /missing\.json/);
  assert.deepEqual(await readBackupStatus(statusFile), { ranAt: m.day(3).toISOString(), succeeded: false, newest: { name: nameOf(m.day(2)), verified: true, createdAt: m.day(2).toISOString() } });
});

test("the backup a kept disk waits on is the newest that verified, from when its run began: a failed run keeps the one before, and a status with none gives none", async (t) => {
  const m = await controlPlane(t);
  const configPath = join(m.dir, "control.json");
  await writeFile(configPath, JSON.stringify(m.config));
  const statusFile = join(m.dir, "status", "status.json");
  const run = (now: Date, path = configPath) => runBackup({ configPath: path, root: m.root, etc: m.etc, statusFile, keep: 7, log: () => {}, now });
  assert.equal(backedUpAt(await readBackupStatus(statusFile)), null, "no run yet");
  await run(m.day(1));
  assert.equal(backedUpAt(await readBackupStatus(statusFile)), m.day(1).getTime());
  await assert.rejects(run(m.day(2), join(m.dir, "missing.json")));
  assert.equal(backedUpAt(await readBackupStatus(statusFile)), m.day(1).getTime(), "a failed run leaves the backup before it");
  assert.equal(backedUpAt({ ranAt: m.day(3).toISOString(), succeeded: false, newest: { name: nameOf(m.day(1)), verified: false, createdAt: null } }), null, "one that no longer verifies counts for nothing");
  assert.equal(backedUpAt({ ranAt: m.day(3).toISOString(), succeeded: false, newest: null }), null);
  assert.equal(backedUpAt({ unreadable: "EACCES" }), null);
});

test("a new backup that verifies leaves the newest 7 and no leftover, and a failed one leaves the earlier ones and nothing of its own", async (t) => {
  const m = await controlPlane(t);
  for (let n = 1; n <= 7; n++) await m.run(m.day(n));
  await mkdir(join(m.root, nameOf(m.day(8))));
  await m.run(m.day(9));
  const names = (n: number[]) => n.map((d) => nameOf(m.day(d)));
  assert.deepEqual((await readdir(m.root)).sort(), names([2, 3, 4, 5, 6, 7, 9]));

  await rm(m.paths.credentials);
  await assert.rejects(m.run(m.day(10)), /harness-credentials\.json is missing/);
  await writeFile(m.paths.credentials, "{}\n");
  await symlink(m.paths.credentials, join(m.etc, "linked"));
  await assert.rejects(m.run(m.day(11)), /linked is not a regular file/);
  assert.deepEqual((await readdir(m.root)).sort(), names([2, 3, 4, 5, 6, 7, 9]));
});

test("restore refuses while the control plane or the deployer runs, and refuses a backup that does not verify", async (t) => {
  const m = await controlPlane(t);
  const dir = await m.run(m.day(1));
  for (const unit of ["nexus-control.service", "nexus-deployer.service", "nexus-deployer.timer", "nexus-backup.service", "nexus-backup.timer"]) {
    const unitState = async (u: string) => u === unit ? "active" : "inactive";
    await assert.rejects(restore({ root: m.root, name: nameOf(m.day(1)), unitState }), new RegExp(`${unit} is active`));
  }
  await assert.rejects(restore({ root: m.root, name: "../backups", unitState: stopped }), /not a backup's name/);
  await rm(join(dir, "manifest.json"));
  await assert.rejects(restore({ root: m.root, name: nameOf(m.day(1)), unitState: stopped }), /does not verify/);
  assert.ok(m.registry.projects.project("before" as ProjectId), "nothing was restored");
});

test("restore refuses while the path unit that starts the deployer on a wake is active", async (t) => {
  const m = await controlPlane(t);
  await m.run(m.day(1));
  const unitState = async (u: string) => u === "nexus-deployer.path" ? "active" : "inactive";
  await assert.rejects(restore({ root: m.root, name: nameOf(m.day(1)), unitState }), /nexus-deployer\.path is active/);
});

test("a restore that cannot put back every file changes none of them", async (t) => {
  const m = await controlPlane(t);
  await m.run(m.day(1));
  await m.stop();
  await writeFile(m.paths.credentials, "later\n");
  await rm(join(m.etc, "secrets.env"));
  await mkdir(join(m.etc, "secrets.env"));
  await assert.rejects(restore({ root: m.root, name: nameOf(m.day(1)), unitState: stopped }), /secrets\.env is a directory/);
  assert.equal(await readFile(m.paths.credentials, "utf8"), "later\n");
  await rm(join(m.etc, "secrets.env"), { recursive: true });
  await chmod(join(m.etc, "keys"), 0o500);
  await assert.rejects(restore({ root: m.root, name: nameOf(m.day(1)), unitState: stopped }), /EACCES/);
  await chmod(join(m.etc, "keys"), 0o700);
  assert.equal(await readFile(m.paths.credentials, "utf8"), "later\n");
  assert.deepEqual((await readdir(join(m.dir, "var-lib-nexus-control"))).filter((f) => f.includes(".restore-")), []);
});

test("a backup root that is a link is neither written to nor restored from", async (t) => {
  const m = await controlPlane(t);
  const elsewhere = join(m.dir, "elsewhere");
  await mkdir(elsewhere);
  await symlink(elsewhere, m.root);
  await assert.rejects(m.run(m.day(1)), /is a link/);
  assert.deepEqual(await readdir(elsewhere), []);
  await assert.rejects(restore({ root: m.root, name: nameOf(m.day(1)), unitState: stopped }), /is a link/);
});

test("a source that is a link or a FIFO is refused, as a database or as a file, and the run leaves nothing of its own", async (t) => {
  const m = await controlPlane(t);
  const rootOnly = join(m.dir, "root-only");
  await writeFile(rootOnly, "a secret of root's\n", { mode: 0o600 });
  await rm(m.paths.credentials);
  await symlink(rootOnly, m.paths.credentials);
  await assert.rejects(m.run(m.day(1)), /harness-credentials\.json is not a regular file/);
  await rm(m.paths.credentials);
  execFileSync("mkfifo", [m.paths.credentials]);
  await assert.rejects(m.run(m.day(2)), /harness-credentials\.json is not a regular file/);
  await rm(m.paths.credentials);
  await writeFile(m.paths.credentials, "{}\n", { mode: 0o600 });
  await m.stop();
  await rename(m.paths.db, join(m.dir, "another.db"));
  await symlink(join(m.dir, "another.db"), m.paths.db);
  await assert.rejects(m.run(m.day(3)), /registry\.db is not a regular file/);
  assert.deepEqual(await readdir(m.root), []);
});

test("a database is copied only when SQLite opened the file the backup opened without following a link", async (t) => {
  const dir = await tempDir("nexus-backup-held-", t);
  const path = join(dir, "registry.db");
  const rootOnly = join(dir, "root-only.db");
  for (const file of [path, rootOnly]) new DatabaseSync(file).close();
  const held = async () => {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const db = new DatabaseSync(path, { readOnly: true });
      try { return await heldElsewhere(file.fd, await file.stat()); } finally { db.close(); }
    } finally {
      await file.close();
    }
  };
  assert.equal(await held(), true, "SQLite holds the file that was opened");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await rename(path, join(dir, "moved.db"));
    await symlink(rootOnly, path);
    const db = new DatabaseSync(path, { readOnly: true });
    try { assert.equal(await heldElsewhere(file.fd, await file.stat()), false, "a link swapped in after the open is not the opened file"); } finally { db.close(); }
  } finally {
    await file.close();
  }
});

test("a file past the 2 GiB readFile refuses is backed up with its SHA-256, verifies, and is restored", async (t) => {
  const m = await controlPlane(t);
  const large = join(m.etc, "large");
  const size = 2 ** 31 + 8;
  const write = async (tail: string) => {
    const file = await open(large, "w", 0o600);
    try { await file.truncate(size - tail.length); await file.write(tail, size - tail.length); } finally { await file.close(); }
  };
  await write("backedup");
  await assert.rejects(readFile(large), { code: "ERR_FS_FILE_TOO_LARGE" });
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(large)) hash.update(chunk);
  const sha256 = hash.digest("hex");
  const dir = await m.run(m.day(1));
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as { entries: { name: string; size: number; sha256: string }[] };
  const entry = manifest.entries.find((e) => e.name === join("etc", "large"));
  assert.deepEqual({ size: entry?.size, sha256: entry?.sha256 }, { size, sha256 }, "the run verified it, so its copy has this SHA-256 too");
  await m.stop();
  await write("changed!");
  await restore({ root: m.root, name: nameOf(m.day(1)), unitState: stopped });
  assert.equal((await stat(large)).size, size);
  const file = await open(large, "r");
  try { assert.equal((await file.read(Buffer.alloc(8), 0, 8, size - 8)).buffer.toString(), "backedup"); } finally { await file.close(); }
});

test("restore on a stopped control plane puts back the backed-up state with its modes, over later changes and a stale WAL", async (t) => {
  const m = await controlPlane(t);
  await m.run(m.day(1));
  m.registry.projects.createProject(project("after"));
  await m.stop();
  // A crashed control plane leaves its WAL, which must not replay over the restored registry.
  const live = new DatabaseSync(m.paths.db);
  live.exec("PRAGMA wal_autocheckpoint = 0");
  live.prepare("DELETE FROM projects WHERE id = 'before'").run();
  const [unchecked, stale] = [await readFile(m.paths.db), await readFile(`${m.paths.db}-wal`)];
  live.close();
  // The deletion is in the WAL alone, as a crash before a checkpoint leaves it.
  await writeFile(m.paths.db, unchecked);
  await writeFile(`${m.paths.db}-wal`, stale);
  await writeFile(m.paths.credentials, '{"deviceId":"later","credentials":{}}\n');
  await chmod(join(m.etc, "secrets.env"), 0o644);
  await writeFile(join(m.etc, "secrets.env"), "GH_TOKEN=later\n");
  await writeFile(join(m.etc, "added-later"), "kept\n");

  const { kept } = await restore({ root: m.root, name: nameOf(m.day(1)), unitState: stopped });

  const registry = openRegistry(m.paths.db);
  assert.ok(registry.projects.project("before" as ProjectId));
  assert.equal(registry.projects.project("after" as ProjectId), undefined);
  registry.close();
  const db = kept.find((k) => /\/registry\.db\.replaced-[^/]*Z$/.test(k))!;
  assert.deepEqual(kept.filter((k) => !k.includes("/harness.sqlite.replaced-")), [db, `${db}-wal`], "only databases are kept, each with what SQLite kept beside it");
  assert.deepEqual(await readFile(`${db}-wal`), stale);
  const replaced = openRegistry(db);
  assert.ok(replaced.projects.project("after" as ProjectId));
  assert.equal(replaced.projects.project("before" as ProjectId), undefined, "the registry it replaced opens with the deletion only its WAL held");
  replaced.close();
  assert.equal(await readFile(m.paths.credentials, "utf8"), '{"deviceId":"d","credentials":{"openai":{}}}\n');
  assert.equal(await mode(m.paths.credentials), 0o600);
  assert.equal(await readFile(join(m.etc, "secrets.env"), "utf8"), "GH_TOKEN=b\n");
  assert.equal(await mode(join(m.etc, "secrets.env")), 0o640);
  assert.equal(await mode(join(m.etc, "keys", "git_ed25519")), 0o400);
  assert.equal(await readFile(join(m.etc, "added-later"), "utf8"), "kept\n");
  assert.ok(tables(m.paths.storage).length > 0);
  assert.deepEqual((await readdir(join(m.dir, "var-lib-nexus-control"))).filter((f) => f.includes(".restore-")), []);
  assert.equal((await verify(join(m.root, nameOf(m.day(1))))).ok, true);
});

const sudo = (() => { try { execFileSync("sudo", ["-n", "true"], { stdio: "ignore" }); return true; } catch { return false; } })();

test("a backup as root of a stopped control plane leaves its databases openable and writable by their owner", { skip: !sudo && "needs passwordless sudo" }, async (t) => {
  const m = await controlPlane(t);
  await m.stop();
  assert.deepEqual((await readdir(join(m.dir, "var-lib-nexus-control"))).filter((f) => /-(wal|shm)$/.test(f)), [], "closed, so no sidecars");
  const script = `import { backup } from ${JSON.stringify(resolve(import.meta.dirname, "backup.ts"))};
await backup({ config: ${JSON.stringify(m.config)}, root: ${JSON.stringify(m.root)}, etc: ${JSON.stringify(m.etc)}, now: new Date(${m.day(1).getTime()}), keep: 7 });`;
  try {
    execFileSync("sudo", ["-n", "sh", "-c", 'umask 0077 && exec node --input-type=module -e "$1"', "sh", script], { stdio: "inherit" });
  } finally {
    execFileSync("sudo", ["-n", "rm", "-rf", m.root]);
  }
  const owner = process.getuid!();
  const left = await readdir(join(m.dir, "var-lib-nexus-control"));
  assert.ok(left.includes("registry.db-wal") && left.includes("harness.sqlite-shm"), `SQLite left the sidecars a root owner would lock out: ${left.join(", ")}`);
  for (const file of left) {
    assert.equal((await stat(join(m.dir, "var-lib-nexus-control", file))).uid, owner, file);
  }
  const registry = openRegistry(m.paths.db);
  registry.projects.createProject(project("after"));
  assert.ok(registry.projects.project("after" as ProjectId));
  registry.close();
  const storage = await openNodeSqliteStorage(m.paths.storage);
  await storage.close(context);
});

/** Two people's stored files as the control plane writes them: logins in `people`, a synced setup and its bundle in `setups`. */
async function twoPeople(m: Awaited<ReturnType<typeof controlPlane>>) {
  const state = join(m.dir, "var-lib-nexus-control");
  const people = join(state, "people");
  const setups = join(state, "setups");
  await mkdir(people, { mode: 0o700 });
  await mkdir(join(setups, "alice.bundles"), { recursive: true, mode: 0o700 });
  await writeFile(join(people, "alice.json"), '{"claude":"alice-token"}\n', { mode: 0o600 });
  await writeFile(join(people, "bob.json"), '{"github":"bob-token"}\n', { mode: 0o640 });
  await writeFile(join(setups, "alice.json"), '{"files":{},"leftOut":[],"bundle":{"id":"b1"}}\n', { mode: 0o600 });
  await writeFile(join(setups, "alice.bundles", "b1.json.gz"), "bundle one\n", { mode: 0o600 });
  return { state, people, setups };
}
type Listed = { name: string; path: string; mode: number; uid: number; gid: number; size: number; sha256: string };
const manifestOf = async (dir: string) => JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as { entries: Listed[]; folders?: unknown[] };
const under = (entries: Listed[]) => entries.filter((e) => /^(people|setups)\//.test(e.name));

const linuxOnly = { skip: process.platform !== "linux" && "requires /proc/self/fd" };

test("a backup holds every file under people and setups at any depth, and its manifest lists each with its mode and owner", linuxOnly, async (t) => {
  const m = await controlPlane(t);
  const p = await twoPeople(m);
  await writeFile(join(p.people, "carol.json.0f2c.partial"), '{"claude":"half', { mode: 0o600 });
  const dir = await m.run(m.day(1));
  const listed = under((await manifestOf(dir)).entries);
  assert.deepEqual(listed.map((e) => e.name).sort(), ["people/alice.json", "people/bob.json", "setups/alice.bundles/b1.json.gz", "setups/alice.json"], "a write in progress is not a stored state");
  for (const entry of listed) {
    const facts = await stat(entry.path);
    assert.deepEqual({ mode: entry.mode, uid: entry.uid, gid: entry.gid }, { mode: facts.mode & 0o7777, uid: facts.uid, gid: facts.gid }, entry.name);
    assert.deepEqual(await readFile(join(dir, entry.name)), await readFile(entry.path), entry.name);
  }
  assert.equal(listed.find((e) => e.name === "people/bob.json")!.mode, 0o640);
});

test("a restore brings back a deleted person's files with their bytes, mode and owner, and removes each file written after the backup", linuxOnly, async (t) => {
  const m = await controlPlane(t);
  const p = await twoPeople(m);
  await m.run(m.day(1));
  await m.stop();
  await rm(join(p.people, "alice.json"));
  await rm(join(p.setups, "alice.bundles"), { recursive: true });
  await writeFile(join(p.setups, "alice.json"), '{"files":{},"leftOut":[],"bundle":{"id":"b2"}}\n', { mode: 0o600 });
  await writeFile(join(p.people, "dave.json"), '{"claude":"dave-token"}\n', { mode: 0o600 });
  await mkdir(join(p.setups, "dave.bundles"));
  await writeFile(join(p.setups, "dave.bundles", "d1.json.gz"), "dave's\n");

  const restored = await restore({ root: m.root, name: nameOf(m.day(1)), unitState: stopped });

  assert.deepEqual(restored.untouched, []);
  assert.equal(await readFile(join(p.people, "alice.json"), "utf8"), '{"claude":"alice-token"}\n');
  assert.equal(await mode(join(p.people, "alice.json")), 0o600);
  assert.equal((await stat(join(p.people, "alice.json"))).uid, process.getuid!());
  assert.equal(await mode(join(p.people, "bob.json")), 0o640);
  assert.equal(await readFile(join(p.setups, "alice.json"), "utf8"), '{"files":{},"leftOut":[],"bundle":{"id":"b1"}}\n');
  assert.equal(await readFile(join(p.setups, "alice.bundles", "b1.json.gz"), "utf8"), "bundle one\n");
  assert.equal(await mode(join(p.setups, "alice.bundles")), 0o700, "a folder recreated under setups is the control plane's alone");
  assert.deepEqual((await readdir(p.people)).sort(), ["alice.json", "bob.json"], "no tokens of a person added since");
  assert.deepEqual((await readdir(p.setups)).sort(), ["alice.bundles", "alice.json"]);
  assert.deepEqual((await readdir(p.state)).filter((f) => f.startsWith(".")), [], "nothing staged or set aside is left");
});

test("an install with no people or setups folder backs up and restores as before, and one added later goes with the restore", async (t) => {
  const m = await controlPlane(t);
  const dir = await m.run(m.day(1));
  assert.deepEqual(under((await manifestOf(dir)).entries), []);
  await m.stop();
  const restored = await restore({ root: m.root, name: nameOf(m.day(1)), unitState: stopped });
  assert.deepEqual(restored.untouched, []);
  const state = join(m.dir, "var-lib-nexus-control");
  assert.deepEqual((await readdir(state)).filter((f) => !/^(registry\.db|harness\.sqlite)/.test(f)), ["harness-credentials.json"]);
  await mkdir(join(state, "people"));
  await writeFile(join(state, "people", "erin.json"), '{"claude":"erin-token"}\n');
  await restore({ root: m.root, name: nameOf(m.day(1)), unitState: stopped });
  assert.deepEqual((await readdir(state)).filter((f) => f.includes("people")), [], "the install had no people at the backup");
});

test("a restore of a backup taken before backups held people and setups leaves both folders as they are and says so", async (t) => {
  const m = await controlPlane(t);
  const p = await twoPeople(m);
  await rm(p.people, { recursive: true });
  await rm(p.setups, { recursive: true });
  const dir = await m.run(m.day(1));
  const manifest = await manifestOf(dir);
  delete manifest.folders;
  await writeFile(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  await m.stop();
  await twoPeople(m);
  const crashed = join(p.state, ".people.old-0b6a3c1e-2f4d-4e5a-9b7c-1d2e3f4a5b6c");
  await mkdir(crashed);
  await writeFile(join(crashed, "dave.json"), '{"claude":"dave-token"}\n');
  const restored = await restore({ root: m.root, name: nameOf(m.day(1)), unitState: stopped });
  assert.deepEqual(restored.untouched, [p.people, p.setups]);
  assert.deepEqual((await readdir(p.state)).filter((f) => f.startsWith(".")), [], "an earlier crashed restore's folder is removed");
  assert.deepEqual((await readdir(p.people)).sort(), ["alice.json", "bob.json"]);
  assert.deepEqual((await readdir(join(p.setups, "alice.bundles"))), ["b1.json.gz"]);
});

test("a file or folder under people or setups that is a link or a FIFO is refused, and a linked folder is not followed", linuxOnly, async (t) => {
  const m = await controlPlane(t);
  const p = await twoPeople(m);
  const rootOnly = join(m.dir, "root-only");
  await mkdir(rootOnly);
  await writeFile(join(rootOnly, "b9.json.gz"), "a secret of root's\n", { mode: 0o600 });
  await rm(join(p.people, "bob.json"));
  await symlink(join(rootOnly, "b9.json.gz"), join(p.people, "bob.json"));
  await assert.rejects(m.run(m.day(1)), /people\/bob\.json is not a regular file/);
  await rm(join(p.people, "bob.json"));
  execFileSync("mkfifo", [join(p.people, "bob.json")]);
  await assert.rejects(m.run(m.day(2)), /people\/bob\.json is not a regular file/);
  await rm(join(p.people, "bob.json"));
  await symlink(rootOnly, join(p.setups, "bob.bundles"));
  await assert.rejects(m.run(m.day(3)), /setups\/bob\.bundles is not a regular file/);
  await rm(join(p.setups, "bob.bundles"));
  await rename(p.people, join(m.dir, "people-elsewhere"));
  await symlink(join(m.dir, "people-elsewhere"), p.people);
  await assert.rejects(m.run(m.day(4)), /people is not a directory/);
  assert.deepEqual(await readdir(m.root), []);
});

test("a restore replaces a linked folder without following it, and a rerun after a crash halfway removes what it left", linuxOnly, async (t) => {
  const m = await controlPlane(t);
  const p = await twoPeople(m);
  await m.run(m.day(1));
  await m.stop();
  const elsewhere = join(m.dir, "elsewhere");
  await mkdir(elsewhere);
  await writeFile(join(elsewhere, "passwd"), "not the control plane's\n");
  await rm(p.setups, { recursive: true });
  await symlink(elsewhere, p.setups);
  // A crash between setting people aside and renaming the staged copy in leaves no people folder, the old one aside
  // with a later person's tokens, and a staged setups folder.
  await writeFile(join(p.people, "dave.json"), '{"claude":"dave-token"}\n');
  await rename(p.people, join(p.state, ".people.old-0b6a3c1e-2f4d-4e5a-9b7c-1d2e3f4a5b6c"));
  await mkdir(join(p.state, ".people.old-0b6a3c1e-2f4d-4e5a-9b7c-1d2e3f4a5b6c", "dave.bundles", "deeper"), { recursive: true });
  await symlink(elsewhere, join(p.state, ".people.old-0b6a3c1e-2f4d-4e5a-9b7c-1d2e3f4a5b6c", "dave.bundles", "deeper", "linked"));
  await mkdir(join(p.state, ".setups.restore-7c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f"));

  await restore({ root: m.root, name: nameOf(m.day(1)), unitState: stopped });

  assert.deepEqual((await readdir(p.people)).sort(), ["alice.json", "bob.json"]);
  assert.ok((await stat(p.setups)).isDirectory() && !(await readdir(p.state, { withFileTypes: true })).find((e) => e.name === "setups")!.isSymbolicLink());
  assert.equal(await readFile(join(p.setups, "alice.bundles", "b1.json.gz"), "utf8"), "bundle one\n");
  assert.deepEqual(await readdir(elsewhere), ["passwd"], "the link's target is not touched");
  assert.deepEqual((await readdir(p.state)).filter((f) => f.startsWith(".")), [], "the crash's leftovers are gone");
});

test("a backup taken while a person syncs holds each setup with the bundle it names", linuxOnly, async (t) => {
  const m = await controlPlane(t);
  const p = await twoPeople(m);
  const atomically = async (path: string, data: string) => {
    const partial = `${path}.${randomUUID()}.partial`;
    await writeFile(partial, data, { flag: "wx", mode: 0o600 });
    await rename(partial, path);
  };
  let id = 1;
  const sync = async () => {
    const next = `b${++id}`;
    await atomically(join(p.setups, "alice.bundles", `${next}.json.gz`), `bundle ${next}\n`);
    await atomically(join(p.setups, "alice.json"), `{"files":{},"leftOut":[],"bundle":{"id":"${next}"}}\n`);
    await rm(join(p.setups, "alice.bundles", `b${id - 1}.json.gz`), { force: true });
  };
  const setup = join(await realpath(p.setups), "alice.json");
  let syncsAsSetupOpens = 0;
  const original = fs.open;
  fs.open = async (path, flags, mode) => {
    if (syncsAsSetupOpens > 0 && await realpath(path).catch(() => "") === setup) {
      syncsAsSetupOpens--;
      await sync();
    }
    return original(path, flags, mode);
  };
  syncBuiltinESMExports();
  try {
    for (const during of [1, 2, 3]) {
      syncsAsSetupOpens = during;
      const run = m.run(new Date(Date.UTC(2026, 9, 1, 3, 0, during)));
      if (during === 3) {
        await assert.rejects(run, /setups changed during each of 3 copies/);
      } else {
        const dir = await run;
        const named = JSON.parse(await readFile(join(dir, "setups", "alice.json"), "utf8")).bundle.id as string;
        const held = await readdir(join(dir, "setups", "alice.bundles"));
        assert.ok(held.includes(`${named}.json.gz`), `a backup the person synced ${during} times during holds ${named}.json.gz (got ${held.join(", ")})`);
      }
      assert.equal(syncsAsSetupOpens, 0, `the person synced during ${during} copies`);
    }
  } finally {
    fs.open = original;
    syncBuiltinESMExports();
  }
});

test("a backup whose manifest puts a person's file outside its folder, or in a folder it says was missing, does not verify", linuxOnly, async (t) => {
  const m = await controlPlane(t);
  await twoPeople(m);
  const dir = await m.run(m.day(1));
  const good = await manifestOf(dir);
  const rewrite = async (edit: (manifest: { entries: Listed[]; folders?: { name: string; dir: unknown }[] }) => void) => {
    const manifest = structuredClone(good) as { entries: Listed[]; folders?: { name: string; dir: unknown }[] };
    edit(manifest);
    await writeFile(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    return verify(dir);
  };
  const outside = await rewrite((manifest) => { manifest.entries.find((e) => e.name === "people/bob.json")!.path = join(m.etc, "bob.json"); });
  assert.deepEqual(outside, { ok: false, reason: `people/bob.json is not under ${join(m.dir, "var-lib-nexus-control", "people")}` });
  const missingFolder = await rewrite((manifest) => { manifest.folders!.find((f) => f.name === "people")!.dir = null; });
  assert.equal(missingFolder.ok, false);
  assert.match((missingFolder as { reason: string }).reason, /people\/alice\.json is in .*people, which the manifest says was missing/);
  await m.stop();
  await assert.rejects(restore({ root: m.root, name: nameOf(m.day(1)), unitState: stopped }), /does not verify/);
});

test("a restore that fails while it stages a folder leaves both folders as they were and nothing staged", { skip: (process.platform !== "linux" && "requires /proc/self/fd") || (process.getuid!() === 0 && "root may give a file to any owner") }, async (t) => {
  const m = await controlPlane(t);
  const p = await twoPeople(m);
  const dir = await m.run(m.day(1));
  const manifest = await manifestOf(dir);
  manifest.entries.find((e) => e.name === "setups/alice.json")!.uid = 0;
  await writeFile(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  await m.stop();
  await writeFile(join(p.people, "dave.json"), '{"claude":"dave-token"}\n');
  await assert.rejects(restore({ root: m.root, name: nameOf(m.day(1)), unitState: stopped }), /EPERM/);
  assert.deepEqual((await readdir(p.people)).sort(), ["alice.json", "bob.json", "dave.json"]);
  assert.deepEqual((await readdir(p.setups)).sort(), ["alice.bundles", "alice.json"]);
  assert.deepEqual((await readdir(p.state)).filter((f) => f.startsWith(".")), [], "no staged folder or file is left");
});

const durableVersion = (path: string) => {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return (db.prepare("SELECT version FROM durable_schema WHERE singleton = 1").get() as { version: number }).version; } finally { db.close(); }
};
const sha256Of = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");

test("a restore of one file puts back harness.sqlite's bytes, mode and owner over a later migration and its stale WAL, keeps what it replaced beside it, and leaves every other file as it is", async (t) => {
  const m = await controlPlane(t);
  await chmod(m.paths.storage, 0o640);
  const dir = await m.run(m.day(1));
  const saved = (await manifestOf(dir)).entries.find((e) => e.name === "harness.sqlite")!;
  m.registry.projects.createProject(project("after"));
  await m.stop();
  // A later pi-durable's migration, as a failed deploy leaves it, with part of it still in the WAL.
  const live = new DatabaseSync(m.paths.storage);
  live.exec("PRAGMA wal_autocheckpoint = 0");
  live.exec(`UPDATE durable_schema SET version = ${harnessSchema + 1}`);
  const [unchecked, stale] = [await readFile(m.paths.storage), await readFile(`${m.paths.storage}-wal`)];
  live.close();
  await writeFile(m.paths.storage, unchecked);
  await writeFile(`${m.paths.storage}-wal`, stale);
  await writeFile(`${m.paths.storage}-shm`, "stale");
  await chmod(m.paths.storage, 0o600);
  await writeFile(m.paths.credentials, '{"deviceId":"later","credentials":{}}\n');
  const replaced = await sha256Of(m.paths.storage);

  const { path, kept } = await restoreFile({ root: m.root, name: nameOf(m.day(1)), file: "harness.sqlite", unitState: stopped });
  assert.equal(path, m.paths.storage);

  assert.equal(await sha256Of(m.paths.storage), saved.sha256);
  const facts = await stat(m.paths.storage);
  assert.deepEqual([facts.mode & 0o7777, facts.uid, facts.gid], [saved.mode, saved.uid, saved.gid]);
  assert.equal(saved.mode, 0o640);
  const left = await readdir(join(m.dir, "var-lib-nexus-control"));
  assert.deepEqual(left.filter((f) => /^harness\.sqlite-|\.restore-/.test(f)), [], "no stale WAL, shm or staged file");
  assert.equal(durableVersion(m.paths.storage), harnessSchema);
  const aside = kept[0]!;
  assert.match(aside, /\/harness\.sqlite\.replaced-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z$/);
  assert.deepEqual(kept, [aside, `${aside}-wal`, `${aside}-shm`]);
  assert.deepEqual(left.filter((f) => f.includes(".replaced-")).sort(), kept.map((k) => k.slice(k.lastIndexOf("/") + 1)).sort(), "the credentials file it did not replace is not kept");
  assert.equal(await sha256Of(aside), replaced, "the database it replaced, beside it");
  assert.deepEqual(await readFile(`${aside}-wal`), stale, "with the WAL that held the later migration");
  assert.equal(await readFile(`${aside}-shm`, "utf8"), "stale");
  assert.equal((await stat(aside)).mode & 0o7777, 0o600, "as private as it was");
  const opened = new DatabaseSync(aside);
  assert.equal((opened.prepare("SELECT version FROM durable_schema WHERE singleton = 1").get() as { version: number }).version, harnessSchema + 1, "it opens with the migration only its WAL held");
  opened.close();
  assert.equal(await readFile(m.paths.credentials, "utf8"), '{"deviceId":"later","credentials":{}}\n', "another file of the backup stays as it is");
  const registry = openRegistry(m.paths.db);
  assert.ok(registry.projects.project("after" as ProjectId), "the registry keeps what was recorded after the backup");
  registry.close();
});

test("a restore of one file refuses while the control plane runs, a backup that does not verify, a file the backup lacks and one in a folder, and changes nothing", linuxOnly, async (t) => {
  const m = await controlPlane(t);
  await twoPeople(m);
  const dir = await m.run(m.day(1));
  await m.stop();
  const live = new DatabaseSync(m.paths.storage);
  live.exec(`UPDATE durable_schema SET version = ${harnessSchema + 1}`);
  live.close();
  const name = nameOf(m.day(1));
  const restoring = (file: string, unitState: (unit: string) => Promise<string> = stopped) => restoreFile({ root: m.root, name, file, unitState });
  await assert.rejects(restoring("harness.sqlite", async (u) => u === "nexus-control.service" ? "active" : "inactive"), /nexus-control\.service is active/);
  await assert.rejects(restoring("harness.sqlite", async (u) => u === "nexus-control.service" ? "activating" : "inactive"), /nexus-control\.service is activating/);
  await assert.rejects(restoring("missing.sqlite"), /holds no missing\.sqlite/);
  await assert.rejects(restoring("people/alice.json"), /in people, which goes back only whole/);
  await writeFile(join(dir, "harness.sqlite"), "torn\n");
  await assert.rejects(restoring("harness.sqlite"), /does not verify/);
  assert.equal(durableVersion(m.paths.storage), harnessSchema + 1, "nothing was restored");
  assert.deepEqual((await readdir(join(m.dir, "var-lib-nexus-control"))).filter((f) => f.includes(".restore-")), []);
});

test("a restore of one file that cannot give it its recorded owner leaves the live file and nothing staged", { skip: process.getuid!() === 0 && "root may give a file to any owner" }, async (t) => {
  const m = await controlPlane(t);
  const dir = await m.run(m.day(1));
  const manifest = await manifestOf(dir);
  manifest.entries.find((e) => e.name === "harness.sqlite")!.uid = 0;
  await writeFile(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  await m.stop();
  const live = new DatabaseSync(m.paths.storage);
  live.exec(`UPDATE durable_schema SET version = ${harnessSchema + 1}`);
  live.close();
  await assert.rejects(restoreFile({ root: m.root, name: nameOf(m.day(1)), file: "harness.sqlite", unitState: stopped }), /EPERM/);
  assert.equal(durableVersion(m.paths.storage), harnessSchema + 1);
  assert.deepEqual((await readdir(join(m.dir, "var-lib-nexus-control"))).filter((f) => f.includes(".restore-")), []);
});

test("a restore that cannot keep a file it would replace replaces nothing and leaves no kept or staged file", linuxOnly, async (t) => {
  const m = await controlPlane(t);
  await m.run(m.day(1));
  await m.stop();
  const live = new DatabaseSync(m.paths.storage);
  live.exec("PRAGMA wal_autocheckpoint = 0");
  live.exec(`UPDATE durable_schema SET version = ${harnessSchema + 1}`);
  const wal = await readFile(`${m.paths.storage}-wal`);
  live.close();
  await writeFile(`${m.paths.storage}-wal`, wal);
  // Linux links no directory, so the third of harness.sqlite's files cannot be kept once the first two are.
  await mkdir(`${m.paths.storage}-journal`);
  const before = await sha256Of(m.paths.storage);

  await assert.rejects(restoreFile({ root: m.root, name: nameOf(m.day(1)), file: "harness.sqlite", unitState: stopped }), /harness\.sqlite-journal could not be kept as .*harness\.sqlite\.replaced-.*-journal, so nothing is restored: EPERM/);
  await assert.rejects(restore({ root: m.root, name: nameOf(m.day(1)), unitState: stopped }), /could not be kept/);

  assert.equal(await sha256Of(m.paths.storage), before);
  assert.deepEqual(await readFile(`${m.paths.storage}-wal`), wal, "its WAL stays with it");
  await rm(`${m.paths.storage}-journal`, { recursive: true });
  assert.equal(durableVersion(m.paths.storage), harnessSchema + 1);
  assert.deepEqual((await readdir(join(m.dir, "var-lib-nexus-control"))).filter((f) => f.includes(".replaced-") || f.includes(".restore-")), []);
});
