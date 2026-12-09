import { jsonOrNull, type Db, type Holding, type Row } from "./db.ts";
import type { NodeName, PylonId, TailnetNodeId } from "../foundation/ids.ts";
import type { NodeCapacity, NodeObservation, PylonObservation } from "../protocol/observations.ts";

/** A phase a pylon passes through on its way to another, and when the node's observations first showed it there. */
export type Transitional = Extract<PylonObservation, { phase: "booting" | "stopping" | "deleting" }>["phase"];
export interface Transition { phase: Transitional; since: number }
const transitional = (p: PylonObservation): p is Extract<PylonObservation, { phase: Transitional }> => p.phase === "booting" || p.phase === "stopping" || p.phase === "deleting";

export interface NodeRecord {
  name: NodeName;
  tailnetHost: string;
  tailnetNodeId: TailnetNodeId;
  state: "online" | "offline";
  /** As the probe reported it, which the API sends. Null for a node never observed. */
  capacity: NodeCapacity | null;
  /** The probe's latest observation. While the node is offline the dashboard shows it, marked stale. */
  observation: NodeObservation | null;
}

/** A node that joined with a token rather than being named in control.json. `deployKey` is the digest of its deployer's token. */
export interface JoinedNode extends Pick<NodeRecord, "name" | "tailnetHost" | "tailnetNodeId"> { deployKey: string; joinedAt: number }

/** Freezes `value` and everything in it, so a parse that readers share cannot be changed under them. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

/**
 * Each node's observation as last parsed or saved, by the stored text it was parsed from or saved as. A node's
 * observation lists every pylon it holds, so it runs to hundreds of kilobytes, and the loop, the locator and each
 * thread read ask for it many times between the saves that change it. Keyed by the text, so a save rolled back with
 * its transaction, or another connection's, is never served.
 */
const parsed = new WeakMap<Db, Map<string, { text: string; observation: NodeObservation }>>();
const parsedOf = (db: Db) => parsed.get(db) ?? parsed.set(db, new Map()).get(db)!;

function nodeRow(db: Db, r: Row): NodeRecord {
  const text = r.observation as string | null;
  let observation: NodeObservation | null = null;
  if (text !== null) {
    const cache = parsedOf(db);
    const kept = cache.get(r.name as string);
    observation = kept?.text === text ? kept.observation : deepFreeze(JSON.parse(text) as NodeObservation);
    cache.set(r.name as string, { text, observation });
  }
  return {
    name: r.name as NodeName,
    tailnetHost: r.tailnet_host as string,
    tailnetNodeId: r.tailnet_node_id as TailnetNodeId,
    state: r.state as NodeRecord["state"],
    capacity: jsonOrNull(r.capacity),
    observation,
  };
}

export type NodeStore = ReturnType<typeof nodeStore>;

/** The pylon as `observation` lists it, or undefined when `observation` is absent or leaves it out. */
export const observedIn = (observation: NodeObservation | null | undefined, pylonId: PylonId): PylonObservation | undefined =>
  observation?.pylons.find((p) => p.pylonId === pylonId);

/**
 * The pylon as its node's latest observation lists it, "absent" when that observation leaves it out, and null when
 * the node has sent none. An offline node's last observation counts.
 */
export function observedPylon(registry: { nodes: Pick<NodeStore, "node"> }, pylon: { node: NodeName; pylonId: PylonId }): PylonObservation | "absent" | null {
  const observation = registry.nodes.node(pylon.node)?.observation ?? null;
  return observation === null ? null : observedIn(observation, pylon.pylonId) ?? "absent";
}

export const holding = { tables: { nodes: {}, join_tokens: {}, joined_nodes: {} } } as const satisfies Holding;

export function nodeStore(db: Db) {
  db.hold(holding);
  const { transaction, sql } = db;
  /** The node's pylons its latest observation shows booting, stopping or deleting, and since when. */
  function transitions(name: NodeName): ReadonlyMap<PylonId, Transition> {
    const row = sql("SELECT transitions FROM nodes WHERE name = ?").get(name);
    return new Map(row === undefined ? [] : Object.entries(JSON.parse(row.transitions as string) as Record<PylonId, Transition>) as [PylonId, Transition][]);
  }
  function node(name: NodeName): NodeRecord | undefined {
    const row = sql("SELECT * FROM nodes WHERE name = ?").get(name);
    return row && nodeRow(db, row);
  }

  function upsertNode(node: Pick<NodeRecord, "name" | "tailnetHost" | "tailnetNodeId">) {
    sql(`INSERT INTO nodes (name, tailnet_host, tailnet_node_id, state) VALUES (?, ?, ?, 'offline')
      ON CONFLICT (name) DO UPDATE SET tailnet_host = excluded.tailnet_host, tailnet_node_id = excluded.tailnet_node_id`).run(node.name, node.tailnetHost, node.tailnetNodeId);
  }
  return {
    /** Nodes come from the config file or a join. Their state and capacity come from observations. */
    upsertNode,
    nodes: () => (sql("SELECT * FROM nodes ORDER BY name").all() as Row[]).map((r) => nodeRow(db, r)),
    node,
    /**
     * For ingest, in its transaction, at `at` by the control plane's clock, which the age of a transition is read against.
     * A pylon still in the transitional phase it was in keeps the time it entered it.
     */
    saveObservation(observation: NodeObservation, at: number) {
      const before = transitions(observation.node);
      const after = Object.fromEntries(observation.pylons.filter(transitional).map((p): [PylonId, Transition] => {
        const was = before.get(p.pylonId);
        return [p.pylonId, was?.phase === p.phase ? was : { phase: p.phase, since: at }];
      }));
      const text = JSON.stringify(observation);
      sql("UPDATE nodes SET observation = ?, transitions = ? WHERE name = ?").run(text, JSON.stringify(after), observation.node);
      // The next read gets the observation saved rather than a parse of its text, once the save commits. The saver
      // keeps it as its last, and only ever replaces it, so it is frozen for both as a parse would be.
      db.afterCommit(() => parsedOf(db).set(observation.node, { text, observation: deepFreeze(observation) }));
    },
    transitions,
    saveNodeState(name: NodeName, state: NodeRecord["state"], capacity: NodeObservation["capacity"]) { sql("UPDATE nodes SET state = ?, capacity = ? WHERE name = ?").run(state, JSON.stringify(capacity), name); },
    /** Each node's tailnet node ID, without reading its observation. */
    nodeIds: (): Map<NodeName, TailnetNodeId> => new Map(sql("SELECT name, tailnet_node_id FROM nodes").all().map((r) => [r.name as NodeName, r.tailnet_node_id as TailnetNodeId])),
    /** The node with this tailnet ID and the deploy key it joined with, null for a configured node, without reading its observation. */
    nodeByTailnetId(id: TailnetNodeId): { name: NodeName; deployKey: string | null } | undefined {
      const row = sql("SELECT name, deploy_key FROM nodes LEFT JOIN joined_nodes USING (name) WHERE tailnet_node_id = ?").get(id);
      return row === undefined ? undefined : { name: row.name as NodeName, deployKey: row.deploy_key as string | null };
    },
    /** The loop marks a node offline when its observe link stays down. Every other node fact comes through apply. */
    markOffline(name: NodeName) { sql("UPDATE nodes SET state = ? WHERE name = ?").run("offline", name); },
    addJoinToken(hash: string, expiresAt: number) { sql("INSERT INTO join_tokens (hash, expires_at) VALUES (?, ?)").run(hash, expiresAt); },
    joinToken(hash: string): { expiresAt: number; usedAt: number | null } | undefined {
      const row = sql("SELECT expires_at, used_at FROM join_tokens WHERE hash = ?").get(hash);
      return row === undefined ? undefined : { expiresAt: row.expires_at as number, usedAt: row.used_at as number | null };
    },
    /** Records the node and uses up its token, or does neither when the token was used or expired meanwhile. */
    joinNode(hash: string, node: Omit<JoinedNode, "joinedAt">, at: number): boolean {
      return transaction(() => {
        if (sql("UPDATE join_tokens SET used_at = ?, used_by = ? WHERE hash = ? AND used_at IS NULL AND expires_at > ?").run(at, node.tailnetNodeId, hash, at).changes === 0) return false;
        upsertNode(node);
        sql("INSERT INTO joined_nodes VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET deploy_key = excluded.deploy_key, joined_at = excluded.joined_at").run(node.name, node.deployKey, at);
        return true;
      });
    },
    joinedNodes: (): JoinedNode[] => sql("SELECT nodes.*, deploy_key, joined_at FROM joined_nodes JOIN nodes USING (name) ORDER BY name").all().map((r) => ({
      name: r.name as NodeName, tailnetHost: r.tailnet_host as string, tailnetNodeId: r.tailnet_node_id as TailnetNodeId, deployKey: r.deploy_key as string, joinedAt: r.joined_at as number,
    })),
  };
}
