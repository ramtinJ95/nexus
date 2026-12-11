/**
 * Reads what every thread's agents spent into the registry: the Nexus agent's calls from the harness, and the calls of
 * the agents in its pylon from their transcripts there. A turn's end reads the thread it ended in, a deleted one's too,
 * and a sweep reads every thread but the deleted ones, once at start and then every `sweepMs`, which catches what no
 * event announces, such as a pi session someone runs in a pylon's terminal. As with Claude's transcripts, a pylon is
 * read only while its node's last observation reports it running, so reading never wakes one, and a failed read keeps
 * what is recorded.
 */
import { readAgentUsage, agentLogs, sealAgentLogs, type FileCursor } from "./agent-usage.ts";
import type { WorkerHandoff } from "./thread-worker.ts";
import type { HarnessHost } from "./harness/host.ts";
import type { ConversationId } from "./harness/host.ts";
import type { NodeName, PylonId, ThreadId } from "../foundation/ids.ts";
import type { ProbeClient } from "../protocol/client.ts";
import { singleFlight, type SingleFlight } from "../util/single-flight.ts";
import type { EventKind } from "../contract/streams.ts";
import { runningProbe } from "./locator.ts";
import { logOnce } from "./log-once.ts";
import type { HarnessDefinitions } from "../protocol/harnesses.ts";
import type { Registry } from "./registry.ts";
import { workerDriverFor } from "./worker-driver.ts";

type UsageCounterRegistry = Pick<Registry, "threads" | "nodes" | "usage" | "harnesses">;

export interface UsageCounter {
  readonly everyMs: number;
  poll(): Promise<void>;
  /** Reads every thread but the deleted ones now. */
  sweep(): Promise<void>;
  /**
   * Reads every transcript of the thread's running pylon from its start, as the usage backfill does, and records each
   * read as a sweep would, adding what each recovered to the thread's backfill row with it, so a read cut short keeps
   * what it recorded. Returns the calls no read had counted and the tokens they added. Throws when the pylon is
   * not running, a read fails, or `signal` aborts it between reads. No other read of the pylon starts until it is done.
   * With `seal`, the transcripts are sealed first (sealAgentLogs), so the read is the last until the pylon pauses. `seal`
   * runs just before, once any read of the pylon before is done, and throws to read and seal nothing.
   */
  readWhole(id: ThreadId, signal?: AbortSignal, seal?: () => void): Promise<{ calls: number; tokens: number }>;
  close(): Promise<void>;
}

/** The events that end a turn: a pylon session's, which its transcripts record, and the Nexus agent's. */
const pylonKinds: readonly EventKind[] = ["session.turn-ended", "session.ended"];
const harnessKinds: readonly EventKind[] = ["thread.turn-ended"];
/** One read of a pylon takes about a megabyte of calls. One with more goes on in the read after it. */
const maxReadsPerPylon = 16;
/** A whole read stops past this many, roughly a gigabyte of calls. */
const maxWholeReads = 1_000;

/**
 * The file of a handed-off conversation that a read of its pylon counts the calls of: Claude Code's transcript where
 * handoff.ts placed it, and Pi's session file at its path under Pi's store, whose `agent/sessions` folder is `logs.pi`.
 * Undefined for a harness whose files no read counts.
 */
function importedFile(handoff: WorkerHandoff, logs: typeof agentLogs, known: HarnessDefinitions): string | undefined {
  return handoff.conversation === undefined ? undefined : workerDriverFor(handoff.conversation.harness, known).importedUsageFile(handoff, logs);
}

export function usageCounter(options: {
  registry: UsageCounterRegistry;
  probes: ReadonlyMap<NodeName, Pick<ProbeClient, "stream">>;
  harness: Pick<HarnessHost, "usage">;
  sweepMs?: number;
  logs?: typeof agentLogs;
  log?: (message: string) => void;
}): UsageCounter {
  const { registry, probes, harness, sweepMs = 600_000, logs = agentLogs, log = (message) => console.error(message) } = options;
  let closed = false;
  const reads = new Map<string, SingleFlight>();
  const failures = logOnce(log);
  const held = new Map<string, Promise<unknown>>();

  /** Runs `read` once at a time per key, and logs a failure once until the key reads again. */
  function once(key: string, read: () => Promise<void>): Promise<void> {
    let flight = reads.get(key);
    if (flight === undefined) {
      reads.set(key, flight = singleFlight(async () => {
        try {
          await read();
          failures.ok(key);
        } catch (err) {
          failures.failed(key, `${key}: reading token usage failed, so the counts keep what was read before: ${(err as Error).message}`);
        }
      }, () => closed || held.has(key)));
    }
    return flight.rerun();
  }

  const readHarness = (id: ThreadId) => once(`${id}/harness`, async () => {
    const t = registry.threads.thread(id);
    const agent = t === undefined ? undefined : registry.threads.agent(t);
    if (agent?.kind !== "harness") return;
    const conversation = agent.conversationId;
    const after = registry.usage.usageCursor("harness", conversation)?.position ?? null;
    const { calls, last } = await harness.usage(Number(conversation) as ConversationId, after);
    if (last !== null && last !== after) registry.usage.recordUsage(id, calls, [{ source: "harness", key: conversation, position: last, before: "" }]);
  });

  async function readOn(id: ThreadId, cursors: (pylon: PylonId) => ReadonlyMap<string, FileCursor>, backfill = false) {
    const t = registry.threads.thread(id);
    if (t === undefined || t.status === "deleted") return null;
    const probe = runningProbe(registry, probes, t, "usage");
    if (probe === null) return null;
    const read = await readAgentUsage((argv) => probe.stream(t.pylonId, argv), cursors(t.pylonId), logs);
    const added = registry.usage.recordUsage(id, read.calls, [...read.offsets].map(([key, [position, before]]) => ({ source: t.pylonId, key, position, before })), backfill);
    return { ...added, offsets: read.offsets, more: read.more };
  }

  /**
   * Where every read of a handed-off thread's pylon starts in the file its seed wrote: after the bytes that came from
   * the other machine, whose model calls were made and counted there, not here.
   */
  function imported(id: ThreadId): [string, FileCursor][] {
    const handoff = registry.threads.worker(id)?.handoff;
    if (handoff === undefined || handoff.seeded === null) return [];
    const file = importedFile(handoff, logs, registry.harnesses);
    return file === undefined ? [] : [[file, [handoff.seeded.offset, handoff.seeded.before]]];
  }
  const recorded = (id: ThreadId) => (pylon: PylonId) => new Map([...imported(id), ...[...registry.usage.usageCursors(pylon)].map(([path, c]): [string, FileCursor] => [path, [c.position, c.before]])]);
  const readPylon = (id: ThreadId) => once(`${id}/pylon`, async () => {
    // A seed in progress puts the transcript in place a moment before its start is recorded, and no agent runs until then.
    if (registry.threads.worker(id)?.state === "seeding") return;
    for (let n = 0; n < maxReadsPerPylon && !closed; n++) {
      if ((await readOn(id, recorded(id)))?.more !== true) return;
    }
  });

  async function sealing(id: ThreadId, seal: () => void) {
    const t = registry.threads.thread(id);
    const probe = t === undefined ? null : runningProbe(registry, probes, t, "usage");
    if (probe === null) throw new Error("its pylon is not running");
    seal();
    await sealAgentLogs((argv) => probe.stream(t!.pylonId, argv), logs);
  }

  function readWhole(id: ThreadId, signal?: AbortSignal, seal?: () => void) {
    const key = `${id}/pylon`;
    if (held.has(key)) return Promise.reject(new Error(`${id}'s pylon is already being read whole`));
    const whole = (async () => {
      await reads.get(key)?.settled();
      if (seal !== undefined) await sealing(id, seal);
      let cursors = new Map<string, FileCursor>(imported(id));
      const added = { calls: 0, tokens: 0 };
      for (let n = 0; n < maxWholeReads; n++) {
        signal?.throwIfAborted();
        if (closed) throw new Error("the control plane is stopping");
        const read = await readOn(id, () => cursors, true);
        if (read === null) throw new Error("its pylon is not running");
        added.calls += read.calls;
        added.tokens += read.tokens;
        if (!read.more) return added;
        cursors = new Map([...cursors, ...read.offsets]);
      }
      throw new Error(`its transcripts were not read to their end in ${maxWholeReads} reads`);
    })().finally(() => { held.delete(key); });
    held.set(key, whole);
    return whole;
  }

  async function sweep() {
    const swept = registry.threads.storedThreads({ status: ["active", "idle", "archived"] }).map((t) => t.id);
    await Promise.all(swept.flatMap((id) => [readHarness(id), readPylon(id)]));
    const keys = new Set(swept.flatMap((id) => [`${id}/harness`, `${id}/pylon`]));
    for (const [key, flight] of reads) {
      if (keys.has(key) || held.has(key) || flight.busy()) continue;
      reads.delete(key);
      failures.ok(key);
    }
  }

  // From the newest event, as services.start()'s initial poll reads what came before.
  const stopFollowing = registry.threads.followEvents([...pylonKinds, ...harnessKinds], (events) => {
    for (const e of events) {
      if (e.thread === null) continue;
      void (pylonKinds.includes(e.kind) ? readPylon : readHarness)(e.thread as ThreadId);
    }
  });

  return {
    everyMs: sweepMs,
    poll: sweep,
    sweep,
    readWhole,
    async close() {
      closed = true;
      stopFollowing();
      await Promise.allSettled([...held.values(), ...[...reads.values()].map((r) => r.settled())]);
    },
  };
}
