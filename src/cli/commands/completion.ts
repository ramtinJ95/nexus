import type { Command } from "../command.ts";
import { UsageError } from "../errors.ts";
import { completionScript, shells } from "../completion.ts";

/** `registry` loads the commands the script completes, this one among them. */
export const completionCommands = (registry: () => Promise<Readonly<Record<string, Command>>>): Readonly<Record<string, Command>> => ({
  completion: {
    help: ["  nexus completion zsh|bash|fish               a script that completes this CLI's commands, flags, threads and projects"],
    args: [1, 1],
    async run(_api, [shell]) {
      if (!shells.includes(shell as never)) throw new UsageError(`completion takes ${shells.join(", ")}, got ${shell}`);
      const script = completionScript(shell as (typeof shells)[number], await registry());
      return { json: { shell, script }, text: script.trimEnd() };
    },
  },
});
