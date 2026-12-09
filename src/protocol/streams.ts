/**
 * Probe contract, byte streams to a process in a pylon's guest.
 *
 * The wire encoding (frames on an upgraded connection) is private to this module. Callers see the domain types below.
 * The probe serves through `parseStreamRequest`, `streamUpgradeResponse` and `serveByteStream`, and the control plane
 * opens through `streamPath`, `streamProtocol` and `clientByteStream`.
 */
import { once } from "node:events";
import { PassThrough, type Duplex } from "node:stream";
import { z } from "zod";
import { parseJson } from "../foundation/parse.ts";
import type { PylonId } from "../foundation/ids.ts";
import { probeRoutes } from "./routes.ts";
import { routePath } from "../util/route-path.ts";
import { tlvHeaderBytes, writeTlvHeader } from "../util/tlv-frame.ts";

/** How long the control plane waits for the probe to answer a stream request. */
export const streamAnswerMs = 10_000;

/** A framing or protocol violation on an upgraded byte stream, distinct from a transport disconnect. */
export class StreamProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StreamProtocolError";
  }
}

export interface StreamOptions {
  /** Called when the peer violates stream framing or sends an unexpected frame type (not on a transport disconnect). */
  onProtocolError?: (err: StreamProtocolError) => void;
}

/**
 * A stream is a raw pipe to a process in the guest, such as the pi-env daemon. It carries the process's stdout
 * only, and its stderr goes to the probe's log under the pylon's ID, so a diagnostic can never corrupt a framed
 * protocol on stdout. A terminal is a program on a pipe too: guest-terminal.ts makes its pty in the guest.
 *
 * A pipe runs at most once. If the connection drops, the probe ends the guest process's stdin and `done`
 * resolves to `lost`. The pi-env daemon then kills every command it started. A tool call whose pipe was lost
 * fails with pi-env's "connection lost" error, which the model sees as an ordinary error result. pi-durable's
 * `interrupted` result appears only when the harness process itself died mid-call. A terminal's relay hangs up
 * when its stdin ends, so Herdr Core's client detaches and the session stays.
 */
export type StreamEnd = { kind: "exited"; code: number } | { kind: "lost"; protocolError?: string };
export interface ByteStream extends AsyncIterable<Uint8Array> {
  write(chunk: Uint8Array): Promise<void>;
  /** Ends the process's stdin. Its output keeps arriving until it exits. */
  close(): Promise<void>;
  /** Drops the stream at once, without waiting for the process, as for a node that stopped answering. `done` follows. */
  abort(): void;
  readonly done: Promise<StreamEnd>;
}

/**
 * GET /v1/pylons/{id}/stream?request={"argv": [...]} upgrades the connection to `nexus-stream`, a sequence of
 * frames: a type byte, a 4-byte big-endian length, then the payload. The control plane sends stdin and end of
 * stdin. The probe sends output, then the exit code as its last frame. A connection that closes without an exit
 * frame is a lost stream. The probe answers 409 instead of upgrading when the pylon is not running, and 504 when its
 * guest does not start the process in time.
 */
export const streamProtocol = probeRoutes.stream.upgrade;
// 2 was a resize, which nothing sends since streams lost their pty, so the other numbers stay as older peers know them.
const frameType = { data: 0, eof: 1, exit: 3 } as const;
const maxFrameBytes = 16 << 20;

export function streamPath(pylonId: PylonId, argv: readonly string[]): string {
  return `${routePath(probeRoutes.stream, { pylonId })}?request=${encodeURIComponent(JSON.stringify({ argv }))}`;
}

const streamRequestSchema = z.object({
  argv: z.array(z.string()).min(1),
  pty: z.null({ error: "streams are raw pipes only, so a stream request has no pty. A terminal's pty is made in the guest, as guest-terminal.ts does" }).optional(),
});

/** The probe's side of the stream route: `null` unless the request asks to upgrade to `nexus-stream`. Throws with a message for a 400. */
export function parseStreamRequest(upgrade: string | undefined, url: URL): { pylonId: PylonId; argv: readonly string[] } | null {
  const match = /^\/v1\/pylons\/([^/]+)\/stream$/.exec(url.pathname);
  if (match === null || upgrade?.toLowerCase() !== streamProtocol) return null;
  const { argv } = parseJson(streamRequestSchema, url.searchParams.get("request") ?? "null", "request");
  return { pylonId: decodeURIComponent(match[1]!) as PylonId, argv };
}

/** The probe's 504 for a stream whose guest did not start the process within `ms`, and what the person can do about it. */
export function notAnswering(pylonId: PylonId, ms: number): string {
  return `pylon ${pylonId} is not answering: it did not start a process within ${ms / 1000} s. It may be out of memory or busy. Pausing and waking it, as archiving and unarchiving its thread does, gives it a fresh VM`;
}

export const streamUpgradeResponse = `HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: ${streamProtocol}\r\n\r\n`;

/**
 * The probe's side of an upgraded stream: frames from the socket go into `stream`, and its output and exit code
 * go back. When the socket drops first, the process's stdin ends. Resolves once both directions are done.
 */
export async function serveByteStream(socket: Duplex, head: Buffer, stream: ByteStream, options?: StreamOptions): Promise<void> {
  const output = (async () => {
    let linked = true;
    // Output keeps being read after the link drops, so a process writing to a full pipe can still see its stdin end.
    for await (const chunk of stream) if (linked) await send(socket, frameType.data, chunk).catch(() => { linked = false; });
    const end = await stream.done;
    if (end.kind === "exited" && linked) {
      const code = Buffer.alloc(4);
      code.writeInt32BE(end.code);
      await send(socket, frameType.exit, code).catch(() => undefined);
      socket.end();
    } else {
      socket.destroy();
    }
  })();
  // A process can close its stdin and keep writing output, so a failed write drops input and keeps the socket:
  // leaving the loop would destroy it, and the output and exit code with it.
  let stdin = true;
  try {
    for await (const f of frames(socket, head)) {
      if (f.type === frameType.data) {
        if (stdin) await stream.write(f.payload).catch(() => { stdin = false; });
      } else if (f.type === frameType.eof) {
        await stream.close();
      } else {
        throw new StreamProtocolError(`unexpected stream frame type ${f.type}`);
      }
    }
  } catch (err) {
    // The link broke or broke the protocol, so the input side is over.
    if (err instanceof StreamProtocolError) options?.onProtocolError?.(err);
  }
  await stream.close();
  await output;
}

export function clientByteStream(socket: Duplex, head: Buffer, options?: StreamOptions): ByteStream {
  const output = new PassThrough();
  const done = (async (): Promise<StreamEnd> => {
    let code: number | null = null;
    let protocolError: string | undefined;
    try {
      for await (const f of frames(socket, head)) {
        if (f.type === frameType.data) {
          if (!output.write(f.payload)) await once(output, "drain");
        } else if (f.type === frameType.exit && f.payload.length === 4) {
          code = f.payload.readInt32BE(0);
        } else {
          throw new StreamProtocolError(`unexpected stream frame type ${f.type}`);
        }
      }
    } catch (err) {
      // The link broke or broke the protocol. Without an exit frame that is a lost stream.
      if (err instanceof StreamProtocolError) {
        protocolError = err.message;
        options?.onProtocolError?.(err);
      }
    } finally {
      socket.destroy();
      output.end();
    }
    if (protocolError !== undefined) return { kind: "lost", protocolError };
    return code === null ? { kind: "lost" } : { kind: "exited", code };
  })();
  return {
    [Symbol.asyncIterator]: () => output[Symbol.asyncIterator]() as AsyncIterator<Uint8Array>,
    write: (chunk) => send(socket, frameType.data, chunk),
    close: () => send(socket, frameType.eof, Buffer.alloc(0)),
    abort: () => socket.destroy(),
    done,
  };
}

/**
 * The frames in `head` and then `source`. Chunks wait in a queue, without being joined, until a whole frame is in
 * it, so a frame that arrives in many chunks is copied once, not once per chunk.
 */
export async function* frames(source: AsyncIterable<Buffer>, head: Buffer = Buffer.alloc(0)): AsyncGenerator<{ type: number; payload: Buffer }> {
  const queue: Buffer[] = [];
  /** Where the unread bytes start in `queue[0]`. */
  let offset = 0;
  let queued = 0;
  const add = (chunk: Buffer) => {
    if (chunk.length === 0) return;
    queue.push(chunk);
    queued += chunk.length;
  };
  /** The next `n` unread bytes, a view of the first chunk when they lie in it and a copy when they span chunks. */
  const take = (n: number): Buffer => {
    if (n === 0) return Buffer.alloc(0);
    queued -= n;
    const first = queue[0]!;
    if (first.length - offset >= n) {
      const bytes = first.subarray(offset, offset + n);
      offset += n;
      if (offset === first.length) {
        queue.shift();
        offset = 0;
      }
      return bytes;
    }
    const bytes = Buffer.allocUnsafe(n);
    for (let filled = 0; filled < n; ) {
      const chunk = queue[0]!;
      const copied = chunk.copy(bytes, filled, offset, Math.min(chunk.length, offset + n - filled));
      filled += copied;
      offset += copied;
      if (offset === chunk.length) {
        queue.shift();
        offset = 0;
      }
    }
    return bytes;
  };
  /** The unread byte at `at`, which is below `queued`. */
  const byteAt = (at: number): number => {
    let i = 0;
    for (at += offset; at >= queue[i]!.length; i++) at -= queue[i]!.length;
    return queue[i]![at]!;
  };
  function* complete() {
    while (queued >= tlvHeaderBytes) {
      const length = (byteAt(1) * 2 ** 24) + (byteAt(2) << 16) + (byteAt(3) << 8) + byteAt(4);
      if (length > maxFrameBytes) throw new StreamProtocolError(`stream frame of ${length} bytes is over ${maxFrameBytes}`);
      if (queued < tlvHeaderBytes + length) return;
      const type = take(tlvHeaderBytes)[0]!;
      yield { type, payload: take(length) };
    }
  }
  add(head);
  yield* complete();
  for await (const chunk of source) {
    add(chunk);
    yield* complete();
  }
  if (queued > 0) throw new StreamProtocolError("the stream ended inside a frame");
}

/**
 * Writes a frame's header and then its payload as it is, in one corked write, so the payload is never copied.
 * Resolves once the bytes are handed to the kernel, which is the stream's backpressure.
 */
function send(socket: Duplex, type: number, payload: Uint8Array): Promise<void> {
  const header = Buffer.allocUnsafe(tlvHeaderBytes);
  writeTlvHeader(header, type, payload.length);
  return new Promise((resolve, reject) => {
    const sent = (err: Error | null | undefined) => err ? reject(err) : resolve();
    if (payload.length === 0) {
      socket.write(header, sent);
      return;
    }
    socket.cork();
    try {
      // Each write reports its own failure, so the header's rejects the send even when the payload's goes unreported.
      socket.write(header, (err) => { if (err) reject(err); });
      socket.write(payload, sent);
    } finally {
      socket.uncork();
    }
  });
}
