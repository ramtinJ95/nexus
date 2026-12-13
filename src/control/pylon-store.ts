/**
 * Pylon records, sessions, previews, jobs, disk cleanups, and in-memory boot holds.
 */
import { holdShownAfterMs, type Attention } from "./attention.ts";
import type { BootHold } from "../contract/attention.ts";
import { previewFailed } from "./plain-wording.ts";
import { Refusal } from "./refusal.ts";
import { json, jsonOrNull, type Db, type Holding, type Row } from "./db.ts";
import { finalCodes, maxAttempts, noAttempts, type FailedAttempt, type RegistryWrite } from "./reconcile.ts";
import type { NodeName, PylonId, ThreadId } from "../foundation/ids.ts";
import type { JobStatus, Subject } from "../protocol/jobs.ts";
import type { NodeObservation, TerminalStatus } from "../protocol/observations.ts";
import { withoutControlChars } from "../util/control-chars.ts";
import type { HarnessDefinitions, HarnessId } from "../protocol/harnesses.ts";
import type { PylonRecord } from "./tick.ts";
import { clockSkewMs } from "./thread-worker.ts";
import { observedIn, type NodeStore } from "./node-store.ts";
import { upgradeAttempts, upgradeSubmitted } from "./record-upgrade.ts";
import type { AppendEvent } from "./event-log.ts";
import type { Preview } from "../contract/pylon.ts";
import type { Session, ThreadStatus } from "../contract/threads.ts";

/** What the registry keeps of a pylon. The desired phase is derived from its thread on every tick. */
export type StoredPylon = Omit<PylonRecord, "desired" | "thread"> & { thread: ThreadId };
/** A pylon's node, its failure, its job in flight or last finished, and its thread's attention. */
export interface ListedPylon { node: NodeName; failed: string | null; job: JobStatus | null; attention: Attention }

/** The https ports a node's previews are published on, both ends included. */
export interface PortRange { first: number; last: number }
/** A service name alone (keeps any stored title/description), or with the observed title and description to store. */
export type PreviewAllocation = string | { service: string; title: string | null; description: string | null };

const noAttemptsSql = `'${JSON.stringify(noAttempts)}'`;

/** The table's checks hold each state to its fields. */
function sessionRow(r: Row): Session {
  return {
    pylon: r.pylon as PylonId, id: r.id as string, terminal: r.terminal as string | null, harness: r.harness as HarnessId,
    harnessSessionId: r.harness_session_id as string | null, title: r.title as string | null, status: r.status as TerminalStatus,
    state: r.state as Session["state"], message: r.message as string | null,
  } as Session;
}

function pylonRow(r: Row): StoredPylon {
  return {
    pylonId: r.id as PylonId,
    thread: r.thread as ThreadId,
    node: r.node as NodeName,
    boot: json(r.boot),
    firstBoot: json(r.first_boot),
    live: json(r.live),
    liveHash: r.live_hash as StoredPylon["liveHash"],
    pauses: r.pauses as number,
    submitted: jsonOrNull(r.submitted),
    attempts: json(r.attempts),
    failed: r.failed as string | null,
    retrying: r.retrying === 1,
    ...r.booted_at == null ? {} : { bootedAt: r.booted_at as number },
  };
}

const pylonParams = (p: Omit<PylonRecord, "desired">) => ({
  $id: p.pylonId, $thread: p.thread, $node: p.node,
  $boot: JSON.stringify(p.boot), $firstBoot: JSON.stringify(p.firstBoot), $live: JSON.stringify(p.live), $liveHash: p.liveHash,
  $pauses: p.pauses, $submitted: p.submitted === null ? null : JSON.stringify(p.submitted), $attempts: JSON.stringify(p.attempts), $failed: p.failed,
  $retrying: p.retrying ? 1 : 0,
});

const deleted = { deletedWithThread: true } as const;
const byThread = { purge: "thread = $thread" } as const;
const byPylon = { purge: "pylon = $pylon" } as const;
export const holding = {
  tables: {
    pylons: byThread, sessions: byPylon, previews: byPylon, jobs: { purge: "subject = $pylon" }, disk_cleanups: deleted,
  },
} as const satisfies Holding;

export type PylonWrite = Extract<RegistryWrite, { record: "sessions" | "sessions-paused" | "sessions-resumed" | "preview" | "job" }>;

export function pylonStore(
  db: Db,
  clock: () => number,
  nodes: Pick<NodeStore, "node">,
  deps: {
    appendEvent: AppendEvent;
    updateAttention: (id: ThreadId) => void;
    launching: () => readonly ThreadId[];
    reading: () => readonly ThreadId[];
  },
) {
  const { transaction, sql } = db;
  db.hold(holding);
  const { node } = nodes;
  const { appendEvent, updateAttention, launching, reading } = deps;

  /**
   * Each pylon whose boot or wake the planner held on its last pass over it, why, and since when. Kept in memory, since
   * the first pass after a restart says it again, so a hold's `since` starts over with the process.
   */
  const bootHolds = new Map<PylonId, { why: string; since: number; shown: boolean }>();
  const lasting = (hold: { since: number }) => clock() - hold.since >= holdShownAfterMs;

  /** Records what the pass's tick of a pylon said of its boot, and tells its thread's attention once a hold lasts and once one ends. */
  function holdBoot(pylonId: PylonId, thread: ThreadId, why: string | null): void {
    const old = bootHolds.get(pylonId);
    if (why === null) {
      if (old === undefined) return;
      bootHolds.delete(pylonId);
      if (old.shown) updateAttention(thread);
      return;
    }
    const hold = { why, since: old?.since ?? clock(), shown: old?.shown ?? false };
    bootHolds.set(pylonId, hold);
    if (hold.shown || !lasting(hold)) return;
    hold.shown = true;
    updateAttention(thread);
  }

  function pylon(id: PylonId): StoredPylon | undefined {
    const row = sql("SELECT * FROM pylons WHERE id = ?").get(id);
    return row && pylonRow(row);
  }

  const pylonsOn = (on: NodeName) => sql("SELECT * FROM pylons WHERE node = ? ORDER BY id").all(on).map(pylonRow);

  const sessions = (pylonId: PylonId) => sql("SELECT * FROM sessions WHERE pylon = ? ORDER BY id").all(pylonId).map(sessionRow);

  function threadOfPylon(pylonId: PylonId): ThreadId | undefined {
    return (sql("SELECT thread FROM pylons WHERE id = ?").get(pylonId) as Row | undefined)?.thread as ThreadId | undefined;
  }

  /**
   * A row's title or description as every reader gets it. The API, the dashboard and the CLI's text and `--json` all
   * read a preview from here, and `--json` prints U+007F to U+009F as they are, so a control character stops here
   * and not in each of them. Text of nothing else is no text, as it is in an observation.
   */
  const previewText = (stored: unknown) => typeof stored === "string" ? withoutControlChars(stored) || null : null;

  /** `observation` is the pylon's node's latest, which a caller that holds it passes so it is not read again. */
  function previews(pylonId: PylonId, observation?: NodeObservation | null): Preview[] {
    const rows = sql("SELECT previews.*, nodes.tailnet_host FROM previews JOIN nodes ON nodes.name = previews.node WHERE pylon = ? ORDER BY service").all(pylonId);
    if (rows.length === 0) return [];
    // A pylon's previews are all on its node.
    const observed = observedIn(observation === undefined ? node(rows[0]!.node as NodeName)!.observation : observation, pylonId);
    // Only a running pylon's services are known. A paused one's preview shows the waking page, which answers.
    const facts = new Map(observed?.phase === "running" ? (observed.services ?? []).map((s) => [s.name, s]) : []);
    return rows.map((r): Preview => {
      const service = r.service as string;
      const fact = facts.get(service);
      return {
        pylon: r.pylon as PylonId, service, httpsPort: r.https_port as number,
        ready: r.ready === 1 && (fact === undefined || (fact.state === "ready" && fact.unrouted === undefined)), failed: fact === undefined ? null : previewFailed(fact),
        url: `https://${r.tailnet_host as string}:${r.https_port as number}/`,
        title: previewText(r.title), description: previewText(r.description),
      };
    });
  }

  /**
   * The node's pylons less those of deleted and archived threads that a tick would leave as they are: the node neither
   * has nor routes them, as `present` says, and no job, preview, disk delete, retry, Claude launch or wake for reading is
   * left to settle, nor, for an archived thread, a failure the planner has yet to record. Such a pylon's desired phase is
   * paused or deleted, and the planner is done with an absent one either way. A change to its project's live spec or git
   * identity reaches it on the tick after any of these.
   */
  function pylonIdsToTick(on: NodeName, present: readonly PylonId[]): PylonId[] {
    return (sql(`SELECT p.id FROM pylons p JOIN threads t ON t.id = p.thread WHERE p.node = $node AND (t.status NOT IN ('deleted', 'archived')
      OR p.submitted IS NOT NULL OR p.retrying = 1 OR p.id IN (SELECT value FROM json_each($present))
      OR EXISTS (SELECT 1 FROM previews WHERE pylon = p.id) OR EXISTS (SELECT 1 FROM disk_cleanups WHERE pylon = p.id)
      OR t.id IN (SELECT value FROM json_each($launching)) OR t.id IN (SELECT value FROM json_each($reading))
      OR (t.status = 'archived' AND p.failed IS NULL AND (json_extract(p.attempts, '$.last.code') IN (SELECT value FROM json_each($final))
        OR json_extract(p.attempts, '$.count') >= $maxAttempts)))
      ORDER BY p.id`).all({ $node: on, $present: JSON.stringify(present), $launching: JSON.stringify(launching()),
      $reading: JSON.stringify(reading()), $final: JSON.stringify(finalCodes), $maxAttempts: maxAttempts }) as Row[]).map((r) => r.id as PylonId);
  }

  return {
    /**
     * Each pylon's attempts and job sent that an older control plane saved are upgraded once, with no event, so every tick
     * reads this code's shape. A failed wake for reading the attempts drop goes to `readFailed` in the caller's transaction,
     * so no crash loses it.
     */
    upgradePylons(readFailed: (thread: ThreadId, failure: FailedAttempt) => void) {
      for (const row of sql("SELECT id, thread, attempts, submitted FROM pylons").all()) {
        const upgraded = upgradeAttempts(json(row.attempts));
        if (upgraded.readFailure !== null) readFailed(row.thread as ThreadId, upgraded.readFailure);
        const attempts = JSON.stringify(upgraded.attempts);
        if (attempts !== row.attempts) sql("UPDATE pylons SET attempts = ? WHERE id = ?").run(attempts, row.id as string);
        const submitted = row.submitted === null ? null : JSON.stringify(upgradeSubmitted(json(row.submitted)));
        if (submitted !== row.submitted) sql("UPDATE pylons SET submitted = ? WHERE id = ?").run(submitted, row.id as string);
      }
    },
    insertPylon(saved: Omit<PylonRecord, "desired">) {
      sql(`INSERT INTO pylons (id, thread, node, boot, first_boot, live, live_hash, pauses, submitted, attempts, failed, retrying, booted_at)
        VALUES ($id, $thread, $node, $boot, $firstBoot, $live, $liveHash, $pauses, $submitted, $attempts, $failed, $retrying, $bootedAt)`).run({ ...pylonParams(saved), $bootedAt: saved.bootedAt ?? null });
    },
    pylon,
    pylonsOn,
    threadOfPylon,
    threadsOfPylons: (ids: readonly PylonId[]): ThreadId[] => ids.length === 0 ? []
      : sql("SELECT thread FROM pylons WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify(ids)).map((r) => r.thread as ThreadId),
    pylonFailed: (thread: ThreadId): string | null => (sql("SELECT failed FROM pylons WHERE thread = ?").get(thread)?.failed ?? null) as string | null,
    bootHarnesses: (thread: ThreadId): HarnessDefinitions | undefined =>
      jsonOrNull<HarnessDefinitions>(sql("SELECT json_extract(boot, '$.harnesses') AS harnesses FROM pylons WHERE thread = ?").get(thread)?.harnesses as string | null) ?? undefined,
    unbootedThreads: (idsJson: string): Set<ThreadId> =>
      new Set(sql("SELECT thread FROM pylons WHERE booted_at IS NULL AND thread IN (SELECT value FROM json_each(?))").all(idsJson).map((r) => r.thread as ThreadId)),
    /**
     * When each of `threads`' pylons last stopped running what ran on it, by its node's last observation: a minute before
     * its boot while it runs, as the boot is stamped by its host's clock and its turns by the pylon's, and Infinity while
     * it is stopped. A pylon booting, stopping, broken or not observed says nothing.
     */
    turnCuts(threads: readonly ThreadId[]): { cuts: Map<ThreadId, number>; harnesses: Map<ThreadId, HarnessDefinitions> } {
      const cuts = new Map<ThreadId, number>();
      const harnesses = new Map<ThreadId, HarnessDefinitions>();
      const observed = new Map<NodeName, NodeObservation | null>();
      for (const r of sql("SELECT id, thread, node, json_extract(boot, '$.harnesses') AS harnesses FROM pylons WHERE thread IN (SELECT value FROM json_each(?))").all(JSON.stringify(threads))) {
        const on = r.node as NodeName;
        if (!observed.has(on)) observed.set(on, node(on)?.observation ?? null);
        const facts = observedIn(observed.get(on), r.id as PylonId);
        if (facts?.phase === "running") cuts.set(r.thread as ThreadId, Date.parse(facts.bootedAt) - clockSkewMs);
        else if (facts?.phase === "stopped") cuts.set(r.thread as ThreadId, Infinity);
        const extra = jsonOrNull<HarnessDefinitions>(r.harnesses as string | null);
        if (extra !== null) harnesses.set(r.thread as ThreadId, extra);
      }
      return { cuts, harnesses };
    },
    /** Why each of `threads` cannot be purged yet because its pylon is still present or settling on a known node. */
    unpurgeablePylons(threads: readonly ThreadId[]): Map<ThreadId, string> {
      const kept = new Map<ThreadId, string>();
      if (threads.length === 0) return kept;
      const left = new Map<NodeName, ReadonlySet<PylonId> | null>();
      const leftOn = (name: NodeName) => {
        const seen = node(name)?.observation ?? null;
        return seen === null ? null : new Set(pylonIdsToTick(name, [...seen.pylons.map((p) => p.pylonId), ...seen.previewRoutes.map((r) => r.pylonId)]));
      };
      const rows = sql(`SELECT p.thread, p.id AS pylon, p.node, EXISTS (SELECT 1 FROM nodes n WHERE n.name = p.node) AS known
        FROM pylons p WHERE p.thread IN (SELECT value FROM json_each(?))`).all(JSON.stringify(threads));
      for (const r of rows) {
        if (r.known === 0) continue;
        const [id, pylonId, on] = [r.thread as ThreadId, r.pylon as PylonId, r.node as NodeName];
        if (!left.has(on)) left.set(on, leftOn(on));
        const settling = left.get(on)!;
        if (settling === null) kept.set(id, `${on} has not been observed, so whether it still has the thread's pylon is unknown`);
        else if (settling.has(pylonId)) kept.set(id, `its pylon is not gone from ${on}: the node lists or routes it, or a job, preview port, retry or Claude launch of it is left to settle`);
      }
      return kept;
    },
    holdBoot,
    /** The planner's hold on the pylon's boot or wake, as the last pass over it left it. */
    bootHold(pylonId: PylonId): BootHold | undefined {
      const hold = bootHolds.get(pylonId);
      return hold && { why: hold.why, since: hold.since, lasting: hold.shown };
    },
    isBootHeld: (pylonId: PylonId): boolean => bootHolds.get(pylonId)?.shown === true,
    clearBootHoldForThread(thread: ThreadId) {
      const held = sql("SELECT id FROM pylons WHERE thread = ?").get(thread)?.id as PylonId | undefined;
      if (held !== undefined) bootHolds.delete(held);
    },
    /** Records, before an archive's settle sends the delete of its disk, that the pylon's disk is going. */
    requestDiskDelete(pylonId: PylonId, thread: ThreadId) {
      sql("INSERT OR IGNORE INTO disk_cleanups (pylon, thread, requested_at) VALUES (?, ?, ?)").run(pylonId, thread, clock());
    },
    /** When the delete of each pylon on `node` the planner deletes was asked for: its thread's delete, or its archived disk's. */
    deletesAskedOn: (on: NodeName): ReadonlyMap<PylonId, number> => new Map(sql(`SELECT p.id, coalesce(d.requested_at, t.deleted_at) AS at FROM pylons p
      JOIN threads t ON t.id = p.thread LEFT JOIN disk_cleanups d ON d.pylon = p.id WHERE p.node = ? AND (t.status = 'deleted' OR t.status = 'archived' AND d.pylon IS NOT NULL)`)
      .all(on).flatMap((r) => r.at === null ? [] : [[r.id as PylonId, r.at as number]])),
    diskDeleteRequestedAt: (pylonId: PylonId): number | undefined => sql("SELECT requested_at FROM disk_cleanups WHERE pylon = ?").get(pylonId)?.requested_at as number | undefined,
    /** Clears the pylon's cleanup row, failure and attempts inside the caller's transaction, returning its thread if a delete was pending. */
    finishDiskDeleteRecord(pylonId: PylonId): ThreadId | undefined {
      const thread = sql("DELETE FROM disk_cleanups WHERE pylon = ? RETURNING thread").get(pylonId)?.thread as ThreadId | undefined;
      if (thread === undefined) return undefined;
      sql(`UPDATE pylons SET failed = NULL, attempts = ${noAttemptsSql}, retrying = 0 WHERE id = ?`).run(pylonId);
      return thread;
    },
    /** An unarchive came before the delete ran, and the old disk booted since, so nothing of it is forgotten. */
    dropDiskDelete(pylonId: PylonId) { sql("DELETE FROM disk_cleanups WHERE pylon = ?").run(pylonId); },
    /**
     * Those of `pylons` whose thread is archived and that have not failed, oldest thread first. The cross joins look
     * up each of the few pylons named, where a plan of SQLite's choosing may read every archived thread instead.
     */
    archivedPylons: (pylons: readonly PylonId[]): StoredPylon[] => pylons.length === 0 ? [] : sql(`SELECT p.* FROM (SELECT DISTINCT value FROM json_each(?)) named
      CROSS JOIN pylons p ON p.id = named.value CROSS JOIN threads t ON t.id = p.thread WHERE t.status = 'archived' AND p.failed IS NULL ORDER BY t.created_at, t.id`)
      .all(JSON.stringify(pylons)).map(pylonRow),
    /**
     * The settle seals the transcripts of the pylon's boot `bootedAt`, as its node reports it, which the planner then
     * pauses rather than runs work on. Recorded before the seal, so neither a restart nor an unarchive during it lets work
     * run on that boot.
     */
    sealBoot(pylonId: PylonId, bootedAt: string) { sql("UPDATE pylons SET sealed_boot = ? WHERE id = ?").run(bootedAt, pylonId); },
    sealedBoot: (pylonId: PylonId): string | undefined => (sql("SELECT sealed_boot FROM pylons WHERE id = ?").get(pylonId)?.sealed_boot ?? undefined) as string | undefined,
    /** The node's pylons, each with its thread's status, in one read. */
    pylonsWithStatusOn: (on: NodeName): { pylon: StoredPylon; status: ThreadStatus }[] =>
      sql("SELECT p.*, t.status AS thread_status FROM pylons p JOIN threads t ON t.id = p.thread WHERE p.node = ? ORDER BY p.id").all(on)
        .map((r) => ({ pylon: pylonRow(r), status: r.thread_status as ThreadStatus })),
    /** Whether a job is submitted for any pylon on the node, read without the pylons themselves. */
    jobSubmittedOn: (on: NodeName): boolean => sql("SELECT 1 FROM pylons WHERE node = ? AND submitted IS NOT NULL LIMIT 1").get(on) !== undefined,
    /** The node's pylons whose submitted job is a spawn, reading only those, however many pylons the node ever had. */
    pylonsSpawningOn: (on: NodeName): StoredPylon[] =>
      sql("SELECT * FROM pylons WHERE node = ? AND submitted IS NOT NULL AND json_extract(submitted, '$.job.kind') = 'spawn' ORDER BY id").all(on).map(pylonRow),
    /** The node's pylons of open threads, threads a feature reads now, or among `ids`. */
    pylonsAmong(on: NodeName, ids: readonly PylonId[]): StoredPylon[] {
      return sql(`SELECT p.* FROM pylons p JOIN threads t ON t.id = p.thread
        WHERE p.node = $node AND (t.status NOT IN ('deleted', 'archived') OR t.id IN (SELECT value FROM json_each($reading)) OR p.id IN (SELECT value FROM json_each($ids)))
        ORDER BY p.id`).all({ $node: on, $reading: JSON.stringify(reading()), $ids: JSON.stringify(ids) }).map(pylonRow);
    },
    /** The node's pylons whose thread is open (`active` or `idle`). */
    openPylonsOn: (on: NodeName): StoredPylon[] =>
      sql("SELECT p.* FROM pylons p JOIN threads t ON t.id = p.thread WHERE t.status IN ('active', 'idle') AND p.node = ? ORDER BY p.id").all(on).map(pylonRow),
    pylonIdsToTick,
    /**
     * Takes a whole PylonRecord, so the tick can save what it holds. The desired phase is dropped. Given `read`, the copy
     * the caller's changes start from, it writes only over that: a move, retry or cleared attempts since make it throw.
     */
    savePylon(saved: Omit<PylonRecord, "desired">, read?: Pick<StoredPylon, "node" | "attempts" | "failed" | "retrying">) {
      transaction(() => {
        const previous = pylon(saved.pylonId);
        if (previous === undefined) throw new Error(`no pylon ${saved.pylonId} to save`);
        if (read !== undefined && (previous.node !== read.node || previous.failed !== read.failed || previous.retrying !== read.retrying
          || JSON.stringify(previous.attempts) !== JSON.stringify(read.attempts))) {
          throw new Error(`pylon ${saved.pylonId} changed while its tick waited on the probe, so the next pass plans it again`);
        }
        sql(`UPDATE pylons SET thread = $thread, node = $node, boot = $boot, first_boot = $firstBoot, live = $live,
          live_hash = $liveHash, pauses = $pauses, submitted = $submitted, attempts = $attempts, failed = $failed, retrying = $retrying WHERE id = $id`).run(pylonParams(saved));
        // Set once, by the save of the first spawn that succeeded, and never undone by a later save of an older copy.
        if (saved.bootedAt !== undefined) sql("UPDATE pylons SET booted_at = ? WHERE id = ? AND booted_at IS NULL").run(saved.bootedAt, saved.pylonId);
        if (saved.failed !== null && previous.failed !== saved.failed) appendEvent("thread.failed", previous.thread, { message: saved.failed, cause: "pylon" });
        updateAttention(previous.thread);
      });
    },
    /** Forgets the pylon's failed jobs, and only those, as the usage backfill does for a wake it gave up on. */
    clearPylonAttempts(pylonId: PylonId) { sql(`UPDATE pylons SET attempts = ${noAttemptsSql} WHERE id = ?`).run(pylonId); },
    /** Moves a failed pylon to another node inside the caller's transaction, returning its thread if moved. */
    movePylonRecord(pylonId: PylonId, from: NodeName, to: Pick<StoredPylon, "node" | "firstBoot" | "live" | "liveHash">): ThreadId | undefined {
      const thread = threadOfPylon(pylonId);
      if (thread === undefined) return undefined;
      const moved = sql(`UPDATE pylons SET node = ?, first_boot = ?, live = ?, live_hash = ?, attempts = ${noAttemptsSql}, failed = NULL, retrying = 0
        WHERE id = ? AND node = ? AND failed IS NOT NULL`).run(to.node, JSON.stringify(to.firstBoot), JSON.stringify(to.live), to.liveHash, pylonId, from).changes === 1;
      return moved ? thread : undefined;
    },
    /** Clears a failed pylon's verdict and attempts, and marks a human retry. False when the pylon has not failed. */
    retryPylon: (pylonId: PylonId): boolean => transaction(() => {
      const changed = sql(`UPDATE pylons SET failed = NULL, attempts = ${noAttemptsSql}, retrying = 1 WHERE id = ? AND failed IS NOT NULL`).run(pylonId).changes === 1;
      const thread = threadOfPylon(pylonId);
      if (thread !== undefined) updateAttention(thread);
      return changed;
    }),
    sessions,
    session(pylonId: PylonId, id: string): Session | undefined {
      const row = sql("SELECT * FROM sessions WHERE pylon = ? AND id = ?").get(pylonId, id) as Row | undefined;
      return row && sessionRow(row);
    },
    /**
     * Gives each of `services` that has no preview yet the lowest port in `range` that no pylon on the pylon's node
     * holds and that the node's last observation does not route. A port the node routes without a row here is left
     * from records that were lost, so handing it out would publish two previews on one URL. A service keeps its port
     * until releasePreviews, so its URL survives pauses and restarts, and asking again changes nothing. Throws when
     * the range is used up, after allocating the services before it. `observation` is as for previews.
     */
    allocatePreviews(pylonId: PylonId, services: readonly PreviewAllocation[], range: PortRange, observation?: NodeObservation | null) {
      const on = pylon(pylonId)?.node;
      if (on === undefined) throw new Error(`no pylon ${pylonId} to allocate previews for`);
      const last = observation === undefined ? node(on)!.observation : observation;
      const routed = (last?.previewRoutes ?? []).map((r) => r.httpsPort);
      const held = new Map(previews(pylonId, last).map((p) => [p.service, p]));
      for (const entry of services) {
        const service = typeof entry === "string" ? entry : entry.service;
        const described = typeof entry === "string" ? null : { title: entry.title, description: entry.description };
        const existing = held.get(service);
        if (existing !== undefined) {
          if (described !== null && (existing.title !== described.title || existing.description !== described.description)) {
            sql("UPDATE previews SET title = ?, description = ? WHERE pylon = ? AND service = ?").run(described.title, described.description, pylonId, service);
            held.set(service, { ...existing, ...described });
          }
          continue;
        }
        const taken = new Set([...routed, ...(sql("SELECT https_port FROM previews WHERE node = ?").all(on) as Row[]).map((r) => r.https_port as number)]);
        let port = range.first;
        while (port <= range.last && taken.has(port)) port++;
        if (port > range.last) throw new Refusal("unavailable", `no https port is free for the preview of ${service}: pylons on ${on} hold or ${on} serves every port from ${range.first} to ${range.last}`);
        const title = described?.title ?? null;
        const description = described?.description ?? null;
        sql("INSERT INTO previews (pylon, node, service, https_port, ready, title, description) SELECT id, node, ?, ?, 0, ?, ? FROM pylons WHERE id = ?")
          .run(service, port, title, description, pylonId);
        held.set(service, { pylon: pylonId, service, httpsPort: port, ready: false, failed: null, url: "", title, description });
      }
    },
    /** Frees a deleted pylon's ports for other pylons on its node. */
    releasePreviews(pylonId: PylonId) { sql("DELETE FROM previews WHERE pylon = ?").run(pylonId); },
    /** Drops one service's preview, such as an unlinked port's, and frees its port. A service with none is left as it is. */
    releasePreview(pylonId: PylonId, service: string) { sql("DELETE FROM previews WHERE pylon = ? AND service = ?").run(pylonId, service); },
    previews,
    job(subject: Subject): JobStatus | undefined {
      const row = sql("SELECT status FROM jobs WHERE subject = ?").get(subject) as Row | undefined;
      return row && json<JobStatus>(row.status);
    },
    /** Each listed pylon's thread, node, failure and in-flight job, leaving the boot and live specs unread. */
    listedPylonRows(pylons: readonly PylonId[]): Map<PylonId, { thread: ThreadId; node: NodeName; failed: string | null; job: JobStatus | null }> {
      // A job's row stays as the probe last reported it, which is running for one the probe forgot, as in a restart. The
      // pylon's job is in flight only while it is the one the record says it submitted.
      return new Map(sql(`SELECT p.id, p.thread, p.node, p.failed, j.status AS job FROM pylons p
        LEFT JOIN jobs j ON j.subject = p.id AND j.job_id = json_extract(p.submitted, '$.jobId') WHERE p.id IN (SELECT value FROM json_each(?))`)
        .all(JSON.stringify(pylons)).map((r) => [r.id as PylonId, {
          thread: r.thread as ThreadId, node: r.node as NodeName, failed: r.failed as string | null, job: jsonOrNull<JobStatus>(r.job),
        }]));
    },
    /** Folds one pylon-owned ingest write into its tables inside the caller's transaction. */
    applyPylonWrite(write: PylonWrite) {
      switch (write.record) {
        case "sessions": {
          const listed = new Set(write.sessions.map((s) => s.id));
          for (const { id } of sessions(write.pylonId)) if (!listed.has(id)) sql("DELETE FROM sessions WHERE pylon = ? AND id = ?").run(write.pylonId, id);
          for (const s of write.sessions) {
            sql(`INSERT INTO sessions (pylon, id, terminal, harness, harness_session_id, status, title, state, message)
              VALUES ($pylon, $id, $terminal, $harness, $harnessSessionId, coalesce($status, 'unknown'), $title, $state, $message)
              ON CONFLICT (pylon, id) DO UPDATE SET terminal = excluded.terminal, harness = excluded.harness, harness_session_id = excluded.harness_session_id,
              status = coalesce($status, sessions.status), title = excluded.title, state = excluded.state, message = excluded.message`).run({
              $pylon: write.pylonId, $id: s.id, $terminal: s.terminal, $harness: s.harness, $harnessSessionId: s.harnessSessionId,
              $status: s.status, $title: s.title, $state: s.state, $message: s.message,
            });
          }
          return;
        }
        case "sessions-paused":
          sql("UPDATE sessions SET state = 'paused', message = NULL WHERE pylon = ?").run(write.pylonId);
          return;
        case "sessions-resumed":
          sql(`UPDATE sessions SET status = 'unknown', state = CASE WHEN terminal IS NULL THEN 'failed' ELSE 'running' END,
            message = CASE WHEN terminal IS NULL THEN 'its last wake did not bring it back, and whether this one did is not read yet' END
            WHERE pylon = ? AND state = 'paused'`).run(write.pylonId);
          return;
        case "preview":
          // A port the control plane no longer assigns, such as a released one, has no row to mark.
          sql("UPDATE previews SET ready = ? WHERE pylon = ? AND service = ? AND https_port = ?").run(write.ready ? 1 : 0, write.pylonId, write.service, write.httpsPort);
          return;
        case "job":
          // For the dashboard. The tick settles its own job against the observation, which may lag this. A snapshot read
          // before a job finished can arrive after its result. It must not make the job look running again.
          sql(`INSERT INTO jobs (subject, job_id, state, status) VALUES (?, ?, ?, ?)
            ON CONFLICT (subject) DO UPDATE SET job_id = excluded.job_id, state = excluded.state, status = excluded.status
            WHERE NOT (jobs.job_id = excluded.job_id AND jobs.state <> 'running')`).run(write.status.subject, write.status.jobId, write.status.state, JSON.stringify(write.status));
          return;
      }
    },
  };
}
