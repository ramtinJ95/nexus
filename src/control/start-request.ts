/** What a start asks for, and the key it is stored under, which the thread starter, the queue and the pipeline share. */
import type { NodeName, Person, ThreadId } from "../foundation/ids.ts";
import type { BootInputs } from "../protocol/spawn.ts";
import type { Role } from "./agent-protocol.ts";
import type { Effort } from "../protocol/roles.ts";
import type { HarnessId } from "../protocol/harnesses.ts";
import type { Handoff } from "../contract/handoff.ts";

/**
 * What starts a thread. `claude` makes it a worker with that first prompt, of the harness `agent` names, or else of
 * Claude Code. `node` names a node, or is `auto` for the one where the pylon fits best. `near` is a node to place the
 * pylon on while it has room, which only the control plane asks for, and with `ifRoom` a start no node has room for is
 * refused rather than placed on `near` all the same. `resources` overrides the project's size field by field.
 * `handoff` makes the worker wait for its seed (contract/handoff.ts), and `claude` the message it gets after the note
 * that it moved.
 */
export interface StartRequest {
  project: string; title: string; node?: string | undefined; branch?: string | undefined; commit?: string | undefined; claude?: string | undefined; agent?: HarnessId | undefined; model?: string | undefined;
  handoff?: Handoff | undefined;
  near?: NodeName | undefined; ifRoom?: true; resources?: { [K in keyof BootInputs["resources"]]?: BootInputs["resources"][K] | undefined } | undefined;
}

/** A start's request ID and a hash of the body it came with, stored with the thread or queued record the start made. */
export interface StartKey { requestId: string; body: string }

/**
 * A start: the request, who asks, the person who owns the thread, and the role the thread takes. A reviewer's Claude prompt goes as written, where any
 * other gets the owner's configured Claude first-prompt prefix in front, if any. A check or verify thread has no agent, since it needs only its pylon. Only a
 * builder gets the project's standing rules. `queued` is the queued record the start starts, which gives the thread its
 * ID, `id` an ID the caller recorded the thread by before it started, and `key` is stored with the thread. `effort` is
 * the one the thread's seat names, which its Claude worker runs at, and none leaves the owner's synced effort.
 */
export interface Start { request: StartRequest; caller: string; owner: Person; role: Role; queued?: ThreadId | undefined; id?: ThreadId | undefined; key?: StartKey | undefined; effort?: Effort | undefined }
