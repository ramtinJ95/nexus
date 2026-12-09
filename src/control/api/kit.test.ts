import { test } from "node:test";
import { threadRoutes, type ShownThread, type ThreadDetail } from "../../contract/threads.ts";
import { noContent, ok, on } from "./kit.ts";
import { anyAllowed } from "./access.ts";

test("a handler answers its route's reply (type-only: checked by tsc, not node --test)", () => {
  // @ts-expect-error show answers a thread's detail, not 204
  on(threadRoutes.show, anyAllowed, () => noContent);
  // @ts-expect-error show answers a thread's detail, which a 200 must carry
  on(threadRoutes.show, anyAllowed, () => ({ status: 200 }));
  // @ts-expect-error show answers the thread's token totals with its detail
  on(threadRoutes.show, anyAllowed, () => ok({} as ThreadDetail));
  on(threadRoutes.show, anyAllowed, () => ok({} as ShownThread));
  // @ts-expect-error abort answers 204
  on(threadRoutes.abort, { role: "person", action: "abort" }, () => ok({}));
});
