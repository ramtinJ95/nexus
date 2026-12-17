import { queuedState, usageLimitText, type Placement, type QueuedThread, type Room, type ShownThread, type ThreadDetail, type ThreadRow, type ThreadSetup, type Wait } from "../contract/threads.ts";
import { tokenColumns, tokenCount, type UsageTotals } from "../contract/usage.ts";
import type { Question } from "../contract/reviews.ts";
import { handoffLine } from "../contract/handoff.ts";
import { fenceText } from "../contract/handback.ts";
import { reservedNames } from "../contract/reserved.ts";
import type { Changes, Listing, Preview } from "../contract/pylon.ts";
import { when, table, clip, type Tone } from "./format.ts";
import { needsPerson } from "../contract/attention.ts";
import { gib } from "../util/gib.ts";
import { operator } from "../foundation/ids.ts";
import { workerHarness, workerNames } from "../protocol/harnesses.ts";
import { withoutControlChars } from "../util/control-chars.ts";

const roomText = (r: Room) => `${gib(r.memoryGiB)} GiB memory, ${r.cpus} CPUs and ${gib(r.diskGiB)} GiB disk left`;
function placementText(p: Placement): string {
  switch (p.how) {
    case "default": return `${p.node}, the project's default node`;
    case "named": return `${p.node}, as the start named`;
    case "auto": return [`auto chose ${p.node}, which had the most room left after this pylon`,
      ...p.weighed.map((w) => "left" in w ? `${w.node} had ${roomText(w.left)}` : `${w.node} ${w.refused}`)].join("; ");
  }
}

/** A fresh boot's reason may end in a failed build's log, which only --json prints. */
function setupText(s: ThreadSetup): string {
  switch (s.how) {
    case "template": return `from template ${s.template}, built ${when(s.builtAt)}, then checked out ${s.commit.slice(0, 12)}`;
    case "fresh": return `fresh boot runs .nexus/setup, because ${s.reason.split("\n")[0]}${s.building === undefined ? "" : `; ${s.building} builds for the next thread`}`;
  }
}

/** A Claude worker's ask has a line per question it asks, and no options of its own. */
export function questionText(q: Question): string {
  const [first, ...rest] = q.text.split("\n");
  return [
    `question ${q.id}: ${first}`,
    ..."ask" in q ? rest.map((line) => `  ${line}`) : [],
    ...q.options.length === 0 ? [] : [`  options: ${q.options.map((o) => JSON.stringify(o)).join(", ")}`],
    ...q.reserved === null ? [] : [`  reserved: ${reservedNames[q.reserved]}`],
    q.withdrawn !== undefined ? `  withdrawn when the thread was archived ${when(q.withdrawn.at)}`
      : q.answer !== null ? `  answered ${JSON.stringify(q.answer.option)} by ${q.answer.by} ${when(q.answer.at)}` : q.answerer === "deployer" ? "  needs a deployer" : "  needs you",
  ].join("\n");
}

function judgmentText(j: ThreadDetail["judgments"][number]): string {
  return [
    `judgment of failure ${j.failure} on ${j.node}: ${j.verdict === null ? "no verdict yet" : `${j.verdict.answer}, by the ${j.verdict.by}: ${j.verdict.why}`}`,
    `  ${j.outcome ?? (j.question !== null ? `waits for your answer to question ${j.question}` : j.verdict === null ? `judging since ${when(j.startedAt)}` : "Nexus acts on it")}`,
  ].join("\n");
}

function deathLines(t: ThreadDetail["thread"], resume: ThreadDetail["resume"]): string[] {
  if (t.turnDied === undefined) return [];
  const of = resume != null && resume.turn >= t.turnDied.at ? resume : null;
  if (of?.state === "person") return [`turn died, and Nexus does not resume it: ${of.why} Write to it to resume it`];
  const then = of === null ? "" : of.state === "waiting" ? `; Nexus resumes it ${when(of.due)}, ${of.count} in a row`
    : of.state === "answered" ? "; you wrote to it since, so Nexus waits for the turn your message starts" : `; Nexus resumed it, ${of.count} in a row`;
  return [`turn died: ${t.turnDied.reason}, ${when(t.turnDied.at)}${then}`];
}

/** The thread's total and each column, as the dashboard's thread page words its Tokens line. */
const tokensText = (u: UsageTotals) => u.calls === 0 ? "none counted"
  : `${tokenCount(u.total)} (${tokenColumns.filter((col) => col.field !== "total").map((col) => `${col.short} ${tokenCount(u[col.field])}`).join(", ")})`;

const isOperatorOwned = (owner: string | undefined) => (owner ?? operator) === operator;
/**
 * A preview's title or description for a terminal. The control plane strips their control characters as it reads the
 * row (pylon-store.ts), and one from before it did sends the row as stored, so the last code before the terminal
 * strips them too. A control plane from before titles sends none.
 */
const previewText = (text: string | null | undefined) => text == null ? "" : withoutControlChars(text);
const previewName = (v: Pick<Preview, "service" | "title">) => {
  const title = previewText(v.title);
  return title.length === 0 ? v.service : `${title} (${v.service})`;
};

export function detailText({ thread: t, pylon: p, agent, sessions, previews, ports, outputs, prWatch, pullRequests, worker, resume, noChange, attention, questions, judgments, planning, said, usage }: ShownThread): string {
  const observed = p.observedAt === null ? "" : `, observed ${when(Date.parse(p.observedAt))}`;
  return [
    `${t.id}  ${t.title}`,
    `project: ${t.project}`,
    ...isOperatorOwned(t.owner) ? [] : [`owner: ${t.owner}`],
    ...planning ? ["planning: its proposed items become questions you accept or reject"] : [],
    ...t.standingRulesRevision === undefined ? [] : [`standing rules: revision ${t.standingRulesRevision} of the project's, sent with its first message`],
    ...(worker === undefined ? [] : [`${workerNames(worker.harness).short} worker: ${worker.state}, model ${worker.model ?? "unknown"}`, ...(worker.message === undefined ? [] : [`failed: ${worker.message}`])]),
    ...worker?.handoff === undefined ? [] : [`handoff: ${handoffLine(worker.handoff, worker.state === "seeding")}`],
    ...worker?.handback === undefined ? [] : [`handing back: until ${when(worker.handback.until)}, ${fenceText}`],
    `attention: ${attention ?? "none"}`,
    ...deathLines(t, resume),
    ...noChange === null ? [] : [`outcome: needs no change, so it opened no pull request: ${noChange}`],
    ...t.usageLimit === undefined ? [] : [`usage limit: ${usageLimitText(t.usageLimit, Date.now())}. \`nexus send ${t.id} continue\` resumes it once the limit resets`],
    `status: ${t.status}${t.working ? ", agent working" : ""}`,
    // A control plane older than 0.103.0 serves no totals.
    ...usage === undefined ? [] : [`tokens: ${tokensText(usage)}`],
    ...!said.ownerLeft ? [] : [`archived: ${said.ownerLeft}`],
    `pylon: ${p.id} on ${p.node}, ${p.actualState}${observed}`,
    ...p.held === undefined || !said.held ? [] : [`held: since ${when(p.held.since)}. ${said.held}`],
    ...t.awaitingFirstBoot !== true || t.status === "archived" || t.status === "deleted" ? [] : [`waiting: started ${when(t.createdAt)} and not booted yet. It boots once it has room, however long that takes, until it is archived or deleted`],
    ...p.notAnswering === undefined || !said.guest ? [] : [`guest: not answering since ${when(Date.parse(p.notAnswering.since))}, ${said.guest}`],
    ...!said.disk ? [] : [`disk: ${said.disk}`],
    ...!said.usage ? [] : [`usage: ${said.usage}`],
    ...t.status === "archived" || t.status === "deleted" ? [] : [`attach: nexus attach ${t.id}`],
    `size: ${p.resources.cpus} CPUs, ${p.resources.memoryGiB} GiB memory, ${p.resources.diskGiB} GiB disk${p.resources.nestedVirtualization === true ? ", nested virtualization" : ""}`,
    ...t.placement === undefined ? [] : [`placement: ${placementText(t.placement)}`],
    ...t.setup === undefined ? [] : [`setup: ${setupText(t.setup)}`],
    ...(p.grantsOutdated ? ["grants: older than project; start a new thread to apply current grants (archive/unarchive keeps these grants)"] : []),
    ...p.failed === null ? [] : [`failed: ${p.failed.replaceAll("\n", "\n  ")}`],
    ...p.retryRefused === null ? [] : [`retry refused: ${p.retryRefused}`],
    ...(agent?.parkedTasks ?? 0) === 0 ? [] : [`parked: the restart limit ended the run. \`nexus retry ${t.id}\` continues it`],
    // A session in no terminal is closed by its ID.
    ...sessions.map((s) => `session: ${s.harness}${s.title === null ? "" : ` ${JSON.stringify(s.title)}`} ${s.terminal === null ? `as ${s.id}` : `in terminal ${s.terminal}`}, ${s.state === "paused" ? said.paused
      : s.state === "failed" ? `failed: ${s.message}` : s.status}`),
    ...previews.flatMap((v) => {
      const description = previewText(v.description);
      return [
        `preview: ${previewName(v)} at ${v.url}${v.failed !== null ? `, not ready: ${v.failed}` : v.ready ? "" : ", not ready"}`,
        ...description.length === 0 ? [] : [`  ${description}`],
      ];
    }),
    ...(ports ?? []).map((l) => `port: ${l.port}${l.service === null ? "" : `, service ${l.preview?.title == null ? l.service : previewName(l.preview)}`}${l.preview === null ? "" : `, previewed at ${l.preview.url}`}`),
    said.prWatch,
    ...prWatch.enabled && prWatch.error ? [prWatch.error] : [],
    ...pullRequests.map((pr) => `PR #${pr.number}: ${pr.title} — ${pr.state}, checks ${pr.checks}, review ${pr.review} ${pr.url}`),
    ...said.review ?? [],
    ...questions.map(questionText),
    ...judgments.map(judgmentText),
    ...outputs.map((o) => `output: ${o.kind} ${o.ref}`),
  ].join("\n");
}

export function portsText(ports: ThreadDetail["ports"], id: string): string {
  if (ports === null) return "The pylon's listening ports could not be read.";
  if (ports.length === 0) return "No listening ports.";
  return [
    table(["Port", "Service", "Preview"], ports.map((l) => [String(l.port), l.preview?.title != null ? previewName(l.preview) : l.service ?? "-", l.preview === null ? "-" : `${l.preview.url}${l.preview.failed !== null ? ` (not ready: ${l.preview.failed})` : l.preview.ready ? "" : " (not served yet)"}`])),
    ...ports.some((l) => l.preview === null) ? [`\`nexus preview ${id} <port>\` publishes a port.`] : [],
  ].join("\n");
}

export function listingText(l: Listing): string {
  const where = l.path === "" ? "the checkout" : l.path;
  if (l.entries.length === 0) return `${where} is empty.`;
  return [
    // A directory has no size, so its padding is trimmed.
    table(["Name", "Size"], l.entries.map((e) => [e.kind === "dir" ? `${e.name}/` : e.kind === "symlink" ? `${e.name}@` : e.name, e.size === null ? "" : String(e.size)])).replace(/ +$/gm, ""),
    ...l.truncated ? [`Only the first ${l.entries.length} entries of ${where} are listed.`] : [],
  ].join("\n");
}

export function changesText(c: Changes): string {
  const { kind, commit } = c.base;
  const since = kind === "turn" ? `the latest turn began, ${commit?.slice(0, 12)}` : kind === "start"
    ? commit === null ? "the pylon booted an empty repository" : `the commit the pylon booted at, ${commit.slice(0, 12)}`
    : commit === null ? "HEAD, which names no commit yet" : `HEAD, ${commit.slice(0, 12)}`;
  if (c.files.length === 0) return `No changes since ${since}.`;
  return [
    `Changes since ${since}:`,
    table(["Status", "Lines", "Path"], c.files.map((f) => [f.status, f.additions === null ? "binary" : `+${f.additions} -${f.deletions}`, f.oldPath === null ? f.path : `${f.path} (from ${f.oldPath})`])),
    ...c.truncated ? [`Only the first ${c.files.length} files are listed.`] : [],
  ].join("\n");
}

const waitText = (w: Wait) => `${w.state === "waiting" ? "waits for" : w.state === "landed" ? "landed" : "blocked by"} ${w.thread}: ${w.why}`;
const queuedRow = (q: QueuedThread, owners: boolean) => {
  const next = q.waits.find((w) => w.state === "blocked") ?? q.waits.find((w) => w.state === "waiting");
  return [q.id, queuedState(q), next === undefined ? `${q.blocked ? "refused" : "starting"}${q.lastError === null ? "" : `: ${clip(q.lastError, 80)}`}` : waitText(next), q.node, q.project, when(q.createdAt), ...owners ? [q.owner ?? "-"] : [], q.title];
};

/** A queued thread a start refused or another thread blocks waits on the person. */
export const queuedTable = (queued: readonly QueuedThread[], colour: boolean, owners = false) =>
  table(["Queued", "State", "Waits", "Node", "Project", "Queued at", ...owners ? ["Owner"] : [], "Title"],
    queued.map((q) => queuedRow(q, owners)), (i) => colour && queued[i]!.blocked ? "failed" : null);

export function queuedText(q: QueuedThread): string {
  const { cpus, memoryGiB, diskGiB } = q.resources;
  return [
    `${q.id}  ${q.title}`,
    `project: ${q.project}`,
    ...isOperatorOwned(q.owner) ? [] : [`owner: ${q.owner}`],
    `status: ${queuedState(q)}`,
    `node: ${q.node === "auto" ? "auto, the node with the most room once it starts" : q.node}`,
    `worker: ${q.worker === "worker" ? `${workerNames(workerHarness(q.harness)).short} worker, model ${q.model ?? "unknown"}` : "Nexus agent"}`,
    `size: ${cpus} CPUs, ${memoryGiB} GiB memory, ${diskGiB} GiB disk`,
    ...q.branch === null ? [] : [`branch: ${q.branch}`],
    ...q.commit === null ? [] : [`commit: ${q.commit}`],
    ...q.prompt === null ? [] : [`${q.worker === "worker" ? "prompt" : "first message"}: ${clip(q.prompt.split("\n").find((line) => line.trim() !== "")?.trim() ?? "", 120)}`],
    ...q.waits.map(waitText),
    ...q.startNow === null ? [] : [`start-queued by ${q.startNow.by} ${when(q.startNow.at)}, so it starts without waiting`],
    ...q.lastError === null ? [] : [`last start attempt: ${q.lastError}`],
    ...q.status === "queued" && q.blocked ? [`nexus start-queued ${q.id} starts it now; nexus archive ${q.id} cancels it.`] : [],
    ...q.status === "archived" ? [`nexus unarchive ${q.id} queues it again.`] : [],
  ].join("\n");
}

const threadTone = (t: ThreadRow): Tone | null => t.attention === "failed" || t.pylon.failed !== null ? "failed" : needsPerson(t.attention) ? "attention" : null;

export function threadsText(threads: readonly ThreadRow[], queued: readonly QueuedThread[], colour: boolean, owners = false): string {
  if (threads.length === 0 && queued.length === 0) return "No threads.";
  const now = Date.now();
  const rows = threads.map((t) => [t.id, t.status, t.attention ?? "-", t.usageLimit !== undefined ? usageLimitText(t.usageLimit, now) : t.working ? "working" : "-",
    t.pylon.actualState, t.project, t.lastReplyAt === null ? "no reply yet" : when(t.lastReplyAt, now), ...owners ? [t.owner ?? "-"] : [], t.title]);
  return [
    ...threads.length === 0 ? [] : [table(["Thread", "Status", "Attention", "Run", "Pylon", "Project", "Last reply", ...owners ? ["Owner"] : [], "Title"], rows, (i) => colour ? threadTone(threads[i]!) : null)],
    ...queued.length === 0 ? [] : [queuedTable(queued, colour, owners)],
  ].join("\n\n");
}
