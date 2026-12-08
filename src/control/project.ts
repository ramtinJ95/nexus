/** Nexus owns where and with what access: the Project record. Secret values live only on nodes. */
import { z } from "zod";
import type { NodeName, ProjectId } from "../foundation/ids.ts";
import { anthropicApiHost, chatgptTokenGrant, githubTokenGrant, ownerGrants, ownerOnlyNames, type SecretGrant } from "../protocol/secret-grants.ts";
import { ownerBoot, type BootInputs, type GitIdentity } from "../protocol/spawn.ts";
import type { PylonResources } from "../protocol/images.ts";
import type { HarnessLogin } from "../protocol/harnesses.ts";
import type { RolesLayer } from "../protocol/roles.ts";

export interface Project {
  /** Removed from project pickers, not erased: archived history and its project identity remain readable. */
  removed?: { at: number; by: string };
  gitIdentity?: GitIdentity | null | undefined;
  id: ProjectId;
  /**
   * SSH or HTTPS, or null for a scratch project: its pylons start from `git init` on defaultBranch, nothing is
   * fetched, and nothing is kept once the thread is deleted unless the agent pushed it somewhere. Git over SSH is
   * terminated on the host, and the key never enters a pylon.
   */
  repoUrl: string | null;
  /** The branch threads check out, or the first branch of a scratch project's empty repository. */
  defaultBranch: string;
  /** `auto` boots each thread that names no node where its pylon fits best. */
  defaultNode: NodeName | "auto";
  resources: PylonResources;
  allowedHosts: readonly string[];
  secrets: readonly SecretGrant[];
  logins: readonly LoginKind[];
  /** A script stored in Nexus, not the repo. It runs as user before .nexus/setup, so a project can be set up without a commit. */
  preSetup: string | null;
  /**
   * Repository paths, such as package-lock.json, whose git object IDs at the thread's commit join the template key
   * beside .nexus/setup's, so a commit that changes one builds a new template rather than reusing one whose setup
   * installed from the old file. A path the commit lacks counts as absent. Absent or empty is none.
   */
  templateInputs?: readonly string[] | undefined;
  /**
   * Whether the review loop starts on its own for each builder's pull request, lands it once approved, and in yolo
   * mode answers its own holds question with Land too. Only a person sets it, and `enabledBy` is the caller who did,
   * on whose behalf a landing merges and deploys and a yolo waiver waives.
   */
  autoReview?: AutoReview | null | undefined;
  /** Which pull requests a review gives an independent second reviewer, on its seat's Claude model. Absent or null is none, as for a project that never set it. */
  secondReview?: SecondReview | null | undefined;
  /** The project's reviewer seats, over the install's. Absent, the install's apply. */
  roles?: RolesLayer | undefined;
  /**
   * Whether the pipeline turns this project's items into queued threads, and whether it does so on its own or once the
   * person approves each item. Null is off, which a person set, and an absent field is off too.
   */
  pipeline?: PipelineSetting | null | undefined;
  /** Markdown every builder thread the project starts gets with its first message. Absent until a person first sets it. */
  standingRules?: StandingRules | null | undefined;
}
/** What `nexus project add` and the dashboard's new-project dialog give a project unless told otherwise. */
export const defaultProjectResources: Readonly<Project["resources"]> = { cpus: 2, memoryGiB: 3, diskGiB: 10 };
export type AutoReviewMode = "review" | "land" | "yolo";
export interface AutoReview { mode: AutoReviewMode; enabledBy: string }
/** Whether the setting lands what its reviews approve, which yolo does too. */
export const landsOnItsOwn = (setting: AutoReview | null | undefined) => setting != null && setting.mode !== "review";
/** A project as this code reads it: one saved before modes has `land: boolean` in place of its mode. */
export function upgradeProject(project: Project): Project {
  const setting = project.autoReview as (AutoReview & { land?: boolean }) | null | undefined;
  if (setting == null || setting.mode !== undefined) return project;
  const { land, ...rest } = setting;
  return { ...project, autoReview: { ...rest, mode: land === true ? "land" : "review" } };
}
/** Every pull request, or one that changes at least `lines` lines, tests and docs included, or has a reserved path hold. */
export type SecondReview = { always: true } | { always: false; lines: number | null; reserved: boolean };
export interface PipelineSetting { autoStart: boolean }
/**
 * `text` is null once cleared. `revision` counts each change, a clear among them, and never goes back, so a thread's
 * recorded revision names one text for good. Setting the same text again is no change.
 */
export interface StandingRules { text: string | null; revision: number }
/** Templates mirror a remote, so they take a project that has one. */
export type RemoteProject = Project & { repoUrl: string };
export const hasRemote = (project: Project): project is RemoteProject => project.repoUrl !== null;
/** What a shared install's pylon gets from its owner beyond its project: the hosts they added, and a grant of each secret they added. */
export interface OwnerReach { hosts: readonly string[]; secrets: readonly SecretGrant[] }
/** What an owner adds to a pylon when no one person's own counts, as in the project's placement preview. */
export const noReach: OwnerReach = { hosts: [], secrets: [] };

/**
 * What a new thread's pylon is granted: the project's grants, plus the ChatGPT token when the project has the chatgpt
 * login. With `owner`, on a shared install, the owner's own Claude, GitHub and ChatGPT logins and their own secrets take
 * the place of any grant a project makes of those names, so no person's edit of a project decides where another
 * person's token goes. The ChatGPT token there is the owner's own login, never the harness's, which is the install's one.
 */
export function bootSecrets(project: Project, owner?: OwnerReach): readonly SecretGrant[] {
  if (owner === undefined) return project.logins.includes("chatgpt") ? [...project.secrets, chatgptTokenGrant] : project.secrets;
  const owners = [...Object.values(ownerGrants), ...owner.secrets];
  return [...project.secrets.filter((grant) => !ownerOnlyNames.includes(grant.name) && !owners.some((own) => own.name === grant.name)), ...owners];
}

/** Inverse of `bootSecrets`: recovers the owner-added reach from a stored boot so later owner edits do not flag it outdated. */
export const bootReach = (boot: Pick<BootInputs, "network" | "ownerHosts">): OwnerReach | undefined => !ownerBoot(boot) ? undefined
  : { hosts: boot.ownerHosts ?? [], secrets: boot.network.secrets.filter((grant) => grant.owner === true && !ownerOnlyNames.includes(grant.name)) };
/**
 * What a shared install does with a project's grant of a name its owners bring from their own logins: bootSecrets keeps
 * it from every pylon, a template build gets only GH_TOKEN, the node's value, and effectiveAllowedHosts still adds its hosts.
 */
export function ownerGrantNote(grant: SecretGrant): string | undefined {
  if (!ownerOnlyNames.includes(grant.name)) return undefined;
  const hosts = grant.hosts.length === 1 ? grant.hosts[0] : `${grant.hosts.slice(0, -1).join(", ")} and ${grant.hosts.at(-1)}`;
  const reach = `${hosts} still ${grant.hosts.length === 1 ? "joins" : "join"} the allowlist.`;
  if (grant.name === githubTokenGrant.name) return `Template builds clone with this project's ${grant.name}, the value each node holds, which should be a read-only token. No engineer's pylon gets it, and each uses its owner's own login from nexus login instead, though ${reach}`;
  return `No pylon or template build gets this project's ${grant.name}, and each engineer's pylon uses its owner's own login from nexus login instead, though ${reach}`;
}
export type LoginKind = HarnessLogin;

/**
 * One table of the hosts each interactive login needs. Evidence: S2 and S5, and for Claude Code the required hosts
 * that code.claude.com/docs/en/network-config lists for a claude.ai login. platform.claude.com takes the OAuth
 * token exchange and refresh too. Its optional hosts are left out, such as Datadog telemetry and claude.ai connectors.
 */
export const loginHosts: { readonly [K in LoginKind]: readonly string[] } = {
  claude: [anthropicApiHost, "claude.ai", "claude.com", "platform.claude.com", "downloads.claude.ai"],
  chatgpt: ["auth.openai.com", "chatgpt.com", "api.openai.com"],
};

/** The git identity a project's pylons boot with: its own, or else the one the control plane is configured with. */
export const gitIdentityOf = (project: Pick<Project, "gitIdentity">, configured: GitIdentity | undefined): GitIdentity | undefined =>
  project.gitIdentity ?? configured;

/**
 * project.allowedHosts, plus the host of an HTTPS repoUrl, plus loginHosts for project.logins, plus every
 * SecretGrant host, sorted and deduped. Setup clones the repo through the allowlist, so a project always
 * reaches its own HTTPS host. An SSH repoUrl adds nothing: SSH egress reaches only the pylon's own remotes.
 * A scratch project adds nothing either.
 */
export function effectiveAllowedHosts(project: Project): readonly string[] {
  return withHttpsHosts([
    ...project.allowedHosts,
    ...project.logins.flatMap((login) => loginHosts[login]),
    ...project.secrets.flatMap((grant) => grant.hosts),
  ], project.repoUrl === null ? [] : [project.repoUrl]);
}

/** A repo or dotfiles URL as Nexus accepts it, so withHttpsHosts can read the host of any HTTPS one. */
export const gitUrl = z.string().min(1).refine((url) => !url.startsWith("https://") || URL.canParse(url), "an https:// git URL must be a valid URL");

/** `hosts` plus the host of each HTTPS git URL in `urls`, sorted and deduped. */
export function withHttpsHosts(hosts: readonly string[], urls: readonly string[]): readonly string[] {
  const httpsHosts = urls.flatMap((url) => url.startsWith("https://") ? [new URL(url).hostname] : []);
  return [...new Set([...hosts, ...httpsHosts])].sort();
}
