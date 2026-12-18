/**
 * What the control plane does with a thread's agent, one implementation per kind. The registry says which agent a
 * thread has (`Registry.agent`), and the API takes that kind's implementation here: the harness for a harness thread,
 * and worker-conversation.ts and the registry for a worker. A bare thread has neither, and its agent refuses
 * everything a conversation would answer. Each kind also answers what the loops read of it (agent-conversation.ts).
 *
 * The wire keeps each kind's own shapes: a harness conversation's view and its `/events` stream, and a worker's
 * transcript and its `/worker/events` stream. Only the transcript carries a kind, which `agentView` reads.
 */
import type { ConversationView } from "@earendil-works/pi-durable";
import type { WorkerConversation } from "../contract/worker-entry.ts";
import type { PylonId } from "../foundation/ids.ts";
import type { CommandResult } from "../protocol/commands.ts";
import type { ProbeError } from "../protocol/http.ts";
import type { ProbeClient } from "../protocol/client.ts";
import type { HarnessHost } from "./harness/host.ts";
import { claudeTextProblem } from "../protocol/agent-kinds.ts";
import { maxPromptChars } from "../protocol/commands.ts";
import { agentReads, harnessView, refreshWorker, type AgentRead } from "./agent-conversation.ts";
import type { WorkerConversations } from "./worker-conversation.ts";
import { viewFrames, type Frames, type Watch } from "./conversation-view.ts";
import { workerFrames } from "../contract/streams.ts";
import { Refusal } from "./refusal.ts";
import { handingBack, sendToWorker } from "./inbox.ts";
import { threadWorkerDriver } from "./worker-driver.ts";
import { waitsForSeed } from "./handoff.ts";
import type { Planning } from "./planning.ts";
import type { Registry } from "./registry.ts";
import type { Sent, Thread, ThreadDetail } from "../contract/threads.ts";

type ThreadAgentRegistry = Pick<Registry, "threads" | "nodes">;

/** A message for the thread's agent, as `POST /v1/threads/:id/messages` takes it. */
export interface AgentMessage { text: string; requestId: string; mode: "followUp" | "steer" }

/** Runs `act` in the thread's pylon, as the API's `inPylon` does, mapping the probe's failures to its refusals. */
export type PylonRun = <T>(t: Thread, act: (probe: Pick<ProbeClient, "command" | "stream">, pylonId: PylonId) => Promise<T>) => Promise<T>;

export interface Agent<V> extends AgentRead {
  /** The conversation now. A worker's is its transcript as last read, so it never reaches the pylon. */
  view(t: Thread): Promise<V>;
  /** What `GET /v1/threads/:id/conversation` answers. A worker's transcript is read first, for at most 5 s. */
  read(t: Thread): Promise<V>;
  watch(t: Thread): Promise<Watch<V>>;
  /** The frames of one client of the CLI's stream of this kind. */
  frames(): Frames<V>;
  send(t: Thread, message: AgentMessage): Promise<Sent>;
  abort(t: Thread): Promise<void>;
  /** The snapshot ID of the latest turn, which the Changes view's turn base diffs against, or null before any. */
  latestTurn(t: Thread): Promise<string | null>;
  detail(t: Thread): Pick<ThreadDetail, "worker" | "agent">;
  /** For a thread just deleted. */
  delete(t: Thread): Promise<void>;
}

export type ThreadHarness = Pick<HarnessHost, "startThread" | "send" | "abort" | "retry" | "watch" | "deleteThread" | "activity" | "latestTurn">;

export interface ThreadAgents { harness: Agent<ConversationView>; claude: Agent<WorkerConversation>; none: Agent<null> }

export const noConversation = (t: Pick<Thread, "id">) => `thread ${t.id} has no conversation`;

/**
 * `inPylon` wakes the pylon as the person's activity and `whileRunning` only acts while it runs, and both refuse as
 * the API does. `wake` wakes the thread's pylon. Planning composes what a planning thread's messages start with.
 */
export function threadAgents(options: {
  registry: ThreadAgentRegistry; harness: ThreadHarness; workers: WorkerConversations; inPylon: PylonRun; whileRunning: PylonRun; wake(t: Thread): void;
  planning: Pick<Planning, "compose" | "sent"> | null;
}): ThreadAgents {
  const { registry, harness, workers, inPylon, whileRunning, wake, planning } = options;
  const refuse = (t: Thread): never => { throw new Refusal("conflict", noConversation(t)); };
  const worker = (t: Thread) => registry.threads.worker(t.id)!;

  const view = harnessView(harness);
  const reads = agentReads(registry, harness, workers);

  return {
    harness: {
      ...reads.harness,
      view,
      read: view,
      async watch(t) {
        const watch = await harness.watch(t.id);
        return {
          value: watch.value,
          // pi-durable never sends a `failed` call: its failures end the watch.
          start: (listener) => watch.start(async (call) => {
            if (call.kind === "failed") throw call.error;
            await listener(call.value);
          }),
          stop: () => watch.stop(),
          closed: watch.closed,
        };
      },
      frames: viewFrames,
      /** A message is human activity, so the pylon wakes while the model answers. */
      async send(t, message) {
        registry.threads.recordActivity(t.id, { human: Date.now() });
        wake(t);
        // A builder started without a first message gets its rules with the first one the person sends.
        const submission = await registry.threads.sendWithStandingRules(t.id, message.requestId, message.text,
          (text) => harness.send(t.id, planning?.compose(t, message.requestId, text) ?? text, message.requestId, message.mode));
        planning?.sent(t, message.requestId);
        return { submission: submission.id };
      },
      abort: (t) => harness.abort(t.id),
      latestTurn: (t) => harness.latestTurn(t.id),
      detail: (t) => ({ agent: t.status === "deleted" ? null : { parkedTasks: harness.activity.parked(t.id).length } }),
      // Its run waits for a pylon until the thread is deleted, as the locator refuses a deleted thread's pylon.
      delete: (t) => harness.deleteThread({ threadId: t.id, pylonId: t.pylonId }),
    },
    claude: {
      ...reads.claude,
      view: async (t) => workers.view(t),
      async read(t) {
        await refreshWorker(workers, t);
        return workers.view(t);
      },
      watch: (t) => workers.watch(t),
      frames: workerFrames,
      /**
       * Types a message into the Claude worker's session in the pylon, through inPylon, so it wakes a paused pylon and
       * resumes Claude, and is refused with a 409 until the pylon runs. Both modes go into Claude's prompt, which takes
       * a message sent during a turn at its next step. Claude receives the text exactly, so text that cannot be typed as
       * it is, such as one with a tab, is refused rather than changed.
       *
       * The request ID is recorded as sending before the probe is asked, and as sent with the answer, which a resend of
       * the ID answers again without typing. A send whose answer never came, as one queued in the pylon behind a slow
       * send past the probe's wait, may still be typed, so a resend of it asks the probe what became of it and answers
       * that. A send that failed partway, or that the probe no longer knows, may have typed part of the message, so a
       * resend of it is refused with a 422 for the person to check the conversation. A send that typed nothing, as when
       * the pylon was not running or Claude waits at a prompt in its terminal, is forgotten, so a resend of its ID
       * types it.
       */
      async send(t, message) {
        const { harness: workerHarness, session, model, state, handoff } = worker(t);
        const name = threadWorkerDriver(registry, t, workerHarness).shortName;
        const text = message.text.replace(/\r\n?/g, "\n").trim();
        const problem = claudeTextProblem(text);
        if (problem !== null) throw new Refusal("invalid", `${name} cannot take this message as typed: ${problem}`);
        if (text.length > maxPromptChars) throw new Refusal("invalid", `a message to ${name} is at most ${maxPromptChars} characters, and this one is ${text.length}`);
        // No retry of the message ends this wait, so the refusal carries no code a client would wait on.
        if (state === "seeding" && handoff !== undefined) throw new Refusal("conflict", waitsForSeed(t.id, handoff));
        if (session === null) throw new Refusal("conflict", `the ${name} worker of ${t.id} has not started a session yet, so it takes no messages. Send it once it has started`, "not-ready");
        // A resend of a message sent before the fence answers what became of it, as typeOnce does.
        const stored = registry.threads.workerMessage(t.id, message.requestId);
        if (stored?.state === "sent") return { worker: stored.result };
        if (state === "handing-back") throw handingBack(t.id);
        const typed = await inPylon(t, (probe, pylonId) => sendToWorker(registry, t.id, session, model, message.requestId, text, (command) => probe.command(pylonId, command)).catch((err: Partial<ProbeError>) => {
          if (err.code !== "unreachable") throw err;
          throw Object.assign(new Error(`${err.message}. The message may still reach ${name}, as one queued in the pylon behind an earlier send does, and reaches it at most once. Send it again under request ID ${message.requestId} to learn what became of it`), { code: "unreachable" });
        }));
        if (typed.kind === "uncertain") throw new Refusal("unprocessable", `an earlier send of request ${message.requestId} failed partway, or its pylon no longer knows how far it got, so ${name} may have some or all of it. Check the conversation before sending it again under a new request ID`, "send-uncertain");
        if (typed.kind === "nothing") {
          const [refusal, code] = ({
            blocked: [`${name} waits at a prompt in its terminal, so nothing was typed. Attach to the pylon (\`nexus attach ${t.id}\`) and answer it, then send again`, "blocked"],
            starting: [`${name} is not ready to take a message yet, so nothing was typed. Ask again in a moment`, "not-ready"],
            moved: [`Terminal ${typed.terminal} stopped running ${name} session ${session} before the message was typed, so nothing was typed. Send again to resume the session`, "moved"],
          } as const)[typed.outcome];
          throw new Refusal("conflict", refusal, code);
        }
        void workers.refresh(t);
        return { worker: typed.sent };
      },
      /**
       * Presses Esc in the Claude worker's terminal, which interrupts its turn as Esc there does. A paused pylon
       * runs no turn, so it is not woken. Nothing is pressed unless Claude works, so a dialog it waits at is never
       * cancelled.
       */
      async abort(t) {
        const { session, harness: workerHarness } = worker(t);
        const driver = threadWorkerDriver(registry, t, workerHarness);
        const name = driver.shortName;
        if (session === null) throw new Refusal("conflict", `the ${name} worker of ${t.id} has not started a session yet, so it has no turn to interrupt`);
        const { outcome } = await whileRunning(t, (probe, pylonId) => probe.command(pylonId, driver.interruptCommand(session))) as Extract<CommandResult, { kind: "interrupt-worker" }>;
        if (outcome === "interrupted") return;
        throw new Refusal("conflict", {
          blocked: `${name} waits at a prompt in its terminal, which Esc would cancel, so nothing was pressed. Attach to the pylon (\`nexus attach ${t.id}\`) and answer it`,
          idle: `${name} is not working, so there is no turn to interrupt, and nothing was pressed`,
          unknown: `Herdr Core cannot tell yet whether ${name} works or waits at a prompt, so nothing was pressed. Ask again in a moment`,
          "not-running": `no terminal runs ${name} session ${session}, so there is no turn to interrupt`,
        }[outcome], outcome === "blocked" ? "blocked" : undefined);
      },
      latestTurn: async (t) => registry.threads.latestWorkerTurn(t.id),
      detail(t) {
        const { harness, model, state, session, message, handoff, handback } = worker(t);
        return { worker: { harness, model, state, session, ...message === undefined ? {} : { message }, ...handoff === undefined ? {} : { handoff: { from: handoff.from, git: handoff.git } }, ...handback === undefined ? {} : { handback } }, agent: null };
      },
      // A read that finds the thread deleted lets its reader go.
      delete: async (t) => { void workers.refresh(t); },
    },
    none: {
      ...reads.none,
      view: async () => null,
      read: async (t) => refuse(t),
      watch: async (t) => refuse(t),
      frames: () => () => null,
      send: async (t) => refuse(t),
      abort: async (t) => refuse(t),
      latestTurn: async () => null,
      detail: () => ({ agent: null }),
      delete: async () => {},
    },
  };
}
