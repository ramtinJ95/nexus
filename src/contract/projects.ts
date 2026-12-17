/** It imports only route.ts at run time, so a browser can bundle it. */
import type { z } from "zod";
import type { ItemId, NodeName, ProjectId, ThreadId } from "../foundation/ids.ts";
import type { HarnessId, HarnessLogin } from "../protocol/harnesses.ts";
import type { PylonResources } from "../protocol/images.ts";
import type { RolesLayer } from "../protocol/roles.ts";
import type { SecretGrant } from "../protocol/secret-grants.ts";
import type { GitIdentity } from "../protocol/spawn.ts";
import type { itemSchema, projectAddSchema, projectEditSchema } from "./projects-parse.ts";
import { queryOf, route, type QueryCodec } from "./route.ts";

export type { HarnessLogin } from "../protocol/harnesses.ts";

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
  logins: readonly HarnessLogin[];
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
  /** The most rounds a pull request's reviews spend before an automatic start needs the person's word, up to `maxRounds`. Absent is `maxRounds`. */
  reviewRounds?: number | undefined;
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
export type AutoReviewMode = "review" | "land" | "yolo";
export interface AutoReview { mode: AutoReviewMode; enabledBy: string }
/** Every pull request, or one that changes at least `lines` lines, tests and docs included, or has a reserved path hold. */
export type SecondReview = { always: true } | { always: false; lines: number | null; reserved: boolean };
export interface PipelineSetting { autoStart: boolean }
/**
 * `text` is null once cleared. `revision` counts each change, a clear among them, and never goes back, so a thread's
 * recorded revision names one text for good. Setting the same text again is no change.
 */
export interface StandingRules { text: string | null; revision: number }

/** `held` waits on the person, for an approval, a blocked queue, a review that ended for them or a thread that needs them. */
export interface ItemPhase { kind: "planned" | "queued" | "building" | "reviewing" | "landing" | "landed" | "held" | "archived" | "cancelled"; why: string }

/** The API's view of an item, which `nexus items`, `nexus item show` and the dashboard's pipeline page show. */
export interface PipelineItem {
  /** `it-` and 12 hex. */
  id: ItemId;
  project: ProjectId;
  title: string;
  /** Who added it, and its thread's startedBy unless someone approved it. */
  addedBy: string;
  /** Unix milliseconds. */
  addedAt: number;
  /** Items of the same project whose threads must merge first. */
  after: readonly ItemId[];
  worker: "harness" | "worker";
  /** The harness of its worker, null for a Nexus agent thread. An item added before items named theirs is a Claude worker's or none. */
  agent: HarnessId | null;
  /** Its worker's model, null for a Nexus agent thread or a worker on its agent's default. */
  model: string | null;
  /** The first message, or the Claude prompt without any configured first-prompt prefix. */
  brief: string | null;
  /** The thread it became, queued or started, or null before it is queued. */
  thread: ThreadId | null;
  phase: ItemPhase;
  approved: { by: string; at: number } | null;
}

/**
 * What `--second-reviewer on` sets. On 2026-11-04 a second model found a serious bug in three pull requests Nexus's
 * reviewer had passed or was reading, of 158, 220 and 249 changed lines, and only one of them had a reserved path hold.
 */
export const defaultSecondReview: SecondReview = { always: false, lines: 150, reserved: true };

/** `cancelled: false` leaves out the items whose phase is cancelled. */
export interface ItemsQuery { project?: string | undefined; cancelled?: false }
const itemsQuery: QueryCodec<ItemsQuery> = {
  encode: ({ project, cancelled }) => queryOf([["project", project], ["cancelled", cancelled === false ? "false" : undefined]]),
  decode: (params) => ({ ...params.has("project") ? { project: params.get("project")! } : {}, ...params.get("cancelled") === "false" ? { cancelled: false } : {} }),
};

/** Include removed projects for history; ordinary pickers list only projects that can start work. */
export interface ProjectsQuery { removed?: true }
const projectsQuery: QueryCodec<ProjectsQuery> = {
  encode: ({ removed }) => queryOf([["removed", removed ? "true" : undefined]]),
  decode: (params) => params.get("removed") === "true" ? { removed: true } : {},
};

/** A project as the list, an add and an edit answer it. A shared install adds a note for each grant an owner brings, so an admin reads what it does. */
export type ProjectAnswer = Project & { ownerGrantNotes?: readonly string[] };

export const projectRoutes = {
  list: route<ProjectAnswer[]>()("GET", "/v1/projects", projectsQuery),
  add: route<ProjectAnswer, z.input<typeof projectAddSchema>>()("POST", "/v1/projects"),
  edit: route<ProjectAnswer, z.input<typeof projectEditSchema>>()("PATCH", "/v1/projects/{project}"),
  remove: route<Project>()("DELETE", "/v1/projects/{project}"),
} as const;

export const itemRoutes = {
  list: route<PipelineItem[]>()("GET", "/v1/items", itemsQuery),
  add: route<PipelineItem, z.input<typeof itemSchema>>()("POST", "/v1/items"),
  show: route<PipelineItem>()("GET", "/v1/items/{item}"),
  cancel: route<PipelineItem>()("POST", "/v1/items/{item}/cancel"),
  approve: route<PipelineItem>()("POST", "/v1/items/{item}/approve"),
} as const;
