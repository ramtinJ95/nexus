import { feature, type Features } from "../features.ts";
import type { TailnetNodeId } from "../../foundation/ids.ts";
import { Refusal } from "../refusal.ts";
import { answerDelivered, answerExits, claudeHook } from "../../../images/pylon/nexus-contract.ts";
import { askAnswer, choicesSchema, choicesSummary, type AnswerRefusal } from "../questions.ts";
import type { Choice, ClaudeQuestion, Question, QuestionKind, QuestionOf } from "../../contract/reviews.ts";
import { ok, on, parse, type RouteEntry, type ApiKit } from "./kit.ts";
import { anyAllowed } from "./access.ts";
import { landOption, questionRoutes as routes } from "../../contract/reviews.ts";
import { answerSchema } from "../../contract/reviews-parse.ts";
import type { z } from "zod";

const answeredConflict = (q: Question) => new Refusal("conflict", `question ${q.id} was answered ${JSON.stringify(q.answer!.option)} by ${q.answer!.by}`, "question-closed");
const answerRefusals: Record<AnswerRefusal, (owner: string | undefined) => string> = {
  "not a person": () => "only a person's device may, never infrastructure nodes or pylons",
  "not a deployer": () => "its answer may deploy, so only deployers may",
  "not the owner": (owner) => `its thread is ${owner}'s, so only ${owner} may`,
};

type Body = z.output<typeof answerSchema>;
/** How a question of each kind takes the caller's answer, and what follows it. */
type Answering = { [K in QuestionKind]: (question: QuestionOf<K>, body: Body, caller: TailnetNodeId) => Question | Promise<Question> };

function optionOf(question: Question, body: Body): string {
  if (!("option" in body)) throw new Refusal("invalid", `question ${question.id} is answered with {"option": "<one of its options>"}`);
  if (!question.options.includes(body.option)) throw new Refusal("invalid", `${JSON.stringify(body.option)} is not an option of question ${question.id}, which are ${question.options.map((o) => JSON.stringify(o)).join(", ")}`);
  return body.option;
}

function answeredWith<Q extends Question>(answered: Q, option: string): Q {
  if (answered.answer!.option !== option) throw answeredConflict(answered);
  return answered;
}

export function questionRoutes(kit: Pick<ApiKit, "execInPylon" | "registry" | "workers" | "answerRefusalOf" | "refuseLanding">, features: Features): readonly RouteEntry[] {
  const { execInPylon, registry, workers, answerRefusalOf, refuseLanding } = kit;

  /**
   * Hands the person's choices to the Claude worker's AskUserQuestion dialog through the hook that waits in its pylon,
   * then records them, so a recorded answer is one Claude has. The hook takes one answer per ask, and the same one
   * again, so a retry after a lost reply is safe. When nobody waits any more, as after the terminal answered or the
   * turn ended, the question is withdrawn.
   */
  async function answerAsk(question: ClaudeQuestion, choices: Choice[], caller: TailnetNodeId): Promise<Question> {
    const same = (q: Question) => JSON.stringify(q.answer?.choices) === JSON.stringify(choices);
    if (question.answer !== null) {
      if (same(question)) return question;
      throw answeredConflict(question);
    }
    const t = registry.threads.thread(question.thread)!;
    const { exitCode, output } = await execInPylon(t, [claudeHook, "answer", JSON.stringify(askAnswer(question.ask, choices))]);
    void workers.refresh(t);
    if (exitCode === answerExits.nobodyWaits) {
      registry.questions.withdrawAsk(question.id);
      throw new Refusal("conflict", "Claude no longer waits for this answer: it was answered in the terminal, its turn ended, or its pylon paused since. Send it to Claude as a message instead", "question-closed");
    }
    if (exitCode === answerExits.answeredOtherwise) {
      const now = registry.questions.question(question.id);
      throw now?.answer != null ? answeredConflict(now) : new Refusal("conflict", `another answer to question ${question.id} reached Claude first`, "question-closed");
    }
    if (exitCode === 127 || (exitCode === answerExits.delivered && !new RegExp(`^${answerDelivered}$`, "m").test(output))) {
      throw new Refusal("conflict", `pylon ${t.pylonId} runs an image from before AskUserQuestion could be answered from the dashboard, so answer it in the pylon's terminal (\`nexus attach ${t.id}\`)`);
    }
    if (exitCode !== answerExits.delivered) {
      throw new Refusal("upstream", exitCode === null ? `the answer was not handed to Claude: nexus-claude-hook answer did not finish within 15 s in pylon ${t.pylonId}`
        : `the answer was not handed to Claude: nexus-claude-hook answer exited ${exitCode} in pylon ${t.pylonId}: ${output.trim().slice(0, 500)}`);
    }
    // A pull since the delivery, which finds the hook that took the answer gone, may have withdrawn the unanswered
    // question, and the answer is still its.
    const { answer: _, ...asked } = question;
    registry.questions.askQuestion(asked);
    const answered = registry.questions.answerQuestion(question, { option: choicesSummary(question.ask, choices), by: caller, at: Date.now(), choices });
    if (!same(answered)) throw answeredConflict(answered);
    return answered;
  }

  const record = <Q extends Question>(question: Q, option: string, caller: TailnetNodeId, then?: (answered: Q) => void) =>
    answeredWith(registry.questions.answerQuestion(question, { option, by: caller, at: Date.now() }, then), option);
  const answering: Answering = {
    ask: (question, body, caller) => {
      if (!("choices" in body)) throw new Refusal("invalid", `question ${question.id} is a Claude worker's AskUserQuestion, answered with {"choices": [...]}, a choice for each question it asks`);
      return answerAsk(question, parse(choicesSchema(question.ask), body.choices), caller);
    },
    holds: (question, body, caller) => {
      const option = optionOf(question, body);
      return answeredWith(feature(features, "reviews").answerHolds(question, option, caller), option);
    },
    proposal: async (question, body, caller) => {
      const answered = record(question, optionOf(question, body), caller, features.planning?.answered);
      await features.pipeline?.poll();
      return answered;
    },
    judgment: (question, body, caller) => record(question, optionOf(question, body), caller),
  };

  return [
    on(routes.show, anyAllowed, ({ question: id }) => {
      const question = registry.questions.question(id);
      if (question === null) throw new Refusal("missing", `no question ${id}`);
      return ok(question);
    }),
    on(routes.answer, { role: "allowed", why: "each question says who may answer it, which refusalOf checks" }, async ({ question: id }, r) => {
      const body = parse(answerSchema, await r.body());
      const question = registry.questions.question(id);
      if (question === null) throw new Refusal("missing", `no question ${id}`);
      if (question.withdrawn !== undefined) throw new Refusal("conflict", `question ${question.id} was withdrawn when its thread was archived`, "question-closed");
      if (question.kind === "holds" && "option" in body && body.option === landOption) refuseLanding();
      const refused = answerRefusalOf(r, question);
      if (refused !== null) throw new Refusal("forbidden", `caller may not answer this question: ${answerRefusals[refused](registry.threads.thread(question.thread)?.owner)}`);
      const answer = answering[question.kind] as (question: Question, body: Body, caller: TailnetNodeId) => Question | Promise<Question>;
      return ok(await answer(question, body, r.caller));
    }),
  ];
}
