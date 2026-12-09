import type { NodeHealth } from "../../protocol/client.ts";
import type { NodeName, ProjectId } from "../../foundation/ids.ts";
import { Refusal } from "../refusal.ts";
import { foldPylons, seriesLabel } from "../node-metrics.ts";
import type { MetricSeries, NodeMetrics, Series } from "../../contract/reports.ts";
import { placementReport } from "../placement.ts";
import { nodeSummary } from "../pylon-tallies.ts";
import { placementNeed } from "../threads.ts";
import { noReach } from "../project.ts";
import type { PylonOverlay } from "../overlay.ts";
import { ok, on, type RouteEntry, type ApiKit } from "./kit.ts";
import { anyAllowed, type Policy } from "./access.ts";
import { nodeRoutes as routes } from "../../contract/reports.ts";

/** A node's health says what runs on it, so only a deployer reads it. */
export const readHealth = { role: "deployer", action: "read a node's health" } satisfies Policy;

const maxSpanMs = 31 * 24 * 60 * 60 * 1000;

function whole(query: URLSearchParams, name: string): number | null {
  const text = query.get(name);
  if (text === null) return null;
  const value = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!Number.isSafeInteger(value)) throw new Refusal("invalid", `${name} must be a whole number of milliseconds since the epoch`);
  return value;
}

export function nodeRoutes(kit: Pick<ApiKit, "registry" | "policy">, nodeHealth: (name: NodeName) => Promise<NodeHealth>, dotfiles: PylonOverlay["dotfiles"]): readonly RouteEntry[] {
  const { registry, policy } = kit;

  /** Read from the registry alone. */
  function nodeMetrics(name: NodeName, query: URLSearchParams): NodeMetrics {
    if (registry.nodes.node(name) === undefined) throw new Refusal("missing", `no node ${name}`);
    const now = Date.now();
    const from = whole(query, "from");
    if (from === null) throw new Refusal("invalid", "from must be a whole number of milliseconds since the epoch");
    const to = whole(query, "to") ?? now;
    if (from >= to) throw new Refusal("invalid", "from must be before to");
    if (to - from > maxSpanMs) throw new Refusal("invalid", "the range must span at most 31 days, as long as the registry keeps a node's metrics");
    const stored = registry.nodeMetrics.nodeMetrics(name, from, to, now);
    const { series, otherPylons } = foldPylons(stored.series, stored.bucketMs);
    const label = (s: Series) => s.kind === "otherPylonsCpu" || s.kind === "otherPylonsResident" ? `${otherPylons.length} other pylons, summed` : seriesLabel(s, (t) => registry.threads.thread(t)?.title);
    return { node: name, from, to, tier: stored.tier, bucketMs: stored.bucketMs, sampledAt: stored.sampledAt, series: series.map((s): MetricSeries => ({ ...s, label: label(s.series) })), otherPylons };
  }

  return [
    on(routes.list, anyAllowed, () => ok(registry.nodes.nodes().map((record) => nodeSummary(registry, record)))),
    // Includes the scheduler's host-memory sample, so it has the same access as health, not the public node summary.
    on(routes.placement, readHealth, ({ project: id }) => {
      const project = registry.projects.project(id as ProjectId);
      if (project === undefined) throw new Refusal("missing", `no project ${id}`);
      if (project.removed !== undefined) throw new Refusal("conflict", `project ${id} is removed`);
      const image = registry.images.currentImage();
      if (image === null) throw new Refusal("conflict", "no image is current yet, so a pylon has nothing to boot");
      const need = placementNeed(project, {}, image, dotfiles, policy.personScopedLogins ? noReach : undefined);
      return ok({ project: id, defaultNode: project.defaultNode, resources: need.resources, ...placementReport(registry, need) });
    }),
    on(routes.health, readHealth, async ({ node }) => ok(await nodeHealth(node as NodeName))),
    // History holds what a node's health held, so it takes the same right.
    on(routes.metrics, { role: "deployer", action: "read a node's metrics" }, ({ node }, r) => ok(nodeMetrics(node as NodeName, r.query))),
  ];
}
