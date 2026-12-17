/**
 * What every route module is handed: the route types and replies, and the helpers the server builds once.
 */
import type { ServerResponse } from "node:http";
import { z } from "zod";
import type { TailnetNodeId } from "../../foundation/ids.ts";
import type { TailnetIdentity } from "../../node-base/tailscaled.ts";
import type { WorkerConversations } from "../worker-conversation.ts";
import type { TurnGate } from "../drain.ts";
import type { InstallPolicy } from "../install-policy.ts";
import { Refusal } from "../refusal.ts";
import type { Registry } from "../registry.ts";
import type { Thread } from "../../contract/threads.ts";
import type { ThreadAgents, ThreadHarness } from "../thread-agent.ts";
import type { Start } from "../start-request.ts";
import type { Access, Policy, Role } from "./access.ts";
import type { PylonAccess } from "./pylon-access.ts";
import type { EventStreams } from "./sse.ts";
import type { ThreadViews } from "./thread-view.ts";
import type { WorkerHandback } from "../handback.ts";
import type { ApiRoute, EventStream, FileBytes, RawQueryOf, ReplyOf } from "../../contract/route.ts";
import type { Encode } from "../../foundation/http-encoding.ts";
import { matchedParams, pathPattern, type ParamsOf } from "../../util/route-path.ts";

/** A file is served as its bytes, a page as its text under its own headers, everything else as JSON. */
export type Reply =
  | { status: number; body?: unknown; headers?: never; file?: never; stream?: never }
  | { status: number; headers: Record<string, string>; body: string | Buffer; encode?: Encode; file?: never; stream?: never }
  | { status: number; file: Buffer; type: string; cache?: string; stream?: never }
  | { stream(res: ServerResponse): Promise<void> | void; status?: never; file?: never };
/**
 * `identity` is who owns the caller's device, as whois names it, `roles` what roleOf gives the caller, `host` its
 * MagicDNS name (which only the join's whois gives), and `body` reads up to 1 MiB of JSON or `limit` characters.
 */
interface Request { query: URLSearchParams; body(empty?: unknown, limit?: number): Promise<unknown>; caller: TailnetNodeId; identity: TailnetIdentity; roles: ReadonlySet<Role>; host: string | null }
export type Route = (match: RegExpExecArray, req: Request) => Reply | Promise<Reply>;
/** A route any allowed caller or tailnet node changes state with says why it may. */
type WritePolicy = Policy & ({ role: Exclude<Policy["role"], "allowed" | "tailnet"> } | { why: string });
export type RouteEntry = readonly ["GET", RegExp, Policy, Route] | readonly ["POST" | "PUT" | "PATCH" | "DELETE", RegExp, WritePolicy, Route];
export const ok = <T>(body: T) => ({ status: 200, body });
export const created = <T>(body: T) => ({ status: 201, body });
export const noContent = { status: 204 } as const;

/**
 * A reply of the route's reply type: JSON whose body is it, a file for FileBytes, or a stream for an EventStream. A
 * route that answers null answers 204 with none.
 */
type RouteReply<T> = [T] extends [null] ? typeof noContent
  : | ([Exclude<T, FileBytes | EventStream<unknown>>] extends [never] ? never : { status: number; body: Exclude<T, FileBytes | EventStream<unknown>> })
    | ([Extract<T, FileBytes>] extends [never] ? never : Extract<Reply, { file: Buffer }>)
    | ([Extract<T, EventStream<unknown>>] extends [never] ? never : Extract<Reply, { stream: unknown }>);

/** Registers `handle` as the contract's route, with its path's parameters and its decoded query. */
export function on<R extends ApiRoute>(
  route: R,
  policy: R["method"] extends "GET" ? Policy : WritePolicy,
  handle: (params: ParamsOf<R["path"]>, req: Omit<Request, "query"> & { query: RawQueryOf<R> }) => RouteReply<ReplyOf<R>> | Promise<RouteReply<ReplyOf<R>>>,
): RouteEntry {
  if (policy.role === "owner" && !route.path.startsWith("/v1/threads/{thread}")) throw new Error(`${route.path} takes an owner policy, so its path must start with the thread it acts on`);
  const entry: Route = (m, r) => handle(matchedParams<R["path"]>(route.path, m), { ...r, query: route.query?.decode(r.query) as RawQueryOf<R> });
  return [route.method, pathPattern(route.path), policy, entry] as RouteEntry;
}

export function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) throw new Refusal("invalid", z.prettifyError(result.error));
  return result.data;
}

/**
 * Checks that `value` is a plain JSON object containing every `required` key and no key outside `required` + `optional`,
 * without quoting any key or value in an error (for secret-carrying request bodies).
 */
export function isStrictObject(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  for (const key of required) if (!Object.hasOwn(value, key)) return false;
  for (const key of keys) if (!required.includes(key) && !optional.includes(key)) return false;
  return true;
}

export interface ApiKit extends Access, PylonAccess, ThreadViews, EventStreams {
  registry: Registry;
  policy: InstallPolicy;
  harness: ThreadHarness;
  startThread(start: Start): Promise<Thread>;
  workers: WorkerConversations;
  agents: ThreadAgents;
  /** The thread views as `reads` reads the records, as a render's reads that read each record once (read-once.ts). */
  viewsOf(reads: Registry): ThreadViews;
  agentOf(t: Thread): ThreadAgents["harness" | "claude"];
  /** Deletes the thread, as its route and retention do. */
  deleteThread(t: Thread): Promise<Thread>;
  draining(): boolean;
  gate: TurnGate;
  handback: WorkerHandback;
}
