/**
 * Internal server-side extensions of the thread wire types, used by the dashboard and inbox.
 */
import type { PersonNeed } from "./work-model.ts";
import type { Review } from "../contract/reviews.ts";
import type { ThreadDetail } from "../contract/threads.ts";

/** One card of the inbox for a thread. */
export type ThreadNeed = PersonNeed & { d: ServerDetail };
/** A thread's detail as the control plane's dashboard and inbox read it: what the API serves, and the stored review, which it does not serve. */
export type ServerDetail = ThreadDetail & { review: Review | null };
