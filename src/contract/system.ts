/** It imports only route.ts at run time, so a browser can bundle it. */
import type { NodeName, Person, TailnetNodeId } from "../foundation/ids.ts";
import { route } from "./route.ts";

/** One stretch of the loop's time, a minute once the control plane has run that long. */
export interface LoopDelay {
  /** How long the stretch is, in milliseconds. */
  overMs: number;
  /** How late the loop ran at the 99th percentile of the stretch's samples, in milliseconds. */
  p99Ms: number;
  /** The latest it ran, in milliseconds. */
  maxMs: number;
  /** The share of the stretch the loop was at work rather than waiting, from 0 to 1. */
  busy: number;
}

export interface HttpsHealth { status: "disabled" | "waiting" | "ready" | "degraded"; error: string | null; nextAttemptAt: number | null }

/** What `GET /v1/health` answers about the control plane. */
export interface ControlHealth {
  commit: string | null;
  version: string;
  https: HttpsHealth;
  loop: LoopDelay;
  nexusAgentOff: string | null;
}

/**
 * What `GET /v1/whoami` tells a caller about itself: its tailnet node, and what this control plane lets it do. `login`
 * is the person it is on a shared install, and null on a solo install or for a device that is no person.
 */
export interface Whoami { node: TailnetNodeId; allowed: boolean; person: boolean; deployer: boolean; login: Person | null }

/** What `POST /v1/join` takes: a one-time join token and the node deployer's token sha256 digest. */
export interface JoinRequest { token: string; deployKey: string }

/** What `POST /v1/join` answers once the node is registered. */
export interface JoinedNodeReply { node: NodeName; tailnetNodeId: TailnetNodeId; probeKey?: string }

export const systemRoutes = {
  health: route<ControlHealth>()("GET", "/v1/health"),
  whoami: route<Whoami>()("GET", "/v1/whoami"),
  join: route<JoinedNodeReply, JoinRequest>()("POST", "/v1/join"),
} as const;
