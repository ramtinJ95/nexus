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
 * lifts, or, for an end or a cancel, when it was lifted. `fence` is the ID of the fence a begin set or renewed, which a
 * renewal keeps and the end names, and null in an end's or a cancel's answer.
 */
export interface HandbackFence { thread: ThreadId; stopped: boolean; until: number; fence: string | null }

/**
 * `begin` sets or renews the fence and pushes the stop of the session on, so a caller asks again until it is stopped;
 * one that names `fence` only renews that fence, and is refused once it lifted.
 * `end` archives the thread once its work landed in the checkout `to` names, while `fence` still holds, and the archive
 * keeps the fence's ID, so a caller that lost the answer knows the archive is its end's (`Thread.handback`). An end of a
 * fence that lifted is refused. `cancel` lifts the fence, and the session comes back; one that names `fence` lifts only
 * that fence, so a handback whose fence was replaced leaves the one that replaced it.
 */
export type HandbackRequest = { phase: "begin" | "cancel"; fence?: string } | { phase: "end"; to: Handoff["from"]; fence: string };

export const handbackRoutes = {
  handback: route<HandbackFence, HandbackRequest>()("POST", "/v1/threads/{thread}/handback", undefined, pylonWaitMs),
};

/**
 * What the snapshot a handback runs in the pylon prints as its last line. `path` is the pylon worktree the work is in,
 * on `branch`. `git` is its state as a handoff's is: the commit `HEAD` is at, the tree of the index, and the tree of
 * the working tree with its untracked files that are not ignored. `dropped` lists the untracked links that point
 * outside the worktree, which stay behind. `scratch` is the repository in the pylon whose `refs/handback/head`,
 * `refs/handback/index` and `refs/handback/worktree` hold them, for `git fetch` over the exec route. `conversation` is
 * a Claude Code worker's transcript, and null for any other worker or one with no transcript yet.
 */
export interface HandbackSnapshot {
  path: string;
  branch: string;
  git: Handoff["git"];
  dropped: string[];
  scratch: string;
  conversation: HandbackConversation | null;
}

/** A transcript in the pylon as the snapshot measured it: its first `bytes`, up to its last line break, whose SHA-256 is `sha256`. */
export interface HandbackConversation { file: string; bytes: number; sha256: string }
