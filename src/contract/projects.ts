/** It imports only route.ts at run time, so a browser can bundle it. */
import type { z } from "zod";
import type { Project, SecondReview } from "../control/project.ts";
import type { PipelineItem } from "../control/pipeline.ts";
import type { itemSchema, projectAddSchema, projectEditSchema } from "./projects-parse.ts";
import { queryOf, route, type QueryCodec } from "./route.ts";

export type { HarnessLogin } from "../protocol/harnesses.ts";
export type { Project, SecondReview } from "../control/project.ts";
export type { PipelineItem } from "../control/pipeline.ts";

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
