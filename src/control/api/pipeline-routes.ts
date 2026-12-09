import { Refusal } from "../refusal.ts";
import { itemView } from "../pipeline.ts";
import { checkAgent, withBuilderSeat } from "../threads.ts";
import type { HarnessDefinitions } from "../../protocol/harnesses.ts";
import { feature, type Features } from "../features.ts";
import type { ItemId } from "../../foundation/ids.ts";
import { ok, created, on, parse, type RouteEntry, type ApiKit } from "./kit.ts";
import { anyAllowed } from "./access.ts";
import { itemRoutes as routes } from "../../contract/projects.ts";
import { itemSchema } from "../../contract/projects-parse.ts";

export function pipelineRoutes(kit: Pick<ApiKit, "registry" | "shared" | "starter">, features: Features, known: HarnessDefinitions): readonly RouteEntry[] {
  const { registry } = kit;

  const pipelineOrRefuse = () => feature(features, "pipeline");

  function item(id: string) {
    const record = registry.pipeline.item(id as ItemId);
    if (record === undefined) throw new Refusal("missing", `no item ${id}`);
    return itemView(registry, record, Date.now());
  }

  return [
    on(routes.list, anyAllowed, (_, { query: { project, cancelled } }) => {
      const items = registry.pipeline.items().filter((i) => project === undefined || i.project === project).map((i) => itemView(registry, i, Date.now()));
      return ok(cancelled === false ? items.filter((i) => i.phase.kind !== "cancelled") : items);
    }),
    on(routes.add, { role: "person", action: "add an item" }, async (_, r) => {
      const { after, agent, message, model, ...brief } = parse(itemSchema, await r.body());
      const { message: first, ...seated } = withBuilderSeat(registry, kit.shared, brief.project, { agent, message, model });
      // An item's thread starts later, so its agent is checked now, as the start will check it.
      checkAgent(seated.agent, known, kit.shared);
      const request = { ...brief, ...seated };
      const pipeline = pipelineOrRefuse();
      const added = await pipeline.add(request, first ?? null, after ?? [], kit.starter(r));
      await pipeline.poll();
      return created(itemView(registry, registry.pipeline.item(added.id) ?? added, Date.now()));
    }),
    on(routes.show, anyAllowed, ({ item: id }) => ok(item(id))),
    on(routes.cancel, { role: "person", action: "cancel an item" }, ({ item: id }, r) => ok(itemView(registry, pipelineOrRefuse().cancel(id, r.caller), Date.now()))),
    on(routes.approve, { role: "person", action: "approve an item" }, async ({ item: id }, r) => {
      const pipeline = pipelineOrRefuse();
      const approved = pipeline.approve(id, kit.starter(r));
      await pipeline.poll();
      return ok(itemView(registry, registry.pipeline.item(approved.id) ?? approved, Date.now()));
    }),
  ];
}
