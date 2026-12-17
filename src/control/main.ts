/**
 * The control plane process: `node src/control/main.ts <config.json>`, run by deploy/nexus-control.service.
 * It opens the registry, follows every configured node's probe, runs every thread's agent in the harness, and
 * serves the API until SIGINT or SIGTERM.
 */
import { readFile } from "node:fs/promises";
import type { NodeName, TailnetNodeId, ThreadId } from "../foundation/ids.ts";
import { connectProbe, type ProbeClient } from "../protocol/client.ts";
import { wakesDeployers } from "./releases.ts";
import { isDeployer, threadWaker } from "./access.ts";
import { peopleOf } from "./people.ts";
import { installPolicy } from "./install-policy.ts";
import { readConfig, type ControlPlaneConfig } from "./config.ts";
import { githubIdentity as readGithubIdentity, loginStore } from "./logins.ts";
import { assertPrivateKeyPem, githubDeviceFlow, installationTokenSource } from "./github-app.ts";
import { setupStore } from "./setups.ts";
import { personSetups, personStore } from "../node-base/people-layout.ts";
import { antigravityTokenGrant, chatgptCodexTokenGrant, chatgptTokenGrant, tokenChecks } from "../protocol/secret-grants.ts";
import type { GitIdentity } from "../protocol/spawn.ts";
import { ingest } from "./reconcile.ts";
import { linuxTailscaledSocket, localApiWhois, localApiWhoisCaller, localApiWhoisNode, localApiCertificate, localApiStatus } from "../node-base/tailscaled.ts";
import { readProbeKey } from "../node-base/probe-key.ts";
import { parseTailscaleStatus } from "../tailscale.ts";
import type { Models } from "@earendil-works/pi-ai/models";
import { chatgptToken, codexLogin, harnessModels, loginState, nexusAgentOff, openCredentials, type CodexLogin } from "./harness/credentials.ts";
import { senders, type Sender } from "./agent-protocol.ts";
import { agentOff, gateTurns, judgmentsOnly } from "./harness-policy.ts";
import { openHarnessHost, type ConversationId, type HarnessHost } from "./harness/host.ts";
import { composeControlPlane } from "./compose.ts";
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
import { projectMirror } from "./mirror.ts";
import { checkRuns, verifyGate } from "./gate.ts";
import { prWatcher } from "./pr-watch.ts";
import { prWatchMs } from "./pr-watch-model.ts";
import { builderNudger } from "./nudge.ts";
import { judgmentPass } from "./judgment.ts";
import { cleanupEveryMs, cleanupPass } from "./cleanup.ts";
import { agentInbox } from "./inbox.ts";
import { usageLimitResumer } from "./usage-limit.ts";
import { deadTurnResumer } from "./resume.ts";
import { workerHandback } from "./handback.ts";
import { usageCounter } from "./usage-counter.ts";
import { usageBackfill } from "./usage-backfill.ts";
import { startImageRollout } from "./image-rollout.ts";
import { loadImageRecipe, readClaudeManagedSettings, releasePins } from "../image/recipe.ts";
import { imageIdOf } from "../protocol/images.ts";
import { runningCommit } from "../deploy/health.ts";
import { tokenHandoff } from "./chatgpt-token.ts";
import { antigravityLoginFile, antigravityLogins } from "./antigravity-login.ts";
import { chatgptLogins, codexPasted, githubLogins, piCodexSignIn, type ChatgptSignInFlow } from "./login-flows.ts";
import type { CredentialStore } from "@earendil-works/pi-ai";
import { archiveOwnersLeft, retryFailedOfOwnersLeft } from "./owners-left.ts";
import { checkEveryMs, healthPasses, runDoctor, servedCertificate } from "./doctor-run.ts";
import { backedUpAt, readBackupStatus } from "./backup-status.ts";
import { backupStatusFile, ports } from "../node-base/node-layout.ts";
import { backgroundReadMs, recordingHealth, sampleOf } from "./node-metrics.ts";
import { drainNodeMetrics } from "./node-metrics-store.ts";
import { healthSampling } from "./health-sampling.ts";
import { loopWatch } from "./loop-delay.ts";
import { services as startServices } from "./services.ts";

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
  /** The install's Codex login, whose token every probe is handed on a one-person install. Without it, probes get none. */
  codex?: CodexLogin;
  /** Stands in for OpenAI's Codex sign-in in tests. */
  codexSignIn?: ChatgptSignInFlow;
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
export async function startControlPlane(config: ControlPlaneConfig, models: Models, { chatgptToken, codex, codexSignIn, chatgptSignIn, chatgptAccess, probe, githubIdentity, github: standIn, nexusAgentOff: off }: ControlPlaneOptions = {}): Promise<ControlPlane> {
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
  const people = peopleOf(config.people);
  const policy = installPolicy(people);
  const registry = openRegistry(config.db, undefined, undefined, config.roles, config.harnesses, policy);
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
  archiveOwnersLeft(registry, policy, log);
  const appToken = appInstallation === null ? undefined : () => appInstallation.token();
  // The harness's ChatGPT login is the install's one, so a shared install hands it to no probe.
  const handoff = services.start(chatgptToken === undefined || policy.personScopedLogins ? null : { everyMs: 60_000, ...tokenHandoff({ grant: chatgptTokenGrant, probes: () => [...probeMap.values()], token: chatgptToken }) });
  // The install's Codex login, like its ChatGPT login, is a one-person install's. A sign-in reaches the probes at once.
  const codexHandoff = services.start(codex === undefined || policy.personScopedLogins ? null : { everyMs: 60_000, ...tokenHandoff({ grant: chatgptCodexTokenGrant, probes: () => [...probeMap.values()], token: codex.token, log }) });
  const codexSignIns = codexHandoff === null ? undefined : {
    login: codex!,
    signIns: services.start(chatgptLogins({
      login: codexPasted,
      logins: { chatgptDevice: async () => "", signedIn: (_, exchange) => codex!.store(exchange) },
      flow: codexSignIn ?? piCodexSignIn,
      changed: () => void codexHandoff.changed(),
    })),
  };
  const antigravity = policy.personScopedLogins || config.antigravityClientFile === undefined ? undefined
    : antigravityLogins({ file: antigravityLoginFile(config.harness.credentials), clientFile: config.antigravityClientFile, log });
  const antigravityHandoff = services.start(antigravity === undefined ? null : { everyMs: 60_000, ...tokenHandoff({ grant: antigravityTokenGrant, probes: () => [...probeMap.values()], token: antigravity.token, log }) });
  const logins = loginStore(personStore(config.harness.credentials));
  const setups = setupStore(personSetups(config.harness.credentials));
  const { github, landing } = standIn !== undefined
    ? { github: standIn, landing: null }
    : appToken !== undefined
      ? controlGitHub(appToken, policy, () => appInstallation!.status())
      : token === null
        ? { github: null, landing: null }
        : controlGitHub(token, policy);
  const mirror = projectMirror({ githubToken: appToken ?? token });
  const peers = services.start(peerHandoff({ registry, probes: probeMap, log }));
  let loop!: ReturnType<typeof startLoop>;
  let wakeThread!: ReturnType<typeof threadWaker>;
  const composed = await composeControlPlane<HarnessHost>({
    registry,
    probes: probeMap,
    people,
    policy,
    logins,
    setups,
    ownerLogins: {
      ...chatgptAccess === undefined ? {} : { access: chatgptAccess },
      ...appFlow === null ? {} : { githubRefresh: (refreshToken) => appFlow!.refresh(refreshToken) },
    },
    mirror,
    log,
    dotfiles: config.dotfiles,
    gitIdentity: config.gitIdentity,
    guide,
    models: claudeManaged.policy,
    nexusAgentOff: off,
    githubApp: appInstallation !== null,
    queue: github !== null,
    planning: true,
    async runtime({ gate, owners }) {
      services.start(owners);
      // Each person's ChatGPT and GitHub App tokens are refreshed with ten minutes left, so a pass a minute hands every pylon the new one well before the old expires.
      if (policy.personScopedLogins) {
        services.start({ everyMs: 60_000, poll: () => owners!.refreshAll(policy.loginOwners()) });
      }
      loop = services.start(startLoop({
        registry, probes: [...probeMap.values()], previewPorts: config.previewPorts, gitIdentity: config.gitIdentity, ingest, policy,
        githubAppToken: appToken, guide,
        onSnapshot(node, observation) {
          handoff?.observed(observation);
          codexHandoff?.observed(observation);
          antigravityHandoff?.observed(observation);
          owners?.observed(node, observation);
          if (policy.ownersCanLeave) retryFailedOfOwnersLeft(registry, node, observation, log);
          peers.observed(node, observation.probeBootId);
        },
      }));
      const wake = (node: NodeName) => { void loop.wake(node); };
      wakeThread = threadWaker(registry, wake);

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
        refuseUnfinishedThreadWork: policy.harnessJudgmentsOnly,
        senderName: (sender) => senders[sender as Sender].name,
        onActivity(threadId, facts) {
          const t = registry.threads.thread(threadId as ThreadId)!;
          registry.threads.recordActivity(t.id, { agent: facts.lastAgentActivityAt, agentTurnRunning: facts.agentTurnRunning });
          wakeThread(t);
        },
        log,
      }));
      const sharedHarness = policy.harnessJudgmentsOnly ? judgmentsOnly(rawHarness, policy, registry.harnesses) : rawHarness;
      return { harness: gateTurns(off === undefined ? sharedHarness : agentOff(sharedHarness, off), gate), wake };
    },
  });
  const { owners, bundles, harness, wake, workers, agents, threads } = composed;
  const chatgpt = owners === null ? undefined : services.start(chatgptLogins({ logins, changed: (person) => owners.chatgptChanged(person), ...chatgptSignIn === undefined ? {} : { flow: chatgptSignIn } }));
  const githubAppLogins = owners === null || appFlow === null ? undefined : services.start(githubLogins({
    logins,
    flow: appFlow,
    githubIdentity: githubIdentity ?? readGithubIdentity,
    changed: (person) => owners.githubChanged(person),
  }));
  const recipe = () => loadImageRecipe(undefined, undefined, { agentSetupFile: config.agentSetupFile, claudeManagedSettings: claudeManaged.content, imagePins: config.imagePins, harnesses: config.harnesses });
  const images = services.start(startImageRollout({
    registry, probes: probeMap, buildNode: config.imageBuildNode,
    recipe,
    agentSetupFile: config.agentSetupFile,
    release: runningCommit,
  }));
  const inbox = agentInbox({ registry, harness, probes: probeMap, wake: wakeThread, log });
  services.start(workers);
  const usage = services.start(usageCounter({ registry, probes: probeMap, harness }));
  services.start(config.resumeAfterUsageLimit ? { everyMs: 30_000, ...usageLimitResumer({ registry, inbox, log }) } : null);
  const backfill = services.start(usageBackfill({ registry, counter: usage, wake }));
  services.start(threads);
  const { startThread } = threads.api;
  const deployment = { self: config.self.tailnetNodeId, deployers: new Set(config.deployers ?? []), keys: config.deployKeys ?? {} };
  const checkRunDeps = { registry, probes: probeMap, startThread, wake: wakeThread };
  const reviews = services.start(github === null ? null : { everyMs: passMs, ...reviewLoop({
    registry, github, inbox, harnessModel: config.harness.model.modelId, startThread,
    agentState: agents.state,
    brief: agents.brief,
    personWrote: agents.personWrote,
    runs: (ended) => ({ checks: checkRuns({ ...checkRunDeps, ended }), live: checkRuns({ ...checkRunDeps, gate: verifyGate, ended }) }),
    release: { self: config.self.tailnetNodeId, repo: githubRepo(config.releaseRepository)!, branch: config.releaseBranch },
    lands: landing && { github: landing, mayLand: (caller) => isDeployer(registry, deployment, caller as TailnetNodeId) },
    policy,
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
  const handbacks = workerHandback({ registry, probes: probeMap, wake, log });
  services.start({ everyMs: passMs, poll: () => handbacks.expire() });
  // Judgments need no GitHub, so they run without a token too.
  services.start({ everyMs: passMs, ...judgmentPass({ registry, harness, probes: probeMap, wake, owners: bundles, guide, nexusAgentOff: off }) });
  const cleanup = services.start({ everyMs: cleanupEveryMs, ...cleanupPass({ registry, probes: probeMap, policy, setups, log }) });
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
  const api = services.start(await composed.startApi({
    listen: {
      host: config.listen.host,
      port: config.listen.port,
      hostnames: new Set(config.listen.hostnames),
      ...(config.https ? { https: { port: ports.dashboard, certificate: () => localApiCertificate(config.https!.hostname, tailscaled) } } : {}),
    },
    auth: {
      whois: localApiWhoisCaller(tailscaled),
      allowed: new Set([config.self.tailnetNodeId, ...config.callers ?? []]),
      deployment: { ...deployment, releaseBranch: config.releaseBranch, releaseRepository: config.releaseRepository },
      ...chatgpt === undefined ? {} : { chatgpt },
      ...githubAppLogins === undefined ? {} : { githubLogins: githubAppLogins },
      ...antigravity === undefined ? {} : { antigravity },
      ...codexSignIns === undefined ? {} : { codex: codexSignIns },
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
    },
    services: {
      previewPorts: config.previewPorts,
      health: health.latest,
      loop: loopDelay.latest,
      woken: loop.woken,
    },
    features: {
      prWatchEnabled: github !== null,
      reviews,
      cleanup,
      images,
      usageBackfill: backfill,
      doctor,
      config: { pins, harnessModel: config.harness.model.modelId },
    },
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
  return startControlPlane(config, models, { ...options, chatgptToken: () => chatgptToken(models, credentials), codex: codexLogin(models, credentials), ...off === null ? {} : { nexusAgentOff: off } });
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
