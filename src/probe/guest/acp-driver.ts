/**
 * The `acp` WorkerDriver: a worker whose agent speaks the Agent Client Protocol, reached through the pylon's bridge
 * (images/pylon/nexus-acp-bridge.mjs). A send writes its text to a file and runs the bridge's `send`, which starts the
 * session's bridge when none serves it. An interrupt runs the bridge's `cancel`, which sends `session/cancel`. The
 * bridge, not the probe, holds a send that arrives during a turn, and writes the worker's entries.
 */
import { randomUUID } from "node:crypto";
import type { Guest } from "../../backends/backend.ts";
import type { CommandResult, InterruptWorkerOutcome } from "../../protocol/commands.ts";
import { acpBridge, checkoutDir, workersDir } from "../../../images/pylon/nexus-contract.ts";

/** A start runs the agent's `initialize`, then `session/new` or `session/load`, which the bridge gives 45 s. */
const bridgeMs = 60_000;
/** What the bridge's `cancel` prints. It never sees a terminal's `blocked` or `unknown`. */
const cancelOutcomes = ["interrupted", "idle", "not-running"] as const satisfies readonly InterruptWorkerOutcome[];

/** The driver for a worker whose agent's ACP server `agent` runs. `paths` are the image's, which a test moves. */
export function acpDriver(agent: readonly [string, ...string[]], paths = { bridge: acpBridge, workers: workersDir }): {
  send(guest: Guest, message: { session: string; text: string; model?: string; requestId?: string; load?: string }): Promise<Omit<Extract<CommandResult, { kind: "send-worker" }>, "kind">>;
  interrupt(guest: Guest, session: string): Promise<InterruptWorkerOutcome>;
} {
  async function bridge(guest: Guest, args: readonly string[]): Promise<string> {
    const { exitCode, output } = await guest.exec(["node", paths.bridge, ...args], { cwd: checkoutDir, timeoutMs: bridgeMs });
    if (exitCode !== 0) throw new Error(`the ACP bridge ${args[0]} exited with ${exitCode ?? "a timeout"}: ${output.trim()}`);
    return output.trim().split("\n").at(-1) ?? "";
  }
  return {
    async send(guest, { session, text, model, requestId, load }) {
      const file = `${paths.workers}/send-${randomUUID()}.txt` as `/${string}`;
      await guest.writeFiles([{ path: file, mode: 0o600, owner: "user", content: text }]);
      const flags = [...requestId === undefined ? [] : ["--request", requestId], ...model === undefined ? [] : ["--model", model], ...load === undefined ? [] : ["--load", load]];
      const line = await bridge(guest, ["send", session, file, "--workers", paths.workers, ...flags, "--", ...agent]);
      const answer: unknown = JSON.parse(line);
      if (typeof answer !== "object" || answer === null || !("outcome" in answer) || (answer.outcome !== "sent" && answer.outcome !== "queued") || !("resumed" in answer) || typeof answer.resumed !== "boolean") {
        throw new Error(`the ACP bridge answered a send with ${line}`);
      }
      // A worker without a terminal: the log its bridge writes is where the send went.
      return { outcome: answer.outcome, terminal: `${paths.workers}/${session}.jsonl`, resumed: answer.resumed };
    },
    async interrupt(guest, session) {
      const line = await bridge(guest, ["cancel", session, "--workers", paths.workers]);
      const outcome = cancelOutcomes.find((o) => o === line);
      if (outcome === undefined) throw new Error(`the ACP bridge answered an interrupt with ${line}`);
      return outcome;
    },
  };
}
