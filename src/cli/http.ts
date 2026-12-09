/**
 * HTTP requests, SSE streams and WebSocket upgrades over sockets opened by dial.ts.
 */
import { Agent, request, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { WebSocket } from "ws";
import type { RefusalCode, RequestIdConflict, RequestIdConflictStatus } from "../contract/threads.ts";
import { apiIdleMs, apiKeepAliveMs } from "../contract/route.ts";
import { CliError, type ErrorKind } from "./errors.ts";
import { lost, open, setIdleTimeout, type Endpoint } from "./dial.ts";

/** A stream's or a terminal's idle timeout, never under the one the server's pings are spaced for. */
const quietMs = (endpoint: Endpoint) => Math.max(apiIdleMs, endpoint.idleMs);

const statusKinds: Readonly<Record<number, ErrorKind>> = { 400: "invalid", 413: "invalid", 403: "refused", 415: "refused", 404: "not-found", 409: "conflict" };

/**
 * A request the API answers only once its work is done, such as a session open that waits for its agent, passes a
 * longer `idleMs`. With `as` set to `bytes`, a success answers the body's bytes as a Buffer rather than its JSON.
 */
export async function call(endpoint: Endpoint, method: string, path: string, body?: unknown, idleMs = 0, as?: "bytes"): Promise<unknown> {
  // Only a GET shares a connection. An error on a reused one may hide a request that ran, and only a GET may run twice.
  const via = method === "GET" ? pool(endpoint) : await open(endpoint);
  const { status, bytes } = await exchange(via, endpoint.url.host, method, path, body, Math.max(idleMs, endpoint.idleMs));
  if (as === "bytes" && status >= 200 && status < 300) return bytes;
  return decodeReply(method, path, status, bytes.toString("utf8"));
}

const pooledMs = apiKeepAliveMs - 1_000;
const pools = new WeakMap<Endpoint, Agent>();

/** One keep-alive connection for the GETs of a process, so a poll every second or two costs no tunnel or handshake. */
function pool(endpoint: Endpoint): Agent {
  let agent = pools.get(endpoint);
  if (agent === undefined) {
    // The agent unrefs an idle socket, so the CLI still exits once its command is done.
    agent = new Agent({ keepAlive: true, timeout: pooledMs });
    agent.createConnection = (_options, done) => {
      open(endpoint).then((socket) => done?.(null, socket), (err: Error) => done?.(err, null as never));
      return undefined;
    };
    pools.set(endpoint, agent);
  }
  return agent;
}

function parseConflict(raw: unknown): RequestIdConflict | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const { threadId, status, mismatch } = raw as { threadId?: unknown; status?: unknown; mismatch?: unknown };
  if ((threadId !== null && typeof threadId !== "string") || typeof status !== "string" || typeof mismatch !== "boolean") return null;
  return { threadId: threadId as RequestIdConflict["threadId"], status: status as RequestIdConflictStatus, mismatch };
}

function decodeReply(method: string, path: string, status: number, text: string): unknown {
  let parsed: unknown = null;
  try {
    if (text !== "") parsed = JSON.parse(text);
  } catch {
    throw new CliError("failed", `${method} ${path} answered ${status} with a body that is not JSON`, status);
  }
  if (status >= 200 && status < 300) return parsed;
  const { error: message, code, retryable, conflict } = (parsed ?? {}) as { error?: unknown; code?: unknown; retryable?: unknown; conflict?: unknown };
  throw new CliError(
    statusKinds[status] ?? "failed",
    typeof message === "string" ? message : `${method} ${path} failed with ${status}`,
    status,
    typeof code === "string" ? code as RefusalCode : null,
    retryable === true,
    false,
    parseConflict(conflict),
  );
}

/** Shared non-200 decoder for SSE streams and WebSocket handshakes. */
async function decodeNon200(res: IncomingMessage, path: string, expected: string): Promise<never> {
  res.setEncoding("utf8");
  let text = "";
  for await (const chunk of res) text += chunk;
  decodeReply("GET", path, res.statusCode!, text);
  throw new CliError("failed", `GET ${path} answered ${res.statusCode} rather than ${expected}`, res.statusCode!);
}

/** The API pings a quiet stream, so the idle timeout still catches a link that hangs. */
export async function follow(endpoint: Endpoint, path: string, onEvent: (data: unknown) => void | Promise<void>, signal: AbortSignal, onCursor?: (id: string) => void): Promise<void> {
  const socket = await open(endpoint);
  const host = endpoint.url.host;
  return new Promise((resolve, reject) => {
    let responseStarted = false;
    let transportFailure: Error | undefined;
    const failed = (err: Error) => signal.aborted ? resolve() : reject(err instanceof CliError ? err : lost(host, err));
    const req = request({ method: "GET", path, createConnection: () => socket, signal, headers: { host, accept: "text/event-stream" } }, (res) => {
      responseStarted = true;
      setIdleTimeout(socket, quietMs(endpoint));
      res.setEncoding("utf8");
      const read = async () => {
        if (res.statusCode !== 200) await decodeNon200(res, path, "a stream");
        let pending = "";
        let data: string[] = [];
        let cursor: string | undefined;
        for await (const chunk of res) {
          const lines = (pending + chunk).split("\n");
          pending = lines.pop()!;
          for (const line of lines.map((l) => l.replace(/\r$/, ""))) {
            if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
            if (line.startsWith("id:")) cursor = line.slice(3).replace(/^ /, "");
            if (line !== "") continue;
            if (data.length > 0) {
              let event: unknown;
              try { event = JSON.parse(data.join("\n")); }
              catch { throw new CliError("failed", `GET ${path} sent an event that is not JSON`); }
              data = [];
              // Waiting for the consumer is not an idle network. Async iteration bounds the unread response.
              setIdleTimeout(socket, 0);
              try { await onEvent(event); } finally { if (!signal.aborted && !socket.destroyed) setIdleTimeout(socket, quietMs(endpoint)); }
            }
            if (cursor !== undefined) onCursor?.(cursor);
            cursor = undefined;
          }
        }
      };
      void read().then(() => transportFailure === undefined ? resolve() : failed(transportFailure), (err: Error) => { res.destroy(); failed(err); });
    });
    req.on("error", (err: Error) => {
      // Do not reconnect around an outstanding consumer write when the network drops under backpressure.
      if (responseStarted) transportFailure = err;
      else failed(err);
    });
    req.end();
  });
}

/**
 * The WebSocket comes paused, and the caller resumes it. A refused handshake rejects as `call` does.
 * The server's pings keep the idle timeout from firing, so a link that hangs still fails, and the socket's own
 * error, such as that timeout, is what the WebSocket's `error` event carries.
 */
export async function upgrade(endpoint: Endpoint, path: string): Promise<WebSocket> {
  // Only attach, exec and handoff open one, so every other command starts without loading ws.
  const [{ WebSocket }, socket] = await Promise.all([import("ws"), open(endpoint)]);
  const host = endpoint.url.host;
  let failure: Error | null = null;
  socket.on("error", (err) => { failure ??= err; });
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${endpoint.url.protocol === "https:" ? "wss" : "ws"}://${host}${path}`, { createConnection: () => socket, perMessageDeflate: false });
    // ws reports a failed handshake as its own error, and the socket's, kept above, says why.
    const failed = (err: Error) => reject(lost(host, failure ?? err));
    ws.on("error", failed);
    ws.once("unexpected-response", (_req, res) => {
      void decodeNon200(res, path, "a WebSocket").catch((err: Error) => {
        socket.destroy();
        if (err instanceof CliError) reject(err);
        else failed(err);
      });
    });
    ws.once("open", () => {
      ws.off("error", failed);
      // Until the caller listens, so a message that came with the 101 waits for it. The caller resumes it.
      ws.pause();
      // ws turns the socket's timeout off once the handshake is done.
      setIdleTimeout(socket, quietMs(endpoint));
      socket.on("error", (err) => ws.emit("error", lost(host, err)));
      resolve(ws);
    });
  });
}

function exchange(via: Agent | Socket, host: string, method: string, path: string, body: unknown, idleMs: number, retried = false): Promise<{ status: number; bytes: Buffer }> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    let answered = false;
    const req = request({
      method, path, ...via instanceof Agent ? { agent: via } : { createConnection: () => via },
      // The API refuses a state change without a JSON content type, so a browser page cannot forge one. Node frames a
      // DELETE's body only with an explicit length, and without one the API reads it as a malformed next request.
      headers: {
        host, ...(method === "GET" ? {} : { "content-type": "application/json" }),
        ...(payload === undefined ? {} : { "content-length": Buffer.byteLength(payload) }),
      },
    }, (res) => {
      answered = true;
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => { chunks.push(chunk); });
      res.on("end", () => resolve({ status: res.statusCode!, bytes: Buffer.concat(chunks) }));
      res.on("error", (err) => reject(lost(host, err)));
    });
    // A reused socket holds the last request's timeout, or the pool's.
    req.once("socket", (socket) => setIdleTimeout(socket, idleMs));
    req.on("error", (err) => {
      // The server closed the pooled connection as the request went out. A silence is the API's, and is not tried again.
      if (req.reusedSocket && !answered && !retried && !(err instanceof CliError)) resolve(exchange(via, host, method, path, body, idleMs, true));
      // A silence after a change went out leaves the change made or not, which only the API can tell.
      else if (method !== "GET" && req.writableFinished && err instanceof CliError) {
        reject(new CliError(err.kind, `${err.message} after ${method} ${path} went out, so the request may have gone through`, err.status, err.code, err.retryable, err.restarting, err.conflict, ["post-write", ...err.hints]));
      }
      else reject(lost(host, err));
    });
    req.end(payload);
  });
}
