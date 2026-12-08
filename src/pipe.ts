/**
 * Reading from a pylon over a raw pipe: a process the probe runs in the guest, whose stdin and stdout are a stream. A
 * pylon's output is untrusted, so a read is bounded in time and bytes.
 */
import type { ByteStream } from "./protocol/streams.ts";

/** Opens a raw pipe to a process in the pylon, which runs argv. */
export type OpenPipe = (argv: readonly string[]) => Promise<ByteStream>;

/**
 * Reads `source` from stdin and runs it as `__main__`, with `sys.argv` the helper's name and its own arguments. It
 * uses os.read, never sys.stdin.buffer, which would read ahead into what follows the source.
 */
const bootstrap = [
  "import os, sys",
  "name, n = sys.argv[1], int(sys.argv[2])",
  "src = b''",
  "while len(src) < n:",
  "    chunk = os.read(0, n - len(src))",
  "    if not chunk: sys.exit(name + ': stdin ended inside its source')",
  "    src += chunk",
  "sys.argv = [name] + sys.argv[3:]",
  "exec(compile(src, name, 'exec'), {'__name__': '__main__'})",
].join("\n");

/**
 * Runs a Python helper in the pylon. The probe takes a stream's argv in its request's URL, whose length is limited, so
 * argv carries only a bootstrap, and the source goes first on stdin. The rest of stdin is the helper's.
 */
export async function openPython(open: OpenPipe, source: Uint8Array, args: readonly string[], name: string): Promise<ByteStream> {
  const stream = await open(["python3", "-c", bootstrap, name, String(source.length), ...args]);
  // Not awaited, so the caller's deadline covers it: what the caller writes or closes next goes out after it. A helper
  // that is already gone fails this write, and `done` says how it ended.
  stream.write(source).catch(() => undefined);
  return stream;
}

interface PipeRead {
  deadlineMs: number;
  maxBytes: number;
  /** What the process prints, as in "the pylon did not read <what> within 20 s". */
  what: string;
  okCodes?: readonly number[];
  /** Written to stdin before it ends, within the deadline, since a pylon that never reads it would hold the write. */
  input?: Uint8Array;
  /**
   * What to do with the stream when the deadline passes: `"abort"` (default) drops the stream at once; `"drain"`
   * stops buffering chunks so memory is released, keeps draining the stream in the background until it ends, and calls
   * `onSettled` once the stream finishes.
   */
  onTimeout?: "abort" | "drain";
  /** Called once the underlying stream read finishes (either normally or after draining an abandoned read). */
  onSettled?: () => void;
}

export type PipeErrorKind = "timeout" | "overflow" | "lost" | "exit";

/** Structured error thrown by `pipeOutput` so callers can distinguish timeouts, overflows, disconnects, and exit codes. */
export class PipeError extends Error {
  readonly kind: PipeErrorKind;
  readonly code?: number;
  constructor(kind: PipeErrorKind, message: string, code?: number) {
    super(message);
    this.kind = kind;
    if (code !== undefined) this.code = code;
  }
}

/**
 * Writes `input`, ends the stream's stdin and reads its whole output. A pipe that is lost, exits with a code outside
 * `okCodes`, passes the deadline or prints past the cap fails, and one that passes the deadline or the cap is dropped
 * (or drained in the background when `onTimeout` is `"drain"`).
 */
export async function pipeOutput(stream: ByteStream, { deadlineMs, maxBytes, what, okCodes = [0], input, onTimeout = "abort", onSettled }: PipeRead): Promise<{ code: number; out: Buffer }> {
  let abandoned = false;
  let chunks: Uint8Array[] = [];
  const reply = (async () => {
    try {
      if (input !== undefined) await stream.write(input);
      await stream.close();
      let bytes = 0;
      for await (const chunk of stream) {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          chunks = [];
          if (onTimeout === "drain") continue;
          throw new PipeError("overflow", `reading ${what} printed over ${maxBytes} bytes`);
        }
        if (!abandoned) chunks.push(chunk);
        else chunks = [];
      }
      const end = await stream.done;
      if (bytes > maxBytes) throw new PipeError("overflow", `reading ${what} printed over ${maxBytes} bytes`);
      return { end, out: Buffer.concat(chunks) };
    } finally {
      chunks = [];
      onSettled?.();
    }
  })();
  // A reply that loses the race fails unwatched.
  reply.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abandoned = true;
      chunks = [];
      reject(new PipeError("timeout", `the pylon did not read ${what} within ${deadlineMs / 1000} s`));
    }, deadlineMs);
  });
  let result: Awaited<typeof reply>;
  try {
    result = await Promise.race([reply, late]);
  } catch (err) {
    abandoned = true;
    chunks = [];
    if (!(onTimeout === "drain" && err instanceof PipeError && err.kind === "timeout")) stream.abort();
    throw err;
  } finally {
    clearTimeout(timer);
  }
  const { end, out } = result;
  if (end.kind === "lost") throw new PipeError("lost", `the pipe to the pylon was lost before it read ${what}`);
  if (!okCodes.includes(end.code)) throw new PipeError("exit", `reading ${what} exited ${end.code}`, end.code);
  return { code: end.code, out };
}
