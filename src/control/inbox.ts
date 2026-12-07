/**
 * Messages Nexus itself sends to a thread's agent, such as the PR watch's feedback and the review loop's findings.
 * A harness thread gets them as attributed input entries. A Claude worker gets them typed into its session, as a
 * person's message is, but they count only as agent activity, so they wake a paused pylon without holding it awake
 * for the twenty minutes a human visit does.
 */
import { type Sender, senders } from "./agent-protocol.ts";
import type { HarnessHost } from "./harness/host.ts";
import type { Log } from "./log-once.ts";
import type { NodeName, ThreadId } from "../ids.ts";
import type { CommandResult, PylonCommand } from "../protocol/commands.ts";
import type { ProbeError } from "../protocol/http.ts";
import type { ProbeClient } from "../protocol/client.ts";
import { runningProbe } from "./locator.ts";
import type { Registry } from "./registry.ts";
import { textSha256, typedForm, type ClaudeSent } from "./claude-worker.ts";
import { inlinePromptChars } from "../protocol/commands.ts";
import { harnessField, workerDriver } from "./claude-launch.ts";
import { cut, textLimits } from "./claude-transcript.ts";
import type { Thread } from "./thread-store.ts";

type InboxRegistry = Pick<Registry, "threads" | "nodes">;

/** `id` is the request ID: a resend under it is the same message, never a second one. */
export interface AutomatedMessage { id: string; text: string; sender: Sender }
/** `later` typed nothing, such as while the pylon wakes. Send the same message again on a later pass. */
export type Inbox = (t: Thread, message: AutomatedMessage) => Promise<"delivered" | "later">;

type ClaudeTyped =
  | { kind: "sent"; sent: ClaudeSent }
  /** Nothing was typed and the request ID is forgotten, so a resend types it. */
  | { kind: "nothing"; outcome: "blocked" | "starting" | "moved"; terminal: string }
  /**
   * An earlier send under this ID failed partway, or its probe no longer knows what became of it, so Claude may have
   * some or all of it. It is never typed again.
   */
  | { kind: "uncertain" };

/**
 * Types `text` into the worker's session under `requestId`. The ID is fenced as sending before the probe is asked and
 * recorded as sent with the answer. A failed command may have typed part of the message, so its ID stays fenced, and
 * only a pylon found not running, which typed nothing, forgets it. A fenced ID is asked after, never typed: its first
 * answer may only have been lost, as when the wait for it ran out while the probe still had it queued.
 */
export function typeIntoClaude(registry: InboxRegistry, thread: ThreadId, session: string, model: string | null, requestId: string, text: string, ask: (command: PylonCommand) => Promise<CommandResult>, sender: Sender | "person" = "person"): Promise<ClaudeTyped> {
  const held = attempts.get(registry) ?? new Map<string, Promise<unknown>>();
  attempts.set(registry, held);
  const key = `${thread} ${requestId}`;
  const next = (held.get(key) ?? Promise.resolve()).then(() => typeOnce(registry, thread, session, model, requestId, text, ask, sender));
  const settled = next.catch(() => undefined);
  held.set(key, settled);
  void settled.then(() => { if (held.get(key) === settled) held.delete(key); });
  return next;
}

/**
 * One send per thread and request ID at a time. A resend asked while its first send waits on the probe would get the
 * same answer, and if that typed nothing, whichever came later would clear the fence a newer send had set meanwhile.
 */
const attempts = new WeakMap<InboxRegistry, Map<string, Promise<unknown>>>();

async function typeOnce(registry: InboxRegistry, thread: ThreadId, session: string, model: string | null, requestId: string, text: string, ask: (command: PylonCommand) => Promise<CommandResult>, sender: Sender | "person"): Promise<ClaudeTyped> {
  const stored = registry.threads.claudeMessage(thread, requestId);
  if (stored?.state === "sent") return { kind: "sent", sent: stored.result };
  let result: Omit<Extract<CommandResult, { kind: "send-worker" }>, "kind">;
  if (stored?.state === "sending") {
    let earlier: Extract<CommandResult, { kind: "send-worker-outcome" }>;
    try {
      earlier = await ask({ kind: "send-worker-outcome", requestId }) as Extract<CommandResult, { kind: "send-worker-outcome" }>;
    } catch (err) {
      // A probe older than the command refuses it, and so cannot say either.
      if ((err as Partial<ProbeError>).code !== undefined) throw err;
      return { kind: "uncertain" };
    }
    if (earlier.send === "failed" || earlier.send === "unknown") return { kind: "uncertain" };
    result = earlier.send;
  } else {
    // An older probe refuses a message too long to type, which this one sends by a file, so it is not asked at all.
    const t = registry.threads.thread(thread);
    const pylon = t === undefined ? undefined : registry.threads.pylon(t.pylonId);
    const node = pylon === undefined ? undefined : registry.nodes.node(pylon.node);
    if (text.length > inlinePromptChars && node?.observation?.longPrompts !== true) {
      throw new Error(`${node?.name ?? "the thread's node"}'s probe cannot send Claude a message of ${text.length} characters, over the ${inlinePromptChars} it types, so it needs this release of Nexus on its probe`);
    }
    // Claude's transcript shows what was typed, which for a long message is the pointer to its file. An ACP worker's
    // bridge sends the text itself, and its log shows the text cut to the prompt's limit.
    const worker = registry.threads.claudeWorker(thread);
    const harness = worker?.harness ?? "claude-code";
    // A message that reaches a handed-off ACP worker before its launch did loads the session its seed placed, as the
    // launch would (claude-launch.ts). The bridge ignores it once its state names a session.
    const handedOff = worker?.handoff?.conversation;
    const load = handedOff !== undefined && t !== undefined && workerDriver(registry, t, harness) === "acp" ? { load: handedOff.session } : {};
    registry.threads.setClaudeMessage(thread, requestId, { state: "sending" }, { sender, sha256: textSha256(harness === "claude-code" ? typedForm(session, text) : cut(text, textLimits.prompt)) });
    try {
      result = await ask({ kind: "send-worker", session, text, requestId, ...(model === null ? {} : { model }), ...harnessField(harness), ...load }) as Extract<CommandResult, { kind: "send-worker" }>;
    } catch (err) {
      if ((err as Partial<ProbeError>).code === "not-running") registry.threads.setClaudeMessage(thread, requestId, null);
      throw err;
    }
  }
  if (result.outcome === "blocked" || result.outcome === "starting" || result.outcome === "moved") {
    registry.threads.setClaudeMessage(thread, requestId, null);
    return { kind: "nothing", outcome: result.outcome, terminal: result.terminal };
  }
  const sent: ClaudeSent = { session, outcome: result.outcome, resumed: result.resumed };
  registry.threads.setClaudeMessage(thread, requestId, { state: "sent", result: sent });
  return { kind: "sent", sent };
}

/** Who typed a prompt a Claude transcript reads as the person's: a Nexus sender, or null for the person. */
export type PromptSenders = (text: string) => Sender | null;

/**
 * Who typed each prompt of the thread's Claude worker that its transcript reads as the person's. Nexus types its
 * messages as the person would, so a prompt is Nexus's only when Nexus recorded typing exactly its text into the
 * thread. A thread with sends recorded before the record kept senders may show a prompt Nexus typed then, which only
 * its prefix tells apart.
 */
export function promptSenders(registry: InboxRegistry, thread: ThreadId): PromptSenders {
  const typed = new Map<string, Sender | "person">();
  let before = false;
  for (const { sender, sha256 } of registry.threads.claudeMessageSenders(thread)) {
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
    let typed: ClaudeTyped;
    try {
      typed = await typeIntoClaude(registry, t.id, worker.session, worker.model, message.id, typeable(message.text), (command) => probe.command(t.pylonId, command), message.sender);
    } catch (err) {
      if ((err as Partial<ProbeError>).code === "not-running") return "later";
      throw err;
    }
    if (typed.kind === "nothing") return "later";
    if (typed.kind === "uncertain") log(`${t.id}: an earlier send of ${message.id} failed partway, so it is not typed again`);
    return "delivered";
  };
}
