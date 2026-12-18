/**
 * `nexus handback <thread>`: moves a thread's work from its pylon to a checkout here, the reverse of `nexus handoff`.
 * It refuses what it can here before the thread is touched, fences the thread's worker (contract/handback.ts) so
 * nothing changes the work while it moves, runs the snapshot in the pylon over the exec route, fetches what it wrote
 * with git over this CLI's own exec, lands it, and archives the thread. The conversation stays in the pylon for now.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { execPath } from "../../contract/attach.ts";
import { fenceMs, handbackRoutes, type HandbackFence, type HandbackSnapshot } from "../../contract/handback.ts";
import { projectRoutes } from "../../contract/projects.ts";
import { threadRoutes } from "../../contract/threads.ts";
import { handbackSnapshotSchema } from "../../contract/threads-parse.ts";
import { shellQuote } from "../../foundation/shell.ts";
import { request, type Api } from "../client.ts";
import { str, type Command, type Io, type Values } from "../command.ts";
import { settings } from "../config.ts";
import { CliError, UsageError } from "../errors.ts";
import { pipe } from "../exec.ts";
import { git, gitOr, settledTop, thisHost } from "../handoff-git.ts";
import { endedOf, endingOf, fetchedOf, fetchSnapshot, ignoredIn, land, landingOf, objectsIn, occupied, realDir, record, refsOf, refuseNewWork, sameState, snapshotLine, snapshotScript, stateOf, untrackedIn } from "../handback-git.ts";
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
async function snapshotIn(connect: (path: string) => Promise<import("ws").WebSocket>, thread: string, path: string | null): Promise<HandbackSnapshot> {
  const printed: Buffer[] = [];
  const ws = await connect(execPath(thread, snapshotLine(thread, path)));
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

/** Sets the fence, and asks again until the worker's session is stopped. */
function fence(api: Api, io: Io, thread: string): Promise<HandbackFence> {
  let last: HandbackFence | undefined;
  return pollUntil({
    deadlineMs: stopWaitMs, everyMs: waitPollMs,
    timedOut: () => new CliError("failed", `the worker of thread ${thread} had not stopped ${stopWaitMs / 1000} s after the handback began, so nothing was copied`),
    shown: { to: io.stderr, state: () => last && `Waiting for the worker of ${thread} to stop`, stopped: () => `Stopped waiting. The worker of ${thread} stays fenced until ${new Date(last?.until ?? Date.now()).toLocaleTimeString()}, or until \`nexus handback --cancel ${thread}\`` },
  }, async () => {
    last = await request(api, handbackRoutes.handback, { thread, body: { phase: "begin" } });
    return last.stopped ? last : undefined;
  });
}

/**
 * Keeps the fence up while the work moves: it asks again a third of the way to the fence's end, which is on the control
 * plane's clock, so at least each second and at most each third of a fence whichever way this clock is off. Before each
 * ask it checks that the fence still holds, since a begin after a cancel, or after the fence's end passed, would set a
 * new one over a worker that ran meanwhile. `held` throws once the fence lifted or an ask failed; `stop` asks no more,
 * and waits for an ask under way, so none lands after an end or a cancel.
 */
function holding(api: Api, thread: string, first: HandbackFence) {
  let failed: Error | null = null;
  let until = first.until;
  let asking: Promise<void> = Promise.resolve();
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const lapsed = async () => {
    if ((await request(api, threadRoutes.show, { thread })).worker?.state !== "handing-back") throw new Error("its fence was lifted, by a cancel or as its end passed");
  };
  const later = (until: number) => {
    if (!stopped) timer = setTimeout(renew, Math.min(fenceMs / 3, Math.max(1_000, (until - Date.now()) / 3)));
  };
  const renew = () => {
    asking = (async () => {
      await lapsed();
      const fence = await request(api, handbackRoutes.handback, { thread, body: { phase: "begin" } });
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
    /**
     * Renews the fence once more, once the lease is stopped, and answers the control plane's time then, which is when
     * the fence it set lifts, less its length.
     */
    async now(): Promise<number> {
      await lapsed();
      const fence = await request(api, handbackRoutes.handback, { thread, body: { phase: "begin" } });
      if (!fence.stopped) throw new CliError("failed", `the worker of ${thread} runs its session again, so it may have changed the work since it was copied`);
      until = fence.until;
      return fence.until - fenceMs;
    },
  };
}

/** How long after a handback sends its end an archive may still be that end's, as a rerun after a crash tells it. */
const endSentMs = 60_000;

const short = (commit: string) => commit.slice(0, 12);

export const handbackCommands: Readonly<Record<string, Command>> = {
  handback: {
    help: [
      "  nexus handback <thread> [--path P] [--worktree DIR] [--branch NAME] [--keep]",
      "    moves a thread's work back to this checkout: its branch with its unpushed commits, what is staged and unstaged, and the untracked files that are not ignored",
      "    the checkout must be clean, or as it was when it handed the work off; --worktree DIR lands in a new worktree instead",
      "    it fences the thread's worker while the work moves, then archives the thread; --keep leaves the thread running and its worker resumes",
      "    --path P names the pylon worktree the work is in when it has several; --branch NAME lands on another branch",
      "    run again, it finishes a handback that stopped halfway. The conversation stays in the pylon",
      "  nexus handback --cancel <thread>",
      "    lifts the fence a handback that died left, and the thread's worker resumes",
    ],
    thread: true,
    args: [1, 1],
    options: { path: { type: "string" }, worktree: { type: "string" }, branch: { type: "string" }, keep: { type: "boolean" }, cancel: { type: "boolean" } },
    async run(api, [id], v, _follow, { io, connect }) {
      const thread = id!;
      if (v.cancel === true) {
        if (v.path !== undefined || v.worktree !== undefined || v.branch !== undefined || v.keep !== undefined) throw new UsageError("--cancel lifts a fence and copies nothing, so it takes no other flag");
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
      const fetched = await fetchedOf(top, thread);
      if (t.status === "deleted") throw new UsageError(`thread ${thread} is deleted, and its pylon's disk with it, so it has no work to hand back`);
      if (t.status === "archived") {
        // Only the archive a handback's end made, as this checkout recorded it, has the work here. After --keep, an
        // unarchive or a cancel the thread went on.
        let ended = await endedOf(top, thread);
        const begun = await landingOf(top, thread);
        const ending = await endingOf(top, thread);
        // A run that died after it sent its end, before it recorded the archive: an archive made from its fence's set to a
        // minute after the end was sent is its end's, as nothing else could change the work then but a person's cancel or
        // unarchive within that minute. One fence holds one end, so an ended archive in the same window means it is spent.
        const within = (at: number | undefined) => ending !== null && at !== undefined && ending.from <= at && at <= ending.until;
        if ((ended === null || ended.archivedAt !== t.archivedAt) && within(t.archivedAt) && !within(ended?.archivedAt)) {
          ended = { head: ending!.head, archivedAt: t.archivedAt! };
          const scratch = await mkdtemp(join(tmpdir(), "nexus-handback-"));
          await record(top, refsOf(thread).ended, ended, scratch).finally(() => rm(scratch, { recursive: true, force: true }));
          await git(top, ["update-ref", "-d", refsOf(thread).ending]);
        }
        if (ended === null || ended.archivedAt !== t.archivedAt) {
          throw new UsageError(`thread ${thread} is archived, and no handback here recorded archiving it${begun === null ? "" : `. A landing of it began in ${begun.dir}, which holds part of it or all`}. \`nexus unarchive ${thread}\` brings it back, and then nexus handback ${begun === null ? "can" : "finishes the landing"}${begun === null ? "" : `, or \`git update-ref -d ${refsOf(thread).landing}\` keeps ${begun.dir} as it is`}`);
        }
        // A run that died after it recorded its end left these.
        await git(top, ["update-ref", "-d", refsOf(thread).ending]);
        if (begun !== null) await git(top, ["update-ref", "-d", refsOf(thread).landing]);
        return { json: { thread, landed: "before", head: ended.head }, text: `Thread ${thread} was handed back already: ${refsOf(thread).root} holds its work, at ${short(ended.head)}, so nothing was done.` };
      }
      const worker = shown.worker;
      if (worker === undefined) throw new UsageError(`thread ${thread} has no worker, so it has no work to hand back`);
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
        const fenced = await fence(api, io, thread).catch(async (err: unknown) => {
          if (err instanceof CliError && err.status === 409) throw err;
          throw await lifted(api, top, thread, dir, err);
        });
        const lease = holding(api, thread, fenced);
        let snap: HandbackSnapshot;
        let branch: string;
        let landed: "now" | "before" = "now";
        try {
          // An end recorded as sent by an earlier run is not this run's.
          await git(top, ["update-ref", "-d", refsOf(thread).ending]);
          snap = await snapshotIn(connect, thread, str(v, "path") ?? null);
          await fetchSnapshot(top, thread, snap, await execCommand(v, io.env));
          await lease.held();
          if (begun !== null) {
            if (!sameState(begun.git, snap.git)) {
              throw new UsageError(`a handback of ${thread} began landing another state of the thread in ${dir}, and the thread has changed since, as after its fence was lifted. ${dir} holds part of that landing: look it over, then delete ${refsOf(thread).landing} with git update-ref -d, and run nexus handback again`);
            }
            branch = begun.branch;
            await land(top, thread, begun, true, scratch);
          } else {
            branch = branchGiven ?? snap.branch;
            await lease.held();
            // Measured again, as the person may have changed the folder while the work moved, and last before it lands.
            const state = fresh ? null : await measured();
            if (state !== null && sameState(state, snap.git) && await gitOr(dir, ["symbolic-ref", "--quiet", "HEAD"], null) === `refs/heads/${branch}`) landed = "before";
            else {
              if (fresh && await occupied(dir)) throw new UsageError(`${dir} was empty when the handback began, and something was put in it while the work moved. Name a new folder`);
              await land(top, thread, { dir, branch, git: snap.git, untracked: fresh ? {} : Object.fromEntries(await objectsIn(dir, await untrackedIn(dir), scratch)), ignored: fresh ? [] : await ignoredIn(dir) }, false, scratch);
            }
          }
          // Stopped first, so no ask starts after the check.
          await lease.stop();
          await lease.held();
          if (!kept) {
            // Recorded before the end is sent, so a rerun after a crash knows the archive it finds by when it was made.
            const at = await lease.now();
            await record(top, refsOf(thread).ending, { head: snap.git.head, from: fenced.until - fenceMs, until: at + endSentMs }, scratch);
          }
        } catch (err) {
          await lease.stop();
          throw await lifted(api, top, thread, dir, err);
        }

        const to = { host: thisHost(), path: dir };
        await request(api, handbackRoutes.handback, { thread, body: kept ? { phase: "cancel" } : { phase: "end", to } }).catch((err: unknown) => {
          const failure = err instanceof CliError ? err : new CliError("failed", (err as Error).message);
          const until = new Date(lease.until()).toLocaleString();
          throw new CliError(failure.kind, `${failure.message}\nThe work landed in ${dir}, and the worker of ${thread} stays fenced until ${until}. ${kept
            ? `\`nexus handback --cancel ${thread}\` lets it go on`
            : `Run nexus handback again to archive the thread, or \`nexus handback --cancel ${thread}\` to let its worker go on`}`, failure.status, failure.code);
        });
        // The archive the end made is what a rerun finds handed back.
        if (!kept) {
          await record(top, refsOf(thread).ended, { head: snap.git.head, archivedAt: (await request(api, threadRoutes.show, { thread })).thread.archivedAt }, scratch);
          await git(top, ["update-ref", "-d", refsOf(thread).ending]);
        }
        // Last, once the thread is archived or goes on: until then a rerun finishes the landing as it began.
        await git(top, ["update-ref", "-d", refsOf(thread).landing]);
        if (snap.dropped.length > 0) io.stderr.write(`Left in the pylon, as links that point outside its worktree: ${snap.dropped.join(", ")}\n`);
        return {
          json: { thread, from: snap.path, to, branch, head: snap.git.head, dropped: snap.dropped, landed, kept },
          text: [
            `${landed === "now" ? `Handed back ${thread} to` : `${thread}'s work was in`} ${to.host}:${dir}${landed === "now" ? "" : " already"}: branch ${branch} at ${short(snap.git.head)}, with what is staged, unstaged and untracked in the pylon's ${snap.path}`,
            kept ? `Thread ${thread} goes on, since --keep, and its worker resumes.` : `Thread ${thread} is archived, so the work continues here.`,
            "The conversation stays in the pylon: this nexus does not carry it back yet.",
          ].join("\n"),
        };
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
async function lifted(api: Api, top: string, thread: string, dir: string, err: unknown): Promise<CliError> {
  const failure = err instanceof CliError ? err : new CliError("failed", (err as Error).message);
  const said = failure.message.trimEnd();
  const make = (text: string) => new CliError(failure.kind, `${said}${/[.:]$/.test(said) ? "" : "."}\n${text}`, failure.status, failure.code);
  if (await gitOr(top, ["rev-parse", "--verify", "--quiet", refsOf(thread).landing], null) !== null) {
    return make(`A landing in ${dir} began, so the worker of ${thread} stays fenced. Run nexus handback again to finish it, or \`nexus handback --cancel ${thread}\` to let the worker go on`);
  }
  return await request(api, handbackRoutes.handback, { thread, body: { phase: "cancel" } }).then(
    () => make(`The fence of ${thread} is lifted, and its worker goes on.`),
    (cancel: Error) => make(`Lifting the fence of ${thread} failed too: ${cancel.message}. \`nexus handback --cancel ${thread}\` lifts it`),
  );
}
