/**
 * The kinds of session a pylon runs, as the wire contract and the control plane parse them, and the checks a Claude
 * Code session ID and typed text must pass. Each kind's definition is in harnesses.ts.
 */
import { z } from "zod";
import { digestPattern } from "./deploy.ts";
import { harnessIdPattern, harnesses, type HarnessDefinition } from "./harnesses.ts";
import { reservedAgentNames } from "./roles.ts";
import { secretHostPattern, secretNamePattern, signInFlows } from "./secret-grants.ts";

/** A Claude Code session ID as Nexus takes one: it names the session's transcript file and its launch directory. */
export const claudeSessionId = /^[A-Za-z0-9-]{1,200}$/;

/**
 * The longest prompt an open session starts with. One longer than `inlinePromptChars` goes to the session in a file it
 * is told to read (probe/guest/sessions.ts), so this bounds only what the control plane stores and sends the probe,
 * whose request body takes 1 MiB: even escaped to 6 bytes a character in JSON, this fits.
 */
export const maxOpenPromptChars = 131_072;

export const harnessIdSchema = z.string().regex(harnessIdPattern, "expected a harness ID: lowercase letters, digits and hyphens, starting with a letter");

const sha256 = z.string().regex(digestPattern, "expected a sha256 in lowercase hex");
const npmVersion = "an npm install in control.json names its version and its tarball's sha256, as only a built-in takes a pin of pins.json";
const envName = z.string().regex(secretNamePattern, "expected an environment variable's name");
/** A path a handoff writes in the pylon, under `folder`, which it cannot leave. */
const pathUnder = (folder: string) => z.string().min(1)
  .refine((path) => !path.startsWith("/"), `expected a path under ${folder}, not an absolute one`)
  .refine((path) => !path.split("/").includes(".."), `expected a path that stays under ${folder}, with no .. segment`);
const conversationFile = z.strictObject({
  path: pathUnder("the store").refine((path) => path.includes("{id}"), "expected {id} in the path, which the session's ID fills, so a handoff finds that session's file and no other"),
  snapshot: z.enum(["lines", "sqlite"], { error: "expected snapshot lines, for a file its agent appends lines to, or sqlite, for a SQLite database" }),
});

/**
 * A harness definition with data fields only, as control.json's `harnesses` gives one. What is code stays a built-in's:
 * a worker's terminal driver, a first prompt, whose receipt needs hooks, activity read from hooks, a Dockerfile recipe
 * and a pin. A sign-in that is no flow of signInFlows is a key in its grant's variable.
 */
const definitionSchema = z.strictObject({
  label: z.string().trim().min(1).max(36, "expected at most 36 characters, so the menu's default, New and the label, fits its 40"),
  menu: z.strictObject({ text: z.string().trim().min(1).max(40), place: z.int() }).optional(),
  activity: z.literal("herdr", { error: "only a built-in reads its activity from hooks, which are code" }).default("herdr"),
  signIn: z.strictObject({
    grants: z.array(z.strictObject({
      name: z.string().regex(secretNamePattern, "expected an environment variable's name"),
      hosts: z.array(z.string().max(253).regex(secretHostPattern, "expected a lower-case host name")).min(1),
    })).min(1),
    held: z.boolean(),
    login: z.enum(signInFlows, { error: `expected a sign-in flow, ${signInFlows.join(" or ")}. Without one, the first grant is a key in its variable` }).exactOptional(),
  }).nullable().default(null),
  session: z.strictObject({
    command: z.string().regex(/^[A-Za-z0-9._+-]+$/, "expected the name of an executable on PATH"),
    flags: z.array(z.string()).default([]),
    modelFlag: z.string().min(1).exactOptional(),
    sessionFlags: z.array(z.string().min(1)).min(1).exactOptional(),
    sessionLabel: z.string().min(1).exactOptional(),
    oneTerminal: z.boolean().default(false),
    prompt: z.literal(false, { error: "only a built-in takes a first prompt, as its receipt needs hooks, which are code" }).default(false),
    sessionEnv: envName.exactOptional(),
    markEnv: envName.refine((name) => name !== "AI_AGENT", "AI_AGENT cannot mark one agent: Claude Code and pi each set it to their own name, and Codex passes on the value of the agent that started it. Name a variable only this agent sets, as pi's PI_CODING_AGENT").exactOptional(),
  }, { error: "expected a session with the command it runs, as one with none would be the built-in shell" }),
  setup: z.strictObject({ files: z.tuple([], { error: "nexus setup sync runs on the person's machine, which never reads control.json, so a definition here syncs no files" }) }).default({ files: [] }),
  worker: z.strictObject({
    driver: z.literal("acp", { error: "a worker in control.json uses the acp driver, as the terminal driver is Claude Code's own code" }),
    argv: z.tuple([z.string().min(1)], z.string()),
  }).exactOptional(),
  shared: z.boolean().default(false),
  models: z.strictObject({ family: z.string().trim().min(1).max(40).exactOptional() }).exactOptional(),
  conversation: z.strictObject({
    store: z.strictObject({ path: pathUnder("the home"), env: envName.exactOptional() }),
    files: z.tuple([conversationFile], conversationFile),
  }).exactOptional(),
  install: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("npm"),
      package: z.string().regex(/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/, "expected an npm package name"),
      version: z.string({ error: npmVersion }).regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, "expected an exact version"),
      sha256: z.string({ error: npmVersion }).regex(digestPattern, "expected a sha256 in lowercase hex"),
    }),
    z.strictObject({
      kind: z.literal("archive"),
      url: z.url({ protocol: /^https$/, error: "expected an https URL" }),
      sha256,
      bin: z.string().regex(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$)).+$/, "expected a path inside the archive"),
    }),
    z.strictObject({ kind: z.literal("none") }),
  ], { error: "expected install.kind npm, archive or none. A recipe is a step of the repository's Dockerfile, so only a built-in has one" }),
}).superRefine(({ conversation, worker, session }, ctx) => {
  if (session.markEnv !== undefined && session.markEnv === session.sessionEnv) ctx.addIssue({ code: "custom", path: ["session", "markEnv"], message: "expected a variable other than session.sessionEnv. The mark says this agent runs a command that does not name its session, so it is a variable the agent sets in every command it runs, as pi's PI_CODING_AGENT" });
  if (conversation === undefined) return;
  if (worker === undefined) ctx.addIssue({ code: "custom", path: ["conversation"], message: "a conversation is carried for a thread's worker to continue, so a definition with one names a worker too" });
  if (session.sessionEnv === undefined) ctx.addIssue({ code: "custom", path: ["session", "sessionEnv"], message: "a definition with a conversation names session.sessionEnv, the variable that holds the session's ID in the commands its agent runs, so a handoff knows which conversation to carry" });
}).transform(({ menu, ...definition }): HarnessDefinition => ({ ...definition, menu: menu ?? { text: `New ${definition.label}`, place: Number.MAX_SAFE_INTEGER } }));

/** control.json's `harnesses`, each by its ID, which no built-in has. */
export const harnessDefinitionsSchema = z.record(harnessIdSchema, definitionSchema).superRefine((added, ctx) => {
  for (const id of Object.keys(added)) if (Object.hasOwn(harnesses, id)) ctx.addIssue({ code: "custom", path: [id], message: `${id} is a built-in harness, which control.json cannot define again` });
  // A mark that another agent's variable shares says nothing of which agent runs a command.
  const all = Object.entries<HarnessDefinition>({ ...harnesses, ...added });
  for (const [id, { session }] of Object.entries(added)) {
    const mark = session?.markEnv;
    if (mark === undefined) continue;
    for (const [other, { session: theirs }] of all) {
      const field = other === id ? undefined : theirs?.markEnv === mark ? "markEnv" : theirs?.sessionEnv === mark ? "sessionEnv" : undefined;
      if (field !== undefined) ctx.addIssue({ code: "custom", path: [id, "session", "markEnv"], message: `${mark} is ${other}'s session.${field} too, so a command that sees it cannot tell ${id} from ${other}. Name a variable only this agent sets` });
    }
  }
  // A seat's agent and a start's agent take these two words, so no harness can be named either.
  for (const id of reservedAgentNames) if (Object.hasOwn(added, id)) ctx.addIssue({ code: "custom", path: [id], message: `${id} names the Nexus agent or the builder seat's agent wherever an agent is named, so no harness can be named ${id}` });
});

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
