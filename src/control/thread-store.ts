/**
 * The thread core. It makes the Claude worker's store (claude-worker.ts) and serves it. The features with per-thread
 * state of their own take part through a ThreadParticipant each, which the registry registers.
 */
import { attentionOf, holdShownAfterMs, type Attention, type BootHold, type Need } from "./attention.ts";
import { previewFailed } from "./plain-wording.ts";
import { eventCursor, sessionActivityTtlMs, maxActiveSessions, type EventFilter, type EventKind, type NexusEvent } from "./events.ts";
import type { StartKey } from "./start-request.ts";
import { standingRulesSender, type StandingRulesStamp } from "./standing-rules.ts";
import { Refusal } from "./refusal.ts";
import { json, jsonOrNull, type Db, type Holding, type Row } from "./db.ts";
import { desiredPhase, finalCodes, isOpenStatus, maxAttempts, noAttempts, type ActivityFacts, type ArchiveFacts, type FailedAttempt, type RegistryWrite, type ThreadStatus } from "./reconcile.ts";
import { pylonIdOf, type NodeName, type Person, type PylonId, type ThreadId } from "../foundation/ids.ts";
import type { JobStatus, Subject } from "../protocol/jobs.ts";
import { pylonEventSchema, type TerminalStatus, type NodeObservation, type ReportedEvent } from "../protocol/observations.ts";
import type { ProjectId } from "../foundation/ids.ts";
import type { HarnessId } from "../protocol/harnesses.ts";
import { defaultClaudeModel } from "../protocol/models.ts";
import type { ThreadSetup } from "./templates.ts";
import type { PylonRecord } from "./tick.ts";
import { claudeWorkerStore, clockSkewMs, turnUnended, type ClaudeStop, type ClaudeWorker, type WorkerHandoff } from "./claude-worker.ts";
import type { NodeStore } from "./node-store.ts";
import type { Placement } from "./placement-model.ts";
import { upgradeAttempts, upgradeSubmitted } from "./record-upgrade.ts";
import { removalOf, type Removal, type RetainedThread, type RetentionClock } from "./retention.ts";
import { ownerLeft, ownerLeftText, solo, type People } from "./people.ts";

/** A thread's own row, without what its sessions and the usage backfill say. */
export interface StoredThread extends Pick<ActivityFacts, "status" | "agentTurnRunning" | "lastAgentActivityAt" | "lastHumanActivityAt"> {
  id: ThreadId;
  title: string;
  project: ProjectId;
  pylonId: PylonId;
  conversationId: string | null; // set once pi-durable runs the thread's agent
  startedBy: string;
  /** The person whose thread it is. A reviewer, check or verify thread is its builder's owner's. */
  owner: Person;
  createdAt: number;
  seenAt: number | null;
  lastReplyAt: number | null;
  /** Absent from a thread started before placements were recorded. */
  placement?: Placement;
  /** Absent from a thread started before setups were recorded. */
  setup?: ThreadSetup;
  /** The revision of its project's standing rules its first message carried. Absent until a message carries them, or when it gets none. */
  standingRulesRevision?: number;
}

export interface Thread extends StoredThread, ActivityFacts, ArchiveFacts, ClaudeStop {
  ownerLeft?: true;
  sessionWaiting?: boolean;
  /** What the most recently waiting session's report said, when it said anything. */
  sessionWaitingMessage?: string;
  /** A harness turn or a session's turn runs, such as a Claude worker's. */
  working: boolean;
  /** The earliest known start of a running harness or session turn. Absent when none runs or no start is known. */
  workingSince?: number;
}

/** Appends an event to the event log, which hands it to its followers once it commits. */
export type AppendEvent = (kind: EventKind, thread: ThreadId | null, payload: Record<string, unknown>, time?: number) => NexusEvent;

/**
 * A thread's agent: a conversation in the control plane's harness, a Claude Code worker in its pylon, or none, as a
 * check thread has. A thread's start gives it a conversation ID or a Claude worker, never both.
 */
export type ThreadAgent = { kind: "harness"; conversationId: string } | { kind: "claude"; worker: ClaudeWorker } | { kind: "none" };
/** The thread's agent: its Claude worker if it has one, or else its harness conversation. */
export const agentOf = (t: Pick<Thread, "conversationId">, worker: ClaudeWorker | undefined): ThreadAgent =>
  worker !== undefined ? { kind: "claude", worker } : t.conversationId !== null ? { kind: "harness", conversationId: t.conversationId } : { kind: "none" };

/** What the registry keeps of a pylon. The desired phase is derived from its thread on every tick. */
export type StoredPylon = Omit<PylonRecord, "desired" | "thread"> & { thread: ThreadId };
/** A pylon's node, its failure, its job in flight or last finished, and its thread's attention. */
export interface ListedPylon { node: NodeName; failed: string | null; job: JobStatus | null; attention: Attention }

/**
 * A session of a pylon. `id` names it, and is what closes it: the address of its Herdr Core terminal, such as `t7`,
 * or for a failed session in no terminal the address it was recorded at. A `paused` session comes back when its pylon
 * wakes. A `failed` one did not come back from the last wake, `message` says why, and the next wake tries it again. A
 * paused session's `terminal` is the terminal it had, and a failed one's the terminal it left behind, such as a
 * Claude whose launch stalled. `harness` is `shell` for an agent Nexus does not launch, such as Codex run by hand. A
 * failed session can name a harness this build has no definition of, which its pylon's wake did not start.
 * `harnessSessionId` is the Claude Code session ID or the pi session file, which a wake resumes. `status` is Core's
 * status of the terminal when last read running, `unknown` if never. `title` is its terminal's `nexus.title` label,
 * or for a terminal opened by hand its name or its harness's label, and null for a session last observed from a probe
 * that did not report titles.
 */
export type Session = { pylon: PylonId; id: string; harness: HarnessId; harnessSessionId: string | null; title: string | null; status: TerminalStatus } & (
  | { state: "running"; terminal: string; message: null }
  | { state: "paused"; terminal: string | null; message: null }
  | { state: "failed"; terminal: string | null; message: string });
/**
 * `url` is what the data model calls a preview's URL, on its node's tailnet name. `failed` says why the preview
 * cannot answer while its node's last observation reports its service failed or its port without a route into the
 * pylon, and null otherwise. `ready` is true once the node publishes the URL, unless the running pylon's last read
 * reports the service starting, stopped or failed, or its port unrouted, whose URL answers 502 or 404 though the node
 * may publish it. A service the read does not list, such as a port linked since, is ready once published. `service` is
 * a declared or ad hoc service, or `port-<port>` for a linked port. `httpsPort` is the https port on the pylon's node,
 * fixed for the thread's life, and `url` is `https://<node's MagicDNS name>:<httpsPort>/`, which a client uses as it is.
 */
export interface Preview { pylon: PylonId; service: string; httpsPort: number; ready: boolean; failed: string | null; url: string }
/** The https ports a node's previews are published on, both ends included. */
export interface PortRange { first: number; last: number }
export interface Output { thread: ThreadId; kind: Extract<RegistryWrite, { record: "output" }>["kind"] | "pull-request"; ref: string }

const noAttemptsSql = `'${JSON.stringify(noAttempts)}'`;
const revisionOf = (stamp: StandingRulesStamp | null) => stamp === null || stamp.carriedBy === null ? {} : { standingRulesRevision: stamp.revision };

function threadRow(r: Row): StoredThread {
  return {
    id: r.id as ThreadId,
    title: r.title as string,
    project: r.project as ProjectId,
    pylonId: pylonIdOf(r.id as ThreadId),
    status: r.status as ThreadStatus,
    conversationId: r.conversation_id as string | null,
    startedBy: r.started_by as string,
    owner: r.owner as Person,
    createdAt: r.created_at as number,
    agentTurnRunning: r.agent_turn_running === 1,
    lastAgentActivityAt: r.last_agent_activity_at as number,
    lastHumanActivityAt: r.last_human_activity_at as number,
    seenAt: r.seen_at as number | null,
    lastReplyAt: r.last_reply_at as number | null,
    ...(r.placement === null ? {} : { placement: json<Placement>(r.placement) }),
    ...(r.setup === null ? {} : { setup: json<ThreadSetup>(r.setup) }),
    ...revisionOf(jsonOrNull<StandingRulesStamp>(r.standing_rules)),
  };
}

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

/** A feature with per-thread state the core consults or keeps in step, registered before start(). */
export interface ThreadParticipant {
  /**
   * What of the feature's waits on the person for each of `threads` it has any for, which makes their attention a
   * decision, in one read for all of them. `loaded` holds those the caller read already, so a feature that reads a
   * thread does not read it again.
   */
  needs?(threads: readonly ThreadId[], loaded: ReadonlyMap<ThreadId, Thread>): ReadonlyMap<ThreadId, readonly Need[]>;
  /**
   * When the feature began to expect a message to each of `threads` it waits to message, and until when, so their
   * pylons stay up for it. Only a pylon that was up when the wait began is held.
   */
  awaited?(threads: readonly ThreadId[]): ReadonlyMap<ThreadId, AwaitWindow>;
  /** The thread was archived or deleted, so its pylon pauses. */
  closed?(thread: ThreadId): void;
  /** The thread's Claude worker, its transcript or its status changed. */
  reconcile?(thread: ThreadId): void;
  /** What the feature counts among the thread's outputs. */
  outputs?(thread: ThreadId): Output[];
  /** A queued thread starts at `at`, in the transaction that creates it. Throws when it may not start. */
  startQueued?(thread: ThreadId, at: number): void;
  /** The archived threads whose pylon the feature has the planner wake for reading now (ArchiveFacts.readingUsage). */
  reading?(): readonly ThreadId[];
  /** What the usage module says of each of `threads`' archive beyond its row, which the planner reads. */
  facts?(threads: readonly Thread[]): ReadonlyMap<ThreadId, Pick<ArchiveFacts, "readingUsage" | "settleWaiting">>;
  /**
   * Why the feature keeps those of `threads` it still reads from the removal retention (retention.ts) gives each once
   * its week is up: an archived one's delete, or a deleted one's purge from the registry.
   */
  keeps?(threads: ReadonlyMap<ThreadId, Removal>): ReadonlyMap<ThreadId, string>;
}

interface AwaitWindow { from: number; until: number }

const deleted = { deletedWithThread: true } as const;
const byThread = { purge: "thread = $thread" } as const;
const byPylon = { purge: "pylon = $pylon" } as const;
export const holding = {
  tables: {
    threads: {}, pylons: byThread, sessions: byPylon, previews: byPylon, outputs: byThread, jobs: { purge: "subject = $pylon" },
    events: { keptOnPurge: "retainEvents keeps the newest 10,000, and deleting a thread's from among them could move the oldest past a cursor, which then reads as expired" },
    event_receipts: {}, session_activity: byThread, session_order: deleted, session_order_floor: deleted, thread_attention: byThread, seen_marks: byThread,
    start_requests: { keptOnPurge: "a repeat of the request ID would start the thread again, and the pipeline would queue its item again" },
    aborted_conversations: { purge: "conversation = $conversation" }, thread_archives: byThread, disk_cleanups: deleted,
  },
  settings: ["backed-up-at", "retention-since"],
} as const satisfies Holding;

export function threadStore(db: Db, clock: () => number, nodes: Pick<NodeStore, "node" | "saveObservation" | "saveNodeState">,
  holdReleased: (thread: ThreadId, until: number) => boolean) {
  const { transaction, afterCommit, sql, deleteThreadRows, purgeThreadRows } = db;
  const { setting, setSetting } = db.hold(holding);
  const { node } = nodes;
  let participants: readonly ThreadParticipant[] = [];
  /** Who may own an open thread, which the control plane sets once at start from control.json's people. */
  let people: People = solo;
  const reconcile = (thread: ThreadId) => { for (const p of participants) p.reconcile?.(thread); };
  const { addWorker, claudeStops: stopsCut, workerFailed, launching, turnStarted, turnBeat, turnEnded, sessionEnded, pylonStopped, rewindTranscript, ...claude } = claudeWorkerStore(db, {
    reconcile, updateAttention, appendEvent,
    endTurn(thread, session, at) {
      sql("DELETE FROM session_activity WHERE thread = ? AND session = ? AND state = 'session.turn-started' AND EXISTS (SELECT 1 FROM session_order o WHERE o.thread = ? AND o.session = ? AND o.at <= ?)")
        .run(thread, session, thread, session, at);
      // A dialog that waited under the ended turn keeps waiting, without the turn's lease.
      sql("UPDATE session_activity SET started_at = NULL WHERE thread = ? AND session = ? AND state = 'session.waiting' AND EXISTS (SELECT 1 FROM session_order o WHERE o.thread = ? AND o.session = ? AND o.at <= ?)")
        .run(thread, session, thread, session, at);
    },
    interruptTurn(thread, session, at) {
      sql("DELETE FROM session_activity WHERE thread = ? AND session = ?").run(thread, session);
      // The session's order takes the end as a report at the interrupt, so a late heartbeat of the turn does not revive it.
      sql("UPDATE session_order SET kind = 'session.turn-ended', event_ids = CASE WHEN at < ? THEN NULL ELSE event_ids END, at = max(at, ?) WHERE thread = ? AND session = ?")
        .run(at, at, thread, session);
      recordReply(clock(), thread);
    },
  });
  /**
   * Each pylon's attempts and job sent that an older control plane saved are upgraded once, with no event, so every tick
   * reads this code's shape. A failed wake for reading the attempts drop goes to `readFailed` in the same transaction,
   * so no crash loses it.
   */
  function upgradePylons(readFailed: (thread: ThreadId, failure: FailedAttempt) => void) {
    transaction(() => {
      for (const row of sql("SELECT id, thread, attempts, submitted FROM pylons").all()) {
        const upgraded = upgradeAttempts(json(row.attempts));
        if (upgraded.readFailure !== null) readFailed(row.thread as ThreadId, upgraded.readFailure);
        const attempts = JSON.stringify(upgraded.attempts);
        if (attempts !== row.attempts) sql("UPDATE pylons SET attempts = ? WHERE id = ?").run(attempts, row.id as string);
        const submitted = row.submitted === null ? null : JSON.stringify(upgradeSubmitted(json(row.submitted)));
        if (submitted !== row.submitted) sql("UPDATE pylons SET submitted = ? WHERE id = ?").run(submitted, row.id as string);
      }
      // An older control plane's thread.failed named no cause, so the failure a pylon holds is the one with its message.
      sql(`UPDATE events SET payload = json_set(payload, '$.cause', 'pylon') WHERE kind = 'thread.failed' AND json_extract(payload, '$.cause') IS NULL
        AND json_extract(payload, '$.message') = (SELECT failed FROM pylons WHERE thread = events.thread)`).run();
    });
  }

  const backedUpAt = (): number | null => {
    const at = setting("backed-up-at");
    return at === null ? null : Number(at);
  };

  const pylonParams = (p: Omit<PylonRecord, "desired">) => ({
    $id: p.pylonId, $thread: p.thread, $node: p.node,
    $boot: JSON.stringify(p.boot), $firstBoot: JSON.stringify(p.firstBoot), $live: JSON.stringify(p.live), $liveHash: p.liveHash,
    $pauses: p.pauses, $submitted: p.submitted === null ? null : JSON.stringify(p.submitted), $attempts: JSON.stringify(p.attempts), $failed: p.failed,
    $retrying: p.retrying ? 1 : 0,
  });

  const threadRecord = (id: ThreadId) => sql("SELECT * FROM threads WHERE id = ?").get(id);
  const humanActivity = (at: number, id: ThreadId) => sql("UPDATE threads SET last_human_activity_at = max(last_human_activity_at, ?) WHERE id = ?").run(at, id);
  const agentActivity = (at: number, id: ThreadId) => sql("UPDATE threads SET last_agent_activity_at = max(last_agent_activity_at, ?) WHERE id = ?").run(at, id);
  function markSeen(id: ThreadId, unread: boolean, now = clock(), lastReplyAt?: number | null) {
    if (!unread && lastReplyAt === null) return;
    transaction(() => {
      sql("UPDATE threads SET seen_at = CASE WHEN ? THEN last_reply_at - 1 ELSE max(coalesce(seen_at, 0), min(max(?, coalesce(last_reply_at, 0)), ?)) END WHERE id = ?").run(unread ? 1 : 0, now, lastReplyAt ?? Number.MAX_SAFE_INTEGER, id);
      updateAttention(id);
    });
  }
  const recordReply = (at: number, id: ThreadId) => sql("UPDATE threads SET last_reply_at = max(coalesce(last_reply_at, 0) + 1, coalesce(seen_at, 0) + 1, ?) WHERE id = ?").run(at, id);

  function pylon(id: PylonId): StoredPylon | undefined {
    const row = sql("SELECT * FROM pylons WHERE id = ?").get(id);
    return row && pylonRow(row);
  }

  const pylonsOn = (node: NodeName) => sql("SELECT * FROM pylons WHERE node = ? ORDER BY id").all(node).map(pylonRow);

  const sessions = (pylon: PylonId) => sql("SELECT * FROM sessions WHERE pylon = ? ORDER BY id").all(pylon).map(sessionRow);

  /** The highest journal sequence applied from the node, or null before its first. */
  function eventReceipt(node: NodeName): number | null {
    const receipt = sql("SELECT sequence FROM event_receipts WHERE node = ?").get(node);
    return receipt === undefined ? null : Number(receipt.sequence);
  }

  /** `observation` is the pylon's node's latest, which a caller that holds it passes so it is not read again. */
  function previews(pylon: PylonId, observation?: NodeObservation | null): Preview[] {
    const rows = sql("SELECT previews.*, nodes.tailnet_host FROM previews JOIN nodes ON nodes.name = previews.node WHERE pylon = ? ORDER BY service").all(pylon);
    if (rows.length === 0) return [];
    // A pylon's previews are all on its node.
    const observed = (observation === undefined ? node(rows[0]!.node as NodeName)!.observation : observation)?.pylons.find((p) => p.pylonId === pylon);
    // Only a running pylon's services are known. A paused one's preview shows the waking page, which answers.
    const facts = new Map(observed?.phase === "running" ? (observed.services ?? []).map((s) => [s.name, s]) : []);
    return rows.map((r): Preview => {
      const service = r.service as string;
      const fact = facts.get(service);
      return {
        pylon: r.pylon as PylonId, service, httpsPort: r.https_port as number,
        ready: r.ready === 1 && (fact === undefined || (fact.state === "ready" && fact.unrouted === undefined)), failed: fact === undefined ? null : previewFailed(fact),
        url: `https://${r.tailnet_host as string}:${r.https_port as number}/`,
      };
    });
  }

  function saveStartKey(key: StartKey, thread: ThreadId) {
    sql("INSERT INTO start_requests (request_id, thread, body) VALUES (?, ?, ?)").run(key.requestId, thread, key.body);
  }

  function threadOfPylon(pylonId: PylonId): ThreadId | undefined {
    return (sql("SELECT thread FROM pylons WHERE id = ?").get(pylonId) as Row | undefined)?.thread as ThreadId | undefined;
  }

  /**
   * When each of `threads`' pylons last stopped running what ran on it, by its node's last observation: a minute before
   * its boot while it runs, as the boot is stamped by its host's clock and its turns by the pylon's, and Infinity while
   * it is stopped. A pylon booting, stopping, broken or not observed says nothing.
   */
  function turnCuts(threads: readonly ThreadId[]): Map<ThreadId, number> {
    const cuts = new Map<ThreadId, number>();
    const observed = new Map<NodeName, NodeObservation | null>();
    for (const r of sql("SELECT id, thread, node FROM pylons WHERE thread IN (SELECT value FROM json_each(?))").all(JSON.stringify(threads))) {
      const on = r.node as NodeName;
      if (!observed.has(on)) observed.set(on, node(on)?.observation ?? null);
      const facts = observed.get(on)?.pylons.find((p) => p.pylonId === r.id);
      if (facts?.phase === "running") cuts.set(r.thread as ThreadId, Date.parse(facts.bootedAt) - clockSkewMs);
      else if (facts?.phase === "stopped") cuts.set(r.thread as ThreadId, Infinity);
    }
    return cuts;
  }
  const claudeStops = (ids: readonly ThreadId[], cuts = turnCuts(ids)) => stopsCut(ids, cuts);

  /** The threads of `rows` with what their sessions and the participants say, read in a few queries however many rows there are. */
  function withSessions(rows: readonly Row[]): Thread[] {
    if (rows.length === 0) return [];
    const threadIds = rows.map((r) => r.id as ThreadId);
    const ids = JSON.stringify(threadIds);
    const cuts = turnCuts(threadIds);
    // A turn its pylon stopped under no longer runs, though no report of its end came.
    const live = new Map(sql(`SELECT a.thread, max(a.updated_at) AS at, min(a.started_at) AS since, max(o.at) AS heard FROM session_activity a
      LEFT JOIN session_order o ON o.thread = a.thread AND o.session = a.session
      WHERE a.thread IN (SELECT value FROM json_each(?)) AND a.state = 'session.turn-started' AND a.updated_at > ? GROUP BY a.thread`)
      .all(ids, clock() - sessionActivityTtlMs).flatMap((r) => ((r.heard as number | null) ?? -Infinity) < (cuts.get(r.thread as ThreadId) ?? -Infinity) ? [] : [[r.thread as ThreadId, r] as const]));
    const waiting = new Map(sql(`SELECT thread, message FROM (SELECT thread, message, row_number() OVER (PARTITION BY thread ORDER BY updated_at DESC, rowid DESC) AS n
      FROM session_activity WHERE thread IN (SELECT value FROM json_each(?)) AND state = 'session.waiting') WHERE n = 1`).all(ids).map((r) => [r.thread as ThreadId, r]));
    // A dialog that opened during a turn keeps the turn's lease from when it opened: Claude Code answers some itself, as
    // when its safety check refuses a command, and works on with no report until its next heartbeat is due. Without the
    // lease the idle rules paused the pylon under such a turn. A wait that follows a turn's end, as the cap's, has none.
    const dialogs = new Map(sql(`SELECT a.thread, max(a.updated_at) AS at, max(o.at) AS heard FROM session_activity a
      LEFT JOIN session_order o ON o.thread = a.thread AND o.session = a.session
      WHERE a.thread IN (SELECT value FROM json_each(?)) AND a.state = 'session.waiting' AND a.started_at IS NOT NULL AND a.updated_at > ? GROUP BY a.thread`)
      .all(ids, clock() - sessionActivityTtlMs).flatMap((r) => ((r.heard as number | null) ?? -Infinity) < (cuts.get(r.thread as ThreadId) ?? -Infinity) ? [] : [[r.thread as ThreadId, r.at as number] as const]));
    const archived = new Map(sql("SELECT * FROM thread_archives WHERE thread IN (SELECT value FROM json_each(?))").all(ids).map((r) => [r.thread as ThreadId, r]));
    const unbooted = new Set(sql("SELECT thread FROM pylons WHERE booted_at IS NULL AND thread IN (SELECT value FROM json_each(?))").all(ids).map((r) => r.thread as ThreadId));
    const backedUp = backedUpAt();
    const stops = claudeStops(threadIds.filter((id) => !live.has(id)), cuts);
    const holds = [...participants.flatMap((p) => [...p.awaited?.(threadIds) ?? []]), ...claude.resumeHolds(threadIds)];
    const now = clock();
    const threads = rows.map((row): Thread => {
      const thread = threadRow(row);
      const working = (live.get(thread.id)?.at ?? null) as number | null;
      const wait = waiting.get(thread.id);
      const leased = Math.max(working ?? -Infinity, dialogs.get(thread.id) ?? -Infinity);
      const starts = [thread.agentTurnRunning ? row.agent_turn_started_at : null, live.get(thread.id)?.since].filter((at): at is number => typeof at === "number");
      const archive = archived.get(thread.id);
      return {
        ...thread, working: thread.agentTurnRunning || working !== null,
        ...(working === null ? {} : { sessionTurnRunning: true }), ...(leased === -Infinity ? {} : { sessionActiveUntil: leased + sessionActivityTtlMs }),
        ...(wait === undefined ? {} : { sessionWaiting: true }),
        ...(typeof wait?.message === "string" ? { sessionWaitingMessage: wait.message } : {}),
        ...(starts.length === 0 ? {} : { workingSince: Math.min(...starts) }), ...stops.get(thread.id),
        ...(archive === undefined ? {} : archiveFacts(archive, backedUp)),
        ...(unbooted.has(thread.id) ? { awaitingFirstBoot: true } : {}),
        ...(ownerLeft(people, thread.owner) ? { ownerLeft: true } : {}),
      };
    });
    const facts = participants.flatMap((p) => p.facts === undefined ? [] : [p.facts(threads)]);
    return threads.map((t) => withHold(Object.assign(t, ...facts.map((f) => f.get(t.id))), holds.flatMap(([id, hold]) => id === t.id ? [hold] : []), now));
  }

  /** `t` with the latest of `holds` that has not ended or been released, and began while its pylon was up. */
  function withHold(t: Thread, holds: readonly AwaitWindow[], now: number): Thread {
    const until = Math.max(...holds.filter((h) => h.until > now && !holdReleased(t.id, h.until) && desiredPhase(t, h.from) === "running").map((h) => h.until));
    return until === -Infinity ? t : { ...t, awaitedUntil: until };
  }

  /** What the thread's archive row says, and when the newest backup began, which only an archived thread's disk waits on. */
  function archiveFacts(r: Row, backedUp: number | null): Omit<ArchiveFacts, "readingUsage" | "settleWaiting"> {
    return {
      archivedAt: r.archived_at as number,
      ...(r.usage_unread === null ? {} : { usageUnread: r.usage_unread as string }),
      ...(r.usage_settled_at === null ? {} : { usageSettledAt: r.usage_settled_at as number }),
      ...(r.settle_failure === null ? {} : { settleFailure: { reason: r.settle_failure as string, at: r.settle_failed_at as number, count: r.settle_failures as number } }),
      ...(backedUp === null ? {} : { backedUpAt: backedUp }),
    };
  }

  /** The standing rules the thread was started with, which its first message composes with. */
  function standingRulesOf(id: ThreadId): StandingRulesStamp | null {
    const row = sql("SELECT standing_rules FROM threads WHERE id = ?").get(id);
    return row?.standing_rules == null ? null : json<StandingRulesStamp>(row.standing_rules);
  }
  const sendWithStandingRules = standingRulesSender({
    standingRulesOf,
    // The first message the harness took with the rules stays the one that carried them.
    standingRulesCarried(id, requestId) {
      sql("UPDATE threads SET standing_rules = json_set(standing_rules, '$.carriedBy', ?) WHERE id = ? AND json_extract(standing_rules, '$.carriedBy') IS NULL").run(requestId, id);
    },
  });

  function thread(id: ThreadId): Thread | undefined {
    const row = threadRecord(id);
    return row && withSessions([row])[0];
  }

  const threadStatus = (id: ThreadId) => sql("SELECT status FROM threads WHERE id = ?").get(id)?.status as ThreadStatus | undefined;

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

  function updateAttention(id: ThreadId): void {
    const t = thread(id);
    if (t === undefined) return;
    const old = sql("SELECT * FROM thread_attention WHERE thread = ?").get(id);
    const p = pylon(t.pylonId);
    // An archived thread's pylon stays paused, so its failure waits for no one until an unarchive. A disk delete that
    // gave up still holds the disk, and the person is the only one who can free it.
    const deleteFailed = p?.failed != null && p.attempts.last?.job === "delete" && p.attempts.count >= maxAttempts;
    const failed = deleteFailed || t.status !== "archived" && (p?.failed != null || workerFailed(id));
    const attention = attentionOf({
      failed, parked: old?.parked === 1, lastReplyAt: t.lastReplyAt, seenAt: t.seenAt, working: t.working, waiting: t.sessionWaiting === true, needs: needs(t), limited: t.usageLimit !== undefined,
      bootHeld: bootHolds.get(t.pylonId)?.shown === true,
    });
    if ((old?.attention ?? null) === attention) return;
    sql("INSERT INTO thread_attention (thread, attention) VALUES (?, ?) ON CONFLICT(thread) DO UPDATE SET attention = excluded.attention").run(id, attention);
    appendEvent("attention.changed", id, { attention });
  }

  function setThreadStatus(id: ThreadId, status: ThreadStatus) {
    const owner = sql("SELECT owner FROM threads WHERE id = ?").get(id)?.owner as Person | undefined;
    if (isOpenStatus(status) && owner !== undefined && ownerLeft(people, owner)) throw new Refusal("conflict", `thread ${id} cannot open: ${ownerLeftText(owner)}`);
    transaction(() => {
      sql("UPDATE threads SET status = $status, deleted_at = CASE WHEN $status = 'deleted' THEN coalesce(deleted_at, $at) END WHERE id = $id").run({ $status: status, $at: clock(), $id: id });
      if (status === "archived") sql("INSERT INTO thread_archives (thread, archived_at) VALUES (?, ?) ON CONFLICT(thread) DO NOTHING").run(id, clock());
      else sql("DELETE FROM thread_archives WHERE thread = ?").run(id);
      if (!isOpenStatus(status)) {
        // The thread's pylon pauses, so no turn of it runs and no dialog waits, and a pass may never tick it again to end a hold.
        sql("DELETE FROM session_activity WHERE thread = ?").run(id);
        const held = sql("SELECT id FROM pylons WHERE thread = ?").get(id)?.id as PylonId | undefined;
        if (held !== undefined) bootHolds.delete(held);
        for (const p of participants) p.closed?.(id);
      }
      if (status === "deleted") {
        // The delete aborts the run, so nothing is left to retry, and the harness stops tracking the thread without a report.
        sql("UPDATE thread_attention SET parked = 0 WHERE thread = ?").run(id);
        deleteThreadRows(id);
      }
      reconcile(id);
      updateAttention(id);
    });
  }

  function pruneSessions() {
    transaction(() => {
      const expired = sql("DELETE FROM session_activity WHERE state = 'session.turn-started' AND updated_at <= ? RETURNING thread").all(clock() - sessionActivityTtlMs);
      for (const thread of new Set(expired.map((r) => r.thread as ThreadId))) updateAttention(thread);
    });
  }

  const followers = new Set<{ kinds: ReadonlySet<EventKind>; onEvents: (events: readonly NexusEvent[]) => void; pending: NexusEvent[] }>();

  function appendEvent(kind: EventKind, thread: ThreadId | null, payload: Record<string, unknown>, time = clock()): NexusEvent {
    return transaction(() => {
      const project = thread === null ? null : (threadRecord(thread)?.project as string | undefined) ?? null;
      const result = sql("INSERT INTO events (time, thread, project, kind, payload) VALUES (?, ?, ?, ?, ?)").run(time, thread, project, kind, JSON.stringify(payload));
      const event: NexusEvent = { id: String(Number(result.lastInsertRowid)), time, thread, project, kind, payload };
      // Each follower at the commit gets the event in its next batch, which a microtask hands it after the writer returns.
      afterCommit(() => {
        for (const f of followers) {
          if (!f.kinds.has(kind)) continue;
          if (f.pending.length === 0) queueMicrotask(() => {
            const events = f.pending;
            f.pending = [];
            if (followers.has(f)) f.onEvents(events);
          });
          f.pending.push(event);
        }
      });
      return event;
    });
  }

  function eventBatch(since = "0", filter: EventFilter = {}): { events: NexusEvent[]; watermark: string } {
    const cursor = eventCursor(since);
    const oldest = sql("SELECT min(id) AS id FROM events").get()?.id as number | null;
    const newest = sql("SELECT max(id) AS id FROM events").get()?.id as number | null;
    if (cursor !== 0 && oldest !== null && cursor < oldest - 1) throw new Refusal("conflict", "event cursor expired; retained events cannot fill the gap");
    const clauses = ["id > ?"];
    const params: (string | number)[] = [cursor];
    for (const column of ["thread", "project"] as const) {
      if (filter[column] === undefined) continue;
      clauses.push(`${column} = ?`);
      params.push(filter[column]);
    }
    if (filter.kinds?.length) {
      clauses.push(`kind IN (${filter.kinds.map(() => "?").join(",")})`);
      params.push(...filter.kinds);
    }
    const events = sql(`SELECT * FROM events WHERE ${clauses.join(" AND ")} ORDER BY id`).all(...params).map((r): NexusEvent => ({
      id: String(r.id), time: r.time as number, thread: r.thread as string | null, project: r.project as string | null,
      kind: r.kind as EventKind, payload: json<Record<string, unknown>>(r.payload),
    }));
    return { events, watermark: String(Math.max(cursor, newest ?? 0)) };
  }

  /**
   * The node's pylons less those of deleted and archived threads that a tick would leave as they are: the node neither
   * has nor routes them, as `present` says, and no job, preview, disk delete, retry, Claude launch or wake for reading is
   * left to settle, nor, for an archived thread, a failure the planner has yet to record. Such a pylon's desired phase is
   * paused or deleted, and the planner is done with an absent one either way. A change to its project's live spec or git
   * identity reaches it on the tick after any of these.
   */
  function pylonIdsToTick(node: NodeName, present: readonly PylonId[]): PylonId[] {
    return (sql(`SELECT p.id FROM pylons p JOIN threads t ON t.id = p.thread WHERE p.node = $node AND (t.status NOT IN ('deleted', 'archived')
      OR p.submitted IS NOT NULL OR p.retrying = 1 OR p.id IN (SELECT value FROM json_each($present))
      OR EXISTS (SELECT 1 FROM previews WHERE pylon = p.id) OR EXISTS (SELECT 1 FROM disk_cleanups WHERE pylon = p.id)
      OR t.id IN (SELECT value FROM json_each($launching)) OR t.id IN (SELECT value FROM json_each($reading))
      OR (t.status = 'archived' AND p.failed IS NULL AND (json_extract(p.attempts, '$.last.code') IN (SELECT value FROM json_each($final))
        OR json_extract(p.attempts, '$.count') >= $maxAttempts)))
      ORDER BY p.id`).all({ $node: node, $present: JSON.stringify(present), $launching: JSON.stringify(launching()),
      $reading: JSON.stringify(participants.flatMap((p) => p.reading?.() ?? [])), $final: JSON.stringify(finalCodes), $maxAttempts: maxAttempts }) as Row[]).map((r) => r.id as PylonId);
  }

  /**
   * Why each of the deleted `threads` cannot leave the registry yet, for what this store holds of it. Its pylon is not
   * gone while its node, as last observed, lists or routes it, or anything is left for the planner to settle, since only
   * a pylon the registry knows is ever deleted, so its disk would stay on its node for good. A node no longer in the
   * registry has nothing of it. A harness thread stays until its conversation's abort is recorded, which a start reads.
   */
  function unpurgeable(threads: readonly ThreadId[]): Map<ThreadId, string> {
    const kept = new Map<ThreadId, string>();
    const left = new Map<NodeName, ReadonlySet<PylonId> | null>();
    const leftOn = (name: NodeName) => {
      const seen = node(name)?.observation ?? null;
      return seen === null ? null : new Set(pylonIdsToTick(name, [...seen.pylons.map((p) => p.pylonId), ...seen.previewRoutes.map((r) => r.pylonId)]));
    };
    const rows = sql(`SELECT t.id, p.id AS pylon, p.node, EXISTS (SELECT 1 FROM nodes n WHERE n.name = p.node) AS known,
      t.conversation_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM workers w WHERE w.thread = t.id)
        AND t.conversation_id NOT IN (SELECT conversation FROM aborted_conversations) AS unaborted
      FROM threads t JOIN pylons p ON p.thread = t.id WHERE t.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(threads));
    for (const r of rows) {
      const [id, pylonId, on] = [r.id as ThreadId, r.pylon as PylonId, r.node as NodeName];
      if (r.unaborted === 1) {
        kept.set(id, "the abort of its harness conversation is not recorded yet");
        continue;
      }
      if (r.known === 0) continue;
      if (!left.has(on)) left.set(on, leftOn(on));
      const settling = left.get(on)!;
      if (settling === null) kept.set(id, `${on} has not been observed, so whether it still has the thread's pylon is unknown`);
      else if (settling.has(pylonId)) kept.set(id, `its pylon is not gone from ${on}: the node lists or routes it, or a job, preview port, retry or Claude launch of it is left to settle`);
    }
    return kept;
  }

  /** Why this store, or a participant, keeps each of `threads` from its removal, by the first that keeps it. */
  function keeps(threads: ReadonlyMap<ThreadId, Removal>): Map<ThreadId, string> {
    const kept = new Map<ThreadId, string>();
    const purges = [...threads].flatMap(([id, removal]) => removal === "purge" ? [id] : []);
    const reasons = [unpurgeable(purges), ...participants.flatMap((p) => p.keeps === undefined ? [] : [p.keeps(threads)])];
    for (const [id, why] of reasons.flatMap((r) => [...r])) if (!kept.has(id)) kept.set(id, why);
    return kept;
  }

  /**
   * What waits on the person for the thread. A review that asks about its holds has its question's need, which shows the
   * review too. A death Nexus left to the person waits only while it stands: a turn that started since ended it. Given
   * the thread rather than its ID, the participants read it from there.
   */
  function needs(of: ThreadId | Thread): Need[] {
    return needsOf([of]).get(typeof of === "string" ? of : of.id)!;
  }
  /** What waits on the person for each of `threads`, as needs() reads it, in one read of each feature for all of them. */
  function needsOf(threads: readonly (ThreadId | Thread)[]): Map<ThreadId, Need[]> {
    const ids = threads.map((of) => typeof of === "string" ? of : of.id);
    const loaded = new Map(threads.flatMap((of) => typeof of === "string" ? [] : [[of.id, of] as const]));
    const resumes = claude.claudeResumes(ids);
    // Only a resume left to the person reads how the turn stopped, as each write that updates attention reads needs.
    const left = ids.filter((id) => resumes.get(id)?.state === "person");
    const stops = left.length === 0 ? new Map<ThreadId, ClaudeStop>() : claudeStops(left);
    const features = participants.flatMap((p) => p.needs === undefined ? [] : [p.needs(ids, loaded)]);
    return new Map(ids.map((thread) => {
      const resume = resumes.get(thread);
      const died = resume?.state === "person" && stops.get(thread)?.turnDied?.at === resume.turn;
      const all = [...features.flatMap((f) => f.get(thread) ?? []), ...died ? [{ kind: "resume" as const, why: resume.why, since: resume.turn }] : []];
      return [thread, all.filter((n) => n.kind !== "review" || !all.some((q) => q.kind === "question" && q.question.kind === "holds" && q.question.holds.review === n.review))];
    }));
  }

  return {
    ...claude,
    updateAttention,
    threadRecord,
    saveStartKey,
    /**
     * Registers the participants, which the recompute already asks. `readFailed` is handed each failed wake for reading
     * the upgrade takes off a pylon's attempts, for the usage hold to give up on.
     */
    start(registered: readonly ThreadParticipant[], readFailed: (thread: ThreadId, failure: FailedAttempt) => void) {
      participants = registered;
      upgradePylons(readFailed);
      pruneSessions();
      // A release that computes attention differently, or a thread from before attention was stored, is right from the start.
      // A thread deleted before deletes cleared the parked flag kept it, and the harness no longer tracks it to report.
      transaction(() => {
        sql("UPDATE thread_attention SET parked = 0 WHERE thread IN (SELECT id FROM threads WHERE status = 'deleted')").run();
        for (const { id } of sql("SELECT id FROM threads").all()) updateAttention(id as ThreadId);
      });
    },
    appendEvent,
    /** Hands `onEvents` each batch of the events of `kinds` that commit after now. Returns the function that stops it. */
    followEvents(kinds: readonly EventKind[], onEvents: (events: readonly NexusEvent[]) => void): () => void {
      const follower = { kinds: new Set(kinds), onEvents, pending: [] };
      followers.add(follower);
      return () => { followers.delete(follower); };
    },
    pruneSessions,
    /** Keeps the newest 10,000 events, so a cursor from before them expires. */
    retainEvents() { sql("DELETE FROM events WHERE id <= (SELECT max(id) FROM events) - 10000").run(); },
    attention: (id: ThreadId): Attention => (sql("SELECT attention FROM thread_attention WHERE thread = ?").get(id)?.attention ?? null) as Attention,
    /** The attention of each of `threads` that has one stored, in one read. */
    attentions: (threads: readonly ThreadId[]): ReadonlyMap<ThreadId, Attention> => new Map(sql("SELECT thread, attention FROM thread_attention WHERE thread IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(threads)).map((r) => [r.thread as ThreadId, (r.attention ?? null) as Attention])),
    holdBoot,
    /** The planner's hold on the pylon's boot or wake, as the last pass over it left it. */
    bootHold(pylonId: PylonId): BootHold | undefined {
      const hold = bootHolds.get(pylonId);
      return hold && { why: hold.why, since: hold.since, lasting: hold.shown };
    },
    recordParked(id: ThreadId, parked: boolean) {
      // The harness reports each flip, but a process's first report for a thread may repeat what an earlier process stored.
      if (sql("SELECT parked FROM thread_attention WHERE thread = ?").get(id)?.parked === (parked ? 1 : 0)) return;
      transaction(() => {
        sql("INSERT INTO thread_attention (thread, parked) VALUES (?, ?) ON CONFLICT(thread) DO UPDATE SET parked = excluded.parked").run(id, parked ? 1 : 0);
        if (parked) appendEvent("thread.parked", id, {});
        updateAttention(id);
      });
    },
    needs,
    needsOf,
    agent: (t: Pick<Thread, "id" | "conversationId">): ThreadAgent => agentOf(t, claude.claudeWorker(t.id)),
    /** Records, before an archive's settle sends the delete of its disk, that the pylon's disk is going. */
    requestDiskDelete(pylonId: PylonId, thread: ThreadId) {
      sql("INSERT OR IGNORE INTO disk_cleanups (pylon, thread, requested_at) VALUES (?, ?, ?)").run(pylonId, thread, clock());
    },
    /** When the delete of each pylon on `node` the planner deletes was asked for: its thread's delete, or its archived disk's. */
    deletesAskedOn: (node: NodeName): ReadonlyMap<PylonId, number> => new Map(sql(`SELECT p.id, coalesce(d.requested_at, t.deleted_at) AS at FROM pylons p
      JOIN threads t ON t.id = p.thread LEFT JOIN disk_cleanups d ON d.pylon = p.id WHERE p.node = ? AND (t.status = 'deleted' OR t.status = 'archived' AND d.pylon IS NOT NULL)`)
      .all(node).flatMap((r) => r.at === null ? [] : [[r.id as PylonId, r.at as number]])),
    diskDeleteRequestedAt: (pylonId: PylonId): number | undefined => sql("SELECT requested_at FROM disk_cleanups WHERE pylon = ?").get(pylonId)?.requested_at as number | undefined,
    /**
     * Once the node no longer has the pylon, the disk took the Claude transcript and whatever failed on it. The thread's
     * transcript is read from the start again, keeping the stored entries, so the session's new file appends after them
     * rather than reading as a replaced one, and the pylon's failure and failed attempts are cleared, so an unarchive boots
     * it fresh.
     */
    finishDiskDelete(pylonId: PylonId) {
      transaction(() => {
        const thread = sql("DELETE FROM disk_cleanups WHERE pylon = ? RETURNING thread").get(pylonId)?.thread as ThreadId | undefined;
        if (thread === undefined) return;
        rewindTranscript(thread);
        sql(`UPDATE pylons SET failed = NULL, attempts = ${noAttemptsSql}, retrying = 0 WHERE id = ?`).run(pylonId);
        updateAttention(thread);
      });
    },
    /** An unarchive came before the delete ran, and the old disk booted since, so nothing of it is forgotten. */
    dropDiskDelete(pylonId: PylonId) { sql("DELETE FROM disk_cleanups WHERE pylon = ?").run(pylonId); },
    /**
     * The archived threads whose disk outlives its hold for want of their usage: not settled, or settled no earlier
     * than the newest backup began, as diskKept in reconcile.ts reads them, oldest archive first.
     */
    keptArchives: (): Thread[] => withSessions(sql(`SELECT t.* FROM threads t JOIN thread_archives a ON a.thread = t.id
      WHERE t.status = 'archived' AND (a.usage_settled_at IS NULL OR a.usage_settled_at >= coalesce(?, a.usage_settled_at)) ORDER BY a.archived_at, t.id`).all(backedUpAt())),
    /**
     * Those of keptArchives no settle has read yet, oldest archive first. The cross join reads only the unsettled
     * archives, where a plan of SQLite's choosing may read every archived thread instead.
     */
    unsettledArchives: (): Thread[] => withSessions(sql(`SELECT t.* FROM thread_archives a CROSS JOIN threads t ON t.id = a.thread
      WHERE t.status = 'archived' AND a.usage_settled_at IS NULL ORDER BY a.archived_at, a.thread`).all()),
    /**
     * Those of `pylons` whose thread is archived and that have not failed, oldest thread first. The cross joins look
     * up each of the few pylons named, where a plan of SQLite's choosing may read every archived thread instead.
     */
    archivedPylons: (pylons: readonly PylonId[]): StoredPylon[] => pylons.length === 0 ? [] : sql(`SELECT p.* FROM (SELECT DISTINCT value FROM json_each(?)) named
      CROSS JOIN pylons p ON p.id = named.value CROSS JOIN threads t ON t.id = p.thread WHERE t.status = 'archived' AND p.failed IS NULL ORDER BY t.created_at, t.id`)
      .all(JSON.stringify(pylons)).map(pylonRow),
    archivedAt: (thread: ThreadId): number | undefined => sql("SELECT archived_at FROM thread_archives WHERE thread = ?").get(thread)?.archived_at as number | undefined,
    /**
     * The settle of the archive at `archive`, or of any with null, read its pylon's usage to the end at `at`, with a null
     * `failure`, which forgets the settles that failed, or failed for `failure`. A settled archive stays settled.
     */
    recordSettle(thread: ThreadId, failure: string | null, at: number, archive: number | null) {
      if (failure === null) sql("UPDATE thread_archives SET usage_settled_at = ?, settle_failures = 0, settle_failure = NULL, settle_failed_at = NULL, usage_unread = NULL WHERE thread = ? AND usage_settled_at IS NULL AND archived_at = coalesce(?, archived_at)").run(at, thread, archive);
      else sql("UPDATE thread_archives SET settle_failures = settle_failures + 1, settle_failure = ?, settle_failed_at = ? WHERE thread = ? AND usage_settled_at IS NULL AND usage_unread IS NULL AND archived_at = coalesce(?, archived_at)").run(failure, at, thread, archive);
    },
    /**
     * The archive's usage cannot be read, for `reason`, so its disk goes at the end of its hold with it unread, or can be
     * read again, with null. Its failed settles are forgotten, as no settle of it failed.
     */
    markUnread(thread: ThreadId, reason: string | null) {
      sql("UPDATE thread_archives SET usage_unread = ?, settle_failures = 0, settle_failure = NULL, settle_failed_at = NULL WHERE thread = ? AND usage_settled_at IS NULL AND usage_unread IS NOT ?")
        .run(reason, thread, reason);
    },
    /**
     * The settle seals the transcripts of the pylon's boot `bootedAt`, as its node reports it, which the planner then
     * pauses rather than runs work on. Recorded before the seal, so neither a restart nor an unarchive during it lets work
     * run on that boot.
     */
    sealBoot(pylonId: PylonId, bootedAt: string) { sql("UPDATE pylons SET sealed_boot = ? WHERE id = ?").run(bootedAt, pylonId); },
    sealedBoot: (pylonId: PylonId): string | undefined => (sql("SELECT sealed_boot FROM pylons WHERE id = ?").get(pylonId)?.sealed_boot ?? undefined) as string | undefined,
    /** The newest verified backup began at `at`. A backup older than one recorded changes nothing. */
    recordBackedUp(at: number) {
      if (at > (backedUpAt() ?? -Infinity)) setSetting("backed-up-at", String(at));
    },
    eventReceipt,
    reportSession(node: NodeName, report: ReportedEvent) {
      const event = pylonEventSchema.parse(report.event);
      const stored = pylon(report.pylon);
      if (stored === undefined || stored.node !== node) return;
      const thread = stored.thread;
      transaction(() => {
        const receipt = eventReceipt(node);
        if (receipt !== null && receipt >= report.sequence) return;
        sql("INSERT INTO event_receipts VALUES (?, ?) ON CONFLICT(node) DO UPDATE SET sequence = excluded.sequence").run(node, report.sequence);
        pruneSessions();
        const session = event.session ?? "default";
        const status = threadStatus(thread);
        if (status !== undefined && !isOpenStatus(status)) return;
        const at = event.at ?? report.time;
        const previous = sql("SELECT at, kind, event_ids FROM session_order WHERE thread = ? AND session = ?").get(thread, session);
        const previousIds = previous?.event_ids == null ? [] : json<string[]>(previous.event_ids);
        const floor = sql("SELECT at FROM session_order_floor WHERE thread = ?").get(thread)?.at as number | undefined;
        if (previous !== undefined) {
          if (at < Number(previous.at)) return;
          // The pylon's outbox sends an event again when its acknowledgement was lost, under the ID it was applied with.
          if (event.id !== undefined && at === previous.at && previousIds.includes(event.id)) return;
          if (at === previous.at && (event.kind === "session.turn-started" || event.kind === "session.heartbeat") && previous.kind !== "session.turn-started" && previous.kind !== "session.heartbeat") return;
        } else if (floor !== undefined && at <= floor) return;
        const current = sql("SELECT state, started_at FROM session_activity WHERE thread = ? AND session = ?").get(thread, session);
        // A heartbeat of a turn the order still has running revives the turn's row, which a gap in the node's link longer
        // than sessionActivityTtlMs pruned, so a turn that ran through the gap does not read as idle when its reports come.
        const open = previous?.kind === "session.turn-started" || previous?.kind === "session.heartbeat";
        if (event.kind === "session.heartbeat" && current?.state !== "session.turn-started" && current?.state !== "session.waiting" && !open) return;
        if (event.kind === "session.heartbeat") turnBeat(thread, session, at);
        if (event.kind === "session.turn-ended") turnEnded(thread, session, at);
        if (event.kind === "session.turn-started") {
          turnStarted(thread, session, at, event.session !== undefined);
          // A prompt submitted in any of the pylon's Claudes is the person's, at the time the hook stamped it but never
          // later than now, unless Nexus typed it or launched the worker with it. An image from before hashes no prompt,
          // so its turns count for nobody. An ACP worker has no terminal: its bridge takes prompts from Nexus's sends alone.
          const worker = claude.claudeWorker(thread);
          const acp = worker !== undefined && worker.harness !== "claude-code" && worker.session === event.session;
          if (event.promptSha256 !== undefined && !acp && !claude.typedByNexus(thread, event.promptSha256)) humanActivity(Math.min(at, clock()), thread);
        }
        // Only reports at the cursor's own stamp can still be resent and pass the stamp checks, so only their IDs are kept.
        const ids = [...(previous !== undefined && at === previous.at ? previousIds : []), ...(event.id === undefined ? [] : [event.id])];
        sql("INSERT INTO session_order (thread, session, at, kind, event_ids) VALUES (?, ?, ?, ?, ?) ON CONFLICT(thread, session) DO UPDATE SET at = excluded.at, kind = excluded.kind, event_ids = excluded.event_ids")
          .run(thread, session, at, event.kind, ids.length === 0 ? null : JSON.stringify(ids));
        // Keep tombstones after activity rows end, with a floor guarding reports older than evicted cursors.
        const evicted = sql("DELETE FROM session_order WHERE thread = ? AND session NOT IN (SELECT session FROM session_order WHERE thread = ? ORDER BY at DESC, rowid DESC LIMIT ?) RETURNING at")
          .all(thread, thread, maxActiveSessions * 2);
        if (evicted.length > 0) sql("INSERT INTO session_order_floor VALUES (?, ?) ON CONFLICT(thread) DO UPDATE SET at = max(at, excluded.at)").run(thread, Math.max(...evicted.map((r) => Number(r.at))));
        // The session's order outlives its activity, which a long command without a heartbeat outlasts.
        if (event.kind === "session.ended" && (previous?.kind === "session.turn-started" || previous?.kind === "session.heartbeat")) sessionEnded(thread, session, at);
        if (event.kind === "session.ended" || event.kind === "session.turn-ended") {
          sql("DELETE FROM session_activity WHERE thread = ? AND session = ?").run(thread, session);
        } else {
          // A heartbeat keeps a running turn's start and starts a new turn for a waiting session. A wait keeps the start
          // of the turn it interrupts, which marks it as a dialog under a turn, whose lease it keeps (withSessions).
          const startedAt = event.kind === "session.waiting" ? (current?.state === "session.turn-started" || current?.state === "session.waiting" ? current.started_at as number | null : null)
            : event.kind === "session.heartbeat" && current?.state === "session.turn-started" ? current.started_at as number | null
            : clock();
          sql(`INSERT INTO session_activity (thread, session, state, updated_at, started_at, message) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(thread, session) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at, started_at = excluded.started_at, message = excluded.message`)
            .run(thread, session, event.kind === "session.heartbeat" ? "session.turn-started" : event.kind, clock(), startedAt, event.kind === "session.waiting" ? event.message ?? null : null);
          sql("DELETE FROM session_activity WHERE thread = ? AND session NOT IN (SELECT session FROM session_activity WHERE thread = ? ORDER BY updated_at DESC, rowid DESC LIMIT ?)").run(thread, thread, maxActiveSessions);
        }
        if (event.kind !== "session.waiting") agentActivity(clock(), thread);
        // A side session that finishes while the Claude worker's own session still has a turn is no reply, so the thread
        // never waits on the person while the builder works. Any other session's turn end is one, as Claude gives the
        // worker's terminal a new session after /clear and a person may run Claude by hand after a failed launch.
        const own = claude.claudeWorker(thread)?.session ?? null;
        const side = own !== null && own !== session
          && sql("SELECT 1 FROM session_activity WHERE thread = ? AND session = ? AND (state = 'session.waiting' OR updated_at > ?)").get(thread, own, clock() - sessionActivityTtlMs) !== undefined;
        if (event.kind === "session.turn-ended" && !side) recordReply(clock(), thread);
        appendEvent(event.kind, thread, { at, ...(event.session === undefined ? {} : { session: event.session }), ...(event.message === undefined ? {} : { message: event.message }) });
        updateAttention(thread);
      });
    },
    eventBatch,
    /** The newest event's ID, a cursor that follows only the events after it. */
    newestEvent: () => String(sql("SELECT max(id) AS id FROM events").get()?.id ?? 0),
    events: (since = "0", filter: EventFilter = {}) => eventBatch(since, filter).events,
    /**
     * The failure the thread's pylon holds: the newest thread.failed event whose cause is the pylon, which its `failed`
     * appended, since each new `failed` appends one. Null while the pylon has not failed, or once that event is pruned. A
     * Claude worker's stall or failure appends one whose cause is the worker.
     */
    failure(thread: ThreadId): { event: number; at: number } | null {
      const row = sql(`SELECT e.id, e.time FROM pylons p JOIN events e ON e.thread = p.thread AND e.kind = 'thread.failed' AND json_extract(e.payload, '$.cause') = 'pylon'
        WHERE p.thread = ? AND p.failed IS NOT NULL ORDER BY e.id DESC LIMIT 1`).get(thread);
      return row === undefined ? null : { event: row.id as number, at: row.time as number };
    },
    /**
     * A thread and its pylon are created together, because a thread always has exactly one pylon. `claude` makes it a
     * Claude worker, which with a `handoff` waits for its seed before it launches. A `queued` thread's queue record is
     * marked started in the same transaction, so a queued thread starts at most once, and so is a start's `key`, so a
     * repeat of its request ID finds the thread.
     */
    createThread(thread: Omit<Thread, "seenAt" | "lastReplyAt" | "standingRulesRevision"> & { standingRules?: StandingRulesStamp | undefined }, pylon: Omit<PylonRecord, "desired">,
      { claude, queued = false, key }: { claude?: { prompt: string; model?: string | undefined; harness?: HarnessId | undefined; handoff?: WorkerHandoff }; queued?: boolean; key?: StartKey | undefined } = {}) {
      if (pylon.pylonId !== thread.pylonId || pylon.thread !== thread.id) throw new Error(`pylon ${pylon.pylonId} does not belong to thread ${thread.id}`);
      transaction(() => {
        if (queued) for (const p of participants) p.startQueued?.(thread.id, thread.createdAt);
        sql(`INSERT INTO threads (id, title, project, status, conversation_id, started_by, owner, created_at,
          agent_turn_running, last_agent_activity_at, last_human_activity_at, placement, setup, standing_rules) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(thread.id, thread.title, thread.project, thread.status, thread.conversationId, thread.startedBy, thread.owner, thread.createdAt,
          thread.agentTurnRunning ? 1 : 0, thread.lastAgentActivityAt, thread.lastHumanActivityAt, thread.placement === undefined ? null : JSON.stringify(thread.placement),
          thread.setup === undefined ? null : JSON.stringify(thread.setup), thread.standingRules === undefined ? null : JSON.stringify(thread.standingRules));
        sql(`INSERT INTO pylons (id, thread, node, boot, first_boot, live, live_hash, pauses, submitted, attempts, failed, retrying, booted_at)
          VALUES ($id, $thread, $node, $boot, $firstBoot, $live, $liveHash, $pauses, $submitted, $attempts, $failed, $retrying, $bootedAt)`).run({ ...pylonParams(pylon), $bootedAt: pylon.bootedAt ?? null });
        // Another agent's worker without a model runs its agent's default.
        if (claude !== undefined) addWorker(thread.id, claude.prompt, claude.harness ?? "claude-code", claude.model ?? (claude.harness === undefined || claude.harness === "claude-code" ? defaultClaudeModel : null), claude.handoff);
        if (key !== undefined) saveStartKey(key, thread.id);
      });
    },
    standingRulesOf,
    sendWithStandingRules,
    startRequest(requestId: string): { thread: ThreadId; body: string } | undefined {
      const row = sql("SELECT thread, body FROM start_requests WHERE request_id = ?").get(requestId);
      return row === undefined ? undefined : { thread: row.thread as ThreadId, body: row.body as string };
    },
    /** The thread each of the request IDs started, in one read, leaving out a request that started none. */
    startedThreads: (requestIds: readonly string[]): Map<string, ThreadId> => new Map(sql("SELECT request_id, thread FROM start_requests WHERE request_id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(requestIds)).map((r) => [r.request_id as string, r.thread as ThreadId])),
    /**
     * The threads of `project` with any of the statuses, all of them by default, oldest first. `archivedSince` adds the
     * archived ones archived at or after it, and those whose usage is not read yet, whose disk may still wait on the person.
     */
    threads: (filter: { project?: ProjectId | undefined; status?: readonly ThreadStatus[] | undefined; archivedSince?: number | undefined } = {}) => withSessions(sql(`SELECT * FROM threads
      WHERE ($project IS NULL OR project = $project) AND (($statuses IS NULL OR status IN (SELECT value FROM json_each($statuses)))
        OR ($since IS NOT NULL AND status = 'archived' AND id IN (SELECT thread FROM thread_archives WHERE archived_at >= $since OR (usage_settled_at IS NULL AND usage_unread IS NULL))))
      ORDER BY created_at, id`)
      .all({ $project: filter.project ?? null, $statuses: filter.status === undefined ? null : JSON.stringify(filter.status), $since: filter.archivedSince ?? null })),
    /**
     * One page of the threads of `project` with any of the statuses that `match` takes, all of them by default, newest
     * first, with how many there are in all. `match` reads only a thread's ID, title and project, so only the page's
     * threads are read whole. A page past the last lists none, however far past.
     */
    newestThreads(filter: { project: ProjectId; status: readonly ThreadStatus[]; match?: (t: { id: ThreadId; title: string; project: ProjectId }) => boolean },
      page: { size: number; index: number }): { shown: Thread[]; total: number } {
      const statuses = JSON.stringify(filter.status);
      const from = page.size * page.index;
      if (filter.match === undefined) {
        const total = Number(sql("SELECT count(*) AS n FROM threads WHERE project = ? AND status IN (SELECT value FROM json_each(?))").get(filter.project, statuses)!.n);
        return { total, shown: from >= total ? [] : withSessions(sql(`SELECT * FROM threads WHERE project = ? AND status IN (SELECT value FROM json_each(?))
          ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`).all(filter.project, statuses, page.size, from)) };
      }
      const matched = sql("SELECT id, title, project FROM threads WHERE project = ? AND status IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC, id DESC")
        .all(filter.project, statuses).filter((r) => filter.match!({ id: r.id as ThreadId, title: r.title as string, project: r.project as ProjectId }));
      const ids = JSON.stringify(matched.slice(from, from + page.size).map((r) => r.id));
      return { total: matched.length, shown: withSessions(sql(`SELECT * FROM threads WHERE id IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC, id DESC`).all(ids)) };
    },
    /** How many archived and how many deleted threads each project has. */
    closedCounts(): Map<ProjectId, { archived: number; deleted: number }> {
      const counts = new Map<ProjectId, { archived: number; deleted: number }>();
      for (const r of sql("SELECT project, status, count(*) AS n FROM threads WHERE status IN ('archived', 'deleted') GROUP BY project, status").all()) {
        const of = counts.get(r.project as ProjectId) ?? counts.set(r.project as ProjectId, { archived: 0, deleted: 0 }).get(r.project as ProjectId)!;
        of[r.status as "archived" | "deleted"] = Number(r.n);
      }
      return counts;
    },
    thread,
    /** The threads with any of the statuses and started by `startedBy`, each as its row holds it, without what its sessions say. */
    storedThreads(filter: { status?: readonly ThreadStatus[]; startedBy?: string } = {}): StoredThread[] {
      return sql(`SELECT * FROM threads WHERE ($statuses IS NULL OR status IN (SELECT value FROM json_each($statuses))) AND ($startedBy IS NULL OR started_by = $startedBy)
        ORDER BY created_at, id`).all({ $statuses: filter.status === undefined ? null : JSON.stringify(filter.status), $startedBy: filter.startedBy ?? null }).map(threadRow);
    },
    threadStatus,
    /**
     * The threads whose agent is a harness conversation, as agent() decides: a conversation ID and no Claude worker. A
     * deleted one is left out once its conversation's abort is recorded.
     */
    harnessThreads: (): StoredThread[] => sql(`SELECT * FROM threads t WHERE conversation_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM workers WHERE thread = t.id)
      AND (status <> 'deleted' OR conversation_id NOT IN (SELECT conversation FROM aborted_conversations)) ORDER BY created_at, id`).all().map(threadRow),
    recordAborted(conversationId: string) { sql("INSERT OR IGNORE INTO aborted_conversations (conversation) VALUES (?)").run(conversationId); },
    markSeen,
    /**
     * Marks the thread seen or unread for `person`: the owner's mark, or another person's own, which is never past the
     * newest reply, so the next reply is unread to them as recordReply keeps it for the owner.
     */
    markSeenBy(id: ThreadId, person: Person, unread: boolean, now = clock(), lastReplyAt?: number | null) {
      if (sql("SELECT owner FROM threads WHERE id = ?").get(id)?.owner === person) return markSeen(id, unread, now, lastReplyAt);
      if (!unread && lastReplyAt === null) return;
      sql(`INSERT INTO seen_marks (thread, person, seen_at) SELECT id, $person, CASE WHEN $unread THEN last_reply_at - 1 ELSE min(coalesce(last_reply_at, 0), $through) END FROM threads WHERE id = $id
        ON CONFLICT (thread, person) DO UPDATE SET seen_at = CASE WHEN $unread THEN excluded.seen_at ELSE max(coalesce(seen_at, 0), excluded.seen_at) END`)
        .run({ $id: id, $person: person, $unread: unread ? 1 : 0, $through: lastReplyAt ?? Number.MAX_SAFE_INTEGER });
    },
    /** What `person` has seen of each thread they do not own and have marked. */
    seenMarks(person: Person): ReadonlyMap<ThreadId, number | null> {
      return new Map(sql("SELECT thread, seen_at FROM seen_marks WHERE person = ?").all(person).map((r) => [r.thread as ThreadId, r.seen_at as number | null]));
    },
    // The timestamp also identifies a reply, including two events in one millisecond or a clock correction.
    recordReply(id: ThreadId, at: number) {
      transaction(() => { recordReply(at, id); appendEvent("thread.turn-ended", id, {} , at); updateAttention(id); });
    },
    setThreadStatus,
    /** Sets who may own an open thread, from control.json's people, before any pass reads or reopens a thread. */
    admitOwners(next: People) { people = next; },
    /**
     * Removes the deleted thread from the registry: its rows of every table whose holding purges them (db.ts), and its
     * own row last, in one transaction. A thread that is not deleted is left as it is.
     */
    purgeThread(id: ThreadId) {
      transaction(() => {
        const row = threadRecord(id);
        if (row?.status !== "deleted") return;
        purgeThreadRows({ thread: id, pylon: pylonIdOf(id), conversation: row.conversation_id as string | null });
        sql("DELETE FROM threads WHERE id = ?").run(id);
      });
    },
    /**
     * Every archived and deleted thread as retention reads it (retention.ts), with why this store or a participant keeps
     * each from its removal, when retention began, and when the newest verified backup began.
     */
    retained(): { threads: RetainedThread[] } & Omit<RetentionClock, "now"> {
      const rows = sql(`SELECT t.id, t.status, t.last_human_activity_at, t.last_agent_activity_at, t.last_reply_at, t.deleted_at, a.archived_at
        FROM threads t LEFT JOIN thread_archives a ON a.thread = t.id WHERE t.status IN ('archived', 'deleted') ORDER BY t.created_at, t.id`).all();
      const kept = keeps(new Map(rows.map((r) => [r.id as ThreadId, removalOf[r.status as RetainedThread["status"]]])));
      const since = setting("retention-since");
      return {
        threads: rows.map((r): RetainedThread => {
          const thread = { id: r.id as ThreadId, kept: kept.get(r.id as ThreadId) ?? null };
          return r.status === "archived"
            ? { ...thread, status: "archived", archivedAt: r.archived_at as number | null, lastHumanActivityAt: r.last_human_activity_at as number, lastAgentActivityAt: r.last_agent_activity_at as number, lastReplyAt: r.last_reply_at as number | null }
            : { ...thread, status: "deleted", deletedAt: r.deleted_at as number | null };
        }),
        since: since === null ? null : Number(since),
        backedUpAt: backedUpAt(),
      };
    },
    /** Timestamps only move forward, so a late or repeated report cannot make a thread look idle sooner. */
    recordActivity(id: ThreadId, activity: { human?: number; agent?: number; agentTurnRunning?: boolean }) {
      transaction(() => {
        if (activity.human !== undefined) humanActivity(activity.human, id);
        if (activity.agent !== undefined) agentActivity(activity.agent, id);
        // The harness reports its last activity as the moment the turn flipped. A turn that keeps running keeps its
        // start, and a turn that ends forgets it.
        if (activity.agentTurnRunning !== undefined) {
          sql(`UPDATE threads SET agent_turn_running = $running,
            agent_turn_started_at = CASE WHEN $running = 0 THEN NULL WHEN agent_turn_running = 1 THEN agent_turn_started_at ELSE $start END WHERE id = $id`)
            .run({ $running: activity.agentTurnRunning ? 1 : 0, $start: activity.agent ?? clock(), $id: id });
        }
        updateAttention(id);
      });
    },

    pylon,
    pylonsOn,
    /** The node's pylons, each with its thread's status, in one read. */
    pylonsWithStatusOn: (node: NodeName): { pylon: StoredPylon; status: ThreadStatus }[] =>
      sql("SELECT p.*, t.status AS thread_status FROM pylons p JOIN threads t ON t.id = p.thread WHERE p.node = ? ORDER BY p.id").all(node)
        .map((r) => ({ pylon: pylonRow(r), status: r.thread_status as ThreadStatus })),
    /** Whether a job is submitted for any pylon on the node, read without the pylons themselves. */
    jobSubmittedOn: (node: NodeName): boolean => sql("SELECT 1 FROM pylons WHERE node = ? AND submitted IS NOT NULL LIMIT 1").get(node) !== undefined,
    /** The node's pylons whose submitted job is a spawn, reading only those, however many pylons the node ever had. */
    pylonsSpawningOn: (node: NodeName): StoredPylon[] =>
      sql("SELECT * FROM pylons WHERE node = ? AND submitted IS NOT NULL AND json_extract(submitted, '$.job.kind') = 'spawn' ORDER BY id").all(node).map(pylonRow),
    /** The node's pylons, each with its thread as thread() reads it, in a few reads however many there are. */
    pylonsWithThreadsOn(node: NodeName): { pylon: StoredPylon; thread: Thread }[] {
      const threads = new Map(withSessions(sql("SELECT t.* FROM threads t JOIN pylons p ON p.thread = t.id WHERE p.node = ?").all(node)).map((t) => [t.id, t]));
      return pylonsOn(node).map((pylon) => ({ pylon, thread: threads.get(pylon.thread)! }));
    },
    /**
     * The node's pylons that are up or may come up, each with its thread as thread() reads it: those of its open
     * threads, of the archived threads a feature reads now, and the ones among `ids`, such as those the node reports.
     * Reads only those, however many pylons the node ever had.
     */
    pylonsWithThreadsAmong(node: NodeName, ids: readonly PylonId[]): { pylon: StoredPylon; thread: Thread }[] {
      const among = `p.node = $node AND (t.status NOT IN ('deleted', 'archived') OR t.id IN (SELECT value FROM json_each($reading)) OR p.id IN (SELECT value FROM json_each($ids)))`;
      const named = { $node: node, $reading: JSON.stringify(participants.flatMap((p) => p.reading?.() ?? [])), $ids: JSON.stringify(ids) };
      const threads = new Map(withSessions(sql(`SELECT t.* FROM threads t JOIN pylons p ON p.thread = t.id WHERE ${among}`).all(named)).map((t) => [t.id, t]));
      return sql(`SELECT p.* FROM pylons p JOIN threads t ON t.id = p.thread WHERE ${among} ORDER BY p.id`).all(named).map((r) => { const pylon = pylonRow(r); return { pylon, thread: threads.get(pylon.thread)! }; });
    },
    /**
     * The node's pylon of each thread a participant holds up now (`awaitedUntil`), with its thread as thread() reads it,
     * reading only those threads. Only an open thread's pylon is up for a hold to keep.
     */
    pylonsWithHeldThreadsOn(node: NodeName): { pylon: StoredPylon; thread: Thread }[] {
      const open = sql("SELECT t.* FROM threads t CROSS JOIN pylons p ON p.thread = t.id WHERE t.status IN ('active', 'idle') AND p.node = ?").all(node);
      const now = clock();
      const ids = open.map((r) => r.id as ThreadId);
      const held = new Set([...participants.flatMap((p) => [...p.awaited?.(ids) ?? []]), ...claude.resumeHolds(ids)].flatMap(([id, hold]) => hold.until > now ? [id] : []));
      return withSessions(open.filter((r) => held.has(r.id as ThreadId))).flatMap((thread) => thread.awaitedUntil === undefined ? [] : [{ pylon: pylon(thread.pylonId)!, thread }]);
    },
    pylonIdsToTick,
    /** Takes a whole PylonRecord, so the tick can save what it holds. The desired phase is dropped. */
    savePylon(saved: Omit<PylonRecord, "desired">) {
      transaction(() => {
        const previous = pylon(saved.pylonId);
        if (previous === undefined) throw new Error(`no pylon ${saved.pylonId} to save`);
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
    /**
     * Moves a failed pylon to another node and clears its failure as retryPylon does, with its thread's new placement and
     * setup, in one transaction. False when the pylon is not failed on `from`.
     */
    movePylon(pylonId: PylonId, from: NodeName, to: Pick<StoredPylon, "node" | "firstBoot" | "live" | "liveHash"> & { placement: Placement; setup: ThreadSetup }): boolean {
      return transaction(() => {
        const thread = threadOfPylon(pylonId);
        if (thread === undefined) return false;
        const moved = sql(`UPDATE pylons SET node = ?, first_boot = ?, live = ?, live_hash = ?, attempts = ${noAttemptsSql}, failed = NULL, retrying = 0
          WHERE id = ? AND node = ? AND failed IS NOT NULL`).run(to.node, JSON.stringify(to.firstBoot), JSON.stringify(to.live), to.liveHash, pylonId, from).changes === 1;
        if (!moved) return false;
        sql("UPDATE threads SET placement = ?, setup = ? WHERE id = ?").run(JSON.stringify(to.placement), JSON.stringify(to.setup), thread);
        updateAttention(thread);
        return true;
      });
    },
    /** Clears a failed pylon's verdict and attempts, and marks a human retry. False when the pylon has not failed. */
    retryPylon: (pylonId: PylonId): boolean => transaction(() => {
      const changed = sql(`UPDATE pylons SET failed = NULL, attempts = ${noAttemptsSql}, retrying = 1 WHERE id = ? AND failed IS NOT NULL`).run(pylonId).changes === 1;
      const thread = threadOfPylon(pylonId);
      if (thread !== undefined) updateAttention(thread);
      return changed;
    }),

    sessions,
    session(pylon: PylonId, id: string): Session | undefined {
      const row = sql("SELECT * FROM sessions WHERE pylon = ? AND id = ?").get(pylon, id) as Row | undefined;
      return row && sessionRow(row);
    },
    /**
     * Gives each of `services` that has no preview yet the lowest port in `range` that no pylon on the pylon's node
     * holds and that the node's last observation does not route. A port the node routes without a row here is left
     * from records that were lost, so handing it out would publish two previews on one URL. A service keeps its port
     * until releasePreviews, so its URL survives pauses and restarts, and asking again changes nothing. Throws when
     * the range is used up, after allocating the services before it. `observation` is as for previews.
     */
    allocatePreviews(pylonId: PylonId, services: readonly string[], range: PortRange, observation?: NodeObservation | null) {
      const on = pylon(pylonId)?.node;
      if (on === undefined) throw new Error(`no pylon ${pylonId} to allocate previews for`);
      const last = observation === undefined ? node(on)!.observation : observation;
      const routed = (last?.previewRoutes ?? []).map((r) => r.httpsPort);
      const held = new Set(previews(pylonId, last).map((p) => p.service));
      for (const service of services) {
        if (held.has(service)) continue;
        const taken = new Set([...routed, ...(sql("SELECT https_port FROM previews WHERE node = ?").all(on) as Row[]).map((r) => r.https_port as number)]);
        let port = range.first;
        while (port <= range.last && taken.has(port)) port++;
        if (port > range.last) throw new Refusal("unavailable", `no https port is free for the preview of ${service}: pylons on ${on} hold or ${on} serves every port from ${range.first} to ${range.last}`);
        sql("INSERT INTO previews (pylon, node, service, https_port, ready) SELECT id, node, ?, ?, 0 FROM pylons WHERE id = ?").run(service, port, pylonId);
        held.add(service);
      }
    },
    /** Frees a deleted pylon's ports for other pylons on its node. */
    releasePreviews(pylonId: PylonId) { sql("DELETE FROM previews WHERE pylon = ?").run(pylonId); },
    /** Drops one service's preview, such as an unlinked port's, and frees its port. A service with none is left as it is. */
    releasePreview(pylonId: PylonId, service: string) { sql("DELETE FROM previews WHERE pylon = ? AND service = ?").run(pylonId, service); },
    previews,
    outputs(thread: ThreadId): Output[] {
      return [
        ...(sql("SELECT * FROM outputs WHERE thread = ? ORDER BY kind, ref").all(thread) as Row[]).map((r): Output => ({ thread, kind: r.kind as Output["kind"], ref: r.ref as string })),
        ...participants.flatMap((p) => p.outputs?.(thread) ?? []),
      ];
    },

    job(subject: Subject): JobStatus | undefined {
      const row = sql("SELECT status FROM jobs WHERE subject = ?").get(subject) as Row | undefined;
      return row && json<JobStatus>(row.status);
    },

    /** What a list row shows of each pylon and its thread, in one query that leaves the boot and live specs unread. */
    listedPylons(pylons: readonly PylonId[]): Map<PylonId, ListedPylon> {
      // A job's row stays as the probe last reported it, which is running for one the probe forgot, as in a restart. The
      // pylon's job is in flight only while it is the one the record says it submitted.
      return new Map(sql(`SELECT p.id, p.node, p.failed, j.status AS job, a.attention FROM pylons p
        LEFT JOIN jobs j ON j.subject = p.id AND j.job_id = json_extract(p.submitted, '$.jobId') LEFT JOIN thread_attention a ON a.thread = p.thread WHERE p.id IN (SELECT value FROM json_each(?))`)
        .all(JSON.stringify(pylons)).map((r) => [r.id as PylonId, {
          node: r.node as NodeName, failed: r.failed as string | null, job: jsonOrNull<JobStatus>(r.job), attention: (r.attention ?? null) as Attention,
        }]));
    },

    /**
     * Stores the node's new observation together with the writes ingest derived from it. One transaction,
     * because ingest diffs the next event against this observation: a crash between the two would lose the writes.
     * The observation is null when the event left it as it was.
     */
    ingested(observation: NodeObservation | null, writes: readonly RegistryWrite[]) {
      if (observation === null && writes.length === 0) return;
      transaction(() => {
        if (observation !== null) nodes.saveObservation(observation, clock());
        for (const write of writes) apply(write);
        // A stopped pylon runs no turn, and its sessions ended without the hook that says so. Every event lists each
        // stopped pylon of the node, so one query finds those whose thread still records a turn or a dialog's lease.
        const stopped = (observation?.pylons ?? []).flatMap((p) => p.phase === "stopped" ? [p.pylonId] : []);
        const unsettled = stopped.length === 0 ? [] : sql(`SELECT p.thread FROM pylons p WHERE p.id IN (SELECT value FROM json_each(?))
          AND (EXISTS (SELECT 1 FROM workers WHERE thread = p.thread AND ${turnUnended})
            OR EXISTS (SELECT 1 FROM session_activity a WHERE a.thread = p.thread AND (a.state = 'session.turn-started' OR (a.state = 'session.waiting' AND a.started_at IS NOT NULL))))`)
          .all(JSON.stringify(stopped)).map((r) => r.thread as ThreadId);
        for (const thread of unsettled) {
          pylonStopped(thread);
          if (sql("DELETE FROM session_activity WHERE thread = ? AND state = 'session.turn-started' RETURNING thread").all(thread).length > 0) updateAttention(thread);
          // A dialog that waited under such a turn keeps waiting, without the turn's lease, also once the pylon runs again.
          sql("UPDATE session_activity SET started_at = NULL WHERE thread = ? AND state = 'session.waiting' AND started_at IS NOT NULL").run(thread);
        }
      });
    },
    apply,
  };

  /** Folds one of ingest's writes into the records. Each is an upsert, so applying it twice changes nothing. */
  function apply(write: RegistryWrite) {
    switch (write.record) {
      case "node":
        nodes.saveNodeState(write.node, write.state, write.capacity);
        return;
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
      case "output": {
        const thread = threadOfPylon(write.pylonId);
        if (thread !== undefined) sql("INSERT INTO outputs (thread, kind, ref) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").run(thread, write.kind, write.ref);
        return;
      }
      case "activity": {
        const thread = threadOfPylon(write.pylonId);
        if (thread === undefined) return;
        if (write.human !== null) humanActivity(write.human, thread);
        if (write.agent !== null) agentActivity(write.agent, thread);
        return;
      }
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
  }
}
