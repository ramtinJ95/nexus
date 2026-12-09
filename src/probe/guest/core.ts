/**
 * Herdr Core's API inside a pylon, one guest exec as `user` per call: a JSON-RPC request piped through
 * `herdr-core connect` to the core the pylon's boot started. Every Core command, a read included, starts a core when
 * none runs (spikes/herdr-core/README.md, core-autostart), so the exec first checks that one runs and exits
 * `noCoreExit` without one, or `coreLostExit` when the programs of a core that crashed still run without it. A read
 * therefore never starts a core.
 */
import { z } from "zod";
import type { Guest } from "../../backends/backend.ts";
import { nonEmpty, parse, parseJson } from "../../foundation/parse.ts";
import { callTimeoutMs, coreHeld, coreRunning, execOutputMaxBytes } from "../../guest-contract.ts";
import { home } from "../../../images/pylon/nexus-contract.ts";

export const noCoreExit = 69;
export const coreLostExit = 70;
/** How much of a terminal's screen a read keeps, and of each of its arguments a terminal keeps. */
export const screenChars = 8192;
const argChars = 256;

/**
 * Keeps only what Nexus reads of each terminal in the reply. A terminal comes with its whole screen, and its arguments
 * hold a prompted launch's prompt, twice with its foreground's, so a list of a few could pass the guest's exec output
 * cap. No argument Nexus reads, a session ID, a model or a program's name, comes near `argChars`. Runs in jq (~5 ms)
 * rather than spawning Node inside the guest on every Core call.
 */
const slimReply = [
  `def cut: if type == "array" then map(if type == "string" then .[0:${argChars}] else . end) else . end;`,
  `def slim: {`,
  `  address, name, state, labels, argv: (.argv | cut), cwd, parent, keep, pid,`,
  `  foreground: (if .foreground then { argv: (.foreground.argv | cut), cwd: .foreground.cwd, name: .foreground.name } else .foreground end),`,
  `  status: (if .status then ({ state: .status.state } + (if .status | has("app") then { app: .status.app } else {} end)) else .status end)`,
  `} + (if has("exit_code") then { exit_code } else {} end);`,
  `. as $raw`,
  `| (sub("[ \\t\\r\\n]+$"; "") | split("\\n")) as $lines`,
  `| ([range($lines | length) | select($lines[.] | startswith("{"))] | last // -1) as $at`,
  `| if $at < 0 then $raw`,
  `  else`,
  `    (try ($lines[$at] | fromjson) catch null) as $reply`,
  `    | if ($reply | type) != "object" then $raw`,
  `      else`,
  `        ($reply`,
  `        | if (.result | type) == "object" then`,
  `            if (.result.terminals | type) == "array" then`,
  `              .result.terminals |= map(slim)`,
  `            elif ((.result.address | type) == "string") and (.result | has("screen")) then`,
  `              .result |= slim`,
  `            elif (.result.text | type) == "string" then`,
  `              .result.text |= (sub("[ \\t\\r\\n]+$"; "") | if length > ${screenChars} then .[-${screenChars}:] else . end)`,
  `            else . end`,
  `          else . end) as $out`,
  `        | (($lines[0:$at] + [$out | tojson]) | join("\\n")) + "\\n"`,
  `      end`,
  `  end`,
].join("\n");

/** `$1` is the request and `$2` slimReply. */
export const coreCall = `${coreRunning} || { ${coreHeld} && exit ${coreLostExit}; exit ${noCoreExit}; }; printf '%s\\n' "$1" | herdr-core connect | exec jq -Rsj "$2"`;

/**
 * A Core error. `kind` is Core's, such as `not_found`, `name_taken`, `blocked`, `unavailable`, `finished` or `live`;
 * or `no_core` when no core runs; or `core_lost` when none runs but the programs of one that crashed do, so what
 * runs is unknown until a core takes them back.
 */
export class CoreError extends Error {
  readonly kind: string;
  constructor(kind: string, message: string) {
    super(message);
    this.kind = kind;
  }
}

const terminalSchema = z.object({
  address: nonEmpty,
  name: z.string().nullish().transform((name) => name ?? null),
  state: z.enum(["live", "finished"]),
  labels: z.record(z.string(), z.string()),
  argv: z.array(z.string()),
  cwd: z.string(),
  /** The terminal that started it, which it belongs to, such as a shepherdr reviewer's Claude. */
  parent: z.string().nullish().transform((parent) => parent ?? null),
  /** Core gives it a shell in place of a program it loses, at a core restart or a death by a signal it did not send. */
  keep: z.boolean().nullish().transform((keep) => keep === true),
  /** Its program's process, which a live terminal lacks only while Core gives it a shell in place of a program it lost. */
  pid: z.number().nullish().transform((pid) => pid ?? null),
  /** What its program runs now: the process group that holds its terminal. */
  foreground: z.object({ argv: z.array(z.string()), cwd: z.string(), name: z.string() }).nullish().transform((f) => f ?? null),
  /** The program's own word for what it does, from its OSC 7501 reports, or null if it never said or has exited. */
  status: z.object({ state: z.string(), app: z.string().nullish() }).nullish().transform((s) => s ?? null),
  exit_code: z.number().nullish(),
});
export type Terminal = z.infer<typeof terminalSchema>;

const results = {
  "terminal.list": z.object({ terminals: z.array(terminalSchema) }),
  "terminal.get": terminalSchema,
  "terminal.run": terminalSchema,
  "terminal.read": z.object({ text: z.string() }),
  /** `status` is the program's word when the text went in. */
  "terminal.send": z.object({ status: z.string().nullish(), turn: z.number() }),
  "terminal.keys": z.object({}),
  "terminal.kill": terminalSchema,
  "terminal.rm": z.object({ removed: nonEmpty }),
  /** `reason` is `status` when it stopped working, `exit` when its program ended, and `timeout` at a check-in. */
  "terminal.wait": z.object({ ended: z.boolean(), reason: z.string(), status: z.string().nullish(), exit_code: z.number().nullish() }),
} satisfies Record<string, z.ZodType>;

/** The parameters Nexus passes each method. A terminal is its address, or its name. */
interface Params {
  "terminal.list": { all?: true };
  "terminal.get": { terminal: string };
  "terminal.run": { argv: readonly string[]; cwd: string; labels: Readonly<Record<string, string>>; no_parent: true; name?: string; keep?: true };
  "terminal.read": { terminal: string };
  "terminal.send": { terminal: string; text: string };
  "terminal.keys": { terminal: string; keys: readonly string[] };
  "terminal.kill": { terminal: string };
  "terminal.rm": { terminal: string };
  "terminal.wait": { terminal: string; timeout: number };
}
export type CoreMethod = keyof typeof results;

const replySchema = z.object({
  id: z.literal(1),
  result: z.unknown().optional(),
  error: z.object({ message: nonEmpty, data: z.object({ kind: nonEmpty }).nullish() }).optional(),
});

/** A short command over the guest's direct path when it has one, and through `exec` in `cwd` otherwise. */
export const quickExec = (guest: Guest, argv: readonly string[], timeoutMs: number, cwd: string = home) =>
  guest.directExec !== undefined ? guest.directExec(argv, { timeoutMs }) : guest.exec(argv, { cwd, timeoutMs });

/** One API call. `connect` exits 0 on an error reply too, so the reply decides. */
export async function core<M extends CoreMethod>(guest: Guest, method: M, params: Params[M], timeoutMs = callTimeoutMs): Promise<z.infer<(typeof results)[M]>> {
  const request = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  const argv = ["sh", "-c", coreCall, "core", request, slimReply];
  const { exitCode, output, truncated } = guest.directExec !== undefined && timeoutMs <= 60_000
    ? await guest.directExec(argv, { timeoutMs }).catch((err: unknown) => {
      if (err instanceof Error && /timed out after \d+ ms/.test(err.message)) return { exitCode: null, output: "", truncated: false };
      throw err;
    })
    : await guest.exec(argv, { cwd: home, timeoutMs });
  if (exitCode === null) throw new Error(`${method} did not finish within ${timeoutMs} ms`);
  if (exitCode === noCoreExit) throw new CoreError("no_core", `${method}: no Herdr Core runs`);
  if (exitCode === coreLostExit) throw new CoreError("core_lost", `${method}: no Herdr Core runs, but the programs of one that crashed still do`);
  if (truncated) throw new Error(`${method}'s reply passed the guest's ${execOutputMaxBytes}-byte output limit`);
  const line = output.trimEnd().split("\n").findLast((l) => l.startsWith("{"));
  if (line === undefined) throw new Error(`${method} exited ${exitCode} without a JSON reply: ${output.slice(-500)}`);
  const reply = parseJson(replySchema, line, `${method} reply`);
  if (reply.error !== undefined) throw new CoreError(reply.error.data?.kind ?? "unknown", `${method}: ${reply.error.message}`);
  if (exitCode !== 0) throw new Error(`${method} exited ${exitCode}: ${output.slice(-500)}`);
  return parse<unknown>(results[method], reply.result, `${method} result`) as z.infer<(typeof results)[M]>;
}

/** For a read that answers `value` when no core runs, and rejects on any other failure. */
export function noCore<T>(value: T): (err: unknown) => T {
  return (err) => {
    if (err instanceof CoreError && err.kind === "no_core") return value;
    throw err;
  };
}
