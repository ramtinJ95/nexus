/**
 * Agent activity per thread, from each conversation's `pi.live` document. The control plane writes each change
 * of a thread's facts into its registry row, where the planner and the dashboard read them.
 */
import type { Context } from "@earendil-works/chord/context";
import { LiveDoc, type ConversationId, type DocumentObserver, type DocumentWatch, type LiveState, type TaskId } from "@earendil-works/pi-durable";
import type { ActivityFacts } from "../../contract/threads.ts";

export type AgentFacts = Pick<ActivityFacts, "agentTurnRunning" | "lastAgentActivityAt">;

export interface HarnessActivity {
  facts(threadId: string): AgentFacts;
  /** The task of the thread's last run when the restart limit ended it, until a later run starts. A retry continues that run. */
  parked(threadId: string): readonly TaskId[];
}

interface ThreadActivity {
  threadId: string;
  watch: DocumentWatch<LiveState>;
  running: boolean;
  /** 0 until the first change this process sees. */
  lastActivityAt: number;
  parked: readonly TaskId[];
  /** What the registry holds for agentTurnRunning, from the caller or the last onChange. */
  reported: boolean;
  /** Whether the last onParked said the thread is parked. Unset until the first, so that one always goes out. */
  reportedParked?: boolean;
}

export interface ActivityTracker extends HarnessActivity {
  /** `recorded` is the agentTurnRunning the registry holds for the thread. A different value is reported at once. */
  track(observer: DocumentObserver, threadId: string, conversationId: ConversationId, recorded: boolean, context: Context): Promise<void>;
  untrack(threadId: string): Promise<void>;
  close(): Promise<void>;
}

export interface ActivityOptions {
  /**
   * Called when a thread's agentTurnRunning changes. A running turn keeps its pylon awake whatever the time, so
   * the time of its end is the only lastAgentActivityAt the planner needs, and no other change is reported.
   */
  onChange(threadId: string, facts: AgentFacts): void;
  now?: () => number;
  onReply?(threadId: string, at: number): void;
  onParked?(threadId: string, parked: boolean): void;
}

/** pi-durable keeps `runFailure` when a run starts in the commit that ended the failed one, so only a failure with no `run` is parked. */
const parkedOf = (live: Readonly<LiveState>): TaskId[] => live.run === undefined && live.runFailure?.reason === "restart_limit" ? [live.runFailure.taskId] : [];

export function trackActivity(options: ActivityOptions): ActivityTracker {
  const now = options.now ?? Date.now;
  const threads = new Map<string, ThreadActivity>();
  const thread = (threadId: string) => {
    const a = threads.get(threadId);
    if (a === undefined) throw new Error(`the harness tracks no thread ${threadId}`);
    return a;
  };
  const factsOf = (a: ThreadActivity): AgentFacts => ({ agentTurnRunning: a.running, lastAgentActivityAt: a.lastActivityAt });
  function report(a: ThreadActivity) {
    const facts = factsOf(a);
    const parked = a.parked.length > 0;
    if (parked !== a.reportedParked) {
      a.reportedParked = parked;
      options.onParked?.(a.threadId, parked);
    }
    if (facts.agentTurnRunning === a.reported) return;
    a.reported = facts.agentTurnRunning;
    options.onChange(a.threadId, facts);
  }
  return {
    facts: (threadId) => factsOf(thread(threadId)),
    parked: (threadId) => [...thread(threadId).parked],
    async track(observer, threadId, conversationId, recorded, context) {
      const watch = await observer.watchDoc(LiveDoc, conversationId, context);
      if (watch === undefined) throw new Error(`conversation ${conversationId} of thread ${threadId} has no ${LiveDoc.definition.kind} document`);
      const running = watch.value.run !== undefined;
      // A turn that changed while no process watched changed at some time up to now. Now keeps its idle grace.
      const a: ThreadActivity = { threadId, watch, running, lastActivityAt: running === recorded ? 0 : now(), parked: parkedOf(watch.value), reported: recorded };
      threads.set(threadId, a);
      // A run the restart limit ended gave no answer, so nothing that waits on a reply may act on it.
      if (recorded && !running && a.parked.length === 0) options.onReply?.(threadId, now());
      report(a);
      watch.start(async (call) => {
        // pi-durable never sends a `failed` call: its failures end the watch.
        if (call.kind === "failed") throw call.error;
        const live = call.value;
        a.parked = parkedOf(live);
        if (a.running && live.run === undefined && a.parked.length === 0) options.onReply?.(threadId, now());
        a.running = live.run !== undefined;
        a.lastActivityAt = now();
        report(a);
      });
    },
    async untrack(threadId) {
      const a = thread(threadId);
      threads.delete(threadId);
      await a.watch.stop();
    },
    async close() {
      await Promise.all([...threads.values()].map((a) => a.watch.stop()));
    },
  };
}
