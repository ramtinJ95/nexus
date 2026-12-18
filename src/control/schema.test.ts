import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";
import { arcMigrations, harnessSchema, migrations, type Migrations } from "./schema.ts";
import { migrate } from "./db.ts";
import { headHolds } from "./policy.ts";
import { addThread, seedRegistry, testNode, testReview } from "../test-support/registry-kit.ts";
import { openRegistry } from "./registry.ts";
import { operator } from "./people.ts";
import type { Person, ThreadId } from "../foundation/ids.ts";
import { tempDir } from "../test-support/kit.ts";
import { transcriptStart } from "./claude-transcript.ts";
import { rewindTo, versionBefore } from "../test-support/schema-kit.ts";

const tables = (db: DatabaseSync) => db.prepare("SELECT name, wr FROM pragma_table_list WHERE schema = 'main' AND type = 'table'").all() as { name: string; wr: number }[];
// The questions migration keeps rowids for the order of questions asked in one millisecond, so a row's rowid is part of it.
const snapshot = (db: DatabaseSync) => ({
  objects: db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all(),
  rows: Object.fromEntries(tables(db).sort((a, b) => a.name.localeCompare(b.name)).map(({ name, wr }) =>
    [name, db.prepare(`SELECT ${wr ? "" : "rowid AS _rowid, "}* FROM "${name}"`).all().map((row) => JSON.stringify(row)).sort()])),
});
const userVersion = (db: DatabaseSync) => (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
const arcVersion = (db: DatabaseSync) => (db.prepare("SELECT version FROM arc_schema").get() as { version: number }).version;

/** A registry made by the main list alone, as a control plane before the arc made it, with no arc_schema table. */
function mainRegistry(db = new DatabaseSync(":memory:"), list: Migrations = migrations) {
  db.exec("PRAGMA foreign_keys = ON");
  for (const [version, sql] of list.entries()) db.exec(`BEGIN IMMEDIATE; ${sql}; PRAGMA user_version = ${version + 1}; COMMIT`);
  return db;
}

/**
 * Applies each of `list` to `db` in turn and, from `first` on, applies again each that alters and drops no table an
 * earlier migration made, asserting it changes nothing. Returns how many it applied again.
 */
function reapplies(db: DatabaseSync, list: Migrations, first: number, name: string): number {
  let checked = 0;
  for (const [version, sql] of list.entries()) {
    const earlier = new Set(tables(db).map((t) => t.name));
    db.exec(sql);
    const changesEarlier = [...sql.replace(/--.*$/gm, "").matchAll(/\b(?:ALTER|DROP) TABLE (?!IF EXISTS\b)(\w+)/gi)].some((match) => earlier.has(match[1]!));
    if (version < first || changesEarlier) continue;
    const made = snapshot(db);
    assert.doesNotThrow(() => db.exec(sql), `${name} migration ${version} applies again`);
    assert.deepEqual(snapshot(db), made, `${name} migration ${version} applied again changes nothing`);
    checked++;
  }
  return checked;
}

// Test-only arc migrations: one makes a table, one only updates, as most of the arc's will.
const arcTable = `CREATE TABLE IF NOT EXISTS arc_people (login TEXT PRIMARY KEY, role TEXT NOT NULL) STRICT;
  INSERT OR IGNORE INTO arc_people (login, role) VALUES ('alice@example.com', 'engineer');`;
const arcUpdate = `UPDATE arc_people SET role = 'admin' WHERE login = 'alice@example.com';`;
const mainLater = `CREATE TABLE IF NOT EXISTS main_later (id TEXT PRIMARY KEY) STRICT;`;

test("from the passkeys' migration on, each that alters and drops no earlier table, applied again to the registry it made, changes nothing", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  assert.ok(reapplies(db, migrations, versionBefore(/CREATE TABLE IF NOT EXISTS passkeys\b/), "main") > 0, "the rule covers some migration");
  reapplies(db, arcMigrations, 0, "arc");
  db.close();
});

test("with an empty arc list, opening a registry the main list made writes nothing to it", async (t) => {
  const path = join(await tempDir("nexus-schema-", t), "registry.db");
  const made = new DatabaseSync(path);
  made.exec("PRAGMA journal_mode = WAL");
  mainRegistry(made).close();
  const before = readFileSync(path);
  const db = new DatabaseSync(path);
  const seen = { snapshot: snapshot(db), version: userVersion(db) };
  migrate(db, { main: migrations, arc: [] });
  assert.deepEqual({ snapshot: snapshot(db), version: userVersion(db) }, seen);
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'arc_schema'").get()!.n, 0, "no arc_schema table");
  db.close();
  assert.deepEqual(readFileSync(path), before, "the file is byte for byte the same");
});

test("a registry that applied an arc migration takes a later main migration, and only that one runs", () => {
  const db = mainRegistry();
  migrate(db, { main: migrations, arc: [arcTable, arcUpdate] });
  assert.equal(arcVersion(db), 2);
  db.exec("UPDATE arc_people SET role = 'engineer'");
  migrate(db, { main: [...migrations, mainLater], arc: [arcTable, arcUpdate] });
  assert.equal(userVersion(db), migrations.length + 1);
  assert.equal(arcVersion(db), 2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'main_later'").get()!.n, 1, "the new main migration ran");
  assert.equal(db.prepare("SELECT role FROM arc_people").get()!.role, "engineer", "the arc's update did not run again");
  db.close();
});

test("a registry at the main list's end takes a later arc migration, and only that one runs", () => {
  const db = mainRegistry();
  migrate(db, { main: migrations, arc: [arcTable] });
  assert.equal(arcVersion(db), 1);
  db.exec("DELETE FROM arc_people");
  migrate(db, { main: migrations, arc: [arcTable, arcUpdate] });
  assert.equal(userVersion(db), migrations.length);
  assert.equal(arcVersion(db), 2);
  assert.deepEqual(db.prepare("SELECT * FROM arc_people").all(), [], "the arc's first migration did not run again");
  db.close();
});

test("a registry ahead of either list is refused, and nothing is written first", () => {
  const ahead = mainRegistry();
  ahead.exec(`PRAGMA user_version = ${migrations.length + 1}`);
  assert.throws(() => migrate(ahead, { main: migrations, arc: [arcTable] }), { message: `the registry is at schema version ${migrations.length + 1}, newer than this control plane's ${migrations.length}` });
  assert.equal(ahead.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'arc_schema'").get()!.n, 0);
  ahead.close();
  const arcAhead = mainRegistry(new DatabaseSync(":memory:"), migrations.slice(0, -1));
  migrate(arcAhead, { main: migrations.slice(0, -1), arc: [arcTable, arcUpdate] });
  assert.throws(() => migrate(arcAhead, { main: migrations, arc: [arcTable] }), { message: "the registry is at arc schema version 2, newer than this control plane's 1" });
  assert.equal(userVersion(arcAhead), migrations.length - 1, "the main list's newer migration did not run");
  arcAhead.close();
});

test("the arc's first migration gives every thread that came before it the operator as its owner", async (t) => {
  const dir = await tempDir("nexus-owner-", t);
  const path = join(dir, "registry.db");
  const before = openRegistry(path);
  const old = addThread(seedRegistry(before), { thread: { owner: "someone@example.com" as Person } });
  before.close();
  rewindTo(path, migrations.length);
  const rewound = new DatabaseSync(path);
  assert.equal(rewound.prepare("SELECT count(*) AS n FROM pragma_table_info('threads') WHERE name = 'owner'").get()!.n, 0, "a registry from before the arc has no owner");
  rewound.close();
  const after = openRegistry(path);
  t.after(() => after.close());
  assert.equal(after.threads.thread(old.id)?.owner, operator);
});

/** A registry's worker tables as they were before the arc's worker migration, which an arc wound back applies again. */
const workerTablesBefore = `ALTER TABLE thread_archives DROP COLUMN handback; ALTER TABLE workers DROP COLUMN handback_fence; ALTER TABLE workers DROP COLUMN handback_until; ALTER TABLE workers DROP COLUMN handoff; ALTER TABLE workers RENAME TO claude_workers; ALTER TABLE worker_transcripts RENAME TO claude_transcripts;
  ALTER TABLE worker_entries RENAME TO claude_entries; ALTER TABLE worker_messages RENAME TO claude_messages; ALTER TABLE worker_senders RENAME TO claude_senders;
  DROP INDEX workers_starting; CREATE INDEX claude_workers_starting ON claude_workers (thread) WHERE state = 'starting';`;

test("the arc's worker migration renames the worker tables and index, keeps their rows, and rewrites each stored value that said claude", async (t) => {
  const path = join(await tempDir("nexus-schema-worker-", t), "registry.db");
  const seeded = seedRegistry(openRegistry(path));
  const builder = addThread(seeded, { workerPrompt: "fix the build" });
  const reviewer = addThread(seeded, { workerPrompt: "review it" });
  seeded.threads.moveWorker(builder.id, { to: "starting", session: "s1" });
  seeded.threads.appendWorkerRead(builder.id, { session: "s1", from: transcriptStart, entries: [{ kind: "reply", at: 1, text: "done" }], cursor: { offset: 9, skipping: false, before: "h" }, reset: false, readAt: 2 });
  seeded.threads.setWorkerMessage(builder.id, "msg:1", { state: "sending" }, { sender: "person", sha256: "0".repeat(64) });
  assert.ok(seeded.reviews.saveReview(testReview({ builder: builder.id, reviewer: reviewer.id }), [builder.id]));
  seeded.close();

  // The registry as the release before made it: Claude's table names, and the values it stored.
  const rename = arcMigrations.findIndex((sql) => sql.includes("ALTER TABLE claude_workers RENAME TO workers"));
  const db = new DatabaseSync(path);
  const second = { kind: "claude", rule: "always", thread: reviewer.id, model: "claude-sonnet-5-5", expect: "rv-1:s", asked: "", since: 0, nudges: 0, outbox: null };
  const waiver = { head: "1".repeat(40), holds: ["A Claude reviewer approved it."], codes: ["claude-approved", "conflict"], by: "operator", at: 3, change: null };
  db.exec(`BEGIN; ${workerTablesBefore}
    UPDATE reviews SET record = json_set(record, '$.pr.branch', 'claude-approved', '$.reviewerKind', 'claude', '$.second', json('${JSON.stringify(second)}'), '$.waiver', json('${JSON.stringify(waiver)}'),
      '$.phase', json('{"kind":"needs-person","cause":"holds","reasons":["A Claude reviewer approved it."],"holds":[{"code":"claude-approved","text":"A Claude reviewer approved it."}]}'));
    INSERT INTO events (time, thread, project, kind, payload) VALUES
      (1, '${builder.id}', NULL, 'thread.failed', '{"message":"it stalled","cause":"claude-worker"}'),
      (2, '${builder.id}', NULL, 'review.changed', '{"review":"rv-1","phase":{"kind":"needs-person","holds":[{"code":"claude-approved","text":"A Claude reviewer approved it."}]}}'),
      (3, '${builder.id}', NULL, 'review.waived', '{"branch":"claude-approved","codes":["claude-approved"]}');
    UPDATE arc_schema SET version = ${rename}; COMMIT`);
  const before = new DatabaseSync(":memory:");
  migrate(before, { main: migrations, arc: arcMigrations.slice(0, rename) });
  const objects = (d: DatabaseSync) => d.prepare("SELECT type, name, tbl_name, replace(sql, '\"', '') AS sql FROM sqlite_master WHERE name <> 'sqlite_sequence' ORDER BY type, name").all();
  assert.deepEqual(objects(db), objects(before), "the registry has the schema from before the migration");
  before.close();
  const rows = (table: string) => db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all();
  const old = Object.fromEntries(["claude_workers", "claude_transcripts", "claude_entries", "claude_messages", "claude_senders"].map((table) => [table, rows(table)]));
  for (const [table, held] of Object.entries(old)) assert.ok(held.length > 0, `${table} holds a row`);
  db.close();

  const after = openRegistry(path);
  t.after(() => after.close());
  assert.equal(after.threads.worker(builder.id)?.session, "s1");
  assert.deepEqual(after.threads.workerEntries(builder.id), [{ kind: "reply", at: 1, text: "done" }]);
  const review = after.reviews.reviews().find((r) => r.id === "rv-1")!;
  assert.deepEqual([review.reviewerKind, review.second?.kind, review.waiver?.codes], ["worker", "worker", ["worker-approved", "conflict"]]);
  assert.equal(review.pr.branch, "claude-approved", "a branch of that name is not a hold");
  assert.deepEqual(review.phase.kind === "needs-person" && review.phase.holds.map((h) => [h.code, h.text]), [["worker-approved", "A Claude reviewer approved it."]]);
  const raw = new DatabaseSync(path);
  t.after(() => raw.close());
  const renamed = { claude_workers: "workers", claude_transcripts: "worker_transcripts", claude_entries: "worker_entries", claude_messages: "worker_messages", claude_senders: "worker_senders" };
  // The columns later migrations of the arc add, which no worker from before has.
  const added = (table: string) => table === "workers" ? { handoff: null, handback_until: null, handback_fence: null } : {};
  for (const [from, to] of Object.entries(renamed)) {
    assert.deepEqual(raw.prepare(`SELECT * FROM ${to} ORDER BY 1, 2`).all().map((row) => ({ ...row })), old[from]!.map((row) => ({ ...row, ...added(to) })), `${from} is ${to}, with its rows`);
  }
  assert.deepEqual(raw.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%claude%'").all(), [], "no table or index keeps Claude's name");
  assert.deepEqual(raw.prepare("EXPLAIN QUERY PLAN SELECT thread FROM workers WHERE state = 'starting'").all().map((p) => p.detail), ["SCAN workers USING COVERING INDEX workers_starting"]);
  assert.deepEqual(raw.prepare("SELECT kind, payload FROM events WHERE time < 4 ORDER BY time").all().map((e) => [e.kind, JSON.parse(e.payload as string)]), [
    ["thread.failed", { message: "it stalled", cause: "worker" }],
    ["review.changed", { review: "rv-1", phase: { kind: "needs-person", holds: [{ code: "worker-approved", text: "A Claude reviewer approved it." }] } }],
    ["review.waived", { branch: "claude-approved", codes: ["worker-approved"] }],
  ]);
});

test("the arc's handoff migration gives every worker from before it no handoff, and keeps its rows otherwise", async (t) => {
  const path = join(await tempDir("nexus-schema-handoff-", t), "registry.db");
  const seeded = seedRegistry(openRegistry(path));
  const pending = addThread(seeded, { workerPrompt: "fix the build" });
  const started = addThread(seeded, { workerPrompt: "review it" });
  seeded.threads.moveWorker(started.id, { to: "starting", session: "s1" });
  seeded.threads.moveWorker(started.id, { to: "started" });
  seeded.close();

  const handoff = arcMigrations.findIndex((sql) => sql.includes("ADD COLUMN handoff"));
  const db = new DatabaseSync(path);
  db.exec(`BEGIN; ALTER TABLE thread_archives DROP COLUMN handback; ALTER TABLE workers DROP COLUMN handback_fence; ALTER TABLE workers DROP COLUMN handback_until; ALTER TABLE workers DROP COLUMN handoff; UPDATE arc_schema SET version = ${handoff}; COMMIT`);
  const before = new DatabaseSync(":memory:");
  migrate(before, { main: migrations, arc: arcMigrations.slice(0, handoff) });
  const objects = (d: DatabaseSync) => d.prepare("SELECT type, name, tbl_name, replace(sql, '\"', '') AS sql FROM sqlite_master WHERE name <> 'sqlite_sequence' ORDER BY type, name").all();
  assert.deepEqual(objects(db), objects(before), "the registry has the schema from before the migration");
  before.close();
  const rows = (d: DatabaseSync) => d.prepare("SELECT * FROM workers ORDER BY thread").all().map((row) => ({ ...row }));
  const old = rows(db);
  assert.equal(old.length, 2);
  db.close();

  const after = openRegistry(path);
  assert.deepEqual([pending.id, started.id].map((id) => {
    const { state, session, handoff: moved } = after.threads.worker(id)!;
    return { state, session, moved };
  }), [{ state: "pending", session: null, moved: undefined }, { state: "started", session: "s1", moved: undefined }]);
  after.close();
  const raw = new DatabaseSync(path);
  t.after(() => raw.close());
  assert.deepEqual(rows(raw), old.map((row) => ({ ...row, handoff: null, handback_until: null, handback_fence: null })));
});

test("the arc's handback fence migration gives a fence set before it an ID, and no other worker or archive one", async (t) => {
  const path = join(await tempDir("nexus-schema-fence-", t), "registry.db");
  const seeded = seedRegistry(openRegistry(path));
  const fenced = addThread(seeded, { workerPrompt: "fix it" });
  const started = addThread(seeded, { workerPrompt: "review it" });
  for (const { id } of [fenced, started]) {
    seeded.threads.moveWorker(id, { to: "starting", session: "s1" });
    seeded.threads.moveWorker(id, { to: "started" });
  }
  seeded.threads.fenceWorker(fenced.id, 5_000);
  seeded.threads.setThreadStatus(started.id, "archived");
  seeded.close();

  const migration = arcMigrations.findIndex((sql) => sql.includes("ADD COLUMN handback_fence"));
  assert.equal(migration, arcMigrations.length - 1, "the rewind below undoes it and nothing after it");
  const db = new DatabaseSync(path);
  db.exec(`BEGIN; ALTER TABLE thread_archives DROP COLUMN handback; ALTER TABLE workers DROP COLUMN handback_fence; UPDATE arc_schema SET version = ${migration}; COMMIT`);
  db.close();
  const after = openRegistry(path);
  t.after(() => after.close());
  assert.match(after.threads.worker(fenced.id)!.handback?.fence ?? "", /^[0-9a-f]{32}$/);
  assert.equal(after.threads.worker(started.id)!.handback, undefined);
  assert.equal(after.threads.thread(started.id)!.handback, undefined);
});

test("the arc's owner migration sums each day's usage by the owner of each call's thread, and a call no longer recorded under the operator", async (t) => {
  const path = join(await tempDir("nexus-usage-owner-", t), "registry.db");
  const before = seedRegistry(openRegistry(path));
  const alice = "alice@example.com" as Person;
  const bob = "bob@example.com" as Person;
  const call = (id: string, input: number) => ({ id, agent: "pi" as const, model: "gpt-6-astra", at: Date.UTC(2026, 10, 1), input, output: 1, cacheWrite: 0, cacheRead: 0 });
  const [a, b, purged] = [alice, bob, bob].map((owner) => addThread(before, { thread: { owner } }).id) as [ThreadId, ThreadId, ThreadId];
  before.usage.recordUsage(a, [call("a1", 10), call("a2", 20)]);
  before.usage.recordUsage(b, [call("b1", 100)]);
  before.usage.recordUsage(purged, [call("p1", 1000)]);
  const total = before.usage.usageReport({ since: null }).total;
  before.close();
  const db = new DatabaseSync(path);
  const owned = arcMigrations.findIndex((sql) => sql.includes("usage_days_owned"));
  db.exec(`BEGIN; DELETE FROM usage_records WHERE thread = '${purged}';
    CREATE TABLE usage_days_was (day TEXT NOT NULL, project TEXT NOT NULL, role TEXT NOT NULL, agent TEXT NOT NULL, model TEXT NOT NULL,
      input INTEGER NOT NULL, output INTEGER NOT NULL, cache_write INTEGER NOT NULL, cache_read INTEGER NOT NULL, calls INTEGER NOT NULL,
      PRIMARY KEY (day, project, role, agent, model)) STRICT;
    INSERT INTO usage_days_was SELECT day, project, role, agent, model, sum(input), sum(output), sum(cache_write), sum(cache_read), sum(calls) FROM usage_days GROUP BY 1, 2, 3, 4, 5;
    DROP TABLE usage_days; ALTER TABLE usage_days_was RENAME TO usage_days; ALTER TABLE pylons DROP COLUMN booted_at; ${workerTablesBefore} UPDATE arc_schema SET version = ${owned}; COMMIT`);
  db.close();
  const after = openRegistry(path);
  t.after(() => after.close());
  const report = after.usage.usageReport({ since: null, by: ["owner"] });
  assert.deepEqual(report.total, total, "the migration keeps every call's tokens");
  assert.deepEqual(report.by.owner!.map((r) => [r.key, r.input, r.calls]), [[operator, 1000, 1], [bob, 100, 1], [alice, 30, 2]]);
});

test("the merge policy holds a change inside the arc list as irreversible, even one that names no table", async (t) => {
  const dir = await tempDir("nexus-schema-diff-", t);
  const declaration = "export const arcMigrations: Migrations = [\n";
  const shipped = readFileSync(new URL("./schema.ts", import.meta.url), "utf8");
  assert.ok(shipped.includes(declaration));
  // The arc's own migrations name tables, which the diff's context would show, so the list starts empty here.
  const source = shipped.slice(0, shipped.indexOf(declaration) + declaration.length) + shipped.slice(shipped.indexOf("\n];", shipped.indexOf(declaration)) + 1);
  const withArc = (...entries: string[]) => source.replace(declaration, declaration + entries.join(""));
  const first = "  `UPDATE threads SET title = title;`,\n";
  const long = "  // A long one.\n  `UPDATE threads\n     SET title = title\n     WHERE 1;`,\n";
  // git's own hunk header, which GitHub's patch carries too, is the nearest line before the hunk that starts a declaration.
  const patch = (before: string, after: string) => {
    writeFileSync(join(dir, "a.ts"), before);
    writeFileSync(join(dir, "b.ts"), after);
    try {
      execFileSync("git", ["diff", "--no-index", "--no-color", "a.ts", "b.ts"], { cwd: dir, encoding: "utf8" });
    } catch (err) {
      const out = (err as { stdout: string }).stdout;
      return out.slice(out.indexOf("@@"));
    }
    throw new Error("the files do not differ");
  };
  const review = testReview();
  for (const [what, before, after] of [["the arc's first migration", source, withArc(first)], ["a migration after a long one", withArc(long), withArc(long, first)]] as const) {
    const diff = patch(before, after);
    assert.doesNotMatch(diff, /CREATE|ALTER|DROP/, what);
    const codes = headHolds({ review, deploys: true, files: [{ path: "src/control/schema.ts", previous: null, patch: diff }] }).map((h) => h.code);
    assert.ok(codes.includes("reserved-path:irreversible"), `${what} is held: ${diff.split("\n")[0]}`);
  }
});

test("the arc's boot migration counts every pylon an install had as booted, so its thread keeps the idle rules", async (t) => {
  const path = join(await tempDir("nexus-schema-boot-", t), "registry.db");
  const before = openRegistry(path);
  seedRegistry(before, { nodes: [testNode] });
  const thread = addThread(before, { booted: false });
  before.close();
  const db = new DatabaseSync(path);
  const boot = arcMigrations.findIndex((sql) => sql.includes("booted_at"));
  db.exec(`BEGIN; ALTER TABLE pylons DROP COLUMN booted_at; ${workerTablesBefore} UPDATE arc_schema SET version = ${boot}; COMMIT`);
  db.close();
  const after = openRegistry(path);
  t.after(() => after.close());
  assert.notEqual(after.threads.pylon(thread.pylonId)!.bootedAt, undefined);
  assert.equal(after.threads.thread(thread.id)!.awaitingFirstBoot, undefined);
});

test("the lookups the arc's index migration serves read their indexes, with no sort, rather than whole tables", () => {
  const db = new DatabaseSync(":memory:");
  migrate(db);
  // As thread-store.ts asks them, whose plans these were made for.
  const plans = {
    "SELECT t.* FROM thread_archives a CROSS JOIN threads t ON t.id = a.thread WHERE t.status = 'archived' AND a.usage_settled_at IS NULL ORDER BY a.archived_at, a.thread":
      ["SCAN a USING INDEX thread_archives_unsettled", "SEARCH t USING INDEX sqlite_autoindex_threads_1 (id=?)"],
    "SELECT * FROM pylons WHERE node = ? AND submitted IS NOT NULL AND json_extract(submitted, '$.job.kind') = 'spawn' ORDER BY id":
      ["SEARCH pylons USING INDEX pylons_node_submitted (node=?)"],
    "SELECT 1 FROM pylons WHERE node = ? AND submitted IS NOT NULL LIMIT 1": ["SEARCH pylons USING INDEX pylons_node_submitted (node=?)"],
    "SELECT record FROM questions WHERE thread = ?": ["SEARCH questions USING INDEX questions_thread (thread=?)"],
    "SELECT thread, seen_at FROM seen_marks WHERE person = ?": ["SEARCH seen_marks USING COVERING INDEX seen_marks_person (person=?)"],
    "SELECT name FROM nodes WHERE tailnet_node_id = ?": ["SEARCH nodes USING INDEX nodes_tailnet_node_id (tailnet_node_id=?)"],
  };
  for (const [sql, plan] of Object.entries(plans)) assert.deepEqual(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((p) => p.detail), plan, sql);
  db.close();
});

test("the lookups the index migration serves read their indexes, with no sort, rather than whole tables", () => {
  const db = new DatabaseSync(":memory:");
  for (const sql of migrations) db.exec(sql);
  // As thread-store.ts asks them, whose plans these were made for.
  const plans = {
    "SELECT t.* FROM thread_archives a CROSS JOIN threads t ON t.id = a.thread WHERE t.status = 'archived' AND a.usage_settled_at IS NULL ORDER BY a.archived_at, a.thread":
      ["SCAN a USING INDEX thread_archives_unsettled", "SEARCH t USING INDEX sqlite_autoindex_threads_1 (id=?)"],
    "SELECT * FROM pylons WHERE node = ? AND submitted IS NOT NULL AND json_extract(submitted, '$.job.kind') = 'spawn' ORDER BY id":
      ["SEARCH pylons USING INDEX pylons_node_submitted (node=?)"],
    "SELECT 1 FROM pylons WHERE node = ? AND submitted IS NOT NULL LIMIT 1": ["SEARCH pylons USING INDEX pylons_node_submitted (node=?)"],
    "SELECT record FROM questions WHERE thread = ?": ["SEARCH questions USING INDEX questions_thread (thread=?)"],
    "SELECT name FROM nodes WHERE tailnet_node_id = ?": ["SEARCH nodes USING INDEX nodes_tailnet_node_id (tailnet_node_id=?)"],
  };
  for (const [sql, plan] of Object.entries(plans)) assert.deepEqual(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((p) => p.detail), plan, sql);
  db.close();
});

test("main at 60, synced multiplayer at 60 with arc 6, and pre-sync multiplayer at 59 with arc 6 all upgrade cleanly and raise user_version past main", () => {
  const preSyncMain = versionBefore(/CREATE INDEX IF NOT EXISTS questions_thread\b/);
  const mainAtMerge = preSyncMain + 1;
  const mainOnly = { main: migrations.slice(0, mainAtMerge), arc: [] as Migrations };

  // Single-person install from main: user_version 60, no arc_schema table. Upgrading applies the arc migrations and
  // raises user_version past main so a main control plane refuses the migrated registry instead of half-running on it.
  const solo = mainRegistry(new DatabaseSync(":memory:"), mainOnly.main);
  assert.equal(userVersion(solo), mainAtMerge);
  assert.equal(solo.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'arc_schema'").get()!.n, 0);
  migrate(solo);
  assert.equal(userVersion(solo), migrations.length);
  assert.equal(arcVersion(solo), arcMigrations.length);
  assert.throws(
    () => migrate(solo, mainOnly),
    { message: `the registry is at schema version ${migrations.length}, newer than this control plane's ${mainAtMerge}` },
    "an older main control plane refuses the migrated registry",
  );
  solo.close();

  // Synced multiplayer install: user_version 60 plus arc 6. Raising user_version leaves tables, indexes, and rows intact.
  const synced = new DatabaseSync(":memory:");
  synced.exec("PRAGMA foreign_keys = ON");
  migrate(synced, { main: mainOnly.main, arc: arcMigrations.slice(0, 6) });
  assert.equal(userVersion(synced), mainAtMerge);
  assert.equal(arcVersion(synced), 6);
  const syncedBefore = snapshot(synced);
  migrate(synced, { main: migrations.slice(0, mainAtMerge + 1), arc: arcMigrations.slice(0, 6) });
  assert.deepEqual(snapshot(synced), syncedBefore, "raising user_version over synced arc 6 changes no tables or rows");
  migrate(synced);
  assert.equal(userVersion(synced), migrations.length);
  assert.equal(arcVersion(synced), arcMigrations.length);
  assert.throws(() => migrate(synced, mainOnly), { message: `the registry is at schema version ${migrations.length}, newer than this control plane's ${mainAtMerge}` });
  synced.close();

  // Pre-sync multiplayer install: user_version 59 plus arc 6. Entry 60's CREATE INDEX IF NOT EXISTS statements and the
  // subsequent user_version bump both apply as no-ops alongside the arc's index migration.
  const preSync = new DatabaseSync(":memory:");
  preSync.exec("PRAGMA foreign_keys = ON");
  migrate(preSync, { main: migrations.slice(0, preSyncMain), arc: arcMigrations.slice(0, 6) });
  assert.equal(userVersion(preSync), preSyncMain);
  assert.equal(arcVersion(preSync), 6);
  const preSyncBefore = snapshot(preSync);
  migrate(preSync, { main: mainOnly.main, arc: arcMigrations.slice(0, 6) });
  assert.equal(userVersion(preSync), mainAtMerge);
  assert.equal(arcVersion(preSync), 6);
  assert.deepEqual(snapshot(preSync), preSyncBefore, "entry 60 over arc 6 is a no-op");
  migrate(preSync, { main: migrations.slice(0, mainAtMerge + 1), arc: arcMigrations.slice(0, 6) });
  assert.deepEqual(snapshot(preSync), preSyncBefore, "raising user_version over pre-sync 59 plus arc 6 changes no tables or rows");
  migrate(preSync);
  assert.equal(userVersion(preSync), migrations.length);
  assert.equal(arcVersion(preSync), arcMigrations.length);
  assert.throws(() => migrate(preSync, mainOnly), { message: `the registry is at schema version ${migrations.length}, newer than this control plane's ${mainAtMerge}` });
  preSync.close();
});

test("the previews title/description migration applies to a registry at the version before it, keeping existing previews with null title and description", async (t) => {
  const path = join(await tempDir("nexus-schema-previews-", t), "registry.db");
  const seeded = seedRegistry(openRegistry(path));
  const thread = addThread(seeded);
  seeded.threads.allocatePreviews(thread.pylonId, [{ service: "web", title: "Web", description: "Main UI" }], { first: 8443, last: 8443 });
  seeded.threads.apply({ record: "preview", pylonId: thread.pylonId, service: "web", httpsPort: 8443, ready: true });
  seeded.close();

  const beforeVersion = versionBefore(/ALTER TABLE previews ADD COLUMN title\b/);
  rewindTo(path, beforeVersion);
  const rewound = new DatabaseSync(path);
  assert.equal(userVersion(rewound), beforeVersion);
  const cols = (rewound.prepare("SELECT name FROM pragma_table_info('previews')").all() as { name: string }[]).map((c) => c.name);
  assert.ok(!cols.includes("title") && !cols.includes("description"), "rewound registry has no title or description columns");
  rewound.close();

  const after = openRegistry(path);
  t.after(() => after.close());
  const [preview] = after.threads.previews(thread.pylonId);
  assert.deepEqual(preview, {
    pylon: thread.pylonId, service: "web", httpsPort: 8443, ready: true, failed: null,
    url: "https://rj-firebat.tail.ts.net:8443/", title: null, description: null,
  });
});

test("harnessSchema is the schema version the installed pi-durable migrates the harness's storage to, so a pi-durable upgrade that migrates it says so here", () => {
  assert.equal(harnessSchema, CURRENT_SQLITE_SCHEMA_VERSION);
});
