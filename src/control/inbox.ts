/**
 * Messages Nexus itself sends to a thread's agent, such as the PR watch's feedback and the review loop's findings.
 * A harness thread gets them as attributed input entries. A worker gets them typed into its session, as a
 * person's message is, but they count only as agent activity, so they wake a paused pylon without holding it awake
 * for the twenty minutes a human visit does.
 */
import { type Sender, senders } from "./agent-protocol.ts";
import type { HarnessHost } from "./harness/host.ts";
import type { Log } from "./log-once.ts";
import type { NodeName, ThreadId } from "../foundation/ids.ts";
import type { CommandResult, PylonCommand } from "../protocol/commands.ts";
import type { ProbeError } from "../protocol/http.ts";
import type { ProbeClient } from "../protocol/client.ts";
import { runningProbe } from "./locator.ts";
import type { Registry } from "./registry.ts";
import { keyedSerialQueue } from "../util/single-flight.ts";
import type { WorkerSent } from "../contract/threads.ts";
import { inlinePromptChars } from "../protocol/commands.ts";
import { probeSupports } from "./placement.ts";
import { Refusal } from "./refusal.ts";
import { bootWorkerDriver, resolveWorkerHarness, textSha256 } from "./worker-driver.ts";
import type { Thread } from "../contract/threads.ts";

type InboxRegistry = Pick<Registry, "threads" | "nodes">;

/** A message saved before its first send, under the request ID every send of it uses. */
export interface DurableMessage { id: string; text: string }

/**
 * Sends a saved message and returns what `clear` returns once the receiver took it, or null when it could not take it
 * yet. The message stays saved until `clear` runs, so a later pass, or the first after a crash, sends it again under the
 * same request ID, which the receiver never takes twice.
 */
export async function deliverDurable<T>(message: DurableMessage, send: (message: DurableMessage) => Promise<"delivered" | "later">, clear: () => T): Promise<T | null> {
  return await send(message) === "delivered" ? clear() : null;
}

/** `id` is the request ID: a resend under it is the same message, never a second one. */
export interface AutomatedMessage { id: string; text: string; sender: Sender }
/** `later` typed nothing, such as while the pylon wakes. Send the same message again on a later pass. */
export type Inbox = (t: Thread, message: AutomatedMessage) => Promise<"delivered" | "later">;

type WorkerTyped =
  | { kind: "sent"; sent: WorkerSent }
  /** Nothing was typed and the request ID is forgotten, so a resend types it. */
  | { kind: "nothing"; outcome: "blocked" | "starting" | "moved"; terminal: string }
  /**
   * An earlier send under this ID failed partway, or its probe no longer knows what became of it, so Claude may have
   * some or all of it. It is never typed again.
   */
  | { kind: "uncertain" };

type Ask = (command: PylonCommand) => Promise<CommandResult>;
type SendResult = Omit<Extract<CommandResult, { kind: "send-worker" }>, "kind">;

/** What a send to a worker handing back is refused with, before it wakes or types anything (handback.ts). */
export const handingBack = (thread: ThreadId) =>
  new Refusal("conflict", `thread ${thread}'s worker is handing its work back to another machine, so it takes no message until the handback is cancelled or its fence ends`, "handing-back");

/**
 * Types `text` into the worker's session under `requestId`. The ID is fenced as sending before the probe is asked and
 * recorded as sent with the answer. A failed command may have typed part of the message, so its ID stays fenced, and
 * only a pylon found not running, which typed nothing, forgets it. A fenced ID is asked after, never typed: its first
 * answer may only have been lost, as when the wait for it ran out while the probe still had it queued.
 */
export function sendToWorker(registry: InboxRegistry, thread: ThreadId, session: string, model: string | null, requestId: string, text: string, ask: Ask, sender: Sender | "person" = "person"): Promise<WorkerTyped> {
  return attemptsOf(registry).run(`${thread} ${requestId}`, () => typeOnce(registry, thread, session, model, requestId, text, ask, sender));
}

/**
 * Settles a message to the worker's `session` that is still sending, as a handback's begin does before it stops the
 * session: asks the probe what became of it and records the answer as a resend would, typing nothing. A send that
 * failed, or that the probe no longer knows, will type nothing more, and stays as it is.
 */
export function settleSending(registry: InboxRegistry, thread: ThreadId, session: string, requestId: string, ask: Ask): Promise<void> {
  return attemptsOf(registry).run(`${thread} ${requestId}`, async () => {
    if (registry.threads.workerMessage(thread, requestId)?.state !== "sending") return;
    const earlier = await outcomeOf(requestId, ask);
    if (earlier !== null) recorded(registry, thread, requestId, session, earlier);
  });
}

/**
 * One send per thread and request ID at a time. A resend asked while its first send waits on the probe would get the
 * same answer, and if that typed nothing, whichever came later would clear the fence a newer send had set meanwhile.
 */
const attempts = new WeakMap<InboxRegistry, ReturnType<typeof keyedSerialQueue<string>>>();
function attemptsOf(registry: InboxRegistry) {
  const held = attempts.get(registry) ?? keyedSerialQueue<string>();
  attempts.set(registry, held);
  return held;
}

/** What the probe says became of the send under `requestId`, or null when it cannot say: it failed partway, or the probe no longer knows it. */
async function outcomeOf(requestId: string, ask: Ask): Promise<SendResult | null> {
  let earlier: Extract<CommandResult, { kind: "send-worker-outcome" }>;
  try {
    earlier = await ask({ kind: "send-worker-outcome", requestId }) as Extract<CommandResult, { kind: "send-worker-outcome" }>;
  } catch (err) {
    // A probe older than the command refuses it, and so cannot say either.
    if ((err as Partial<ProbeError>).code !== undefined) throw err;
    return null;
  }
  return earlier.send === "failed" || earlier.send === "unknown" ? null : earlier.send;
}

/** Records what the send under `requestId` became: forgotten when it typed nothing, so a resend types it, and sent otherwise. */
function recorded(registry: InboxRegistry, thread: ThreadId, requestId: string, session: string, result: SendResult): WorkerTyped {
  if (result.outcome === "blocked" || result.outcome === "starting" || result.outcome === "moved") {
    registry.threads.setWorkerMessage(thread, requestId, null);
    return { kind: "nothing", outcome: result.outcome, terminal: result.terminal };
  }
  const sent: WorkerSent = { session, outcome: result.outcome, resumed: result.resumed };
  registry.threads.setWorkerMessage(thread, requestId, { state: "sent", result: sent });
  return { kind: "sent", sent };
}

async function typeOnce(registry: InboxRegistry, thread: ThreadId, session: string, model: string | null, requestId: string, text: string, ask: Ask, sender: Sender | "person"): Promise<WorkerTyped> {
  const stored = registry.threads.workerMessage(thread, requestId);
  if (stored?.state === "sent") return { kind: "sent", sent: stored.result };
  // Read with no await between it and the sending write below, so a handback's begin, which fences the worker and then
  // settles every message still sending, settles each send that got past it.
  if (registry.threads.worker(thread)?.state === "handing-back") throw handingBack(thread);
  let result: SendResult;
  if (stored?.state === "sending") {
    const earlier = await outcomeOf(requestId, ask);
    if (earlier === null) return { kind: "uncertain" };
    result = earlier;
  } else {
    // An older probe refuses a message too long to type, which this one sends by a file, so it is not asked at all.
    const t = registry.threads.thread(thread);
    const pylon = t === undefined ? undefined : registry.threads.pylon(t.pylonId);
    const node = pylon === undefined ? undefined : registry.nodes.node(pylon.node);
    const worker = registry.threads.worker(thread);
    const harness = resolveWorkerHarness(worker?.harness);
    const driver = bootWorkerDriver(harness, pylon?.boot.harnesses);
    if (text.length > inlinePromptChars && !probeSupports.longPrompts(node?.observation)) {
      throw new Error(`${node?.name ?? "the thread's node"}'s probe cannot send ${driver.shortName} a message of ${text.length} characters, over the ${inlinePromptChars} it types, so it needs this release of Nexus on its probe`);
    }
    registry.threads.setWorkerMessage(thread, requestId, { state: "sending" }, { sender, sha256: textSha256(driver.promptHashForm(session, text)) });
    try {
      result = await ask(driver.sendCommand({ session, text, requestId, model, handoff: worker?.handoff })) as Extract<CommandResult, { kind: "send-worker" }>;
    } catch (err) {
      if ((err as Partial<ProbeError>).code === "not-running") registry.threads.setWorkerMessage(thread, requestId, null);
      throw err;
    }
  }
  return recorded(registry, thread, requestId, session, result);
}

/** Who typed a prompt a worker transcript reads as the person's: a Nexus sender, or null for the person. */
export type PromptSenders = (text: string) => Sender | null;

/**
 * Who typed each prompt of the thread's worker that its transcript reads as the person's. Nexus types its
 * messages as the person would, so a prompt is Nexus's only when Nexus recorded typing exactly its text into the
 * thread. A thread with sends recorded before the record kept senders may show a prompt Nexus typed then, which only
 * its prefix tells apart.
 */
export function promptSenders(registry: InboxRegistry, thread: ThreadId): PromptSenders {
  const typed = new Map<string, Sender | "person">();
  let before = false;
  for (const { sender, sha256 } of registry.threads.workerMessageSenders(thread)) {
    if (sender === "unknown") before = true;
    // The person typing what Nexus once did is the person.
    else if (sha256 !== null && typed.get(sha256) !== "person") typed.set(sha256, sender);
  }
  return (text) => {
    const sender = typed.get(textSha256(text));
    if (sender !== undefined) return sender === "person" ? null : sender;
    return before ? prefixSender(text) : null;
  };
}

const prefixSender = (text: string): Sender | null =>
  (Object.keys(senders) as Sender[]).find((sender) => text.startsWith(senders[sender].prefix)) ?? null;

/** GitHub text often ends lines with CRLF and indents with tabs, which Claude's prompt cannot take as typed. */
export function typeable(text: string): string {
  return text.toWellFormed().replace(/\r\n?/g, "\n").replace(/\t/g, "  ").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").trim();
}

export function agentInbox(options: { registry: InboxRegistry; harness: Pick<HarnessHost, "send">; probes: ReadonlyMap<NodeName, Pick<ProbeClient, "command">>; wake(t: Thread): void; log: Log }): Inbox {
  const { registry, harness, probes, wake, log } = options;
  return async (t, message) => {
    const agent = registry.threads.agent(t);
    if (agent.kind === "none") throw new Error(`thread ${t.id} has no agent to take a message`);
    if (agent.kind === "harness") await harness.send(t.id, message.text, message.id, "followUp", message.sender);
    registry.threads.recordActivity(t.id, { agent: Date.now() });
    wake(t);
    if (agent.kind === "harness") return "delivered";
    const { worker } = agent;
    const probe = runningProbe(registry, probes, t, "work");
    if (worker.session === null || probe === null) return "later";
    let typed: WorkerTyped;
    try {
      typed = await sendToWorker(registry, t.id, worker.session, worker.model, message.id, typeable(message.text), (command) => probe.command(t.pylonId, command), message.sender);
    } catch (err) {
      // A worker handing back takes the message once its handback is cancelled, or not at all once it ends.
      const { code } = err as Partial<ProbeError> | Refusal;
      if (code === "not-running" || code === "handing-back") return "later";
      throw err;
    }
    if (typed.kind === "nothing") return "later";
    if (typed.kind === "uncertain") log(`${t.id}: an earlier send of ${message.id} failed partway, so it is not typed again`);
    return "delivered";
  };
}
