/** It imports only route.ts at run time, so a browser can bundle it. */
import { queryOf, route, type QueryCodec } from "./route.ts";
import type { Agent, Effort, Role, SeatSource } from "../protocol/roles.ts";
import type { HarnessConversation } from "../protocol/harnesses.ts";

/** Where a value of the install's configuration came from: the release's default, control.json, or the project. */
export type ConfigSource = Exclude<SeatSource, "start">;

/**
 * A role's seat as a start with no builder of its own resolves it, with every agent counted as one that can run.
 * `agent` and `model` are null for a second seat that names no second reviewer. `effort` is null where the seat names
 * none: a builder then runs at its owner's synced effort, or high, and a reviewer at high. `rule` is the reviewer's
 * other-family rule, which picks the agent against the builder a start runs.
 */
export interface ConfigSeat { role: Role; agent: Agent | null; model: string | null; effort: Effort | null; rule: "other-family" | null; source: ConfigSource }
/** A pin an image build installs at, from images/pylon/pins.json, or control.json's imagePins over it. */
export interface ConfigPin { name: string; value: string; source: ConfigSource }
/** A harness and where its definition came from. `conversation` is null for one whose conversation no handoff can carry. */
export interface ConfigHarness { id: string; label: string; source: ConfigSource; conversation: HarnessConversation | null }

/** What `GET /v1/config` answers: names, values and where each came from, never a secret or a file's content. */
export interface ConfigView { project: string | null; roles: readonly ConfigSeat[]; pins: readonly ConfigPin[]; harnesses: readonly ConfigHarness[] }

/**
 * A harness's definition as `GET /v1/harnesses` answers it: whether it can be a thread's worker, the variable that names
 * its session in the commands its agent runs, the one that marks every command its agent runs, and where its
 * conversation's files are. A null is a field it lacks.
 */
export interface HarnessView { id: string; label: string; worker: boolean; sessionEnv: string | null; markEnv: string | null; conversation: HarnessConversation | null }

export interface ConfigQuery { project?: string | undefined }
const configQuery: QueryCodec<ConfigQuery, URLSearchParams> = {
  encode: ({ project }) => queryOf([["project", project]]),
  decode: (params) => params,
};

export const configRoutes = {
  show: route<ConfigView>()("GET", "/v1/config", configQuery),
  harnesses: route<readonly HarnessView[]>()("GET", "/v1/harnesses"),
} as const;
