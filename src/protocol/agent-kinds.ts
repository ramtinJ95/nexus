/**
 * The kinds of session a pylon runs, as the wire contract and the control plane parse them, and the checks a Claude
 * Code session ID and typed text must pass. Each kind's definition is in harnesses.ts.
 */
import { z } from "zod";
import { harnessIdPattern } from "./harnesses.ts";

/** A Claude Code session ID as Nexus takes one: it names the session's transcript file and its launch directory. */
export const claudeSessionId = /^[A-Za-z0-9-]{1,200}$/;

/**
 * The longest prompt an open session starts with. One longer than `inlinePromptChars` goes to the session in a file it
 * is told to read (probe/guest/sessions.ts), so this bounds only what the control plane stores and sends the probe,
 * whose request body takes 1 MiB: even escaped to 6 bytes a character in JSON, this fits.
 */
export const maxOpenPromptChars = 131_072;

/** A harness ID by its pattern. Whether a definition has it is checked where the definitions are. */
export const harnessIdSchema = z.string().regex(harnessIdPattern, "expected a harness ID: lowercase letters, digits and hyphens, starting with a letter");

/**
 * Why `text` cannot be typed into Claude Code's prompt exactly as it is, for a person to act on, or null. A newline
 * types a line break and Enter submits, so the only control character the prompt takes as typed is `\n`. A tab is
 * swallowed, a carriage return would submit early, and an escape sequence would drive the terminal.
 */
export function claudeTextProblem(text: string): string | null {
  if (!text.isWellFormed()) return "the message holds an unpaired UTF-16 surrogate, which is not text";
  if (text.trim() === "") return "the message is blank, and Claude ignores a blank prompt";
  const control = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/.exec(text);
  if (control === null) return null;
  if (control[0] === "\t") return "the message holds a tab, which Claude's prompt swallows. Replace tabs with spaces";
  if (control[0] === "\r") return "the message holds a carriage return, which would submit it early. End lines with a newline alone";
  const code = control[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, "0");
  return `the message holds control character U+${code} at offset ${control.index}, which Claude's prompt cannot take as typed. Remove it`;
}
