/**
 * A handoff: a start that continues work begun on a person's own machine. Its thread starts at a commit the remote
 * has, and its worker waits, launching nothing, until the seed route has put the rest in the pylon: the checkout's
 * exact git state and the conversation's files. `nexus handoff` makes both. It imports only route.ts at run time, so a
 * browser can bundle it.
 */
import { queryOf } from "./route.ts";
import type { HarnessId } from "../protocol/harnesses.ts";

/**
 * What a handoff start carries beside its brief. `git` names the checkout's state by object, whatever agent ran in it:
 * the commit `HEAD` is at, the tree of the index, and the tree of the working tree with its untracked files that are
 * not ignored. `conversation` is the agent's part, absent when only the checkout moves and the worker starts fresh.
 */
export interface Handoff {
  /** The machine and the checkout's top folder the work comes from, which the thread shows and the first prompt names. */
  from: { host: string; path: string };
  git: { head: string; index: string; worktree: string };
  conversation?: HandoffConversation | undefined;
}

/**
 * The session that moves: its harness, its ID on the machine it ran on, and the path of each file its harness's
 * definition names, under the definition's store, in the definition's order.
 */
export interface HandoffConversation { harness: HarnessId; session: string; files: [{ path: string }, ...{ path: string }[]] }

/**
 * Whether `path` is absolute and normal: no segment is empty, `.` or `..`, so it names one folder one way. A handoff's
 * `from.path` is one, since the seed makes it a link to the pylon's checkout.
 */
export const isNormalPath = (path: string): boolean => /^(\/[^/]+)+$/.test(path) && path.split("/").every((segment) => segment !== "." && segment !== "..");

/** What a thread's detail says of its handoff: where it came from, and the git state it carried. */
export interface HandoffView { from: Handoff["from"]; git: Handoff["git"] }

/** A thread's handoff in a line, as the CLI and the dashboard show it. `waiting` until its seed is applied. */
export const handoffLine = ({ from }: HandoffView, waiting: boolean): string => waiting
  ? `waits for the checkout and the session of ${from.host}:${from.path}, which \`nexus handoff\` there sends, so its worker has not started`
  : `continues work handed off from ${from.host}:${from.path}`;

/** The most one file of a conversation may be. Claude Code transcripts measured are 19 to 57 MB, and a pylon's disk is the only other bound. */
export const maxFileBytes = 1 << 30;
/** The most one seed may send, files and pack together: what a pylon's default 10 GiB disk takes beside its checkout. */
export const maxSeedBytes = 4 * 2 ** 30;

/** A session's ID, which names a file of its conversation, so one with a slash or a dot would name a file elsewhere. It is the worker's session ID too, so it is one `send-worker` takes. */
export const sessionIdPattern = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;

/**
 * Whether each segment of a path is one a pattern of a definition's `conversation.files` takes for session `id`, one
 * test per segment of the pattern. `{id}` is the session's ID and `*` any run of characters within one segment. No
 * segment is empty, `.` or `..`, so a path that matches stays under its store.
 */
export function patternSegments(pattern: string, id: string): ((segment: string) => boolean)[] {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return pattern.split("/").map((segment) => {
    const shape = new RegExp(`^${segment.split("*").map((part) => part.split("{id}").map(escape).join(escape(id))).join("[^/\\x00-\\x1f]*")}$`);
    return (name) => name !== "" && name !== "." && name !== ".." && shape.test(name);
  });
}

/** Whether `path`, under a store, is a file `pattern` names for session `id`. */
export function matchesPattern(pattern: string, id: string, path: string): boolean {
  const tests = patternSegments(pattern, id);
  const segments = path.split("/");
  return segments.length === tests.length && segments.every((segment, i) => tests[i]!(segment));
}

/**
 * The folder under ~/.claude/projects that Claude Code keeps a directory's transcripts in: the absolute path with
 * every character outside A-Z, a-z and 0-9 turned into a dash.
 */
export const claudeProjectSlug = (cwd: string): string => cwd.replace(/[^A-Za-z0-9]/g, "-");

/** What a handoff does not carry, as the first prompt in the pylon, the command's output and its help say it. */
export const notCarried = "ignored files, anything outside the repository, stashes, other local branches, submodule working trees, the session's tool-results and subagents folders, and the machine's environment";

/** What the seed route's exit code is when what came down the pipe was not whole. Nothing in the pylon changed, and a rerun sends it again. */
export const badSeed = 65;
/** What the seed route's exit code is when the handoff itself cannot land in the pylon, as its output says, so a rerun of it is refused the same way. */
export const refusedSeed = 66;

export const seedRoute =/^\/v1\/threads\/([^/]+)\/seed$/;
/**
 * The seed route, a WebSocket as the exec route is. `files` is the bytes of each of the conversation's files, in the
 * handoff's order, and none for a handoff of the checkout alone. The client sends each file's bytes in turn, then a git
 * pack of the handoff's objects, as binary messages, then the text `{"type":"eof"}`. The server sends what the pylon
 * printed as binary messages, then `{"type":"exit","code":n}`, 0 once the seed is applied and the worker's launch may go.
 */
export const seedPath = (thread: string, files: readonly number[]): string =>
  `/v1/threads/${encodeURIComponent(thread)}/seed${queryOf([["files", files.length === 0 ? undefined : files.join(",")]])}`;
