/**
 * Production composition builder for the control plane's core services and HTTP API, shared by `main.ts` and
 * `test-support/api-kit.ts`. Callers pass their boundary dependencies (registry, probes, stores, mirror, harness, and
 * transport/feature options) and do not reassemble owners, bundles, conversations, thread services, the drain gate, or
 * the API wiring between them.
 */
import type { CredentialStore } from "@earendil-works/pi-ai";
import type { NodeName } from "../foundation/ids.ts";
import type { ProbeClient } from "../protocol/client.ts";
import { withBuiltIns, type HarnessDefinitions } from "../protocol/harnesses.ts";
import type { ClaudeModelPolicy } from "../protocol/models.ts";
import type { Roles } from "../protocol/roles.ts";
import type { GitIdentity } from "../protocol/spawn.ts";
import { agentReader } from "./agent-conversation.ts";
import { startApi, type Api, type ApiOptions } from "./api/server.ts";
import { claudeConversations } from "./claude-conversation.ts";
import { isDraining, turnGate, type TurnGate } from "./drain.ts";
import { noFeatures, type Features } from "./features.ts";
import type { Log } from "./log-once.ts";
import type { LoginStore } from "./logins.ts";
import type { PylonOverlay } from "./overlay.ts";
import { ownerLogins, type OwnerLogins } from "./owner-logins.ts";
import type { People } from "./people.ts";
import type { InstallPolicy } from "./install-policy.ts";
import type { Registry } from "./registry.ts";
import { bundleDelivery, type BundleDelivery, type SetupStore } from "./setups.ts";
import type { ProjectMirror } from "./templates.ts";
import type { ThreadHarness } from "./thread-agent.ts";
import { threadServices } from "./thread-services.ts";

/** The probe methods shared by the API, worker conversation readers, owner login handoffs, and setup bundles. */
export type ControlPlaneProbe = Pick<ProbeClient, "command" | "stream" | "health" | "putPylonSecret" | "putBundle" | "dropPylonSecrets">;

/** Optional production overrides for `ownerLogins` on a shared install. */
export interface OwnerLoginWiring {
  access?: (store: CredentialStore) => Promise<string | undefined>;
  githubRefresh?: (refreshToken: string) => Promise<{ accessToken: string; refreshToken: string; expiresAt: number }>;
}

/** The API options supplied by the caller beyond the services `composeControlPlane` wires itself. */
export interface ComposedApiOptions {
  listen: ApiOptions["listen"];
  auth: Omit<ApiOptions["auth"], "people" | "logins" | "setups">;
  services: Pick<ApiOptions["services"], "previewPorts" | "health" | "loop" | "woken" | "harnessDefinitions"> & {
    /** Overrides the composed probe map for API routes when a test supplies a custom map. */
    probes?: ApiOptions["services"]["probes"];
  };
  /** Extra features beyond `queue`, `pipeline`, and `planning`, which come from `threadServices`. */
  features?: Partial<Omit<ApiOptions["features"], "queue" | "pipeline" | "planning">>;
}

export interface ComposeBaseOptions {
  registry: Registry;
  probes: ReadonlyMap<NodeName, ControlPlaneProbe>;
  /** Defaults to `probes`; a test that replaces the API/transcript probe map passes it here. */
  claudeProbes?: ReadonlyMap<NodeName, Pick<ProbeClient, "stream">> | undefined;
  /** Who uses the install (forwarded to the HTTP API for access control and per-person routes). */
  people: People;
  policy: InstallPolicy;
  logins: LoginStore;
  setups: SetupStore;
  ownerLogins?: OwnerLoginWiring | undefined;
  mirror: ProjectMirror;
  log: Log;
  gate?: TurnGate | undefined;
  dotfiles?: PylonOverlay["dotfiles"] | undefined;
  gitIdentity?: GitIdentity | undefined;
  guide?: string | undefined;
  harnesses?: HarnessDefinitions | undefined;
  models?: ClaudeModelPolicy | undefined;
  roles?: Roles | undefined;
  nexusAgentOff?: string | undefined;
  githubApp?: boolean | undefined;
  /** Enables the queue and pipeline services. */
  queue?: boolean | undefined;
  /** Enables the planning pass over `agents.replies`. */
  planning?: boolean | undefined;
}

export type ComposeOptions<H extends ThreadHarness = ThreadHarness> = ComposeBaseOptions & (
  | { harness: H; wake: (node: NodeName) => void }
  | {
    /** Starts boundary services that depend on `gate`/`owners`/`bundles` (such as the loop and pi-durable harness). */
    runtime(ctx: { gate: TurnGate; owners: OwnerLogins | null; bundles: BundleDelivery; policy: InstallPolicy }): Promise<{ harness: H; wake: (node: NodeName) => void }>;
  }
);

export async function composeControlPlane<H extends ThreadHarness = ThreadHarness>(options: ComposeOptions<H>) {
  const {
    registry,
    probes,
    claudeProbes = probes,
    people,
    policy,
    logins,
    setups,
    ownerLogins: ownerWiring,
    mirror,
    log,
    dotfiles,
    gitIdentity,
    guide,
    harnesses,
    models,
    roles,
    nexusAgentOff,
    githubApp,
    queue = false,
    planning = false,
  } = options;

  const gate = options.gate ?? turnGate(() => isDraining(registry.releases.drain(), registry.now()));
  const owners = policy.personScopedLogins
    ? ownerLogins({
      registry,
      logins,
      setups,
      probes,
      log,
      ...ownerWiring?.access === undefined ? {} : { access: ownerWiring.access },
      ...ownerWiring?.githubRefresh === undefined ? {} : { githubRefresh: ownerWiring.githubRefresh },
    })
    : null;
  const bundles: BundleDelivery = owners ?? bundleDelivery({ setups, probes });

  const { harness, wake } = "runtime" in options
    ? await options.runtime({ gate, owners, bundles, policy })
    : { harness: options.harness, wake: options.wake };

  const claude = claudeConversations({ registry, probes: claudeProbes, log });
  const agents = agentReader(registry, harness, claude);
  const threads = threadServices({
    registry,
    harness,
    mirror,
    dotfiles,
    gitIdentity,
    wake,
    gate,
    log,
    queue,
    planning: planning ? { replies: agents.replies } : null,
    policy,
    roles,
    models,
    owners: owners ?? undefined,
    setups,
    bundles,
    githubApp,
    guide,
    harnesses,
    nexusAgentOff,
  });

  const harnessDefinitions = harnesses === undefined ? undefined : withBuiltIns(harnesses);

  const startComposedApi = (apiOptions: ComposedApiOptions): Promise<Api> => {
    const { listen, auth, services, features } = apiOptions;
    const { probes: apiProbes, harnessDefinitions: overrideDefinitions, ...serviceRest } = services;
    return startApi({
      listen,
      auth: {
        ...auth,
        people,
        logins,
        setups,
      },
      services: {
        dotfiles,
        nexusAgentOff,
        registry,
        harness,
        claude,
        startThread: threads.api.startThread,
        wake,
        probes: apiProbes ?? probes,
        gate,
        log,
        ...serviceRest,
        ...overrideDefinitions !== undefined
          ? { harnessDefinitions: overrideDefinitions }
          : harnessDefinitions === undefined ? {} : { harnessDefinitions },
      },
      features: {
        ...noFeatures,
        ...features,
        queue: threads.api.queue,
        pipeline: threads.api.pipeline,
        planning: threads.api.planning,
      },
      policy,
    });
  };

  async function close(): Promise<void> {
    await threads.close();
    claude.close();
    await owners?.close();
  }

  return { people, policy, gate, owners, bundles, harness, wake, claude, agents, threads, startApi: startComposedApi, close };
}
