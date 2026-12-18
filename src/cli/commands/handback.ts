/**
 * `nexus handback <thread>`: moves a thread's work from its pylon to a checkout here, the reverse of `nexus handoff`.
 * It refuses what it can here before the thread is touched, fences the thread's worker (contract/handback.ts) so
 * nothing changes the work while it moves, runs the snapshot in the pylon over the exec route, fetches what it wrote
 * with git over this CLI's own exec, copies a Claude Code worker's conversation, lands the work, archives the thread,
 * and resumes the conversation here (handback-session.ts).
 */
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { execPath } from "../../contract/attach.ts";
import { fenceMs, handbackRoutes, type HandbackFence, type HandbackSnapshot } from "../../contract/handback.ts";
import { projectRoutes } from "../../contract/projects.ts";
import { configRoutes } from "../../contract/config.ts";
import { threadRoutes } from "../../contract/threads.ts";
import { handbackSnapshotSchema } from "../../contract/threads-parse.ts";
import { shellQuote } from "../../foundation/shell.ts";
import { request, type Api } from "../client.ts";
import { str, type Command, type Io, type Result, type Values } from "../command.ts";
import { settings } from "../config.ts";
import { CliError, UsageError } from "../errors.ts";
import { pipe } from "../exec.ts";
import { git, gitOr, settledTop, thisHost } from "../handoff-git.ts";
import { endOf, fetchedOf, fetchSnapshot, ignoredIn, land, landingOf, objectsIn, occupied, realDir, record, refsOf, refuseNewWork, sameState, snapshotLine, snapshotScript, stateOf, untrackedIn } from "../handback-git.ts";
import { carriedHarness, defaultMessage, notCarriedWhy, firstPrompt, launch, launchesHere, placeConversation, pylonTranscript, resumeCommand, resumeId, transcriptHere, type Resume } from "../handback-session.ts";
import { origin, repoKey } from "../refs.ts";
import { pollUntil, waitPollMs } from "../wait.ts";

/** A begin wakes a paused pylon, and stops the session only once it runs. */
const stopWaitMs = 300_000;

/** The shell command git runs as its ssh: this CLI's own exec, at the control plane and through the proxy this run uses. */
async function execCommand(v: Values, env: Io["env"]): Promise<string> {
  const { url, socks } = await settings(v, env);
  const self = [process.execPath, ...process.execArgv, process.argv[1]!];
  return [...self, "--url", url.href, "--socks", socks === null ? "none" : `${socks.host}:${socks.port}`, "exec"].map(shellQuote).join(" ");
}

/** Runs the snapshot in the thread's pylon, and answers the line it printed. */
async function snapshotIn(connect: (path: string) => Promise<import("ws").WebSocket>, thread: string, path: string | null, transcript: string | null): Promise<HandbackSnapshot> {
  const printed: Buffer[] = [];
  const ws = await connect(execPath(thread, snapshotLine(thread, path, transcript)));
  const code = await pipe(ws, `the snapshot in the pylon of ${thread}`, Readable.from([Buffer.from(snapshotScript)]), new Writable({ write(chunk: Buffer, _encoding, done) { printed.push(chunk); done(); } }));
  const said = Buffer.concat(printed).toString("utf8").trimEnd();
  if (code !== 0) throw new CliError("failed", `the snapshot in the pylon of ${thread} exited ${code}, so nothing was copied${said === "" ? "" : `:\n${said}`}`);
  const line = said.split("\n").at(-1)!;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new CliError("failed", `the snapshot in the pylon of ${thread} did not end with its line, so nothing was copied:\n${said}`);
  }
  const snap = handbackSnapshotSchema.safeParse(parsed);
  if (!snap.success) throw new CliError("failed", `the snapshot in the pylon of ${thread} printed a line this nexus does not read (${snap.error.issues[0]!.message}), so nothing was copied:\n${line}`);
  return snap.data;
}

/**
 * Sets the fence, and asks again until the worker's session is stopped. `set` is told the fence's ID once the first
 * begin answers it, and each later begin names it, so one after a cancel is refused instead of setting another.
 */
function fence(api: Api, io: Io, thread: string, set: (fence: string) => void): Promise<HandbackFence & { fence: string }> {
  let last: HandbackFence | undefined;
  let first: string | undefined;
  return pollUntil({
    deadlineMs: stopWaitMs, everyMs: waitPollMs,
    timedOut: () => new CliError("failed", `the worker of thread ${thread} had not stopped ${stopWaitMs / 1000} s after the handback began, so nothing was copied`),
    shown: { to: io.stderr, state: () => last && `Waiting for the worker of ${thread} to stop`, stopped: () => `Stopped waiting. The worker of ${thread} stays fenced until ${new Date(last?.until ?? Date.now()).toLocaleTimeString()}, or until \`nexus handback --cancel ${thread}\`` },
  }, async () => {
    const answer = last = await request(api, handbackRoutes.handback, { thread, body: first === undefined ? { phase: "begin" } : { phase: "begin", fence: first } });
    if (answer.fence === null) throw new CliError("failed", `the control plane answered the handback's begin of ${thread} with no fence, so nothing was copied`);
    if (first === undefined) set(first = answer.fence);
    return answer.stopped ? { ...answer, fence: answer.fence } : undefined;
  });
}

/**
 * Keeps the fence up while the work moves: it asks again a third of the way to the fence's end, which is on the control
 * plane's clock, so at least each second and at most each third of a fence whichever way this clock is off. Each ask
 * names the fence, so one after a cancel, or after the fence's end passed, is refused instead of setting a new fence over
 * a worker that ran meanwhile. `held` throws once the fence lifted or an ask failed; `stop` asks no more, and waits for
 * an ask under way, so none lands after an end or a cancel.
 */
function holding(api: Api, thread: string, first: HandbackFence & { fence: string }) {
  let failed: Error | null = null;
  let until = first.until;
  let asking: Promise<void> = Promise.resolve();
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const lapsed = async () => {
    if ((await request(api, threadRoutes.show, { thread })).worker?.handback?.fence !== first.fence) throw new Error("its fence was lifted, by a cancel or as its end passed");
  };
  const later = (until: number) => {
    if (!stopped) timer = setTimeout(renew, Math.min(fenceMs / 3, Math.max(1_000, (until - Date.now()) / 3)));
  };
  const renew = () => {
    asking = (async () => {
      const fence = await request(api, handbackRoutes.handback, { thread, body: { phase: "begin", fence: first.fence } });
      if (!fence.stopped) throw new Error("its worker's session runs again");
      until = fence.until;
      later(fence.until);
    })().catch((err: Error) => { failed = err; });
  };
  later(first.until);
  return {
    /** When the fence lifts, as the last begin that got through said, on the control plane's clock. */
    until: () => until,
    async held() {
      await asking;
      if (failed === null) await lapsed().catch((err: Error) => { failed = err; });
      if (failed !== null) throw new CliError("failed", `the handback fence of ${thread} no longer holds, so its worker may have changed the work since it was copied: ${failed.message}`);
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await asking;
    },
  };
}

const short = (commit: string) => commit.slice(0, 12);

export const handbackCommands: Readonly<Record<string, Command>> = {
  handback: {
    help: [
      "  nexus handback <thread> [--path P] [--worktree DIR] [--branch NAME] [--keep] [--message M]",
      "    moves a thread's work back to this checkout: its branch with its unpushed commits, what is staged and unstaged, and the untracked files that are not ignored",
      "    the checkout must be clean, or as it was when it handed the work off; --worktree DIR lands in a new worktree instead",
      "    it fences the thread's worker while the work moves, then archives the thread; --keep leaves the thread running and its worker resumes",
      "    --path P names the pylon worktree the work is in when it has several; --branch NAME lands on another branch",
      "    a Claude Code worker's conversation comes too, and resumes here in claude, told M after a note that it moved, or to continue",
      "    at a terminal, it runs that claude; otherwise, or inside an agent, it prints the command. Other agents' conversations stay in the pylon",
      "    run again, it finishes a handback that stopped halfway, and offers the resume again once the thread is archived",
      "  nexus handback --cancel <thread>",
      "    lifts the fence a handback that died left, and the thread's worker resumes",
    ],
    thread: true,
    args: [1, 1],
    options: { path: { type: "string" }, worktree: { type: "string" }, branch: { type: "string" }, keep: { type: "boolean" }, message: { type: "string" }, cancel: { type: "boolean" } },
    async run(api, [id], v, _follow, { io, connect }) {
      const thread = id!;
      if (v.cancel === true) {
        if (v.path !== undefined || v.worktree !== undefined || v.branch !== undefined || v.keep !== undefined || v.message !== undefined) throw new UsageError("--cancel lifts a fence and copies nothing, so it takes no other flag");
        const lifted = await request(api, handbackRoutes.handback, { thread, body: { phase: "cancel" } });
        const top = await gitOr((io.cwd ?? process.cwd)(), ["rev-parse", "--show-toplevel"], null);
        const begun = top === null || top === "" ? null : await landingOf(top, thread);
        return { json: lifted, text: [
          `The handback fence of ${thread} is lifted, and its worker resumes.`,
          ...begun === null ? [] : [`A landing of it in ${begun.dir} did not finish, and ${begun.dir} holds part of it. nexus handback finishes it there while the thread is as it was, and refuses once the thread has changed`],
        ].join("\n") };
      }
      const cwd = (io.cwd ?? process.cwd)();
      const branchGiven = str(v, "branch");
      const kept = v.keep === true;
      const message = str(v, "message") ?? defaultMessage;
      // Every refusal this machine can make comes before the thread is touched.
      const top = await settledTop(cwd, "handback");
      // check-ref-format expands a shorthand such as @{-1}, which would name another branch than the one checked.
      if (branchGiven !== undefined && await gitOr(top, ["check-ref-format", "--branch", branchGiven], null) !== branchGiven) throw new UsageError(`--branch ${branchGiven} is not a branch name git takes as it is written`);
      const shown = await request(api, threadRoutes.show, { thread });
      const t = shown.thread;
      const project = (await request(api, projectRoutes.list, {})).find((p) => p.id === t.project);
      const remote = await origin(top);
      if (remote === null) throw new UsageError(`${top} has no origin remote, so it cannot be a checkout of ${t.project}, thread ${thread}'s project`);
      // A URL with no host, such as a file:// one, is the same repository only as the same URL.
      const keyOf = (url: string) => repoKey(url) ?? url;
      if (project?.repoUrl == null || keyOf(remote) !== keyOf(project.repoUrl)) {
        throw new UsageError(`${top}'s origin, ${remote}, is not the repository of ${t.project}, thread ${thread}'s project${project?.repoUrl == null ? "" : `, ${project.repoUrl}`}. Run nexus handback in a checkout of it`);
      }
      const known = await request(api, configRoutes.harnesses, {});
      const claude = known.find((h) => h.id === carriedHarness && h.conversation !== null);
      if (claude === undefined) throw new CliError("failed", `the control plane names no ${carriedHarness} harness with a conversation, so this nexus cannot tell where Claude Code keeps conversations here`);
      /**
       * The result, with the resume offered when a conversation was placed: run here at a terminal, so its output comes
       * first, or printed as a command.
       */
      const offered = async (json: object, lines: readonly string[], resume: Resume | null, goesOn: boolean): Promise<Result | number> => {
        if (resume === null) return { json: { ...json, conversation: null }, text: lines.join("\n") };
        const prompt = firstPrompt(thread, thisHost(), resume, goesOn, message);
        const command = resumeCommand(resume.dir, resume.id, prompt);
        const file = transcriptHere(io.env, claude, resume.dir, resume.id);
        if (launchesHere(io, v.json === true, known)) {
          io.stdout.write(`${lines.join("\n")}\nResuming its conversation here: claude --resume ${resume.id}\n`);
          return await launch(io, resume.dir, resume.id, prompt);
        }
        return { json: { ...json, conversation: { session: resume.id, file, resume: command } }, text: [...lines, `Its conversation is in ${file}. Resume it with:`, command].join("\n") };
      };
      const fetched = await fetchedOf(top, thread);
      if (t.status === "deleted") throw new UsageError(`thread ${thread} is deleted, and its pylon's disk with it, so it has no work to hand back`);
      if (t.status === "archived") {
        // Only the archive the last end sent from here made has the work here, as the fence's ID it keeps says, however
        // late that end arrived. After --keep, an unarchive or a cancel the thread went on, and a later archive has none.
        const end = await endOf(top, thread);
        const begun = await landingOf(top, thread);
        if (end === null || t.handback !== end.fence) {
          throw new UsageError(`thread ${thread} is archived, and no handback here recorded archiving it${begun === null ? "" : `. A landing of it began in ${begun.dir}, which holds part of it or all`}. \`nexus unarchive ${thread}\` brings it back, and then nexus handback ${begun === null ? "can" : "finishes the landing"}${begun === null ? "" : `, or \`git update-ref -d ${refsOf(thread).landing}\` keeps ${begun.dir} as it is`}`);
        }
        // A run that died after it sent its end left it.
        if (begun !== null) await git(top, ["update-ref", "-d", refsOf(thread).landing]);
        const done = `Thread ${thread} was handed back already: ${refsOf(thread).root} holds its work, at ${short(end.head)}, so nothing was done.`;
        // Placed before the end was recorded, so it is gone only if someone here moved it.
        const file = end.resume === null ? null : transcriptHere(io.env, claude, end.resume.dir, end.resume.id);
        const there = file !== null && await stat(file).then(() => true, () => false);
        return await offered({ thread, landed: "before", head: end.head }, file === null || there ? [done] : [done, `Its conversation is no longer in ${file}, so there is none to resume.`], there ? end.resume : null, false);
      }
      const worker = shown.worker;
      if (worker === undefined) throw new UsageError(`thread ${thread} has no worker, so it has no work to hand back`);
      const label = known.find((h) => h.id === worker.harness)?.label ?? worker.harness;
      const given = str(v, "worktree");
      const dir = given === undefined ? top : await realDir(resolve(cwd, given));
      // A landing that did not finish is finished where it began, on its branch, and nowhere else.
      const begun = await landingOf(top, thread);
      if (begun !== null && begun.dir !== dir) throw new UsageError(`a handback of ${thread} began landing in ${begun.dir} and did not finish, so it lands there and nowhere else. Run nexus handback ${begun.dir === top ? "in it without --worktree" : `with --worktree ${begun.dir}`} to finish it`);
      if (begun !== null && branchGiven !== undefined && branchGiven !== begun.branch) throw new UsageError(`a handback of ${thread} began landing on branch ${begun.branch} and did not finish, so it lands on that branch. Run nexus handback without --branch to finish it`);
      const fresh = given !== undefined && !await occupied(dir);
      if (given !== undefined && !fresh) {
        const [own, common, ours] = await Promise.all([gitOr(dir, ["rev-parse", "--show-toplevel"], null), gitOr(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"], null), git(top, ["rev-parse", "--path-format=absolute", "--git-common-dir"])]);
        if (own === null || await realDir(own) !== dir || common === null || await realDir(common) !== await realDir(ours)) {
          throw new UsageError(`--worktree ${given} is a folder that is not empty and not a worktree of ${top}. Name a new folder`);
        }
        await settledTop(dir, "handback");
      }
      const scratch = await mkdtemp(join(tmpdir(), "nexus-handback-"));
      try {
        /** The landing folder's state, refused when it has work of its own. */
        const measured = async () => {
          const state = await stateOf(dir, scratch);
          await refuseNewWork(dir, state, worker.handoff?.git, fetched);
          return state;
        };
        if (!fresh && begun === null) {
          if (await gitOr(dir, ["symbolic-ref", "--quiet", "HEAD"], null) === null) throw new UsageError(`HEAD is detached in ${dir}, and a handback moves it to a branch, which would leave its commit on none. Switch to a branch there, or give --worktree DIR to land in a new worktree`);
          await measured();
        }

        // A begin refused fenced nothing, so there is no fence to lift.
        let set: string | null = null;
        const fenced = await fence(api, io, thread, (fence) => { set = fence; }).catch(async (err: unknown) => {
          if (err instanceof CliError && err.status === 409) throw err;
          throw await lifted(api, top, thread, dir, set, err);
        });
        const lease = holding(api, thread, fenced);
        let snap: HandbackSnapshot;
        let branch: string;
        let landed: "now" | "before" = "now";
        /** The ID of the conversation placed here, and what its resume is told once the work landed. */
        let placed: string | null = null;
        let notCarried: string | null = null;
        let resume: Resume | null = null;
        // An end recorded here stands for a landing that finished, so none is left while the checkout moves.
        const unrecordEnd = () => git(top, ["update-ref", "-d", refsOf(thread).end]);
        try {
          // The session as the fence stopped it, since a worker that was starting may have taken one since it was shown.
          const stopped = (await request(api, threadRoutes.show, { thread })).worker!;
          notCarried = notCarriedWhy(stopped, label);
          const session = notCarried === null ? stopped.session : null;
          snap = await snapshotIn(connect, thread, str(v, "path") ?? null, session === null ? null : pylonTranscript(session));
          // Copied while the fence holds the pylon up, and before the fetch, so a failure leaves this repository's refs and
          // the landing folder as they were, and a rerun after one that landed with --keep still knows that landing.
          if (session !== null && snap.conversation === null) notCarried = `the pylon has no transcript of ${label} session ${session}`;
          if (session !== null && snap.conversation !== null) {
            placed = resumeId(thread, session);
            await placeConversation(connect, thread, snap.conversation, transcriptHere(io.env, claude, dir, placed));
          }
          await fetchSnapshot(top, thread, snap, await execCommand(v, io.env));
          await lease.held();
          if (begun !== null) {
            if (!sameState(begun.git, snap.git)) {
              throw new UsageError(`a handback of ${thread} began landing another state of the thread in ${dir}, and the thread has changed since, as after its fence was lifted. ${dir} holds part of that landing: look it over, then delete ${refsOf(thread).landing} with git update-ref -d, and run nexus handback again`);
            }
            branch = begun.branch;
            await unrecordEnd();
            await land(top, thread, begun, true, scratch);
          } else {
            branch = branchGiven ?? snap.branch;
            await lease.held();
            // Measured again, as the person may have changed the folder while the work moved, and last before it lands.
            const state = fresh ? null : await measured();
            if (state !== null && sameState(state, snap.git) && await gitOr(dir, ["symbolic-ref", "--quiet", "HEAD"], null) === `refs/heads/${branch}`) landed = "before";
            else {
              if (fresh && await occupied(dir)) throw new UsageError(`${dir} was empty when the handback began, and something was put in it while the work moved. Name a new folder`);
              await unrecordEnd();
              await land(top, thread, { dir, branch, git: snap.git, untracked: fresh ? {} : Object.fromEntries(await objectsIn(dir, await untrackedIn(dir), scratch)), ignored: fresh ? [] : await ignoredIn(dir) }, false, scratch);
            }
          }
          // Stopped first, so no ask starts after the check.
          await lease.stop();
          await lease.held();
          // Recorded before the end is sent, so a rerun after a crash knows the archive it finds by the fence's ID it
          // keeps. A rerun renews the fence a dead run held, so its ID, and the dead run's end, are this run's too.
          if (placed !== null) resume = { id: placed, dir, from: snap.path, branch, dropped: snap.dropped };
          if (!kept) await record(top, refsOf(thread).end, { fence: fenced.fence, head: snap.git.head, resume }, scratch);
        } catch (err) {
          await lease.stop();
          throw await lifted(api, top, thread, dir, fenced.fence, err);
        }

        const to = { host: thisHost(), path: dir };
        await request(api, handbackRoutes.handback, { thread, body: kept ? { phase: "cancel", fence: fenced.fence } : { phase: "end", to, fence: fenced.fence } }).catch((err: unknown) => {
          const failure = err instanceof CliError ? err : new CliError("failed", (err as Error).message);
          const until = new Date(lease.until()).toLocaleString();
          throw new CliError(failure.kind, `${failure.message}\nThe work landed in ${dir}, and the worker of ${thread} stays fenced until ${until}. ${kept
            ? `\`nexus handback --cancel ${thread}\` lets it go on`
            : `Run nexus handback again to archive the thread, or \`nexus handback --cancel ${thread}\` to let its worker go on`}`, failure.status, failure.code);
        });
        // Last, once the thread is archived or goes on: until then a rerun finishes the landing as it began.
        await git(top, ["update-ref", "-d", refsOf(thread).landing]);
        if (snap.dropped.length > 0) io.stderr.write(`Left in the pylon, as links that point outside its worktree: ${snap.dropped.join(", ")}\n`);
        if (notCarried !== null) io.stderr.write(`conversation not carried: ${notCarried}\n`);
        return await offered({ thread, from: snap.path, to, branch, head: snap.git.head, dropped: snap.dropped, landed, kept }, [
          `${landed === "now" ? `Handed back ${thread} to` : `${thread}'s work was in`} ${to.host}:${dir}${landed === "now" ? "" : " already"}: branch ${branch} at ${short(snap.git.head)}, with what is staged, unstaged and untracked in the pylon's ${snap.path}`,
          kept ? `Thread ${thread} goes on, since --keep, and its worker resumes.` : `Thread ${thread} is archived, so the work continues here.`,
        ], resume, kept);
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    },
  },
};

/**
 * What a failure after the fence went up becomes. With no landing begun, the fence is lifted and the worker goes on.
 * With one begun, the checkout holds part of the work, so the fence stays until a rerun finishes it.
 */
/** `fence` is the ID of the fence this run set, which alone it lifts, or null when it never learned it. */
async function lifted(api: Api, top: string, thread: string, dir: string, fence: string | null, err: unknown): Promise<CliError> {
  const failure = err instanceof CliError ? err : new CliError("failed", (err as Error).message);
  const said = failure.message.trimEnd();
  const make = (text: string) => new CliError(failure.kind, `${said}${/[.:]$/.test(said) ? "" : "."}\n${text}`, failure.status, failure.code);
  if (await gitOr(top, ["rev-parse", "--verify", "--quiet", refsOf(thread).landing], null) !== null) {
    return make(`A landing in ${dir} began, so the worker of ${thread} stays fenced. Run nexus handback again to finish it, or \`nexus handback --cancel ${thread}\` to let the worker go on`);
  }
  return await request(api, handbackRoutes.handback, { thread, body: fence === null ? { phase: "cancel" } : { phase: "cancel", fence } }).then(
    () => make(`The fence of ${thread} is lifted, and its worker goes on.`),
    (cancel: Error) => make(`Lifting the fence of ${thread} failed too: ${cancel.message}. \`nexus handback --cancel ${thread}\` lifts it`),
  );
}
