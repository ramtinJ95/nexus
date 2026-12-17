/**
 * A handback: the reverse of a handoff, which moves a thread's work back to a person's own machine. Before anything
 * leaves the pylon, its route fences the thread's worker, so nothing types into it or brings its session back, and
 * stops the session.
 */

/** How long a fence holds after the begin that set or renewed it. The fence lifts at its end as a cancel does. */
export const fenceMs = 30 * 60_000;

/** What a fence keeps from a worker, as the CLI and the dashboard say it beside when it lifts. */
export const fenceText = "it takes no message, and nothing brings its session back";
