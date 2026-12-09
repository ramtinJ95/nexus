/**
 * Control-plane policy decorators around the pi-durable harness host: deploy drain gating, shared-install
 * judgments-only enforcement, and the no-login Nexus-agent-off refusal.
 */
import { harnesses, type HarnessDefinitions } from "../protocol/harnesses.ts";
import type { TurnGate } from "./drain.ts";
import type { HarnessHost } from "./harness/host.ts";
import type { InstallPolicy } from "./install-policy.ts";
import { pylonAgentsOnly } from "./people.ts";
import { Refusal } from "./refusal.ts";

type AsyncMethod = { [K in keyof HarnessHost]: HarnessHost[K] extends (...args: never[]) => Promise<unknown> ? K : never }[keyof HarnessHost];

/** The methods that start a turn, which a deploy's drain refuses and counts while they enter. */
export const turnStarting = ["startThread", "send", "retry", "startJudgment", "sendJudgment"] as const satisfies readonly AsyncMethod[];

export function gateTurns(host: HarnessHost, gate: Pick<TurnGate, "run">): HarnessHost {
  const gated = { ...host };
  for (const method of turnStarting) {
    const start = (host[method] as (...args: unknown[]) => Promise<unknown>).bind(host);
    Object.assign(gated, { [method]: (...args: unknown[]) => gate.run(() => start(...args)) });
  }
  return gated;
}

/**
 * What starts a turn of a thread's conversation, as opposed to a failure judgment's, and what a shared install's refusal
 * of each names.
 */
const threadTurns = {
  startThread: "A thread on the Nexus agent cannot start",
  send: "The Nexus agent takes no message",
  retry: "A harness retry runs the Nexus agent, so it cannot run",
} as const satisfies Partial<Record<AsyncMethod, string>>;

/**
 * The harness of a shared install, which runs failure judgments alone: every method that would start a turn of a
 * thread's conversation is refused, whoever calls it, so no person's work spends the install's one model login.
 */
export const judgmentsOnly = (host: HarnessHost, policy: Pick<InstallPolicy, "workerAllowed">, definitions: HarnessDefinitions = harnesses): HarnessHost =>
  refusingTurns(host, (what) => pylonAgentsOnly(what, policy, definitions));

/** The harness with no model login, whose every turn of a thread's conversation is refused with `why` (credentials.ts nexusAgentOff). */
export const agentOff = (host: HarnessHost, why: string): HarnessHost => refusingTurns(host, (what) => new Refusal("conflict", `${what}. ${why}`, "no-login"));

function refusingTurns(host: HarnessHost, refusal: (what: string) => Refusal): HarnessHost {
  const refusing = { ...host };
  for (const [method, what] of Object.entries(threadTurns)) Object.assign(refusing, { [method]: () => Promise.reject(refusal(what)) });
  return refusing;
}
