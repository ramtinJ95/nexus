/**
 * The questions table's migrations: the one that let a question name a node in place of a thread, the one that names
 * each question's kind, and the one that turned what each node's cleanup questions deleted into rows of cleanup_deletes
 * and removed every node question.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openRegistry } from "./registry.ts";
import { migrations } from "./schema.ts";
import { askRecord } from "./questions.ts";
import type { Question } from "../contract/reviews.ts";
import { rewindTo, versionBefore } from "../test-support/schema-kit.ts";
import { seedRegistry, testPylon, testRegistry, testThread } from "../test-support/registry-kit.ts";
import { tempDir } from "../test-support/kit.ts";
import type { NodeName, TailnetNodeId, ThreadId } from "../foundation/ids.ts";

const dir = await tempDir("nexus-node-questions-");
const node = "rj-firebat" as NodeName;
const thread = testThread({ id: "th-1" as ThreadId });
const migration = /CREATE TABLE questions_by_subject\b/;

test("the migration keeps every thread question as it was, in its order, answered or not, and its thread's attention", (t) => {
  const path = join(dir, `${randomUUID()}.db`);
  const before = openRegistry(path);
  seedRegistry(before);
  before.threads.createThread(thread, testPylon(thread));
  const ask = { thread: thread.id, options: ["Yes", "No"], answerer: "person" as const, askedAt: 5 };
  before.questions.askQuestion({ kind: "judgment", ...ask, id: "qn-b", text: "First?", failure: 0, reserved: null });
  before.questions.askQuestion({ kind: "holds", ...ask, id: "qn-a", text: "Second?", reserved: "image-rebuild", answerer: "deployer", holds: { review: "rv-1", head: "h", base: null, holds: [] } });
  before.questions.askQuestion({ kind: "judgment", ...ask, id: "qn-c", text: "Third?", askedAt: 4, failure: 0, reserved: null });
  before.questions.answerQuestion(before.questions.question("qn-c")!, { option: "No", by: "nLAPTOP" as TailnetNodeId, at: 6 });
  const questions = before.questions.questions(thread.id);
  before.close();
  rewindTo(path, versionBefore(migration));
  const old = new DatabaseSync(path);
  const rows = old.prepare("SELECT rowid, id, thread, record FROM questions ORDER BY rowid").all();
  assert.equal(old.prepare("SELECT \"notnull\" FROM pragma_table_info('questions') WHERE name = 'thread'").get()!.notnull, 1, "the old table needs a thread");
  old.close();

  const after = testRegistry(t, path);
  const raw = new DatabaseSync(path);
  t.after(() => raw.close());
  assert.deepEqual(raw.prepare("SELECT rowid, id, thread, record FROM questions ORDER BY rowid").all(), rows, "each row, its rowid and its record are as they were");
  assert.deepEqual(after.questions.questions(thread.id), questions);
  assert.equal(after.threads.attention(thread.id), "decision", "the open questions still need the person");
});

const cleanupMigration = /CREATE TABLE IF NOT EXISTS cleanup_deletes\b/;
const testbench = "infra-testbench" as NodeName;
const release = "a".repeat(40);
/** A node's cleanup question as the registry stored one before the cleanup deleted on its own. */
const nodeQuestion = (id: string, on: NodeName, items: unknown[], answer: { option: string; at: number } | null, outcomes: Record<string, unknown> = {}) => ({
  kind: "cleanup", id, node: on, text: `${on} holds things nothing needs any more. Delete them?`, options: ["Delete", "Keep"], reserved: null, answerer: "person",
  askedAt: 1, cleanup: { items, outcomes }, answer: answer === null ? null : { ...answer, by: "nLAPTOP" },
});

test("the cleanup migration turns each delete an answered cleanup question recorded into a row at the answer's time, and removes every node question, open ones too", (t) => {
  const path = join(dir, `${randomUUID()}.db`);
  const before = seedRegistry(openRegistry(path), { nodes: [node, testbench] });
  before.threads.createThread(thread, testPylon(thread));
  const open = before.questions.askQuestion({ kind: "judgment", id: "judgment:3", thread: thread.id, text: "Retry?", options: ["Retry", "Leave it failed"], reserved: null, answerer: "person", askedAt: 2, failure: 3 });
  before.close();
  rewindTo(path, versionBefore(cleanupMigration));
  const old = new DatabaseSync(path);
  const insert = old.prepare("INSERT INTO questions (id, node, record) VALUES (?, ?, ?)");
  for (const q of [
    nodeQuestion("cleanup-rj-firebat-1", node, [
      { kind: "template", id: "tpl-0000000000a1", project: null, bytes: 2048 },
      { kind: "release", name: release, commit: release, bytes: 1024 },
      { kind: "image", id: "img-000000000001", bytes: 9 },
    ], { option: "Delete", at: 8 }, {
      "tpl-0000000000a1": { state: "deleted", bytes: 2000 },
      [`release-${release}`]: { state: "deleted", bytes: 1024 },
      "img-000000000001": { state: "skipped", reason: "pylon pylon-th-1 boots from it" },
    }),
    nodeQuestion("cleanup-rj-firebat-2", node, [{ kind: "image", id: "img-000000000002", bytes: 7 }], { option: "Keep", at: 9 }),
    nodeQuestion("cleanup-infra-testbench-1", testbench, [{ kind: "image", id: "img-000000000002", bytes: 4096 }, { kind: "image", id: "img-000000000004", bytes: 5 }],
      { option: "Delete", at: 20 }, { "img-000000000002": { state: "deleted", bytes: 4096 }, "img-000000000004": { state: "gone" } }),
    nodeQuestion("cleanup-infra-testbench-2", testbench, [{ kind: "image", id: "img-000000000005", bytes: 1 }], null),
  ]) insert.run(q.id, q.node, JSON.stringify(q));
  old.close();

  const after = testRegistry(t, path);
  const raw = new DatabaseSync(path);
  t.after(() => raw.close());
  const deletes = () => raw.prepare("SELECT node, at, kind, item, bytes FROM cleanup_deletes ORDER BY node, item").all().map((r) => ({ ...r }));
  assert.deepEqual(deletes(), [
    { node: testbench, at: 20, kind: "image", item: "img-000000000002", bytes: 4096 },
    { node, at: 8, kind: "release", item: release, bytes: 1024 },
    { node, at: 8, kind: "template", item: "tpl-0000000000a1", bytes: 2000 },
  ], "each delete, with the space its outcome freed, and no skip, gone item or kept question");
  assert.deepEqual(Object.fromEntries(after.cleanup.freedSince(0)), { [node]: { bytes: 3024, last: 8 }, [testbench]: { bytes: 4096, last: 20 } });
  assert.equal(raw.prepare("SELECT count(*) AS n FROM questions WHERE node IS NOT NULL").get()!.n, 0, "every node question went, the open one too");
  assert.deepEqual(after.questions.questions(thread.id), [{ ...open, answer: null }], "a thread's question stays");
  assert.equal(after.threads.attention(thread.id), "decision");

  raw.exec(migrations[versionBefore(cleanupMigration)]!);
  assert.equal(deletes().length, 3, "applied again, it changes nothing");
});

test("the kind migration names each stored question's kind from the field it held, keeps every other field, and changes nothing applied again", (t) => {
  const path = join(dir, `${randomUUID()}.db`);
  const before = seedRegistry(openRegistry(path));
  before.threads.createThread(thread, testPylon(thread));
  const base = { thread: thread.id, text: "Go?", options: ["Yes", "No"], reserved: null, answerer: "person" as const, askedAt: 5 };
  before.questions.askQuestion({ ...base, kind: "proposal", id: "plan:th-1:b1:01", proposal: { block: "b1", index: 1, key: "a", title: "A", brief: "Build A.", after: [] } });
  before.questions.askQuestion(askRecord(thread.id, { session: "s1", toolUseId: "toolu_1", questions: [{ question: "Which?", header: "Pick", multiSelect: false, options: [{ label: "One", description: "" }] }] }, 6));
  before.questions.askQuestion({ ...base, kind: "holds", id: "holds-rv-1-a", reserved: "auth", answerer: "deployer", holds: { review: "rv-1", head: "a".repeat(40), base: "main", holds: [{ code: "reserved-path:auth", text: "Always needs the person." }] } });
  before.questions.askQuestion({ ...base, kind: "judgment", id: "judgment:7", failure: 7 });
  before.questions.askQuestion({ ...base, kind: "judgment", id: "judgment:8", failure: 8 });
  before.questions.answerQuestion(before.questions.question("judgment:8")!, { option: "Yes", by: "nLAPTOP" as TailnetNodeId, at: 9 });
  before.close();

  const stripped = new DatabaseSync(path);
  stripped.prepare("UPDATE questions SET record = json_set(record, '$.withdrawn', json(?)) WHERE id = 'judgment:7'").run(JSON.stringify({ by: "archive", at: 10 }));
  const asked = (stripped.prepare("SELECT id, record FROM questions ORDER BY rowid").all() as { id: string; record: string }[]).map((r) => JSON.parse(r.record) as Question);
  stripped.exec("UPDATE questions SET record = json_remove(record, '$.kind')");
  stripped.close();
  const kindMigration = /json_set\(record, '\$\.kind'/;
  rewindTo(path, versionBefore(kindMigration));

  const after = testRegistry(t, path);
  assert.deepEqual(asked.map((q) => after.questions.question(q.id)), asked, "each question has the kind it was asked with, and every other field as it was");
  assert.deepEqual(asked.map((q) => q.kind), ["proposal", "ask", "holds", "judgment", "judgment"]);
  assert.equal(after.threads.attention(thread.id), "decision", "the open proposal, ask and holds questions still need the person");

  const raw = new DatabaseSync(path);
  t.after(() => raw.close());
  const rows = () => raw.prepare("SELECT rowid, id, thread, node, record FROM questions ORDER BY rowid").all();
  const migrated = rows();
  raw.exec(migrations[versionBefore(kindMigration)]!);
  assert.deepEqual(rows(), migrated, "applied again, it changes nothing");
});
