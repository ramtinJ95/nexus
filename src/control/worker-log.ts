/**
 * An ACP worker's log: the WorkerEntry lines its bridge (images/pylon/nexus-acp-bridge.mjs) appends to
 * ~/.nexus/workers/<session>.jsonl. The control plane follows it with the transcript's reader, by byte offset, and
 * this module gives that reader the log's place and its line check. The log is the pylon's output, so it is untrusted:
 * a line that is not an entry the bridge writes, or whose text passes the transcript's limits, becomes a `record` entry.
 */
import { z } from "zod";
import { workersDir } from "../../images/pylon/nexus-contract.ts";
import { onWorkerLog } from "../guest-contract.ts";
import type { OpenPipe } from "../pipe.ts";
import type { WorkerEntry } from "../contract/worker-entry.ts";
import { cut, readTranscript, textLimits, transcriptDeadlineMs, type EntryLog, type TranscriptCursor, type TranscriptRead } from "./claude-transcript.ts";

/** The bridge's own check of a session ID, which names its log. */
const sessionId = /^[A-Za-z0-9-]{1,200}$/;

const at = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const text = (limit: number) => z.string().max(limit);
const count = z.int().nonnegative().max(1e9);
/** How deep a tool call's arguments nest at most, so that neither this check nor storing the entry runs out of stack. */
const maxInputDepth = 64;
/** A tool call's arguments, each string within its limit, as the bridge cuts them. */
const fitsInput = (value: unknown, depth = 0): boolean =>
  depth > maxInputDepth ? false
  : typeof value === "string" ? value.length <= textLimits.input
  : Array.isArray(value) ? value.every((v) => fitsInput(v, depth + 1))
  : typeof value === "object" && value !== null ? Object.values(value).every((v) => fitsInput(v, depth + 1))
  : true;

/** The kinds the bridge writes. `task` and `pull-request` are Claude Code's, and a prompt of the bridge's has no images. */
const entrySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("prompt"), at, text: text(textLimits.prompt), from: z.enum(["person", "command", "other"]) }),
  z.strictObject({ kind: z.literal("reply"), at, text: text(textLimits.reply) }),
  z.strictObject({ kind: z.literal("tool"), at, id: text(textLimits.summary), name: text(textLimits.summary), input: z.record(z.string(), z.unknown()).refine((input) => fitsInput(input)) }),
  z.strictObject({ kind: z.literal("result"), at, toolUseId: text(textLimits.summary), output: text(textLimits.output), isError: z.boolean() }),
  z.strictObject({ kind: z.literal("queue"), at, op: text(textLimits.summary), text: text(textLimits.prompt).nullable() }),
  z.strictObject({ kind: z.literal("notice"), at, tone: z.enum(["info", "error"]), text: text(textLimits.output) }),
  z.strictObject({ kind: z.literal("turn"), at, durationMs: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER) }),
  z.strictObject({ kind: z.literal("usage"), at, input: count, output: count, cacheWrite: count, cacheRead: count }),
  z.strictObject({ kind: z.literal("record"), at: at.nullable(), type: text(textLimits.summary), summary: text(textLimits.summary) }),
]) satisfies z.ZodType<WorkerEntry>;

/** The entry one line of the log gives: itself when the bridge could have written it, or else a `record` entry that shows it. */
export function logEntry(line: string): WorkerEntry {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    value = undefined;
  }
  const parsed = entrySchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const kind = typeof value === "object" && value !== null && "kind" in value && typeof value.kind === "string" ? value.kind : "invalid";
  return { kind: "record", at: null, type: cut(kind, textLimits.summary), summary: cut(line, textLimits.summary) };
}

const workerLog: EntryLog = {
  on: onWorkerLog,
  check(session) {
    if (!sessionId.test(session)) throw new Error(`${JSON.stringify(session.slice(0, 200))} is not an ACP worker's session ID`);
  },
  entries(line) {
    const entry = logEntry(line);
    return { entries: [entry], at: entry.at };
  },
};

/** Reads the session's log from `cursor`, as readTranscript reads a Claude transcript. Null when the bridge has written none yet. */
export function readWorkerLog(open: OpenPipe, session: string, cursor: TranscriptCursor, folder = workersDir, deadlineMs = transcriptDeadlineMs): Promise<TranscriptRead | null> {
  return readTranscript(open, session, cursor, null, folder, deadlineMs, workerLog);
}
