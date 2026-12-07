/**
 * `nexus exec <thread> <line>`: runs a shell line in a running pylon with this process's stdin and stdout piped to it
 * untouched, as `ssh host <line>` does, so `hc machine add --via 'nexus exec <thread>' --name <thread>` reaches the
 * pylon's Herdr Core. control/exec.ts is the protocol, which a handoff's seed speaks too. Exits with the line's exit code.
 */
import type { Readable, Writable } from "node:stream";
import type { WebSocket } from "ws";
import { CliError } from "./transport.ts";

const maxSendingBytes = 1 << 20;

/**
 * Pipes `input` to the process behind `ws` and what it prints to `output`, and answers its exit code. `what` names
 * the pipe in the failure of one that ended without a code. An `input` that fails drops the pipe, so the process
 * never takes a cut stream for a whole one.
 */
export async function pipe(ws: WebSocket, what: string, input: Readable, output: Writable): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    let code: number | null = null;
    let broken: Error | null = null;
    ws.on("message", (data, binary) => {
      if (binary) {
        if (!output.write(data as Buffer)) {
          ws.pause();
          output.once("drain", () => ws.resume());
        }
        return;
      }
      const message = JSON.parse(data.toString()) as { type: string; code?: number };
      if (message.type === "exit") code = message.code!;
    });
    ws.on("error", (err) => reject(err));
    ws.on("close", (status, reason) => {
      input.pause();
      if (broken !== null) reject(broken);
      else if (code !== null) resolve(code);
      else reject(new CliError("unreachable", `${what} ended without an exit code (${status}${reason.length > 0 ? `: ${reason.toString()}` : ""})`));
    });
    // The input pauses while more than this waits to be sent, so a pylon that reads slowly bounds what this process holds.
    let sending = 0;
    input.on("data", (chunk: Buffer) => {
      if (ws.readyState !== ws.OPEN) return;
      sending += chunk.length;
      if (sending > maxSendingBytes) input.pause();
      ws.send(chunk, { binary: true }, () => {
        sending -= chunk.length;
        if (sending <= maxSendingBytes && input.isPaused() && ws.readyState === ws.OPEN) input.resume();
      });
    });
    input.on("end", () => {
      if (ws.readyState === ws.OPEN) ws.send('{"type":"eof"}');
    });
    input.on("error", (err: Error) => {
      broken = err;
      ws.terminate();
    });
    ws.resume();
  });
}

export async function execLine(connect: (path: string) => Promise<WebSocket>, thread: string, line: string): Promise<number> {
  const ws = await connect(`/v1/threads/${encodeURIComponent(thread)}/exec?line=${encodeURIComponent(line)}`);
  return await pipe(ws, `the exec on ${thread}`, process.stdin, process.stdout);
}
