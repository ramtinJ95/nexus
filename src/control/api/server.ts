/**
 * The control plane's HTTP API for the dashboard and the CLI. JSON in and out.
 *
 * Each thread's agent is a conversation in the control plane's harness, a worker in its pylon, or none, as the
 * registry's `agent` says, and thread-agent.ts holds what each kind does. The API creates a harness conversation with
 * the thread, forwards messages, aborts and retries to it, and serves its view.
 *
 * Like the probe, it trusts tailnet identity: each caller's stable node ID, from tailscaled's whois, must be on the
 * allowlist. The security guards live in admission.ts, ws-upgrades.ts, tls-renewal.ts and http-server.ts; feature-route
 * assembly lives in routes.ts; this file wires them together.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { attachRoute } from "../../contract/attach-parse.ts";
import type { DoctorReport } from "../../contract/reports.ts";
import { systemRoutes, type LoopDelay, type Whoami } from "../../contract/system.ts";
import { answerLocalHealth, runningCommit } from "../../deploy/health.ts";
import { writeBody } from "../../foundation/http-encoding.ts";
import type { NodeName, TailnetNodeId } from "../../foundation/ids.ts";
import type { WhoisCaller, WhoisNode } from "../../node-base/tailscaled.ts";
import type { NodeHealth, ProbeClient } from "../../protocol/client.ts";
import type { HarnessDefinition } from "../../protocol/harnesses.ts";
import type { GitIdentity } from "../../protocol/spawn.ts";
import { version } from "../../version.ts";
import type { AntigravityLogins } from "../antigravity-login.ts";
import { attachTiming, type AttachTiming } from "../attach.ts";
import type { ClaudeConversations } from "../claude-conversation.ts";
import { asset, entry } from "../dashboard/assets.ts";
import { isDraining, type TurnGate } from "../drain.ts";
import type { Features } from "../features.ts";
import { joinNode, joinRequestSchema } from "../join.ts";
import type { Log } from "../log-once.ts";
import type { ChatgptLogins, GithubLogins } from "../login-flows.ts";
import type { LoginStore } from "../logins.ts";
import type { JoinedNode } from "../node-store.ts";
import type { PylonOverlay } from "../overlay.ts";
import type { People } from "../people.ts";
import type { InstallPolicy } from "../install-policy.ts";
import { Refusal } from "../refusal.ts";
import type { Registry } from "../registry.ts";
import type { SetupStore } from "../setups.ts";
import type { Start } from "../start-request.ts";
import { noConversation, threadAgents, type ThreadAgents, type ThreadHarness } from "../thread-agent.ts";
import type { PortRange, Thread } from "../thread-store.ts";
import { anyAllowed, apiAccess } from "./access.ts";
import { apiAdmission, foreignSite, opensPage } from "./admission.ts";
import type { ConfigFacts } from "./config-routes.ts";
import { errorReply, listenHttp, makeHttpServer, pathOf, readJson, requireJson, send, sendFile } from "./http-server.ts";
import { ok, on, parse, type ApiKit, type RouteEntry } from "./kit.ts";
import { pylonAccess } from "./pylon-access.ts";
import type { DeploymentOptions } from "./release-routes.ts";
import { featureRoutes } from "./routes.ts";
import { eventStreams, type EventStreamTimers } from "./sse.ts";
import { threadViews } from "./thread-view.ts";
import { startTlsRenewal, type HttpsOptions } from "./tls-renewal.ts";
import { attachPolicy, maxExecs, maxExecsPerCaller, wsUpgrades } from "./ws-upgrades.ts";

export { errorReply, featureRoutes, maxExecs, maxExecsPerCaller };

export interface ApiListenOptions {
  host: string;
  /** 0 picks a free port. */
  port: number;
  /** Names the API answers to in the Host header. Any other name is a DNS rebinding page on an allowed machine. */
  hostnames: Pick<ReadonlySet<string>, "has">;
  https?: HttpsOptions;
  /** How long a stream's client may leave what was sent unread before it is dropped. 30 s by default. */
  streamStallMs?: number;
  /** How attached terminals ping and wait. Tests shorten it. */
  attachTiming?: AttachTiming;
  /** How long close() waits for terminals to hang up and upgrades to pass whois. 5 s by default. */
  closeWaitMs?: number;
  /** How long one whois serves the later requests a kept-alive connection carries. 15 s by default. */
  callerTtlMs?: number;
  /** Clock for per-connection caller cache expiry. Defaults to Date.now. */
  clock?: () => number;
  /** Timers for SSE stream stalls and pings. Tests inject fake timers. */
  streamTimers?: EventStreamTimers;
}

export interface ApiAuthOptions {
  whois: WhoisCaller;
  allowed: ReadonlySet<TailnetNodeId>;
  people: People;
  deployment?: DeploymentOptions;
  /** `POST /v1/join`, the one route a machine that is no node or caller yet may call. Omitted: no machine can join. */
  joins?: { whois: WhoisNode; configured: ReadonlySet<TailnetNodeId>; probeKey?: string | undefined; joined(node: JoinedNode): void };
  logins: LoginStore;
  setups: SetupStore;
  /** A shared install's ChatGPT sign-ins. A one-person install has none, as its harness has the install's one login. */
  chatgpt?: ChatgptLogins;
  /** A one-person install's Sign in with Google for Antigravity, when control.json names antigravityClientFile. */
  antigravity?: AntigravityLogins;
  /** A shared install's GitHub App device sign-ins, when control.json configures a GitHub App. */
  githubLogins?: GithubLogins;
  /** The git identity GitHub gives for a token, read when a person sets their GitHub login. Tests stand in for GitHub. */
  githubIdentity?: (token: string) => Promise<GitIdentity>;
}

export interface ApiServicesOptions {
  registry: Registry;
  /** The drain gate every turn start passes. */
  gate: TurnGate;
  harness: ThreadHarness;
  /** The workers' conversations, which the review loop's reads share. Whoever starts the API closes it. */
  claude: ClaudeConversations;
  startThread(start: Start): Promise<Thread>;
  /** Asks the loop for a pass over the node's pylons. */
  wake(node: NodeName): void;
  /** Resolves at the loop's next wake, so waiting attaches retry on loop wakes instead of polling. */
  woken?: () => Promise<void>;
  /** One client per registry node, for the guest commands, checkout reads and node health a human asks for. */
  probes: ReadonlyMap<NodeName, Pick<ProbeClient, "command" | "stream" | "health">>;
  /** The https ports each node's previews are allocated from, the loop's range. */
  previewPorts: PortRange;
  /** The same common layer the thread starter uses, for read-only placement previews. */
  dotfiles?: PylonOverlay["dotfiles"];
  /** The harness definitions whose keys a person stores with `nexus login <harness>`. The built-ins by default. */
  harnessDefinitions?: Readonly<Record<string, HarnessDefinition>>;
  /** Why the Nexus agent is off (credentials.ts nexusAgentOff), which health reports and a pi or Codex session is refused by. */
  nexusAgentOff?: string | undefined;
  /** The health passes' latest, null before the first. */
  health(): DoctorReport | null;
  /** How late the event loop ran in its last full minute, which `GET /v1/health` reports. */
  loop(): LoopDelay;
  log: Log;
}

export interface ApiFeatureOptions extends Features {
  prWatchEnabled?: boolean;
  /** What `GET /v1/config` reads of control.json beyond the registry. Without it, the API has no such route. */
  config?: ConfigFacts;
}

export interface ApiOptions {
  listen: ApiListenOptions;
  auth: ApiAuthOptions;
  services: ApiServicesOptions;
  features: ApiFeatureOptions;
  policy: InstallPolicy;
}

export interface Api {
  readonly port: number;
  readonly httpsPort: number | undefined;
  /** Deletes the thread as `DELETE /v1/threads/<thread>` does, for retention's pass. */
  deleteThread(t: Thread): Promise<Thread>;
  close(): Promise<void>;
}

export async function startApi(options: ApiOptions): Promise<Api> {
  // The control plane does not start without the dashboard's client, which importing the routes does not read.
  asset(entry);
  const { listen, auth, services, features, policy } = options;
  const { host, port, hostnames, https, streamStallMs = 30_000, attachTiming: timing = attachTiming, closeWaitMs = 5_000, callerTtlMs = 15_000, clock, streamTimers } = listen;
  const { whois, allowed, deployment, people, joins } = auth;
  const { registry, gate, harness, claude, startThread, wake, woken, probes, harnessDefinitions, nexusAgentOff, loop, log } = services;

  const access = apiAccess(registry, wake, { deployment, allowed, people, policy });
  const { guard, wakeThread } = access;
  const pylon = pylonAccess({ registry, probes, wake, guard, current: access.current });
  const agents: ThreadAgents = threadAgents({ registry, harness, claude, inPylon: pylon.inPylon, whileRunning: pylon.whileRunning, wake: wakeThread, planning: features.planning });
  const viewsOf = (reads: Registry) => threadViews(reads, agents, { prWatchEnabled: features.prWatchEnabled });
  const views = viewsOf(registry);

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

  const sse = eventStreams(streamStallMs, streamTimers);
  const admission = apiAdmission({ whois, joinWhois: joins?.whois, hostnames, callerTtlMs, ...clock === undefined ? {} : { clock }, access, log });
  const upgrades = wsUpgrades({ registry, access, pylon, views, sse, admission, wake, woken, timing, harnessDefinitions, log });

  /** Its status first, which its agent's delete relies on, then a wake of its node, the end of its streams and terminals, and its agent's delete. */
  async function deleteThread(t: Thread): Promise<Thread> {
    guard(t, { status: "kept" });
    registry.threads.setThreadStatus(t.id, "deleted");
    wakeThread(t);
    for (const s of [...sse.open, ...upgrades.execs]) if (s.thread === t.id) s.end();
    await agents[registry.threads.agent(t).kind].delete(t);
    return { ...t, status: "deleted" };
  }

  const draining = () => isDraining(registry.releases.drain(), registry.now());
  const kit: ApiKit = { ...access, ...pylon, ...views, ...sse, registry, policy, harness, startThread, claude, agents, viewsOf, agentOf, deleteThread, draining, gate };

  function joinRoute(j: NonNullable<ApiAuthOptions["joins"]>): RouteEntry {
    return ["POST", /^\/v1\/join$/, { role: "joiner", why: "a token only root on the control plane's machine mints admits the machine that sends it" }, async (_, r) => {
      const node = joinNode(registry, allowed, j.configured, { id: r.caller, host: r.host! }, parse(joinRequestSchema, await r.body()));
      j.joined(node);
      return ok({ node: node.name, tailnetNodeId: node.tailnetNodeId, ...(j.probeKey === undefined ? {} : { probeKey: j.probeKey }) });
    }];
  }

  let tls!: ReturnType<typeof startTlsRenewal>;
  const health = () => ({ commit: runningCommit, version, https: tls.state(), loop: loop(), nexusAgentOff: nexusAgentOff ?? null });

  const routes: readonly RouteEntry[] = [
    on(systemRoutes.health, anyAllowed, () => ok(health())),
    // A device not yet allowed learns the node ID to allow. It learns only its own ID and its own access, which
    // `tailscale status` and a refused request already tell it.
    on(systemRoutes.whoami, { role: "tailnet" }, (_, r) => ok({ node: r.caller, allowed: r.roles.has("allowed"), person: r.roles.has("person"), deployer: r.roles.has("deployer"), login: access.shared ? access.personAs(r) : null } satisfies Whoami)),
    ...joins === undefined ? [] : [joinRoute(joins)],
    // A browser's WebSocket cannot read the refusal of an upgrade, so the dashboard's terminal reads it with a GET that
    // does not upgrade. It answers what the upgrade would get, or 426 when the upgrade would be taken.
    ["GET", attachRoute, attachPolicy, (m, r) => {
      upgrades.attachable(m[1]!, r.query, r.caller);
      return { status: 426, body: { error: "the attach route answers only a WebSocket upgrade", code: null, retryable: false } };
    }],
    ...featureRoutes(kit, options, nodeHealth),
  ];

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (answerLocalHealth(req, res, health)) return;
    const path = pathOf(req.url);
    const atPath = path === null ? [] : routes.flatMap((entry) => {
      const m = entry[1].exec(path);
      return m === null ? [] : [{ entry, m }];
    });
    const match = atPath.find(({ entry }) => entry[0] === req.method);
    const { caller, identity, roles, host } = await admission.admitted(req, (match ?? atPath[0])?.entry[2]);
    const foreign = foreignSite(req);
    if (foreign !== null && !(path !== null && opensPage(req, path))) throw new Refusal("forbidden", `${path ?? "the API"} does not answer pages from ${foreign}`);
    if (req.method !== "GET") requireJson(req);

    if (path === null) throw new Refusal("invalid", `the request path ${JSON.stringify(req.url)} is not a valid URL path`);
    if (atPath.length === 0) throw new Refusal("missing", `no route ${path}`, "no-route");
    if (match === undefined) throw new Refusal("method", `${req.method} is not allowed on ${path}`);
    const { entry: [, , policy, route], m } = match;
    // An owner route's path starts with its thread, which kit.ts's `on` checks.
    admission.enforce(policy, { caller, identity, roles }, m[1]);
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

  const listenerOptions = { shouldUpgrade: upgrades.shouldUpgrade, handle, upgrade: upgrades.upgrade, upgraded: upgrades.upgraded };
  const server = await listenHttp(makeHttpServer(listenerOptions), port, host);
  tls = startTlsRenewal({ https, host, makeServer: (certificate) => makeHttpServer(listenerOptions, certificate) });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error(`unexpected server address ${address}`);

  return {
    port: address.port,
    deleteThread,
    get httpsPort() { return tls.port(); },
    async close() {
      tls.stop();
      const secure = tls.server();
      const closed = Promise.all([server, ...(secure ? [secure] : [])].map((listener) => {
        const done = new Promise<void>((resolve) => listener.close(() => resolve()));
        listener.closeAllConnections();
        return done;
      }));
      await upgrades.close(closeWaitMs);
      await closed;
    },
  };
}
