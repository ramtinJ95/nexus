/**
 * The models Nexus picks for itself: the control plane when it starts a worker or a reviewer, the probe when it seeds a
 * guest's Claude settings, and the deployer when it writes a new control.json. deploy/control.example.json repeats the
 * harness model, because JSON cannot import it; main.test.ts holds the two the same.
 */

/** The Claude model a Claude worker runs when its request names none. */
export const defaultClaudeModel = "claude-opus-5-5";

/** The harness model a new control.json names. */
export const defaultHarnessModel = { provider: "openai", modelId: "gpt-6.3-astra" } as const;

/**
 * The entry of `denied` that denies `model`, if any. A model is denied when its ID, with or without a leading
 * `claude-`, starts with an entry that is followed by the ID's end, `-` or `[`, in any case, so `fable` denies `fable`,
 * `Fable[1m]` and `claude-fable-5-2`, and not `fabled`. The seed in src/probe/guest/launchers.ts applies the same rule
 * in the pylon.
 */
export function deniedEntry(denied: readonly string[], model: string): string | undefined {
  return denied.find((entry) => new RegExp(`^(?:claude-)?${entry.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[-[])`, "i").test(model.trim()));
}

/** The `deniedModels` of the Claude Code managed settings an install's images hold, and the file that names them. */
export interface ClaudeModelPolicy { file: string; deniedModels: readonly string[] }
