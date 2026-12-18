/** It imports only route.ts at run time, so a browser can bundle it. */
import type { z } from "zod";
import type { ConversationView, Submission } from "@earendil-works/pi-durable";
import type { NodeName, Person, ProjectId, PylonId, TemplateId, ThreadId } from "../foundation/ids.ts";
import type { HarnessId } from "../protocol/harnesses.ts";
import type { GuestNotAnswering, TerminalStatus } from "../protocol/observations.ts";
import type { BootInputs } from "../protocol/spawn.ts";
import type { Attention, BootHold } from "./attention.ts";
import type { HandoffView } from "./handoff.ts";
import type { JudgmentView } from "./judgment.ts";
import type { Preview } from "./pylon.ts";
import type { Question, ReviewView } from "./reviews.ts";
import type { UsageTotals } from "./usage.ts";
import type { WorkerConversation } from "./worker-entry.ts";
import type { activitySchema, messageSchema, seenSchema, startSchema } from "./threads-parse.ts";
import { pylonWaitMs, queryOf, route, type QueryCodec } from "./route.ts";

/**
 * What a client may branch on in a refusal, beside its message, which is for a person to read, and whether the
 * refusal ends by itself, so the same request asked again later can succeed.
 */
export type RefusalCode =
  /** The request needs the pylon running before it runs. */
  | "not-running"
  /** A Claude worker has no session yet, or is not ready to take a message. */
  | "not-ready"
  /** A Claude session's terminal stopped running it before the message was typed. */
  | "moved"
  /** A turn the control plane refuses while a deploy drains it. */
  | "draining"
  /** Claude waits at a prompt in its terminal. It waits for a person, so the refusal does not end by itself. */
  | "blocked"
  /** A thread route asked of a thread that has not started. It starts only once the threads it waits on end, which can take hours, so the refusal does not end by itself either. */
  | "queued"
  /** A landing a shared install refuses, which it never takes. */
  | "landing-off"
  /** A person's work a shared install refuses, since the control plane's own agent would run it on the install's one model login. */
  | "pylon-agents-only"
  /** A path the control plane has no route for. */
  | "no-route"
  /** A start that names a branch the project's remote does not have. */
  | "no-branch"
  /** A Claude prompt that its project's standing rules push past its limit. */
  | "too-long"
  /** A node whose probe cannot take the request, so it needs a newer release of Nexus. */
  | "probe-too-old"
  /** A node whose probe does not answer. */
  | "probe-unreachable"
  /** A node whose probe refuses the control plane. */
  | "probe-forbidden"
  /** A login the request needs is missing, such as its owner's own on a shared install. */
  | "no-login"
  /** A route only a shared install has. */
  | "solo-install"
  /** A GitHub sign-in on an install with no GitHub App configured. */
  | "no-github-app"
  /** An earlier send under the same request ID failed partway, so the agent may have some or all of it. */
  | "send-uncertain"
  /** A worker handing its work back to another machine, which takes no message until the handback is cancelled or its fence ends. */
  | "handing-back"
  /** An answer to a question that was already answered, or that nothing waits on any more. */
  | "question-closed"
  /** The attach route asked without a WebSocket upgrade. */
  | "upgrade-required";

/** The state of the thread an earlier start with the same `requestId` made, or `"starting"` while still in flight. */
export type RequestIdConflictStatus = "starting" | "queued" | "active" | "idle" | "archived" | "deleted" | "cancelled" | "purged";

/**
 * Structured metadata carried on a 409 for a duplicate `requestId` in `POST /v1/threads`. `threadId` is the thread
 * the earlier request made, or null while that request is still starting. `mismatch` is true when the repeated
 * request's body differed from the first, and false when the earlier thread already ended (`status`).
 */
export interface RequestIdConflict {
  threadId: ThreadId | null;
  status: RequestIdConflictStatus;
  mismatch: boolean;
}

/** The JSON body of a non-2xx HTTP reply from the control plane. */
export interface ErrorBody {
  error: string;
  code: RefusalCode | null;
  retryable: boolean;
  conflict?: RequestIdConflict;
}

function parseRequestIdConflict(raw: unknown): RequestIdConflict | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const { threadId, status, mismatch } = raw as Record<string, unknown>;
  if ((threadId !== null && typeof threadId !== "string") || typeof status !== "string" || typeof mismatch !== "boolean") return undefined;
  return { threadId: threadId as RequestIdConflict["threadId"], status: status as RequestIdConflictStatus, mismatch };
}

/**
 * Decodes a parsed JSON error reply into `ErrorBody`, filling defaults for older or partial replies
 * (`fallbackError`, `code: null`, `retryable: false`) and dropping malformed optional fields.
 */
export function parseErrorBody(raw: unknown, fallbackError: string): ErrorBody {
  const record = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const conflict = parseRequestIdConflict(record.conflict);
  return {
    error: typeof record.error === "string" ? record.error : fallbackError,
    code: typeof record.code === "string" ? record.code as RefusalCode : null,
    retryable: record.retryable === true,
    ...conflict === undefined ? {} : { conflict },
  };
}

export type ThreadStatus = "active" | "idle" | "archived" | "deleted";
/** `reading` runs an archived thread's pylon for the usage backfill without bringing its sessions back. */
export type DesiredPhase = "running" | "reading" | "paused" | "deleted";

export interface ActivityFacts {
  status: ThreadStatus;
  /** A turn of a session in the pylon runs, as its hooks report, such as a Claude worker's. */
  sessionTurnRunning?: boolean;
  /**
   * When that turn's working lease runs out without another report. A dialog that opened during a turn keeps the lease for
   * 30 minutes from when it opened.
   */
  sessionActiveUntil?: number;
  /**
   * A feature expects to message the thread's agent before this, such as a review whose reviewer is reading its pull
   * request, or Nexus resuming a worker whose turn died. Its pylon stays up until then.
   */
  awaitedUntil?: number;
  agentTurnRunning: boolean; // the pi-durable turn for this thread, known locally
  lastAgentActivityAt: number; // pi-durable turns, Claude hooks and other observed sessions in `working`
  lastHumanActivityAt: number; // messages, attached terminals, preview hits, dashboard opens
  /**
   * Its pylon was made and has never booted, as a start that waits for room or for its owner's cap. Its thread wants it
   * until it boots, however long that takes with no one active, and the idle rules apply once it has.
   */
  awaitingFirstBoot?: boolean;
}

/**
 * An archived thread's disk, as its archive row, the newest backup and the usage module say: whether its usage is read
 * now, and how far it was read, which the disk's delete waits on.
 */
export interface ArchiveFacts {
  /** When the thread was archived, present only while it is. */
  archivedAt?: number;
  /** The ID of the handback fence whose end made this archive (contract/handback.ts), present only for such an archive. */
  handback?: string;
  /** The usage backfill, or the settle of this archive, reads this archived thread's pylon now. */
  readingUsage?: boolean;
  /** When this archive's settle read every transcript on its pylon to the end, in a wake for reading after its pause. */
  usageSettledAt?: number;
  /** This archive's last settle that failed, why, and how many failed in a row. Present only while it is unsettled. */
  settleFailure?: { reason: string; at: number; count: number };
  /** When the newest backup the control plane has seen verify began, for an archived thread, whose disk waits on one. */
  backedUpAt?: number;
  /** Why this archive's next settle waits, such as no room on its node, while it is unsettled and waits. */
  settleWaiting?: string;
  /** Why this archive's usage cannot be read, as of a failed pylon, so its disk goes at the end of its hold with it unread. */
  usageUnread?: string;
}

/**
 * `absent` means only that the node does not have the pylon: not created yet, deleted, or lost. Nothing
 * records a deletion, so the thread's status, not this state, says whether the pylon is gone for good.
 */
export type ActualState = "spawning" | "running" | "pausing" | "paused" | "deleting" | "absent" | "failed" | "unknown";

/** `handing-back` is a worker its handback fences (contract/handback.ts): it takes no message, and nothing brings its session back. */
export type WorkerState = "seeding" | "pending" | "starting" | "started" | "stalled" | "failed" | "handing-back";

/** What stopped the worker's latest turn, when no turn of a session runs since. */
export interface WorkerStop {
  /** Its session stopped on its usage limit. `resetsAt` is null when Claude Code did not say when the limit resets. */
  usageLimit?: { stoppedAt: number; resetsAt: number | null };
  /**
   * Its session ended during it, or it ended on a model error that was not its usage limit. `at` is when, by the
   * pylon's clock, and `reason` says which, with the error's text for a model error.
   */
  turnDied?: { at: number; cause: "session-ended" | "model-error"; reason: string };
}

/**
 * Nexus resuming a worker whose turn died (resume.ts). `turn` is the `turnDied.at` of the turn it answers, and
 * `count` the resumes in a row that turn makes. `from` is when Nexus began to wait on that death, which its pylon's hold
 * counts from. A resume `waiting` goes at `due`, one `sending` is saved before it is first sent at `since`, and one
 * `resumed` went at `at`. A death the person wrote to the thread after is `answered`, as Nexus found at `at`, and gets
 * no resume. `since` and `at` start again while the thread's node is offline. A death Nexus does not resume waits on the person, which makes
 * the attention `died` while that death stands, and `why` says why in a line: the last resume in a row was used, the
 * death is over an hour old, a resume or the person's message started no turn, or the session took no resume.
 */
export type WorkerResume =
  | { state: "waiting"; turn: number; count: number; from: number; due: number }
  | { state: "sending"; turn: number; count: number; from: number; since: number }
  | { state: "resumed" | "answered"; turn: number; count: number; from: number; at: number }
  /** `review` marks a death left to the person only because the builder's review waits on them, which is judged again once the review moves on. */
  | { state: "person"; turn: number; count: number; why: string; review?: true };

export interface WorkerSent { session: string; outcome: "sent" | "queued"; resumed: boolean }

/**
 * The node a thread's pylon boots on, and why. An `auto` placement keeps every node it weighed: the room a node that
 * could run the pylon has left once it boots there, or why the node could not.
 */
export type Placement =
  | { how: "default" | "named"; node: NodeName }
  | { how: "auto"; node: NodeName; weighed: readonly Weighed[] };
export type Weighed = { node: NodeName; left: Room } | { node: NodeName; refused: string };
/** Uncommitted CPUs and memory, and free disk. CPUs may go below zero, because VMs share a node's CPUs. */
export interface Room { cpus: number; memoryGiB: number; diskGiB: number }

/** How a thread's pylon got its setup, decided once when the thread starts. */
export type ThreadSetup =
  | { how: "template"; template: TemplateId; builtAt: number; commit: string } // commit: the full ID the pylon checks out over the template
  | { how: "fresh"; reason: string; building?: TemplateId }; // building: the build this start asked for or found running, for the next thread

/** A thread's own row, without what its sessions and the usage backfill say. */
export interface StoredThread extends Pick<ActivityFacts, "status" | "agentTurnRunning" | "lastAgentActivityAt" | "lastHumanActivityAt"> {
  id: ThreadId;
  title: string;
  project: ProjectId;
  pylonId: PylonId;
  conversationId: string | null; // set once pi-durable runs the thread's agent
  /**
   * The tailnet node ID of the caller that started it, or `nexus-review`, `nexus-check` or `nexus-verify` for a reviewer,
   * check thread or verify pylon the review loop started.
   */
  startedBy: string;
  /** The person whose thread it is. A reviewer, check or verify thread is its builder's owner's. */
  owner: Person;
  createdAt: number;
  seenAt: number | null;
  lastReplyAt: number | null;
  /** Absent from a thread started before placements were recorded. */
  placement?: Placement;
  /** Absent from a thread started before setups were recorded. */
  setup?: ThreadSetup;
  /** The revision of its project's standing rules its first message carried. Absent until a message carries them, or when it gets none. */
  standingRulesRevision?: number;
}

export interface Thread extends StoredThread, ActivityFacts, ArchiveFacts, WorkerStop {
  ownerLeft?: true;
  /** A session in the pylon waits for input, such as a permission prompt. */
  sessionWaiting?: boolean;
  /** What the most recently waiting session's report said, when it said anything. */
  sessionWaitingMessage?: string;
  /** A harness turn or a session's turn runs, such as a worker's. */
  working: boolean;
  /** The earliest known start of a running harness or session turn. Absent when none runs or no start is known. */
  workingSince?: number;
}

/**
 * A session of a pylon. `id` names it, and is what closes it: the address of its Herdr Core terminal, such as `t7`,
 * or for a failed session in no terminal the address it was recorded at. A `paused` session comes back when its pylon
 * wakes. A `failed` one did not come back from the last wake, `message` says why, and the next wake tries it again. A
 * paused session's `terminal` is the terminal it had, and a failed one's the terminal it left behind, such as a
 * Claude whose launch stalled. `harness` is `shell` for an agent Nexus does not launch, such as Codex run by hand. A
 * failed session can name a harness this build has no definition of, which its pylon's wake did not start.
 * `harnessSessionId` is the Claude Code session ID or the pi session file, which a wake resumes. `status` is Core's
 * status of the terminal when last read running, `unknown` if never. `title` is its terminal's `nexus.title` label,
 * or for a terminal opened by hand its name or its harness's label, and null for a session last observed from a probe
 * that did not report titles.
 */
export type Session = { pylon: PylonId; id: string; harness: HarnessId; harnessSessionId: string | null; title: string | null; status: TerminalStatus } & (
  | { state: "running"; terminal: string; message: null }
  | { state: "paused"; terminal: string | null; message: null }
  | { state: "failed"; terminal: string | null; message: string });

export interface Output { thread: ThreadId; kind: "branch" | "diff" | "preview" | "file" | "pull-request"; ref: string }

export interface PullRequest {
  /** owner/repository. */
  repo: string;
  number: number;
  title: string;
  url: string;
  state: "open" | "merged" | "closed";
  checks: "pending" | "passing" | "failed" | "none";
  /** GitHub's review decision: currently none, approved or changes_requested. */
  review: string;
  /** Null until GitHub knows. */
  conflict: boolean | null;
}

/** A PR as the PR watch last read it. `url` is empty until its first read. */
export interface WatchedPr extends PullRequest {
  /** The head commit at that read, which the review loop compares with the head it reviewed. */
  head?: string;
  /** The opening of the PR's description at that read, for the dashboard's card of a held review. */
  summary?: string;
}

export interface ThreadDetail {
  /**
   * `session` is the worker session ID Nexus started the worker with, which its session's `harnessSessionId` matches, or null before its launch.
   * `handoff` is set for a thread a handoff started, whose worker's state is `seeding` until its seed is applied.
   * `handback` is set while the worker's state is `handing-back`, with when its fence lifts unless a handback renews it,
   * and the fence's ID, which a renewal keeps.
   */
  worker?: { harness: HarnessId; model: string | null; state: WorkerState; session: string | null; message?: string; handoff?: HandoffView; handback?: { until: number; fence: string } };
  /** Nexus resuming the worker after its turns died, or null. */
  resume?: WorkerResume | null;
  /** Why the builder found that its task needs no change, as it declared instead of opening a pull request, or null. */
  noChange: string | null;
  attention: Attention;
  seenAt: number | null;
  lastReplyAt: number | null;
  thread: Thread;
  /** What the planner wants of the pylon now, from the thread's status and activity. */
  desired: DesiredPhase;
  pylon: {
    grantsOutdated: boolean;
    id: PylonId; node: NodeName; actualState: ActualState; failed: string | null; observedAt: string | null;
    /** The size the pylon boots with, fixed when its thread started. */
    resources: BootInputs["resources"];
    /** Why a retry of the pylon, as its node last reported it, cannot help. Null when a retry can. */
    retryRefused: string | null;
    /** Set while its node reports the running pylon's guest gives no answer to its guest commands. */
    notAnswering?: GuestNotAnswering;
    /** Set while the planner holds the pylon's boot or wake, as its last pass over it said. */
    held?: BootHold;
  };
  /** Every Herdr Core terminal in the pylon and every failed session, as its node last reported them, or what its wake brings back while it is paused. */
  sessions: readonly Session[];
  /** Every preview of the thread, served or not, listening or not. */
  previews: readonly Preview[];
  /**
   * The TCP ports the pylon listens on that a preview can reach, as its node last reported them, in order. Empty
   * while the pylon is not running, and null when its node could not read them.
   */
  ports: readonly ListeningPort[] | null;
  outputs: readonly Output[];
  prWatch: { enabled: boolean; stopped: boolean; error: string | null };
  pullRequests: readonly WatchedPr[];
  /** The thread's review, what the person's Land press does to it now and the holds it reads, or null without a review. */
  reviewView: ReviewView | null;
  /** Why the archived thread's disk is kept past its hold, which who started the thread sets, or null. */
  keptPastHold: string | null;
  /** Every question the thread asked, answered or not, in the order they were asked. */
  questions: readonly Question[];
  /** Every judgment of the thread's failed pylon, oldest failure first. */
  judgments: readonly JudgmentView[];
  /** A planning thread's proposals become questions, and the items the person accepts. */
  planning: boolean;
  /** The command that opens Herdr Core's picker of the pylon's terminals from a shell in the pylon. */
  attach: string;
  /** Null for a thread that has no conversation. `parkedTasks` is 1 once the restart limit ended the run, until `nexus retry` continues it or a new message starts another. */
  agent: { parkedTasks: number } | null;
  said: ThreadSaid;
}

/**
 * What `GET /v1/threads/<thread>` serves: the detail, and the tokens the thread's calls used as the usage store has
 * counted them so far, the totals the dashboard's thread page reads for its own.
 */
export type ShownThread = ThreadDetail & { usage: UsageTotals };

/** The sentences `nexus show` prints of a thread's state, as control/wording.ts words them, null where the state is not. */
export interface ThreadSaid {
  /** Why the planner holds the pylon's boot or wake, while `pylon.held` is set. */
  held: string | null;
  /** What a guest that stopped answering fails and what gives it a fresh VM, which follows when it stopped. */
  guest: string | null;
  disk: string | null;
  usage: string | null;
  /** Why the thread stays archived while its owner is out of control.json's people. */
  ownerLeft: string | null;
  /** A paused session's state. */
  paused: string;
  prWatch: string;
  review: readonly string[] | null;
}

/**
 * A TCP port in the pylon that a preview can reach. `service` is the service the port belongs to: declared, ad hoc, or
 * `port-<port>` once it is linked, and null for a process no service runs. `preview` is
 * that service's preview, or null while it has none, which `POST /v1/threads/<id>/previews` gives it.
 */
export interface ListeningPort { port: number; service: string | null; preview: Preview | null }

/** A thread as the list reports it, with what the planner wants of its pylon and what its node last reported. */
/** `pullRequestNumbers` are the numbers of the pull requests linked to the thread, in the order they were linked. */
export type ThreadRow = Thread & { attention: Attention; desired: DesiredPhase; pylon: Pick<ThreadDetail["pylon"], "node" | "actualState" | "failed">; pullRequestNumbers: number[] };

/** What a send answers: the harness's submission, or what sending to the worker's session did. */
export type Sent = { submission: Submission["id"] } | { worker: WorkerSent };

export type AgentView = { kind: "harness"; view: ConversationView } | { kind: "worker"; view: WorkerConversation };

/** Tags a view as served, so the dashboard and the CLI tell the two apart without asking the thread again. */
export function agentView(view: ConversationView | WorkerConversation): AgentView {
  return "kind" in view ? { kind: "worker", view } : { kind: "harness", view };
}

export function usageLimitText(limit: { resetsAt: number | null }, now: number): string {
  if (limit.resetsAt === null) return "stopped on its usage limit";
  const at = new Date(limit.resetsAt);
  const time = `${String(at.getUTCHours()).padStart(2, "0")}:${String(at.getUTCMinutes()).padStart(2, "0")} UTC`;
  const when = Math.abs(limit.resetsAt - now) > 86_400_000 ? `${at.toLocaleString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}, ${time}` : time;
  return limit.resetsAt > now ? `stopped on its usage limit until ${when}` : `stopped on its usage limit, which reset at ${when}`;
}

/** What one predecessor means for the queued thread. */
export interface Wait { thread: ThreadId; state: "waiting" | "landed" | "blocked"; why: string }

/** The API's view of a thread that has not started, which `show` and `threads --queued` print. */
export interface QueuedThread {
  id: ThreadId;
  title: string;
  project: ProjectId;
  /** Who queued it, and the thread's startedBy once it starts. */
  startedBy: string;
  owner: Person;
  /** When it was queued, in Unix milliseconds. */
  createdAt: number;
  /** Archived means cancelled. */
  status: "queued" | "archived" | "deleted";
  /** The threads it waits for, without repeats, and once those landed, the builder of a review whose gate pylon waits for room. */
  after: readonly ThreadId[];
  /** One per predecessor, in `after` order. */
  waits: readonly Wait[];
  /** Some wait is blocked, or the queue holds a start refused for a branch the remote does not have. */
  blocked: boolean;
  /** A node, or "auto". */
  node: string;
  worker: "harness" | "worker";
  /** The worker's harness, null for a Nexus agent thread. */
  harness?: HarnessId | null;
  /** A Claude worker's model, null for a Nexus agent thread. */
  model: string | null;
  /** The first message, or the Claude prompt as given, without any configured first-prompt prefix a start puts in front. */
  prompt: string | null;
  branch: string | null;
  commit: string | null;
  /** The size its pylon boots with, as ThreadDetail.pylon.resources. */
  resources: BootInputs["resources"];
  /** Who asked `start-queued` to start it now, and when. */
  startNow: { by: string; at: number } | null;
  /** Why the last start attempt failed. */
  lastError: string | null;
}

/** A queued thread's state as the dashboard and `nexus threads --queued` say it. */
export const queuedState = (q: Pick<QueuedThread, "status" | "blocked">) => q.status === "archived" ? "cancelled" : q.status === "deleted" ? "deleted" : q.blocked ? "blocked" : "queued";

/** `deleted: false` leaves out deleted threads, and `status: "open"` lists only active and idle ones. */
export interface ThreadsQuery { project?: string | undefined; deleted?: false; status?: "open" }
const threadsQuery: QueryCodec<ThreadsQuery, Omit<ThreadsQuery, "status"> & { status?: string }> = {
  encode: ({ project, deleted, status }) => queryOf([["project", project], ["deleted", deleted === false ? "false" : undefined], ["status", status]]),
  decode: (params) => ({
    ...params.has("project") ? { project: params.get("project")! } : {}, ...params.get("deleted") === "false" ? { deleted: false } : {},
    ...params.has("status") ? { status: params.get("status")! } : {},
  }),
};

/** `status: "queued"` leaves out cancelled and deleted queued threads. */
export interface QueuedQuery { project?: string | undefined; status?: "queued" }
const queuedQuery: QueryCodec<QueuedQuery> = {
  encode: ({ project, status }) => queryOf([["project", project], ["status", status]]),
  decode: (params) => ({ ...params.has("project") ? { project: params.get("project")! } : {}, ...params.get("status") === "queued" ? { status: "queued" } : {} }),
};

export const threadRoutes = {
  list: route<ThreadRow[]>()("GET", "/v1/threads", threadsQuery),
  start: route<Thread | QueuedThread, z.input<typeof startSchema>>()("POST", "/v1/threads"),
  queued: route<QueuedThread[]>()("GET", "/v1/queued", queuedQuery),
  queuedThread: route<QueuedThread>()("GET", "/v1/queued/{thread}"),
  startQueued: route<Thread>()("POST", "/v1/threads/{thread}/start"),
  show: route<ShownThread>()("GET", "/v1/threads/{thread}"),
  delete: route<Thread | QueuedThread>()("DELETE", "/v1/threads/{thread}"),
  seen: route<null, z.input<typeof seenSchema>>()("POST", "/v1/threads/{thread}/seen"),
  unseen: route<null, z.input<typeof seenSchema>>()("POST", "/v1/threads/{thread}/unseen"),
  archive: route<Thread | QueuedThread>()("POST", "/v1/threads/{thread}/archive"),
  unarchive: route<Thread | QueuedThread>()("POST", "/v1/threads/{thread}/unarchive"),
  activity: route<null, z.input<typeof activitySchema>>()("POST", "/v1/threads/{thread}/activity"),
  /** A worker's message waits for the pylon to deliver it. */
  message: route<Sent, z.input<typeof messageSchema>>()("POST", "/v1/threads/{thread}/messages", undefined, pylonWaitMs),
  abort: route<null>()("POST", "/v1/threads/{thread}/abort"),
  retry: route<null>()("POST", "/v1/threads/{thread}/retry"),
  retryPylon: route<null>()("POST", "/v1/threads/{thread}/pylon/retry"),
  /** Null only in its type: a thread with no conversation is refused. */
  conversation: route<ConversationView | WorkerConversation | null>()("GET", "/v1/threads/{thread}/conversation"),
} as const;
