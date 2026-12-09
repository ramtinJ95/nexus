/**
 * Opening a socket to the control plane: direct TCP, SOCKS5 CONNECT through a userspace tailscaled proxy, and TLS
 * inside either. Troubleshooting text for the person lives in format.ts, not here.
 */
import { connect, isIP, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { CliError, type TroubleHint } from "./errors.ts";

export interface HostPort { host: string; port: number }
export interface Endpoint {
  url: URL;
  socks: HostPort | null;
  /**
   * How long the CLI lets a connection stay silent: apiIdleMs unless the person set a timeout. A route that waits on
   * its work keeps its own time when that is longer, and so does a stream or a terminal, which the server pings.
   */
  idleMs: number;
}

/** A name with both an IPv6 and an IPv4 address fails with one error per address and no message of its own. */
export const reason = (err: Error) => err instanceof AggregateError ? err.errors.map((e: Error) => e.message).join(", ") : err.message;
export const codeOf = (err: Error): string | undefined => (err as NodeJS.ErrnoException).code ?? (err instanceof AggregateError ? (err.errors[0] as NodeJS.ErrnoException | undefined)?.code : undefined);
export const restartCodes: ReadonlySet<string | undefined> = new Set(["ECONNREFUSED", "ECONNRESET", "EPIPE"]);
const unresolved: ReadonlySet<string | undefined> = new Set(["ENOTFOUND", "EAI_AGAIN"]);

export const lost = (host: string, err: Error) =>
  err instanceof CliError ? err : new CliError("unreachable", `the connection to ${host} failed: ${reason(err)}`, null, null, false, restartCodes.has(codeOf(err)));

/**
 * The one idle-timeout wrapper for CLI sockets: sets or pauses (`ms = 0`) the timer, and when `onTimeout` is given
 * replaces any previous timeout listener.
 */
export function setIdleTimeout(socket: Socket, ms: number, onTimeout?: () => void): Socket {
  if (onTimeout !== undefined) socket.removeAllListeners("timeout");
  return socket.setTimeout(ms, onTimeout);
}

function withIdleTimeout(socket: Socket, what: string, ms: number, hints: readonly TroubleHint[] = []): Socket {
  return setIdleTimeout(socket, ms, () => {
    socket.destroy(new CliError("unreachable", `${what} sent nothing for ${socket.timeout! / 1000}s`, null, null, false, false, null, hints));
  });
}

export async function open(endpoint: Endpoint): Promise<Socket> {
  const secure = endpoint.url.protocol === "https:";
  const target: HostPort = { host: endpoint.url.hostname, port: Number(endpoint.url.port || (secure ? 443 : 80)) };
  const raw = await (endpoint.socks === null ? direct(target, endpoint.idleMs) : tunnel(endpoint.socks, target, endpoint.idleMs));
  // Once connected, a silence is the API's, such as a command queued behind a slow one in its pylon, not the proxy's.
  // That holds for the TLS handshake too, which a control plane too busy to run its event loop never answers.
  const silent = (socket: Socket) => {
    raw.removeAllListeners("timeout");
    return withIdleTimeout(socket, `the control plane at ${endpoint.url.host}`, endpoint.idleMs, ["control-busy"]);
  };
  return silent(secure ? await handshake(silent(raw), target.host) : raw);
}

/** The raw socket's idle timeout still covers a handshake that hangs. */
function handshake(raw: Socket, host: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    // `host` is what the certificate must name. SNI takes only a name, never an IP address.
    const socket = tlsConnect({ socket: raw, host, ...isIP(host) === 0 ? { servername: host } : {} });
    const fail = (err: Error) => {
      raw.destroy();
      reject(err instanceof CliError ? err : new CliError("unreachable", `the TLS handshake with ${host} failed: ${err.message}`, null, null, false, restartCodes.has(codeOf(err))));
    };
    socket.once("error", fail);
    raw.once("error", fail);
    socket.once("secureConnect", () => {
      socket.off("error", fail);
      raw.off("error", fail);
      resolve(socket);
    });
  });
}

function direct(target: HostPort, idleMs: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = withIdleTimeout(connect(target.port, target.host), `${target.host}:${target.port}`, idleMs);
    socket.once("error", (err) => reject(err instanceof CliError ? err : directFailure(target, err)));
    socket.once("connect", () => resolve(socket));
  });
}

function directFailure(target: HostPort, err: Error): CliError {
  const at = `${target.host}:${target.port}`;
  const code = codeOf(err);
  if (code === "ECONNREFUSED") {
    return new CliError("unreachable", `nothing is listening on ${at}`, null, null, false, true);
  }
  if (unresolved.has(code)) {
    return new CliError("unreachable", `${target.host} does not resolve`, null, null, false, false, null, ["dns-unresolved"]);
  }
  return new CliError("unreachable", `cannot reach ${at}: ${reason(err)}`, null, null, false, restartCodes.has(code));
}

const replies: Readonly<Record<number, string>> = {
  1: "general failure", 2: "connection not allowed", 3: "network unreachable", 4: "host unreachable",
  5: "connection refused", 6: "TTL expired", 7: "command not supported", 8: "address type not supported",
};
/** The length of a CONNECT reply's bound address, by address type, once its first five bytes are in. */
const boundLength = (reply: Buffer): number | undefined => ({ 1: 4, 3: 1 + reply[4]!, 4: 16 } as Record<number, number>)[reply[3]!];

/** RFC 1928 without authentication, which ts-home's proxy does not ask for. */
function tunnel(proxy: HostPort, target: HostPort, idleMs: number): Promise<Socket> {
  const where = `the SOCKS proxy at ${proxy.host}:${proxy.port}`;
  const name = Buffer.from(target.host);
  if (name.length > 255) return Promise.reject(new CliError("invalid", `the host name ${target.host} is too long for SOCKS5`));
  return new Promise((resolve, reject) => {
    const socket = withIdleTimeout(connect(proxy.port, proxy.host), where, idleMs);
    let received = Buffer.alloc(0);
    let greeted = false;
    const fail = (err: Error) => {
      socket.destroy();
      reject(err);
    };
    const onError = (err: NodeJS.ErrnoException) => fail(err instanceof CliError ? err
      : err.code === "ECONNREFUSED" ? new CliError("unreachable", `nothing is listening on ${where}`, null, null, false, false, null, ["proxy-refused"])
      : new CliError("unreachable", `cannot reach ${where}: ${reason(err)}`));
    const onData = (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      if (!greeted) {
        if (received.length < 2) return;
        if (received[0] !== 5 || received[1] !== 0) return fail(new CliError("unreachable", `${where} does not accept a client without authentication`));
        greeted = true;
        received = received.subarray(2);
        socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([target.port >> 8, target.port & 0xff])]));
      }
      if (received.length < 5) return;
      if (received[1] !== 0) {
        // Reply 5 is the control plane's own refusal, as while it restarts.
        return fail(new CliError("unreachable", `${where} could not reach ${target.host}:${target.port}: ${replies[received[1]!] ?? `reply ${received[1]}`}`, null, null, false, received[1] === 5, null, ["proxy-unreachable"]));
      }
      const length = boundLength(received);
      if (length === undefined) return fail(new CliError("unreachable", `${where} sent a reply with unknown address type ${received[3]}`));
      if (received.length < 6 + length) return;
      // The API speaks only after the request, so nothing may follow the reply. HTTP reads the socket from here.
      if (received.length > 6 + length) return fail(new CliError("unreachable", `${where} sent bytes after its reply`));
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
      resolve(socket);
    };
    // After an error too, which has already rejected.
    const onClose = () => fail(new CliError("unreachable", `${where} closed the connection ${greeted ? "before answering the CONNECT" : "before answering the greeting"}`));
    socket.on("error", onError);
    socket.on("data", onData);
    socket.on("close", onClose);
    socket.once("connect", () => socket.write(Buffer.from([5, 1, 0])));
  });
}
