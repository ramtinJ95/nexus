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
import { handbackRoutes, type HandbackFence, type HandbackSnapshot } from "../../contract/handback.ts";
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
import { fetchedOf, fetchSnapshot, land, occupied, realDir, refsOf, refuseNewWork, snapshotLine, snapshotScript, stateOf } from "../handback-git.ts";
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
        return { json: lifted, text: `The handback fence of ${thread} is lifted, and its worker resumes.` };
      }
      const cwd = (io.cwd ?? process.cwd)();
      const branchGiven = str(v, "branch");
      // Every refusal this machine can make comes before the thread is touched.
      const top = await settledTop(cwd, "handback");
      if (branchGiven !== undefined && await gitOr(top, ["check-ref-format", "--branch", branchGiven], null) === null) throw new UsageError(`--branch ${branchGiven} is not a branch name git takes`);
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
        if (fetched === null) throw new UsageError(`thread ${thread} is archived, and its work was not handed back here. \`nexus unarchive ${thread}\` brings it back, and then nexus handback can`);
        return { json: { thread, landed: "before", head: fetched.head }, text: `Thread ${thread} was handed back already: ${refsOf(thread).root} holds its work, at ${short(fetched.head)}, so nothing was done.` };
      }
      const worker = shown.worker;
      if (worker === undefined) throw new UsageError(`thread ${thread} has no worker, so it has no work to hand back`);
      const given = str(v, "worktree");
      const dir = given === undefined ? top : await realDir(resolve(cwd, given));
      const resuming = fetched?.landing != null;
      const fresh = given !== undefined && !await occupied(dir);
      if (given !== undefined && !fresh) {
        const [own, common, ours] = await Promise.all([gitOr(dir, ["rev-parse", "--show-toplevel"], null), gitOr(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"], null), git(top, ["rev-parse", "--path-format=absolute", "--git-common-dir"])]);
        if (own === null || await realDir(own) !== dir || common === null || await realDir(common) !== await realDir(ours)) {
          throw new UsageError(`--worktree ${given} is a folder that is not empty and not a worktree of ${top}. Name a new folder`);
        }
      }
      const scratch = await mkdtemp(join(tmpdir(), "nexus-handback-"));
      try {
        const state = fresh || resuming ? null : await stateOf(dir, scratch);
        if (state !== null) await refuseNewWork(dir, state, worker.handoff?.git, fetched);
        const note = (text: string) => io.stderr.write(`${text}\n`);

        let snap: HandbackSnapshot;
        let branch: string;
        let landed: "now" | "before";
        // A begin refused fenced nothing, so there is no fence to lift.
        await fence(api, io, thread).catch(async (err: unknown) => {
          if (err instanceof CliError && err.status === 409) throw err;
          throw await lifted(api, top, thread, dir, err);
        });
        try {
          snap = await snapshotIn(connect, thread, str(v, "path") ?? null);
          await fetchSnapshot(top, thread, snap, await execCommand(v, io.env));
          branch = branchGiven ?? snap.branch;
          const there = state !== null && state.head === snap.git.head && state.index === snap.git.index && state.worktree === snap.git.worktree
            && await gitOr(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"], null) === branch;
          landed = there ? "before" : "now";
          if (!there) await land(top, dir, thread, branch, snap, state?.worktree ?? null);
        } catch (err) {
          throw await lifted(api, top, thread, dir, err);
        }

        const to = { host: thisHost(), path: dir };
        const kept = v.keep === true;
        await request(api, handbackRoutes.handback, { thread, body: kept ? { phase: "cancel" } : { phase: "end", to } });
        if (snap.dropped.length > 0) note(`Left in the pylon, as links that point outside its worktree: ${snap.dropped.join(", ")}`);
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
  const make = (text: string) => new CliError(failure.kind, `${failure.message}${/[.:]$/.test(failure.message) ? "" : "."}\n${text}`, failure.status, failure.code);
  if (await gitOr(top, ["rev-parse", "--verify", "--quiet", refsOf(thread).landing], null) !== null) {
    return make(`A landing in ${dir} began, so the worker of ${thread} stays fenced. Run nexus handback again to finish it, or \`nexus handback --cancel ${thread}\` to let the worker go on`);
  }
  return await request(api, handbackRoutes.handback, { thread, body: { phase: "cancel" } }).then(
    () => make(`The fence of ${thread} is lifted, and its worker goes on.`),
    (cancel: Error) => make(`Lifting the fence of ${thread} failed too: ${cancel.message}. \`nexus handback --cancel ${thread}\` lifts it`),
  );
}
