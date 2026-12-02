import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { migrations } from "./schema.ts";
import { versionBefore } from "../test-support/schema-kit.ts";

const tables = (db: DatabaseSync) => db.prepare("SELECT name, wr FROM pragma_table_list WHERE schema = 'main' AND type = 'table'").all() as { name: string; wr: number }[];
// The questions migration keeps rowids for the order of questions asked in one millisecond, so a row's rowid is part of it.
const snapshot = (db: DatabaseSync) => ({
  objects: db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all(),
  rows: Object.fromEntries(tables(db).sort((a, b) => a.name.localeCompare(b.name)).map(({ name, wr }) =>
    [name, db.prepare(`SELECT ${wr ? "" : "rowid AS _rowid, "}* FROM "${name}"`).all().map((row) => JSON.stringify(row)).sort()])),
});

test("from the passkeys' migration on, each that alters and drops no earlier table, applied again to the registry it made, changes nothing", () => {
  const first = versionBefore(/CREATE TABLE IF NOT EXISTS passkeys\b/);
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  let checked = 0;
  for (const [version, sql] of migrations.entries()) {
    const earlier = new Set(tables(db).map((t) => t.name));
    db.exec(sql);
    const changesEarlier = [...sql.replace(/--.*$/gm, "").matchAll(/\b(?:ALTER|DROP) TABLE (?!IF EXISTS\b)(\w+)/gi)].some((match) => earlier.has(match[1]!));
    if (version < first || changesEarlier) continue;
    const made = snapshot(db);
    assert.doesNotThrow(() => db.exec(sql), `migration ${version} applies again`);
    assert.deepEqual(snapshot(db), made, `migration ${version} applied again changes nothing`);
    checked++;
  }
  db.close();
  assert.ok(checked > 0, "the rule covers some migration");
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
