/**
 * The control plane's side of a handback (contract/handback.ts): the fence of a thread's worker, the stop of its
 * session behind it, and the fence's end, which archives the thread, or its lift, which brings the session back.
 */
import type { NodeName, ThreadId } from "../foundation/ids.ts";
import type { ProbeClient } from "../protocol/client.ts";
import type { CommandResult, PylonCommand } from "../protocol/commands.ts";
import { withBuiltIns } from "../protocol/harnesses.ts";
import { fenceMs, type HandbackFence } from "../contract/handback.ts";
import type { Handoff } from "../contract/handoff.ts";
import type { Session, Thread } from "../contract/threads.ts";
import { settleSending } from "./inbox.ts";
import { runningProbe } from "./locator.ts";
import type { Log } from "./log-once.ts";
import { isOpenStatus } from "./reconcile.ts";
import { Refusal } from "./refusal.ts";
import type { Registry } from "./registry.ts";
import type { ThreadWorker } from "./thread-worker.ts";
import { threadWorkerDriver } from "./worker-driver.ts";

type Fenced = Extract<ThreadWorker, { state: "handing-back" }>;

/**
 * Kills every process but itself whose environment holds exactly `$1`, the session's `NAME=VALUE`, and prints how many.
 * A shell the session ran in the background, as `nohup cmd &` does, is in a session of its own, so closing the
 * session's terminal leaves it running.
 */
const sweep = [
  "exec 2>/dev/null; n=0",
  "for f in /proc/[0-9]*/environ; do",
  "  p=${f#/proc/}; p=${p%/environ}",
  '  [ "$p" = "$$" ] && continue',
  '  tr "\\0" "\\n" < "$f" | grep -qxF -- "$1" && kill -KILL "$p" && n=$((n + 1))',
  "done",
  'echo "$n"',
].join("\n");

export type WorkerHandback = ReturnType<typeof workerHandback>;

export function workerHandback({ registry, probes, wake, log }: {
  registry: Registry; probes: ReadonlyMap<NodeName, Pick<ProbeClient, "command">>; wake(node: NodeName): void; log: Log;
}) {
  const runs = (t: Thread, worker: Pick<ThreadWorker, "harness" | "session">) => registry.threads.sessions(t.pylonId)
    .filter((s): s is Extract<Session, { state: "running" }> => s.state === "running" && s.harness === worker.harness && s.harnessSessionId === worker.session);

  function unfenceable(t: Thread, worker: ThreadWorker): string {
    switch (worker.state) {
      case "seeding": return `thread ${t.id}'s worker waits for its handoff's seed, so it has no work to hand back yet`;
      case "pending": case "starting": return `thread ${t.id}'s worker has not launched yet, so it has no work to hand back yet`;
      default: return `thread ${t.id}'s worker has no session to hand back`;
    }
  }

  /**
   * Settles each message still on its way to the session, interrupts the turn, closes each terminal that runs the
   * session, and kills each process the session left. Answers whether it found none of them, so each begin pushes the
   * stop on until nothing of the session is left. It runs only while the pylon runs, which is the only time it can say.
   */
  async function stop(t: Thread, worker: Fenced): Promise<boolean> {
    const probe = runningProbe(registry, probes, t, "work");
    if (probe === null) return false;
    const ask = (command: PylonCommand) => probe.command(t.pylonId, command);
    const driver = threadWorkerDriver(registry, t, worker.harness);
    try {
      for (const requestId of registry.threads.sendingMessages(t.id)) await settleSending(registry, t.id, worker.session, requestId, ask);
      await ask(driver.interruptCommand(worker.session));
      const running = runs(t, worker);
      for (const s of running) await ask({ kind: "close-session", terminal: s.terminal, session: { harness: s.harness, harnessSessionId: s.harnessSessionId, title: s.title } });
      // An ACP worker's session runs in its agent's process, which the interrupt stops.
      const env = driver.kind === "terminal" ? withBuiltIns(registry.threads.pylon(t.pylonId)?.boot.harnesses)[worker.harness]?.session?.sessionEnv : undefined;
      const killed = env === undefined ? 0 : swept(await ask({ kind: "exec", argv: ["sh", "-c", sweep, "sweep", `${env}=${worker.session}`], cwd: "/", timeoutMs: 15_000 }));
      return running.length === 0 && killed === 0;
    } catch (err) {
      log(`${t.id}: stopping its worker for a handback failed: ${(err as Error).message}`);
      return false;
    }
  }

  function swept(result: CommandResult): number {
    const { exitCode, output } = result as Extract<CommandResult, { kind: "exec" }>;
    if (exitCode !== 0 || !/^\d+\n?$/.test(output)) throw new Error(`its sweep of the session's processes exited ${exitCode}: ${output.trim()}`);
    return Number(output);
  }

  /**
   * Opens a terminal that resumes the session of the worker whose fence lifted. A worker reached by ACP, or one whose
   * pylon does not run, has none to open: its next message starts its session again.
   */
  async function relaunch(id: ThreadId): Promise<void> {
    const t = registry.threads.thread(id);
    const worker = registry.threads.worker(id);
    if (t === undefined || !isOpenStatus(t.status) || worker?.session == null) return;
    const driver = threadWorkerDriver(registry, t, worker.harness);
    const probe = runningProbe(registry, probes, t, "work");
    if (driver.kind !== "terminal" || probe === null) return;
    const model = driver.modelFor(worker.model);
    try {
      await probe.command(t.pylonId, { kind: "open-session", harness: worker.harness, title: t.title.slice(0, 80), resume: worker.session, ...model === null ? {} : { model } });
    } catch (err) {
      log(`${t.id}: reopening its worker's session after its handback's fence lifted failed: ${(err as Error).message}`);
    }
  }

  /** What an end or a cancel answers: the fence lifted `at`, and whether the last snapshot lists no terminal running the session. */
  const lifted = (t: Thread, at: number): HandbackFence => {
    const worker = registry.threads.worker(t.id);
    return { thread: t.id, stopped: worker === undefined || runs(t, worker).length === 0, until: at };
  };

  return {
    /** Sets or renews the fence of the thread's worker, which the person's waiting on it keeps up, and pushes the stop of its session on. */
    async begin(t: Thread): Promise<HandbackFence> {
      const until = registry.now() + fenceMs;
      if (!registry.threads.fenceWorker(t.id, until)) throw new Refusal("conflict", unfenceable(t, registry.threads.worker(t.id)!));
      registry.threads.recordActivity(t.id, { human: registry.now() });
      wake(registry.threads.pylon(t.pylonId)!.node);
      return { thread: t.id, stopped: await stop(t, registry.threads.worker(t.id) as Fenced), until };
    },
    /** Archives the thread whose work landed `to` a person's checkout, and lifts the fence. A thread it archived already is left as it is. */
    end(t: Thread, to: Handoff["from"]): HandbackFence {
      const at = registry.now();
      if (registry.threads.handBack(t.id, { kind: "notice", at, tone: "info", text: `Handed back to ${to.host}:${to.path}` })) wake(registry.threads.pylon(t.pylonId)!.node);
      else if (t.status !== "archived") throw new Refusal("conflict", `thread ${t.id}'s worker is not handing back, so no handback of it can end. Begin one first`);
      return lifted(t, at);
    },
    /** Lifts the fence, and the worker's session comes back. A worker not fenced is left as it is. */
    async cancel(t: Thread): Promise<HandbackFence> {
      const at = registry.now();
      if (registry.threads.liftFence(t.id)) await relaunch(t.id);
      return lifted(t, at);
    },
    /** Lifts each fence whose end passed, as a cancel does. */
    async expire(): Promise<void> {
      for (const id of registry.threads.liftEndedFences(registry.now())) await relaunch(id);
    },
  };
}
