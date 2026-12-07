/**
 * The control plane's HTTP API for the dashboard and the CLI. JSON in and out.
 *
 * Each thread's agent is a conversation in the control plane's harness, a Claude Code worker in its pylon, or none, as
 * the registry's `agent` says, and thread-agent.ts holds what each kind does. The API creates a harness conversation
 * with the thread, forwards messages, aborts and retries to it, and serves its view. A Claude worker's messages are
 * typed into its session, and its view is its transcript as claude-conversation.ts reads it.
 *
 * A thread's conversation also streams, as server-sent events: its view, or a Claude worker's transcript, for the
 * CLI, and the thread page's conversation for the dashboard. Each stream holds one watch, on the harness or on a
 * Claude worker's transcript, and sends what changed since its last event, so a slow client gets fewer, larger
 * events and never holds the harness up.
 *
 * A thread's pylon also gives a terminal on its Herdr Core, over a WebSocket on the attach route, which
 * control/attach.ts serves.
 *
 * Like the probe, it trusts tailnet identity: each caller's stable node ID, from tailscaled's whois, must be
 * on the allowlist. The API writes only what a human asks for. Every change that can move a pylon
 * wakes the loop for its node, so a start or a dashboard visit acts within one pass rather than 5 seconds.
 */
import { DeployDraining, isDraining, type TurnGate } from "../drain.ts";
import { answerLocalHealth, runningCommit } from "../../deploy/health.ts";
import { version } from "../../version.ts";
import { once } from "node:events";
import { createServer as createHttpsServer } from "node:https";
import { TLSSocket } from "node:tls";
import type { Certificate } from "../../node-base/tailscaled.ts";
import { createServer, STATUS_CODES, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocketServer, type WebSocket } from "ws";
import type { NodeName, TailnetNodeId, ThreadId } from "../../ids.ts";
import { probeError, type ProbeError } from "../../protocol/http.ts";
import { runningNode, runsSealed } from "../locator.ts";
import { applyArgv, placesOf, recordSeed, seedPipe } from "../handoff.ts";
import { maxFileBytes, seedRoute } from "../../contract/handoff.ts";
import type { ByteStream } from "../../protocol/streams.ts";
import type { NodeHealth, ProbeClient } from "../../protocol/client.ts";
import type { TailnetCaller, TailnetIdentity, WhoisCaller, WhoisNode } from "../../node-base/tailscaled.ts";
import { joinNode, joinRequestSchema } from "../join.ts";
import type { Registry } from "../registry.ts";
import type { JoinedNode } from "../node-store.ts";
import type { PortRange, StoredPylon, Thread } from "../thread-store.ts";
import type { ClaudeConversations } from "../claude-conversation.ts";
import { noConversation, threadAgents, type ThreadAgents, type ThreadHarness } from "../thread-agent.ts";
import type { Whoami } from "../wire.ts";
import { attachRoute, parseAttachQuery } from "../../contract/attach-parse.ts";
import { apiKeepAliveMs } from "../../contract/route.ts";
import { perSocket } from "../../util/per-socket.ts";
import { openTerminal } from "../../guest-terminal.ts";
import { attachTiming, serveAttach, type AttachTiming, type Ending, type PylonDoor } from "../attach.ts";
import { serveExec } from "../exec.ts";
import { refusalStatus } from "../http-error.ts";
import { Refusal, type RefusalCode, type RefusalKind } from "../refusal.ts";
import { ok, parse, type ApiKit, type RouteEntry } from "./kit.ts";
import { admit, anyAllowed, apiAccess, type Policy, type Role } from "./access.ts";
import { solo, type People } from "../people.ts";
import { githubIdentity, type LoginStore } from "../logins.ts";
import type { ChatgptLogins, GithubLogins } from "../login-flows.ts";
import type { AntigravityLogins } from "../antigravity-login.ts";
import type { SetupStore } from "../setups.ts";
import { harnesses, workerNames, type HarnessDefinition } from "../../protocol/harnesses.ts";
import type { GitIdentity } from "../../protocol/spawn.ts";
import { loginRoutes } from "./login-routes.ts";
import { ownRoutes } from "./own-routes.ts";
import { setupRoutes } from "./setup-routes.ts";
import { pylonAccess } from "./pylon-access.ts";
import { eventStreams, maxStreams } from "./sse.ts";
import { threadViews } from "./thread-view.ts";
import { releaseRoutes, type DeploymentOptions } from "./release-routes.ts";
import { streamRoutes } from "./stream-routes.ts";
import { projectRoutes } from "./project-routes.ts";
import { usageRoutes } from "./usage-routes.ts";
import { nodeRoutes } from "./node-routes.ts";
import { dashboardRoutes } from "./dashboard-routes.ts";
import { threadRoutes } from "./thread-routes.ts";
import { pipelineRoutes } from "./pipeline-routes.ts";
import { reviewRoutes } from "./review-routes.ts";
import { questionRoutes } from "./question-routes.ts";
import { pylonRoutes } from "./pylon-routes.ts";
import { imageRoutes } from "./image-routes.ts";
import { doctorRoutes } from "./doctor-routes.ts";
import { configRoutes, type ConfigFacts } from "./config-routes.ts";
import type { DoctorReport } from "../doctor-model.ts";
import type { LoopDelay } from "../loop-delay.ts";
import { BodyTooLarge, readBody } from "../../node-base/request-body.ts";
import type { Start } from "../start-request.ts";
import type { Features } from "../features.ts";
import type { Log } from "../log-once.ts";
import { attachScript } from "../../guest-contract.ts";
import { asset, entry } from "../dashboard/assets.ts";
import { writeBody } from "./encoding.ts";

export interface ApiOptions {
  /** The same common layer the thread starter uses, for read-only placement previews. */
  dotfiles?: import("../overlay.ts").PylonOverlay["dotfiles"];
  https?: { port: number; certificate(): Promise<Certificate>; renewalMs?: number; retryMs?: number };
  prWatchEnabled?: boolean;
  /** Why the Nexus agent is off (credentials.ts nexusAgentOff), which health reports and a pi or Codex session is refused by. */
  nexusAgentOff?: string | undefined;
  features: Features;
  deployment?: DeploymentOptions;
  /** The drain gate every turn start passes. */
  gate: TurnGate;
  registry: Registry;
  host: string;
  /** 0 picks a free port. */
  port: number;
  whois: WhoisCaller;
  allowed: ReadonlySet<TailnetNodeId>;
  people?: People;
  logins: LoginStore;
  setups: SetupStore;
  /** A shared install's ChatGPT sign-ins. A one-person install has none, as its harness has the install's one login. */
  chatgpt?: ChatgptLogins;
  /** A one-person install's Sign in with Google for Antigravity, when control.json names antigravityClientFile. */
  antigravity?: AntigravityLogins;
  /** A shared install's GitHub App device sign-ins, when control.json configures a GitHub App. */
  githubLogins?: GithubLogins;
  /** The harness definitions whose keys a person stores with `nexus login <harness>`. The built-ins by default. */
  harnessDefinitions?: Readonly<Record<string, HarnessDefinition>>;
  /** The git identity GitHub gives for a token, read when a person sets their GitHub login. Tests stand in for GitHub. */
  githubIdentity?: (token: string) => Promise<GitIdentity>;
  /** `POST /v1/join`, the one route a machine that is no node or caller yet may call. Omitted: no machine can join. */
  joins?: { whois: WhoisNode; configured: ReadonlySet<TailnetNodeId>; probeKey?: string | undefined; joined(node: JoinedNode): void };
  /** Names the API answers to in the Host header. Any other name is a DNS rebinding page on an allowed machine. */
  hostnames: Pick<ReadonlySet<string>, "has">;
  harness: ThreadHarness;
  /** The Claude workers' conversations, which the review loop's reads share. Whoever starts the API closes it. */
  claude: ClaudeConversations;
  startThread(start: Start): Promise<Thread>;
  /** Asks the loop for a pass over the node's pylons. */
  wake(node: NodeName): void;
  /** One client per registry node, for the guest commands, checkout reads and node health a human asks for. */
  probes: ReadonlyMap<NodeName, Pick<ProbeClient, "command" | "stream" | "health">>;
  /** The https ports each node's previews are allocated from, the loop's range. */
  previewPorts: PortRange;
  /** The health passes' latest, null before the first. */
  health(): DoctorReport | null;
  /** What `GET /v1/config` reads of control.json beyond the registry. Without it, the API has no such route. */
  config?: ConfigFacts;
  /** How late the event loop ran in its last full minute, which `GET /v1/health` reports. */
  loop(): LoopDelay;
  log: Log;
  /** How long a stream's client may leave what was sent unread before it is dropped. 30 s by default. */
  streamStallMs?: number;
  /** How attached terminals ping and wait. Tests shorten it. */
  attachTiming?: AttachTiming;
  /** How long close() waits for terminals to hang up and upgrades to pass whois. 5 s by default. */
  closeWaitMs?: number;
  /** How long one whois serves the later requests a kept-alive connection carries. 15 s by default. */
  callerTtlMs?: number;
}

export interface Api {
  readonly port: number;
  readonly httpsPort: number | undefined;
  /** Deletes the thread as `DELETE /v1/threads/<thread>` does, for retention's pass. */
  deleteThread(t: Thread): Promise<Thread>;
  close(): Promise<void>;
}

/** Every route but those of the server's own state and the callers it knows. */
export function featureRoutes(kit: ApiKit, options: ApiOptions, nodeHealth: (name: NodeName) => Promise<NodeHealth>): readonly RouteEntry[] {
  return [
    ...dashboardRoutes(kit, options, nodeHealth),
    ...releaseRoutes(kit, options),
    ...streamRoutes(kit),
    ...projectRoutes(kit, options.features, options.harnessDefinitions ?? harnesses),
    ...usageRoutes(kit, options.features),
    ...nodeRoutes(kit, nodeHealth, options.dotfiles),
    ...threadRoutes(kit, options.features, options.harnessDefinitions ?? harnesses),
    ...pipelineRoutes(kit, options.features, options.harnessDefinitions ?? harnesses),
    ...reviewRoutes(kit, options.features),
    ...questionRoutes(kit, options.features),
    ...pylonRoutes(kit, options),
    ...imageRoutes(kit, options.features),
    ...doctorRoutes(kit, options),
    ...options.config === undefined ? [] : configRoutes(kit, options.config),
    ...loginRoutes(kit, options.logins, options.githubIdentity ?? githubIdentity, options.harnessDefinitions ?? harnesses, options.chatgpt, options.githubLogins, options.antigravity),
    ...ownRoutes(kit, options.people ?? solo, options.logins),
    ...setupRoutes(kit, options.people ?? solo, options.setups),
  ];
}

export async function startApi(options: ApiOptions): Promise<Api> {
  // The control plane does not start without the dashboard's client, which importing the routes does not read.
  asset(entry);
  const { registry, whois, allowed, hostnames, harness, claude, startThread, wake, probes, streamStallMs = 30_000, attachTiming: timing = attachTiming, closeWaitMs = 5_000, callerTtlMs = 15_000 } = options;
  const access = apiAccess(registry, wake, options);
  const { thread, threadRefusal, guard, current, roleOf, refusedAs, enforce } = access;
  const pylon = pylonAccess({ registry, probes, wake, guard, current });
  const { inPylon, whileRunning } = pylon;
  const wakeThread = access.wakeThread;
  const agents: ThreadAgents = threadAgents({ registry, harness, claude, inPylon, whileRunning, wake: wakeThread, planning: options.features.planning });

  const viewsOf = (reads: Registry) => threadViews(reads, agents, options);
  const views = viewsOf(registry);
  const { pylonState } = views;

  function agentOf(t: Thread): ThreadAgents["harness" | "claude"] {
    const { kind } = registry.threads.agent(t);
    if (kind === "none") throw new Refusal("conflict", noConversation(t));
    return agents[kind];
  }

  /** Nothing reached from here acts on the node. */
  async function nodeHealth(name: NodeName): Promise<NodeHealth> {
    const probe = registry.nodes.node(name) === undefined ? undefined : probes.get(name);
    if (probe === undefined) throw new Refusal("missing", `no node ${name}`);
    return probe.health();
  }

  const sse = eventStreams(streamStallMs);
  const { open, noRoom } = sse;

  /** Its status first, which its agent's delete relies on, then a wake of its node, the end of its streams and terminals, and its agent's delete. */
  async function deleteThread(t: Thread): Promise<Thread> {
    guard(t, { status: "kept" });
    registry.threads.setThreadStatus(t.id, "deleted");
    wakeThread(t);
    for (const s of [...open, ...execs]) if (s.thread === t.id) s.end();
    await agents[registry.threads.agent(t).kind].delete(t);
    return { ...t, status: "deleted" };
  }

  const draining = () => isDraining(registry.releases.drain(), registry.now());
  const { gate } = options;
  const kit: ApiKit = { ...access, ...pylon, ...views, ...sse, registry, harness, startThread, claude, agents, viewsOf, agentOf, deleteThread, draining, gate };

  const routes: readonly RouteEntry[] = [
    ["GET", /^\/v1\/health$/, anyAllowed, () => ok(health())],
    // A device not yet allowed learns the node ID to allow. It learns only its own ID and its own access, which
    // `tailscale status` and a refused request already tell it.
    ["GET", /^\/v1\/whoami$/, { role: "tailnet" }, (_, r) => ok({ node: r.caller, allowed: r.roles.has("allowed"), person: r.roles.has("person"), deployer: r.roles.has("deployer"), login: access.shared ? access.personAs(r) : null } satisfies Whoami)],
    ...options.joins === undefined ? [] : [joinRoute(options.joins)],
    // A browser's WebSocket cannot read the refusal of an upgrade, so the dashboard's terminal reads it with a GET that
    // does not upgrade. It answers what the upgrade would get, or 426 when the upgrade would be taken.
    ["GET", attachRoute, attach, (m, r) => {
      attachable(m[1]!, r.query, r.caller);
      return { status: 426, body: { error: "the attach route answers only a WebSocket upgrade", code: null, retryable: false } };
    }],
    ...featureRoutes(kit, options, nodeHealth),
  ];

  function joinRoute(joins: NonNullable<ApiOptions["joins"]>): RouteEntry {
    return ["POST", /^\/v1\/join$/, { role: "joiner", why: "a token only root on the control plane's machine mints admits the machine that sends it" }, async (_, r) => {
      const node = joinNode(registry, allowed, joins.configured, { id: r.caller, host: r.host! }, parse(joinRequestSchema, await r.body()));
      joins.joined(node);
      return ok({ node: node.name, tailnetNodeId: node.tailnetNodeId, ...(joins.probeKey === undefined ? {} : { probeKey: joins.probeKey }) });
    }];
  }

  const httpsState: { status: "disabled" | "waiting" | "ready" | "degraded"; error: string | null; nextAttemptAt: number | null } = {
    status: options.https ? "waiting" : "disabled", error: null, nextAttemptAt: null,
  };
  const health = () => ({ commit: runningCommit, version, https: { ...httpsState }, loop: options.loop(), nexusAgentOff: options.nexusAgentOff ?? null });

  const callerOf = <T>(req: IncomingMessage, who: (address: string, port: number) => Promise<T | null>) => {
    const { remoteAddress, remotePort } = req.socket;
    return remoteAddress === undefined || remotePort === undefined ? Promise.resolve(null) : who(remoteAddress, remotePort);
  };
  /**
   * whois of each connection's peer, which the requests a kept-alive connection carries share for `callerTtlMs`, so
   * a dashboard's polls ask tailscaled once rather than each time. Only who the machine is is kept: the roles it holds
   * are worked out again for each request, so a change to the allowlist, people or keys counts at once. A join's
   * whois is asked each time.
   */
  const knownCaller = perSocket<TailnetCaller | null>(callerTtlMs);
  const callerOfSocket = (req: IncomingMessage) => knownCaller(req.socket, () => callerOf(req, whois));
  /**
   * whois names the machine, not the program, so a web page open on an allowed laptop is that laptop too. It can
   * neither send a JSON content type cross-origin without a preflight, which this API never answers, nor reach the
   * API under its own name.
   */
  function checkHost(req: IncomingMessage) {
    const host = req.headers.host;
    let hostname: string | undefined;
    try {
      hostname = typeof host === "string" ? new URL(`http://${host}`).hostname : undefined;
    } catch {
      hostname = undefined;
    }
    if (hostname === undefined || !hostnames.has(hostname)) throw new Refusal("forbidden", `the API does not answer to host ${req.headers.host}`);
  }

  /**
   * The caller and its roles, once it may reach `policy`'s route, or with none any route, asked under one of the API's
   * names. Every request and upgrade passes here.
   */
  async function admitted(req: IncomingMessage, policy: Policy | undefined): Promise<{ caller: TailnetNodeId; identity: TailnetIdentity; roles: ReadonlySet<Role>; host: string | null }> {
    const named: (TailnetCaller & { host: string | null }) | null = policy?.role === "joiner" ? await callerOf(req, options.joins!.whois) : await callerOfSocket(req).then((c) => c === null ? null : { ...c, host: null });
    const roles: ReadonlySet<Role> = named === null ? new Set() : policy?.role === "joiner" ? new Set(["joiner"]) : roleOf(named.id, named, req.headers.authorization);
    admit(roles, policy, named === null ? () => null : refusedAs(named.id));
    checkHost(req);
    const { id, host, ...identity } = named!;
    met(id, identity);
    return { caller: id, identity, roles, host };
  }

  const owners = new Map<TailnetNodeId, string>();
  function met(id: TailnetNodeId, { user, tags }: TailnetIdentity) {
    const owner = user === null ? `no user, tags ${tags.length === 0 ? "none" : tags.join(",")}` : `user ${user}`;
    if (owners.get(id) === owner) return;
    owners.set(id, owner);
    options.log(`api: caller ${id} is ${owner}`);
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (answerLocalHealth(req, res, health)) return;
    const path = pathOf(req.url);
    const atPath = path === null ? [] : routes.flatMap((entry) => {
      const m = entry[1].exec(path);
      return m === null ? [] : [{ entry, m }];
    });
    const match = atPath.find(({ entry }) => entry[0] === req.method);
    const { caller, identity, roles, host } = await admitted(req, (match ?? atPath[0])?.entry[2]);
    const foreign = foreignSite(req);
    if (foreign !== null && !(path !== null && opensPage(req, path))) throw new Refusal("forbidden", `${path ?? "the API"} does not answer pages from ${foreign}`);
    if (req.method !== "GET") requireJson(req);

    if (path === null) throw new Refusal("invalid", `the request path ${JSON.stringify(req.url)} is not a valid URL path`);
    if (atPath.length === 0) throw new Refusal("missing", `no route ${path}`, "no-route");
    if (match === undefined) throw new Refusal("method", `${req.method} is not allowed on ${path}`);
    const { entry: [, , policy, route], m } = match;
    // An owner route's path starts with its thread, which kit.ts's `on` checks.
    enforce(policy, { caller, identity, roles }, m[1]);
    const url = new URL(req.url ?? "/", "http://nexus");
    const run = () => route(m, { query: url.searchParams, caller, identity, roles, host, body: (empty, limit) => readJson(req, empty, limit) });
    const reply = policy.startsTurn ? await gate.run(async () => run()) : await run();
    if (reply.stream !== undefined) {
      if (foreign !== null) throw new Refusal("forbidden", `${path} streams to no page from ${foreign}`);
      return reply.stream(res);
    }
    if (reply.file !== undefined) await sendFile(req, res, reply.file, reply.type, reply.cache);
    else if (reply.headers !== undefined) await writeBody(req, res, reply.status, reply.headers, reply.body, reply.encode);
    else if (reply.body === undefined) res.writeHead(reply.status).end();
    else await send(req, res, reply.status, reply.body);
  }

  /** The Core terminal an attach to the thread shows: its Claude worker's, while the node reports it running. */
  function agentTerminal(t: Thread): string | null {
    const session = registry.threads.claudeWorker(t.id)?.session ?? null;
    if (session === null) return null;
    return registry.threads.sessions(t.pylonId).find((s) => s.state === "running" && s.harness === "claude-code" && s.harnessSessionId === session)?.terminal ?? null;
  }

  function door(t: Thread, { pylonId, node }: StoredPylon, probe: Pick<ProbeClient, "stream">): PylonDoor {
    return {
      thread: t.id,
      look() {
        const now = current(t);
        const refused = threadRefusal(now, { status: "active" });
        if (refused !== null) return { kind: "over", error: { kind: "conflict", message: refused } };
        const { pylon, actualState } = pylonState(now);
        if (actualState === "failed") return { kind: "over", error: { kind: "failed", message: `the pylon of ${t.id} failed: ${pylon.failed ?? "no reason given"}` } };
        return { kind: "pylon", state: actualState };
      },
      open({ size, term, terminal }) {
        registry.threads.recordActivity(t.id, { human: Date.now() });
        wake(node);
        // A sealed boot runs no work, so the attach waits for the boot after its pause.
        if (runsSealed(registry, { node, pylonId })) return Promise.reject(probeError("not-running", `pylon ${pylonId} is pausing a boot that ran no work, and opens on the next`));
        return openTerminal((argv) => probe.stream(pylonId, argv), size, term, ["sh", "-c", attachScript, "attach", terminal ?? agentTerminal(t) ?? ""]);
      },
    };
  }

  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1 << 20, perMessageDeflate: false });
  /** Attached terminals, which close() ends, because closeAllConnections does not reach upgraded sockets. */
  const attached = new Set<{ end(why: Ending): void; served: Promise<void> }>();
  /** Set by close(), so an upgrade still waiting on whois opens no terminal close() would miss. */
  let stopping = false;
  /**
   * Every upgraded socket until it closes, from the upgrade on: closeAllConnections does not reach them, and one still
   * at whois has no WebSocket yet, so close() drops what is left of them itself.
   */
  const upgraded = new Set<Duplex>();
  /**
   * Open execs, apart from the streams' places: Herdr Core holds one per thread machine for as long as it is
   * connected, and it renders nothing. A delete ends its thread's.
   */
  const execs = new Set<{ thread: ThreadId; caller: TailnetNodeId; end(): void }>();

  /**
   * GET /v1/threads/<thread>/attach as a WebSocket. Every refusal is an HTTP reply before the 101, so a client maps it
   * as it maps any route's. A terminal takes a place among the streams, so a delete ends it too.
   */
  /** What the attach route checks of the thread and the query before it upgrades. */
  function attachable(id: string, query: URLSearchParams, caller: TailnetNodeId) {
    if (stopping) throw new Refusal("unavailable", "the control plane is stopping");
    const t = thread(id);
    let request: ReturnType<typeof parseAttachQuery>;
    try {
      request = parseAttachQuery(query);
    } catch (err) {
      throw new Refusal("invalid", (err as Error).message);
    }
    guard(t, { status: "active" });
    const pylon = registry.threads.pylon(t.pylonId)!;
    const probe = probes.get(pylon.node);
    if (probe === undefined) throw new Refusal("unavailable", `no probe is configured for ${pylon.node}`);
    const full = noRoom(caller, `${maxStreams} streams are open, the most this control plane serves at once`);
    if (full !== null) throw new Refusal("unavailable", full);
    return { t, pylon, probe, request };
  }

  /**
   * GET /v1/threads/<thread>/exec?line=L as a WebSocket, which control/exec.ts serves. It never wakes the pylon, so a
   * pylon that does not run is refused before the 101.
   */
  function execable(id: string, query: URLSearchParams, caller: TailnetNodeId) {
    if (stopping) throw new Refusal("unavailable", "the control plane is stopping");
    const line = query.get("line");
    if (line === null || line === "") throw new Refusal("invalid", "line must be the shell line to run in the pylon");
    const t = thread(id);
    guard(t, { status: "active" });
    const { actualState } = pylonState(current(t));
    if (actualState !== "running") throw new Refusal("conflict", `the pylon of ${t.id} is ${actualState}, and exec does not wake it`);
    const pylon = registry.threads.pylon(t.pylonId)!;
    const probe = probes.get(pylon.node);
    if (probe === undefined) throw new Refusal("unavailable", `no probe is configured for ${pylon.node}`);
    if (execs.size >= maxExecs) throw new Refusal("unavailable", `${maxExecs} execs are open, the most this control plane serves at once`);
    if ([...execs].filter((e) => e.caller === caller).length >= maxExecsPerCaller) throw new Refusal("unavailable", `${maxExecsPerCaller} execs of ${caller} are open, the most one caller holds at once`);
    return { t, pylon, probe, line };
  }

  /** The threads whose seed's script runs in their pylon now, where a second beside it would write the same files. */
  const seeding = new Set<ThreadId>();

  /**
   * GET /v1/threads/<thread>/seed?files=N,... as a WebSocket: the seed of a handoff (control/handoff.ts), on the exec
   * route's pipe. Only a thread a handoff started takes one, and only until one is applied, since a seed over a
   * session that has started would overwrite its work. The owner's asking wakes the pylon, as a message does, and is
   * refused until it runs.
   */
  function seedable(id: string, query: URLSearchParams, caller: TailnetNodeId) {
    if (stopping) throw new Refusal("unavailable", "the control plane is stopping");
    const files = query.get("files")?.split(",").map((given) => /^[1-9]\d{0,14}$/.test(given) ? Number(given) : 0) ?? [];
    const sizes = `files must be the size in bytes of each of the conversation's files, in its order and separated by commas, each from 1 to ${maxFileBytes}`;
    if (files.some((bytes) => bytes === 0 || bytes > maxFileBytes)) throw new Refusal("invalid", sizes);
    const t = thread(id);
    guard(t, { status: "active" });
    const worker = registry.threads.claudeWorker(t.id);
    const handoff = worker?.handoff;
    if (worker === undefined || handoff === undefined) throw new Refusal("conflict", `thread ${t.id} was not started by a handoff, so it takes no seed`);
    if (worker.state !== "seeding") throw new Refusal("conflict", `thread ${t.id} has its handoff's seed already, and a second would overwrite what its session did since`);
    if (seeding.has(t.id)) throw new Refusal("conflict", `another seed of thread ${t.id} runs in its pylon now. Hand off again once it has ended`);
    const known = options.harnessDefinitions ?? harnesses;
    const places = placesOf(handoff, known);
    if (files.length !== places.length) throw new Refusal("invalid", `${sizes}, and thread ${t.id}'s handoff has ${places.length}`);
    const pylon = registry.threads.pylon(t.pylonId)!;
    const probe = probes.get(pylon.node);
    if (probe === undefined) throw new Refusal("unavailable", `no probe is configured for ${pylon.node}`);
    if (execs.size >= maxExecs) throw new Refusal("unavailable", `${maxExecs} execs are open, the most this control plane serves at once`);
    if ([...execs].filter((e) => e.caller === caller).length >= maxExecsPerCaller) throw new Refusal("unavailable", `${maxExecsPerCaller} execs of ${caller} are open, the most one caller holds at once`);
    registry.threads.recordActivity(t.id, { human: Date.now() });
    wake(pylon.node);
    if (runningNode(registry, pylon.pylonId, "work") === null) throw new Refusal("conflict", `pylon ${pylon.pylonId} is not running yet. This request wakes it, so ask again once it runs`, "not-running");
    const branch = pylon.boot.repo.kind === "clone" ? pylon.boot.repo.checkout.branch : pylon.boot.repo.branch;
    const argv = applyArgv(handoff, branch, places.map((place, i) => ({ place, bytes: files[i]! })), known);
    return { t, pylon, probe, argv, record: (output: string) => recordSeed(registry, t.id, handoff, files, output, workerNames(worker.harness, known).label) };
  }

  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    if (execRoute.test(pathOf(req.url) ?? "")) return await upgradeExec(req, socket, head);
    if (seedRoute.test(pathOf(req.url) ?? "")) return await upgradeSeed(req, socket, head);
    const { caller, identity, roles } = await admitted(req, attach);
    const id = attachRoute.exec(pathOf(req.url)!)![1]!;
    enforce(attach, { caller, identity, roles }, id);
    if (stopping) throw new Refusal("unavailable", "the control plane is stopping");
    // CORS does not guard a WebSocket handshake, so without this a preview's page could open a terminal from the
    // browser of anyone allowed.
    const foreign = foreignSite(req);
    if (foreign !== null) throw new Refusal("forbidden", `the attach route does not answer pages from ${foreign}`);
    const { t, pylon, probe, request } = attachable(id, new URL(req.url ?? "/", "http://nexus").searchParams, caller);
    if (socket.destroyed) return;
    const stop = new AbortController();
    const handle = { thread: t.id, caller, end: () => stop.abort("deleted" satisfies Ending) };
    open.add(handle);
    try {
      // ws answers a malformed handshake with a 400 itself and never calls back, so the socket's close ends the wait.
      const ws = await new Promise<WebSocket | null>((resolve) => {
        socket.once("close", () => resolve(null));
        sockets.handleUpgrade(req, socket, head, resolve);
      });
      if (ws === null) return;
      if (stopping) stop.abort("stopping" satisfies Ending);
      const session = { end: (why: Ending) => stop.abort(why), served: serveAttach(ws, door(t, pylon, probe), request, stop.signal, timing) };
      attached.add(session);
      await session.served.finally(() => attached.delete(session));
    } finally {
      open.delete(handle);
    }
  }

  async function upgradeExec(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const { caller, identity, roles } = await admitted(req, exec);
    const id = execRoute.exec(pathOf(req.url)!)![1]!;
    enforce(exec, { caller, identity, roles }, id);
    const foreign = foreignSite(req);
    if (foreign !== null) throw new Refusal("forbidden", `the exec route does not answer pages from ${foreign}`);
    const { t, pylon, probe, line } = execable(id, new URL(req.url ?? "/", "http://nexus").searchParams, caller);
    await servePipe(req, socket, head, t.id, caller, () => probe.stream(pylon.pylonId, ["sh", "-c", line]));
  }

  async function upgradeSeed(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const { caller, identity, roles } = await admitted(req, seed);
    const id = seedRoute.exec(pathOf(req.url)!)![1]!;
    enforce(seed, { caller, identity, roles }, id);
    const foreign = foreignSite(req);
    if (foreign !== null) throw new Refusal("forbidden", `the seed route does not answer pages from ${foreign}`);
    const { t, pylon, probe, argv, record } = seedable(id, new URL(req.url ?? "/", "http://nexus").searchParams, caller);
    seeding.add(t.id);
    try {
      await servePipe(req, socket, head, t.id, caller, async () => seedPipe(await probe.stream(pylon.pylonId, argv), (output) => {
        record(output);
        wake(pylon.node);
      }, (message) => options.log(`${pylon.pylonId}: ${message}`)));
    } catch (err) {
      // The probe refuses a pylon that stopped since its node last reported it running.
      if ((err as Partial<ProbeError>).code === "not-running") throw new Refusal("conflict", `pylon ${pylon.pylonId} is not running yet. This request wakes it, so ask again once it runs`, "not-running");
      throw err;
    } finally {
      seeding.delete(t.id);
    }
  }

  /** Serves the pipe `opened` gives over the request's WebSocket, as control/exec.ts does, in one of the execs' places. */
  async function servePipe(req: IncomingMessage, socket: Duplex, head: Buffer, thread: ThreadId, caller: TailnetNodeId, opened: () => Promise<ByteStream>) {
    const stop = new AbortController();
    const handle = { thread, caller, end: () => stop.abort("deleted" satisfies Ending) };
    execs.add(handle);
    try {
      const stream = await opened();
      if (socket.destroyed || stop.signal.aborted) return stream.abort();
      const ws = await new Promise<WebSocket | null>((resolve) => {
        socket.once("close", () => resolve(null));
        sockets.handleUpgrade(req, socket, head, resolve);
      });
      if (ws === null) return stream.abort();
      if (stopping) stop.abort("stopping" satisfies Ending);
      const session = { end: (why: Ending) => stop.abort(why), served: serveExec(ws, stream, stop.signal, timing.pingMs) };
      attached.add(session);
      await session.served.finally(() => attached.delete(session));
    } finally {
      execs.delete(handle);
    }
  }

  function makeServer(certificate?: Certificate) {
    const serverOptions = {
      keepAliveTimeout: apiKeepAliveMs,
      // Only a WebSocket to the attach, exec or seed route upgrades. Any other request is handled as one, Upgrade header or not.
      shouldUpgradeCallback: (req: IncomingMessage) => req.headers.upgrade?.toLowerCase() === "websocket" && [attachRoute, execRoute, seedRoute].some((route) => route.test(pathOf(req.url) ?? "")),
    };
    const server = certificate ? createHttpsServer({ ...serverOptions, ...certificate }) : createServer(serverOptions);
    server.on("request", (req, res) => {
      handle(req, res).catch((err: unknown) => {
        if (res.headersSent) return res.destroy(err as Error);
        const reply = errorReply(err);
        send(req, res, reply.status, reply.body).catch((failed: unknown) => res.destroy(failed as Error));
      });
    });
    server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      // Node hands over an upgraded socket without its error handler, and a reset before the 101 would crash the API.
      socket.on("error", () => undefined);
      upgraded.add(socket);
      socket.once("close", () => upgraded.delete(socket));
      upgrade(req, socket, head).catch((err: unknown) => refuseUpgrade(socket, errorReply(err)));
    });
    return server;
  }
  const server = makeServer();
  let secure: ReturnType<typeof makeServer> | null = null;
  server.listen(options.port, options.host);
  await once(server, "listening");
  let renewal: ReturnType<typeof setTimeout> | null = null;
  let retryMs = options.https?.retryMs ?? 1000;
  function scheduleCertificate(delay: number) {
    httpsState.nextAttemptAt = Date.now() + delay;
    renewal = setTimeout(() => { void refreshCertificate(); }, delay);
    renewal.unref();
  }
  async function refreshCertificate() {
    if (stopping || !options.https) return;
    httpsState.nextAttemptAt = null;
    try {
      const certificate = await options.https.certificate();
      if (stopping) return;
      if (secure) {
        (secure as import("node:https").Server).setSecureContext(certificate);
      } else {
        const listener = makeServer(certificate);
        secure = listener;
        try {
          listener.listen(options.https.port, options.host);
          await once(listener, "listening");
        } catch (err) {
          listener.close();
          secure = null;
          throw err;
        }
      }
      if (stopping) { secure?.close(); return; }
      httpsState.status = "ready";
      httpsState.error = null;
      retryMs = options.https.retryMs ?? 1000;
      scheduleCertificate(options.https.renewalMs ?? 12 * 60 * 60 * 1000);
    } catch (err) {
      if (stopping) return;
      httpsState.status = secure ? "degraded" : "waiting";
      httpsState.error = (err as Error).message;
      console.error(`dashboard HTTPS ${secure ? "renewal" : "startup"} failed: ${httpsState.error}; HTTP remains available; retrying in ${retryMs}ms`);
      scheduleCertificate(retryMs);
      retryMs = Math.min(retryMs * 2, 60_000);
    }
  }
  if (options.https) void refreshCertificate();
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error(`unexpected server address ${address}`);

  return {
    port: address.port,
    deleteThread,
    get httpsPort() { return secure?.listening ? (secure.address() as import("node:net").AddressInfo).port : undefined; },
    async close() {
      stopping = true;
      if (renewal) clearTimeout(renewal);
      const closed = Promise.all([server, ...(secure ? [secure] : [])].map((listener) => {
        const done = new Promise<void>((resolve) => listener.close(() => resolve()));
        listener.closeAllConnections();
        return done;
      }));
      for (const session of attached) session.end("stopping");
      // Each hang-up waits for its node's probe, and an upgrade still at admission for whois. A node that stopped
      // answering, or a whois that never returns, would hold the close forever.
      const ends = [...[...attached].map((session) => session.served), ...[...upgraded].map((socket) => new Promise((resolve) => socket.once("close", resolve)))];
      await Promise.race([Promise.all(ends), sleep(closeWaitMs, undefined, { ref: false })]);
      for (const socket of upgraded) socket.destroy();
      await closed;
    },
  };
}

const attach = { role: "owner", action: "attach to a thread's pylon" } satisfies Policy;
const exec = { role: "owner", action: "run a command in a thread's pylon" } satisfies Policy;
const seed = { role: "owner", action: "seed a thread's handoff" } satisfies Policy;
const execRoute = /^\/v1\/threads\/([^/]+)\/exec$/;
export const maxExecs = 64;
export const maxExecsPerCaller = 32;

/**
 * Where a request a browser sent comes from, when that is not one of the API's own pages: another site, another
 * origin of this one, or the Origin it names. whois names the machine, so a page of another app, or a preview, which
 * is the API's hostname on another port, could otherwise wake a pylon or hold a stream from the person's browser with
 * a GET it cannot read. A browser sends Sec-Fetch-Site only to HTTPS and loopback addresses, and Origin over plain HTTP
 * too on a non-GET, a CORS request such as an EventSource, and a WebSocket. The CLI and the client extensions send
 * neither.
 */
function foreignSite(req: IncomingMessage): string | null {
  const site = req.headers["sec-fetch-site"];
  if (site === "cross-site") return "another site";
  if (site === "same-site") return "another origin of this site";
  const origin = req.headers.origin;
  return origin === undefined || origin === `${req.socket instanceof TLSSocket ? "https" : "http"}://${req.headers.host}` ? null : origin;
}

/** A link from any page still opens the dashboard's pages, though nothing it loads in a frame or by script does. */
function opensPage(req: IncomingMessage, path: string): boolean {
  return req.method === "GET" && req.headers["sec-fetch-mode"] === "navigate" && req.headers["sec-fetch-dest"] === "document" && !path.startsWith("/v1/");
}

function requireJson(req: IncomingMessage) {
  if (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") throw new Refusal("unsupported", "requests that change state must have content-type application/json");
}

async function readJson(req: IncomingMessage, empty?: unknown, limit?: number): Promise<unknown> {
  const body = await readBody(req, limit);
  if (body === "" && empty !== undefined) return empty;
  try {
    return JSON.parse(body);
  } catch {
    // JSON.parse's message quotes the body, which may be a token.
    throw new Refusal("invalid", "body is not JSON");
  }
}

/** The sandbox keeps a file that a browser opens anyway from running as a page of the API's origin. */
function sendFile(req: IncomingMessage, res: ServerResponse, content: Buffer, type: string, cache = "no-store") {
  return writeBody(req, res, 200, {
    "content-type": type, "cache-control": cache,
    "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox",
  }, content);
}

/** The path a request's URL names, decoded as `handle` matches it, or null for one that cannot be decoded. */
function pathOf(url: string | undefined): string | null {
  try {
    return decodeURIComponent(new URL(url ?? "/", "http://nexus").pathname);
  } catch {
    return null;
  }
}

/** A node's probe refusing the control plane is an upstream failure, not a refusal of the caller. */
const probeRefusal: Readonly<Record<ProbeError["code"], readonly [RefusalKind, RefusalCode]>> = {
  unreachable: ["unavailable", "probe-unreachable"], "not-running": ["conflict", "not-running"], forbidden: ["upstream", "probe-forbidden"],
};

/** The refusal an error thrown under a route or an upgrade means, or null for a failure of the control plane. */
function refusalOf(err: unknown): Refusal | null {
  if (err instanceof Refusal) return err;
  const message = (err as Error).message;
  if (err instanceof DeployDraining) return new Refusal("conflict", message, "draining");
  if (err instanceof BodyTooLarge) return new Refusal("too-large", message);
  const code = (err as Partial<ProbeError>).code;
  if (code === undefined || !Object.hasOwn(probeRefusal, code)) return null;
  const [kind, refusalCode] = probeRefusal[code];
  return new Refusal(kind, message, refusalCode);
}

type ErrorReply = { status: number; body: { error: string; code: RefusalCode | null; retryable: boolean } };

/** The one place an error becomes an HTTP status. */
export function errorReply(err: unknown): ErrorReply {
  const error = (err as Error).message;
  const refusal = refusalOf(err);
  if (refusal === null) return { status: 500, body: { error, code: null, retryable: false } };
  return { status: refusalStatus[refusal.kind], body: { error, code: refusal.code, retryable: refusal.retryable } };
}

/** An API error reply written on a socket that never upgraded. */
function refuseUpgrade(socket: Duplex, { status, body: error }: ErrorReply) {
  if (socket.destroyed) return;
  const body = JSON.stringify(error);
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\ncontent-type: application/json\r\ncache-control: no-store\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
}

function send(req: IncomingMessage, res: ServerResponse, status: number, body: unknown) {
  return writeBody(req, res, status, { "content-type": "application/json", "cache-control": "no-store" }, JSON.stringify(body));
}
