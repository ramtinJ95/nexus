/**
 * The control plane process: `node src/control/main.ts <config.json>`, run by deploy/nexus-control.service.
 * It opens the registry, follows every configured node's probe, runs every thread's agent in the harness, and
 * serves the API until SIGINT or SIGTERM.
 */
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import type { NodeName, TailnetNodeId, ThreadId } from "../foundation/ids.ts";
import { nodeNameSchema, tailnetNodeIdSchema } from "../protocol/fields.ts";
import { connectProbe, type ProbeClient } from "../protocol/client.ts";
import { wakesDeployers } from "./releases.ts";
import { isDeployer, threadWaker } from "./api/access.ts";
import { peopleOf, peopleSchema } from "./people.ts";
import { githubIdentity as readGithubIdentity, loginStore } from "./logins.ts";
import { assertPrivateKeyPem, githubDeviceFlow, installationTokenSource } from "./github-app.ts";
import { bundleDelivery, setupStore } from "./setups.ts";
import { personSetups, personStore } from "../node-base/people-layout.ts";
import { antigravityTokenGrant, chatgptTokenGrant, tokenChecks } from "../protocol/secret-grants.ts";
import { gitIdentitySchema, type GitIdentity } from "../protocol/spawn.ts";
import { builderSeatSchema, rolesLayerSchema, sharedSeatsWhy } from "../contract/projects-parse.ts";
import { gitUrl } from "./project.ts";
import { ingest } from "./reconcile.ts";
import { linuxTailscaledSocket, localApiWhois, localApiWhoisCaller, localApiWhoisNode, localApiCertificate, localApiStatus } from "../node-base/tailscaled.ts";
import { readProbeKey } from "../node-base/probe-key.ts";
import { parseTailscaleStatus } from "../tailscale.ts";
import type { Models } from "@earendil-works/pi-ai/models";
import { chatgptToken, harnessModels, loginState, nexusAgentOff, openCredentials } from "./harness/credentials.ts";
import { agentOff, gateTurns, openHarnessHost, type ConversationId } from "./harness/host.ts";
import { startApi } from "./api/server.ts";
import { retentionPass } from "./retention-pass.ts";
import { retentionPassMs } from "./retention.ts";
import { registryLocator } from "./locator.ts";
import { jobDeadlineMs } from "../protocol/jobs.ts";
import { startLoop } from "./loop.ts";
import { openRegistry, type Registry } from "./registry.ts";
import type { NodeRecord } from "./node-store.ts";
import { peerHandoff } from "./peers.ts";
import { controlGitHub, githubRepo, type GitHub, type TokenAnswer } from "./github.ts";
import { reviewLoop } from "./review.ts";
import { agentReader } from "./agent-conversation.ts";
import { claudeConversations } from "./claude-conversation.ts";
import { threadServices } from "./thread-services.ts";
import { projectMirror } from "./mirror.ts";
import { checkRuns, verifyGate } from "./gate.ts";
import { defaultReleaseBranch, defaultReleaseRepository, digestPattern, releaseBranchPattern, releaseRepositoryPattern, tsNet } from "../protocol/deploy.ts";
import { prWatcher } from "./pr-watch.ts";
import { prWatchMs } from "./pr-watch-model.ts";
import { builderNudger } from "./nudge.ts";
import { judgmentPass } from "./judgment.ts";
import { cleanupEveryMs, cleanupPass } from "./cleanup.ts";
import { agentInbox } from "./inbox.ts";
import { usageLimitResumer } from "./usage-limit.ts";
import { deadTurnResumer } from "./resume.ts";
import { usageCounter } from "./usage-counter.ts";
import { usageBackfill } from "./usage-backfill.ts";
import { startImageRollout } from "./image-rollout.ts";
import { loadImageRecipe, readClaudeManagedSettings, releasePins } from "../image/recipe.ts";
import { imageIdOf, imagePinsSchema } from "../protocol/images.ts";
import { harnessDefinitionsSchema } from "../protocol/agent-kinds.ts";
import { notWorker, withBuiltIns } from "../protocol/harnesses.ts";
import { runningCommit } from "../deploy/health.ts";
import { tokenHandoff } from "./chatgpt-token.ts";
import { antigravityLoginFile, antigravityLogins } from "./antigravity-login.ts";
import { ownerLogins } from "./owner-logins.ts";
import { chatgptLogins, githubLogins, type ChatgptSignInFlow } from "./login-flows.ts";
import type { CredentialStore } from "@earendil-works/pi-ai";
import { archiveOwnersLeft, retryFailedOfOwnersLeft } from "./owners-left.ts";
import { isDraining, turnGate } from "./drain.ts";
import { checkEveryMs, healthPasses, runDoctor, servedCertificate } from "./doctor-run.ts";
import { backedUpAt, readBackupStatus } from "./backup-status.ts";
import { backupStatusFile, controlPath, ports } from "../node-base/node-layout.ts";
import { backgroundReadMs, recordingHealth, sampleOf } from "./node-metrics.ts";
import { drainNodeMetrics } from "./node-metrics-store.ts";
import { healthSampling } from "./health-sampling.ts";
import { loopWatch } from "./loop-delay.ts";
import { services as startServices } from "./services.ts";

const absolutePath = z.string().refine(isAbsolute, "must be an absolute path");
const port = z.int().min(1).max(65_535);

/** Clear of every port in the node layout. */
export const defaultPreviewPorts = { first: 10200, last: 10999 } as const;

const configSchema = z.strictObject({
  db: z.string().min(1).transform(controlPath),
  https: z.strictObject({ hostname: z.string().regex(tsNet) }).optional(),
  gitIdentity: gitIdentitySchema.optional(),
  github: z.union([
    z.strictObject({ tokenFile: absolutePath }),
    z.strictObject({
      appId: z.union([z.string().min(1), z.int().positive().transform(String)]),
      clientId: z.string().min(1),
      installationId: z.int().positive(),
      privateKeyFile: absolutePath,
    }),
  ]).optional(),
  listen: z.strictObject({
    host: z.string().min(1),
    port: z.int().min(0).max(65_535),
    /** Every name callers use for the API, such as the MagicDNS name, the full ts.net name and the tailnet IP. */
    hostnames: z.array(z.string().min(1)).min(1),
  }),
  /** The control plane's own tailnet node. The CLI on the same machine calls the API as this node. */
  self: z.strictObject({ tailnetNodeId: tailnetNodeIdSchema }),
  nodes: z.array(z.strictObject({
    name: nodeNameSchema,
    tailnetHost: z.string().min(1),
    tailnetNodeId: tailnetNodeIdSchema,
  })).min(1),
  /** Where `nexus image build` builds. Absent, the control plane's own node, the entry of `nodes` that `self` names. */
  imageBuildNode: nodeNameSchema.optional(),
  /** Other tailnet nodes, such as your laptop and phone, whose callers may use the API. Required without `people`, refused with it. */
  callers: z.array(tailnetNodeIdSchema).optional(),
  deployers: z.array(tailnetNodeIdSchema).optional(),
  /** Each person of a shared install by tailnet login, as admin or engineer. Absent, the install is solo. */
  people: peopleSchema.optional(),
  deployKeys: z.record(tailnetNodeIdSchema, z.string().regex(digestPattern)).optional(),
  /** Shared secret file (mode 0640, root:nexus-control) sent as a Bearer token on every call to each node's probe. */
  probeKeyFile: absolutePath.optional(),
  /** The branch `nexus deploy main` resolves, which each node's deployer.json must name too. */
  releaseBranch: z.string().regex(releaseBranchPattern).default(defaultReleaseBranch),
  releaseRepository: z.string().regex(releaseRepositoryPattern).default(defaultReleaseRepository),
  /** The common dotfiles layer every new pylon pulls on boot. Absent, pylons keep the image's baked layer. */
  dotfiles: z.strictObject({ repo: gitUrl, ref: z.string().min(1) }).optional(),
  harness: z.strictObject({
    /** pi-durable's storage, such as /var/lib/nexus-control/harness.sqlite. Only this process may open it. */
    storage: absolutePath,
    /** The model login and the device ID, such as /var/lib/nexus-control/harness-credentials.json. */
    credentials: absolutePath,
    /** The model new threads start with, such as { "provider": "openai", "modelId": "gpt-6-astra" }. */
    model: z.strictObject({ provider: z.string().min(1), modelId: z.string().min(1) }),
  }),
  tailscaledSocket: z.string().min(1).optional(),
  /** The https ports previews are published on. Each node gives a port to one pylon at a time. */
  previewPorts: z.strictObject({ first: port, last: port })
    .refine((range) => range.first <= range.last && !(range.first <= ports.dashboard && range.last >= ports.dashboard), `first must not be above last, and port ${ports.dashboard} is reserved for the dashboard`)
    .default(defaultPreviewPorts),
  /** Type "continue" into a Claude worker that stopped on its usage limit, once the limit resets. Off unless set. */
  resumeAfterUsageLimit: z.boolean().default(false),
  imagePins: imagePinsSchema.optional(),
  /** Harness definitions beside the built-ins, by ID, with data fields only. A thread's pylon runs those set at its start, once the image installs them. */
  harnesses: harnessDefinitionsSchema.optional(),
  /** External agent-setup manifest file read in place of images/pylon/agent-setup/manifest.json on image builds. */
  agentSetupFile: absolutePath.optional(),
  /** A Markdown file whose text takes the built-in "Review before a pull request" section's place in every pylon's PYLON.md. Read once on startup. */
  guideFile: absolutePath.optional(),
  /** Claude Code managed settings read in place of images/pylon/claude-managed-settings.json, by image builds and by a start's model check. */
  claudeManagedSettingsFile: absolutePath.optional(),
  /** The install's seats, over its mode's defaults and under each project's. Its builder seat is the agent a start of `default` runs. */
  roles: rolesLayerSchema.extend({ builder: builderSeatSchema.exactOptional() }).optional(),
  /** A file only its owner can read, with the client ID and secret of `agy`'s own OAuth client, for a one-person install's Sign in with Google for Antigravity. */
  antigravityClientFile: absolutePath.optional(),
});
export type ControlPlaneConfig = z.infer<typeof configSchema> & { imageBuildNode: NodeName };

export async function readConfig(path: string): Promise<ControlPlaneConfig> {
  try {
    return parseConfig(await readFile(path, "utf8"));
  } catch (err) {
    throw new Error(`${path}: ${(err as Error).message}`);
  }
}

export function parseConfig(text: string): ControlPlaneConfig {
  const result = configSchema.safeParse(JSON.parse(text));
  if (!result.success) throw new Error(`invalid control plane config:\n${z.prettifyError(result.error)}`);
  const names = result.data.nodes.map((n) => n.name);
  if (new Set(names).size !== names.length) throw new Error(`invalid control plane config: node names repeat: ${names.join(", ")}`);
  const imageBuildNode = result.data.imageBuildNode ?? result.data.nodes.find((n) => n.tailnetNodeId === result.data.self.tailnetNodeId)?.name;
  if (imageBuildNode === undefined) throw new Error("invalid control plane config: imageBuildNode is required when self is not one of the nodes");
  if (!names.includes(imageBuildNode)) throw new Error(`invalid control plane config: imageBuildNode ${imageBuildNode} is not one of the nodes`);
  if (result.data.https && !result.data.listen.hostnames.includes(result.data.https.hostname)) throw new Error("https.hostname must be in listen.hostnames");
  const { people, callers, deployers } = result.data;
  if (people === undefined && callers === undefined) throw new Error("invalid control plane config: callers is required without people");
  const devices = [...callers === undefined ? [] : ["callers"], ...deployers === undefined ? [] : ["deployers"]];
  if (people !== undefined && devices.length > 0) throw new Error(`invalid control plane config: people admits callers by tailnet login, so ${devices.join(" and ")} must be absent`);
  const seats = people === undefined ? null : sharedSeatsWhy(result.data.roles);
  if (seats !== null) throw new Error(`invalid control plane config: ${seats} with people`);
  for (const [role, seat] of Object.entries(result.data.roles ?? {})) {
    const agent = seat !== null && "agent" in seat && seat.agent !== "nexus" ? seat.agent : null;
    const why = agent === null ? null : notWorker(agent, withBuiltIns(result.data.harnesses));
    if (why !== null) throw new Error(`invalid control plane config: roles.${role}: ${why}`);
  }
  if (people === undefined && result.data.github !== undefined && "appId" in result.data.github) {
    throw new Error("invalid control plane config: github App configuration requires people (a shared install)");
  }
  return { ...result.data, imageBuildNode };
}

export interface ControlPlane {
  readonly port: number;
  /** The plane's own registry. Its event followers see only the events appended through it, never another connection's. */
  readonly registry: Registry;
  close(): Promise<void>;
}

/** How often a service with no interval of its own polls. */
const passMs = 15_000;

type NodeAddress = Pick<NodeRecord, "name" | "tailnetHost" | "tailnetNodeId">;

export interface ControlPlaneOptions {
  /** Reads the token every probe is handed for the chatgpt login. Without it, probes get none. */
  chatgptToken?: () => Promise<string | undefined>;
  /** Stand-ins for OpenAI on a shared install: a person's Sign in with ChatGPT, and the refresh of their token. */
  chatgptSignIn?: ChatgptSignInFlow;
  chatgptAccess?: (store: CredentialStore) => Promise<string | undefined>;
  /** Stand-ins for each node's probe in tests. */
  probe?: (node: NodeAddress) => ProbeClient;
  /** Stands in for GitHub's GET /user, which a GitHub login reads its git identity from, in tests and the verify stack. */
  githubIdentity?: (token: string) => Promise<GitIdentity>;
  /** Stands in for GitHub's API in the verify stack, so its review loop runs. It lands nothing. */
  github?: GitHub & { token(): Promise<TokenAnswer> };
  /** Why the Nexus agent is off, with no model login (credentials.ts). Its threads, judgments, planning threads, and pi and Codex sessions are refused with it. */
  nexusAgentOff?: string;
}

/** Everything but the model login, so src/checks/control/thread-on-node.ts runs this same wiring with a scripted model. */
export async function startControlPlane(config: ControlPlaneConfig, models: Models, { chatgptToken, chatgptSignIn, chatgptAccess, probe, githubIdentity, github: standIn, nexusAgentOff: off }: ControlPlaneOptions = {}): Promise<ControlPlane> {
  const claudeManaged = await readClaudeManagedSettings(config.claudeManagedSettingsFile);
  let token: string | null = null;
  let appInstallation: ReturnType<typeof installationTokenSource> | null = null;
  let appFlow: ReturnType<typeof githubDeviceFlow> | null = null;
  if (config.github !== undefined) {
    if ("tokenFile" in config.github) {
      token = (await readFile(config.github.tokenFile, "utf8")).trim();
      if (tokenChecks.github(token) !== undefined) throw new Error("github.tokenFile must contain only a GitHub token");
    } else {
      const privateKeyPem = await readFile(config.github.privateKeyFile, "utf8");
      assertPrivateKeyPem(privateKeyPem);
      appInstallation = installationTokenSource({
        appId: config.github.appId,
        installationId: config.github.installationId,
        privateKeyPem,
      });
      appFlow = githubDeviceFlow(config.github.clientId);
    }
  }
  const probeKey = config.probeKeyFile === undefined ? undefined : await readProbeKey(config.probeKeyFile);
  const guide = config.guideFile === undefined ? undefined : await readFile(config.guideFile, "utf8");
  if (guide !== undefined && guide.trim() === "") throw new Error("guideFile must hold Markdown");
  const tailscaled = config.tailscaledSocket ?? linuxTailscaledSocket;
  const whois = localApiWhois(tailscaled);
  const registry = openRegistry(config.db, undefined, undefined, config.roles);
  for (const node of config.nodes) {
    registry.nodes.upsertNode({ name: node.name, tailnetHost: node.tailnetHost, tailnetNodeId: node.tailnetNodeId });
  }
  // It grows when a node joins, and everything handed it reads it when it acts.
  const probeMap = new Map<NodeName, ProbeClient>();
  const log = (message: string) => console.error(message);
  /** Every health read, the node page's, the API's and a judgment's, goes through the client, so each is recorded here. */
  const connect = (node: NodeAddress) => {
    const client = recordingHealth(probe?.(node) ?? connectProbe(node.name, node.tailnetHost, node.tailnetNodeId, { whois, ...(probeKey === undefined ? {} : { probeKey }) }),
      (h) => registry.nodeMetrics.recordHealthSample(node.name, sampleOf(h, Date.now(), (p) => registry.threads.pylon(p)?.thread ?? null)), log);
    probeMap.set(node.name, client);
    return client;
  };
  for (const node of [...config.nodes, ...registry.nodes.joinedNodes()]) if (!probeMap.has(node.name)) connect(node);
  const services = startServices();
  const people = peopleOf(config.people);
  archiveOwnersLeft(registry, people, log);
  const appToken = appInstallation === null ? undefined : () => appInstallation.token();
  // The harness's ChatGPT login is the install's one, so a shared install hands it to no probe.
  const handoff = services.start(chatgptToken === undefined || people.shared ? null : { everyMs: 60_000, ...tokenHandoff({ grant: chatgptTokenGrant, probes: () => [...probeMap.values()], token: chatgptToken }) });
  const antigravity = people.shared || config.antigravityClientFile === undefined ? undefined
    : antigravityLogins({ file: antigravityLoginFile(config.harness.credentials), clientFile: config.antigravityClientFile, log });
  const antigravityHandoff = services.start(antigravity === undefined ? null : { everyMs: 60_000, ...tokenHandoff({ grant: antigravityTokenGrant, probes: () => [...probeMap.values()], token: antigravity.token, log }) });
  const logins = loginStore(personStore(config.harness.credentials));
  const setups = setupStore(personSetups(config.harness.credentials));
  const owners = services.start(people.shared ? ownerLogins({
    registry, logins, setups, probes: probeMap, log,
    ...chatgptAccess === undefined ? {} : { access: chatgptAccess },
    ...appFlow === null ? {} : { githubRefresh: (refreshToken) => appFlow!.refresh(refreshToken) },
  }) : null);
  const bundles = owners ?? bundleDelivery({ setups, probes: probeMap });
  // Each person's ChatGPT and GitHub App tokens are refreshed with ten minutes left, so a pass a minute hands every pylon the new one well before the old expires.
  if (people.shared) {
    services.start({ everyMs: 60_000, poll: () => owners!.refreshAll([...people.roles.keys()]) });
  }
  const chatgpt = owners === null ? undefined : services.start(chatgptLogins({ logins, changed: (person) => owners.chatgptChanged(person), ...chatgptSignIn === undefined ? {} : { flow: chatgptSignIn } }));
  const githubAppLogins = owners === null || appFlow === null ? undefined : services.start(githubLogins({
    logins,
    flow: appFlow,
    githubIdentity: githubIdentity ?? readGithubIdentity,
    changed: (person) => owners.githubChanged(person),
  }));
  const peers = services.start(peerHandoff({ registry, probes: probeMap, log }));
  const loop = services.start(startLoop({
    registry, probes: [...probeMap.values()], previewPorts: config.previewPorts, gitIdentity: config.gitIdentity, ingest, people,
    githubAppToken: appToken, guide,
    onSnapshot(node, observation) {
      handoff?.observed(observation);
      antigravityHandoff?.observed(observation);
      owners?.observed(node, observation);
      if (people.shared) retryFailedOfOwnersLeft(registry, node, observation, log);
      peers.observed(node, observation.probeBootId);
    },
  }));
  const wake = (node: NodeName) => { void loop.wake(node); };
  const wakeThread = threadWaker(registry, wake);

  const conversations = registry.threads.harnessThreads().map((thread) => ({ thread, id: Number(thread.conversationId) as ConversationId }));
  const rawHarness = services.start(await openHarnessHost({
    storagePath: config.harness.storage,
    models,
    model: config.harness.model,
    locator: registryLocator({ registry, probes: probeMap, woken: loop.woken, waitMs: jobDeadlineMs.spawn }),
    tailscaled,
    ...(config.probeKeyFile === undefined ? {} : { probeKeyFile: config.probeKeyFile }),
    threads: conversations.filter(({ thread }) => thread.status !== "deleted").map(({ thread, id }) => ({ threadId: thread.id, conversationId: id, agentTurnRunning: thread.agentTurnRunning })),
    deleted: conversations.filter(({ thread }) => thread.status === "deleted").map(({ id }) => id),
    onAborted: (id) => registry.threads.recordAborted(String(id)),
    // The registry row is what the planner and the dashboard read.
    onParked: (id, parked) => registry.threads.recordParked(id as ThreadId, parked),
    onReply: (id, at) => registry.threads.recordReply(id as ThreadId, at),
    // A shared install's harness runs failure judgments alone, on the install's one model login.
    judgmentsOnly: people.shared,
    onActivity(threadId, facts) {
      const t = registry.threads.thread(threadId as ThreadId)!;
      registry.threads.recordActivity(t.id, { agent: facts.lastAgentActivityAt, agentTurnRunning: facts.agentTurnRunning });
      wakeThread(t);
    },
    log,
  }));

  const gate = turnGate(() => isDraining(registry.releases.drain(), registry.now()));
  const harness = gateTurns(off === undefined ? rawHarness : agentOff(rawHarness, off), gate);
  const recipe = () => loadImageRecipe(undefined, undefined, { agentSetupFile: config.agentSetupFile, claudeManagedSettings: claudeManaged.content, imagePins: config.imagePins, harnesses: config.harnesses });
  const images = services.start(startImageRollout({
    registry, probes: probeMap, buildNode: config.imageBuildNode,
    recipe,
    agentSetupFile: config.agentSetupFile,
    release: runningCommit,
  }));
  const inbox = agentInbox({ registry, harness, probes: probeMap, wake: wakeThread, log });
  const claude = services.start(claudeConversations({ registry, probes: probeMap, log }));
  const agents = agentReader(registry, harness, claude);
  const usage = services.start(usageCounter({ registry, probes: probeMap, harness }));
  const { github, landing } = standIn !== undefined
    ? { github: standIn, landing: null }
    : appToken !== undefined
      ? controlGitHub(appToken, people, () => appInstallation!.status())
      : token === null
        ? { github: null, landing: null }
        : controlGitHub(token, people);
  services.start(config.resumeAfterUsageLimit ? { everyMs: 30_000, ...usageLimitResumer({ registry, inbox, log }) } : null);
  const mirror = projectMirror({ githubToken: appToken ?? token });
  const backfill = services.start(usageBackfill({ registry, counter: usage, wake }));
  const threads = services.start(threadServices({
    registry, harness, mirror, dotfiles: config.dotfiles, gitIdentity: config.gitIdentity, wake, gate, log,
    queue: github !== null, planning: { replies: agents.replies }, people, models: claudeManaged.policy, owners: owners ?? undefined, setups, bundles,
    githubApp: appInstallation !== null, guide, harnesses: config.harnesses, nexusAgentOff: off,
  }));
  const { startThread, queue, pipeline, planning } = threads.api;
  const deployment = { self: config.self.tailnetNodeId, deployers: new Set(config.deployers ?? []), keys: config.deployKeys ?? {} };
  const checkRunDeps = { registry, probes: probeMap, startThread, wake: wakeThread };
  const reviews = services.start(github === null ? null : { everyMs: passMs, ...reviewLoop({
    registry, github, inbox, harnessModel: config.harness.model.modelId, harnesses: config.harnesses, startThread,
    agentState: agents.state,
    brief: agents.brief,
    personWrote: agents.personWrote,
    runs: (ended) => ({ checks: checkRuns({ ...checkRunDeps, ended }), live: checkRuns({ ...checkRunDeps, gate: verifyGate, ended }) }),
    release: { self: config.self.tailnetNodeId, repo: githubRepo(config.releaseRepository)!, branch: config.releaseBranch },
    lands: landing && { github: landing, mayLand: (caller) => isDeployer(registry, deployment, caller as TailnetNodeId) },
    people,
    wake: wakeThread,
    log,
  }) });
  const watch = services.start({ everyMs: prWatchMs, ...prWatcher({ registry, github, inbox, linked: reviews?.auto, fresh: (t) => loop.readGit(registry.threads.pylon(t.pylonId)!.node, t.pylonId) }) });
  // The events only run a step sooner: each poll above stays its fallback.
  services.start({ close: registry.threads.followEvents(["session.turn-ended", "thread.turn-ended", "release.changed"], (events) => {
    for (const id of new Set(events.flatMap((e) => e.kind === "release.changed" ? [] : e.thread ?? []))) {
      void watch.turnEnded(id as ThreadId);
      void reviews?.wake(id as ThreadId);
    }
    if (!events.some((e) => wakesDeployers(registry, e))) return;
    for (const probe of probeMap.values()) probe.wakeDeployer().catch((err: unknown) => log(`${probe.node}: waking its deployer failed: ${(err as Error).message}`));
  }) });
  services.start({ everyMs: passMs, poll: () => registry.threads.retainEvents() });
  for (const polled of threads.polls) services.start(polled && { everyMs: passMs, poll: () => polled.poll() });
  services.start(github === null ? null : { everyMs: passMs, ...builderNudger({ registry, github, inbox, personWroteTo: agents.personWrote, replies: agents.replies, wake: wakeThread, watch }) });
  services.start({ everyMs: passMs, ...deadTurnResumer({ registry, inbox, personWroteTo: agents.personWrote }) });
  // Judgments need no GitHub, so they run without a token too.
  services.start({ everyMs: passMs, ...judgmentPass({ registry, harness, probes: probeMap, wake, owners: bundles, guide, nexusAgentOff: off }) });
  const cleanup = services.start({ everyMs: cleanupEveryMs, ...cleanupPass({ registry, probes: probeMap, people, setups, log }) });
  const startedAt = Date.now();
  const pins = { release: await releasePins(), overrides: config.imagePins ?? {} };
  const loopDelay = services.start(loopWatch());
  const doctor = () => runDoctor({
    registry, self: config.self.tailnetNodeId, startedAt, loop: loopDelay.late,
    backupStatus: () => readBackupStatus(backupStatusFile),
    login: () => loginState(models, config.harness.model),
    ...antigravity === undefined ? {} : { antigravity: antigravity.state },
    // The API listens on one address, or on every one, where the loopback reaches it too.
    certificate: async () => config.https ? servedCertificate(config.listen.host === "0.0.0.0" ? "127.0.0.1" : config.listen.host === "::" ? "::1" : config.listen.host, ports.dashboard, config.https.hostname) : { kind: "none" },
    githubToken: async () => github === null ? { kind: "none" } : github.token(),
    tailnet: async () => parseTailscaleStatus(await localApiStatus(tailscaled)),
    pins,
    claudeModels: { file: claudeManaged.policy.file, recipe: async () => imageIdOf(await recipe()) },
    harnesses: config.harnesses ?? {},
  });
  // An archived disk kept for its usage goes once a backup that began after its read verified.
  services.start({ everyMs: 60_000, poll: () => readBackupStatus(backupStatusFile).then((s) => {
    const at = backedUpAt(s);
    if (at !== null) registry.threads.recordBackedUp(at);
  }).catch((err: unknown) => log(`recording the newest backup failed: ${(err as Error).message}`)) });
  const health = services.start({ everyMs: checkEveryMs, ...healthPasses({ registry, run: doctor, startedAt }) });
  services.start({ everyMs: backgroundReadMs, ...healthSampling({ registry, probes: probeMap, log }) });
  services.start({ everyMs: 60_000, poll: () => drainNodeMetrics(registry.nodeMetrics.pruneNodeMetrics, Date.now()).catch((err: unknown) => log(`pruning node metrics failed: ${(err as Error).message}`)) });
  const api = services.start(await startApi({
    dotfiles: config.dotfiles,
    ...(config.https ? { https: { port: ports.dashboard, certificate: () => localApiCertificate(config.https!.hostname, tailscaled) } } : {}),
    prWatchEnabled: github !== null,
    nexusAgentOff: off,
    features: { reviews, queue, pipeline, planning, cleanup, images, usageBackfill: backfill, doctor },
    startThread,
    gate,
    deployment: { ...deployment, releaseBranch: config.releaseBranch, releaseRepository: config.releaseRepository },
    registry, whois: localApiWhoisCaller(tailscaled), host: config.listen.host, port: config.listen.port,
    allowed: new Set([config.self.tailnetNodeId, ...config.callers ?? []]),
    people,
    logins,
    ...chatgpt === undefined ? {} : { chatgpt },
    ...githubAppLogins === undefined ? {} : { githubLogins: githubAppLogins },
    ...antigravity === undefined ? {} : { antigravity },
    setups,
    harnessDefinitions: withBuiltIns(config.harnesses),
    ...githubIdentity === undefined ? {} : { githubIdentity },
    joins: {
      whois: localApiWhoisNode(tailscaled),
      configured: new Set(config.nodes.map((n) => n.tailnetNodeId)),
      ...(probeKey === undefined ? {} : { probeKey }),
      joined(node) {
        if (!probeMap.has(node.name)) loop.follow(connect(node));
        void peers.all();
        console.error(`nexus control plane: ${node.name} joined as tailnet node ${node.tailnetNodeId}, following it`);
      },
    },
    hostnames: new Set(config.listen.hostnames),
    harness,
    claude,
    wake,
    probes: probeMap,
    previewPorts: config.previewPorts,
    health: health.latest,
    config: { pins, harnessModel: config.harness.model.modelId, harnesses: config.harnesses ?? {} },
    loop: loopDelay.latest,
    log,
  }));
  // After the API, whose delete it shares, so it closes first.
  services.start({ everyMs: retentionPassMs, ...retentionPass({ registry, deleteThread: api.deleteThread, log }) });
  console.error(`nexus control plane: API on ${config.listen.host}:${api.port}, following ${[...probeMap.keys()].join(", ")}`);

  return {
    port: api.port,
    registry,
    async close() {
      try {
        await services.close();
      } finally {
        registry.close();
      }
    },
  };
}

/** The control plane on the model login in harness.credentials, which it creates when absent. Without a login the Nexus agent is off. */
export async function startSignedIn(config: ControlPlaneConfig, options: Pick<ControlPlaneOptions, "probe"> = {}): Promise<ControlPlane> {
  const credentials = await openCredentials(config.harness.credentials);
  const models = harnessModels(credentials);
  const off = await nexusAgentOff(models, config.harness.model);
  if (off !== null) console.error(`nexus control plane: ${off}`);
  return startControlPlane(config, models, { ...options, chatgptToken: () => chatgptToken(models, credentials), ...off === null ? {} : { nexusAgentOff: off } });
}

async function main(configPath: string) {
  const controlPlane = await startSignedIn(await readConfig(configPath));
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => { controlPlane.close().then(() => process.exit(0), (err: unknown) => { console.error(err); process.exit(1); }); });
  }
}

if (import.meta.main) {
  const configPath = process.argv[2];
  if (configPath === undefined) {
    console.error("usage: node src/control/main.ts <config.json>");
    process.exit(2);
  }
  await main(configPath);
}
