/**
 * Per-node coordination between thread starts that upload setup bundles and cleanup passes that drop unused ones.
 * A start holds the node from just before it puts its owner's bundle until its pylon row names it; a drop runs only
 * while no start holds or waits for the node.
 */
import type { NodeName } from "../foundation/ids.ts";

interface NodeBundleGate {
  dropping: { done: Promise<void> } | null;
  starts: number;
  waiting: number;
}

export function bundleGate() {
  const gates = new Map<NodeName, NodeBundleGate>();
  const gateOf = (node: NodeName): NodeBundleGate => {
    let gate = gates.get(node);
    if (gate === undefined) gates.set(node, gate = { dropping: null, starts: 0, waiting: 0 });
    return gate;
  };
  return {
    /**
     * A start's hold on `node`'s bundles, waiting for any drop in flight while blocking new drops.
     * Returns a release function that is safe to call more than once.
     */
    async hold(node: NodeName): Promise<() => void> {
      const gate = gateOf(node);
      gate.waiting++;
      try {
        while (gate.dropping !== null) await gate.dropping.done;
      } finally {
        gate.waiting--;
      }
      gate.starts++;
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        gate.starts--;
      };
    },
    /**
     * A cleanup pass's exclusive hold on `node`'s bundles while one drop batch is chosen and sent, or null while a
     * start or another drop holds or waits for the node.
     */
    drop(node: NodeName): (() => void) | null {
      const gate = gateOf(node);
      if (gate.dropping !== null || gate.starts > 0 || gate.waiting > 0) return null;
      let end = () => {};
      gate.dropping = { done: new Promise<void>((resolve) => { end = resolve; }) };
      let held = true;
      return () => {
        if (!held) return;
        held = false;
        gate.dropping = null;
        end();
      };
    },
  };
}
