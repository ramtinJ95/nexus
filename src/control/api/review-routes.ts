import { feature, type Features } from "../features.ts";
import { ok, created, on, parse, type RouteEntry, type ApiKit } from "./kit.ts";
import { landing } from "./access.ts";
import { reviewRoutes as routes } from "../../contract/reviews.ts";
import { landSchema, reviewSchema } from "../../contract/reviews-parse.ts";
import type { Review } from "../../contract/reviews.ts";
import { reviewSaid } from "../wording.ts";

const said = (r: Review) => ({ ...r, said: reviewSaid(r) });

export function reviewRoutes(kit: Pick<ApiKit, "thread" | "lands">, features: Features): readonly RouteEntry[] {
  const { thread, lands } = kit;

  const reviewsOrRefuse = () => feature(features, "reviews");

  return [
    on(routes.start, { role: "owner", action: "start a review" }, async (params, r) => {
      const body = parse(reviewSchema, await r.body({}));
      const t = thread(params.thread);
      if (body.land) lands(r);
      return created(said(await reviewsOrRefuse().start(t.id, { pr: body.pr, rounds: body.rounds, land: body.land ? r.caller : null, replace: body.replace })));
    }),
    on(routes.cancel, { role: "owner", action: "cancel a review" }, (params, r) => ok(said(reviewsOrRefuse().cancel(thread(params.thread).id, r.caller)))),
    on(routes.land, landing, async (params, r) => {
      const body = parse(landSchema, await r.body({}));
      const t = thread(params.thread);
      return ok(said(reviewsOrRefuse().land(t.id, r.caller, body.head, body.waive)));
    }),
  ];
}
