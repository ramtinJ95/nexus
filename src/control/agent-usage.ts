/**
 * The model calls agents in a pylon recorded on its disk: Claude Code's transcripts, its subagents' included, pi's
 * sessions, such as a harness reviewer's, and the `usage` entries of each ACP worker's log. agent-usage.py reads them in the guest from the offsets the last read reached
 * and prints only each call's usage, so a transcript of many megabytes costs a few hundred bytes a call over the pipe.
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { parseJson } from "../foundation/parse.ts";
import { openPython, pipeOutput, type OpenPipe } from "../pipe.ts";
import { claudeProjects, piSessions, workersDir } from "../../images/pylon/nexus-contract.ts";

export type AgentKind = "claude" | "pi" | "acp";
export interface Tokens { input: number; output: number; cacheWrite: number; cacheRead: number }

/**
 * One model call as an agent recorded it. `id` names the call wherever it is read from: `claude:<message ID>` for
 * Claude Code, `pi:<response ID>` for pi, or `pi:<entry>@<entry's time>` for a pi entry without one,
 * `acp:<session>@<entry's time>` for an ACP worker's prompt, and `harness:<conversation>/<entry>` for the Nexus agent.
 */
export interface AgentCall extends Tokens { id: string; agent: AgentKind; model: string; at: number }

const helper = readFileSync(new URL("./agent-usage.py", import.meta.url));
const sealHelper = readFileSync(new URL("./agent-seal.py", import.meta.url));

/** Where a pylon's agents keep their transcripts. */
export const agentLogs = { claude: claudeProjects, pi: piSessions, workers: workersDir };
/** The calls one read prints at most, roughly. A pylon with more is read again from where this read stopped. */
const limitBytes = 1 << 20;
const maxReplyBytes = 4 * limitBytes;
const usageReadDeadlineMs = 60_000;

/**
 * A guest's counts are bounded, so no sum of them can pass what SQLite's integers hold. No model call reads a billion
 * tokens. Its ID must name its own agent, so a pylon cannot write over a call of the harness or of another agent.
 */
const tokens = z.int().nonnegative().max(1e9);
const callSchema = z.strictObject({
  id: z.string().max(1000), agent: z.enum(["claude", "pi", "acp"]), model: z.string().min(1).max(200), at: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  input: tokens, output: tokens, cacheWrite: tokens, cacheRead: tokens,
}).refine((c) => c.id.startsWith(`${c.agent}:`) && c.id.length > c.agent.length + 1, "a call's ID must name its agent");
/** Where a read of a file stopped, and the SHA-256 of the up to 4 KiB before it, which a replaced file does not match. */
export type FileCursor = [offset: number, before: string];
const cursorSchema = z.tuple([z.int().nonnegative().max(Number.MAX_SAFE_INTEGER), z.string().regex(/^[0-9a-f]{64}$/)]);
const endSchema = z.strictObject({ offsets: z.record(z.string().min(1).max(4096), cursorSchema), more: z.boolean() });

interface UsageRead { calls: AgentCall[]; offsets: Map<string, FileCursor>; more: boolean }

/** The calls recorded past `offsets`, and where the read stopped in each file it moved on in. */
export async function readAgentUsage(open: OpenPipe, offsets: ReadonlyMap<string, FileCursor>, logs = agentLogs, deadlineMs = usageReadDeadlineMs): Promise<UsageRead> {
  const stream = await openPython(open, helper, [], "agent-usage.py");
  const input = Buffer.from(JSON.stringify({ ...logs, offsets: Object.fromEntries(offsets), limit: limitBytes }));
  const { out } = await pipeOutput(stream, { deadlineMs, maxBytes: maxReplyBytes, what: "its agents' usage", input });
  const lines = out.toString("utf8").split("\n").filter((line) => line !== "");
  const end = parseJson(endSchema, lines.pop() ?? "null", "the agent usage read's end");
  return { calls: lines.map((line, i) => parseJson(callSchema, line, `agent usage call ${i + 1}`)), offsets: new Map(Object.entries(end.offsets) as [string, FileCursor][]), more: end.more };
}

/**
 * Seals the pylon's transcripts, as root, so no agent, hook or service on it can add a call before its pause: a read
 * after the seal is the last of them. Only a pause undoes it, and the planner pauses a sealed boot before it runs work.
 */
export async function sealAgentLogs(open: OpenPipe, logs = agentLogs, deadlineMs = usageReadDeadlineMs): Promise<void> {
  const stream = await openPython((argv) => open(["sudo", "-n", ...argv]), sealHelper, [], "agent-seal.py");
  await pipeOutput(stream, { deadlineMs, maxBytes: 4096, what: "the seal of its agents' transcripts", input: Buffer.from(JSON.stringify(logs)) });
}
