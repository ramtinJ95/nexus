/**
 * A handoff: a start that continues work begun on a person's own machine. Its thread starts at a commit the remote
 * has, and its Claude worker waits, launching nothing, until the seed route has put the rest in the pylon: the
 * checkout's exact git state and the conversation's transcript. `nexus handoff` makes both. It imports only route.ts at
 * run time, so a browser can bundle it.
 */
import { queryOf } from "./route.ts";

/**
 * What a handoff start carries beside its brief. `git` names the checkout's state by object, whatever agent ran in it:
 * the commit `HEAD` is at, the tree of the index, and the tree of the working tree with its untracked files that are
 * not ignored. `conversation` is the agent's part, one shape per harness that can move, which today is Claude Code alone.
 */
export interface Handoff {
  /** The machine and the checkout's top folder the work comes from, which the thread shows and the first prompt names. */
  from: { host: string; path: string };
  git: { head: string; index: string; worktree: string };
  conversation: { harness: "claude-code" };
}

/** What a thread's detail says of its handoff. */
export interface HandoffView { from: Handoff["from"] }

/** A thread's handoff in a line, as the CLI and the dashboard show it. `waiting` until its seed is applied. */
export const handoffLine = ({ from }: HandoffView, waiting: boolean): string => waiting
  ? `waits for the checkout and the Claude Code session of ${from.host}:${from.path}, which \`nexus handoff\` there sends, so its session has not started`
  : `continues a Claude Code session from ${from.host}:${from.path}`;

/** The most a transcript may be. Those measured are 19 to 57 MB, and a pylon's disk is the only other bound. */
export const maxTranscriptBytes = 1 << 30;
/** The most one seed may send, transcript and pack together: what a pylon's default 10 GiB disk takes beside its checkout. */
export const maxSeedBytes = 4 * 2 ** 30;

/**
 * The folder under ~/.claude/projects that Claude Code keeps a directory's transcripts in: the absolute path with
 * every character outside A-Z, a-z and 0-9 turned into a dash.
 */
export const claudeProjectSlug = (cwd: string): string => cwd.replace(/[^A-Za-z0-9]/g, "-");

/** What a handoff does not carry, as the first prompt in the pylon, the command's output and its help say it. */
export const notCarried = "ignored files, anything outside the repository, stashes, other local branches, submodule working trees, the session's tool-results and subagents folders, and the machine's environment";

/** What the seed route's exit code is when what came down the pipe was not whole. Nothing in the pylon changed, and a rerun sends it again. */
export const badSeed = 65;

export const seedRoute =/^\/v1\/threads\/([^/]+)\/seed$/;
/**
 * The seed route, a WebSocket as the exec route is. The client sends `transcript` bytes of the conversation's
 * transcript, then a git pack of the handoff's objects, as binary messages, then the text `{"type":"eof"}`. The
 * server sends what the pylon printed as binary messages, then `{"type":"exit","code":n}`, 0 once the seed is applied
 * and the worker's launch may go.
 */
export const seedPath = (thread: string, transcript: number): string => `/v1/threads/${encodeURIComponent(thread)}/seed${queryOf([["transcript", String(transcript)]])}`;
