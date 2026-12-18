/**
 * The conversation half of `nexus handback`: a Claude Code worker's transcript copied from the pylon into this
 * machine's Claude Code store under an ID of its own, and the resume of it in the folder the work landed in, with a
 * first prompt that says where it came from and what stayed behind.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { constants } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import type { WebSocket } from "ws";
import { claudeProjects, checkoutDir } from "../../images/pylon/nexus-contract.ts";
import { execPath } from "../contract/attach.ts";
import type { HarnessView } from "../contract/config.ts";
import type { HandbackConversation } from "../contract/handback.ts";
import { claudeProjectSlug } from "../contract/handoff.ts";
import { shellQuote } from "../foundation/shell.ts";
import type { Io } from "./command.ts";
import { CliError, UsageError } from "./errors.ts";
import { pipe } from "./exec.ts";
import { storeOf } from "./handoff-session.ts";

/** The one harness whose conversation a handback carries. */
export const carriedHarness = "claude-code";

/** Why the conversation of a worker of the harness `label` names is not carried, or null when it is: a Claude Code session's alone is. */
export const notCarriedWhy = (worker: { harness: string; session: string | null }, label: string): string | null =>
  worker.harness !== carriedHarness ? `${label} handback is not built yet` : worker.session === null ? `the ${label} worker has no session yet` : null;

/** A Claude Code session's transcript in a pylon, which runs every session in its checkout. */
export const pylonTranscript = (session: string): string => `${claudeProjects}/${claudeProjectSlug(checkoutDir)}/${session}.jsonl`;

/**
 * The ID the conversation of `thread`'s pylon session `session` resumes under here: a UUID made from the two alone, so
 * a rerun finds the file it placed, and never the ID of a session a handoff carried to the pylon, which the pylon ran
 * under an ID of its own. It has the shape of a random (version 4) UUID, as Claude Code's own IDs do.
 */
export function resumeId(thread: string, session: string): string {
  const bytes = createHash("sha256").update(`nexus handback\0${thread}\0${session}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Where Claude Code here keeps the transcript of session `id` for the folder `dir`, in the store `claude` names. */
export const transcriptHere = (env: Io["env"], claude: HarnessView, dir: string, id: string): string =>
  join(storeOf(env, claude.conversation!), "projects", claudeProjectSlug(dir), `${id}.jsonl`);

/** The size and SHA-256 of `file`'s first `limit` bytes, or of all of it. */
async function digestOf(file: string, limit?: number): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash("sha256");
  let bytes = 0;
  // A stream of no bytes is none at all, as createReadStream reads at least one.
  for await (const chunk of (limit === 0 ? [] : createReadStream(file, limit === undefined ? {} : { end: limit - 1 })) as AsyncIterable<Buffer>) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, sha256: hash.digest("hex") };
}

/**
 * Puts the transcript the snapshot measured at `file`, through `<file>.part`, which is renamed only once its size and
 * SHA-256 are the pylon's. A `file` that already holds it is kept. One that holds the start of it, as an earlier
 * handback with --keep placed, is replaced. One that holds anything else as the copy ends, as a conversation resumed
 * here does, is refused, and nothing here changes.
 */
export async function placeConversation(connect: (path: string) => Promise<WebSocket>, thread: string, conversation: HandbackConversation, file: string): Promise<void> {
  const at = () => digestOf(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  const had = await at();
  if (had !== null && had.bytes === conversation.bytes && had.sha256 === conversation.sha256) return;
  await mkdir(dirname(file), { recursive: true });
  const part = `${file}.part`;
  const out = createWriteStream(part);
  let ws: WebSocket | undefined;
  // A file that cannot be written ends the copy, which then fails with why.
  let unwritten: Error | null = null;
  out.on("error", (err) => {
    unwritten = err;
    ws?.terminate();
  });
  try {
    ws = await connect(execPath(thread, `head -c ${conversation.bytes} ${shellQuote(conversation.file)}`));
    if (unwritten !== null) ws.terminate();
    const code = await pipe(ws, `the copy of the conversation of ${thread}`, Readable.from([]), out);
    out.end();
    await finished(out);
    if (code !== 0) throw new CliError("failed", `the copy of ${conversation.file} from the pylon of ${thread} exited ${code}, so the conversation was not placed. Run nexus handback again`);
    const got = await digestOf(part);
    if (got.bytes !== conversation.bytes || got.sha256 !== conversation.sha256) {
      throw new CliError("failed", `the copy of ${conversation.file} from the pylon of ${thread} is ${got.bytes} bytes with SHA-256 ${got.sha256}, and the pylon measured ${conversation.bytes} bytes with SHA-256 ${conversation.sha256}, so the conversation was not placed. Run nexus handback again`);
    }
    // Read again as the copy ends, since a session resumed here may have written to it meanwhile.
    const now = await at();
    if (now !== null && (now.bytes > conversation.bytes || (await digestOf(part, now.bytes)).sha256 !== now.sha256)) {
      throw new UsageError(`${file} holds a conversation that is not the start of the thread's, as one resumed here after an earlier handback does, and placing the thread's would overwrite it. Move it aside, then run nexus handback again`);
    }
    await rename(part, file);
  } catch (err) {
    out.destroy();
    await rm(part, { force: true });
    if (unwritten === null) throw err;
    throw new CliError("failed", `the conversation could not be written to ${part}, so it was not placed: ${(unwritten as Error).message}`);
  }
}

/** What a resumed session is told it came from, which the end a handback records keeps for a rerun after the archive. */
export interface Resume { id: string; dir: string; from: string; branch: string; dropped: string[] }

/** What the resumed session is told after the note that it moved, unless --message says otherwise. */
export const defaultMessage = "Continue where you left off.";

/**
 * The first prompt a handed-back session gets here: the thread, the pylon path the work came from and that it does not
 * exist here, the folder it landed in, what came along and what stayed behind, then `message`.
 */
export const firstPrompt = (thread: string, host: string, resume: Resume, kept: boolean, message: string): string => [
  `This conversation was handed back from Nexus thread ${thread} with \`nexus handback\`. It ran in a Nexus pylon, in ${resume.from}, and now runs on ${host} in ${resume.dir}.`,
  `${resume.from} and the pylon's other paths do not exist here. A path under ${resume.from} earlier in this conversation is now under ${resume.dir}.`,
  `What came along: branch ${resume.branch} at the same commit with its unpushed commits, the staged and unstaged changes, and the untracked files that are not ignored.`,
  `What stayed in the pylon: ${resume.dropped.length === 0 ? "" : `the links ${resume.dropped.join(", ")}, which point outside the worktree, `}ignored files such as dependencies and build output, the pylon's other worktrees, submodule working trees, the pylon's services, ports and previews, and background processes.`,
  "Nexus stopped this session to move it, so its last turn may have been cut short.",
  kept ? `Thread ${thread} goes on in Nexus with its own copy of this conversation, so what it does from now on does not reach here.` : `Thread ${thread} is archived, so the work continues here alone.`,
  "",
  message,
].join("\n");

/** The resume as a line a person runs in a shell. */
export const resumeCommand = (dir: string, id: string, prompt: string): string => `cd ${shellQuote(dir)} && claude --resume ${id} ${shellQuote(prompt)}`;

/**
 * Whether the resume runs here: when a person is at a terminal, so stdin and stdout are one and --json is not given,
 * and no agent runs this command, as one whose definition's `markEnv` is set does.
 */
export const launchesHere = (io: Io, json: boolean, known: readonly HarnessView[]): boolean =>
  io.stdin.isTTY === true && io.stdout.isTTY === true && !json && !known.some((h) => h.markEnv !== null && (io.env[h.markEnv] ?? "") !== "");

/**
 * Runs `claude --resume` in `dir` on this terminal and answers its exit code. Ctrl-C reaches Claude Code, which
 * handles it, so this process waits it out instead of exiting under it.
 */
export async function launch(io: Io, dir: string, id: string, prompt: string): Promise<number> {
  const ignore = () => {};
  process.on("SIGINT", ignore);
  try {
    return await new Promise<number>((resolve, reject) => {
      const child = spawn("claude", ["--resume", id, prompt], { cwd: dir, env: io.env, stdio: "inherit" });
      child.on("error", (err: NodeJS.ErrnoException) => reject(err.code === "ENOENT"
        ? new CliError("failed", `claude is not on this machine's PATH, so the conversation was not resumed. Once it is, run:\n${resumeCommand(dir, id, prompt)}`)
        : err));
      child.on("exit", (code, signal) => resolve(code ?? 128 + constants.signals[signal!]));
    });
  } finally {
    process.off("SIGINT", ignore);
  }
}
