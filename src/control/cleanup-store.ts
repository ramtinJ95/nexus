/**
 * What the cleanup deleted: a row per template, image or release a node's probe or deployer reported deleted, with the
 * space its delete freed, which the Cluster page sums per node. What a delete skipped or found gone is only logged.
 */
import type { Db, Holding } from "./db.ts";
import type { NodeName } from "../foundation/ids.ts";

export const holding = { tables: { cleanup_deletes: {} } } as const satisfies Holding;

/** A deleted item: an image or template by its ID, or a release by its name. */
export interface Deleted { kind: "template" | "image" | "release"; item: string; bytes: number }

/** The space a node's deletes freed, and when its newest one was. */
export interface Freed { bytes: number; last: number }

export function cleanupStore(db: Db) {
  db.hold(holding);
  const { transaction, sql } = db;
  return {
    recordDeletes(node: NodeName, at: number, deleted: readonly Deleted[]) {
      transaction(() => {
        for (const d of deleted) sql("INSERT INTO cleanup_deletes (node, at, kind, item, bytes) VALUES (?, ?, ?, ?, ?)").run(node, at, d.kind, d.item, d.bytes);
      });
    },
    /** Each node with a delete at `since` or later, and what those deletes freed. */
    freedSince: (since: number): ReadonlyMap<NodeName, Freed> => new Map(sql("SELECT node, sum(bytes) AS bytes, max(at) AS last FROM cleanup_deletes WHERE at >= ? GROUP BY node").all(since)
      .map((r) => [r.node as NodeName, { bytes: r.bytes as number, last: r.last as number }])),
  };
}
