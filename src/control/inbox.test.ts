import { test } from "node:test";
import assert from "node:assert/strict";
import { testPylon, testRegistry, testThread, claudeWorkerAt } from "../test-support/registry-kit.ts";
import { agentInbox, promptSenders } from "./inbox.ts";
import { cut, textLimits } from "./claude-transcript.ts";
import type { LiveHash, NodeName, ProjectId, PylonId, TailnetNodeId, ThreadId } from "../ids.ts";
import { maxMessageChars, type CommandResult, type PylonCommand } from "../protocol/commands.ts";
import { textSha256, typedForm, type WorkerHandoff } from "./claude-worker.ts";
import { harnessDefinitionsSchema } from "../protocol/agent-kinds.ts";
import type { HarnessId } from "../protocol/harnesses.ts";
import { runningPylon, testCapacity, testObservation } from "../test-support/kit.ts";

const node = "node" as NodeName;
const session = "c0ffee00-0000-4000-8000-000000000000";

test("a message whose earlier send failed partway counts as delivered, is not typed again, and says so in the injected log", async (t) => {
  const registry = testRegistry(t);
  const project = { id: "project" as ProjectId, repoUrl: "https://github.com/acme/repo.git", defaultBranch: "main", defaultNode: node, resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 }, allowedHosts: [], secrets: [], logins: [], preSetup: null };
  registry.nodes.upsertNode({ name: node, tailnetHost: "node.ts.net", tailnetNodeId: "nNODE" as TailnetNodeId });
  registry.projects.createProject(project);
  const thread = testThread({ id: "th-1" as ThreadId, title: "test", project: project.id, startedBy: "test", createdAt: 1, lastHumanActivityAt: 1 });
  registry.threads.createThread(thread, testPylon(thread, { node, liveHash: "hash", boot: { repo: { kind: "clone", url: project.repoUrl, checkout: { branch: "main", commit: "main" } }, dotfiles: { repo: project.repoUrl, ref: "main" } } }), { claude: { prompt: "/poteto-mode fix it" } });
  claudeWorkerAt(registry, thread.id, "started", { session });
  registry.threads.apply({ record: "node", node, state: "online", capacity: testCapacity() });
  registry.threads.ingested(testObservation(node, { pylons: [runningPylon(thread.pylonId, { liveHash: "hash" as LiveHash })] }), []);
  const asked: PylonCommand["kind"][] = [];
  const probe = {
    async command(_: PylonId, command: PylonCommand): Promise<CommandResult> {
      asked.push(command.kind);
      if (command.kind === "send-worker") throw new Error("the connection reset");
      return { kind: "send-worker-outcome", send: "unknown" };
    },
  };
  const logged: string[] = [];
  const inbox = agentInbox({ log: (message) => { logged.push(message); }, registry, harness: { async send() { throw new Error("a Claude worker's message never reaches the harness"); } }, probes: new Map([[node, probe]]), wake() {} });
  const message = { id: "msg-1", text: "Continue.", sender: "usage-limit" } as const;

  await assert.rejects(inbox(registry.threads.thread(thread.id)!, message), /the connection reset/);
  assert.equal(await inbox(registry.threads.thread(thread.id)!, message), "delivered");
  assert.deepEqual(asked, ["send-worker", "send-worker-outcome"]);
  assert.deepEqual(logged, ["th-1: an earlier send of msg-1 failed partway, so it is not typed again"]);
});

test("a message too long to type is sent whole to a probe that sends it by a file, and refused before it is asked of one too old to", async (t) => {
  const registry = testRegistry(t);
  const project = { id: "project" as ProjectId, repoUrl: "https://github.com/acme/repo.git", defaultBranch: "main", defaultNode: node, resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 }, allowedHosts: [], secrets: [], logins: [], preSetup: null };
  registry.nodes.upsertNode({ name: node, tailnetHost: "node.ts.net", tailnetNodeId: "nNODE" as TailnetNodeId });
  registry.projects.createProject(project);
  const thread = testThread({ id: "th-1" as ThreadId, title: "test", project: project.id, startedBy: "test", createdAt: 1, lastHumanActivityAt: 1 });
  registry.threads.createThread(thread, testPylon(thread, { node, liveHash: "hash", boot: { repo: { kind: "clone", url: project.repoUrl, checkout: { branch: "main", commit: "main" } }, dotfiles: { repo: project.repoUrl, ref: "main" } } }), { claude: { prompt: "review it" } });
  claudeWorkerAt(registry, thread.id, "started", { session });
  registry.threads.apply({ record: "node", node, state: "online", capacity: testCapacity() });
  const observe = (longPrompts: boolean) => registry.threads.ingested(testObservation(node, { pylons: [runningPylon(thread.pylonId, { liveHash: "hash" as LiveHash })], ...longPrompts ? { longPrompts: true } : {} }), []);
  const sent: string[] = [];
  const probe = {
    async command(_: PylonId, command: PylonCommand): Promise<CommandResult> {
      if (command.kind !== "send-worker") throw new Error(`unexpected ${command.kind}`);
      sent.push(command.text);
      return { kind: "send-worker", outcome: "sent", terminal: "t1", resumed: false };
    },
  };
  const inbox = agentInbox({ log() {}, registry, harness: { async send() { throw new Error("unused"); } }, probes: new Map([[node, probe]]), wake() {} });
  const text = `Round 2 of at most 5. The builder answered your findings:\n${Array.from({ length: 110 }, (_, i) => `F${i}: rejected. ${"why ".repeat(1_000)}end`).join("\n")}`;
  assert.ok(text.length > 400_000 && text.length <= maxMessageChars);

  observe(false);
  await assert.rejects(inbox(registry.threads.thread(thread.id)!, { id: "r-1", text, sender: "review" }), /node's probe cannot send Claude a message of \d+ characters, over the 16384 it types, so it needs this release of Nexus on its probe/);
  assert.deepEqual(sent, [], "an older probe is not asked");

  observe(true);
  assert.equal(await inbox(registry.threads.thread(thread.id)!, { id: "r-1", text, sender: "review" }), "delivered");
  assert.deepEqual(sent, [text], "the whole message");
  assert.equal(registry.threads.typedByNexus(thread.id, textSha256(typedForm(session, text))), true, "the pointer typed in its place is Nexus's own");
  assert.equal(registry.threads.typedByNexus(thread.id, textSha256(text)), false);
});

test("a message to an ACP worker longer than its log keeps is Nexus's own in the log, and the worker's turns are never the person's, as no terminal reaches its agent", async (t) => {
  const registry = testRegistry(t);
  const project = { id: "project" as ProjectId, repoUrl: "https://github.com/acme/repo.git", defaultBranch: "main", defaultNode: node, resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 }, allowedHosts: [], secrets: [], logins: [], preSetup: null };
  registry.nodes.upsertNode({ name: node, tailnetHost: "node.ts.net", tailnetNodeId: "nNODE" as TailnetNodeId });
  registry.projects.createProject(project);
  const thread = testThread({ id: "th-1" as ThreadId, title: "test", project: project.id, startedBy: "test", createdAt: 1, lastHumanActivityAt: 1 });
  registry.threads.createThread(thread, testPylon(thread, { node, liveHash: "hash" }), { claude: { prompt: "review it", harness: "fake-acp" as HarnessId } });
  claudeWorkerAt(registry, thread.id, "started", { session });
  registry.threads.apply({ record: "node", node, state: "online", capacity: testCapacity() });
  registry.threads.ingested(testObservation(node, { pylons: [runningPylon(thread.pylonId, { liveHash: "hash" as LiveHash })], longPrompts: true }), []);
  const sent: PylonCommand[] = [];
  const probe = { async command(_: PylonId, command: PylonCommand): Promise<CommandResult> { sent.push(command); return { kind: "send-worker", outcome: "sent", terminal: "t1", resumed: false }; } };
  const inbox = agentInbox({ log() {}, registry, harness: { async send() { throw new Error("unused"); } }, probes: new Map([[node, probe]]), wake() {} });
  const text = `Round 2 of at most 5. ${"why ".repeat(10_000)}end`;
  assert.ok(text.length > textLimits.prompt);

  assert.equal(await inbox(registry.threads.thread(thread.id)!, { id: "r-1", text, sender: "review" }), "delivered");
  assert.deepEqual(sent, [{ kind: "send-worker", session, text, requestId: "r-1", harness: "fake-acp" }]);
  assert.equal(promptSenders(registry, thread.id)(cut(text, textLimits.prompt)), "review", "the bridge's log shows the text cut to its limit");
  // The bridge reports the whole text's hash when the turn starts.
  const turn = (sequence: number, on: string) => registry.threads.reportSession(node, { sequence, pylon: thread.pylonId, time: Date.now(), event: { kind: "session.turn-started", session: on, promptSha256: textSha256(text) } });
  turn(1, session);
  assert.equal(registry.threads.thread(thread.id)!.lastHumanActivityAt, 1, "the worker's own turn is not the person's");
  turn(2, "another-claude");
  assert.ok(registry.threads.thread(thread.id)!.lastHumanActivityAt > 1, "a prompt Nexus did not type in another Claude of the pylon is still the person's");
});

test("a message that reaches a handed-off ACP worker names the session its seed placed, so the bridge loads it if the message starts the worker", async (t) => {
  const registry = testRegistry(t);
  const project = { id: "project" as ProjectId, repoUrl: "https://github.com/acme/repo.git", defaultBranch: "main", defaultNode: node, resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 }, allowedHosts: [], secrets: [], logins: [], preSetup: null };
  registry.nodes.upsertNode({ name: node, tailnetHost: "node.ts.net", tailnetNodeId: "nNODE" as TailnetNodeId });
  registry.projects.createProject(project);
  const thread = testThread({ id: "th-1" as ThreadId, title: "test", project: project.id, startedBy: "test", createdAt: 1, lastHumanActivityAt: 1 });
  const harnesses = harnessDefinitionsSchema.parse({ "fake-acp": { label: "Fake ACP", session: { command: "node" }, install: { kind: "none" }, worker: { driver: "acp", argv: ["node", "fake-acp-agent.mjs"] } } });
  const handoff = {
    from: { host: "laptop", path: "/work/acme" }, git: { head: "1".repeat(40), index: "2".repeat(40), worktree: "3".repeat(40) },
    conversation: { harness: "fake-acp", session: "s-laptop", files: [{ path: "s-laptop.jsonl" }] }, session: "s-laptop", seeded: null,
  } satisfies WorkerHandoff;
  registry.threads.createThread(thread, testPylon(thread, { node, liveHash: "hash", boot: { harnesses } }), { claude: { prompt: "recall", harness: "fake-acp" as HarnessId, handoff } });
  registry.threads.seedClaudeWorker(thread.id, null, null, { kind: "notice", at: 1, tone: "info", text: "continues" }, 1);
  claudeWorkerAt(registry, thread.id, "starting", { session: "s-laptop" });
  registry.threads.apply({ record: "node", node, state: "online", capacity: testCapacity() });
  registry.threads.ingested(testObservation(node, { pylons: [runningPylon(thread.pylonId, { liveHash: "hash" as LiveHash })], longPrompts: true }), []);
  const sent: PylonCommand[] = [];
  const probe = { async command(_: PylonId, command: PylonCommand): Promise<CommandResult> { sent.push(command); return { kind: "send-worker", outcome: "sent", terminal: "t1", resumed: true }; } };
  const inbox = agentInbox({ log() {}, registry, harness: { async send() { throw new Error("unused"); } }, probes: new Map([[node, probe]]), wake() {} });

  assert.equal(await inbox(registry.threads.thread(thread.id)!, { id: "r-1", text: "check the review", sender: "review" }), "delivered");
  assert.deepEqual(sent, [{ kind: "send-worker", session: "s-laptop", text: "check the review", requestId: "r-1", harness: "fake-acp", load: "s-laptop" }]);
});
