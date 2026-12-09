/**
 * Roles: which agent does each job of the pipeline. A role names the job, a seat names the agent that does it, and
 * `resolveRoles` reads a table of seats against what can run for one start.
 */
import { defaultClaudeModel } from "./models.ts";
import { harnesses, type HarnessDefinitions, type HarnessId } from "./harnesses.ts";

export type Role = "builder" | "reviewer" | "secondReviewer";

/** "nexus" is the Nexus agent, a conversation in the control plane. Any other ID names a harness definition, whose worker runs in a pylon. */
export type Agent = "nexus" | HarnessId;

/** `default` names the agent of the install's builder seat, which the API reads when it starts the thread. */
export const defaultAgent = "default";
/** Names reserved for the Nexus agent or the builder seat's default, so no harness may take either. */
export const reservedAgentNames = ["nexus", defaultAgent] as const;

export const efforts = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof efforts)[number];

export interface Seat {
  agent: Agent;
  model?: string;
  effort?: Effort;
}

/** "other-family" is the rule that the reviewer runs on another model family than the builder, at high effort. */
export type ReviewerSeat = Seat | { rule: "other-family" };

/** A null second seat means that no second reviewer runs. */
export interface Roles {
  builder: Seat;
  reviewer: ReviewerSeat;
  secondReviewer: Seat | null;
}

/** A seat whose agent runs, with the model it runs, or why its agent cannot run. */
export type ResolvedSeat = (Seat & { model: string }) | { why: string };

/** Where a seat came from: the install mode's defaults, control.json, the project, or the start that named the builder. */
export type SeatSource = "default" | "control.json" | "project" | "start";

/** Each role's resolved seat, and where each came from. A null second seat resolves to none. */
export type ResolvedRoles = Record<Exclude<Role, "secondReviewer">, ResolvedSeat> & { secondReviewer: ResolvedSeat | null; from: Record<Role, SeatSource> };

/** Seats that control.json or a project sets. Each role a layer names replaces the seat below, and a start that names its builder wins over both. */
export type RolesLayer = Partial<Roles>;

/**
 * For one start, the model each agent runs when its seat names none, or why it cannot run there. An agent with no entry
 * cannot run, and one whose default model is not known runs only on the model its seat names.
 */
type Runs = { model: string | undefined } | { why: string };
export type Runnable = { [A in "nexus" | "claude-code"]: Runs } & { readonly [agent: HarnessId]: Runs | undefined };

/** A solo install's seats. Each reviewer's effort is the merge policy's high. A builder's seat names none, so it runs at the effort its owner synced. */
export const soloRoles = {
  builder: { agent: "nexus" },
  reviewer: { rule: "other-family" },
  secondReviewer: { agent: "claude-code", model: defaultClaudeModel, effort: "high" },
} as const satisfies Roles;

/**
 * A shared install's seats. Its reviewer is one Claude worker, the review's only one. Only a thread's owner may start
 * its review, so the reviewer's owner, the builder's, is the engineer who asked, and its pylon boots on their Claude login.
 */
export const sharedRoles = {
  builder: { agent: "nexus" },
  reviewer: { agent: "claude-code", model: defaultClaudeModel, effort: "high" },
  secondReviewer: null,
} as const satisfies Roles;

/** The default seats of a shared install, or else a solo one. */
export const defaultRoles = (shared: boolean): Roles => shared ? sharedRoles : soloRoles;

/** The Nexus agent's model family, as the harness runs OpenAI's models. */
const nexusFamily = "openai";

/** Each agent's model family among `definitions`, or undefined for a definition that names none. */
export const familyIn = (definitions: HarnessDefinitions = harnesses) => (agent: Agent): string | undefined =>
  agent === "nexus" ? nexusFamily : definitions[agent]?.models?.family;

const resolve = (seat: Seat, agents: Runnable): ResolvedSeat => {
  const runs = agents[seat.agent] ?? { why: `the ${seat.agent} agent cannot run here` };
  if ("why" in runs) return runs;
  const model = seat.model ?? runs.model;
  return model === undefined ? { why: `the seat names ${seat.agent} and no model, and Nexus knows no default model of ${seat.agent}. Name its model in the seat` } : { ...seat, model };
};

/** The agents the other-family rule picks from, in its order. */
const reviewers = ["nexus", "claude-code"] as const;

/** The first reviewer whose family differs from the builder's and that can run, or else why the first that differs cannot. */
function otherFamily(builder: Agent, agents: Runnable, family: (agent: Agent) => string | undefined): ResolvedSeat {
  const own = family(builder);
  if (own === undefined) return { why: `the builder's agent, ${builder}, names no model family, so no reviewer of another family can be picked for it. Seat a reviewer` };
  const others = reviewers.filter((agent) => family(agent) !== own).map((agent) => resolve({ agent, effort: "high" }, agents));
  return others.find((seat) => !("why" in seat)) ?? others[0] ?? { why: `the builder runs ${own} models, as every reviewer the other-family rule picks from does. Seat a reviewer` };
}

/** `roles` with each layer's seats over it, lowest layer first. */
export const layered = (roles: Roles, layers: readonly (RolesLayer | undefined)[]): Roles => layers.reduce<Roles>((table, layer) => ({ ...table, ...layer }), roles);

/** The layer that last names `role`, control.json's first and each after it the project's, or the default. */
const sourceOf = (role: Role, layers: readonly (RolesLayer | undefined)[]): SeatSource => {
  const last = layers.findLastIndex((layer) => layer !== undefined && Object.hasOwn(layer, role));
  return last === -1 ? "default" : last === 0 ? "control.json" : "project";
};

/**
 * The table's seats, with `layers` over them, for one start. `layers` are control.json's, then the project's. A builder
 * the start names wins over the table's. `family` gives each agent's model family, which the other-family rule compares.
 */
export function resolveRoles(roles: Roles, agents: Runnable, builder?: Seat, layers: readonly (RolesLayer | undefined)[] = [], family = familyIn()): ResolvedRoles {
  const table = layered(roles, layers);
  const builderSeat = builder ?? table.builder;
  return {
    builder: resolve(builderSeat, agents),
    reviewer: "rule" in table.reviewer ? otherFamily(builderSeat.agent, agents, family) : resolve(table.reviewer, agents),
    secondReviewer: table.secondReviewer === null ? null : resolve(table.secondReviewer, agents),
    from: { builder: builder === undefined ? sourceOf("builder", layers) : "start", reviewer: sourceOf("reviewer", layers), secondReviewer: sourceOf("secondReviewer", layers) },
  };
}
