/**
 * HTTP/HTTPS transport plumbing for the control-plane API: server creation, listening, request path and JSON body
 * parsing, response writing, and mapping errors to HTTP status replies and refused WebSocket upgrades.
 */
import { once } from "node:events";
import { createServer, STATUS_CODES, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { Duplex } from "node:stream";
import { apiKeepAliveMs } from "../../contract/route.ts";
import type { RefusalCode, RequestIdConflict } from "../../contract/threads.ts";
import { writeBody } from "../../foundation/http-encoding.ts";
import { BodyTooLarge, readBody } from "../../node-base/request-body.ts";
import type { Certificate } from "../../node-base/tailscaled.ts";
import type { ProbeError } from "../../protocol/http.ts";
import { DeployDraining } from "../drain.ts";
import { refusalStatus } from "../http-error.ts";
import { Refusal, type RefusalKind } from "../refusal.ts";

/** The path a request's URL names, decoded as request dispatch matches it, or null for one that cannot be decoded. */
export function pathOf(url: string | undefined): string | null {
  try {
    return decodeURIComponent(new URL(url ?? "/", "http://nexus").pathname);
  } catch {
    return null;
  }
}

export function requireJson(req: IncomingMessage) {
  if (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
    throw new Refusal("unsupported", "requests that change state must have content-type application/json");
  }
}

export async function readJson(req: IncomingMessage, empty?: unknown, limit?: number): Promise<unknown> {
  const body = await readBody(req, limit);
  if (body === "" && empty !== undefined) return empty;
  try {
    return JSON.parse(body);
  } catch {
    // JSON.parse's message quotes the body, which may be a token.
    throw new Refusal("invalid", "body is not JSON");
  }
}

/** The sandbox keeps a file that a browser opens anyway from running as a page of the API's origin. */
export function sendFile(req: IncomingMessage, res: ServerResponse, content: Buffer, type: string, cache = "no-store") {
  return writeBody(req, res, 200, {
    "content-type": type, "cache-control": cache,
    "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox",
  }, content);
}

export function send(req: IncomingMessage, res: ServerResponse, status: number, body: unknown) {
  return writeBody(req, res, status, { "content-type": "application/json", "cache-control": "no-store" }, JSON.stringify(body));
}

/** A node's probe refusing the control plane is an upstream failure, not a refusal of the caller. */
const probeRefusal: Readonly<Record<ProbeError["code"], readonly [RefusalKind, RefusalCode]>> = {
  unreachable: ["unavailable", "probe-unreachable"], "not-running": ["conflict", "not-running"], forbidden: ["upstream", "probe-forbidden"],
};

/** The refusal an error thrown under a route or an upgrade means, or null for a failure of the control plane. */
export function refusalOf(err: unknown): Refusal | null {
  if (err instanceof Refusal) return err;
  const message = (err as Error).message;
  if (err instanceof DeployDraining) return new Refusal("conflict", message, "draining");
  if (err instanceof BodyTooLarge) return new Refusal("too-large", message);
  const code = (err as Partial<ProbeError>).code;
  if (code === undefined || !Object.hasOwn(probeRefusal, code)) return null;
  const [kind, refusalCode] = probeRefusal[code];
  return new Refusal(kind, message, refusalCode);
}

export type ErrorReply = { status: number; body: { error: string; code: RefusalCode | null; retryable: boolean; conflict?: RequestIdConflict } };

/** The one place an error becomes an HTTP status. */
export function errorReply(err: unknown): ErrorReply {
  const error = (err as Error).message;
  const refusal = refusalOf(err);
  if (refusal === null) return { status: 500, body: { error, code: null, retryable: false } };
  return {
    status: refusalStatus[refusal.kind],
    body: { error, code: refusal.code, retryable: refusal.retryable, ...(refusal.conflict === null ? {} : { conflict: refusal.conflict }) },
  };
}

/** An API error reply written on a socket that never upgraded. */
export function refuseUpgrade(socket: Duplex, { status, body: error }: ErrorReply) {
  if (socket.destroyed) return;
  const body = JSON.stringify(error);
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\ncontent-type: application/json\r\ncache-control: no-store\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
}

export interface HttpListenerOptions {
  shouldUpgrade(req: IncomingMessage): boolean;
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void>;
  upgraded: Set<Duplex>;
}

export function makeHttpServer(options: HttpListenerOptions, certificate?: Certificate) {
  const serverOptions = {
    keepAliveTimeout: apiKeepAliveMs,
    shouldUpgradeCallback: (req: IncomingMessage) => options.shouldUpgrade(req),
  };
  const server = certificate ? createHttpsServer({ ...serverOptions, ...certificate }) : createServer(serverOptions);
  server.on("request", (req, res) => {
    options.handle(req, res).catch((err: unknown) => {
      if (res.headersSent) return res.destroy(err as Error);
      const reply = errorReply(err);
      send(req, res, reply.status, reply.body).catch((failed: unknown) => res.destroy(failed as Error));
    });
  });
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // Node hands over an upgraded socket without its error handler, and a reset before the 101 would crash the API.
    socket.on("error", () => undefined);
    options.upgraded.add(socket);
    socket.once("close", () => options.upgraded.delete(socket));
    options.upgrade(req, socket, head).catch((err: unknown) => refuseUpgrade(socket, errorReply(err)));
  });
  return server;
}

export async function listenHttp<S extends ReturnType<typeof makeHttpServer>>(server: S, port: number, host: string): Promise<S> {
  server.listen(port, host);
  await once(server, "listening");
  return server;
}
