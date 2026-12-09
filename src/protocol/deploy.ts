/**
 * The wire contract between the deploy worker and the control plane. The bootstrap deployer runs this file without
 * node_modules, from the copy deploy/install-deployer.sh makes, so it imports only builtins.
 */
import { createHash, timingSafeEqual } from "node:crypto";

export const fullCommit = /^[0-9a-f]{40}$/;
/** A release is named by its content hash, as release.sh cuts it, or by the full commit the deployer installed. */
export const releaseName = /^(?:[0-9a-f]{12}|[0-9a-f]{40})$/;
export const digestPattern = /^[0-9a-f]{64}$/;
export const tsNet = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net$/;

/**
 * The branch of Nexus's repository an install releases from: control.json's and deployer.json's `releaseBranch`, which
 * `--release-branch` writes to both. Absent, it is `main`. A name git refuses, or one that could pass as an option, never parses.
 */
export const defaultReleaseBranch = "main";
export const releaseBranchPattern = /^(?!.*\.lock(?:\/|$))[A-Za-z0-9][A-Za-z0-9_-]*(?:[./][A-Za-z0-9][A-Za-z0-9_-]*)*$/;
/**
 * The repository an install releases from: control.json's and deployer.json's `releaseRepository`, which the installer
 * takes from its checkout's `origin`. Absent, it is Nexus's own. Root's deployer fetches it with no credentials, so it is
 * a GitHub HTTPS URL with nothing but an owner and a name, which no option or other transport passes as.
 */
export const defaultReleaseRepository = "https://github.com/ramtinJ95/nexus.git";
export const releaseRepositoryPattern = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
/** A release whose worker reads `releaseBranch` and promotes only a worker that does too. The deployer promotes no other while a release branch is set. */
export const keepsReleaseBranch = true;

/** The deploy key a deployer's token gives: what the control plane keeps and compares a reporter's bearer token against. */
export const tokenDigest = (token: string): string => createHash("sha256").update(token).digest("hex");

/** Constant-time check that an Authorization header carries a Bearer token whose SHA-256 equals `expected`. */
export function timingSafeBearerDigest(authorization: string | undefined, expected: Buffer, options?: { allowEmpty?: boolean; maxLength?: number }): boolean {
  if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) return false;
  if (options?.maxLength !== undefined && authorization.length > options.maxLength) return false;
  const token = authorization.slice(7);
  if (!options?.allowEmpty && token === "") return false;
  const actual = createHash("sha256").update(token).digest();
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Constant-time check that an Authorization header's Bearer token hashes to `expectedDigest` (64 lowercase hex chars). */
export function bearerDigestMatches(authorization: string | undefined, expectedDigest: string): boolean {
  if (!digestPattern.test(expectedDigest)) return false;
  return timingSafeBearerDigest(authorization, Buffer.from(expectedDigest, "hex"));
}

export type Role = "control" | "probe";
/** The links under /opt/nexus into releases/. */
export type ReleaseLinkName = "current" | "control-current" | "deployer-current";
export interface ReleaseFact { name: string; commit: string | null; bytes: number; installedAt: number }

export interface ReleaseInventory {
  releases: readonly ReleaseFact[];
  /** The release each link names, or null where the link is absent or names no release. */
  links: Readonly<Record<ReleaseLinkName, string | null>>;
  /** The release each role's last install replaced, from its journal, while its link still names that install's target. */
  replaced: Readonly<Record<Role, string | null>>;
  /** Each release some process runs from, such as a pylon's controller, with the PID of one. */
  running: Readonly<Record<string, number>>;
}

export interface DesiredRelease { commit: string; requestedBy: string; requestedAt: number }

export const reportStates = ["pending", "waiting-for-control", "waiting-for-idle", "installing", "healthy", "rolled-back", "failed"] as const;

export interface ReleaseReport {
  node: string;
  role: Role;
  /** The release behind the role's current link. */
  commit: string | null;
  /** The desired release it attempted. */
  target: string | null;
  state: (typeof reportStates)[number];
  reason: string | null;
  /** The deployer worker that sent it: `bootstrap`, or the commit of the release it was promoted from. Absent from a worker from before the field. */
  worker?: string;
  /** When the control plane received the report, in Unix milliseconds, or 0 before the first. */
  observedAt: number;
}
/** What the worker posts to /v1/deployer/report. */
export type ReportBody = Omit<ReleaseReport, "node" | "observedAt">;
/** What the control plane answers, which has already turned a stale report into a pending one. */
export interface ReleaseView {
  desired: DesiredRelease | null;
  /** The node the control plane runs on, or null when it does not know. */
  controlNode?: string | null;
  nodes: ReleaseReport[];
}
export interface Drain { commit: string; expiresAt: number; locked?: boolean }
/** What the control node posts to /v1/deployer/drain. */
export interface DrainBody { commit: string; release?: boolean; hold?: boolean }
/** `expiresAt` is null once a release has cleared the drain. */
export interface DrainReply { idle: boolean; expiresAt: number | null; threads?: string[]; entering?: boolean }

/** A failure the control plane received before the desired release was requested belongs to an earlier request for its commit. */
export function releaseOutcome(view: ReleaseView, commit: string): "pending" | "healthy" | "failed" | "superseded" {
  const desired = view.desired;
  if (desired?.commit !== commit) return "superseded";
  if (view.nodes.some((r) => r.target === commit && (r.state === "failed" || r.state === "rolled-back") && r.observedAt >= desired.requestedAt)) return "failed";
  return view.nodes.length > 0 && view.nodes.every((r) => r.commit === commit && r.state === "healthy") ? "healthy" : "pending";
}
