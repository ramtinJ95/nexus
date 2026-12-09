/**
 * A thread worker's conversation as a model that only grows: a later entry never changes an earlier one, so a tool
 * call and its result are two entries that a renderer pairs by the call's ID. The control plane parses a Claude Code
 * transcript into these entries in src/control/claude-transcript.ts. It imports nothing at run time.
 */
import type { Tokens } from "./usage.ts";
import type { HarnessId } from "../protocol/harnesses.ts";

/**
 * Who a prompt came from: the person, a slash command, or something else, such as a plugin. A finished background
 * task is a `task` entry and a `!` shell command a `tool` entry, not prompts.
 */
export type PromptSource = "person" | "command" | "other";

export type WorkerEntry =
  | { kind: "prompt"; at: number; text: string; from: PromptSource; images?: TranscriptImage[] }
  | { kind: "reply"; at: number; text: string }
  /** `input` is the call's arguments, each string cut to its limit. */
  | { kind: "tool"; at: number; id: string; name: string; input: Record<string, unknown> }
  | { kind: "result"; at: number; toolUseId: string; output: string; isError: boolean; images?: TranscriptImage[] }
  /**
   * A background subagent or shell finished, as Claude's `<task-notification>` says. `toolUseId` is the call that
   * started it. `result` is a subagent's final answer, which a shell's notification does not carry.
   */
  | { kind: "task"; at: number; toolUseId: string | null; status: string; summary: string; result: string | null }
  /** A prompt typed while Claude was busy joins its queue, and leaves it when Claude takes it. `text` is null when the record names none. */
  | { kind: "queue"; at: number; op: string; text: string | null }
  /** Such as an interrupted turn, a model error or a compaction. `usageLimit` marks the error a usage limit stopped the turn with, and when the limit resets, if Claude Code said. */
  | { kind: "notice"; at: number; tone: "info" | "error"; text: string; usageLimit?: UsageLimit }
  | { kind: "turn"; at: number; durationMs: number }
  /** The tokens one prompt took, as an agent's answer to it counts them. */
  | ({ kind: "usage"; at: number } & Tokens)
  /**
   * Claude opened a pull request. Claude Code writes the record again each time it saves the session's metadata, so
   * one pull request gives many entries, which a client shows once. `repository` is the project's GitHub repository
   * and `url` the pull request `number` of it there, since the guest writes the record.
   */
  | { kind: "pull-request"; at: number; number: number; url: string; repository: string }
  /** A record the parser does not know, kept visible. `summary` is a short, cut rendering of it. */
  | { kind: "record"; at: number | null; type: string; summary: string };

/** Where an image block's bytes are: the transcript record that holds it, by byte offset, length and SHA-256, and its place among that record's image blocks. */
export interface TranscriptImage { offset: number; bytes: number; sha256: string; index: number }

/** `resetsAt` is in Unix milliseconds, null when Claude Code did not say. */
interface UsageLimit { resetsAt: number | null }

/** What `GET /v1/threads/<id>/conversation` answers for a Claude worker thread. */
export interface WorkerConversation {
  kind: "worker";
  /** The worker's harness. Absent when omitted by an older control plane, where it is Claude Code. */
  harness?: HarnessId;
  /** The worker's Claude Code session, null until its launch names one. */
  session: string | null;
  /** The newest entries, at most maxEntries. */
  entries: readonly WorkerEntry[];
  /** How many older entries were dropped to keep within maxEntries. */
  dropped: number;
  /** When the transcript was last read from the pylon, or null if never. A paused pylon shows what that read saw. */
  readAt: number | null;
  /** Whether a turn of the worker's session runs, from its session events. */
  working: boolean;
  /** The thread's usage-limit stop, as its `usageLimit` says. */
  usageLimit: { stoppedAt: number; resetsAt: number | null } | null;
}

/**
 * The most one read takes from the file. A record longer than this is skipped, and a `record` entry says so. A Read of
 * an image records its base64 twice, so its record is about 2.7 times the image, and one of up to about 1.4 MiB fits.
 */
export const maxRecordBytes = 4 << 20;
