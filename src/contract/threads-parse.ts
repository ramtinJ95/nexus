/** These schemas need zod, so they stay out of threads.ts, which a browser can bundle. */
import { z } from "zod";
import { maxPromptChars } from "../protocol/commands.ts";
import { harnessIdSchema } from "../protocol/agent-kinds.ts";
import { fullCommit } from "../protocol/deploy.ts";
import { defaultAgent } from "../protocol/roles.ts";
export { defaultAgent };
import { isNormalPath, sessionIdPattern, type Handoff } from "./handoff.ts";
import type { HandbackRequest, HandbackSnapshot } from "./handback.ts";
import { titleOf } from "./thread-title.ts";

/** A branch name as git's check-ref-format takes one. None starts with a dash, so none reads as an option. */
const isBranchName = (name: string) => name.length <= 255 && name !== "@" && !/^[-./]|[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{|\/\/|\/\.|\.lock(?:\/|$)|[/.]$/.test(name);

const objectId = z.string().regex(fullCommit, "expected a full git object ID, 40 hex digits");
/**
 * A handoff as a start carries it (contract/handoff.ts). The host and path are only shown and named in the first
 * prompt. The object IDs are what the seed's git commands are given in the pylon.
 */
export const handoffSchema = z.strictObject({
  from: z.strictObject({
    host: z.string().regex(/^[A-Za-z0-9._-]{1,255}$/, "expected a host name"),
    path: z.string().max(4096).regex(/^\/[^\x00-\x1f\x7f]*$/, "expected an absolute path").refine(isNormalPath, "expected a normal path below /, with no empty, . or .. folder"),
  }),
  git: z.strictObject({ head: objectId, index: objectId, worktree: objectId }),
  conversation: z.strictObject({
    harness: harnessIdSchema,
    session: z.string().regex(sessionIdPattern, "expected a session ID: a letter or digit, then up to 63 letters, digits or dashes"),
    files: z.tuple([z.strictObject({ path: z.string().max(4096) })], z.strictObject({ path: z.string().max(4096) })),
  }).optional(),
}) satisfies z.ZodType<Handoff>;

/** A handback's step (contract/handback.ts). An end names the checkout the work landed in, as a handoff names the one it came from. */
export const handbackSchema = z.discriminatedUnion("phase", [
  z.strictObject({ phase: z.literal("begin"), fence: z.string().min(1).max(64).exactOptional() }),
  z.strictObject({ phase: z.literal("cancel"), fence: z.string().min(1).max(64).exactOptional() }),
  z.strictObject({ phase: z.literal("end"), to: handoffSchema.shape.from, fence: z.string().min(1).max(64) }),
]) satisfies z.ZodType<HandbackRequest>;

/** The line a handback's snapshot prints in the pylon (contract/handback.ts), which the CLI's git commands are given. */
export const handbackSnapshotSchema = z.strictObject({
  path: z.string().regex(/^\/[^\x00]*$/, "expected an absolute path"),
  branch: z.string().refine(isBranchName, "expected a branch name"),
  git: handoffSchema.shape.git,
  dropped: z.array(z.string()),
  scratch: z.string().regex(/^\/tmp\/nexus-handback-[^/]+\/x\.git$/, "expected the snapshot's repository under /tmp"),
  conversation: z.strictObject({
    file: z.string().regex(/^\/[^\x00]*$/, "expected an absolute path"),
    bytes: z.int().positive(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/, "expected a SHA-256 in hex"),
  }).nullable(),
}) satisfies z.ZodType<HandbackSnapshot>;

export const resourcesSchema = z.strictObject({ cpus: z.int().positive(), memoryGiB: z.int().positive(), diskGiB: z.int().positive() });

interface Brief {
  title?: string | undefined; message?: string | null | undefined; claude?: string | undefined; agent?: string | undefined; model?: string | undefined; after?: readonly string[] | undefined; planning?: true | undefined;
  handoff?: Handoff | undefined; branch?: string | undefined; commit?: string | undefined;
}
/** `name` gives a field as the caller knows it: the API's field, or the CLI's flag. */
interface BriefRule { broken(b: Brief): boolean; message(name: (field: keyof Brief) => string, b: Brief): string }

const workerRules: readonly BriefRule[] = [
  { broken: (b) => b.model !== undefined && b.claude === undefined && b.agent === undefined, message: (name) => `${name("model")} requires ${name("claude")} or ${name("agent")}` },
  { broken: (b) => b.message != null && b.claude !== undefined, message: (name) => `${name("message")} is for a Nexus agent thread. A Claude worker's first prompt is its ${name("claude")}` },
];
const agentRule: BriefRule = { broken: (b) => b.agent !== undefined && (b.claude !== undefined || b.message == null), message: (name) => `${name("agent")} starts that agent's worker with ${name("message")} as its first prompt, so it takes ${name("message")} and no ${name("claude")}` };
export const startRules: readonly BriefRule[] = [
  agentRule,
  { broken: (b) => b.agent !== undefined && b.planning === true, message: (name) => `${name("agent")} starts that agent's worker, and ${name("planning")} a Nexus agent thread, so a start takes one of them` },
  ...workerRules,
  { broken: (b) => b.planning === true && (b.claude !== undefined || b.after !== undefined), message: (name) => `${name("planning")} starts a Nexus agent thread now, so it takes neither ${name("claude")} nor ${name("after")}` },
  { broken: (b) => b.title === undefined && b.message == null && b.claude === undefined, message: (name) => `start needs ${name("title")}, ${name("message")} or ${name("claude")}` },
  {
    broken: (b) => b.handoff !== undefined && ((b.agent === undefined && b.claude === undefined) || b.after !== undefined),
    message: (name) => `${name("handoff")} starts a worker on the work, so it needs ${name("agent")} with the ${name("message")} the worker gets first, or ${name("claude")} for a Claude Code worker, and takes no ${name("after")}`,
  },
  // The seed runs git in the pylon with both, where a short ID or a ref may have moved and a name may read as an option.
  {
    broken: (b) => b.handoff !== undefined && !(b.commit !== undefined && fullCommit.test(b.commit) && b.branch !== undefined && isBranchName(b.branch)),
    message: (name) => `${name("handoff")} needs ${name("branch")}, the checkout's branch by its git name, and ${name("commit")}, the full ID of the commit the pylon clones at`,
  },
];
export const itemRules: readonly BriefRule[] = [
  agentRule,
  ...workerRules,
  { broken: (b) => b.message == null && b.claude === undefined, message: (name) => `an item needs a brief: ${name("message")} for a Nexus agent thread, or ${name("claude")} for a Claude worker` },
];
export const brokenRule = (rules: readonly BriefRule[], b: Brief, name = (field: keyof Brief): string => field) => rules.find((rule) => rule.broken(b))?.message(name, b);
/** A parsed start's fields as its caller's brief gave them: a named agent's first prompt is its message. */
export const briefOfRequest = <R extends Brief>(request: R, message: string | null): Brief => {
  if (request.agent === undefined) return { ...request, message };
  const { claude, ...worker } = request;
  return { ...worker, message: claude };
};

/**
 * Without a title, it takes its brief's first line, which the rules make sure it has, in
 * the title's place among the fields: a start's request ID is stored with a hash of them, which a repeat must match
 * whether or not its caller sent the title, as callers before the server's default did.
 */
export const briefSchema = <S extends z.ZodObject & z.ZodType<Brief>>(fields: S, rules: readonly BriefRule[]) => fields
  .superRefine((b, ctx) => {
    const broken = brokenRule(rules, b);
    if (broken !== undefined) ctx.addIssue({ code: "custom", message: broken });
  })
  .transform((b: z.output<S>): z.output<S> & { title: string } => {
    if (b.title !== undefined) return b as z.output<S> & { title: string };
    const title = titleOf(b.message ?? b.claude!);
    return Object.fromEntries(Object.keys(fields.shape).flatMap((key): [string, unknown][] => key === "title" ? [[key, title]] : key in b ? [[key, b[key as keyof typeof b]]] : [])) as z.output<S> & { title: string };
  });

export const startFields = z.strictObject({
  model: z.string().trim().min(1).max(200).optional(),
  claude: z.string().trim().min(1).max(maxPromptChars).refine((prompt) => !prompt.includes("\0"), "a worker prompt cannot hold a NUL character, which no command-line argument can").optional(),
  project: z.string().min(1),
  title: z.string().min(1).optional(),
  node: z.string().min(1).optional(),
  branch: z.string().min(1).optional(),
  /**
   * Until the control plane mirrors repos, the caller may pin a commit. The default is the branch tip at clone time.
   * A scratch project has none to pin.
   */
  commit: z.string().min(1).optional(),
  /** The thread's size where it differs from its project's. Its pylon boots this size on every wake. */
  resources: resourcesSchema.partial().optional(),
  /** Queue the thread to start once each of these threads' pull requests has merged. */
  after: z.array(z.string().min(1)).min(1).max(32).optional(),
  /** A Nexus agent thread's first message, sent as the person's once it starts, or the first prompt of `agent`'s worker. */
  message: z.string().min(1).optional(),
  /** Minted by the client per start, such as start:<uuid>. A retry with the same ID and body is the same start. */
  requestId: z.string().min(1).max(200).optional(),
  /** A Nexus agent thread that plans: its proposals become questions for the person. */
  planning: z.literal(true).optional(),
  /**
   * Continues work begun elsewhere: the thread's worker launches only once the seed route has given the pylon
   * the checkout's state and the conversation's transcript, and `claude` is the message it then gets first.
   */
  handoff: handoffSchema.optional(),
});
/** Why `text` cannot be a worker's first prompt, or null. */
export const promptProblem = (text: string): string | null => {
  const parsed = startFields.shape.claude.unwrap().safeParse(text);
  return parsed.success ? null : parsed.error.issues.map((issue) => issue.message).join("; ");
};
/**
 * `agent` is the harness of the thread's worker, one whose definition names a driver, and the worker's first prompt is
 * the message, which the thread starter takes as `claude`, so it is checked as `claude` is. `default` keeps the
 * message until the builder seat says whose it is. A start without `agent` is a Nexus agent thread or a Claude worker,
 * as `claude` says.
 */
export const withAgent = <B extends Brief & { message?: string | undefined }>(b: B, ctx: z.RefinementCtx): B | (Omit<B, "message" | "claude"> & { message?: undefined; claude: string }) => {
  if (b.agent === undefined || b.agent === defaultAgent) return b;
  const { message, claude: _, ...worker } = b;
  const claude = startFields.shape.claude.unwrap().safeParse(message);
  if (claude.success) return { ...worker, claude: claude.data };
  for (const issue of claude.error.issues) ctx.addIssue({ code: "custom", path: ["message"], message: issue.message });
  return z.NEVER;
};
export const agentField = { agent: harnessIdSchema.optional() };
export const startSchema = briefSchema(startFields.extend(agentField), startRules).transform(withAgent);

export const seenSchema = z.strictObject({ lastReplyAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().optional() });
// Agent activity comes from the harness.
export const activitySchema = z.strictObject({ kind: z.literal("human") });
export const messageSchema = z.strictObject({
  text: z.string().min(1),
  /** Minted by the client per message, such as msg:<uuid>. A retry with the same ID is the same message. */
  requestId: z.string().min(1),
  /** followUp waits for the current run. steer joins it after its current tool round. */
  mode: z.enum(["followUp", "steer"]).default("followUp"),
});
