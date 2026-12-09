/**
 * The launch of a Claude worker thread's session, moved along before each tick of its pylon through the worker's
 * states (claude-worker.ts).
 *
 * A launch waits up to 40 seconds on the probe, and longer across a probe restart, so it runs beside the node's pass,
 * one per thread. The pass skips the pylon's tick while its launch runs, and the launch wakes the node when it ends.
 *
 * A launch is fenced under its session before it is sent, so a launch sent again, after a lost probe or a control
 * plane restart, names the same session and the probe finishes that one instead of submitting the task twice.
 */
import { randomUUID } from "node:crypto";
import type { PylonId, ThreadId } from "../foundation/ids.ts";
import type { NodeObservation } from "../protocol/observations.ts";
import type { CommandResult, PylonCommand } from "../protocol/commands.ts";
import type { ProbeError } from "../protocol/http.ts";
import type { ProbeClient } from "../protocol/client.ts";
import { defaultClaudeModel } from "../protocol/models.ts";
import { withBuiltIns, type HarnessId } from "../protocol/harnesses.ts";
import { listsRunning } from "./locator.ts";
import type { Registry } from "./registry.ts";
import { clockSkewMs, type ClaudeWorker } from "./claude-worker.ts";
import type { Thread } from "./thread-store.ts";

type ClaudeLaunchRegistry = Pick<Registry, "threads">;

/**
 * The driver that reaches the thread's worker of `harness`, from the definitions its pylon's boot carried. `terminal`
 * launches it with a prompted open-session, and `acp` with a send of its first prompt, which starts its bridge.
 */
export function workerDriver(registry: ClaudeLaunchRegistry, t: Pick<Thread, "pylonId">, harness: HarnessId): "terminal" | "acp" {
  const driver = withBuiltIns(registry.threads.pylon(t.pylonId)?.boot.harnesses)[harness]?.worker?.driver;
  if (driver === undefined) throw new Error(`${t.pylonId} has no definition of a ${harness} worker`);
  return driver;
}

/** A worker command that names no harness is Claude Code's (protocol/commands.ts), so a Claude worker's commands leave it out. */
export const harnessField = (harness: HarnessId): { harness?: HarnessId } => harness === "claude-code" ? {} : { harness };

/** The node's probe and its observe link. */
export interface LaunchLink {
  readonly probe: Pick<ProbeClient, "command">;
  /** Settles true at the link's next snapshot, and false after `waitMs` without one or at shutdown. */
  snapshot(waitMs: number): Promise<boolean>;
  /** Asks for a pass of the node. */
  wake(): void;
}

export function claudeLaunch(options: { registry: ClaudeLaunchRegistry; log: (message: string) => void; retryMs: number; shutdown: AbortSignal }): {
  /**
   * Moves the thread's Claude launch along before its pylon's tick, and starts it beside the pass when it is due.
   * "skip" means this pass does not tick the pylon, because its launch runs.
   */
  step(thread: Thread, pylonId: PylonId, observation: NodeObservation | null, link: LaunchLink): "tick" | "skip";
  /** Settles once no launch runs. */
  settled(): Promise<void>;
} {
  const { registry, log, retryMs: claudeLaunchRetryMs, shutdown } = options;
  const running = new Map<ThreadId, Promise<void>>();

  function step(thread: Thread, pylonId: PylonId, nodeObservation: NodeObservation | null, link: LaunchLink): "tick" | "skip" {
    // Its worker stays starting until the launch ends, which the checks below would read as a launch cut off.
    if (running.has(thread.id)) return "skip";
    const worker = registry.threads.claudeWorker(thread.id);
    const listed = listsRunning(registry, nodeObservation, pylonId, "work");
    // A launch this process did not finish, as one a control plane restart cut off, goes again under the session it
    // recorded. It fails without one, and for a deleted thread, whose pylon does not run again.
    if (worker?.state === "starting" && nodeObservation !== null && (worker.session === null || thread.status === "deleted")) {
      registry.threads.moveClaudeWorker(thread.id, { to: "failed", message: "Claude launch was interrupted; attach to check before starting another session" });
    } else if ((worker?.state === "pending" || worker?.state === "starting") && thread.status === "active" && listed) {
      // A handoff's seed wrote its transcript under the session picked at its start, which is the one to resume.
      const session = worker.state === "starting" ? worker.session! : worker.handoff?.session ?? randomUUID();
      registry.threads.moveClaudeWorker(thread.id, { to: "starting", session });
      running.set(thread.id, send(thread, worker, session, pylonId, link).finally(() => {
        running.delete(thread.id);
        link.wake();
      }));
      return "skip";
    }
    return "tick";
  }

  async function send(thread: Thread, worker: ClaudeWorker, session: string, pylonId: PylonId, link: LaunchLink): Promise<void> {
    // A launch a shutdown cut off has not failed.
    const unfinished = (to: "stalled" | "failed", why: string) =>
      !shutdown.aborted && registry.threads.moveClaudeWorker(thread.id, { to, message: `Claude launch did not complete; attach to check before starting another session: ${why}` });
    // A minute before it is sent, so the turn's own hook, stamped by the pylon's clock, comes after it and replaces it.
    const sent = Date.now() - clockSkewMs;
    try {
      // A send names its request after the session, so one sent again sends nothing more.
      const result = await launchClaude(link, pylonId, workerDriver(registry, thread, worker.harness) === "acp"
        ? {
          kind: "send-worker", harness: worker.harness, session, text: worker.prompt, requestId: `launch:${session}`, ...worker.model === null ? {} : { model: worker.model },
          // The agent's session its seed placed, which the bridge's first start loads.
          ...worker.handoff?.conversation === undefined ? {} : { load: worker.handoff.conversation.session },
        }
        : {
          kind: "open-session", harness: "claude-code", title: thread.title.slice(0, 80), resume: session, prompt: worker.prompt, model: worker.model ?? defaultClaudeModel,
          ...worker.handoff?.conversation === undefined ? {} : { history: "imported" as const },
        });
      const stalled = result.kind === "open-session" ? result.stalled : undefined;
      if (stalled === undefined) registry.threads.moveClaudeWorker(thread.id, { to: "started", at: sent });
      else unfinished("stalled", stalled);
    } catch (err) {
      if (unfinished("failed", (err as Error).message)) log(`${pylonId}: the Claude launch failed: ${(err as Error).message}`);
    }
  }

  /**
   * Sends a worker's launch, and sends it again, under the same session ID, each time the probe connection is
   * lost before it answers, as when a deploy restarts the probe. It waits for a snapshot from after the loss, so the
   * probe that answers it is one that came back. Sending it again is safe: for Claude Code the probe reads from the
   * pylon how far the launch got (sessions.ts openSession), and an ACP worker's first send carries a request ID the
   * probe sends once.
   */
  async function launchClaude(link: LaunchLink, pylonId: PylonId, command: PylonCommand): Promise<CommandResult> {
    const until = Date.now() + claudeLaunchRetryMs;
    for (;;) {
      try {
        return await link.probe.command(pylonId, command);
      } catch (err) {
        if ((err as Partial<ProbeError>).code !== "unreachable") throw err;
        if (!await link.snapshot(until - Date.now())) throw new Error(`${(err as Error).message}, and the probe did not come back within ${claudeLaunchRetryMs / 1000} seconds`);
        log(`${pylonId}: the Claude launch lost its probe (${(err as Error).message}). Sending it again`);
      }
    }
  }

  return { step, settled: async () => { await Promise.all(running.values()); } };
}
