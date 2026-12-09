/**
 * The registry's fixtures. A node, the "acme" project, and threads whose pylon clones
 * git@example.com:acme.git. What needs no registry is in kit.ts.
 */
import { operator } from "../control/people.ts";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { testObservation } from "./kit.ts";
import { newPylonRecord, type PylonRecord } from "../control/tick.ts";
import { newThreadId, pylonIdOf, type LiveHash, type NodeName, type ProjectId, type TailnetNodeId, type ThreadId } from "../foundation/ids.ts";
import type { RemoteProject } from "../control/project.ts";
import type { NodeObservation } from "../protocol/observations.ts";
import type { WatchedPr } from "../contract/threads.ts";
import type { QueuedRecord } from "../control/queue-store.ts";
import { openRegistry, type Registry } from "../control/registry.ts";
import type { StoredPylon } from "../control/thread-store.ts";
import type { Thread } from "../contract/threads.ts";
import type { Review } from "../contract/reviews.ts";
import type { ClaudeConversations } from "../control/claude-conversation.ts";

export const testNode = "rj-firebat" as NodeName;
/** The tailnet IDs tests assert for their nodes. Another node gets `n<name>`. */
const tailnetNodeIds: Record<string, string> = { "rj-firebat": "nFIREBAT", "infra-testbench": "nTESTBENCH" };

export function testProject(over: Partial<RemoteProject> = {}): RemoteProject {
  return {
    id: "acme" as ProjectId, repoUrl: "git@example.com:acme.git", defaultBranch: "main", defaultNode: testNode,
    resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 }, allowedHosts: [], secrets: [], logins: [], preSetup: null, ...over,
  };
}

/** Opens the registry at `path`, in memory unless a file is named, and closes it once `t` ends. */
export function testRegistry(t: Pick<TestContext, "after">, path = ":memory:", clock?: () => number): Registry {
  const registry = openRegistry(path, clock);
  t.after(() => registry.close());
  return registry;
}

/** Adds the nodes, and the project unless the registry has it, so a test may seed one registry more than once. */
export function seedRegistry(registry: Registry, { nodes = [testNode], project = testProject({ defaultNode: nodes[0] ?? testNode }) }: { nodes?: readonly NodeName[]; project?: RemoteProject } = {}): Registry {
  for (const name of nodes) registry.nodes.upsertNode({ name, tailnetHost: `${name}.tail.ts.net`, tailnetNodeId: (tailnetNodeIds[name] ?? `n${name}`) as TailnetNodeId });
  if (registry.projects.project(project.id) === undefined) registry.projects.createProject(project);
  return registry;
}

/** An active thread of "acme" that a person started just now, with a new ID unless `over` names one. */
export function testThread(over: Partial<Thread> = {}): Thread {
  const id = over.id ?? newThreadId();
  return {
    seenAt: null, lastReplyAt: null, id, title: "t", project: "acme" as ProjectId, pylonId: pylonIdOf(id), status: "active", conversationId: null,
    startedBy: "nLAPTOP", owner: operator, createdAt: Date.now(), agentTurnRunning: false, working: false, lastAgentActivityAt: 0, lastHumanActivityAt: Date.now(), ...over,
  };
}

export interface PylonOptions {
  node?: NodeName;
  boot?: Partial<StoredPylon["boot"]>;
  liveHash?: string;
  firstBoot?: PylonRecord["firstBoot"];
  /** Whether its pylon has booted before, as every pylon an install had when it upgraded. False for a start not yet booted. */
  booted?: boolean;
}

/** The thread's new pylon on `node`, booting fresh from a clone of acme's main. */
export function testPylon(thread: Pick<Thread, "id" | "pylonId">, { node = testNode, boot = {}, liveHash = "hash-1", firstBoot = { kind: "fresh", preSetup: null }, booted = true }: PylonOptions = {}): StoredPylon {
  const { desired: _, ...pylon } = newPylonRecord({
    thread: thread.id, pylonId: thread.pylonId, node, desired: "running",
    boot: {
      pylonId: thread.pylonId, image: "img-000000000000", resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 }, network: { allowedHosts: [], secrets: [] },
      repo: { kind: "clone", url: "git@example.com:acme.git", checkout: { branch: "main", commit: "origin/main" } },
      dotfiles: { repo: "https://example.com/dotfiles.git", ref: "main" }, ...boot,
    },
    firstBoot,
    live: { previews: [], overlay: [] },
    liveHash: liveHash as LiveHash,
  });
  return { ...pylon, thread: thread.id, ...booted && { bootedAt: 0 } };
}

/** Creates a thread and its pylon. `claudePrompt` makes it a Claude thread whose worker gets that prompt. */
export function addThread(registry: Registry, options: PylonOptions & { thread?: Partial<Thread>; claudePrompt?: string | undefined } = {}): Thread {
  const thread = testThread(options.thread);
  registry.threads.createThread(thread, testPylon(thread, options), options.claudePrompt === undefined ? {} : { claude: { prompt: options.claudePrompt } });
  return thread;
}

/**
 * Moves the thread's pending Claude worker to `to` as its launch would, starting under `session`. A stall or failure
 * says `message`, and appends its thread.failed event.
 */
export function claudeWorkerAt(registry: Registry, thread: ThreadId, to: "starting" | "started" | "stalled" | "failed", { session = "launch", message = "" }: { session?: string; message?: string } = {}) {
  assert.ok(registry.threads.moveClaudeWorker(thread, { to: "starting", session }), `${thread} has a pending Claude worker`);
  if (to === "started") registry.threads.moveClaudeWorker(thread, { to });
  else if (to !== "starting") registry.threads.moveClaudeWorker(thread, { to, message });
}

/** Ingests a snapshot of `over.node` (testNode by default) together with the node online, as the loop ingests one. */
export function observeNode(registry: Registry, over: Partial<NodeObservation> = {}): NodeObservation {
  const observation = testObservation(over.node ?? testNode, over);
  registry.threads.ingested(observation, [{ record: "node", node: observation.node, state: "online", capacity: observation.capacity }]);
  return observation;
}

/** Open pull request #1 of acme/repo, with no checks, no review and no conflict. Its URL follows its repo and number. */
export function testPr(over: Partial<WatchedPr> = {}): WatchedPr {
  const { repo = "acme/repo", number = 1 } = over;
  return { repo, number, title: "Fix", url: `https://github.com/${repo}/pull/${number}`, state: "open", checks: "none", review: "none", conflict: false, ...over };
}

/** A thread the queue holds for `after`: queued by "test" at 1 with the smallest resources, no message and no start tried. */
export function testQueued(over: Partial<QueuedRecord> & Pick<QueuedRecord, "id" | "title" | "project" | "after">): QueuedRecord {
  const { id, title, project, after, ...rest } = over;
  return {
    id, title, project, startedBy: "test", createdAt: 1, after,
    request: { project, title, resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 } }, message: null, status: "queued", startNow: null, lastError: null, startedAt: null, firstMessage: null,
    ...rest,
  };
}

/** Review rv-1 of acme/repo's PR #7 in its first round, by a harness reviewer on gpt-6-astra of a builder on claude-opus-5-5. */
export function testReview(over: Partial<Review> = {}): Review {
  return {
    id: "rv-1", builder: "th-builder" as ThreadId, reviewer: "th-reviewer" as ThreadId, reviewerStarted: true, pr: { repo: "acme/repo", number: 7, url: "https://github.com/acme/repo/pull/7", title: "Cache", branch: "cache" },
    reviewerKind: "harness", models: { builder: "claude-opus-5-5", reviewer: "gpt-6-astra" }, maxRounds: 5, earlierRounds: 0, land: null, auto: false, merged: null, waiver: null, expect: "rv-1:t", sent: 1,
    outbox: null, asked: "", since: 0, nudges: 0, startedAt: 0, rounds: [{ head: "1".repeat(40), verdict: null, check: null, answers: null }], phase: { kind: "reviewing" }, ...over,
  };
}

/** Claude transcripts that no refresh reads, so a read of a Claude worker answers what the registry stores. */
export const storedTranscripts: Pick<ClaudeConversations, "refresh"> = { refresh: async () => {} };
