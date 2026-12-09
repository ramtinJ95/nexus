import type { ProjectId } from "../../foundation/ids.ts";
import { Refusal } from "../refusal.ts";
import { harnesses, withBuiltIns, type HarnessDefinition, type HarnessDefinitions } from "../../protocol/harnesses.ts";
import type { BuildPins, ImagePins } from "../../protocol/images.ts";
import { defaultRoles, familyIn, layered, resolveRoles, type ResolvedSeat, type Role, type Runnable } from "../../protocol/roles.ts";
import { workerDriverFor } from "../worker-driver.ts";
import { configRoutes as routes, type ConfigPin, type ConfigSeat, type HarnessView } from "../../contract/config.ts";
import { ok, on, type ApiKit, type RouteEntry } from "./kit.ts";
import { anyAllowed } from "./access.ts";

/** What the view reads of control.json beyond the registry: the pins image builds merge, the Nexus agent's model, and the harnesses it adds. */
export interface ConfigFacts { pins: { release: BuildPins; overrides: ImagePins }; harnessModel: string; harnesses: HarnessDefinitions }

/** Every runnable agent for `GET /v1/config`'s role resolution: the Nexus agent and every worker harness in `facts`. */
export function configRunnable(facts: Pick<ConfigFacts, "harnessModel" | "harnesses">): Runnable {
  const known = withBuiltIns(facts.harnesses);
  const workers = Object.fromEntries(Object.entries(known).flatMap(([id, definition]) =>
    definition.worker === undefined ? [] : [[id, { model: workerDriverFor(id, known).defaultModel ?? undefined }] as const]));
  return { ...workers, nexus: { model: facts.harnessModel } } as Runnable;
}

export function configRoutes(kit: Pick<ApiKit, "registry" | "shared">, facts: ConfigFacts): readonly RouteEntry[] {
  const { registry } = kit;
  const { release, overrides } = facts.pins;
  const pins: readonly ConfigPin[] = Object.entries({ ...release, ...overrides }).flatMap(([name, value]) =>
    value === undefined ? [] : [{ name, value, source: Object.hasOwn(overrides, name) ? "control.json" as const : "default" as const }]);
  const harnessRows = [
    ...Object.entries<HarnessDefinition>(harnesses).map(([id, { label, conversation }]) => ({ id, label, source: "default" as const, conversation: conversation ?? null })),
    ...Object.entries(facts.harnesses).map(([id, { label, conversation }]) => ({ id, label, source: "control.json" as const, conversation: conversation ?? null })),
  ];
  const definitions: readonly HarnessView[] = Object.entries(withBuiltIns(facts.harnesses)).map(([id, definition]) => ({
    id, label: definition.label, worker: definition.worker !== undefined, sessionEnv: definition.session?.sessionEnv ?? null, markEnv: definition.session?.markEnv ?? null, conversation: definition.conversation ?? null,
  }));
  return [
    on(routes.show, anyAllowed, (_, r) => {
      const id = r.query.get("project");
      const project = id === null ? undefined : registry.projects.project(id as ProjectId);
      if (id !== null && project === undefined) throw new Refusal("missing", `no project ${id}`);
      const roles = defaultRoles(kit.shared);
      const layers = [registry.roles, project?.roles];
      const resolved = resolveRoles(roles, configRunnable(facts), undefined, layers, familyIn(withBuiltIns(facts.harnesses)));
      const table = layered(roles, layers);
      const rule = "rule" in table.reviewer ? "other-family" as const : null;
      const seat = (role: Role, resolvedSeat: ResolvedSeat | null): ConfigSeat => {
        // A seat that names a control.json agent and no model, or a rule its builder's family cannot settle, shows as it is set.
        const set = table[role];
        const s = resolvedSeat !== null && "why" in resolvedSeat ? (set === null || "rule" in set ? null : set) : resolvedSeat;
        const source = resolved.from[role];
        if (source === "start") throw new Error(`the ${role} seat came from a start, yet the view names none`);
        return { role, agent: s?.agent ?? null, model: s?.model ?? null, effort: s?.effort ?? null, rule: role === "reviewer" ? rule : null, source };
      };
      return ok({
        project: id,
        roles: [seat("builder", resolved.builder), seat("reviewer", resolved.reviewer), seat("secondReviewer", resolved.secondReviewer)],
        pins,
        harnesses: harnessRows,
      });
    }),
    on(routes.harnesses, anyAllowed, () => ok(definitions)),
  ];
}
