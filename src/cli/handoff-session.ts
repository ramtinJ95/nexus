/**
 * The conversation half of `nexus handoff`: which Claude Code session a checkout's work was done in, and its
 * transcript as far as its last whole line. Another harness's session has none here, so it is refused: only a Claude
 * Code session moves.
 */
import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { claudeProjectSlug, maxTranscriptBytes } from "../contract/handoff.ts";
import { UsageError } from "./transport.ts";
import type { Io } from "./kit.ts";

/**
 * A Claude Code session on this machine. `bytes` is how much of `file` a handoff sends: up to its last line break,
 * since Claude Code may be writing the next line. `by` is how the session was found.
 */
export interface ClaudeSession { id: string; file: string; bytes: number; writtenAt: number; by: "--session" | "CLAUDE_CODE_SESSION_ID" | "newest" }

/** A session ID is a file's name here, so one with a slash or a dot would name a file elsewhere. */
const sessionId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const onlyClaude = "Only a Claude Code session can be handed off";
/** The variable each other agent names its session in, in the commands it runs, and the agent as a refusal names it. */
const otherAgents = [["CODEX_THREAD_ID", "a Codex"], ["PI_SESSION_ID", "a Pi"], ["ANTIGRAVITY_CONVERSATION_ID", "an Antigravity"]] as const;

async function wholeLines(file: string): Promise<number> {
  const handle = await open(file, "r");
  try {
    let end = (await handle.stat()).size;
    const chunk = Buffer.alloc(64 << 10);
    while (end > 0) {
      const start = Math.max(0, end - chunk.length);
      const { bytesRead } = await handle.read(chunk, 0, end - start, start);
      const at = chunk.subarray(0, bytesRead).lastIndexOf(0x0a);
      if (at !== -1) return start + at + 1;
      end = start;
    }
    return 0;
  } finally {
    await handle.close();
  }
}

const filesIn = (folder: string) => readdir(folder, { withFileTypes: true }).then((all) => all.filter((entry) => entry.isFile()).map((entry) => entry.name), () => [] as string[]);

/**
 * The session to hand off: `named`, which is --session, or else the one whose Bash tool runs this process, which
 * Claude Code names in CLAUDE_CODE_SESSION_ID, or else the newest transcript of `cwd`'s folder under
 * ~/.claude/projects, and of the checkout's top folder when `cwd`'s has none. Without `named`, a process that another
 * agent's variable says runs in that agent's session is refused, since an agent run from inside Claude Code inherits
 * CLAUDE_CODE_SESSION_ID, and the newest transcript would be another agent's conversation too.
 */
export async function claudeSessionOf(env: Io["env"], cwd: string, top: string, named: string | undefined): Promise<ClaudeSession> {
  const projects = join(env.CLAUDE_CONFIG_DIR ?? join(env.HOME ?? "", ".claude"), "projects");
  const folders = [...new Set([cwd, top])].map((dir) => join(projects, claudeProjectSlug(dir)));
  const fromEnv = env.CLAUDE_CODE_SESSION_ID === undefined || env.CLAUDE_CODE_SESSION_ID === "" ? undefined : env.CLAUDE_CODE_SESSION_ID;
  const other = named === undefined ? otherAgents.find(([variable]) => env[variable] !== undefined) : undefined;
  if (other !== undefined) throw new UsageError(`this runs in ${other[1]} session. ${onlyClaude}. Run nexus handoff from the Claude Code session, or name it with --session ID`);
  const id = named ?? fromEnv;
  let found: { id: string; file: string; by: ClaudeSession["by"] } | undefined;
  if (id !== undefined) {
    const by = named !== undefined ? "--session" : "CLAUDE_CODE_SESSION_ID";
    if (!sessionId.test(id)) throw new UsageError(`${by} names a Claude Code session by its ID, such as 0b0e6f0a-58c1-4c6e-9f0e-2f7d4b9a1c11, not ${JSON.stringify(id)}`);
    // A session keeps the folder of the directory it started in, which may be neither of these two.
    const others = (await readdir(projects, { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory()).map((entry) => join(projects, entry.name));
    for (const folder of [...folders, ...others]) {
      const file = join(folder, `${id}.jsonl`);
      if (await stat(file).then((s) => s.isFile(), () => false)) {
        found = { id, file, by };
        break;
      }
    }
    if (found === undefined) throw new UsageError(`Claude Code session ${id}, which ${by} names, has no transcript under ${projects}. ${onlyClaude}, from the machine it ran on. --session ID names another`);
  } else {
    for (const folder of folders) {
      const transcripts = await Promise.all((await filesIn(folder)).filter((name) => name.endsWith(".jsonl") && sessionId.test(name.slice(0, -6))).map(async (name) => ({ name, at: (await stat(join(folder, name))).mtimeMs })));
      const newest = transcripts.sort((a, b) => b.at - a.at)[0];
      if (newest === undefined) continue;
      found = { id: newest.name.slice(0, -6), file: join(folder, newest.name), by: "newest" };
      break;
    }
    if (found === undefined) {
      throw new UsageError(`no Claude Code session was found for ${cwd}: ${folders.join(" and ")} hold${folders.length === 1 ? "s" : ""} no transcript. ${onlyClaude}. Run nexus handoff from that session, or name it with --session ID`);
    }
  }
  const bytes = await wholeLines(found.file);
  if (bytes === 0) throw new UsageError(`Claude Code session ${found.id} has nothing in its transcript yet, ${found.file}, so there is no conversation to hand off`);
  if (bytes > maxTranscriptBytes) throw new UsageError(`the transcript of Claude Code session ${found.id} is ${bytes} bytes, and a handoff carries at most ${maxTranscriptBytes}. Push the branch and start a new conversation on it with nexus start --branch instead`);
  return { ...found, bytes, writtenAt: (await stat(found.file)).mtimeMs };
}
