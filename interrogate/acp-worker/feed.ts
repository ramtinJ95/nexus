/**
 * Feeds what `agy acp` really sent (out/*.jsonl, recorded on the laptop) through the control plane's own code, with the bridge W4
 * describes: each session/update becomes one entry line, a turn starts when a prompt is sent and ends when its
 * session/prompt answers.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { tokenBlocks } from "../../src/control/agent-protocol.ts";
import { agentReads, heard, personWrote } from "../../src/control/agent-conversation.ts";
import { transcriptStart, type ClaudeEntry } from "../../src/control/claude-transcript.ts";
import { openRegistry } from "../../src/control/registry.ts";
import { addThread, claudeWorkerAt, seedRegistry, storedTranscripts, testNode } from "../../src/test-support/registry-kit.ts";

interface Line { ms: number; dir: string; msg: any }
const lines = (file: string): Line[] => readFileSync(join(import.meta.dirname, "out", file), "utf8").trim().split("\n").map((l) => JSON.parse(l));

/** One entry per update, stamped by the bridge's clock, as ACP updates carry no time. */
function entryOf(u: any, at: number): ClaudeEntry[] {
  switch (u.sessionUpdate) {
    case "user_message_chunk": return [{ kind: "prompt", at, text: u.content.text, from: "person" }];
    case "agent_message_chunk": return [{ kind: "reply", at, text: u.content.text }];
    case "agent_thought_chunk": return [];
    case "tool_call": return [{ kind: "tool", at, id: u.toolCallId, name: u.name, input: u.rawInput ?? {} }];
    case "tool_call_update": return [{ kind: "result", at, toolUseId: u.toolCallId, output: u.rawOutput?.output ?? "", isError: u.status === "failed" }];
    default: return [{ kind: "record", at, type: u.sessionUpdate, summary: "" }];
  }
}
/** The log the bridge writes for one process's messages: a prompt line per send, an entry per update, a turn line per answer. */
function logOf(all: Line[], t0: number): ClaudeEntry[] {
  const sentAt = new Map<number, number>();
  return all.flatMap(({ ms, dir, msg }): ClaudeEntry[] => {
    if (dir === "out" && msg.method === "session/prompt") { sentAt.set(msg.id, ms); return [{ kind: "prompt", at: t0 + ms, text: msg.params.prompt[0].text, from: "person" }]; }
    if (dir === "in" && msg.method === "session/update") return entryOf(msg.params.update, t0 + ms);
    if (dir === "in" && sentAt.has(msg.id) && msg.result?.stopReason !== undefined) return [{ kind: "turn", at: t0 + ms, durationMs: ms - sentAt.get(msg.id)! }];
    return [];
  });
}

let now = Date.now() - 600_000;
const registry = seedRegistry(openRegistry(":memory:", () => now));
const reads = agentReads(registry, { watch: async () => { throw new Error("no harness"); } }, storedTranscripts);
let offset = 0;
const store = (thread: any, session: string, entries: ClaudeEntry[]) => {
  const from = registry.threads.claudeTranscript(thread.id)?.cursor ?? transcriptStart;
  if (!registry.threads.appendClaudeRead(thread.id, { session, from, entries, cursor: { ...transcriptStart, offset: ++offset }, reset: false, readAt: now })) throw new Error("the read was not stored");
};
const worker = (session: string, prompt: string) => {
  const thread = addThread(registry, { claudePrompt: prompt });
  claudeWorkerAt(registry, thread.id, "started", { session });
  return thread;
};
let sequence = 0;
const report = (thread: any, kind: string, session: string, at: number) => { now = at; registry.threads.reportSession(testNode, { sequence: ++sequence, pylon: thread.pylonId, time: at, event: { kind, session, at } as never }); };

// A. A reviewer's fenced answer, which agy sent in two agent_message_chunk updates (p2).
{
  const t0 = now;
  const session = "6bbac6b4-ac20-4b49-83ce-7b282ac74b02";
  const thread = worker(session, "review");
  const log = logOf(lines("p2.jsonl"), t0);
  const end = log.findLast((e) => e.kind === "turn")!.at!;
  report(thread, "session.turn-started", session, log[0]!.at!);
  store(thread, session, log);
  report(thread, "session.turn-ended", session, end);
  const state = await reads.claude.state(registry.threads.thread(thread.id)!, t0);
  const schema = z.object({ token: z.string(), verdict: z.string(), summary: z.string() });
  console.log("A. reply entries:", state.replies.length, JSON.stringify(state.replies.map((r) => r.slice(0, 45))));
  console.log("A. mayAnswer:", state.mayAnswer, "| answers the review loop's tokenBlocks finds:", tokenBlocks(state.replies, "verdict", schema, "r1:5f2a9c").length);
  console.log("A. answers in the same text as one reply:", tokenBlocks([state.replies.join("")], "verdict", schema, "r1:5f2a9c").length);
}

// B. A second prompt sent while a turn runs (p5): agy answered the first prompt at once and worked on under the second.
{
  const t0 = now += 60_000;
  const session = "9219294b-d99d-4cca-b823-f1ba81a8481c";
  const thread = worker(session, "build");
  const all = lines("p5.jsonl");
  const prompts = all.filter((l) => l.dir === "out" && l.msg.method === "session/prompt");
  const answer = (id: number) => all.find((l) => l.dir === "in" && l.msg.id === id && l.msg.result?.stopReason !== undefined)!;
  const [a, b] = prompts as [Line, Line];
  const toolDone = all.find((l) => l.msg?.params?.update?.status === "completed")!;
  console.log(`B. agy: A sent ${a.ms} ms, B sent ${b.ms} ms, A answered ${answer(a.msg.id).ms} ms (${answer(a.msg.id).msg.result.stopReason}), A's command completed ${toolDone.ms} ms, B answered ${answer(b.msg.id).ms} ms`);
  report(thread, "session.turn-started", session, t0 + a.ms);
  report(thread, "session.turn-started", session, t0 + b.ms);
  report(thread, "session.turn-ended", session, t0 + answer(a.msg.id).ms);
  store(thread, session, logOf(all.filter((l) => l.ms <= answer(a.msg.id).ms), t0));
  now = t0 + answer(a.msg.id).ms + 1000;
  const t = registry.threads.thread(thread.id)!;
  const turn = heard(t, registry.threads.claudeEntries(thread.id), t0);
  console.log(`B. control plane 1 s after A's answer, ${answer(b.msg.id).ms - answer(a.msg.id).ms - 1000} ms before the agent stops: working=${t.working} sessionTurnRunning=${t.sessionTurnRunning ?? false} lastReplyAt=${t.lastReplyAt === null ? null : `t0+${t.lastReplyAt - t0}ms`} heard.over=${turn.over === null ? null : `t0+${turn.over - t0}ms`} replies=${(await reads.claude.state(t, t0)).replies.length}`);
}

// B2. The same with a turn that only writes text (p8).
{
  const all = lines("p8.jsonl");
  const [a, b] = all.filter((l) => l.dir === "out" && l.msg.method === "session/prompt") as [Line, Line];
  const answer = (id: number) => all.find((l) => l.dir === "in" && l.msg.id === id && l.msg.result?.stopReason !== undefined)!;
  const chunks = all.filter((l) => l.msg?.params?.update?.sessionUpdate === "agent_message_chunk");
  console.log(`B2. agy: A sent ${a.ms} ms, B sent ${b.ms} ms, A answered ${answer(a.msg.id).ms} ms ${JSON.stringify(answer(a.msg.id).msg.result)}, B answered ${answer(b.msg.id).ms} ms; A's reply: ${chunks.length} chunks, ${chunks.filter((c) => c.ms > answer(a.msg.id).ms).length} of them after A's answer`);
}

// C. A killed agent and a session/load (p6): the load replays the session as updates.
{
  const t0 = now += 60_000;
  const session = "52c5230a-2b68-42c6-92c7-c665a8eff9de";
  const thread = worker(session, "build");
  const first = logOf(lines("p6a.jsonl"), t0);
  store(thread, session, first);
  const died = t0 + 20_000;
  const before = personWrote(await reads.claude.conversation(registry.threads.thread(thread.id)!), died);
  const second = lines("p6b.jsonl");
  const loaded = second.find((l) => l.dir === "in" && l.msg.result?.sessionId !== undefined || (l.dir === "in" && l.msg.id === 2))!;
  const replay = logOf(second.filter((l) => l.ms <= loaded.ms), t0 + 120_000);
  store(thread, session, replay);
  const after = personWrote(await reads.claude.conversation(registry.threads.thread(thread.id)!), died);
  console.log("C. entries before the load:", first.map((e) => e.kind).join(","));
  console.log("C. entries the load's replay adds:", replay.map((e) => e.kind).join(","), "| prompt again:", JSON.stringify(replay.find((e) => e.kind === "prompt")?.text));
  console.log(`C. personWrote(since the death): before the load ${before}, after it ${after}`);
}
registry.close();
