import type { NexusEvent } from "./events.ts";
import type { Registry } from "./registry.ts";
import type { ReleaseView } from "../protocol/deploy.ts";
import { command } from "../deploy/install.ts";
import { commitSchema } from "../contract/release-parse.ts";

type ReleasesRegistry = Pick<Registry, "releases" | "nodes">;

export function releaseView(registry: ReleasesRegistry, self: string | undefined, now = Date.now()): ReleaseView {
  const desired = registry.releases.desiredRelease();
  const reports = registry.releases.releaseReports();
  return { desired, controlNode: registry.nodes.nodes().find((n) => n.tailnetNodeId === self)?.name ?? null, nodes: registry.nodes.nodes().flatMap((n) => {
    const roles = n.tailnetNodeId === self ? ["control", "probe"] as const : ["probe"] as const;
    return roles.map((role) => {
      const report = reports.find((r) => r.node === n.name && r.role === role);
      if (report === undefined) return { node: n.name, role, commit: null, target: desired?.commit ?? null, state: "pending" as const, reason: "no deployer report", observedAt: 0 };
      if (now - report.observedAt >= 90_000) return { ...report, state: "pending" as const, reason: "deployer report is stale" };
      return report;
    });
  }) };
}
/**
 * Whether a release.changed event gives a node's deployer something to do: a new desired release, or the control role
 * healthy at it, which every probe role waits for.
 */
export function wakesDeployers(registry: { releases: Pick<Registry["releases"], "desiredRelease"> }, event: Pick<NexusEvent, "kind" | "payload">): boolean {
  if (event.kind !== "release.changed") return false;
  const { desired, role, state, commit } = event.payload;
  return desired !== undefined || (role === "control" && state === "healthy" && commit === registry.releases.desiredRelease()?.commit);
}

/** The tip of `branch` of control.json's `releaseRepository`, which `nexus deploy main` names. */
export async function resolveMain(branch: string, remote: string): Promise<string> {
  const ref = `refs/heads/${branch}`;
  // ls-remote matches the pattern against the end of each ref, so refs/heads/x/refs/heads/main matches too.
  const result = await command("git", ["ls-remote", remote, ref], "/tmp", 10_000);
  const line = result.split("\n").map((l) => l.split(/\s+/)).find(([, name]) => name === ref);
  if (line === undefined) throw new Error(`${remote} has no branch ${branch}`);
  return commitSchema.parse(line[0]);
}
