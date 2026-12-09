/**
 * Typed API client helpers over the control-plane contract routes.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { callOf, type ApiRoute, type CallArgs, type EventStream, type FileBytes, type ReplyOf } from "../contract/route.ts";
import { CliError } from "./errors.ts";
import { formatError, type Note } from "./format.ts";

/** With `as` set to `bytes`, a success answers the body's bytes as a Buffer, for a route that serves a file. */
export type Api = (method: string, path: string, body?: unknown, idleMs?: number, as?: "bytes") => Promise<unknown>;
export type Follow = (path: string, onEvent: (data: unknown) => void | Promise<void>, signal: AbortSignal, onCursor?: (id: string) => void) => Promise<void>;

export async function request<R extends ApiRoute>(api: Api, route: R, args: CallArgs<R>): Promise<ReplyOf<R>> {
  const { path, body } = callOf(route, args);
  return await api(route.method, path, body, route.idleMs) as ReplyOf<R>;
}

/** The bytes a route that answers a file serves. */
export async function fileOf<R extends ApiRoute<"GET", string, FileBytes>>(api: Api, route: R, args: CallArgs<R>): Promise<Buffer> {
  const { path, body } = callOf(route, args);
  return await api(route.method, path, body, route.idleMs, "bytes") as Buffer;
}

/** The event payload type `E` of a route whose reply includes `EventStream<E>`. */
export type StreamEventOf<R> = Extract<ReplyOf<R>, EventStream<unknown>> extends EventStream<infer E> ? E : never;

/** Follows an SSE route, delivering each parsed event typed by the route's `EventStream<E>`. */
export function followRoute<R extends ApiRoute<"GET", string, unknown>>(
  follow: Follow,
  route: R & (StreamEventOf<R> extends never ? never : unknown),
  args: CallArgs<R>,
  onEvent: (event: StreamEventOf<R>) => void | Promise<void>,
  signal: AbortSignal,
  onCursor?: (id: string) => void,
): Promise<void> {
  const { path } = callOf(route, args);
  return follow(path, (data) => onEvent(data as StreamEventOf<R>), signal, onCursor);
}

/** How long a read tries again after the control plane refused or dropped its connection, as a deploy's restart does. */
export const restartMs = 15_000;

/**
 * A GET may run twice, so one that meets a restarting control plane tries again each second for `restartMs`, and
 * the process says so once, however many polls a wait makes. Any other request fails at once, since it may have gone
 * through. Either failure then names where to look, which `connect`, trying its candidates, does not need.
 */
export function ridingRestarts(api: Api, said: Note, wait: (ms: number) => Promise<void> = (ms) => sleep(ms)): Api {
  let noted = false;
  const lookAt = (err: CliError) => new CliError(
    err.kind,
    `${formatError(err)}. The control plane is down or restarting, or the URL is not its own: \`nexus connect <host>\` finds it again, and \`systemctl status nexus-control\` on its machine shows whether it runs`,
    err.status,
    err.code,
    err.retryable,
    err.restarting,
    err.conflict,
  );
  return async (method, path, body, idleMs, as) => {
    const deadline = Date.now() + restartMs;
    for (;;) {
      try {
        return await api(method, path, body, idleMs, as);
      } catch (err) {
        if (!(err instanceof CliError) || !err.restarting) throw err;
        if (method !== "GET" || Date.now() >= deadline) throw lookAt(err);
        if (!noted) said(`${formatError(err)}. Trying again for up to ${restartMs / 1000} s, as the control plane restarts on each deploy`);
        noted = true;
      }
      await wait(1_000);
    }
  };
}
