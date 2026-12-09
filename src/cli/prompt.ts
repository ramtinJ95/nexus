/**
 * Interactive terminal prompt and piped-secret helpers. Loaded lazily via dynamic `import()` at interactive call sites
 * so non-interactive commands never load `node:readline` or `node:stream/consumers` at startup.
 */
import { createInterface } from "node:readline";
import { buffer } from "node:stream/consumers";
import type { Readable, Writable } from "node:stream";
import { CliError, UsageError } from "./errors.ts";

/** Where the person confirms what a command does for them: its stdin, and the stderr it asks on. */
export interface Terminal { input: Readable & { readonly isTTY?: boolean }; output: Writable & { readonly isTTY?: boolean } }

/**
 * An agent on the person's Mac calls as the same tailnet node, so the terminal is what tells the person apart: with
 * no terminal the command refuses, with `refusal`.
 */
export function needsTerminal(terminal: Terminal, refusal: string): void {
  if (terminal.input.isTTY !== true || terminal.output.isTTY !== true) throw new CliError("invalid", refusal);
}

export async function readLine(terminal: Terminal, prompt: string): Promise<string | null> {
  terminal.output.write(prompt);
  const lines = createInterface({ input: terminal.input, terminal: false });
  const answer = await new Promise<string | null>((resolve) => {
    lines.once("line", resolve);
    lines.once("close", () => resolve(null));
  });
  lines.close();
  return answer;
}

/** Reads a trimmed secret from piped stdin, refusing a TTY so a terminal never echoes it. */
export async function readPipedSecret(stdin: Readable & { readonly isTTY?: boolean }, command: string, what: string, example = command): Promise<string> {
  if (stdin.isTTY === true) throw new UsageError(`${command} reads the ${what} from stdin, so a terminal never shows it. Pipe it in, such as: pbpaste | ${example}`);
  const value = (await buffer(stdin)).toString("utf8").trim();
  if (value === "") throw new UsageError(`${command} read no ${what} from stdin`);
  return value;
}

/** Whether the person typed yes after `prompt`. A closed stdin is a no. */
export async function typedYes(terminal: Terminal, prompt: string): Promise<boolean> {
  return (await readLine(terminal, prompt))?.trim() === "yes";
}
