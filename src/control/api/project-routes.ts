import { requestIds, type ProjectId } from "../../foundation/ids.ts";
import type { Features } from "../features.ts";
import { Refusal } from "../refusal.ts";
import { ownerGrantNote } from "../project.ts";
import type { AutoReviewMode, Project } from "../../contract/projects.ts";
import { editedRules } from "../standing-rules.ts";
import { ok, created, on, parse, type RouteEntry, type ApiKit } from "./kit.ts";
import { adminPolicy, anyAllowed } from "./access.ts";
import { projectRoutes as routes, type ProjectAnswer } from "../../contract/projects.ts";
import { projectAddSchema, projectEditSchema, projectSchema, sharedSeatsWhy } from "../../contract/projects-parse.ts";
import { openStatuses } from "../reconcile.ts";
import { sshGitUrl } from "../../protocol/spawn.ts";
import { notWorker } from "../../protocol/harnesses.ts";

export function projectRoutes(kit: Pick<ApiKit, "registry" | "lands" | "shared" | "policy">, features: Features): readonly RouteEntry[] {
  const { registry, lands, shared, policy } = kit;

  function answered(project: Project): ProjectAnswer {
    const notes = policy.personScopedLogins ? project.secrets.flatMap((grant) => ownerGrantNote(grant) ?? []) : [];
    return notes.length === 0 ? project : { ...project, ownerGrantNotes: notes };
  }

  function refuseUnknownNode(project: Project) {
    if (project.defaultNode !== "auto" && registry.nodes.node(project.defaultNode) === undefined) throw new Refusal("invalid", `no node ${project.defaultNode}`);
  }

  function createProject(body: unknown): Project {
    const { standingRules, ...fields } = parse(projectAddSchema, body);
    const rules = standingRules === undefined ? undefined : editedRules(undefined, standingRules);
    const project: Project = { ...fields, ...rules === undefined ? {} : { standingRules: rules } };
    refuseUnknownNode(project);
    // A project's repoUrl is fixed once added, so this is the one place an SSH one could enter a shared install.
    if (policy.personScopedLogins && project.repoUrl !== null && sshGitUrl(project.repoUrl)) throw new Refusal("invalid", `${project.repoUrl} is SSH, and git on a shared install goes over HTTPS only, with each person's own GitHub token. Add the project with its https:// URL`);
    if (registry.projects.project(project.id) !== undefined) throw new Refusal("conflict", `project ${project.id} exists`);
    registry.projects.createProject(project);
    return project;
  }

  return [
    on(routes.edit, adminPolicy("edit a project"), async ({ project: id }, r) => {
      const { autoReview, pipeline, standingRules, secondReview, reviewRounds, ...patch } = parse(projectEditSchema, await r.body());
      // A CLI older than modes sends `land`.
      const mode: AutoReviewMode | null | undefined = autoReview == null ? autoReview : "mode" in autoReview ? autoReview.mode : autoReview.land ? "land" : "review";
      if (mode === "land" || mode === "yolo") lands(r);
      const seats = shared ? sharedSeatsWhy(patch.roles) : null;
      if (seats !== null) throw new Refusal("invalid", seats);
      const reviewer = patch.roles?.reviewer;
      const refused = reviewer === undefined || !("agent" in reviewer) || reviewer.agent === "nexus" ? null : notWorker(reviewer.agent, registry.harnesses);
      if (refused !== null) throw new Refusal("invalid", `the reviewer seat cannot run: ${refused}`);
      const project = registry.projects.editProject(id as ProjectId, ({ autoReview: kept, pipeline: running, standingRules: standing, secondReview: second, reviewRounds: limit, ...previous }) => {
        if (previous.removed !== undefined) throw new Refusal("conflict", `project ${id} is removed; its history is read-only`);
        const updated: Project = parse(projectSchema, { ...previous, ...patch, resources: { ...previous.resources, ...patch.resources } });
        refuseUnknownNode(updated);
        const review = mode === undefined ? kept : mode === null ? null : { mode, enabledBy: r.caller };
        // An off pipeline stays null, so the migration that turns it on for project nexus never turns it back on.
        const items = pipeline === undefined ? running : pipeline;
        const rules = standingRules === undefined ? standing : editedRules(standing, standingRules);
        const reviewers = secondReview === undefined ? second : secondReview;
        // Null drops the limit, so the project's reviews that start on their own get the default again.
        const rounds = reviewRounds === undefined ? limit : reviewRounds;
        return { ...updated, ...review == null ? {} : { autoReview: review }, ...items === undefined ? {} : { pipeline: items }, ...rules == null ? {} : { standingRules: rules }, ...reviewers == null ? {} : { secondReview: reviewers }, ...rounds == null ? {} : { reviewRounds: rounds } };
      });
      if (pipeline !== undefined) void features.pipeline?.poll();
      if (project === undefined) throw new Refusal("missing", `no project ${id}`);
      return ok(answered(project));
    }),
    on(routes.remove, adminPolicy("remove a project"), ({ project: id }, r) => {
      // Check and mark in the same transaction. No await may let a start or an unarchive slip between them.
      const project = registry.projects.editProject(id as ProjectId, (stored) => {
        if (stored.removed !== undefined) return stored;
        if (registry.projects.starting(stored.id)) throw new Refusal("conflict", `project ${id} has a thread starting; wait for it to finish`);
        const open = registry.threads.threads({ project: stored.id, status: openStatuses });
        const queued = registry.queue.queuedThreads().filter((q) => q.project === id && q.status === "queued");
        const items = registry.pipeline.items().filter((i) => i.project === id && i.cancelled === null && registry.threads.startRequest(requestIds.pipeline(i.id)) === undefined);
        if (open.length || queued.length || items.length) throw new Refusal("conflict",
          `project ${id} has open work: ${[...open.map((t) => t.id), ...queued.map((q) => q.id), ...items.map((i) => i.id)].join(", ")}. Archive its threads and cancel its unstarted pipeline items first`);
        const prs = registry.prWatches.withOpenPr().filter((thread) => registry.threads.thread(thread)?.project === id);
        if (prs.length) throw new Refusal("conflict", `project ${id} has open pull requests linked to ${prs.join(", ")}; settle them before removing it`);
        return { ...stored, removed: { at: registry.now(), by: r.caller }, autoReview: null, pipeline: null };
      });
      if (project === undefined) throw new Refusal("missing", `no project ${id}`);
      return ok(project);
    }),
    on(routes.list, anyAllowed, (_, r) => ok(registry.projects.projects(r.query).map(answered))),
    on(routes.add, { role: "admin", action: "add a project", solo: { role: "allowed", why: "adding a project changes no thread, pylon or project there is" } }, async (_, r) => created(answered(createProject(await r.body())))),
  ];
}
