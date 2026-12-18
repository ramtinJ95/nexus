import { handbackRoutes as routes } from "../../contract/handback.ts";
import { handbackSchema } from "../../contract/threads-parse.ts";
import { ok, on, parse, type ApiKit, type RouteEntry } from "./kit.ts";

export function handbackRoutes(kit: Pick<ApiKit, "thread" | "guard" | "handback">): readonly RouteEntry[] {
  const { thread, guard, handback } = kit;
  return [
    on(routes.handback, { role: "owner", action: "hand a thread's work back" }, async ({ thread: id }, r) => {
      const t = thread(id);
      const body = parse(handbackSchema, await r.body());
      switch (body.phase) {
        case "begin": return ok(await handback.begin(guard(t, { status: "open", agent: "claude" }), body.fence));
        case "end": return ok(await handback.end(guard(t, { status: "kept", agent: "claude" }), body.to, body.fence));
        case "cancel": return ok(await handback.cancel(guard(t, { status: "kept", agent: "claude" }), body.fence));
      }
    }),
  ];
}
