/**
 * The brief a start or an item add sends: its text fields from flags, files or stdin, checked by the API's own rules
 * before it is sent. Apart from command.ts, since those rules load zod and the contract's parsers, which only these two
 * commands need.
 */
import type { Readable } from "node:stream";
import type { ParseArgsOptionsConfig } from "node:util";
import type { z } from "zod";
import { brokenRule, defaultAgent, startFields } from "../contract/threads-parse.ts";
import type { itemSchema } from "../contract/projects-parse.ts";
import { UsageError } from "./errors.ts";
import { resourceOptions, resourcesOf, str, textFrom, type Values } from "./command.ts";

/**
 * The fields left out have flags of their own: --cpus, --memory and --disk give `resources`, --after a list, and
 * start's --request-id and --plan `requestId` and `planning`. `handoff` is what `nexus handoff` reads from a checkout.
 */
const textFields = Object.keys(startFields.shape).filter((field) => !["resources", "after", "requestId", "planning", "handoff"].includes(field));
/** A brief's message or Claude prompt may come from a file or stdin, as --message-file and --claude-file. */
const fileFields = ["message", "claude"] as const;
export const briefOptions = {
  ...Object.fromEntries(textFields.map((field) => [field, { type: "string" }])), ...Object.fromEntries(fileFields.map((field) => [`${field}-file`, { type: "string" }])),
  ...resourceOptions, after: { type: "string" }, agent: { type: "string" },
} as const satisfies ParseArgsOptionsConfig;
const flagOf = (field: string) => `--${field === "planning" ? "plan" : field}`;

/**
 * `project` is --project, or what `projectOf` made of this checkout. A message with no --agent and no --claude names the
 * builder seat's agent where `seated` says the brief starts a builder of its own.
 */
export async function briefOf(v: Values, project: string, rules: Parameters<typeof brokenRule>[0], stdin: Readable, seated: boolean): Promise<z.input<typeof itemSchema> & { requestId?: string; planning?: true }> {
  const files = fileFields.flatMap((field) => {
    const path = str(v, `${field}-file`);
    if (path !== undefined && v[field] !== undefined) throw new UsageError(`--${field} and --${field}-file cannot be used together`);
    return path === undefined ? [] : [{ field, path }];
  });
  // The rules see a file's text as given before any is read, so a refused brief never waits on stdin.
  v = { ...v, ...Object.fromEntries(files.map(({ field }) => [field, "-"])) };
  const after = str(v, "after")?.split(",").map((id) => id.trim()).filter((id) => id !== "");
  if (after?.length === 0) throw new UsageError("--after needs a thread");
  const resources = resourcesOf(v);
  const requestId = str(v, "request-id");
  const agent = str(v, "agent") ?? (seated && v.message !== undefined && v.claude === undefined ? defaultAgent : undefined);
  const body = {
    ...Object.fromEntries(textFields.flatMap((field) => v[field] === undefined ? [] : [[field, v[field]]])), project,
    ...resources === undefined ? {} : { resources }, ...after === undefined ? {} : { after },
    ...requestId === undefined ? {} : { requestId }, ...v.plan === true ? { planning: true as const } : {}, ...agent === undefined ? {} : { agent },
  };
  const broken = brokenRule(rules, body, (field) => files.some((file) => file.field === field) ? `--${field}-file` : flagOf(field));
  if (broken !== undefined) throw new UsageError(broken);
  for (const { field, path } of files) (body as Record<string, unknown>)[field] = await textFrom(path, `--${field}-file`, stdin);
  return body;
}
