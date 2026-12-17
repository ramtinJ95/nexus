/**
 * A handback: the reverse of a handoff, which moves a thread's work back to a person's own machine. Before anything
 * leaves the pylon, its route fences the thread's worker, so nothing types into it or brings its session back, and
 * stops the session. It imports only route.ts at run time, so a browser can bundle it.
 */
import type { ThreadId } from "../foundation/ids.ts";
import type { Handoff } from "./handoff.ts";
import { pylonWaitMs, route } from "./route.ts";

/** How long a fence holds after the begin that set or renewed it. The fence lifts at its end as a cancel does. */
export const fenceMs = 30 * 60_000;

/** What a fence keeps from a worker, as the CLI and the dashboard say it beside when it lifts. */
export const fenceText = "it takes no message, and nothing brings its session back";

/**
 * The route's answer. `stopped` is true once a begin found nothing of the worker's session left in the running pylon:
 * no message still on its way to it, no terminal running it, and no process it started. `until` is when the fence
 * lifts, or, for an end or a cancel, when it was lifted.
 */
export interface HandbackFence { thread: ThreadId; stopped: boolean; until: number }

/**
 * `begin` sets or renews the fence and pushes the stop of the session on, so a caller asks again until it is stopped.
 * `end` archives the thread once its work landed in the checkout `to` names. `cancel` lifts the fence, and the session
 * comes back.
 */
export type HandbackRequest = { phase: "begin" | "cancel" } | { phase: "end"; to: Handoff["from"] };

export const handbackRoutes = {
  handback: route<HandbackFence, HandbackRequest>()("POST", "/v1/threads/{thread}/handback", undefined, pylonWaitMs),
};
