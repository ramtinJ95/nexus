import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NexusEvent } from "../contract/streams.ts";
import type { Registry } from "./registry.ts";
import type { ReleaseView } from "../protocol/deploy.ts";
import { command, type Command } from "../foundation/exec.ts";
import { commitSchema } from "../contract/release-parse.ts";
import { Refusal } from "./refusal.ts";

type ReleasesRegistry = Pick<Registry, "releases" | "nodes">;

export function releaseView(registry: ReleasesRegistry, self: string | undefined, now = Date.now()): ReleaseView {
  const desired = registry.releases.desiredRelease();
  const reports = registry.releases.releaseReports();
  const nodes = registry.nodes.nodes();
  return { desired, controlNode: nodes.find((n) => n.tailnetNodeId === self)?.name ?? null, nodes: nodes.flatMap((n) => {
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

/** A release tag, `v` and numbers such as v1.10.0, and the `^{}` line `git ls-remote` adds for an annotated one. */
const releaseTag = /^refs\/tags\/v(\d+(?:\.\d+)*)(\^\{\})?$/;

function newestFirst(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (b[i] ?? 0) - (a[i] ?? 0);
  return 0;
}

/** The commit of the newest release tag on `branch` of control.json's `releaseRepository`, which `nexus deploy latest` names. A tag off the branch is no release. */
export async function resolveLatest(branch: string, remote: string, run: Command = command): Promise<string> {
  // An annotated tag's own line names the tag object, and its `^{}` line names the commit, which is the release.
  const commits = new Map<string, string>();
  for (const [object, ref] of (await run("git", ["ls-remote", remote, "refs/tags/v*"], "/tmp", 10_000)).split("\n").map((l) => l.split(/\s+/))) {
    const match = releaseTag.exec(ref ?? "");
    if (match !== null && (match[2] !== undefined || !commits.has(match[1]!))) commits.set(match[1]!, object!);
  }
  const tags = [...commits].map(([version, commit]) => ({ version: version.split(".").map(Number), commit })).sort((a, b) => newestFirst(a.version, b.version));
  const dir = await mkdtemp(join(tmpdir(), "nexus-latest-"));
  try {
    const git = (...args: string[]) => run("git", args, dir, 15_000);
    await git("init", "--quiet", "--bare");
    await git("remote", "add", "origin", remote);
    // Auto maintenance detaches from the fetch and writes a commit-graph into objects while the finally removes it.
    await git("fetch", "--quiet", "--no-tags", "--no-auto-maintenance", "--filter=tree:0", "origin", `+refs/heads/${branch}:refs/heads/${branch}`, "+refs/tags/v*:refs/tags/v*");
    for (const { commit } of tags) {
      const onBranch = await git("merge-base", "--is-ancestor", commit, `refs/heads/${branch}`).then(() => true, (error: { code?: unknown }) => {
        if (error.code === 1) return false;
        throw error;
      });
      if (onBranch) return commitSchema.parse(commit);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  throw new Refusal("missing", `${remote} has no release tag on ${branch}, a tag such as v1.0.0 on a commit of that branch`);
}
