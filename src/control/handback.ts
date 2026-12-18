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
import { keyedSerialQueue } from "../util/single-flight.ts";
import { shellQuote } from "../foundation/shell.ts";

type Fenced = Extract<ThreadWorker, { state: "handing-back" }>;

/**
 * A script, run as root, that kills every process but itself that runs the session or that it started, and prints how
 * many: each whose command line has `id`, the session's ID, as an argument, as its agent's does, or whose environment
 * holds exactly `mark`, the session's `NAME=VALUE`, as each process the agent started does. A shell the session ran in
 * the background, as `nohup cmd &` does, is in a session of its own, so closing the session's terminal leaves it
 * running. It reads the pylon as it is, where the registry's sessions are as of the last snapshot. Both values are in
 * the script's text, never an argument of its own, so it and sudo never match. A process whose command line is empty
 * has no memory of its own to run anything in, as a kernel thread or one that exited has not. Any other process it
 * cannot read or kill while it still runs, or a pylon without `tr`, makes it exit 3, since it cannot say the session
 * is gone.
 */
const sweep = (id: string, mark: string) => [
  `id=${shellQuote(id)} mark=${shellQuote(mark)} n=0 unknown=`,
  'command -v tr >/dev/null || { echo "no tr to read processes with"; exit 3; }',
  'has() { while IFS= read -r line; do [ "$line" = "$1" ] && return 0; done; return 1; }',
  "for d in /proc/[0-9]*; do",
  '  p=${d#/proc/}; [ "$p" = "$$" ] && continue',
  '  if ! c=$(tr "\\0" "\\n" < "$d/cmdline" 2>/dev/null); then [ -d "$d" ] && unknown="$unknown $p"; continue; fi',
  '  [ -n "$c" ] || continue',
  '  if ! e=$(tr "\\0" "\\n" < "$d/environ" 2>/dev/null); then [ -d "$d" ] && unknown="$unknown $p"; continue; fi',
  '  printf "%s\\n" "$c" | has "$id" || { [ -n "$mark" ] && printf "%s\\n" "$e" | has "$mark"; } || continue',
  '  if kill -KILL "$p" 2>/dev/null; then n=$((n + 1)); elif [ -d "$d" ]; then unknown="$unknown $p"; fi',
  "done",
  '[ -z "$unknown" ] || { echo "could not read or kill:$unknown"; exit 3; }',
  'echo "$n"',
].join("\n");

/** One begin, cancel or expiry of a thread at a time, across every caller of the registry, so no relaunch lands behind a later fence. */
const turns = new WeakMap<Registry, ReturnType<typeof keyedSerialQueue<ThreadId>>>();

export type WorkerHandback = ReturnType<typeof workerHandback>;

export function workerHandback({ registry, probes, wake, log }: {
  registry: Registry; probes: ReadonlyMap<NodeName, Pick<ProbeClient, "command">>; wake(node: NodeName): void; log: Log;
}) {
  const queue = turns.get(registry) ?? keyedSerialQueue<ThreadId>();
  turns.set(registry, queue);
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
    // A wake submitted before the fence may bring the session back once it takes the session's lock, as late as after
    // the sweep, so a stop that began while one was on its way says nothing. The spawns planned while fenced relaunch
    // nothing.
    const submitted = registry.threads.pylon(t.pylonId)?.submitted?.job;
    const relaunching = submitted?.kind === "spawn" && submitted.relaunch !== false;
    try {
      for (const requestId of registry.threads.sendingMessages(t.id)) await settleSending(registry, t.id, worker.session, requestId, ask);
      await ask(driver.interruptCommand(worker.session));
      const running = runs(t, worker);
      for (const s of running) await ask({ kind: "close-session", terminal: s.terminal, session: { harness: s.harness, harnessSessionId: s.harnessSessionId, title: s.title } });
      const env = withBuiltIns(registry.threads.pylon(t.pylonId)?.boot.harnesses)[worker.harness]?.session?.sessionEnv;
      const killed = swept(await ask({ kind: "exec", argv: ["sudo", "-n", "sh", "-c", sweep(worker.session, env === undefined ? "" : `${env}=${worker.session}`)], cwd: "/", timeoutMs: 15_000 }));
      return !relaunching && running.length === 0 && killed === 0;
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
   * Opens a terminal that resumes the session of the worker whose fence lifted. One whose pylon does not run has none
   * to open: its next message starts its session again.
   */
  async function relaunch(id: ThreadId): Promise<void> {
    const t = registry.threads.thread(id);
    const worker = registry.threads.worker(id);
    if (t === undefined || !isOpenStatus(t.status) || worker?.session == null) return;
    const driver = threadWorkerDriver(registry, t, worker.harness);
    const probe = runningProbe(registry, probes, t, "work");
    if (probe === null) return;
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
    return { thread: t.id, stopped: worker === undefined || runs(t, worker).length === 0, until: at, fence: null };
  };

  return {
    /**
     * Sets or renews the fence of the thread's worker, which the person's waiting on it keeps up, and pushes the stop of
     * its session on. Given `fence`, it only renews that fence, and refuses once it lifted.
     */
    begin: (t: Thread, fence?: string): Promise<HandbackFence> => queue.run(t.id, async () => {
      // A begin that waited behind an end finds its thread archived.
      const status = registry.threads.thread(t.id)?.status;
      if (status === undefined || !isOpenStatus(status)) throw new Refusal("conflict", `thread ${t.id} is ${status ?? "gone"}, so its work cannot be handed back`);
      const worker = registry.threads.worker(t.id);
      const driver = worker === undefined ? undefined : threadWorkerDriver(registry, t, worker.harness);
      if (driver?.kind === "acp") throw new Refusal("conflict", `thread ${t.id}'s ${driver.shortName} worker runs behind the ACP bridge, whose cancel does not stop the prompts it queued, so a handback cannot stop it yet`);
      if (fence !== undefined && worker?.handback?.fence !== fence) throw new Refusal("conflict", `the handback fence of thread ${t.id}'s worker this begin renews was lifted, so it sets no other`);
      const until = registry.now() + fenceMs;
      if (!registry.threads.fenceWorker(t.id, until)) throw new Refusal("conflict", unfenceable(t, registry.threads.worker(t.id)!));
      registry.threads.recordActivity(t.id, { human: registry.now() });
      wake(registry.threads.pylon(t.pylonId)!.node);
      const fenced = registry.threads.worker(t.id) as Fenced;
      return { thread: t.id, stopped: await stop(t, fenced), until, fence: fenced.handback.fence };
    }),
    /**
     * Archives the thread whose work landed `to` a person's checkout while `fence` held, with the fence's ID, and lifts
     * the fence. A thread its end archived already is left as it is. An end of any other fence is refused, as the work
     * it landed may not be the thread's.
     */
    end: (t: Thread, to: Handoff["from"], fence: string): Promise<HandbackFence> => queue.run(t.id, async () => {
      const at = registry.now();
      if (registry.threads.handBack(t.id, { kind: "notice", at, tone: "info", text: `Handed back to ${to.host}:${to.path}` }, fence)) wake(registry.threads.pylon(t.pylonId)!.node);
      else {
        const now = registry.threads.thread(t.id);
        if (now?.status === "archived" && now.handback !== fence) throw new Refusal("conflict", `thread ${t.id} was archived, and not by this handback's end, so it cannot end`);
        if (now?.status !== "archived") {
          throw new Refusal("conflict", registry.threads.worker(t.id)?.state === "handing-back"
            ? `the fence of thread ${t.id}'s worker this handback held was lifted, and another was set since, so this handback cannot end. Run it again`
            : `thread ${t.id}'s worker is not handing back, so no handback of it can end. Begin one first`);
        }
      }
      return lifted(t, at);
    }),
    /** Lifts the fence, or only `fence` when given, and the worker's session comes back. A worker not fenced so is left as it is. */
    cancel: (t: Thread, fence?: string): Promise<HandbackFence> => queue.run(t.id, async () => {
      const at = registry.now();
      if ((fence === undefined || registry.threads.worker(t.id)?.handback?.fence === fence) && registry.threads.liftFence(t.id)) await relaunch(t.id);
      return lifted(t, at);
    }),
    /** Lifts each fence whose end passed, as a cancel does. */
    async expire(): Promise<void> {
      for (const id of registry.threads.fencesEndedBy(registry.now())) {
        await queue.run(id, async () => { if (registry.threads.liftEndedFence(id, registry.now())) await relaunch(id); });
      }
    },
  };
}
