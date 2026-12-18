/**
 * The registry's schema: every migration, in order, in the two lists that db.ts applies. Each table is made here, so
 * the log stays one ordered history across features. The merge policy holds a change to it as irreversible.
 */
/**
 * The schema version pi-durable migrates the harness's storage to as it opens it, and the newest it opens, which the
 * deployer reads from each release without its node_modules. schema.test.ts checks it against pi-durable's.
 */
export const harnessSchema = 2;

/** An ordered list of migrations. Each list is applied in order, and none that has shipped is ever edited. */
export type Migrations = readonly string[];

/**
 * Applied in order. The database's user_version counts the ones already applied. Never edit one that has shipped.
 * From the passkeys' migration on, one that alters and drops no table an earlier migration made applies again unchanged
 * to a registry rewound past it, which schema.test.ts checks.
 */
export const migrations: Migrations = [
  `
  CREATE TABLE nodes (
    name TEXT PRIMARY KEY,
    tailnet_host TEXT NOT NULL,
    tailnet_node_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('online', 'offline')),
    capacity TEXT,
    observation TEXT
  ) STRICT;
  CREATE TABLE projects (id TEXT PRIMARY KEY, record TEXT NOT NULL) STRICT;
  CREATE TABLE threads (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    project TEXT NOT NULL REFERENCES projects (id),
    status TEXT NOT NULL CHECK (status IN ('active', 'idle', 'archived', 'deleted')),
    conversation_id TEXT,
    started_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    agent_turn_running INTEGER NOT NULL,
    last_agent_activity_at INTEGER NOT NULL,
    last_human_activity_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE pylons (
    id TEXT PRIMARY KEY,
    thread TEXT NOT NULL UNIQUE REFERENCES threads (id),
    node TEXT NOT NULL REFERENCES nodes (name),
    boot TEXT NOT NULL,
    first_boot TEXT NOT NULL,
    live TEXT NOT NULL,
    live_hash TEXT NOT NULL,
    pauses INTEGER NOT NULL,
    submitted TEXT,
    attempts TEXT NOT NULL,
    failed TEXT
  ) STRICT;
  CREATE TABLE sessions (
    pylon TEXT NOT NULL REFERENCES pylons (id),
    herdr_pane TEXT NOT NULL,
    harness TEXT NOT NULL,
    harness_session_id TEXT,
    status TEXT NOT NULL,
    PRIMARY KEY (pylon, herdr_pane)
  ) STRICT;
  CREATE TABLE previews (
    pylon TEXT NOT NULL REFERENCES pylons (id),
    service TEXT NOT NULL,
    https_port INTEGER NOT NULL,
    ready INTEGER NOT NULL,
    PRIMARY KEY (pylon, service)
  ) STRICT;
  CREATE TABLE outputs (
    thread TEXT NOT NULL REFERENCES threads (id),
    kind TEXT NOT NULL CHECK (kind IN ('branch', 'diff', 'preview', 'file')),
    ref TEXT NOT NULL,
    PRIMARY KEY (thread, kind, ref)
  ) STRICT;
  CREATE TABLE orphans (node TEXT NOT NULL, pylon_id TEXT NOT NULL, PRIMARY KEY (node, pylon_id)) STRICT;
  CREATE TABLE jobs (
    subject TEXT PRIMARY KEY,
    job_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('running', 'succeeded', 'failed')),
    status TEXT NOT NULL
  ) STRICT;
  CREATE TABLE images (id TEXT PRIMARY KEY, manifest TEXT NOT NULL) STRICT;
  CREATE TABLE templates (id TEXT PRIMARY KEY, project TEXT NOT NULL, record TEXT NOT NULL) STRICT;
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  `,
  // A pylon's attempts carry the last failure's message. Failures recorded before kept only their code.
  `
  UPDATE pylons SET attempts = json_object(
    'count', json_extract(attempts, '$.count'),
    'last', json(CASE WHEN json_extract(attempts, '$.lastCode') IS NULL THEN NULL ELSE json_object(
      'at', json_extract(attempts, '$.lastFailedAt'),
      'code', json_extract(attempts, '$.lastCode'),
      'message', 'recorded before the registry kept failure messages'
    ) END)
  );
  `,
  // A preview's https port is unique on its node, so each row carries the node its pylon runs on.
  `
  CREATE TABLE node_previews (
    pylon TEXT NOT NULL REFERENCES pylons (id),
    node TEXT NOT NULL REFERENCES nodes (name),
    service TEXT NOT NULL,
    https_port INTEGER NOT NULL,
    ready INTEGER NOT NULL,
    PRIMARY KEY (pylon, service),
    UNIQUE (node, https_port)
  ) STRICT;
  INSERT INTO node_previews SELECT previews.pylon, pylons.node, previews.service, previews.https_port, previews.ready
    FROM previews JOIN pylons ON pylons.id = previews.pylon;
  DROP TABLE previews;
  ALTER TABLE node_previews RENAME TO previews;
  `,
  // A human retry of a failed pylon, which lets the planner settle a broken instance once.
  `
  ALTER TABLE pylons ADD COLUMN retrying INTEGER NOT NULL DEFAULT 0;
  `,
  // A session's title, so a human can tell its sessions apart. Sessions observed before keep none until the next observation.
  `
  ALTER TABLE sessions ADD COLUMN title TEXT;
  `,
  // BootInputs.repo became RepoInit. Every stored repo was a clone, which is the old shape plus its kind, in a
  // pylon's boot and in a spawn it has submitted, which a retry sends again.
  `
  UPDATE pylons SET boot = json_set(boot, '$.repo.kind', 'clone');
  UPDATE pylons SET submitted = json_set(submitted, '$.job.boot.repo.kind', 'clone')
    WHERE submitted IS NOT NULL AND json_extract(submitted, '$.job.kind') = 'spawn';
  `,
  // A paused pylon's sessions keep their rows, and a session its last wake failed to bring back has one, which may
  // have no pane, so a session is keyed by its ID. Every session recorded before was running in its pane.
  `
  CREATE TABLE pylon_sessions (
    pylon TEXT NOT NULL REFERENCES pylons (id),
    id TEXT NOT NULL,
    herdr_pane TEXT,
    harness TEXT NOT NULL,
    harness_session_id TEXT,
    status TEXT NOT NULL,
    title TEXT,
    state TEXT NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'paused', 'failed')),
    message TEXT,
    PRIMARY KEY (pylon, id),
    CHECK ((state = 'failed') = (message IS NOT NULL)),
    CHECK (state <> 'running' OR herdr_pane IS NOT NULL)
  ) STRICT;
  INSERT INTO pylon_sessions (pylon, id, herdr_pane, harness, harness_session_id, status, title)
    SELECT pylon, herdr_pane, herdr_pane, harness, harness_session_id, status, title FROM sessions;
  DROP TABLE sessions;
  ALTER TABLE pylon_sessions RENAME TO sessions;
  `,
  `ALTER TABLE threads ADD COLUMN seen_at INTEGER;
   ALTER TABLE threads ADD COLUMN last_reply_at INTEGER;`,
  `CREATE TABLE pr_watches (thread TEXT PRIMARY KEY REFERENCES threads (id), record TEXT NOT NULL) STRICT;`,
  `CREATE TABLE release_reports (node TEXT NOT NULL, role TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY (node, role)) STRICT;`,
  `CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, thread TEXT, project TEXT, kind TEXT NOT NULL, payload TEXT NOT NULL) STRICT;`,
  `CREATE TABLE session_activity (thread TEXT NOT NULL, session TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(thread, session)) STRICT;
   CREATE TABLE event_receipts (node TEXT PRIMARY KEY, sequence INTEGER NOT NULL) STRICT;
   CREATE TABLE claude_workers (thread TEXT PRIMARY KEY, prompt TEXT NOT NULL, state TEXT NOT NULL) STRICT;
   CREATE TABLE thread_attention (thread TEXT PRIMARY KEY, attention TEXT, parked INTEGER NOT NULL DEFAULT 0) STRICT;`,
  `ALTER TABLE session_activity ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
   CREATE INDEX session_activity_updated ON session_activity(updated_at);`,
  `CREATE INDEX events_thread_id ON events(thread, id);
   CREATE INDEX events_project_id ON events(project, id);
   CREATE INDEX events_kind_id ON events(kind, id);`,
  `CREATE TABLE session_order (thread TEXT NOT NULL, session TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, PRIMARY KEY(thread, session)) STRICT;
   CREATE TABLE session_order_floor (thread TEXT PRIMARY KEY, at INTEGER NOT NULL) STRICT;`,
  `ALTER TABLE claude_workers ADD COLUMN message TEXT;`,
  `ALTER TABLE claude_workers ADD COLUMN session TEXT;`,
  `ALTER TABLE claude_workers ADD COLUMN model TEXT;
   UPDATE claude_workers SET model = 'claude-opus-5-5' WHERE state = 'pending';`,
  // A Claude worker's transcript as last read from its pylon, so a paused pylon or a restarted control plane still
  // shows it, and the messages typed into the worker, so a retried send is not typed twice.
  `CREATE TABLE claude_transcripts (thread TEXT PRIMARY KEY, session TEXT NOT NULL, byte_offset INTEGER NOT NULL, skipping INTEGER NOT NULL, dropped INTEGER NOT NULL, read_at INTEGER NOT NULL) STRICT;
   CREATE TABLE claude_entries (thread TEXT NOT NULL, seq INTEGER NOT NULL, entry TEXT NOT NULL, PRIMARY KEY (thread, seq)) STRICT;
   CREATE TABLE claude_messages (thread TEXT NOT NULL, request_id TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('sending', 'sent')), result TEXT,
     PRIMARY KEY (thread, request_id), CHECK ((state = 'sent') = (result IS NOT NULL))) STRICT;`,
  // The hash of the transcript's bytes before the stored offset. One stored before it matches none, so its reader starts over.
  `ALTER TABLE claude_transcripts ADD COLUMN before_hash TEXT NOT NULL DEFAULT '';`,
  // When the running harness turn and each working session's turn began, by control's clock. A turn running before
  // has none, as its start was never seen.
  `ALTER TABLE threads ADD COLUMN agent_turn_started_at INTEGER;
   ALTER TABLE session_activity ADD COLUMN started_at INTEGER;`,
  // A builder thread's latest review, keyed by its builder. `reviewer` is the thread the review started to review it.
  `CREATE TABLE reviews (builder TEXT PRIMARY KEY REFERENCES threads (id), reviewer TEXT NOT NULL UNIQUE, record TEXT NOT NULL) STRICT;`,
  // The session and pylon-side stamp of a Claude worker thread's latest turn, which name its checkout snapshot.
  `ALTER TABLE claude_workers ADD COLUMN turn_session TEXT;
   ALTER TABLE claude_workers ADD COLUMN turn_at INTEGER;`,
  `ALTER TABLE threads ADD COLUMN placement TEXT;`,
  // What a waiting session's report said it waits for, such as a background command still running at the hold's cap.
  `ALTER TABLE session_activity ADD COLUMN message TEXT;`,
  `ALTER TABLE session_order ADD COLUMN event_ids TEXT;`,
  `ALTER TABLE threads ADD COLUMN setup TEXT;`,
  // Every pull request a review ever started for, which outlives the builder's record a later review replaces.
  `CREATE TABLE reviewed_prs (repo TEXT NOT NULL, number INTEGER NOT NULL, PRIMARY KEY (repo, number)) STRICT;
   INSERT OR IGNORE INTO reviewed_prs SELECT json_extract(record, '$.pr.repo'), json_extract(record, '$.pr.number') FROM reviews;`,
  // The person's passkeys, public keys only, and the codes root on the control plane's host makes to enrol one, hashed.
  `CREATE TABLE IF NOT EXISTS passkeys (id TEXT PRIMARY KEY, credential_id TEXT NOT NULL UNIQUE, record TEXT NOT NULL) STRICT;
   CREATE TABLE IF NOT EXISTS passkey_codes (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, used_at INTEGER) STRICT;`,
  // Threads queued to start once other threads' pull requests merge, keyed by the ID the thread gets when it starts.
  `CREATE TABLE IF NOT EXISTS queued_threads (id TEXT PRIMARY KEY, record TEXT NOT NULL) STRICT;`,
  // Landing from the dashboard no longer asks for a passkey, so their tables go. They never held a row.
  `DROP TABLE IF EXISTS passkeys;
   DROP TABLE IF EXISTS passkey_codes;`,
  // Every model call an agent made, by the ID its own record gives it, their sums per UTC day, and how far each source
  // was read. usage_since holds when counting started.
  `CREATE TABLE IF NOT EXISTS usage_records (id TEXT PRIMARY KEY, thread TEXT NOT NULL, project TEXT NOT NULL, role TEXT NOT NULL, agent TEXT NOT NULL,
     model TEXT NOT NULL, at INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, cache_write INTEGER NOT NULL, cache_read INTEGER NOT NULL) STRICT;
   CREATE INDEX IF NOT EXISTS usage_records_at ON usage_records(at);
   CREATE INDEX IF NOT EXISTS usage_records_thread ON usage_records(thread);
   CREATE TABLE IF NOT EXISTS usage_days (day TEXT NOT NULL, project TEXT NOT NULL, role TEXT NOT NULL, agent TEXT NOT NULL, model TEXT NOT NULL,
     input INTEGER NOT NULL, output INTEGER NOT NULL, cache_write INTEGER NOT NULL, cache_read INTEGER NOT NULL, calls INTEGER NOT NULL,
     PRIMARY KEY (day, project, role, agent, model)) STRICT;
   CREATE TABLE IF NOT EXISTS usage_cursors (source TEXT NOT NULL, key TEXT NOT NULL, position INTEGER NOT NULL, before TEXT NOT NULL, PRIMARY KEY (source, key)) STRICT;
   CREATE TABLE IF NOT EXISTS usage_since (at INTEGER NOT NULL) STRICT;
   INSERT INTO usage_since SELECT CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE NOT EXISTS (SELECT 1 FROM usage_since);`,
  // The usage backfill's run, with the pylon it holds and what it waits for, and each thread a run listed.
  `CREATE TABLE IF NOT EXISTS usage_backfill (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL CHECK (state IN ('running', 'stopped', 'done')),
     started_at INTEGER NOT NULL, finished_at INTEGER, thread TEXT, phase TEXT CHECK (phase IN ('reading', 'pausing')), since INTEGER, waiting TEXT,
     CHECK ((thread IS NULL) = (phase IS NULL) AND (thread IS NULL) = (since IS NULL))) STRICT;
   CREATE TABLE IF NOT EXISTS usage_backfill_threads (thread TEXT PRIMARY KEY REFERENCES threads (id), state TEXT NOT NULL CHECK (state IN ('pending', 'done', 'skipped')),
     reason TEXT, calls INTEGER NOT NULL, tokens INTEGER NOT NULL, at INTEGER,
     CHECK ((state = 'skipped') = (reason IS NOT NULL)), CHECK ((state = 'pending') = (at IS NULL))) STRICT;`,
  // Each start's request ID, the thread it made, started or queued, and a hash of the body it was asked with.
  `CREATE TABLE IF NOT EXISTS start_requests (request_id TEXT PRIMARY KEY, thread TEXT NOT NULL, body TEXT NOT NULL) STRICT;`,
  // Each question a thread asked the person, keyed by the ID its asker chose, with its answer once there is one.
  `CREATE TABLE IF NOT EXISTS questions (id TEXT PRIMARY KEY, thread TEXT NOT NULL REFERENCES threads (id), record TEXT NOT NULL) STRICT;`,
  // Each builder's nudges toward a pull request.
  `CREATE TABLE IF NOT EXISTS nudges (thread TEXT PRIMARY KEY REFERENCES threads (id), record TEXT NOT NULL) STRICT;`,
  // Pipeline items, and the pipeline on for project nexus, whose items start on their own. A project whose pipeline the
  // person turned off keeps it as null, so a registry rewound past this applies it again without turning it back on.
  `CREATE TABLE IF NOT EXISTS pipeline_items (id TEXT PRIMARY KEY, record TEXT NOT NULL) STRICT;
   UPDATE projects SET record = json_set(record, '$.pipeline', json('{"autoStart":true}')) WHERE id = 'nexus' AND json_type(record, '$.pipeline') IS NULL;`,
  // Each failed pylon's judgment, keyed by the thread.failed event of its failure, and the newest event when judgments
  // began, so no failure from before is ever judged.
  `CREATE TABLE IF NOT EXISTS judgments (failure INTEGER PRIMARY KEY, thread TEXT NOT NULL REFERENCES threads (id), record TEXT NOT NULL) STRICT;
   CREATE TABLE IF NOT EXISTS judgment_since (event INTEGER NOT NULL) STRICT;
   INSERT INTO judgment_since SELECT (SELECT coalesce(max(id), 0) FROM events) WHERE NOT EXISTS (SELECT 1 FROM judgment_since);`,
  // Each planning thread's token and what the control plane read from it and told it.
  `CREATE TABLE IF NOT EXISTS planning_threads (thread TEXT PRIMARY KEY REFERENCES threads (id), record TEXT NOT NULL) STRICT;`,
  // The asks whose AskUserQuestion dialogs each thread's pylon last reported waiting, which open its Claude worker's
  // questions.
  `CREATE TABLE IF NOT EXISTS waiting_asks (thread TEXT PRIMARY KEY REFERENCES threads (id), report TEXT NOT NULL) STRICT;`,
  // The join tokens root on the control plane's machine mints, hashed, and the nodes that joined with one, beside the
  // nodes control.json names.
  `CREATE TABLE IF NOT EXISTS join_tokens (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, used_at INTEGER, used_by TEXT) STRICT;
   CREATE TABLE IF NOT EXISTS joined_nodes (name TEXT PRIMARY KEY REFERENCES nodes (name), deploy_key TEXT NOT NULL, joined_at INTEGER NOT NULL) STRICT;`,
  // Each deleted thread's conversation the harness aborted, so a start aborts only those a crashed delete left.
  `CREATE TABLE IF NOT EXISTS aborted_conversations (conversation TEXT PRIMARY KEY) STRICT;`,
  // The dashboard and the API list a node's orphans from its observation, so nothing read this table.
  `DROP TABLE IF EXISTS orphans;`,
  // Who typed each message in claude_messages, and a SHA-256 of its text as typed, so a transcript's prompt reads as
  // Nexus's only when Nexus typed exactly that text. A message recorded before has no row here, so its sender is
  // unknown.
  `CREATE TABLE IF NOT EXISTS claude_senders (thread TEXT NOT NULL, request_id TEXT NOT NULL, sender TEXT NOT NULL, text_sha256 TEXT NOT NULL,
     PRIMARY KEY (thread, request_id)) STRICT;`,
  // When each archived thread was archived, which deletes its pylon a day later, and each pylon whose disk delete that archive's
  // settle sent, until its node no longer has it. A thread archived before has no time, so it gets this migration's, and no disk
  // goes until a day after it.
  `CREATE TABLE IF NOT EXISTS thread_archives (thread TEXT PRIMARY KEY REFERENCES threads (id), archived_at INTEGER NOT NULL) STRICT;
   CREATE TABLE IF NOT EXISTS disk_cleanups (pylon TEXT PRIMARY KEY REFERENCES pylons (id), thread TEXT NOT NULL REFERENCES threads (id), requested_at INTEGER NOT NULL) STRICT;
   INSERT OR IGNORE INTO thread_archives SELECT id, CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM threads WHERE status = 'archived';`,
  // Each daily report of nexus doctor's checks, kept 30 days.
  `CREATE TABLE IF NOT EXISTS doctor_reports (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, record TEXT NOT NULL) STRICT;`,
  // Each node's health samples, kept whole in tier raw and as buckets in the coarser tiers, by the bucket's start. The
  // key leads with the node, the tier and the time, so a node's range and pruning a node's tier are each one range of
  // it.
  `CREATE TABLE IF NOT EXISTS node_metrics (node TEXT NOT NULL, tier TEXT NOT NULL, at INTEGER NOT NULL, series TEXT NOT NULL,
     min REAL NOT NULL, sum REAL NOT NULL, max REAL NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (node, tier, at, series)) STRICT, WITHOUT ROWID;`,
  // The daily reports become the changes of nexus doctor's checks: a row each time a check's status changes, whose
  // record holds the change and when the person saw it. The daily reports, at most a day old and shown better by the
  // node graphs, are dropped rather than converted, as no change can be read from one, and so is a record that does not
  // parse. A change has no checks, so a registry rewound past this applies it again and keeps every change.
  `DELETE FROM doctor_reports WHERE CASE WHEN json_valid(record) THEN json_extract(record, '$.checks') IS NOT NULL ELSE 1 END;`,
  // A question's subject is a thread or a node, so its thread may be null. SQLite cannot drop NOT NULL from a column,
  // so the table is made again and every row copied into it as it was, rowid included, which keeps the order of
  // questions asked in one millisecond. Every row names a thread, which the old table's foreign key already checked.
  `CREATE TABLE questions_by_subject (
     id TEXT PRIMARY KEY,
     thread TEXT REFERENCES threads (id),
     node TEXT REFERENCES nodes (name),
     record TEXT NOT NULL,
     CHECK ((thread IS NULL) <> (node IS NULL))
   ) STRICT;
   INSERT INTO questions_by_subject (rowid, id, thread, record) SELECT rowid, id, thread, record FROM questions;
   DROP TABLE questions;
   ALTER TABLE questions_by_subject RENAME TO questions;`,
  // When each archive's settle read the token usage on its pylon's disk to the end, which that disk's delete waits on
  // with a backup begun after it, its settles that failed in a row, and why its usage cannot be read, as of a failed
  // pylon, whose disk goes without it, and the boot of each pylon whose transcripts a settle sealed, which never runs
  // active work. A thread archived before has none, so its disk stays until a settle reads it.
  `ALTER TABLE thread_archives ADD COLUMN usage_settled_at INTEGER;
   ALTER TABLE thread_archives ADD COLUMN settle_failures INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE thread_archives ADD COLUMN settle_failure TEXT;
   ALTER TABLE thread_archives ADD COLUMN settle_failed_at INTEGER
     CHECK ((settle_failures = 0) = (settle_failure IS NULL) AND (settle_failure IS NULL) = (settle_failed_at IS NULL) AND (usage_settled_at IS NULL OR settle_failures = 0));
   ALTER TABLE thread_archives ADD COLUMN usage_unread TEXT CHECK (usage_unread IS NULL OR (usage_settled_at IS NULL AND settle_failures = 0));
   ALTER TABLE pylons ADD COLUMN sealed_boot TEXT;`,
  // A failure judgment's question names its failure, and archiving its thread withdraws it while it is open. One asked
  // before names none, so it takes the failure in its ID, and an open one of a thread archived already is withdrawn as of
  // the archive, which settles that thread's attention as an archive now does. Applied again, it changes nothing.
  `UPDATE questions SET record = json_set(record, '$.failure', CAST(substr(id, 10) AS INTEGER)) WHERE id LIKE 'judgment:%' AND json_extract(record, '$.failure') IS NULL;
   UPDATE questions SET record = json_set(record, '$.withdrawn', json_object('by', 'archive', 'at', (SELECT archived_at FROM thread_archives a WHERE a.thread = questions.thread)))
     WHERE thread IN (SELECT thread FROM thread_archives) AND json_extract(record, '$.failure') IS NOT NULL
     AND json_extract(record, '$.answer') IS NULL AND json_extract(record, '$.withdrawn') IS NULL;`,
  // The project's standing rules a thread was started with, as JSON of their revision, text and the request ID of the
  // first message that carried them, so a resend of that message carries the same text after the rules change. A
  // thread started before has none.
  `ALTER TABLE threads ADD COLUMN standing_rules TEXT;`,
  // When a Claude worker's session ended during its latest turn, by the pylon's clock, and the record of Nexus resuming
  // a worker whose turn died. A worker from before has neither, so no turn of it died that Nexus saw.
  `ALTER TABLE claude_workers ADD COLUMN died_at INTEGER;
   ALTER TABLE claude_workers ADD COLUMN resume TEXT;`,
  // A question names its kind, which before was the one field of its kind it held: a node's is a cleanup, and a
  // thread's with no ask, holds or proposal is a failure judgment's. Applied again, it changes nothing.
  `UPDATE questions SET record = json_set(record, '$.kind', CASE WHEN node IS NOT NULL THEN 'cleanup'
     WHEN json_extract(record, '$.ask') IS NOT NULL THEN 'ask' WHEN json_extract(record, '$.holds') IS NOT NULL THEN 'holds'
     WHEN json_extract(record, '$.proposal') IS NOT NULL THEN 'proposal' ELSE 'judgment' END)
     WHERE json_extract(record, '$.kind') IS NULL;`,
  // The rounds each review spent, by its PR, so a later review of the PR counts them, whichever builder's record it
  // replaced. The review store writes the row of a review stored before as it opens.
  `CREATE TABLE IF NOT EXISTS review_rounds (review TEXT PRIMARY KEY, repo TEXT NOT NULL, number INTEGER NOT NULL, rounds INTEGER NOT NULL) STRICT;`,
  // When each deleted thread was deleted, which its purge from the registry a week later counts from, and when retention
  // began, which an archived thread's idle week counts from too. A thread deleted before has no time, so it gets this
  // migration's, and retention deletes and purges nothing until a week after it.
  `ALTER TABLE threads ADD COLUMN deleted_at INTEGER;
   UPDATE threads SET deleted_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE status = 'deleted' AND deleted_at IS NULL;
   INSERT OR IGNORE INTO settings (key, value) VALUES ('retention-since', CAST(CAST(strftime('%s', 'now') AS INTEGER) * 1000 AS TEXT));`,
  // A session's terminal is the address of its Herdr Core terminal, so the column named for Herdr's panes is renamed.
  // SQLite renames it in the table's check too, and every row keeps its value.
  `ALTER TABLE sessions RENAME COLUMN herdr_pane TO terminal;`,
  // When the node's observations first showed each of its pylons booting, stopping or deleting, as JSON by pylon ID, so
  // one stuck there is told however often the control plane restarted. A node observed before counts from its next save.
  `ALTER TABLE nodes ADD COLUMN transitions TEXT NOT NULL DEFAULT '{}';`,
  // When a Claude worker's latest turn ended and last reported running, by the pylon's clock, so a turn its pylon stopped
  // under is one that died. A turn from before ended unless its session's latest report says it ran, or its session's
  // end during it was recorded as its death.
  `ALTER TABLE claude_workers ADD COLUMN turn_ended_at INTEGER;
   ALTER TABLE claude_workers ADD COLUMN turn_beat_at INTEGER;
   UPDATE claude_workers SET turn_beat_at = coalesce((SELECT o.at FROM session_order o WHERE o.thread = claude_workers.thread AND o.session = claude_workers.turn_session), turn_at),
     turn_ended_at = CASE WHEN (SELECT o.kind FROM session_order o WHERE o.thread = claude_workers.thread AND o.session = claude_workers.turn_session) IN ('session.turn-started', 'session.heartbeat') OR coalesce(died_at, -1) >= turn_at THEN NULL ELSE turn_at END
     WHERE turn_at IS NOT NULL;`,
  // Indexes for the lookups each loop pass, ingest and dashboard read make by a column other than a table's key, which
  // otherwise scan the whole table. Applied again, each exists already.
  `CREATE INDEX IF NOT EXISTS questions_thread ON questions (thread) WHERE thread IS NOT NULL;
   CREATE INDEX IF NOT EXISTS questions_node ON questions (node) WHERE node IS NOT NULL;
   CREATE INDEX IF NOT EXISTS pylons_node_id ON pylons (node, id);
   CREATE INDEX IF NOT EXISTS pylons_node_submitted ON pylons (node, id) WHERE submitted IS NOT NULL;
   CREATE INDEX IF NOT EXISTS threads_status_project ON threads (status, project, created_at, id);
   CREATE INDEX IF NOT EXISTS threads_project_status ON threads (project, status, created_at, id);
   CREATE INDEX IF NOT EXISTS judgments_thread ON judgments (thread, failure);
   CREATE INDEX IF NOT EXISTS claude_workers_starting ON claude_workers (thread) WHERE state = 'starting';
   CREATE INDEX IF NOT EXISTS nodes_tailnet_node_id ON nodes (tailnet_node_id);
   CREATE INDEX IF NOT EXISTS templates_project ON templates (project, id);
   CREATE INDEX IF NOT EXISTS thread_archives_unsettled ON thread_archives (archived_at, thread) WHERE usage_settled_at IS NULL;`,
  // Raises user_version past main's 60 for the multiplayer merge. A deployer from main reads only PRAGMA user_version
  // and this list's length, so raising it makes that upgrade back up the registry before switching links, refuse
  // rollback once the release has run, and makes an older control plane refuse the arc-migrated registry instead of
  // opening tables it does not know. A registry already on the arc applies it as a no-op.
  `SELECT 1;`,
  // The harness each worker runs, by its ID in src/protocol/harnesses.ts. A worker from before ran Claude Code, the one
  // harness a worker could run.
  `ALTER TABLE claude_workers ADD COLUMN harness TEXT NOT NULL DEFAULT 'claude-code';`,
  // The cleanup deletes on its own, so no question asks about a node any more, and each delete is a row of its own: the
  // node, when, the template, image or release, by its ID or name, and the space it freed. Each delete an answered
  // cleanup question recorded becomes a row, at the time of the answer, and every node question goes, open ones too. The
  // questions table keeps its node column, null on every row from now on, since a migration of the arc's list indexes
  // it. Applied again, it finds no node question and changes nothing.
  `CREATE TABLE IF NOT EXISTS cleanup_deletes (node TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('template', 'image', 'release')),
     item TEXT NOT NULL, bytes INTEGER NOT NULL CHECK (bytes >= 0)) STRICT;
   CREATE INDEX IF NOT EXISTS cleanup_deletes_at ON cleanup_deletes (at);
   INSERT INTO cleanup_deletes (node, at, kind, item, bytes)
     SELECT q.node, q.record ->> '$.answer.at', i.value ->> 'kind', CASE i.value ->> 'kind' WHEN 'release' THEN i.value ->> 'name' ELSE i.value ->> 'id' END, o.value ->> 'bytes'
     FROM questions q, json_each(q.record, '$.cleanup.items') i, json_each(q.record, '$.cleanup.outcomes') o
     WHERE q.node IS NOT NULL AND o.value ->> 'state' = 'deleted'
       AND o.key = CASE i.value ->> 'kind' WHEN 'release' THEN 'release-' || (i.value ->> 'name') ELSE i.value ->> 'id' END;
   DELETE FROM questions WHERE node IS NOT NULL;`,
  // Each preview's title and description, from the service's declaration or a linked port's title, so a paused pylon's
  // preview keeps them while its facts are gone. Previews recorded before keep neither until the next observation.
  `ALTER TABLE previews ADD COLUMN title TEXT;
   ALTER TABLE previews ADD COLUMN description TEXT;`,
];

/**
 * The multiplayer arc's migrations, which the long-lived `multiplayer` branch appends to in place of `migrations`, so a
 * merge from main never meets a second migration under the same number. db.ts applies them after `migrations` and
 * counts them in the registry's arc_schema table, which the first one applied makes. A rewound registry loses that
 * table, so each one applies again unchanged unless it alters or drops a table an earlier migration made, which
 * schema.test.ts checks.
 */
export const arcMigrations: Migrations = [
  // Each thread's owner. A thread started before is the operator's, the one person of the install that started it.
  `ALTER TABLE threads ADD COLUMN owner TEXT NOT NULL DEFAULT 'operator';`,
  // What each person has seen of a thread someone else owns. The owner's mark stays threads.seen_at, which the thread's
  // attention reads, so a teammate reading the thread leaves the owner's unread reply unread.
  `CREATE TABLE IF NOT EXISTS seen_marks (thread TEXT NOT NULL REFERENCES threads (id), person TEXT NOT NULL, seen_at INTEGER, PRIMARY KEY (thread, person)) STRICT;`,
  // The day sums by the owner of each call's thread as well. A call still recorded sums under its thread's owner, and
  // what the sums hold of calls no longer recorded, those of deleted threads, under the operator.
  `CREATE TABLE usage_days_owned (day TEXT NOT NULL, project TEXT NOT NULL, role TEXT NOT NULL, agent TEXT NOT NULL, model TEXT NOT NULL, owner TEXT NOT NULL,
     input INTEGER NOT NULL, output INTEGER NOT NULL, cache_write INTEGER NOT NULL, cache_read INTEGER NOT NULL, calls INTEGER NOT NULL,
     PRIMARY KEY (day, project, role, agent, model, owner)) STRICT;
   INSERT INTO usage_days_owned SELECT date(r.at / 1000, 'unixepoch'), r.project, r.role, r.agent, r.model, coalesce(t.owner, 'operator'),
     sum(r.input), sum(r.output), sum(r.cache_write), sum(r.cache_read), count(*) FROM usage_records r LEFT JOIN threads t ON t.id = r.thread GROUP BY 1, 2, 3, 4, 5, 6;
   INSERT INTO usage_days_owned SELECT d.day, d.project, d.role, d.agent, d.model, 'operator', d.input - coalesce(o.input, 0), d.output - coalesce(o.output, 0),
       d.cache_write - coalesce(o.cache_write, 0), d.cache_read - coalesce(o.cache_read, 0), d.calls - coalesce(o.calls, 0)
     FROM usage_days d LEFT JOIN (SELECT day, project, role, agent, model, sum(input) AS input, sum(output) AS output, sum(cache_write) AS cache_write,
       sum(cache_read) AS cache_read, sum(calls) AS calls FROM usage_days_owned GROUP BY 1, 2, 3, 4, 5) o USING (day, project, role, agent, model)
     WHERE d.input <> coalesce(o.input, 0) OR d.output <> coalesce(o.output, 0) OR d.cache_write <> coalesce(o.cache_write, 0)
       OR d.cache_read <> coalesce(o.cache_read, 0) OR d.calls <> coalesce(o.calls, 0)
     ON CONFLICT DO UPDATE SET input = input + excluded.input, output = output + excluded.output, cache_write = cache_write + excluded.cache_write,
       cache_read = cache_read + excluded.cache_read, calls = calls + excluded.calls;
   DROP TABLE usage_days;
   ALTER TABLE usage_days_owned RENAME TO usage_days;`,
  // mp-16: the harness's ChatGPT token is the install's one login, so a pylon booted with its owner's logins, which
  // only a shared install's start gives, is granted it no more. A boot from before kept the grant, which no probe there
  // is handed now, so its wake would wait for it for good. Its boot and any spawn it has submitted drop it.
  `UPDATE pylons SET boot = json_set(boot, '$.network.secrets',
     json((SELECT json_group_array(json(value)) FROM json_each(boot, '$.network.secrets') WHERE json_extract(value, '$.name') <> 'NEXUS_CHATGPT_TOKEN')))
     WHERE EXISTS (SELECT 1 FROM json_each(boot, '$.network.secrets') WHERE json_extract(value, '$.owner') = 1)
       AND EXISTS (SELECT 1 FROM json_each(boot, '$.network.secrets') WHERE json_extract(value, '$.name') = 'NEXUS_CHATGPT_TOKEN');
   UPDATE pylons SET submitted = json_set(submitted, '$.job.boot.network.secrets',
     json((SELECT json_group_array(json(value)) FROM json_each(submitted, '$.job.boot.network.secrets') WHERE json_extract(value, '$.name') <> 'NEXUS_CHATGPT_TOKEN')))
     WHERE submitted IS NOT NULL AND json_extract(submitted, '$.job.kind') = 'spawn'
       AND EXISTS (SELECT 1 FROM json_each(submitted, '$.job.boot.network.secrets') WHERE json_extract(value, '$.owner') = 1)
       AND EXISTS (SELECT 1 FROM json_each(submitted, '$.job.boot.network.secrets') WHERE json_extract(value, '$.name') = 'NEXUS_CHATGPT_TOKEN');`,
  // mp-23: when each pylon's first spawn succeeded. A thread wants a pylon that has never booted until it does, so a start
  // that waits for room or for its owner's cap is not dropped by the idle rules. Every pylon from before counts as booted,
  // as of this migration, so its thread keeps today's idle rules.
  `ALTER TABLE pylons ADD COLUMN booted_at INTEGER;
   UPDATE pylons SET booted_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000;`,
  // Indexes for the lookups each loop pass, ingest and dashboard read make by a column other than a table's key, which
  // otherwise scan the whole table. Applied again, each exists already.
  `CREATE INDEX IF NOT EXISTS questions_thread ON questions (thread) WHERE thread IS NOT NULL;
   CREATE INDEX IF NOT EXISTS questions_node ON questions (node) WHERE node IS NOT NULL;
   CREATE INDEX IF NOT EXISTS pylons_node_id ON pylons (node, id);
   CREATE INDEX IF NOT EXISTS pylons_node_submitted ON pylons (node, id) WHERE submitted IS NOT NULL;
   CREATE INDEX IF NOT EXISTS threads_status_project ON threads (status, project, created_at, id);
   CREATE INDEX IF NOT EXISTS threads_project_status ON threads (project, status, created_at, id);
   CREATE INDEX IF NOT EXISTS seen_marks_person ON seen_marks (person, thread, seen_at);
   CREATE INDEX IF NOT EXISTS judgments_thread ON judgments (thread, failure);
   CREATE INDEX IF NOT EXISTS claude_workers_starting ON claude_workers (thread) WHERE state = 'starting';
   CREATE INDEX IF NOT EXISTS nodes_tailnet_node_id ON nodes (tailnet_node_id);
   CREATE INDEX IF NOT EXISTS templates_project ON templates (project, id);
   CREATE INDEX IF NOT EXISTS thread_archives_unsettled ON thread_archives (archived_at, thread) WHERE usage_settled_at IS NULL;`,
  // A worker runs any harness, so its tables, and what reviews and events store of a worker, are named for a worker. A
  // second reviewer and a reviewer of kind `claude`, the hold `claude-approved`, and a failure of cause `claude-worker`
  // become `worker`, `worker-approved` and `worker`. It is in this list because the one above names claude_workers and
  // runs after the main list, so a new registry could not have the table renamed by the main list first. A migration
  // that names these tables comes after it in this list. One-way: a control plane from before cannot read the registry.
  `ALTER TABLE claude_workers RENAME TO workers;
   ALTER TABLE claude_transcripts RENAME TO worker_transcripts;
   ALTER TABLE claude_entries RENAME TO worker_entries;
   ALTER TABLE claude_messages RENAME TO worker_messages;
   ALTER TABLE claude_senders RENAME TO worker_senders;
   DROP INDEX claude_workers_starting;
   CREATE INDEX workers_starting ON workers (thread) WHERE state = 'starting';
   UPDATE reviews SET record = json_set(record, '$.second.kind', 'worker') WHERE json_extract(record, '$.second.kind') = 'claude';
   UPDATE reviews SET record = json_set(record, '$.reviewerKind', 'worker') WHERE json_extract(record, '$.reviewerKind') = 'claude';
   UPDATE reviews SET record = replace(record, '"code":"claude-approved"', '"code":"worker-approved"') WHERE instr(record, '"code":"claude-approved"') > 0;
   UPDATE reviews SET record = json_set(record, '$.waiver.codes',
     json((SELECT json_group_array(CASE value WHEN 'claude-approved' THEN 'worker-approved' ELSE value END) FROM json_each(record, '$.waiver.codes'))))
     WHERE EXISTS (SELECT 1 FROM json_each(record, '$.waiver.codes') WHERE value = 'claude-approved');
   UPDATE events SET payload = replace(payload, '"code":"claude-approved"', '"code":"worker-approved"') WHERE kind = 'review.changed' AND instr(payload, '"code":"claude-approved"') > 0;
   UPDATE events SET payload = json_set(payload, '$.codes',
     json((SELECT json_group_array(CASE value WHEN 'claude-approved' THEN 'worker-approved' ELSE value END) FROM json_each(payload, '$.codes'))))
     WHERE kind = 'review.waived' AND EXISTS (SELECT 1 FROM json_each(payload, '$.codes') WHERE value = 'claude-approved');
   UPDATE events SET payload = json_set(payload, '$.cause', 'worker') WHERE kind = 'thread.failed' AND json_extract(payload, '$.cause') = 'claude-worker';`,
  // What a handoff's start gave its worker (handoff.ts): where it comes from, the git state its seed applies, and the
  // session Nexus picked for it. Null for every other worker, and its state `seeding` until the seed is applied.
  // One-way: a control plane from before cannot read a worker that waits for its seed.
  `ALTER TABLE workers ADD COLUMN handoff TEXT;`,
  // When a handback's fence of the worker lifts (contract/handback.ts), set while its state is `handing-back` and null
  // otherwise. One-way: a control plane from before cannot read a worker that hands back.
  `ALTER TABLE workers ADD COLUMN handback_until INTEGER;`,
  // The ID of a handback's fence (contract/handback.ts), set while the worker's state is `handing-back` and null
  // otherwise, and the ID of the fence whose end made an archive, null for every other archive. A fence set before has
  // one from here on. One-way: a control plane from before refuses a registry ahead of it.
  `ALTER TABLE workers ADD COLUMN handback_fence TEXT;
   UPDATE workers SET handback_fence = lower(hex(randomblob(16))) WHERE state = 'handing-back';
   ALTER TABLE thread_archives ADD COLUMN handback TEXT;`,
];
