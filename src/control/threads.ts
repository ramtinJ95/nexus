import { createHash } from "node:crypto";
import { checkSeedSignIn, handoffPrompt, handoffSession } from "./handoff.ts";
import { matchesPattern } from "../contract/handoff.ts";
import { fullCommit } from "../protocol/deploy.ts";
import { inlinePromptChars, maxOpenPromptChars, maxPromptChars as maxPersonPromptChars } from "../protocol/commands.ts";
import type { HarnessHost } from "./harness/host.ts";
import { chooseTemplate, setupHashOf, templateAuth, type ProjectMirror, type SetupInputs } from "./templates.ts";
import { bootSecrets, effectiveAllowedHosts, gitIdentityOf, hasRemote, withHttpsHosts, type OwnerReach, type RemoteProject } from "./project.ts";
import type { Project } from "../contract/projects.ts";
import type { PylonOverlay } from "./overlay.ts";
import { liveHashOf, type BootInputs, type Checkout, type OwnerSetup, type RepoInit } from "../protocol/spawn.ts";
import { newThreadId, pylonIdOf, type ImageId, type NodeName, type Person, type ProjectId, type TemplateId } from "../foundation/ids.ts";
import { newPylonRecord, type PylonRecord } from "./tick.ts";
import { NoRoom, Refusal } from "./refusal.ts";
import { memoryShort, namedDiskShort, placeAuto, placeNear, probeSupports } from "./placement.ts";
import type { Placement, Thread, ThreadSetup } from "../contract/threads.ts";
import { pylonLive } from "./live.ts";
import { deniedEntry, type ClaudeModelPolicy } from "../protocol/models.ts";
import { defaultRoles, layered, type Roles } from "../protocol/roles.ts";
import { notWorker, withBuiltIns, type HarnessDefinitions } from "../protocol/harnesses.ts";
import { claudeTextProblem } from "../protocol/agent-kinds.ts";
import { defaultAgent, promptProblem } from "../contract/threads-parse.ts";
import type { Registry } from "./registry.ts";
import type { Start, StartKey, StartRequest } from "./start-request.ts";
import { standingRulesFor, withStandingRules } from "./standing-rules.ts";
import { pylonAgentsOnly, solo, type People } from "./people.ts";
import { installPolicy, installPolicyOf, type InstallPolicy } from "./install-policy.ts";
import type { OwnerLogins } from "./owner-logins.ts";
import type { BundleDelivery, FrozenBundle, FrozenSetup, SetupStore } from "./setups.ts";
import type { PromptPrefixes } from "../contract/setup.ts";
import { indefinite, resolveWorkerHarness, workerDriverFor } from "./worker-driver.ts";

type ThreadsRegistry = Pick<Registry, "threads" | "images" | "nodeMetrics" | "nodes" | "now" | "projects" | "placement" | "bundles" | "roles">;

/** A start's request ID with a hash of what it asks for, so a repeat of the ID with another body is told apart. */
export const startKey = (requestId: string, fields: unknown): StartKey => ({ requestId, body: createHash("sha256").update(JSON.stringify(fields)).digest("hex") });

/** The builder seat of `project`: its mode's default, with control.json's seats and the project's over it. */
const builderSeat = (registry: Pick<Registry, "roles" | "projects">, shared: boolean, project: string) =>
  layered(defaultRoles(shared), [registry.roles, registry.projects.project(project as ProjectId)?.roles]).builder;

/** A brief's agent, message and model, as a start or an item gives them, and a named agent's first prompt. */
interface Named { agent?: string | undefined; message?: string | undefined; model?: string | undefined; claude?: string | undefined }

/**
 * A start's or an item's `agent`, `message` and `model`, with an agent of `default` read from the builder seat: a Nexus
 * agent thread with the message as its first, or the seat's worker with the message as its first prompt, on the seat's
 * model unless the start names one. Any other brief is as it was given.
 */
export function withBuilderSeat(registry: Pick<Registry, "roles" | "projects">, shared: boolean, project: string, { agent, message, model }: Omit<Named, "claude">): Named {
  if (agent !== defaultAgent) return { agent, message, model };
  const seat = builderSeat(registry, shared, project);
  if (seat.agent === "nexus") {
    if (model !== undefined) throw new Refusal("invalid", "model names a worker's model, and the builder seat is the Nexus agent, which runs the harness's model. Name an agent, or leave out the model");
    return { message };
  }
  const problem = promptProblem(message ?? "");
  if (problem !== null) throw new Refusal("invalid", `message: ${problem}`);
  return { agent: seat.agent, claude: message!.trim(), model: model ?? seat.model };
}

/** Refuses a start's or an item's `agent` that no definition names as a worker, or that the install policy has off. */
export function checkAgent(agent: string | undefined, known: HarnessDefinitions, policyOrShared: Pick<InstallPolicy, "workerAllowed"> | boolean): void {
  if (agent === undefined) return;
  const refused = notWorker(agent, known);
  if (refused !== null) throw new Refusal("invalid", `agent: ${refused}`);
  // As a session of it opens on a shared install only when its definition says so (pylon-routes.ts).
  const definition = known[agent]!;
  const allowed = typeof policyOrShared === "boolean" ? !policyOrShared || definition.shared : policyOrShared.workerAllowed(definition);
  if (!allowed) throw new Refusal("forbidden", `${definition.label} is off on a shared install, so no ${agent} worker starts there. Start a Claude Code worker instead`, "pylon-agents-only");
}

/** The owner's first-prompt prefix for the harness of a start's worker, or null when the start has no worker prompt or the owner set none for it. */
export const prefixFor = (prefixes: PromptPrefixes | null | undefined, request: Pick<StartRequest, "agent" | "claude">): string | null =>
  request.claude === undefined ? null : prefixes?.[resolveWorkerHarness(request.agent)] ?? null;

/**
 * A handoff's conversation continues only in a worker of its own harness, and names one path per file its harness's
 * definition names, each one that file's pattern takes for the session, so its seed writes only where the definition says.
 */
function checkHandoff({ handoff, agent }: Pick<StartRequest, "handoff" | "agent">, known: HarnessDefinitions): void {
  const conversation = handoff?.conversation;
  if (conversation === undefined) return;
  const { harness } = conversation;
  if (harness !== resolveWorkerHarness(agent)) throw new Refusal("invalid", `handoff moves a ${harness} session, which only a ${harness} worker continues, so its agent is ${harness}`);
  const definition = Object.hasOwn(known, conversation.harness) ? known[conversation.harness]!.conversation : undefined;
  if (definition === undefined) throw new Refusal("invalid", `handoff: a ${conversation.harness} session's conversation cannot be handed off, since its harness's definition names no conversation. A handoff without a conversation moves the checkout alone`);
  const { files } = definition;
  if (conversation.files.length !== files.length || conversation.files.some(({ path }, i) => !matchesPattern(files[i]!.path, conversation.session, path))) {
    throw new Refusal("invalid", `handoff: the files of ${conversation.harness} session ${conversation.session} are ${files.map(({ path }) => path.replaceAll("{id}", conversation.session)).join(", ")} under its store, where * is one folder or part of a name, and the start named ${conversation.files.map(({ path }) => path).join(", ")}`);
  }
}

/** A handoff start's parts, which the API's rules require together, or undefined for any other start. */
function handedOff({ handoff, branch, claude }: StartRequest) {
  if (handoff === undefined) return undefined;
  if (branch === undefined || claude === undefined) throw new Refusal("invalid", "a handoff needs its branch and the message its session gets first");
  return { handoff, branch, message: claude };
}

/**
 * Puts the owner's first-prompt prefix for the worker's harness in front unless none is set, the thread is a reviewer,
 * or the prompt already starts with it. A handoff's prompt is the note that the session moved and then the person's
 * message, with no prefix, since it continues a conversation rather than starting one.
 */
export function claudePromptOf({ request, role }: Pick<Start, "request" | "role">, prefix: string | null): string | undefined {
  const moved = handedOff(request);
  if (moved?.handoff.conversation !== undefined) return handoffPrompt(moved.handoff, moved.branch, moved.message);
  if (request.claude === undefined || prefix === null || role === "reviewer") return request.claude;
  const escaped = RegExp.escape(prefix);
  return new RegExp(`^${escaped}(?:\\s|$)`).test(request.claude) ? request.claude : `${prefix} ${request.claude}`;
}

/** Checks that a worker's first prompt fits, with its optional prefix and the project's standing rules. */
function checkClaudePrompt(project: Project, start: Pick<Start, "request" | "role">, claudePrompt: string | undefined, prefix: string | null, rules: ReturnType<typeof standingRulesFor>, harnesses?: HarnessDefinitions) {
  if (claudePrompt === undefined) return;
  const driver = workerDriverFor(start.request.agent, harnesses);
  // A reviewer's first request carries the pull request's description and the builder's brief, which Nexus does not
  // bound, so it may be as long as an open session takes. The probe hands one past the command line's room in a file.
  const maxPromptChars = start.role === "reviewer" ? maxOpenPromptChars : maxPersonPromptChars;
  const added = start.request.handoff?.conversation !== undefined ? " with the note that its session moved" : prefix !== null && claudePrompt !== start.request.claude ? ` including ${prefix}` : "";
  if (claudePrompt.length > maxPromptChars) throw new Refusal("invalid", `${driver.shortName} prompt${added} exceeds ${maxPromptChars} characters`, "too-long");
  if (withStandingRules(claudePrompt, rules).length > maxPromptChars) {
    throw new Refusal("invalid", `${driver.shortName} prompt${added} and project ${project.id}'s standing rules exceeds ${maxPromptChars} characters. Shorten the brief, or the rules that nexus project show ${project.id} prints`, "too-long");
  }
  // An ACP worker's first prompt is sent as its messages are, which take only what Claude's prompt takes as typed.
  const unsendable = driver.checksFirstPromptAsTyped ? claudeTextProblem(withStandingRules(claudePrompt, rules)) : null;
  if (unsendable !== null) throw new Refusal("invalid", `${start.request.agent}'s first prompt, with project ${project.id}'s standing rules if it has any, cannot be sent: ${unsendable}`);
}

/** A check or verify thread runs commands in its pylon and has no agent, so only another role's start talks to one. */
const hasConversation = (role: Start["role"]): role is Exclude<Start["role"], "check" | "verify"> => role !== "check" && role !== "verify";

/** What a pylon keeps for life of its owner's setup as their start read it: the files and the bundle's ID and sha256, or nothing when they synced neither. */
function ownerSetupOf(owner: Person, setup: FrozenSetup | null): Pick<BootInputs, "ownerSetup"> {
  if (setup === null || (setup.files.length === 0 && setup.bundle === null)) return {};
  return { ownerSetup: { person: owner, files: setup.files, ...setup.bundle === null ? {} : { bundle: { id: setup.bundle.id, sha256: setup.bundle.sha256 } } } };
}

/** What a refusal of a start on the Nexus agent names, by the thread's role, on a shared install or with the agent off. */
const harnessStarts = {
  builder: "A start must name a pylon agent, and a message brief is the Nexus agent's first message",
  planning: "A planning thread runs on the Nexus agent, so it cannot start",
  reviewer: "A reviewer on the Nexus agent cannot start",
} as const;

/** The inputs placement weighs, shared by a start and the read-only project preview. */
export function placementNeed(project: Project, request: Pick<StartRequest, "branch" | "commit" | "resources">, image: BootInputs["image"], dotfiles: PylonOverlay["dotfiles"], owner?: OwnerReach, ownerSetup?: OwnerSetup) {
  const branch = request.branch ?? project.defaultBranch;
  const repo: RepoInit = hasRemote(project)
    ? { kind: "clone", url: project.repoUrl, checkout: { branch, commit: request.commit ?? `origin/${branch}` } }
    : { kind: "empty", branch };
  return { image, resources: resourcesOf(request.resources, project), network: { ...bootNetwork(project, dotfiles?.repo, owner), defaultBranch: project.defaultBranch }, repo, dotfiles, ...ownerSetup === undefined ? {} : { ownerSetup } };
}

/**
 * What a start refuses before it places anything, which a queued start is checked against when it is queued too. A
 * Claude prompt must fit the pylon's open-session prompt, its project's standing rules included. On a shared install a
 * thread with a conversation must run a pylon agent, since the harness would run it on the install's one model login.
 * A Claude worker's model must not be one the install's managed settings deny, since Claude Code in the pylon would
 * run another in its place without a word, while the thread recorded the one it was asked for. Without `models`, no
 * model is denied. With `nexusAgentOff`, why the Nexus agent is off, a thread with a conversation must run a pylon agent
 * too, and a solo install's project must not grant the chatgpt login, whose token the pylon would wait for.
 */
export function checkStart(registry: Pick<Registry, "nodes" | "projects">, start: Pick<Start, "request" | "role">, policyOrPeople: InstallPolicy | People, models: ClaudeModelPolicy | undefined, prefix: string | null = null, nexusAgentOff?: string, harnesses?: HarnessDefinitions): Project {
  const policy = installPolicyOf(policyOrPeople);
  const { request } = start;
  if (request.claude === undefined && hasConversation(start.role)) {
    if (policy.harnessJudgmentsOnly) throw pylonAgentsOnly(harnessStarts[start.role]);
    if (nexusAgentOff !== undefined) throw new Refusal("conflict", `${harnessStarts[start.role]}. ${nexusAgentOff}`, "no-login");
  }
  const driver = workerDriverFor(request.agent, harnesses);
  const model = request.claude === undefined || !driver.enforcesManagedModels ? undefined : driver.modelFor(request.model) ?? undefined;
  const denied = model === undefined || models === undefined ? undefined : deniedEntry(models.deniedModels, model);
  if (denied !== undefined) {
    const instead = request.model === undefined || driver.defaultModel === null || deniedEntry(models!.deniedModels, driver.defaultModel) !== undefined ? "Name a model it does not deny" : `Name another model, or leave out the model for ${driver.defaultModel}`;
    throw new Refusal("invalid", `model ${model} is denied by ${denied} in the deniedModels of ${models!.file}, so ${driver.displayName} in a pylon would run another model in its place. ${instead}`);
  }
  const claudePrompt = claudePromptOf(start, prefix);
  const project = registry.projects.project(request.project as ProjectId);
  if (project === undefined) throw new Refusal("missing", `no project ${request.project}`);
  if (project.removed !== undefined) throw new Refusal("conflict", `project ${project.id} is removed; its history is read-only`);
  if (!policy.personScopedLogins && nexusAgentOff !== undefined && project.logins.includes("chatgpt")) {
    throw new Refusal("conflict", `Project ${project.id} grants its pylons the chatgpt login, the control plane's ChatGPT token, so its pylons cannot boot. ${nexusAgentOff}`, "no-login");
  }
  checkClaudePrompt(project, start, claudePrompt, prefix, standingRulesFor(project, start), harnesses);
  if (request.node !== undefined && request.node !== "auto" && registry.nodes.node(request.node as NodeName) === undefined) throw new Refusal("invalid", `no node ${request.node}`);
  if (!hasRemote(project) && request.handoff !== undefined) throw new Refusal("invalid", `project ${project.id} is a scratch project, which has no remote for a handoff's pylon to clone, so it takes no handoff yet`);
  if (!hasRemote(project) && request.commit !== undefined) throw new Refusal("invalid", `project ${project.id} is a scratch project, so it has no commit to check out`);
  return project;
}

/** The size a start asks for, each field it leaves out filled from the project's. */
export const resourcesOf = (size: StartRequest["resources"], project: Pick<Project, "resources">): BootInputs["resources"] => ({
  cpus: size?.cpus ?? project.resources.cpus, memoryGiB: size?.memoryGiB ?? project.resources.memoryGiB, diskGiB: size?.diskGiB ?? project.resources.diskGiB,
  ...size?.nestedVirtualization === true ? { nestedVirtualization: true as const } : {},
});

/**
 * The network a pylon boots with: its project's hosts and secrets, and with `owner` its owner's logins and own secrets
 * in place of the project's grants of those names, and its owner's own hosts. Every boot pulls the dotfiles through the
 * allowlist. A template build pulls none, so their host stays out of the setup hash.
 */
export function bootNetwork(project: Project, dotfilesRepo: string | undefined, owner?: OwnerReach): BootInputs["network"] {
  const secrets = bootSecrets(project, owner);
  const hosts = owner === undefined ? effectiveAllowedHosts(project) : [...effectiveAllowedHosts(project), ...owner.hosts, ...secrets.flatMap((grant) => grant.hosts)];
  return { allowedHosts: withHttpsHosts(hosts, dotfilesRepo === undefined ? [] : [dotfilesRepo]), secrets };
}

/**
 * What the mirror read for the thread's ref, or why the thread boots fresh without a template. `build` is the checkout
 * a template build of this setup runs at, the thread's own commit when absent.
 */
type SetupRead = { project: RemoteProject; inputs: SetupInputs; build?: Checkout } | { fresh: string };

/**
 * `owners` gives a shared install's starts their owner's logins and git identity, and must be given with a shared
 * `people`. A solo install boots with the project's grants, the node's values and the configured git identity, while
 * reading the operator's synced setup from `setups` and putting its bundle through `bundles`.
 */
export function threadStarter(options: { registry: ThreadsRegistry; harness: Pick<HarnessHost, "startThread">; mirror: ProjectMirror; dotfiles: PylonOverlay["dotfiles"]; gitIdentity?: BootInputs["gitIdentity"]; wake(node: NodeName): void; people?: People | undefined; policy?: InstallPolicy | undefined; roles?: Roles | undefined; models?: ClaudeModelPolicy | undefined; owners?: OwnerLogins | undefined; setups?: Pick<SetupStore, "frozen"> | undefined; bundles?: BundleDelivery | undefined; githubApp?: boolean | undefined; guide: string | undefined; harnesses?: BootInputs["harnesses"]; nexusAgentOff?: string | undefined }) {
  const policy = options.policy ?? installPolicy(options.people ?? solo);
  const { registry, harness, mirror, dotfiles, gitIdentity, wake, roles = policy.defaultRoles, models, owners, setups, bundles = owners, githubApp = false, guide, harnesses, nexusAgentOff } = options;
  if (policy.personScopedLogins && owners === undefined) throw new Error("a shared install's thread starter needs the owners' logins");
  const auth = templateAuth(policy.defaultBranchTemplatesOnly, githubApp);

  /** A branch the start names and the remote does not have refuses the start, since the pylon's checkout of it would fail. */
  async function readSetup(project: Project, request: StartRequest, branch: string): Promise<SetupRead> {
    const { commit } = request;
    if (!hasRemote(project)) return { fresh: "the project is scratch, so it has no template" };
    // A shorter ID or a ref name may resolve to another commit by the time the pylon boots.
    if (commit !== undefined && !fullCommit.test(commit)) return { fresh: `the start named commit ${commit}, and only a full commit ID or a branch tip can use a template` };
    let inputs: SetupInputs | null;
    try {
      inputs = await mirror.setupInputs(project, commit === undefined ? { branch } : { commit });
    } catch (err) {
      return { fresh: `the control plane could not read .nexus/setup at ${commit ?? branch}: ${(err as Error).message}` };
    }
    if (inputs !== null) return { project, inputs };
    if (request.handoff !== undefined) {
      throw new Refusal("invalid", `commit ${commit} is not on the remote of project ${project.id}, so a pylon cannot clone at it, though the checkout's origin branches name it. Run git fetch origin there, then hand off again`);
    }
    if (request.branch === undefined) return { fresh: `the remote has no branch ${branch}` };
    throw new Refusal("invalid", `branch ${branch} does not exist on the remote of project ${project.id}. Push it first, or start from the project's default branch, ${project.defaultBranch}, by naming no branch, and the agent creates its own`, "no-branch");
  }

  /**
   * On a shared install a template is built only at the default branch's head, so the only code that runs on a disk
   * another person's pylon boots from is merged code. A thread whose setup differs from the default branch's boots fresh.
   * Templates built before the install was shared are passed by, since their build may have run any branch.
   */
  async function sharedBuild(project: Project, read: SetupRead, request: StartRequest, branch: string, headRead: Promise<SetupInputs | null> | null): Promise<SetupRead> {
    if (!policy.defaultBranchTemplatesOnly || "fresh" in read) return read;
    const { defaultBranch } = project;
    if (branch === defaultBranch && request.commit === undefined) return { ...read, build: { branch, commit: read.inputs.commit } };
    let head: SetupInputs | null;
    try {
      head = await (headRead ?? mirror.setupInputs(read.project, { branch: defaultBranch }));
    } catch (err) {
      return { fresh: `the control plane could not read .nexus/setup at ${defaultBranch}, the only branch a template is built from on a shared install: ${(err as Error).message}` };
    }
    if (head === null) return { fresh: `the remote has no branch ${defaultBranch}, the only branch a template is built from on a shared install` };
    if (setupHashOf(read.project, head, auth) !== setupHashOf(read.project, read.inputs, auth)) return { fresh: `its setup differs from ${defaultBranch}'s, and on a shared install a template is built only from ${defaultBranch}` };
    return { ...read, build: { branch: defaultBranch, commit: head.commit } };
  }

  /**
   * The pylon boots from a template of its setup that its node holds, or fresh. A template boot checks out the commit
   * the setup was read at, so a branch that moved since cannot give the pylon a .nexus/setup its template did not run.
   * A build this start asks for is recorded here, synchronously with the choice, so a concurrent start of the same
   * setup on the node finds it and waits instead of building it twice.
   */
  function setUp(project: Project, read: SetupRead, repo: RepoInit, image: ImageId, branch: string, node: NodeName, now: number): { setup: ThreadSetup; firstBoot: PylonRecord["firstBoot"]; repo: RepoInit } {
    const fresh = (reason: string, building?: TemplateId) => ({
      setup: { how: "fresh" as const, reason, ...building === undefined ? {} : { building } }, firstBoot: { kind: "fresh" as const, preSetup: project.preSetup }, repo,
    });
    if ("fresh" in read) return fresh(read.fresh);
    const { project: remote, inputs } = read;
    const key = { project: remote.id, image, setupHash: setupHashOf(remote, inputs, auth) };
    const templates = registry.images.templates(remote.id).filter((t) => policy.templateReusable(t));
    const choice = chooseTemplate(remote, key, read.build ?? { branch, commit: inputs.commit }, templates, node, registry.nodes.node(node)?.observation?.artifacts ?? [], now, auth);
    switch (choice.kind) {
      case "reuse": return {
        setup: { how: "template", template: choice.template, builtAt: choice.builtAt, commit: inputs.commit },
        firstBoot: { kind: "template", template: choice.template },
        repo: { kind: "clone", url: remote.repoUrl, checkout: { branch, commit: inputs.commit } },
      };
      case "build":
        registry.images.saveTemplate({ id: choice.template, key, state: "building", on: choice.on, inputs: choice.inputs, submitted: null, ...policy.defaultBranchTemplatesOnly ? { defaultHead: true as const } : {}, ...choice.githubApp ? { githubApp: true as const } : {} });
        return fresh(`no template of this setup is on ${node} yet`, choice.template);
      case "wait": return fresh(`template ${choice.template} of this setup is still building on ${node}`, choice.template);
      case "fresh": return fresh(choice.reason);
    }
  }

  /**
   * The read of the default branch's head that sharedBuild will make for this start, begun beside readSetup's read of
   * the thread's own ref, or null when sharedBuild needs no such read. Settles even when no one awaits it.
   */
  function headReadFor(project: Project, request: StartRequest, branch: string): Promise<SetupInputs | null> | null {
    if (!policy.defaultBranchTemplatesOnly || !hasRemote(project) || (branch === project.defaultBranch && request.commit === undefined)) return null;
    if (request.commit !== undefined && !fullCommit.test(request.commit)) return null;
    const read = mirror.setupInputs(project, { branch: project.defaultBranch });
    read.catch(() => {});
    return read;
  }

  /**
   * Whether `node` holds `bundle` for good: it is online and listed the bundle in its last snapshot, and a pylon there
   * whose thread is not deleted names it. An offline node's snapshot is stale, and its bundle may have gone meanwhile. The start that saved that pylon put the bundle under the node's bundle gate, which held the
   * probe against any drop in flight, and a cleanup drops no bundle a pylon names, so no drop sent before or since
   * removes it. Called under the node's bundle gate.
   */
  function bundleHeld(node: NodeName, bundle: FrozenBundle): boolean {
    const record = registry.nodes.node(node);
    if (record?.state !== "online" || record.observation?.artifacts.includes(bundle.id) !== true) return false;
    return registry.threads.pylonsWithStatusOn(node).some(({ pylon, status }) => status !== "deleted"
      && pylon.boot.ownerSetup?.bundle?.id === bundle.id && pylon.boot.ownerSetup.bundle.sha256 === bundle.sha256);
  }

  /** The conversation is created before the registry row, as HarnessHost.startThread requires. */
  return async function startThread(start: Start): Promise<Thread> {
    const { request, caller, owner, role, queued, key } = start;
    // A builder runs at its seat's effort only when its driver supports effort and the table seats that harness as the builder.
    const driver = workerDriverFor(request.agent, harnesses);
    const seat = layered(roles, [registry.roles, registry.projects.project(request.project as ProjectId)?.roles]).builder;
    const effort = start.effort ?? (role === "builder" && request.claude !== undefined && driver.supportsEffort && seat.agent === driver.harness ? seat.effort : undefined);
    checkAgent(request.agent, withBuiltIns(harnesses), policy);
    checkHandoff(request, withBuiltIns(harnesses));
    checkStart(registry, start, policy, models, null, nexusAgentOff, harnesses);
    // The owner's logins are read once, at the start, and the project's and the install's git identity are not used.
    const ownerLogins = policy.personScopedLogins ? await owners!.forStart(owner) : null;
    const ownerSetup = ownerLogins?.setup ?? (setups === undefined ? null : await setups.frozen(owner));
    const prefix = prefixFor(ownerSetup?.promptPrefix, request);
    // Re-check synchronously after reading logins/setup so a project removal or edit during the await is observed before
    // placing the pylon and reserving the project.
    const project = checkStart(registry, start, policy, models, prefix, nexusAgentOff, harnesses);
    // Decided once from the project as read now, so the thread records the rules its first message carries.
    const rules = standingRulesFor(project, start);
    const prompt = claudePromptOf(start, prefix);
    const claudePrompt = prompt === undefined ? undefined : withStandingRules(prompt, rules);
    const named = request.node !== undefined && request.node !== "auto";
    const image = registry.images.currentImage();
    if (image === null) throw new Refusal("conflict", "no image is current yet, so a pylon has nothing to boot");
    const branch = request.branch ?? project.defaultBranch;
    const bootOwnerSetup = ownerSetupOf(owner, ownerSetup);
    // The repository as a fresh boot makes it. setUp pins a template boot's commit, and the pylon's boot freezes either.
    const need = placementNeed(project, request, image, dotfiles, ownerLogins?.reach, bootOwnerSetup.ownerSetup);
    const { repo: freshRepo, network, resources } = need;
    if (request.handoff !== undefined) checkSeedSignIn(request.handoff, project.id, withBuiltIns(harnesses), network.secrets);
    const id = queued ?? start.id ?? newThreadId();
    const pylonId = pylonIdOf(id);
    // On a shared install a start no node has room for now waits in its node's line, a review's beside its builder too.
    const waits = policy.fairShare;
    const placement: Placement = named ? { how: "named", node: request.node as NodeName }
      : request.node === "auto" || (request.near === undefined && project.defaultNode === "auto") ? placeAuto(registry, need, waits)
      : request.near !== undefined ? placeNear(registry, need, request.near, request.ifRoom === true, waits)
      : { how: "default", node: project.defaultNode as NodeName };
    const { node } = placement;
    // An older probe refuses a first prompt past the command line's room, and its worker would stay failed, so the start
    // is refused at once, naming the node to upgrade.
    const observed = registry.nodes.node(node)?.observation;
    const requireProbe = (supported: boolean, unknown: string, unsupported: string) => {
      if (supported) return;
      throw observed == null
        ? new Refusal("conflict", `${node}'s probe has not reported yet, so whether it ${unknown} is unknown`)
        : new Refusal("conflict", `${node}'s probe ${unsupported}`, "probe-too-old");
    };
    if (claudePrompt !== undefined && claudePrompt.length > inlinePromptChars) {
      requireProbe(probeSupports.longPrompts(observed),
        `can start ${indefinite(driver.shortName)} ${driver.shortName} session with a first prompt of ${claudePrompt.length} characters`,
        `cannot start ${indefinite(driver.shortName)} ${driver.shortName} session with a first prompt of ${claudePrompt.length} characters, over the ${inlinePromptChars} its command line takes, so it needs this release of Nexus on its probe`);
    }
    if (policy.personScopedLogins) {
      requireProbe(probeSupports.ownerGrants(observed),
        "keeps an owner's logins from its secret file",
        "would boot an owner's logins from its secret file when it was not handed them, so on a shared install it needs this release of Nexus on its probe");
    }
    // An older probe would take the seeded transcript for a first prompt already sent, and its worker would stay failed.
    if (request.handoff?.conversation !== undefined) {
      requireProbe(probeSupports.importedHistory(observed),
        "can continue a handed-off session",
        "cannot continue a handed-off session from its files, so it needs this release of Nexus on its probe");
    }
    if ((bootOwnerSetup.ownerSetup?.files.length ?? 0) > 0) {
      requireProbe(probeSupports.syncedSetupFiles(observed),
        `can apply ${owner}'s synced setup files`,
        `cannot apply ${owner}'s synced setup files, so it needs this release of Nexus on its probe`);
    }
    // `auto` passes such a node by, and a review's start beside its builder goes there all the same.
    const short = named || placement.how === "default" ? namedDiskShort(registry, node, resources) : null;
    if (short !== null) throw new Refusal("conflict", `${node} ${short}`);
    // A start beside a node that no node had room for is placed there only when no node could ever take it.
    const tight = placement.how !== "auto" ? memoryShort(registry, node, need) : null;
    if (tight !== null && !(tight.frees && waits)) throw tight.frees ? new NoRoom("conflict", `${node} ${tight.why}`) : new Refusal("conflict", `${node} ${tight.why}`);
    const release = registry.placement.reserve(pylonId, node, resources);
    const releaseProject = registry.projects.reserveStart(project.id);
    let releaseBundles = () => {};
    // A handoff of the owner's values this start began, which the probe is asked to forget should the start fail.
    let handoff: Promise<void> | null = null;
    let saved = false;
    try {
      // A template's disk is its project's size, and a pylon's disk size is fixed once it exists.
      const disk: SetupRead | null = resources.diskGiB === project.resources.diskGiB ? null
        : { fresh: `the start asked for a ${resources.diskGiB} GiB disk, and this project's templates have ${project.resources.diskGiB} GiB` };
      const bundle = ownerSetup?.bundle ?? null;
      if (bundle !== null && bundles === undefined) throw new Error("a start with a setup bundle needs a bundle delivery");
      if (bundle !== null) releaseBundles = await registry.bundles.hold(node);
      // The bundle put, the reads of the setup and the handoff run side by side, and all of them before the conversation
      // exists, so a node that cannot take the owner's bundle refuses the start first. A put of a start refused later
      // leaves the bundle on the node, where it is only content another start may use. The cleanup drops no bundle on the
      // node from the put until the pylon's row names it. A node that holds the bundle for good is not sent it again.
      const put = bundle === null || bundleHeld(node, bundle) ? null : bundles!.putBundle(node, owner, bundle);
      // Another disk uses no template, but still waits on the read of a branch the start names, since the read is what
      // refuses one the remote does not have.
      const reads = disk === null || request.branch !== undefined;
      const headRead = disk === null && reads ? headReadFor(project, request, branch) : null;
      const setupRead = reads ? readSetup(project, request, branch) : null;
      // Before the pylon's row exists, so no pass of the loop spawns it first. One that fails is handed on the node's next snapshot.
      if (ownerLogins !== null) handoff = owners!.hand(node, pylonId, owner, ownerLogins.owned);
      const [fetched] = await Promise.all([setupRead, put, handoff]);
      const read: SetupRead = disk ?? await sharedBuild(project, fetched!, request, branch, headRead);

      const conversationId = request.claude === undefined && hasConversation(role) ? await harness.startThread({ threadId: id, pylonId }) : null;
      const now = registry.now();
      const { setup, firstBoot, repo } = setUp(project, read, freshRepo, image, branch, node, now);
      const boot: Omit<BootInputs, "source"> = { pylonId, image, resources, gitIdentity: ownerLogins?.identity ?? gitIdentityOf(project, gitIdentity), network, ...ownerLogins === null ? {} : { ownerHosts: ownerLogins.reach.hosts }, ...bootOwnerSetup, repo, dotfiles, ...harnesses === undefined ? {} : { harnesses } };
      const t: Thread = {
        id, title: request.title, project: project.id, pylonId, status: "active", conversationId: conversationId === null ? null : String(conversationId), startedBy: caller, owner, createdAt: now,
        // Starting a thread is human activity, so its pylon is wanted at once.
        agentTurnRunning: false, working: false, lastAgentActivityAt: 0, lastHumanActivityAt: now, seenAt: null, lastReplyAt: null, placement, setup,
        ...rules?.carriedBy == null ? {} : { standingRulesRevision: rules.revision },
      };
      // Ports are allocated once the pylon reports the services that want a preview.
      const seatModel = driver.modelFor(request.model);
      const live = pylonLive({ pylonId, thread: id, node, boot }, project, [], claudePrompt === undefined || effort === undefined || seatModel === null ? undefined : { model: seatModel, effort }, guide);
      const { desired: _, ...pylon } = newPylonRecord({
        thread: id, pylonId, node, desired: "running",
        boot,
        firstBoot,
        live,
        liveHash: liveHashOf(live),
      });
      const continued = request.handoff === undefined ? {} : { handoff: { ...request.handoff, session: handoffSession(request.handoff), seeded: null } };
      registry.threads.createThread({ ...t, ...rules === null ? {} : { standingRules: rules } }, pylon, { ...claudePrompt === undefined ? {} : { claude: { prompt: claudePrompt, model: request.model, harness: request.agent, ...continued } }, queued: queued !== undefined, key });
      saved = true;
      wake(node);
      // As the registry reads it back: its pylon has not booted yet.
      return { ...t, awaitingFirstBoot: true };
    } finally {
      // Once the pylon's row exists, placement counts it from there.
      release();
      releaseProject();
      releaseBundles();
      // Once the handoff has settled, so the probe forgets what it sent rather than receive it after, and before the start
      // settles, so a retry of a queued start, which reuses its pylon ID, never hands values this forget would drop.
      if (!saved && handoff !== null) await handoff.catch(() => {}).then(() => owners!.forget(node, pylonId));
    }
  };
}
