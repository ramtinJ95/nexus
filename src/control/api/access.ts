/**
 * What every route asks of the caller and the thread it names, over the registry: the thread once it has what
 * the route needs, and the roles the caller holds.
 */
import type { NodeName, TailnetNodeId, ThreadId } from "../../ids.ts";
import type { QueuedRecord } from "../queue-store.ts";
import type { Registry } from "../registry.ts";
import type { Thread } from "../thread-store.ts";
import type { ThreadStatus } from "../reconcile.ts";
import { HttpError } from "../http-error.ts";
import { answerRefusal, type AnswerRefusal, type Question } from "../questions.ts";
import { tokenDigest } from "../../protocol/deploy.ts";
import { Refusal } from "../refusal.ts";
import { noConversation } from "../thread-agent.ts";

/**
 * Who may call a route: any machine whois names, or the join's whois names, a caller on the allowlist, a person, a
 * deployer, a node's deployer sending its key, or the control node's. Threads, projects and items are the person's, so no pylon, harness thread or the control plane
 * itself acts on a thread or its pylon, edits a project, or adds, approves or cancels an item. A thread never drives
 * another. The control plane's own passes start, message, review and archive threads in-process.
 */
export type Role = "tailnet" | "joiner" | "allowed" | "person" | "deployer" | "reporter" | "control-node";
/**
 * A route's role, checked before it runs. A refusal names the action a person's, a deployer's or the control node's
 * route takes, and a route any allowed caller changes state with says why it may. A route that starts a turn waits out a
 * deploy's drain.
 */
export type Policy = ({ role: "person" | "deployer" | "control-node"; action: string } | { role: "tailnet" | "joiner" | "allowed" | "reporter"; why?: string }) & { startsTurn?: true };
export const anyAllowed = { role: "allowed" } satisfies Policy;

type AccessRegistry = Pick<Registry, "nodes">;

/** Whom the control plane trusts beyond its allowlist: the control node, the deployers, and control.json's deploy keys. */
export interface Deployment {
  self: TailnetNodeId;
  deployers: ReadonlySet<TailnetNodeId>;
  /** A node that joined keeps its key in the registry. */
  keys: Readonly<Record<string, string>>;
}

/** The registry's node the caller is, if any, which a check that runs for every request reads once. */
type NodeOf = ReturnType<AccessRegistry["nodes"]["nodeByTailnetId"]>;

/** Whether the caller is a person's device: neither the control node nor a node, whose pylons call as their node. */
const isPersonAs = (deployment: Deployment, caller: TailnetNodeId, node: NodeOf): boolean => caller !== deployment.self && node === undefined;
/** A person among the deployers, whatever the allowlist says, so a landing the review loop runs later can ask it. */
export function isDeployer(registry: AccessRegistry, deployment: Deployment, caller: TailnetNodeId): boolean {
  return deployment.deployers.has(caller) && isPersonAs(deployment, caller, registry.nodes.nodeByTailnetId(caller));
}
function isReporter(deployment: Deployment, caller: TailnetNodeId, node: NodeOf, authorization: string | undefined): boolean {
  if (!authorization?.startsWith("Bearer ") || authorization.length > 256 || node === undefined) return false;
  const key = deployment.keys[caller] ?? node.deployKey;
  return tokenDigest(authorization.slice(7)) === key;
}

/** The role a caller must hold before a route says more than that it does not know the caller. */
const admittedAs: Readonly<Record<Role, Role>> = {
  tailnet: "tailnet", joiner: "joiner", allowed: "allowed", person: "allowed", deployer: "allowed", reporter: "reporter", "control-node": "reporter",
};

/** The step that lets `caller` do what it asked, which only the control plane's machine takes. */
const admitting = (caller: TailnetNodeId, what: string) => `. If it is your own device, run this on the control plane's machine, in its nexus checkout after git pull, to let it ${what}: sudo deploy/install.sh --admit ${caller}`;

const unknown = (role: Role, caller: TailnetNodeId | null) => new Refusal("forbidden", role === "tailnet" || role === "joiner" ? "caller is not a tailnet node"
  : `caller is not a tailnet node this control plane allows${role === "allowed" && caller !== null ? admitting(caller, "use Nexus and deploy") : ""}`);

/**
 * Refuses a caller holding `roles` that may not reach `policy`'s route, or, without one, any route: an unknown caller,
 * whom the route's own refusal would tell more than that. `caller` names the caller the refusal may tell how to admit,
 * read only for a refusal.
 */
export function admit(roles: ReadonlySet<Role>, policy: Policy | undefined, caller: () => TailnetNodeId | null): void {
  const role = policy === undefined ? null : admittedAs[policy.role];
  if (role === null ? roles.has("allowed") || roles.has("reporter") : roles.has(role)) return;
  throw unknown(role ?? "allowed", caller());
}

/** A person who is no deployer is told how to become one. A node never may, so it is not. */
export function refusal(roles: ReadonlySet<Role>, policy: Policy, caller: TailnetNodeId | null = null): Refusal | null {
  if (roles.has(policy.role)) return null;
  switch (policy.role) {
    case "person": return new Refusal("forbidden", `caller may not ${policy.action}: only a person may, never the control plane, infrastructure nodes or pylons`);
    case "deployer": return new Refusal("forbidden", `caller may not ${policy.action}: only deployers may, never infrastructure nodes or pylons${roles.has("person") && caller !== null ? admitting(caller, "deploy") : ""}`);
    case "control-node": return new Refusal("forbidden", `only the control node ${policy.action}`);
    default: return unknown(policy.role, caller);
  }
}

/**
 * What a route needs of a thread's status: the statuses it refuses, and whether the refusal says the pylon stays
 * paused. A deleted thread's conversation and pylon are gone, and an archived thread's pylon stays paused, so its
 * agent could not run a tool.
 */
const statusNeeds: Readonly<Record<"kept" | "open" | "pylon" | "active", { refuses: readonly ThreadStatus[]; paused: boolean }>> = {
  kept: { refuses: ["deleted"], paused: false },
  open: { refuses: ["archived", "deleted"], paused: false },
  pylon: { refuses: ["archived", "deleted"], paused: true },
  active: { refuses: ["idle", "archived", "deleted"], paused: true },
};
interface Need { status?: keyof typeof statusNeeds; agent?: "harness" | "claude" }

export const threadWaker = (registry: Pick<Registry, "threads">, wake: (node: NodeName) => void) => (t: Pick<Thread, "pylonId">) => wake(registry.threads.pylon(t.pylonId)!.node);

export function apiAccess(registry: Registry, wake: (node: NodeName) => void, options: { deployment?: Deployment | undefined; allowed: ReadonlySet<TailnetNodeId> }) {
  /**
   * The roles a caller whois names holds. A person or a deployer is also allowed, and the control node is the reporter
   * the control plane runs as. Without deployment options the control node is unknown, so no caller is a person or a
   * reporter.
   */
  function roleOf(caller: TailnetNodeId, authorization?: string): ReadonlySet<Role> {
    const roles = new Set<Role>(["tailnet"]);
    const { deployment } = options;
    const node = deployment === undefined ? undefined : registry.nodes.nodeByTailnetId(caller);
    const person = deployment !== undefined && isPersonAs(deployment, caller, node);
    const allowed = options.allowed.has(caller);
    if (allowed) roles.add("allowed");
    if (deployment === undefined) return roles;
    if (allowed && person) roles.add("person");
    if (allowed && person && deployment.deployers.has(caller)) roles.add("deployer");
    if (isReporter(deployment, caller, node, authorization)) {
      roles.add("reporter");
      if (caller === deployment.self) roles.add("control-node");
    }
    return roles;
  }

  /** The thread `id` names, or the queue record of one that has not started, which has no row. */
  function lookup(id: string): { thread: Thread } | { queued: QueuedRecord } {
    const found = registry.threads.thread(id as ThreadId);
    if (found !== undefined) return { thread: found };
    const queued = registry.queue.queuedThread(id as ThreadId);
    if (queued !== undefined && queued.status !== "started") return { queued };
    throw new HttpError(404, `no thread ${id}`);
  }

  function thread(id: string, need: Need = {}): Thread {
    const found = lookup(id);
    if ("thread" in found) return guard(found.thread, need);
    const { status } = found.queued;
    throw new HttpError(409, status === "queued" ? `thread ${id} is queued, so it has no pylon or conversation yet` : `thread ${id} was ${status === "archived" ? "cancelled" : "deleted"} while queued, so it has no pylon or conversation`, "queued");
  }

  function threadRefusal(t: Thread, need: Need): string | null {
    const status = need.status === undefined ? undefined : statusNeeds[need.status];
    if (status?.refuses.includes(t.status)) return `thread ${t.id} is ${t.status}${status.paused ? ", so its pylon stays paused" : ""}${t.status === "archived" ? `. \`nexus unarchive ${t.id}\` opens it again` : ""}`;
    if (need.agent === undefined || registry.threads.agent(t).kind === need.agent) return null;
    return need.agent === "claude" ? `thread ${t.id} has no Claude worker` : noConversation(t);
  }

  function guard(t: Thread, need: Need): Thread {
    const refused = threadRefusal(t, need);
    if (refused !== null) throw new HttpError(409, refused);
    return t;
  }

  /** The thread with its status now, which a request that waited may have seen change. */
  const current = (t: Thread): Thread => ({ ...t, status: registry.threads.threadStatus(t.id)! });

  /** A caller the installer's --admit may admit: neither the control node nor one of its nodes. */
  function admittable(caller: TailnetNodeId): boolean {
    const node = registry.nodes.nodeByTailnetId(caller);
    return options.deployment === undefined ? node === undefined : isPersonAs(options.deployment, caller, node);
  }
  /** The caller as a refusal names it, to tell how to admit it, or null when it is not admittable. Read only once a check refuses. */
  const refusedAs = (caller: TailnetNodeId) => () => admittable(caller) ? caller : null;

  return { lookup, thread, threadRefusal, guard, current, wakeThread: threadWaker(registry, wake), roleOf, admittable, refusedAs };
}
export type Access = ReturnType<typeof apiAccess>;

/** Landing merges and may deploy, so it takes the same right as `nexus deploy`, whatever the repository. */
export const landing = { role: "deployer", action: "land a pull request, which deploys" } satisfies Policy;

/** Refuses a caller holding `roles` that does not hold `policy`'s role: a route's, or one its body asks for, such as a landing. */
export function demand(roles: ReadonlySet<Role>, policy: Policy, caller: TailnetNodeId | null = null) {
  const refused = refusal(roles, policy, caller);
  if (refused !== null) throw refused;
}

export function refusalOf(roles: ReadonlySet<Role>, question: Question): AnswerRefusal | null {
  return answerRefusal(question, { person: roles.has("person"), deployer: roles.has("deployer") });
}
