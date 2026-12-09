/**
 * Reviewer seat resolution: the one place that decides which agents can run for a review, resolves the first and
 * second reviewer seats, reads a builder's seat, and reads reviewer effort overrides. Shared by the review loop
 * (`review.ts`) and owed-review checks (`owed-review.ts`).
 */
import type { Project } from "../contract/projects.ts";
import type { SecondReviewer } from "../contract/reviews.ts";
import type { NodeName, ThreadId } from "../foundation/ids.ts";
import { harnesses, notWorker, type HarnessDefinitions, type HarnessId } from "../protocol/harnesses.ts";
import { familyIn, layered, resolveRoles, type Agent, type Effort, type RolesLayer, type Runnable } from "../protocol/roles.ts";
import type { SecretGrant } from "../protocol/secret-grants.ts";
import { reviewerCaller } from "./agent-protocol.ts";
import type { ChangedFile } from "./github.ts";
import { installPolicyOf, soloPolicy, type InstallPolicy } from "./install-policy.ts";
import type { People } from "./people.ts";
import { secondReviewRule } from "./policy.ts";
import { unknownModel } from "./review-model.ts";
import type { Start, StartRequest } from "./start-request.ts";
import type { Thread, ThreadAgent } from "./thread-store.ts";
import { defaultWorkerHarness, workerDriverFor } from "./worker-driver.ts";

/**
 * Product rule: the second reviewer is an independent Claude read, and a shared install reviews on the owner's Claude
 * login without a project-level token grant.
 */
export const claudeReviewHarness = "claude-code" as const;

/**
 * Whether `secrets` grants a sign-in token (with all of its required hosts) for `harness`.
 * Interactive `/login` needs a person, so a reviewer worker relies on a granted token.
 */
export const signInGranted = (harness: HarnessId, secrets: readonly SecretGrant[], definitions: HarnessDefinitions = harnesses): boolean =>
  definitions[harness]?.signIn?.grants.some((grant) => secrets.some((s) => s.name === grant.name && grant.hosts.every((host) => s.hosts.includes(host)))) ?? false;

/** Each worker of `definitions`, running on its default model or the model its seat names, where the install lets it run. */
export const otherWorkers = (definitions: HarnessDefinitions, policy: InstallPolicy): Record<string, Runnable["nexus"]> =>
  Object.fromEntries(Object.entries(definitions).map(([id, definition]) => {
    const why = notWorker(id, definitions) ?? (!policy.workerAllowed(definition) ? `${definition.label} is off on a shared install` : null);
    return [id, why === null ? { model: workerDriverFor(id, definitions).defaultModel ?? undefined } : { why }];
  }));

/**
 * What can run for a review: on a shared install Claude on the owner's login and no Nexus agent, and on a solo one
 * `nexus`, and Claude where the project grants its token, or else `noClaude`. Another worker runs on its default or seat model.
 */
export const runnable = (
  secrets: readonly SecretGrant[],
  policy: InstallPolicy,
  nexus: Runnable["nexus"],
  noClaude: string,
  definitions: HarnessDefinitions = harnesses,
): Runnable => ({
  ...otherWorkers(definitions, policy),
  nexus: policy.harnessJudgmentsOnly ? { why: "a shared install's Nexus agent runs no person's work" } : nexus,
  [claudeReviewHarness]: policy.personScopedLogins || signInGranted(claudeReviewHarness, secrets, definitions)
    ? { model: workerDriverFor(claudeReviewHarness, definitions).defaultModel ?? undefined }
    : { why: noClaude },
});

/** Refusal messages when the Claude harness is needed for a reviewer seat but no Claude token is granted. */
export interface NoClaudeMessages {
  readonly otherFamily: string;
  readonly named: string;
}

/**
 * The reviewer's kind and model from the install's seats with `layers` over them: by default on a solo install another
 * model family than the builder's where one can run, or why none can, and on a shared install Claude on the owner's login.
 */
export function reviewerFor(
  builder: { agent: Agent; model: string },
  secrets: readonly SecretGrant[],
  harnessModel: string,
  policyOrPeople: InstallPolicy | People = soloPolicy,
  layers: readonly (RolesLayer | undefined)[] = [],
  definitions: HarnessDefinitions = harnesses,
  noClaudeMessages?: NoClaudeMessages,
): { agent: Agent; model: string } | { why: string } {
  const policy = installPolicyOf(policyOrPeople);
  const roles = policy.defaultRoles;
  const noClaude = "rule" in layered(roles, layers).reviewer
    ? noClaudeMessages?.otherFamily
      ?? `no reviewer on another model can run for this thread: its agent runs ${builder.model} in the harness, and its project grants no Claude token. Grant CLAUDE_CODE_OAUTH_TOKEN for api.anthropic.com to the project (\`nexus project edit\`), or start the builder as a Claude worker`
    : noClaudeMessages?.named
      ?? "the reviewer seat names Claude Code, and the project grants no Claude token. Grant CLAUDE_CODE_OAUTH_TOKEN for api.anthropic.com to the project (`nexus project edit`), or seat another reviewer";
  const seat = resolveRoles(roles, runnable(secrets, policy, { model: harnessModel }, noClaude, definitions), builder, layers, familyIn(definitions)).reviewer;
  return "why" in seat ? seat : { agent: seat.agent, model: seat.model };
}

/**
 * The second reviewer is an independent Claude read, on its seat's model or the default one, even when another
 * participant runs it. Only seats that name a second reviewer ask for it. `taken` serves only the no-token refusal message.
 */
export function secondReviewerFor(
  taken: readonly string[],
  secrets: readonly SecretGrant[],
  layers: readonly (RolesLayer | undefined)[] = [],
  definitions: HarnessDefinitions = harnesses,
): { model: string } | { why: string } {
  const none = { why: `the harness runs only ${taken.join(" and ")}, and the project grants no Claude token for a Claude worker. Grant CLAUDE_CODE_OAUTH_TOKEN for api.anthropic.com to the project (\`nexus project edit\`)` };
  const seat = resolveRoles(soloPolicy.defaultRoles, runnable(secrets, soloPolicy, none, none.why, definitions), undefined, layers).secondReviewer!;
  return "why" in seat ? seat : { model: seat.model };
}

/** The builder as its reviewers' seats are resolved against: its agent, and the model it runs, or its agent's default. */
export function builderSeat(agent: ThreadAgent, harnessModel: string, definitions: HarnessDefinitions = harnesses): { agent: Agent; model: string } {
  if (agent.kind !== "claude") return { agent: "nexus", model: harnessModel };
  const { harness, model } = agent.worker;
  return { agent: harness, model: model ?? workerDriverFor(harness, definitions).defaultModel ?? unknownModel(harness) };
}

/**
 * The effort the seats name for `builder`'s first and second reviewer, the install's and its project's over the
 * defaults, or the merge policy's high for a seat that names none. It is read when a reviewer's thread starts rather
 * than stored with the review. Every agent counts as one that can run, since the review settled that when it began.
 */
export function reviewerEfforts(
  builder: { agent: Agent; model: string },
  harnessModel: string,
  policy: InstallPolicy,
  layers: readonly (RolesLayer | undefined)[],
  definitions: HarnessDefinitions = harnesses,
): { reviewer: Effort | undefined; second: Effort | undefined } {
  const allRunnable: Runnable = {
    ...otherWorkers(definitions, soloPolicy),
    nexus: { model: harnessModel },
    [claudeReviewHarness]: { model: workerDriverFor(claudeReviewHarness, definitions).defaultModel ?? undefined },
  };
  const { reviewer } = resolveRoles(policy.defaultRoles, allRunnable, builder, layers, familyIn(definitions));
  const { secondReviewer: second } = resolveRoles(soloPolicy.defaultRoles, allRunnable, undefined, layers);
  return {
    reviewer: "why" in reviewer ? undefined : reviewer.effort ?? "high",
    second: second === null || "why" in second ? undefined : second.effort ?? "high",
  };
}

/** The project's rule that names the PR's change for a second reviewer, which a shared install and seats that name none never start. */
export function secondRuleFor(
  project: Project,
  policy: InstallPolicy,
  installRoles: RolesLayer | undefined,
  files: () => Promise<readonly ChangedFile[]>,
  deploys: boolean,
): Promise<string | null> {
  if (policy.shared || layered(policy.defaultRoles, [installRoles, project.roles]).secondReviewer === null || project.secondReview == null) return Promise.resolve(null);
  return files().then((changed) => secondReviewRule(project.secondReview!, changed, deploys));
}

/** An initial `starting` state for a second reviewer thread. */
export const startingSecond = (rule: string, model: string, at: number): SecondReviewer =>
  ({ kind: "starting", rule, model, since: at, tried: null, why: null });

/** An independent second reviewer for `rule` on its seat's Claude model, to start, or why none can run. */
export function secondSeatFor(
  rule: string,
  models: { builder: string; reviewer: string },
  project: Project,
  installRoles: RolesLayer | undefined,
  definitions: HarnessDefinitions,
  at: number,
): SecondReviewer {
  const model = secondReviewerFor([models.builder, models.reviewer], project.secrets, [installRoles, project.roles], definitions);
  return "why" in model ? { kind: "none", rule, why: model.why } : startingSecond(rule, model.model, at);
}

/**
 * A reviewer's thread on `model`, started near the builder with its first request: a worker's first prompt, or else
 * the harness reviewer's first message, which its review sends. `resources` overrides the project's size.
 */
export function reviewerStart(
  builder: Thread,
  node: NodeName,
  title: string,
  branch: string,
  model: string,
  effort: Effort | undefined,
  agent: Agent,
  request: string,
  id?: ThreadId,
  resources?: StartRequest["resources"],
): Start {
  return {
    request: {
      project: builder.project,
      title: title.slice(0, 200),
      near: node,
      branch,
      ...agent === "nexus" ? {} : { claude: request, model, ...agent === defaultWorkerHarness ? {} : { agent } },
      ...resources && { resources },
    },
    caller: reviewerCaller,
    owner: builder.owner,
    role: "reviewer",
    id,
    effort,
  };
}
