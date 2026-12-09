/**
 * Shared access helpers used both by the control plane core and its HTTP API: who counts as a person or deployer
 * under a deployment config, and waking the node holding a thread's pylon.
 */
import type { NodeName, TailnetNodeId } from "../foundation/ids.ts";
import type { Thread } from "../contract/threads.ts";
import type { Registry } from "./registry.ts";

export type AccessRegistry = Pick<Registry, "nodes">;

/** Whom the control plane trusts beyond its allowlist: the control node, the deployers, and control.json's deploy keys. */
export interface Deployment {
  self: TailnetNodeId;
  deployers: ReadonlySet<TailnetNodeId>;
  /** A node that joined keeps its key in the registry. */
  keys: Readonly<Record<string, string>>;
}

/** The registry's node the caller is, if any, which a check that runs for every request reads once. */
export type NodeOf = ReturnType<AccessRegistry["nodes"]["nodeByTailnetId"]>;

/** Whether the caller is a person's device: neither the control node nor a node, whose pylons call as their node. */
export const isPersonAs = (deployment: Deployment, caller: TailnetNodeId, node: NodeOf): boolean => caller !== deployment.self && node === undefined;

/** A person among the deployers, whatever the allowlist says, so a landing the review loop runs later can ask it. */
export function isDeployer(registry: AccessRegistry, deployment: Deployment, caller: TailnetNodeId): boolean {
  return deployment.deployers.has(caller) && isPersonAs(deployment, caller, registry.nodes.nodeByTailnetId(caller));
}

export const threadWaker = (registry: Pick<Registry, "threads">, wake: (node: NodeName) => void) => (t: Pick<Thread, "pylonId">) => wake(registry.threads.pylon(t.pylonId)!.node);
