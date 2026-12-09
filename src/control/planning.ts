/**
 * Planning threads: a Nexus agent thread the person opens to plan. It has no tool that reaches another thread or an
 * item. When it has a plan it ends a turn with a `nexus-plan` block of proposed items that echoes its thread's token,
 * and the control plane asks the person one question per proposal. Only the person answers, and an accepted proposal
 * becomes a pipeline item, added by the person, as `nexus item add` adds one. So nothing a planning thread writes starts
 * a builder on its own, whatever its project's pipeline setting.
 *
 * Each proposal's question ID is made from its thread, a hash of its block and its place in the block, and asking a
 * question with an ID that exists asks nothing. So a pass reads every reply of a thread whose turn ended since its last
 * read, and a block read twice, or a pass cut short by a restart, makes each card once.
 *
 * The thread learns of the format only from its messages: the control plane puts the guide, with the token, in front
 * of the thread's first message, and what the person answered since in front of each later one. What each message got
 * is stored under its request ID before it is sent, so a resend of the ID sends the same text.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { mint, planningPrefix, tokenBlocks } from "./agent-protocol.ts";
import { maxPromptChars } from "../protocol/commands.ts";
import { singleFlight } from "../util/single-flight.ts";
import { Refusal } from "./refusal.ts";
import type { Pipeline } from "./pipeline.ts";
import type { ItemRecord } from "./pipeline-store.ts";
import type { Proposal, ProposalQuestion, Unanswered } from "../contract/reviews.ts";
import type { Registry } from "./registry.ts";
import type { Thread } from "../contract/threads.ts";
import { bootWorkerDriver, indefinite } from "./worker-driver.ts";
import { isItemId, itemIdFrom, type ItemId, type ThreadId } from "../foundation/ids.ts";
import { notConfigured } from "./not-configured.ts";
import { isOpenStatus } from "./reconcile.ts";

type PlanningRegistry = Pick<Registry, "threads" | "questions" | "planning">;

const planFence = "nexus-plan";
/** A proposal question's options, which its answer names. The dashboard's cards.ts gives each its label. */
export const proposalOptions = { accept: "accept", reject: "reject" } as const;

const blockSchema = z.object({
  token: z.string(),
  items: z.array(z.object({
    key: z.string().trim().min(1).max(40),
    title: z.string().trim().min(1).max(200),
    brief: z.string().trim().min(1).max(maxPromptChars),
    after: z.array(z.string().trim().min(1)).max(32).default([]),
  })).min(1).max(20),
}).superRefine(({ items }, ctx) => {
  items.forEach((item, i) => {
    const earlier = items.slice(0, i).map((e) => e.key);
    if (earlier.includes(item.key)) ctx.addIssue({ code: "custom", message: `key ${item.key} is used twice` });
    for (const ref of item.after) {
      if (!earlier.includes(ref) && !isItemId(ref)) ctx.addIssue({ code: "custom", message: `${item.key} waits on ${ref}, which is neither an earlier item of the block nor a pipeline item's ID` });
    }
  });
});

/** Every block in the replies that echoes the token and reads as a plan, oldest first, each as its proposals. */
export function planBlocks(replies: readonly string[], token: string): Proposal[][] {
  return tokenBlocks(replies, planFence, blockSchema, token).map(({ items }) => {
    const block = createHash("sha256").update(JSON.stringify(items)).digest("hex").slice(0, 12);
    return items.map((item, i) => ({ block, index: i + 1, ...item }));
  });
}

/** The index is padded, so the cards of one block, asked together, list in the block's order. */
const proposalId = (thread: ThreadId, p: Pick<Proposal, "block" | "index">) => `plan:${thread}:${p.block}:${String(p.index).padStart(2, "0")}`;
/** The item an accepted proposal became. Made from the question, so the thread can be told it without a stored link. */
export const proposalItem = (question: string) => itemIdFrom(question);

export function proposalQuestion(t: Thread, p: Proposal, siblings: readonly Proposal[], askedAt: number): Unanswered<ProposalQuestion> {
  const waits = p.after.map((ref) => {
    const sibling = siblings.find((s) => s.key === ref && s.index < p.index);
    return sibling === undefined ? `pipeline item ${ref}` : `"${sibling.title}", proposed above`;
  });
  return {
    kind: "proposal", id: proposalId(t.id, p), thread: t.id, reserved: null, answerer: "person", askedAt, proposal: p, options: [proposalOptions.accept, proposalOptions.reject],
    text: `The planning thread proposes a pipeline item: ${p.title}

${p.brief}

${waits.length === 0 ? "It waits on no other item." : `It waits on ${waits.join(", ")}.`} Accept adds it to project ${t.project}'s pipeline as yours, as nexus item add does. Reject tells the planning thread in your next message to it.`,
  };
}

function guide(token: string): string {
  return `${planningPrefix}
This is a planning thread. You plan the work and the person decides it: you have no tool that starts, messages or waits on another thread or adds work, and nothing you write starts a builder. When you have a plan, end your turn with exactly one block like this, with JSON in it:
\`\`\`${planFence}
{"token": "${token}", "items": [{"key": "a", "title": "one line", "brief": "the builder's whole first message", "after": []}]}
\`\`\`
Each item becomes a card the person accepts or rejects. An accepted item is queued as a builder thread whose first message is its brief, and the builder knows nothing else of this conversation, so write each brief as a complete instruction. "after" lists the keys of earlier items in the same block, or the IDs of pipeline items (it-...), whose pull requests must merge first. Your next message from the person starts with what they accepted, with each new item's ID, and what they rejected. Revise if they ask you to, and propose only new or changed items in a later block.
The person's message follows.`;
}

function answers(questions: readonly ProposalQuestion[]): string {
  return `${planningPrefix}
The person answered your proposals:
${questions.map((q) => q.answer!.option === proposalOptions.accept ? `- accepted "${q.proposal.title}" (key ${q.proposal.key}), now pipeline item ${proposalItem(q.id)}` : `- rejected "${q.proposal.title}" (key ${q.proposal.key})`).join("\n")}
The person's message follows.`;
}

export type Planning = ReturnType<typeof planning>;

export function planning(options: { registry: PlanningRegistry; pipeline: Pick<Pipeline, "addProposal"> | null; replies(t: Thread): Promise<string[]>; log?: (message: string) => void; now?: () => number }) {
  const { registry, replies, log = () => {} } = options;
  const now = options.now ?? Date.now;

  async function pass() {
    for (const { thread } of registry.planning.planningThreads()) {
      const t = registry.threads.thread(thread);
      const read = registry.planning.planning(thread)!.read;
      if (!isOpenStatus(t?.status) || t.working || t.lastReplyAt === null || t.lastReplyAt <= read) continue;
      const through = t.lastReplyAt;
      try {
        const said = await replies(t);
        // An archive during the read withdrew the proposals that were open, so none is asked for a thread put away since.
        // Its replies stay unread, and an unarchive asks them.
        if (!isOpenStatus(registry.threads.thread(thread)?.status)) continue;
        for (const block of planBlocks(said, registry.planning.planning(thread)!.token)) {
          const at = now();
          for (const p of block) registry.questions.askQuestion(proposalQuestion(t, p, block, at));
        }
        registry.planning.savePlanning({ ...registry.planning.planning(thread)!, read: through });
      } catch (err) {
        log(`planning thread ${thread}: its replies were not read: ${(err as Error).message}`);
      }
    }
  }

  /** What an accepted proposal waits on, as item IDs: items as named, and earlier proposals of its block by the items they became. */
  function resolveAfter(q: ProposalQuestion): ItemId[] {
    const siblings = registry.questions.questions(q.thread).filter((s): s is ProposalQuestion => s.kind === "proposal" && s.proposal.block === q.proposal.block && s.proposal.index < q.proposal.index);
    return q.proposal.after.map((ref) => {
      const sibling = siblings.find((s) => s.proposal.key === ref);
      if (sibling === undefined) return ref as ItemId;
      if (sibling.answer === null) throw new Refusal("conflict", `"${q.proposal.title}" waits on "${sibling.proposal.title}", which is not answered yet. Accept that one first`);
      if (sibling.answer.option !== proposalOptions.accept) throw new Refusal("conflict", `"${q.proposal.title}" waits on "${sibling.proposal.title}", which was rejected, so it cannot be added. Reject it too, and tell the planning thread what to change`);
      return proposalItem(sibling.id);
    });
  }

  const passes = singleFlight(pass);
  return {
    /** Marks a thread as planning, once. A repeat keeps its token. */
    begin(t: Thread): void {
      const agent = registry.threads.agent(t);
      if (agent.kind !== "harness") {
        const name = agent.kind === "claude" ? bootWorkerDriver(agent.worker.harness, registry.threads.pylon(t.pylonId)?.boot.harnesses).shortName : null;
        throw new Refusal("invalid", `a planning thread is a Nexus agent thread, not ${name === null ? "a bare thread" : `${indefinite(name)} ${name} worker`}`);
      }
      if (registry.planning.planning(t.id) === null) registry.planning.savePlanning({ thread: t.id, token: mint(t.id), read: 0, sent: [] });
    },
    /**
     * The text to send to `t` under `requestId`: the guide before a planning thread's first message the harness took,
     * and the answers no taken message told of. A resend of the ID gets the same text.
     */
    compose(t: Thread, requestId: string, text: string): string {
      const record = registry.planning.planning(t.id);
      if (record === null) return text;
      let entry = record.sent.find((s) => s.requestId === requestId);
      if (entry === undefined) {
        const delivered = record.sent.filter((s) => s.delivered);
        const told = new Set(delivered.flatMap((s) => s.told));
        entry = { requestId, guide: delivered.length === 0, told: registry.questions.questions(t.id).filter((q) => q.kind === "proposal" && q.answer !== null && !told.has(q.id)).map((q) => q.id), delivered: false };
        registry.planning.savePlanning({ ...record, sent: [...record.sent, entry] });
      }
      const tells = entry.told.map((id) => registry.questions.question(id) as ProposalQuestion);
      return [...entry.guide ? [guide(record.token)] : [], ...tells.length === 0 ? [] : [answers(tells)], text].join("\n\n");
    },
    /** The harness took the message composed under `requestId`. */
    sent(t: Thread, requestId: string): void {
      const record = registry.planning.planning(t.id);
      if (record === null) return;
      registry.planning.savePlanning({ ...record, sent: record.sent.map((s) => s.requestId === requestId ? { ...s, delivered: true } : s) });
    },
    /**
     * Runs in the transaction that records an answer, so an accepted proposal and its item are stored together or not
     * at all, and a refusal leaves the question open.
     */
    answered(q: ProposalQuestion): ItemRecord | null {
      if (q.answer?.option !== proposalOptions.accept) return null;
      if (options.pipeline === null) throw new Refusal("conflict", notConfigured.pipeline);
      const t = registry.threads.thread(q.thread)!;
      return options.pipeline.addProposal({ project: t.project, title: q.proposal.title }, q.proposal.brief, resolveAfter(q), { caller: q.answer.by, owner: t.owner }, proposalItem(q.id));
    },
    poll: passes.rerun,
    close: passes.settled,
  };
}
