/**
 * `nexus handoff`: moves a checkout's work and the agent conversation that did it to a new thread, or the checkout
 * alone to a new worker. It reads both here (handoff-git.ts, handoff-session.ts), the agent by the harness definitions
 * the control plane serves, starts a thread at a commit origin has whose worker waits, streams the conversation's files
 * and a pack of the checkout's objects to the pylon once it runs, and the control plane then starts the worker there.
 * What runs in the pylon is the control plane's, not this command's.
 */
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { threadRoutes as routes } from "../../contract/threads.ts";
import { configRoutes } from "../../contract/config.ts";
import { badSeed, notCarried, refusedSeed, seedPath, type Handoff } from "../../contract/handoff.ts";
import { projectOf } from "../refs.ts";
import { CliError, UsageError } from "../errors.ts";
import { request } from "../client.ts";
import { str, textFrom, type Command } from "../command.ts";
import { noteTo } from "../format.ts";
import { pollUntil, waitPollMs, whenRunning } from "../wait.ts";
import { pipe } from "../exec.ts";
import { checkoutOf, snapshot, type CheckoutState } from "../handoff-git.ts";
import { carried, sessionOf, type CarriedFile, type FoundSession } from "../handoff-session.ts";

/** A thread's first boot may build its project's setup, which takes minutes where a wake takes seconds. */
const bootWaitMs = 600_000;
/** A launch waits up to 40 seconds on the probe for the session's first prompt to go in. */
const launchWaitMs = 90_000;
const continueMessage = "Continue where you left off.";

/** What a thread that has the work and no running session is recovered with. */
const notStarted = (thread: string, what: string, label: string, why: string) => new CliError("failed", `thread ${thread} has ${what}, but its ${label} session did not start: ${why}. \`nexus attach ${thread}\` opens its pylon, and \`nexus handoff --new\` hands the work off to another thread`);

const megabytes = (bytes: number) => bytes < 1 << 20 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / (1 << 20)).toFixed(1)} MB`;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** Each file's first `bytes`, then the pack to its end. A pack git could not finish fails the stream, so the pylon takes none of it. */
function seedOf(files: readonly CarriedFile[], pack: () => { bytes: Readable; done: Promise<void> }): Readable {
  return Readable.from((async function* () {
    for (const { file, bytes } of files) yield* createReadStream(file, { start: 0, end: bytes - 1 });
    const packed = pack();
    yield* packed.bytes;
    await packed.done.catch((err: Error) => { throw new CliError("failed", `git could not pack the checkout's objects, so the handoff was not sent: ${err.message}`); });
  })(), { objectMode: false });
}

function handedOffText(state: CheckoutState, from: Handoff["from"], session: FoundSession | null, bytes: number, label: string): string[] {
  return [
    `  from ${from.host}:${from.path}, branch ${state.branch} at ${state.head.slice(0, 12)}${state.ahead === 0 ? "" : `, ${state.ahead} commit${state.ahead === 1 ? "" : "s"} past what origin has`}, with what is staged, unstaged and untracked`,
    session === null ? `  no conversation: a new ${label} worker starts on the message` : `  ${label} session ${session.id}, ${megabytes(bytes)} of conversation`,
  ];
}

export const handoffCommands: Readonly<Record<string, Command>> = {
  handoff: {
    help: [
      "  nexus handoff [--harness H] [--session ID] [--agent A] [--project P] [--message M | --message-file PATH|-] [--title T] [--model ID] [--node N|auto] [--new]",
      "    moves this checkout's work and the agent conversation that did it to a new thread, where the same agent resumes it:",
      "    the branch with its unpushed commits, what is staged and unstaged, and the untracked files that are not ignored",
      "    the agent is the one whose session variable is set here, such as CLAUDE_CODE_SESSION_ID, or --harness H, and the session --session ID or that variable",
      "    --agent A moves the checkout alone to a new worker of agent A, which starts on --message, and leaves the conversation behind",
      "    --message is what the session is told in the pylon after the note that it moved, which without it is to continue where it left off",
      "    run again, it finishes a handoff that stopped halfway, and says so if it was already done; --new starts another thread from the same state",
      `    not carried: ${notCarried}`,
    ],
    args: [0, 0],
    options: {
      project: { type: "string" }, harness: { type: "string" }, session: { type: "string" }, agent: { type: "string" }, message: { type: "string" }, "message-file": { type: "string" },
      title: { type: "string" }, model: { type: "string" }, node: { type: "string" }, new: { type: "boolean" },
    },
    async run(api, _, v, _follow, { io, connect }) {
      if (v.message !== undefined && v["message-file"] !== undefined) throw new UsageError("--message and --message-file cannot be used together");
      const agent = str(v, "agent");
      if (agent !== undefined && (v.harness !== undefined || v.session !== undefined)) throw new UsageError("--agent moves this checkout alone to a new worker and leaves the conversation behind, so it takes neither --harness nor --session");
      if (agent !== undefined && v.message === undefined && v["message-file"] === undefined) throw new UsageError(`--agent ${agent} starts a new worker with no conversation to continue, so it needs --message M or --message-file PATH, what the worker is asked first`);
      const note = noteTo(io.stderr);
      const cwd = (io.cwd ?? process.cwd)();
      // Every refusal this machine can make comes before the thread is started, and reads nothing from stdin.
      const checkout = await checkoutOf(cwd);
      const known = await request(api, configRoutes.harnesses, {});
      const session = agent === undefined ? await sessionOf(io.env, known, { harness: str(v, "harness"), session: str(v, "session") }) : null;
      const workerId = agent ?? session!.harness.id;
      const worker = known.find((h) => h.id === workerId && h.worker);
      if (worker === undefined) throw new UsageError(`${workerId} cannot be a thread's worker. A worker runs ${known.filter((h) => h.worker).map((h) => h.id).join(", ")}`);
      const { label } = worker;
      const what = session === null ? "the checkout" : "the checkout and the conversation";
      const project = await projectOf(api, v, "handoff", io).catch((err: unknown) => {
        if (!(err instanceof UsageError) || !err.message.includes("no project has")) throw err;
        throw new UsageError(`${err.message}. A handoff goes to a project of this repository: \`nexus project add <id> <repo-url>\` adds one, and \`nexus projects\` lists them`);
      });
      const message = v["message-file"] !== undefined ? await textFrom(str(v, "message-file")!, "--message-file", io.stdin) : str(v, "message") ?? continueMessage;
      const scratch = await mkdtemp(join(tmpdir(), "nexus-handoff-"));
      try {
        const { state, pack } = await snapshot(checkout, scratch);
        const files = session === null ? [] : await carried(session, scratch);
        const bytes = files.reduce((sum, f) => sum + f.bytes, 0);
        const from = { host: hostname().replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 255) || "unknown", path: state.top };
        const conversation = session === null ? {} : { conversation: { harness: session.harness.id, session: session.id, files: files.map(({ path }) => ({ path })) as [{ path: string }, ...{ path: string }[]] } };
        const handoff: Handoff = { from, git: { head: state.head, index: state.index, worktree: state.worktree }, ...conversation };
        // What is handed off and its worker's harness name the request, so the same state and conversation find the thread they started.
        const requestId = `handoff:${sha(JSON.stringify([project, state.branch, state.base, handoff, workerId, v.new === true ? randomUUID() : null]))}`;
        const body = {
          project, title: str(v, "title") ?? `Handoff of ${state.branch} from ${from.host}`, agent: workerId, message, branch: state.branch, commit: state.base, handoff, requestId,
          ...v.model === undefined ? {} : { model: str(v, "model")! }, ...v.node === undefined ? {} : { node: str(v, "node")! },
        };
        const t = await request(api, routes.start, { body }).catch((err: unknown) => {
          if (!(err instanceof CliError) || err.status !== 409) throw err;
          const conflict = err.conflict;
          if (conflict !== null) {
            const statusText = conflict.status === "purged" ? "purged from the registry" : conflict.status;
            const was = conflict.threadId === null ? "a thread that is still starting"
              : conflict.mismatch ? `thread ${conflict.threadId}` : `thread ${conflict.threadId}, which is ${statusText}`;
            throw new CliError(err.kind, conflict.mismatch
              ? `this checkout and conversation were handed off before, to ${was}, with another --message, --title, --model or --node. Give those as before to find that thread, or --new to hand off to another`
              : `this checkout and conversation were handed off before, to ${was}, so nothing was started. --new hands them off to another thread`, err.status, err.code);
          }
          // Fallback for control planes older than 0.108.0 that send text only without structured conflict metadata.
          if (!err.message.includes(requestId)) throw err;
          // The control plane's words name the request ID, which this command made and the person never saw.
          const earlier = /thread (th-[0-9a-f]+)(?:, which is ([a-z ]+),)?/.exec(err.message);
          const was = earlier === null ? "a thread that is still starting" : `thread ${earlier[1]}${earlier[2] === undefined ? "" : `, which is ${earlier[2]}`}`;
          throw new CliError(err.kind, err.message.includes("another body")
            ? `this checkout and conversation were handed off before, to ${was}, with another --message, --title, --model or --node. Give those as before to find that thread, or --new to hand off to another`
            : `this checkout and conversation were handed off before, to ${was}, so nothing was started. --new hands them off to another thread`, err.status, err.code);
        });
        const carriedText = handedOffText(state, from, session, bytes, label);
        const result = (seeded: "now" | "before", worker: string, text: string[]) => ({
          json: { thread: t, from, branch: state.branch, head: state.head, base: state.base, ahead: state.ahead, session: session === null ? null : { harness: session.harness.id, id: session.id, bytes }, seeded, worker },
          text: text.join("\n"),
        });
        const workerOf = async () => (await request(api, routes.show, { thread: t.id })).worker;
        const before = await workerOf();
        if (before === undefined) throw new CliError("failed", `thread ${t.id} has no worker, so it takes no handoff`);
        // A rerun that exited 0 here would tell an agent to stop working while no session runs in the thread.
        if (before.state === "failed" || before.state === "stalled") throw notStarted(t.id, what, label, before.message ?? before.state);
        if (before.state === "seeding") {
          note(`Thread ${t.id} waits for its handoff. Sending it once its pylon runs.`);
          const ws = await whenRunning(api, io, t.id, () => connect(seedPath(t.id, files.map((f) => f.bytes))), `nothing was sent to it. \`nexus handoff\` run again finishes this handoff`, bootWaitMs);
          const printed: Buffer[] = [];
          const code = await pipe(ws, `the seed of ${t.id}`, seedOf(files, pack), new Writable({ write(chunk: Buffer, _encoding, done) { printed.push(chunk); done(); } }));
          if (code !== 0) {
            const said = Buffer.concat(printed).toString("utf8").trim();
            const why = code === refusedSeed ? `refused the handoff (exit ${code})` : `did not take the handoff (exit ${code})${code === badSeed ? ", and its checkout is as it was" : ""}. \`nexus handoff\` run again sends it again`;
            throw new CliError("failed", `the pylon of ${t.id} ${why}${said === "" ? "" : `:\n${said}`}`);
          }
        }
        // A rerun that finds the seed applied and the launch still to come waits for it as the run that sent the seed does.
        const launched = before.state === "started" ? before : await pollUntil({
          deadlineMs: launchWaitMs, everyMs: waitPollMs,
          timedOut: () => new CliError("failed", `thread ${t.id} has ${what}, but its ${label} session had not started ${launchWaitMs / 1000} s later. \`nexus show ${t.id}\` says whether it has since. Do not hand off again: the thread has the work`),
        }, async () => {
          const worker = await workerOf();
          return worker === undefined || worker.state === "pending" || worker.state === "starting" ? undefined : worker;
        });
        if (launched.state !== "started") {
          throw notStarted(t.id, what, label, launched.message ?? launched.state);
        }
        if (before.state !== "seeding") {
          return result("before", launched.state, [
            `Thread ${t.id} on ${t.project} already has this handoff, so nothing was sent again: ${t.title}`, ...carriedText,
            `Its ${label} session is ${launched.state}. \`nexus watch ${t.id}\` follows it.`,
          ]);
        }
        return result("now", launched.state, [
          `Handed off to ${t.id} on ${t.project}: ${t.title}`, ...carriedText,
          `${label} ${session === null ? "started on the message" : "resumed the conversation"} there. \`nexus watch ${t.id}\` follows it, and \`nexus send ${t.id} <message>\` talks to it.`,
          `Not carried: ${notCarried}.`,
          "The work continues in the thread, so stop working on it in this checkout: changes made here from now on are not in the thread.",
        ]);
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    },
  },
};
