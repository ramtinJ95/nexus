/**
 * The home page's right column, the work in flight: a stack of the phases work moves through, each with a line for
 * every item, queued thread and thread at it, and the preview of the one the person picked, which the page renders
 * from `?peek=` so a poll keeps it fresh and a link opens it without a script.
 */
import type { Thread } from "../../contract/threads.ts";
import type { QueuedThread } from "../../contract/threads.ts";
import { pageUrls, peekHref } from "./contract.ts";
import type { Project, PipelineItem } from "../../contract/projects.ts";
import { needKind, needLabels, roundOf } from "../wording.ts";
import { Html, html, act, since, dot, icon, ago, state, actualBadge, threadState, dims, type Part, type Tone } from "./view.ts";
import type { FoldContext, HomeContext, Latest, Peek } from "./context.ts";
import type { HeldWork } from "../work.ts";
import { span } from "./elapsed.ts";
import { prose } from "./markdown.ts";
import { deployedForMs, lifeOfItem, phaseTone, lifeOfThread, roleLine, stages, type Life, type Stage } from "./lifecycle.ts";
import { lifeTrack } from "./timeline.ts";
import { lastActive, queuedLook } from "./shell.ts";
import { isOpenStatus } from "../reconcile.ts";
import { workerNames } from "../../protocol/harnesses.ts";
import { resolveWorkerHarness } from "../worker-driver.ts";
import type { Person } from "../../foundation/ids.ts";

/**
 * Whose a row is, on a shared install: its owner, and whether that is someone other than the caller, whose row the
 * lists' Mine switch hides. Undefined on a solo install, whose rows stay as they were.
 */
type Owned = { person: Person; theirs: boolean } | undefined;
export const ownedBy = (c: Pick<FoldContext, "shared" | "viewer">, person: Person): Owned => !c.shared ? undefined : { person, theirs: c.viewer !== null && person !== c.viewer };
export const ownerAttrs = (o: Owned): Part => o !== undefined && html` data-owner="${o.person}"${o.theirs && " data-theirs"}`;
/** The owner's login before its `@`, as a company tailnet's logins share their domain, with the whole login as its title. */
export const ownerName = (o: NonNullable<Owned>): Html => html`<span class="owner" title="${o.person}">${o.person.split("@")[0]}</span>`;
export const ownLabel = (all: string, mine: string): Part => all === mine ? all : html`<span class="n-mine">${mine}</span><span class="n-all">${all}</span>`;
export const ownCount = (all: number, mine: number): Part => ownLabel(String(all), String(mine));

/** An item's Approve, while its project waits for the person to approve each item, and its Cancel, until it has a thread. */
export const itemActions = (i: PipelineItem, p: Project): Part => i.thread === null && i.phase.kind !== "cancelled" && html`<div class="need-act">${[
  p.pipeline?.autoStart === false && i.approved === null && html`<button type="button" class="btn btn-xs"${act("approve-item")} data-item="${i.id}">Approve</button>`,
  html`<button type="button" class="btn btn-xs btn-ghost"${act("cancel-item")} data-item="${i.id}" data-confirm="Cancel ${i.title}? It never becomes a thread.">Cancel</button>`,
]}</div>`;

/**
 * One line of the stack: what it is, the key its preview goes by, its life, and its state as the sidebar's dot says
 * it. Work with a card in Needs you previews in that card.
 */
export interface Line { key: string; title: string; project: string; life: Life; state: readonly [string, Tone]; when: Part; dim: boolean; order: number; carded?: true; owned?: Owned }

const threadLine = (c: HomeContext, t: Thread): Line => {
  const r = c.row(t);
  return {
    key: t.id, title: t.title, project: t.project, life: lifeOfThread(c, t.id), state: threadState(r, c.now), dim: dims(r), order: -lastActive(t), owned: ownedBy(c, t.owner),
    when: t.working && t.workingSince !== undefined ? since(t.workingSince, c.now) : span(lastActive(t), c.now) ?? "now",
  };
};
const queuedLine = (c: HomeContext, q: QueuedThread): Line => ({ key: q.id, title: q.title, project: q.project, life: lifeOfThread(c, q.id), state: queuedLook(q), when: "queued", dim: false, order: 0, owned: ownedBy(c, q.owner) });
const itemLine = (c: HomeContext, i: PipelineItem): Line => ({ key: i.id, title: i.title, project: i.project, life: lifeOfItem(c, i), state: [i.phase.kind, phaseTone[i.phase.kind]], when: "item", dim: false, order: i.addedAt });

/**
 * Every piece of work once, at its stage: items not yet threads, queued threads, and open builder threads, and an
 * archived one only once it landed, for `deployedForMs` after its archive. A review's reviewer and check threads show
 * on their builder's line.
 */
export function flightLines(c: HomeContext): Map<Stage, Line[]> {
  const recent = (t: Thread) => isOpenStatus(t.status) || (t.status === "archived" && t.archivedAt !== undefined && c.now - t.archivedAt < deployedForMs);
  const lines = [
    ...c.items.filter((i) => i.thread === null).map((i) => itemLine(c, i)),
    ...c.projects.flatMap((p) => c.queuedIn(p.id)).map((q) => queuedLine(c, q)),
    ...c.threads.filter((t) => recent(t) && c.role(t) === "builder").map((t) => [t, threadLine(c, t)] as const).filter(([t, l]) => t.status !== "archived" || l.life.stage === "deployed").map(([, l]) => l),
  ];
  const placed = Map.groupBy(lines.filter((l) => l.life.stage !== null), (l) => l.life.stage!);
  for (const stage of placed.values()) stage.sort((a, b) => a.order - b.order);
  return placed;
}

/**
 * The lines each step lists: its own, and the work held for the person at it that has a card in Needs you, which
 * leads to that card. The held phase has no section of its own.
 */
export function flightRows(placed: Map<Stage, Line[]>, cards: ReadonlySet<string>): Map<Stage, Line[]> {
  const rows = new Map([...placed].filter(([stage]) => stage !== "held"));
  for (const l of placed.get("held") ?? []) {
    if (cards.has(l.key)) rows.set(l.life.at, [...rows.get(l.life.at) ?? [], { ...l, carded: true as const }].sort((a, b) => a.order - b.order));
  }
  return rows;
}

/** Work held for the person, as a line of the stack would show it. */
export const heldLine = (c: HomeContext, w: HeldWork): Line => w.kind === "item" ? itemLine(c, w.item) : w.kind === "queued" ? queuedLine(c, w.q) : threadLine(c, w.thread);


/** A line of the stack, a link to its preview, which for work in Needs you is its card there. */
function line(l: Line, peeked: string | null): Html {
  const [label, tone] = l.state;
  return html`<li${ownerAttrs(l.owned)}><a class="fl-row${l.dim && " dim"}" href="${peekHref(l.key)}" data-peek="${l.key}"${l.key === peeked && html` aria-current="true"`}>${dot(tone, label)}<span class="fl-title">${l.title}</span>${l.owned !== undefined && ownerName(l.owned)}<span class="fl-why" title="${l.life.why}">${l.life.why}</span><span class="fl-when">${l.carded ? html`<span class="tag tag-bad">needs you</span>` : l.when}</span></a></li>`;
}

/** The phases in order, each with its lines, as `flightRows` places them. */
export function flightStack(placed: Map<Stage, Line[]>, peeked: string | null): Html {
  return html`${stages.filter((s) => s.stage !== "held").map((s) => {
    const lines = placed.get(s.stage) ?? [];
    return html`<section class="phase${lines.length === 0 && " phase-empty"}" id="phase-${s.stage}" data-stage="${s.stage}" aria-labelledby="phase-${s.stage}-h">
<h3 class="phase-h" id="phase-${s.stage}-h" title="${s.means}"><span class="col-mark mark-${s.tone}" aria-hidden="true"></span>${s.label}<span class="count">${ownCount(lines.length, mineOf(lines))}</span></h3>
${lines.length > 0 && html`<ul class="fl-list">${lines.map((l) => line(l, peeked))}</ul>`}
</section>`;
  })}`;
}

/** How many lines the stack shows on their way, total and caller's own: held and deployed work is not counted. */
export function inFlightCounts(placed: Map<Stage, Line[]>): { all: number; mine: number } {
  let all = 0;
  let mine = 0;
  for (const [stage, lines] of placed) {
    if (stage === "held" || stage === "deployed") continue;
    all += lines.length;
    mine += mineOf(lines);
  }
  return { all, mine };
}
const mineOf = (lines: readonly Line[]) => lines.filter((l) => l.owned?.theirs !== true).length;

/** The key a preview goes by, which its close link and the stack's lines name. */
export const peekKey = (p: Peek) => p.kind === "thread" ? p.d.thread.id : p.kind === "queued" ? p.q.id : p.item.id;

const close = html`<a class="icon-btn peek-close" href="${pageUrls.home.href()}" data-peek="" aria-label="Close the preview" title="Close (Esc)">${icon("cross")}</a>`;

/** What moves the work on next, said once: what of it waits on the person, or what the step it is on does next, or what is given in its place. */
function next(life: Life, said?: Html): Html {
  const held = life.stage === "held";
  const labels = [...new Set(life.needs.map((n) => needLabels[needKind(n)]))];
  return html`<div class="peek-next${held && " held"}"><span class="peek-k">${held ? "Waits on you" : "Next"}</span>${said ?? html`<p>${held && labels.length > 0 && html`<b>${labels.join(", ")}.</b> `}${life.why.replace(/\.$/, "")}.</p>`}</div>`;
}

/** The latest reply of the thread's agent, or what it was last asked when it has not answered. */
function latest({ reply, asked }: Latest, now: number): Html {
  if (reply !== null) {
    return html`<div class="peek-reply"><p class="peek-k">Latest reply${reply.at !== null && html` <span class="dim">${ago(reply.at, now)}</span>`}</p><div class="peek-text">${prose(reply.text)}</div></div>`;
  }
  if (asked !== null) return html`<div class="peek-reply"><p class="peek-k">Last asked <span class="dim">${ago(asked.at, now)}</span></p><div class="peek-text">${prose(asked.text)}</div><p class="empty">No reply yet.</p></div>`;
  return html`<p class="empty">No conversation yet.</p>`;
}

/** What an item waits to start after and its brief, which its preview and its Needs you card show. */
export function itemBrief(c: HomeContext, i: PipelineItem): Html {
  // An item that became a thread previews as that thread, so one that waits on the person leads to its card.
  const after = i.after.map((id) => {
    const x = c.pipeline.get(id);
    return { key: x?.thread ?? id, title: x?.record.title ?? id };
  });
  return html`${after.length > 0 && html`<p class="peek-meta">After ${after.map((x, n) => html`${n > 0 && ", "}<a class="link" href="${peekHref(x.key)}" data-peek="${x.key}">${x.title}</a>`)}</p>`}
${i.brief === null ? html`<p class="empty">No brief.</p>` : html`<div class="peek-reply"><p class="peek-k">Brief</p><div class="peek-text">${prose(i.brief)}</div></div>`}`;
}

/** The preview: where the work is, what moves it on, its latest reply, and the way to its page. */
export function peekView(c: HomeContext, p: Peek | null): Html | false {
  if (p === null) return false;
  if (p.kind === "item") {
    const i = p.item;
    const project = c.projects.find((x) => x.id === i.project);
    const life = lifeOfItem(c, i);
    return html`<section class="peek" aria-labelledby="peek-h" data-peek-key="${i.id}">
<header class="peek-head"><span class="peek-proj">${i.project}<span class="dim"> item </span><code>${i.id}</code></span><h2 id="peek-h">${dot(phaseTone[i.phase.kind], i.phase.kind)}<span>${i.title}</span></h2>${i.thread !== null && html`<a class="btn btn-xs" href="${pageUrls.thread.href(i.thread)}">Open thread</a>`}${close}</header>
${lifeTrack(life, false)}
${next(life)}
${itemBrief(c, i)}
<p class="peek-meta">Added by ${i.addedBy} ${ago(i.addedAt, c.now)}, for ${i.worker === "worker" ? `${workerNames(resolveWorkerHarness(i.agent ?? undefined), c.harnesses).label}${i.model !== null ? `, ${i.model}` : ""}` : "the Nexus agent"}.</p>
${project !== undefined && itemActions(i, project)}
</section>`;
  }
  if (p.kind === "queued") {
    const q = p.q;
    const life = lifeOfThread(c, q.id);
    const [label, tone] = queuedLook(q);
    return html`<section class="peek" aria-labelledby="peek-h" data-peek-key="${q.id}">
<header class="peek-head"><span class="peek-proj">${q.project}</span><h2 id="peek-h">${dot(tone, label)}<span>${q.title}</span></h2><a class="btn btn-xs" href="${pageUrls.thread.href(q.id)}">Open thread</a>${close}</header>
${lifeTrack(life, false)}
${next(life, q.waits.every((w) => w.state === "landed") ? undefined : html`<ul class="peek-waits">${q.waits.map((w) => html`<li>${state(w.state, w.state === "landed" ? "ok" : w.state === "blocked" ? "bad" : "idle")} <a class="link" href="${peekHref(w.thread)}" data-peek="${w.thread}">${c.title(w.thread)}</a>: ${w.why}</li>`)}</ul>`)}
<p class="peek-meta">Starts on ${q.node} with ${q.resources.cpus} CPUs, ${q.resources.memoryGiB} GiB of memory and ${q.resources.diskGiB} GiB of disk.</p>
</section>`;
  }
  const { d } = p;
  const t = d.thread;
  const role = c.role(t);
  const life = role === "builder" ? lifeOfThread(c, t.id) : null;
  const [label, tone] = threadState(p.row, c.now);
  const r = d.review;
  const pr = d.pullRequests.find((x) => x.state === "open") ?? d.pullRequests.at(-1);
  return html`<section class="peek" aria-labelledby="peek-h" data-peek-key="${t.id}">
<header class="peek-head"><span class="peek-proj">${t.project}</span><h2 id="peek-h">${dot(tone, label)}<span>${t.title}</span></h2><a class="btn btn-xs btn-primary" href="${pageUrls.thread.href(t.id)}">Open thread</a>${close}</header>
${role === "builder" ? html`${lifeTrack(life!, false)}
${next(life!)}` : roleLine(c, t.id, role)}
<dl class="peek-facts">
<dt>State</dt><dd>${label}</dd>
${pr !== undefined && html`<dt>Pull request</dt><dd><a class="link" href="${pr.url}" target="_blank" rel="noreferrer">#${pr.number} ${pr.title}</a>${r !== null && r.rounds.length > 0 && html` <span class="dim">${roundOf(r)}</span>`}</dd>`}
<dt>Pylon</dt><dd>${state(...actualBadge[d.pylon.actualState])} <span class="dim">on</span> ${d.pylon.node}</dd>
</dl>
${latest(p.latest, c.now)}
</section>`;
}
