/**
 * The dashboard: server-rendered HTML pages for the control plane, served behind the API's own checks. A page
 * reads the registry the way the JSON API does, so the sidebar, the thread page and `GET /v1/threads/<id>` agree.
 *
 * Every page is the same console, laid out after Jetline's: threads by project on the left, the page in the middle,
 * and on a thread page an inspector on the right whose tabs show the checkout's changes, the previews and ports, and
 * the pylon with its outputs and sessions. A thread page's middle has tabs too: the conversation, and a diff for
 * each changed file opened from the inspector. Starting a thread and adding a project are dialogs every page carries.
 *
 * Every action goes through the JSON API from `dashboard/client.js`, because the API refuses state changes
 * without a JSON content type and an HTML form cannot send one. The client polls each page and swaps the regions
 * marked `data-live` that changed. A thread page also opens its stream, which sends the conversation region as the
 * run streams: whole when its shape changed, or else only the parts that grow in place, the partial answer and
 * each running tool. A worker thread's conversation is its transcript, shown in the same rows. The changes and
 * the diffs are read by the client from the JSON API, because each read reaches into the pylon and counts as a
 * human's visit, so they are read when asked for rather than with every poll.
 */
import type { ItemId, NodeName, Person, ProjectId, PylonId, TailnetNodeId, ThreadId } from "../../foundation/ids.ts";
import type { AgentView, QueuedThread, Thread, ThreadDetail, ThreadRow } from "../../contract/threads.ts";
import { queuedView } from "../queue.ts";
import { offeredBreakdowns, periods, periodStart, type Period } from "../usage.ts";
import type { NodeHealth } from "../../protocol/client.ts";
import type { Features } from "../features.ts";
import type { Review } from "../../contract/reviews.ts";
import { ok } from "../dashboard/view.ts";
import type { ClusterView, FoldContext, FoldView, HomeContext, Latest, LifeContext, NodeReading, Peek, ShellContext, ThreadContext, ThreadView } from "../dashboard/context.ts";
import { harnesses, withBuiltIns, workerNames, type HarnessDefinitions, type HarnessId } from "../../protocol/harnesses.ts";
import { needsCount, needsOf } from "../work.ts";
import { personNeeds, threadRole } from "../work-model.ts";
import { isOpenStatus, openStatuses } from "../reconcile.ts";
import { deployedForMs } from "../dashboard/lifecycle.ts";
import { asset } from "../dashboard/assets.ts";
import { findText, foldUrls, found, pageUrls, peekParam } from "../dashboard/contract.ts";
import { foldCap, notFound } from "../dashboard/shell.ts";
import { home, foldPage } from "../dashboard/home.ts";
import { usagePage } from "../dashboard/usage-page.ts";
import { clusterPage, freedSpanMs, liveReading, recentMs, recordedReading } from "../dashboard/cluster-page.ts";
import { releaseView } from "../releases.ts";
import { nodePylons } from "../pylon-tallies.ts";
import { itemThreads, itemView, threadStage } from "../pipeline.ts";
import { promptSenders } from "../inbox.ts";
import { claudeItems, conversationItems, type Item, type ShownWorker } from "../dashboard/items.ts";
import { readOnce } from "./read-once.ts";
import { landsOnItsOwn } from "../project.ts";
import { healthPage } from "../dashboard/health-page.ts";
import type { DoctorReport } from "../../contract/reports.ts";
import { threadPage, queuedPage } from "../dashboard/thread-page.ts";
import { liveStreams, type ItemsOf } from "../dashboard/live-frames.ts";
import type { SetupStore } from "../setups.ts";
import type { Log } from "../log-once.ts";
import type { ServerDetail, ThreadNeed } from "../wire.ts";
import type { ApiKit, RouteEntry } from "./kit.ts";
import { anyAllowed, landing, refusal, type Caller } from "./access.ts";
import { readHealth } from "./node-routes.ts";

type RequestCaller = Caller & { caller: TailnetNodeId };

/** The thread as the list would report it, from its detail, so its state agrees with the rest of the detail. */
const rowOf = (d: ThreadDetail): ThreadRow => ({ ...d.thread, attention: d.attention, desired: d.desired, pylon: d.pylon, pullRequestNumbers: d.pullRequests.map((pr) => pr.number) });

function latestOf(d: ThreadDetail, items: readonly Item[]): Latest {
  const reply = items.findLast((i) => i.kind === "agent" && i.text.trim() !== "");
  const asked = items.findLast((i) => i.kind === "user");
  return {
    reply: reply?.kind === "agent" ? { text: reply.text, at: d.thread.lastReplyAt } : null,
    asked: asked?.kind === "user" ? { text: asked.text, at: asked.at } : null,
  };
}

/** The start dialog's Claude Code section shows the caller's Claude Code first-prompt prefix, which is Claude-only. */
const claudeStartDialogHarness = "claude-code";

export function dashboardRoutes(
  kit: Pick<ApiKit, "registry" | "policy" | "detail" | "conversation" | "personAs" | "shared" | "answerRefusalOf" | "owns" | "viewsOf" | "rows" | "row" | "thread" | "agentOf" | "stream">,
  options: { features: Features; health(): DoctorReport | null; setups: Pick<SetupStore, "promptPrefixes">; harnessDefinitions?: HarnessDefinitions | undefined; log?: Log | undefined },
  nodeHealth: (name: NodeName) => Promise<NodeHealth>,
): readonly RouteEntry[] {
  const { registry, detail } = kit;
  const deploys = (r: Review) => options.features.reviews?.deploys(r) ?? false;
  const live = liveStreams();
  const log = options.log ?? ((message: string) => console.error(message));
  const loggedPrefixError = new Map<Person, unknown>();

  async function promptPrefixOf(person: Person | null): Promise<string | null> {
    if (person === null) return null;
    try {
      const prefixes = await options.setups.promptPrefixes(person);
      loggedPrefixError.delete(person);
      return prefixes?.[claudeStartDialogHarness] ?? null;
    } catch (err) {
      if (loggedPrefixError.get(person) !== err) {
        loggedPrefixError.set(person, err);
        log(`dashboard: ${(err as Error).message}`);
      }
      return null;
    }
  }

  /** A failed read shows in the conversation, so the rest of the page still says what the pylon is doing. */
  async function transcript(t: Thread): Promise<AgentView | Error | null> {
    if (t.status === "deleted") return null;
    return kit.conversation(t).catch((err: unknown) => err as Error);
  }

  /**
   * Shared shell data read once per render: projects, nodes, open threads plus recent/unsettled archives (needed for
   * both Home's Deployed column and the sidebar's kept-disk Needs-you count), closed counts, queued threads, and the
   * unstarted pipeline items. Heavy per-thread details are never read here; each page's loader reads only what that
   * page renders.
   */
  async function loadShell({ roles, identity }: RequestCaller, now = Date.now()) {
    const person = kit.personAs({ roles, identity });
    const promptPrefix = await promptPrefixOf(person);
    let prs: ReadonlyMap<ThreadId, number[]> | undefined;
    // The closed threads a page shows are few, so a render reads the rest of them only as counts.
    const threads = registry.threads.threads({ status: openStatuses, archivedSince: now - deployedForMs });
    const reads = readOnce(registry, threads);
    // The sidebar and the home table show the same threads, so their rows are read together once one is asked for.
    let listed: ReadonlyMap<ThreadId, ThreadRow> | undefined;
    const rows = new Map<ThreadId, ThreadRow>();
    const stages = new Map<ThreadId, ReturnType<LifeContext["stage"]>>();
    const stage = (id: ThreadId) => stages.get(id) ?? stages.set(id, threadStage(reads, id, now)).get(id)!;
    // registry.threads() is in the order registry.threads(project) is, so each project's keeps its order.
    const byProject: ReadonlyMap<string, readonly Thread[]> = Map.groupBy(threads.filter((t) => isOpenStatus(t.status)), (t) => t.project);
    const closed = registry.threads.closedCounts();
    const records = registry.pipeline.items();
    const started = records.length === 0 ? new Map<ItemId, ThreadId | null>() : itemThreads(reads, records);
    const items = records.filter((i) => started.get(i.id) === null).map((i) => itemView(reads, i, now));
    const queued: ReadonlyMap<string, readonly QueuedThread[]> = Map.groupBy(registry.queue.queuedThreads().filter((q) => q.status === "queued").map((q) => queuedView(reads, q)), (q) => q.project);
    const queuedIn = (project: string) => queued.get(project) ?? [];
    const shown = new Set(threads.map((t) => t.id));
    // An archive of any age whose pull request is open may have one no review will start for.
    const workThreads = () => [...threads, ...registry.prWatches.withOpenPr().filter((id) => !shown.has(id)).flatMap((id) => {
      const t = reads.threads.thread(id);
      return t?.status === "archived" ? [t] : [];
    })];
    const work = () => ({ registry: reads, now, threads: workThreads(), items, queuedIn, stage });
    const shell = (count: number): ShellContext => ({
      now,
      shared: kit.shared,
      promptPrefix,
      projects: registry.projects.projects(),
      nodes: registry.nodes.nodes(),
      image: registry.images.currentImage(),
      health: registry.health.healthView(),
      threadsIn: (project) => byProject.get(project) ?? [],
      closedIn: (project) => closed.get(project as ProjectId) ?? { archived: 0, deleted: 0 },
      queuedIn,
      needsCount: count,
      row: (t) => (listed ??= new Map(kit.rows(threads).map((row) => [row.id, row]))).get(t.id) ?? rows.get(t.id) ?? rows.set(t.id, kit.row(t)).get(t.id)!,
      find: (t) => findText(t, (prs ??= registry.prWatches.prNumbers()).get(t.id)),
      thread: reads.threads.thread,
    });
    return { person, threads, reads, records, started, items, stage, work, shell };
  }

  /** Cheap context for `/usage`, `/health`, and 404s: counts sidebar needs without building any thread detail. */
  const shellContext = async (r: RequestCaller, now = Date.now()): Promise<ShellContext> => {
    const base = await loadShell(r, now);
    return base.shell(needsCount(base.work()));
  };

  /** Fold pages (`/threads/closed`, `/threads/quiet`): shell plus viewer for Mine/Everyone ownership markers. */
  const foldContext = async (r: RequestCaller, now = Date.now()): Promise<FoldContext> => {
    const base = await loadShell(r, now);
    return { ...base.shell(needsCount(base.work())), viewer: kit.shared ? base.person : null };
  };

  /** Cluster page: shell plus lazy per-thread lifecycle for whichever builder pylons the picked node runs. */
  const clusterContext = async (r: RequestCaller, now = Date.now()): Promise<{ c: LifeContext; role(t: Thread): ReturnType<typeof threadRole> }> => {
    const base = await loadShell(r, now);
    const details = new Map<ThreadId, readonly ThreadNeed[]>();
    const views = () => kit.viewsOf(base.reads);
    const needsFor = (id: ThreadId): readonly ThreadNeed[] => {
      const cached = details.get(id);
      if (cached !== undefined) return cached;
      const t = base.reads.threads.thread(id);
      if (t === undefined) return [];
      const found = personNeeds(base.reads, t, now);
      const list: ThreadNeed[] = found.length === 0 ? [] : found.map((n) => ({ ...n, d: views().detail(t) }));
      details.set(id, list);
      return list;
    };
    const c: LifeContext = {
      ...base.shell(needsCount(base.work())),
      stage: base.stage,
      review: base.reads.reviews.review,
      needsFor,
    };
    return { c, role: (t) => threadRole(base.reads, t) };
  };

  /** Thread and queued-thread pages: shell plus caller rights and the rendered thread's own needs (never other threads' details). */
  const threadContext = async (r: RequestCaller, now = Date.now(), ownDetail?: ServerDetail): Promise<{ c: ThreadContext; itemOf(thread: ThreadId): ReturnType<typeof itemView> | undefined }> => {
    const base = await loadShell(r, now);
    let reviews: readonly Review[] | undefined;
    const ownNeeds: readonly ThreadNeed[] = ownDetail === undefined ? []
      : personNeeds(base.reads, ownDetail.thread, now).map((n) => ({ ...n, d: ownDetail }));
    const c: ThreadContext = {
      ...base.shell(needsCount(base.work())),
      caller: r.caller,
      viewer: kit.shared ? base.person : null,
      harnesses: options.harnessDefinitions ?? harnesses,
      deploys,
      landRefusal: !kit.policy.landingEnabled ? "landing off" : options.features.reviews === null ? "no review loop" : refusal(r.roles, landing) === null ? null : "not a deployer",
      answerRefusal: (question) => kit.answerRefusalOf(r, question),
      owns: (id) => kit.owns(id, r),
      reviews: () => reviews ??= registry.reviews.reviews(),
      title: (id) => base.reads.threads.thread(id)?.title ?? base.reads.queue.queuedThread(id)?.title ?? id,
      stage: base.stage,
      review: base.reads.reviews.review,
      needsFor: (id) => ownDetail !== undefined && id === ownDetail.thread.id ? ownNeeds : [],
    };
    const itemOf = (thread: ThreadId) => {
      const record = base.records.find((i) => base.started.get(i.id) === thread);
      return record === undefined ? undefined : itemView(registry, record, now);
    };
    return { c, itemOf };
  };

  /** Home page: full inbox (with card details), pipeline items, and open + recently-archived threads. */
  const homeContext = async (r: RequestCaller, now = Date.now()): Promise<HomeContext> => {
    const base = await loadShell(r, now);
    let reviews: readonly Review[] | undefined;
    const needs = needsOf(base.work(), kit.viewsOf(base.reads).detail);
    const pipeline = new Map(base.records.map((record) => [record.id, { record, thread: base.started.get(record.id)! }]));
    return {
      ...base.shell(needs.length),
      caller: r.caller,
      viewer: kit.shared ? base.person : null,
      harnesses: options.harnessDefinitions ?? harnesses,
      deploys,
      landRefusal: !kit.policy.landingEnabled ? "landing off" : options.features.reviews === null ? "no review loop" : refusal(r.roles, landing) === null ? null : "not a deployer",
      answerRefusal: (question) => kit.answerRefusalOf(r, question),
      owns: (id) => kit.owns(id, r),
      threads: base.threads,
      needs,
      pipeline,
      items: base.items,
      reviews: () => reviews ??= registry.reviews.reviews(),
      title: (id) => base.reads.threads.thread(id)?.title ?? base.reads.queue.queuedThread(id)?.title ?? id,
      stage: base.stage,
      review: base.reads.reviews.review,
      needsFor: (id) => needs.filter((n): n is ThreadNeed => n.kind !== "held" && n.d.thread.id === id),
      role: (t) => threadRole(base.reads, t),
    };
  };

  const offline = () => new Set(registry.nodes.nodes().filter((n) => n.state === "offline").map((n) => n.name));
  const homePage = (c: HomeContext, dialogs: Parameters<typeof home>[2], peek: Peek | null = null, card: string | null = null) =>
    ok(home(c, { offline: offline() }, dialogs, peek, card));

  /** A conversation's items. Only a worker's transcript reads the thread's questions and who typed its prompts. */
  const itemsOf = (thread: ThreadId, worker: ShownWorker | null): ItemsOf => (view) =>
    view.kind === "worker" ? claudeItems(view.view, registry.questions.questions(thread), thread, promptSenders(registry, thread), worker ?? unnamed(thread)) : conversationItems(view.view, thread);
  const itemsFor = (thread: ThreadId, view: AgentView | Error | null, worker: ShownWorker | null): readonly Item[] => view === null || view instanceof Error ? [] : itemsOf(thread, worker)(view);
  const unnamed = (thread: ThreadId): never => { throw new Error(`${thread} has a worker's transcript and no worker`); };
  /** The thread's worker as the definitions its pylon booted with describe it, as its driver is found (claude-launch.ts). */
  const shownWorker = (t: Thread, worker: { harness: HarnessId; model: string | null } | undefined): ShownWorker | null => {
    if (worker === undefined) return null;
    const known = withBuiltIns(registry.threads.pylon(t.pylonId)?.boot.harnesses);
    return { ...workerNames(worker.harness, known), model: worker.model, terminal: known[worker.harness]?.worker?.driver === "terminal" };
  };

  /**
   * The Cluster page with this node picked: what its probe reads of its host now, or why it could not. The API takes a
   * control report only from the control node, so the node that holds one is the control node.
   */
  const cluster = async (r: RequestCaller, name: NodeName) => {
    const refused = refusal(r.roles, readHealth);
    const now = Date.now();
    const health = refused ?? await nodeHealth(name).catch((err: unknown) => err as Error);
    const { c, role } = await clusterContext(r, now);
    const control = registry.releases.releaseReports().find((x) => x.role === "control")?.node;
    const freed = registry.cleanup.freedSince(c.now - freedSpanMs);
    const reading = (node: NodeName): NodeReading => node === name ? health instanceof Error ? { kind: "failed", error: health.message } : liveReading(health)
      : refused !== null ? { kind: "refused" } : recordedReading(registry.nodeMetrics.nodeMetrics(node, c.now - recentMs, c.now, c.now), c.now);
    const view: ClusterView = {
      name, health, sample: registry.nodeMetrics.latestHealthSample(name),
      release: releaseView(registry, c.nodes.find((n) => n.name === control)?.tailnetNodeId, c.now),
      nodes: c.nodes.map((node) => ({ node, reading: reading(node.name), pylons: nodePylons(registry, node), freed: freed.get(node.name) ?? null })),
      // Only the pylons the node's probe lists have a row, so the node's past pylons are not read.
      pylonThreads: new Map(health instanceof Error || health.pylons === null ? [] : registry.threads.pylonsWithThreadsAmong(name, health.pylons.map((p) => p.pylonId as PylonId))
        .map(({ pylon, thread }) => [pylon.pylonId, { thread: thread.id, builder: role(thread) === "builder" }])),
    };
    return clusterPage(c, view);
  };

  /** The thread, queued thread or item the home page previews, with a thread's conversation as its page reads it. */
  async function peekOf(key: string | null, now: number): Promise<Peek | null> {
    if (key === null || key === "") return null;
    const thread = registry.threads.thread(key as ThreadId);
    if (thread !== undefined) {
      const view = await transcript(thread);
      const d = detail(registry.threads.thread(thread.id)!);
      return { kind: "thread", d, row: rowOf(d), latest: latestOf(d, itemsFor(thread.id, view, shownWorker(thread, d.worker))) };
    }
    const queued = registry.queue.queuedThread(key as ThreadId);
    if (queued !== undefined && queued.status === "queued") return { kind: "queued", q: queuedView(registry, queued) };
    const item = registry.pipeline.item(key as ItemId);
    return item === undefined ? null : { kind: "item", item: itemView(registry, item, now) };
  }

  return [
    ["GET", pageUrls.home.pattern, anyAllowed, async (_, r) => {
      const now = Date.now();
      const peek = await peekOf(r.query.get(peekParam), now);
      return homePage(await homeContext(r, now), {}, peek, r.query.get("card"));
    }],
    ["GET", pageUrls.newThread.pattern, anyAllowed, async (_, r) => homePage(await homeContext(r), { start: { project: r.query.get("project") } })],
    ["GET", pageUrls.newProject.pattern, anyAllowed, async (_, r) => homePage(await homeContext(r), { addProject: true })],
    ["GET", pageUrls.usage.pattern, anyAllowed, async (_, r) => {
      const c = await shellContext(r);
      const query = r.query.get("period") ?? "";
      const period = Object.hasOwn(periods, query) ? query as Period : "7d";
      const project = (r.query.get("project") || null) as ProjectId | null;
      return ok(usagePage(c, { period, project, report: registry.usage.usageReport({ since: periodStart(period, c.now), project, by: offeredBreakdowns(kit.shared) }) }));
    }],
    // The pipeline's items show on the home page's work in flight now, and on their threads.
    ["GET", pageUrls.pipeline.pattern, anyAllowed, () => ({ status: 303, headers: { location: pageUrls.home.inFlight() }, body: "" })],
    ["GET", pageUrls.cluster.pattern, anyAllowed, async (_, r) => {
      const first = registry.nodes.nodes()[0];
      if (first === undefined) return { ...ok(notFound(await shellContext(r), "No nodes yet.")), status: 404 };
      return ok(await cluster(r, first.name));
    }],
    ["GET", pageUrls.health.pattern, anyAllowed, async (_, r) => ok(healthPage(await shellContext(r), options.health()))],
    ...(["closed", "quiet"] as const).map((kind): RouteEntry => ["GET", foldUrls[kind].pattern, anyAllowed, async (_, r) => {
      const c = await foldContext(r);
      const id = r.query.get("project");
      const project = id === null ? null : registry.projects.project(id as ProjectId);
      if (project === undefined) return { ...ok(notFound(c, `No project ${id!}.`)), status: 404 };
      const asked = Number(r.query.get("page"));
      const page = Number.isInteger(asked) && asked > 0 ? asked : 1;
      const cancelled = kind === "quiet" ? [] : registry.queue.queuedThreads().filter((q) => q.status === "archived" || q.status === "deleted").toSorted((a, b) => b.createdAt - a.createdAt).map((q) => queuedView(registry, q));
      const query = r.query.get("q")?.trim() ?? "";
      const closed = (of: string) => kind === "quiet" ? { shown: [], total: 0 } : registry.threads.newestThreads(
        { project: of as ProjectId, status: ["archived", "deleted"], ...query === "" ? {} : { match: (t) => found(c.find(t), query) } }, { size: foldCap, index: page - 1 });
      const fold: FoldView = { project: project?.id ?? null, projects: project === null ? registry.projects.projects({ removed: kind === "closed" }) : [project], offline: offline(), cancelled, closed };
      return ok(foldPage(c, kind, fold, page, query));
    }]),
    ["GET", pageUrls.thread.pattern, anyAllowed, async (m, r) => {
      const thread = registry.threads.thread(m[1]! as ThreadId);
      if (thread === undefined) {
        const queued = registry.queue.queuedThread(m[1]! as ThreadId);
        if (queued !== undefined && queued.status !== "started") return ok(queuedPage((await threadContext(r)).c, queuedView(registry, queued)));
        return { ...ok(notFound(await shellContext(r), `No thread ${m[1]!}.`)), status: 404 };
      }
      // The reply known before this read is a safe watermark even if another turn ends during it. A worker's
      // transcript is as of its last read that reached its end, which holds the reply only if it started after the
      // reply was recorded.
      const view = await transcript(thread);
      const repliedAt = view !== null && !(view instanceof Error) && view.kind === "worker" && (view.view.readAt ?? 0) < (thread.lastReplyAt ?? 0) ? null : thread.lastReplyAt;
      // After the read, so the facts are no older than the conversation, and a thread deleted meanwhile shows none.
      const d = detail(registry.threads.thread(thread.id)!);
      const t = d.thread;
      const shown = t.status === "deleted" ? null : view;
      const worker = shownWorker(t, d.worker);
      const { c, itemOf } = await threadContext(r, Date.now(), d);
      const page: ThreadView = {
        d, row: rowOf(d), node: registry.nodes.node(d.pylon.node)!, role: threadRole(registry, t), agent: registry.threads.agent(t), worker,
        usage: registry.usage.usageReport({ since: null, thread: t.id }).total, view: shown, items: itemsFor(t.id, shown, worker), renderedReplyAt: repliedAt,
        nudged: registry.nudges.nudge(t.id)?.state === "person", lands: landsOnItsOwn(registry.projects.project(t.project)?.autoReview),
        queuedAfter: registry.queue.queuedThread(t.id)?.after ?? null, item: itemOf(t.id),
      };
      return ok(threadPage(c, page, r.query.has("streaming")));
    }],
    ["GET", pageUrls.threadStream.pattern, anyAllowed, ([, id], { caller }) => {
      const t = kit.thread(id!, { status: "kept" });
      const agent = kit.agentOf(t);
      const worker = shownWorker(t, registry.threads.claudeWorker(t.id));
      const reader = live(t, worker, itemsOf(t.id, worker));
      return { stream: (res) => kit.stream(res, caller, t, () => agent.watch(t), reader.frames, reader.leave) };
    }],
    ["GET", pageUrls.node.pattern, anyAllowed, async (m, r) => {
      const name = m[1]! as NodeName;
      if (registry.nodes.node(name) === undefined) return { ...ok(notFound(await shellContext(r), `No node ${name}.`)), status: 404 };
      return ok(await cluster(r, name));
    }],
    ["GET", pageUrls.asset.pattern, anyAllowed, async (m, r) => {
      const served = asset(m[1]!);
      if (served === undefined) return { ...ok(notFound(await shellContext(r), `No asset ${m[1]!}.`)), status: 404 };
      // Pages link each asset with its hash, and a chunk's name has its hash, so neither URL ever changes and the
      // phone keeps it.
      const cache = served.version === null || r.query.get("v") === served.version ? "public, max-age=31536000, immutable" : "no-cache";
      return { status: 200, headers: { "content-type": served.type, "cache-control": cache, "x-content-type-options": "nosniff" }, body: served.body, encode: served.encode };
    }],
  ];
}
