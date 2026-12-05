/**
 * Roles: which agent does each job of the pipeline. A role names the job, a seat names the agent that does it, and
 * `resolveRoles` reads a table of seats against what can run for one start.
 */
import { defaultClaudeModel } from "./models.ts";

export type Role = "builder" | "reviewer" | "secondReviewer";

/** "nexus" is the Nexus agent, a conversation in the control plane. "claude-code" is a Claude worker in a pylon. */
export type Agent = "nexus" | "claude-code";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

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

/** Each role's resolved seat. Only a table that may seat no second reviewer resolves to none. */
export type ResolvedRoles<R extends Roles> = { [K in Role]: null extends R[K] ? ResolvedSeat | null : ResolvedSeat };

/** For one start, the model each agent runs when its seat names none, or why it cannot run there. */
export type Runnable = Record<Agent, { model: string } | { why: string }>;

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

/** The one agent of the other model family. */
const otherFamily: Record<Agent, Agent> = { nexus: "claude-code", "claude-code": "nexus" };

const resolve = (seat: Seat, agents: Runnable): ResolvedSeat => {
  const runs = agents[seat.agent];
  return "why" in runs ? runs : { ...seat, model: seat.model ?? runs.model };
};

/** The table's seats for one start. A builder the start names wins over the table's. */
export function resolveRoles<R extends Roles>(roles: R, agents: Runnable, builder: Seat = roles.builder): ResolvedRoles<R> {
  const reviewer: Seat = "rule" in roles.reviewer ? { agent: otherFamily[builder.agent], effort: "high" } : roles.reviewer;
  return {
    builder: resolve(builder, agents),
    reviewer: resolve(reviewer, agents),
    secondReviewer: roles.secondReviewer === null ? null : resolve(roles.secondReviewer, agents),
  } as ResolvedRoles<R>;
}
