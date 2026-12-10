/** Renders a conversation's runs and blocks, the state bar, the composer and a Claude worker's questions. */
import type { LiveState } from "@earendil-works/pi-durable";
import type { Thread, ThreadDetail } from "../../contract/threads.ts";
import type { ThreadAgent } from "../thread-store.ts";
import type { WorkerConversation } from "../../contract/worker-entry.ts";
import type { AgentView } from "../../contract/threads.ts";
import { isOpen } from "../questions.ts";
import { dialogWaits, freshVm, limitText, parkedText } from "../wording.ts";
import { Html, html, act, dot, icon, shortcut, unseen, ago, grows, growing, since, type Tone } from "./view.ts";
import { prose } from "./markdown.ts";
import { promptLabel, type Item, type ToolItem, type AskItem, type UserItem, type ShownWorker } from "./items.ts";
import { sameShots, shotsView, stepsView } from "./tools.ts";
import { isOpenStatus } from "../reconcile.ts";

/**
 * What the agent's run is doing. Busy comes from the view rather than agentTurnRunning, which a parked run
 * reports as false, so a stuck run can still be aborted. A parked run is stuck, not working. A Claude worker works
 * while a turn of its session runs, which Interrupt stops as Esc does. An agent waits on the person while a question it
 * asked is open, a Claude worker's dialog waits in its terminal, or a usage limit stopped it. A dialog stops the turn
 * it is in, so it outranks working. A question that does not stop the run, as a planning thread's proposal, does not.
 */
export type Run =
  | { kind: "idle"; paused: boolean; repliedAt: number | null }
  | { kind: "working"; since: number | null; tools: number; worker: ShownWorker | null }
  | { kind: "waiting"; why: string; inTerminal: boolean }
  | { kind: "parked"; tasks: number; busy: boolean };
export function runOf(d: ThreadDetail, view: AgentView | null, worker: ShownWorker | null, items: readonly Item[], now: number): Run {
  const isWorker = view?.kind === "worker";
  const busy = isWorker ? view.view.working : (view?.view.docs["pi.live"] as LiveState | undefined)?.run !== undefined;
  const parked = d.agent?.parkedTasks ?? 0;
  if (parked > 0) return { kind: "parked", tasks: parked, busy };
  const open = d.questions.filter(isOpen);
  // Attention ranks a reply above a wait, so the session's own state says whether a dialog waits in the terminal.
  const terminal = d.thread.sessionWaiting === true;
  if (terminal || open.some((q) => q.kind === "ask") || (!busy && (open.length > 0 || d.thread.usageLimit !== undefined))) {
    const why = terminal ? `${dialogWaits(d.thread)}.`
      : open.length > 0 ? `${open.length === 1 ? "A question waits" : `${open.length} questions wait`} for your answer, above.`
      : `${limitText(d.thread, now)}.`;
    return { kind: "waiting", why, inTerminal: terminal };
  }
  if (!busy) return { kind: "idle", paused: d.pylon.actualState === "paused", repliedAt: d.lastReplyAt };
  return working(d, items, isWorker ? (item) => item.from !== "command" && item.from !== "other" : () => true, isWorker ? worker : null);
}

/** A turn's calls are those after the message it answers. Its start is the registry's, so the bar and the rows agree. */
function working(d: ThreadDetail, items: readonly Item[], asks: (item: UserItem) => boolean, worker: ShownWorker | null): Run {
  const turn = items.slice(items.findLastIndex((item) => item.kind === "user" && item.queued === null && asks(item)) + 1);
  return { kind: "working", since: d.thread.workingSince ?? null, tools: turn.filter((item) => item.kind === "tool").length, worker };
}

/**
 * The agent's state, always in view above the composer, beside the `nexus attach` line to copy. A thread that can
 * attach has a terminal one click away, which a dialog waiting in the terminal offers too.
 */
export function stateBar(t: Thread, run: Run, now: number): Html {
  const open = isOpenStatus(t.status);
  const abort = html`<button type="button" class="btn btn-xs btn-abort" id="abort"${act("abort")} data-thread="${t.id}">Abort</button>`;
  // The abort route presses Esc in a terminal worker's terminal, as a person there interrupts a turn, and cancels an ACP worker's turn.
  const interrupt = (w: ShownWorker) => html`<button type="button" class="btn btn-xs btn-abort" id="abort"${act("abort")} data-thread="${t.id}"${w.terminal && html` title="Presses Esc in ${w.short}'s terminal"`}>Interrupt</button>`;
  const terminal = html`<button type="button" class="btn btn-xs" data-terminal>${icon("terminal")}Open terminal</button>`;
  const attach = open && html`<span class="attach-line"><code id="attach-line">nexus attach ${t.id}</code><button type="button" class="btn btn-xs btn-ghost" data-copy="attach-line" aria-label="Copy nexus attach ${t.id}">Copy</button></span>`;
  const [label, detail, end] = (() => {
    switch (run.kind) {
      case "idle": return [html`Idle`, html`${run.repliedAt !== null && html`replied ${ago(run.repliedAt, now)}`}${run.paused && html`${run.repliedAt !== null && " · "}the pylon is paused, and a message wakes it`}`, html``];
      case "working": return [html`${run.worker !== null ? `${run.worker.short} is working` : "Working"}`, html`${run.since !== null && html`<span aria-hidden="true">${since(run.since, now)} · </span>`}${run.tools} ${run.tools === 1 ? "tool" : "tools"} this turn`, run.worker !== null ? interrupt(run.worker) : abort];
      case "waiting": return [html`Waiting for you`, html`${run.why}`, open && run.inTerminal && terminal];
      case "parked": return [html`Stuck`, html`${parkedText(run.tasks)}. ${t.status === "archived" ? "Unarchive the thread to retry them." : "Retry runs them again."}`, html`${t.status !== "archived" && html`<button type="button" class="btn btn-xs" id="retry"${act("retry")} data-thread="${t.id}">Retry</button>`}${run.busy && abort}`];
    }
  })();
  return html`<div class="state-bar state-${run.kind}" id="agent-state" data-state="${run.kind}" role="status">${run.kind === "working" ? html`<span class="spin" aria-hidden="true"></span>` : dot(runTone[run.kind])}<span class="state-label">${label}</span><span class="state-detail">${detail}</span>${end}${attach}</div>`;
}
const runTone: Record<Run["kind"], Tone> = { idle: "idle", working: "work", waiting: "busy", parked: "bad" };

/**
 * What the composer's buttons send in each state of the run, the same for both agents: ⌘↵, or Ctrl+↵ off a Mac,
 * sends, or steers a run that works, and ⌥↵, or Alt+↵, queues a message after the run. A Claude worker takes a
 * message at its next step whatever the mode, so only a Nexus agent's run can be queued after.
 */
function sends(run: Run, isWorker: boolean): { primary: "send" | "steer"; queue: boolean } {
  const steers = run.kind === "working";
  return { primary: steers ? "steer" : "send", queue: steers && !isWorker };
}
const sendLooks = {
  send: { mode: "followUp", label: "Send", placeholder: "Message the agent…", hint: null },
  steer: { mode: "steer", label: "Steer", placeholder: "Steer the run…", hint: "Steer joins the run after its current tool round." },
} as const;

/**
 * Why a thread takes no messages, or the prompt box. A worker's box is marked for client.js, which tries a send again
 * while the pylon wakes, and says how old the transcript is while the pylon does not run. A terminal worker takes a
 * steer at its next step, and an ACP worker's bridge holds it until the turn ends.
 */
export function composer(d: ThreadDetail, agent: ThreadAgent["kind"], run: Run, model: string | null, worker: { transcript: WorkerConversation; shown: ShownWorker } | null, now: number): Html {
  const { thread: t } = d;
  if (t.status === "deleted" || (agent !== "harness" && worker === null)) return html``;
  const transcript = worker?.transcript ?? null;
  const name = worker?.shown.short;
  const asOf = transcript === null || d.pylon.actualState === "running" ? null
    : transcript.readAt === null ? html`The pylon is not running, and ${name}'s transcript has not been read yet.`
    : html`The pylon is not running, so the transcript is as of its last read, ${ago(transcript.readAt, now)}.`;
  // Only the planner giving up holds the pylon until a human acts. A pylon the probe reports broken may still be paused and resumed.
  if (d.pylon.failed !== null) {
    const refused = d.pylon.retryRefused !== null;
    return html`<div class="note-box failed-box" role="alert"><p>The planner gave up on this thread's pylon, so its agent cannot run tools and the thread takes no messages. ${refused
      ? `${d.pylon.retryRefused}.`
      : "Fix the cause, such as the project's git access, and retry, or start again from the same project. A retry runs setup again on a new pylon whose setup failed, and resumes a broken pylon from its newest disk."}</p>
<pre class="diag">${d.pylon.failed}</pre>
<div class="failed-actions">${!refused && html`<button type="button" class="btn" id="retry-pylon"${act("retry-pylon")} data-thread="${t.id}">Retry</button>`}<button type="button" class="btn" data-start="${t.project}" data-title="${t.title}">Start again</button></div></div>`;
  }
  if (t.status === "archived") return html`<p class="note-box">An archived thread takes no messages, because its pylon stays paused. Unarchive the thread to send one.${asOf !== null && html` ${asOf}`}</p>`;
  const { primary, queue } = sends(run, transcript !== null);
  const look = sendLooks[primary];
  const placeholder = worker !== null && primary === "send" ? `Message ${name}…` : look.placeholder;
  const hint = worker === null || primary !== "steer" ? look.hint : worker.shown.terminal ? `${name} takes it at its next step.` : `${name} takes it when this turn ends.`;
  return html`<form id="prompt" class="composer composer-${primary}" data-thread="${t.id}"${worker !== null && html` data-worker="${name}"`}${worker?.shown.terminal && " data-terminal-slash"}>
${asOf !== null && html`<p class="comp-note">${asOf} Sending a message wakes it and resumes ${name}.</p>`}
${d.pylon.notAnswering !== undefined && html`<p class="comp-note" role="alert">The pylon's guest has not answered its commands since ${ago(Date.parse(d.pylon.notAnswering.since), now)}, so a message may fail. ${freshVm()}</p>`}
<div class="comp-box">
<textarea id="prompt-text" data-keep name="text" rows="2" required aria-label="${worker === null ? "Message the agent" : `Message ${name}`}" placeholder="${placeholder}"></textarea>
<div class="comp-foot">${model !== null && html`<span class="chip chip-model">${model}</span>`}${hint !== null && html`<span class="dim small comp-hint">${hint}</span>`}<span class="comp-sends">${queue && html`<button type="submit" class="btn btn-ghost send-alt" id="queue" name="mode" value="followUp" title="Queue after this run">Queue ${shortcut("queue")}</button>`}<button type="submit" class="send send-${primary}" id="send" name="mode" value="${look.mode}" title="${look.label}">${icon("up")}<span class="send-label">${look.label}</span> ${shortcut("send")}</button></span></div>
</div>
</form>`;
}

type Block = Exclude<Item, ToolItem> | { kind: "tools"; tools: ToolItem[] };
export function blocks(items: readonly Item[]): Block[] {
  const out: Block[] = [];
  for (const item of items) {
    const last = out.at(-1);
    if (item.kind !== "tool") out.push(item);
    else if (last?.kind === "tools") last.tools.push(item);
    else out.push({ kind: "tools", tools: [item] });
  }
  return out;
}

/**
 * Each finished message's markup, by its text's markdown, which prose() keeps by text, so a stream of a long
 * conversation wraps each message once. A message is kept only while what else it shows stays the same.
 */
const said = new WeakMap<Html, { block: UserItem | Extract<Item, { kind: "agent" }>; view: Html }>();
const sameSaid = (a: UserItem | Extract<Item, { kind: "agent" }>, b: UserItem | Extract<Item, { kind: "agent" }>) => a.kind === b.kind && a.at === b.at && sameShots(a.images, b.images)
  && (a.kind !== "user" || b.kind !== "user" || (a.from === b.from && a.queued === b.queued));

export function blockView(block: Block, now: number): Html {
  if ((block.kind !== "user" && block.kind !== "agent") || (block.kind === "agent" && block.streaming)) return viewOf(block, now);
  const text = prose(block.text);
  const kept = said.get(text);
  if (kept !== undefined && sameSaid(kept.block, block)) return kept.view;
  const view = viewOf(block, now);
  said.set(text, { block, view });
  return view;
}

function viewOf(block: Block, now: number): Html {
  switch (block.kind) {
    case "user": {
      const { from } = block;
      const named = from === "command" || from === "other";
      return html`<div class="msg user${block.queued !== null && " queued"}"${block.at !== 0 && html` data-at="${block.at}"`}>${!named && unseen(promptLabel[from])}${(named || block.queued !== null) && html`<div class="msg-who">${named && html`<span class="chip chip-from">${promptLabel[from]}</span>`}${block.queued !== null && html`<span class="chip chip-queued">queued, ${block.queued}</span>`}</div>`}<div class="text">${prose(block.text)}</div>${shotsView(block.images)}</div>`;
    }
    case "agent": return block.streaming
      ? html`<div class="msg agent streaming"><div class="text"${growing}>${grows(prose(block.text, html`<span class="caret" aria-hidden="true"></span>`))}</div></div>`
      : html`<div class="msg agent"${block.at !== 0 && html` data-at="${block.at}"`}><div class="text">${prose(block.text)}</div>${shotsView(block.images)}</div>`;
    case "notice": return html`<p class="notice notice-${block.tone}"><span class="notice-mark" aria-hidden="true">!</span>${block.text}</p>`;
    case "note": return html`<p class="note">${block.text}</p>`;
    case "link": return html`<p class="note"><a class="link" href="${block.url}" target="_blank" rel="noopener">${block.text} ↗</a></p>`;
    case "tools": return stepsView(block.tools);
    case "ask": return askView(block, now);
  }
}

/**
 * A Claude worker's AskUserQuestion in the conversation: its questions and options, with what the person picked on
 * the dashboard, their own answer and notes, and from which device, or what Claude got when the terminal answered.
 */
function askView(item: AskItem, now: number): Html {
  const answer = item.question?.answer ?? null;
  const choices = answer?.choices;
  const status = answer !== null ? html`Answered from ${answer.by}, ${ago(answer.at, now)}.`
    : item.result.state === "done" ? (item.result.isError ? "Not answered." : "Answered in the terminal.")
    : item.question !== null ? "Waits for your answer below." : "Not answered.";
  return html`<section class="ask-card" id="ask-${item.id}" aria-label="Claude asked">
<p class="ask-head">Claude asked</p>
${item.questions.map((q, i) => {
  const choice = choices?.[i];
  return html`<div class="ask-q"><p class="ask-question"><span class="tag">${q.header}</span> ${q.question}</p>
<ul class="ask-picks">${q.options.map((o) => {
  const picked = choice?.picked.includes(o.label) === true;
  return html`<li${picked && html` class="picked"`}>${picked && html`<span class="ask-mark">✓ </span>`}<span class="ask-label">${o.label}</span>${o.description !== "" && html` <span class="ask-desc">${o.description}</span>`}${picked && o.preview !== undefined && html`<pre class="ask-preview">${o.preview}</pre>`}</li>`;
})}</ul>
${choice?.own !== undefined && html`<p class="ask-said">Own answer: ${choice.own}</p>`}${choice?.notes !== undefined && html`<p class="ask-said">Notes: ${choice.notes}</p>`}</div>`;
})}
${choices === undefined && item.result.state === "done" && html`<pre class="t-out">${item.result.output}</pre>`}
<p class="land-meta">${status}</p>
</section>`;
}
