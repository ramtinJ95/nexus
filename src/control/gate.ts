/**
 * Runs the repository's `.nexus/check`, its typecheck and full test suite, at a review round's head, for the merge
 * policy's "the typecheck and the full test suite pass". The live check runs the repository's `.nexus/verify` the same
 * way, in a verify pylon: one that asks for nested virtualization, so its script can boot the change as a small fleet.
 *
 * The check runs the pull request's own code, so nothing it can write may decide the verdict. Each run gets a fresh
 * check thread, a bare one with no agent, whose pylon clones the repository at the commit. The check is the process
 * of one raw pipe into that pylon, and its verdict is that process's exit status as the probe reports it, never a
 * file in the guest. Afterwards the thread is deleted, so no process the check left behind survives into a later
 * round, and no reviewer's pylon ever runs it.
 *
 * Only this process knows that it opened a run's pipe, so a check thread it holds no run for, as after a restart, may
 * have run something already. It is thrown away, and the check starts again in a fresh one.
 */
import { checkCaller, verifyCaller } from "./agent-protocol.ts";
import type { NodeName, ThreadId } from "../foundation/ids.ts";
import type { ByteStream } from "../protocol/streams.ts";
import type { ProbeError } from "../protocol/http.ts";
import type { ProbeClient } from "../protocol/client.ts";
import { runningProbe } from "./locator.ts";
import { lineWait } from "./placement-model.ts";
import { NoRoom, Refusal } from "./refusal.ts";
import type { Registry } from "./registry.ts";
import type { Thread } from "../contract/threads.ts";
import type { Start, StartRequest } from "./start-request.ts";
import { checkoutDir } from "../../images/pylon/nexus-contract.ts";

type GateRegistry = Pick<Registry, "nodes" | "projects" | "threads"> & { placement: Pick<Registry["placement"], "heldFor"> };

/** Nexus's live check runs dockerd, the verify-nexus stack and its Docker pylon in it, and has passed only at 4 CPUs and 8 GiB (nexus#388). */
const verifySize = { cpus: 4, memoryGiB: 8 };
/**
 * node --test runs one file fewer at once than the pylon has CPUs, so at the default 2 CPUs the suite runs file by file,
 * in 575 s. At 2 CPUs, 3 files at once took 239 s, bound by src/backends/pylon-vm/pylon-vm-backend.test.ts, which takes
 * 188 s by itself. At 4 CPUs the runner runs 3, and more CPUs cannot shorten that one file. A project sized over that
 * keeps its own CPUs.
 */
const checkCpus = 4;
const tailBytes = 6_000;
/** The pipe's exit status when the pylon was not fit to run the check, which says nothing of the change. */
const unfit = 125;
/** The shell's statuses for a command it cannot run or find, which the script also gives when it cannot start the check. */
const missing = new Set([126, 127]);
/** EX_TEMPFAIL, which a script gives for a failure a fresh run may not hit, such as a registry that timed out. */
const transient = 75;
const transientRuns = 3;
/**
 * Prints the environment Gondolin gave the guest's PID 1 from the image, its PATH and the egress proxy's CA among it,
 * which the probe's ssh pipe does not get. It is fixed at boot, before `.nexus/setup` ran, unlike /etc/profile.d.
 */
export const imageEnv = "sudo -n cat /proc/1/environ";

/** `$1` is the commit. The script replaces the shell, so the pipe's process is the script's and its status the script's. */
const scriptOf = (file: string, pylon: string) => `cd ${checkoutDir} || exit ${unfit}
[ "$(git rev-parse HEAD)" = "$1" ] || { echo "The ${pylon} pylon's checkout is not at $1."; exit ${unfit}; }
[ -x ${file} ] || { echo "The repository has no executable ${file} at $1."; exit 127; }
image=$(${imageEnv} | tr '\\0' '\\n')
[ -n "$image" ] || { echo "The ${pylon} pylon's image environment could not be read."; exit 127; }
set -f
IFS='
'
for v in $image; do case \${v%%=*} in HOME|PWD|OLDPWD|SHLVL|TERM) ;; *) export "$v" ;; esac; done
unset IFS
set +f
exec ./${file} </dev/null 2>&1`;

/**
 * What a run is: the script, who starts its pylon and how, and what becomes of the pylon afterwards. A check thread is
 * deleted. A verify pylon is archived, so the person can unarchive one to see what its live check left while its disk
 * is held, as diskHoldMs in reconcile.ts says.
 */
interface Gate { caller: string; role: "check" | "verify"; pylon: string; script: string; request(builder: Thread, branch: string, head: string, projectCpus: number): StartRequest; after: "deleted" | "archived" }
export const checkGate: Gate = {
  caller: checkCaller, role: "check", pylon: "check", script: scriptOf(".nexus/check", "check"), after: "deleted",
  request: (builder, branch, head, projectCpus) => ({
    project: builder.project, title: `Check of ${branch} at ${head.slice(0, 12)}`, branch, commit: head, resources: { cpus: Math.max(checkCpus, projectCpus) },
  }),
};
export const verifyGate: Gate = {
  caller: verifyCaller, role: "verify", pylon: "verify", script: scriptOf(".nexus/verify", "verify"), after: "archived",
  request: (builder, branch, head) => ({
    project: builder.project, title: `Live check of ${branch} at ${head.slice(0, 12)}`, node: "auto", branch, commit: head,
    resources: { ...verifySize, nestedVirtualization: true },
  }),
};

/**
 * A check run's state. `waiting` while its pylon boots, with `inLine` the planner's reason while it holds the boot in
 * its node's line, for memory or for its owner's cap, as a shared install does a start that cannot boot yet. `void`
 * when this run cannot give a verdict, because its pipe was lost, its pylon was unfit, the script exited 75, or this
 * process holds no run for the thread, so the thread goes and a fresh one starts. `unrunnable` when the pylon cannot
 * run the repository's check: its boot or `.nexus/setup` failed, it has no `.nexus/check`, a command the check needs is
 * missing, or the script exited 75 three runs in a row at the head. A fresh pylon would fail the same way.
 */
export type CheckState =
  | { kind: "waiting"; inLine?: string }
  | { kind: "running" | "void" }
  | { kind: "done"; passed: boolean; output: string }
  | { kind: "unrunnable"; output: string };

export interface CheckRuns {
  /**
   * Starts a fresh check thread at `head` on the PR's branch, in the builder's project and node, or a verify pylon on a
   * node that nests KVM, or says why the start was refused, and `room` when a node could take it once room frees.
   * With `ifRoom` it is refused when no node could take it once room frees, and on an install without people when no
   * node has room for it now. A shared install's start that waits for room is made, and its boot held in line.
   */
  start(builder: Thread, branch: string, head: string, ifRoom?: true): Promise<{ thread: ThreadId } | { refused: string; room: boolean }>;
  /** The run's state. A run whose pylon is up keeps it awake, and one whose pylon just came up opens its pipe. */
  step(thread: ThreadId, head: string): CheckState;
  /** The verdict the run gave, if it gave one, with no step. */
  result(thread: ThreadId): Extract<CheckState, { kind: "done" }> | null;
  /** Deletes the check thread and its pylon, or archives the verify pylon. Safe to repeat. */
  discard(thread: ThreadId): void;
}

type Run = { kind: "waiting" | "running"; output: Buffer } | { kind: "void" } | Extract<CheckState, { kind: "done" | "unrunnable" }>;

export function checkRuns(options: {
  registry: GateRegistry;
  probes: ReadonlyMap<NodeName, Pick<ProbeClient, "stream">>;
  startThread(start: Start): Promise<Thread>;
  wake(t: Thread): void;
  gate?: Gate;
  /** Hears of each run that ended with a verdict, or with none, so the review that waits on it steps at once. */
  ended?: (thread: ThreadId) => void;
}): CheckRuns {
  const { registry, probes, startThread, wake, gate = checkGate } = options;
  const runs = new Map<ThreadId, Run>();
  /** The transient runs in a row at each head. */
  const transients = new Map<string, number>();

  function open(t: Thread, head: string, probe: Pick<ProbeClient, "stream">) {
    const run: Run = { kind: "running", output: Buffer.alloc(0) };
    runs.set(t.id, run);
    const settle = (next: Run) => {
      if (runs.get(t.id) !== run) return;
      runs.set(t.id, next);
      if (next.kind !== "waiting") options.ended?.(t.id);
    };
    void (async () => {
      let stream: ByteStream;
      try {
        stream = await probe.stream(t.pylonId, ["sh", "-c", gate.script, gate.caller, head]);
      } catch (err) {
        // Nothing ran in a pylon that was not running, so the run may open its pipe again.
        if ((err as Partial<ProbeError>).code === "not-running") return settle({ kind: "waiting", output: Buffer.alloc(0) });
        return invalid(t.id, run);
      }
      try {
        await stream.close();
        for await (const chunk of stream) run.output = Buffer.concat([run.output, chunk]).subarray(-tailBytes);
        const end = await stream.done;
        const output = run.output.toString("utf8").trim();
        if (end.kind !== "exited" || end.code === unfit) return invalid(t.id, run);
        if (end.code === transient) {
          const tries = (transients.get(head) ?? 0) + 1;
          transients.set(head, tries);
          if (tries < transientRuns) return invalid(t.id, run);
        }
        transients.delete(head);
        if (end.code === transient) settle({ kind: "unrunnable", output: `The ${gate.pylon} exited ${transient}, a transient failure, ${transientRuns} runs in a row. The last printed:\n${output}` });
        else settle(missing.has(end.code) ? { kind: "unrunnable", output } : { kind: "done", passed: end.code === 0, output });
      } catch {
        // A pipe that failed partway, such as one closed before its EOF went out, may have run the check, so it says nothing.
        stream.abort();
        invalid(t.id, run);
      }
    })();
  }

  /** The run can give no verdict, so its pylon, which may have run something, goes at once. */
  function invalid(id: ThreadId, run: Run) {
    if (runs.get(id) !== run) return;
    runs.set(id, { kind: "void" });
    remove(id);
    options.ended?.(id);
  }

  function remove(id: ThreadId) {
    const t = registry.threads.thread(id);
    if (t === undefined || t.status === "deleted" || t.status === gate.after) return;
    registry.threads.setThreadStatus(id, gate.after);
    wake(t);
  }

  return {
    async start(builder, branch, head, ifRoom) {
      const projectCpus = registry.projects.project(builder.project)?.resources.cpus ?? 0;
      let t: Thread;
      try {
        t = await startThread({
          request: { near: registry.threads.pylon(builder.pylonId)!.node, ...gate.request(builder, branch, head, projectCpus), ...ifRoom && { ifRoom } }, caller: gate.caller, owner: builder.owner, role: gate.role,
        });
      } catch (err) {
        if (!(err instanceof Refusal)) throw err;
        return { refused: err.message, room: err instanceof NoRoom };
      }
      runs.set(t.id, { kind: "waiting", output: Buffer.alloc(0) });
      return { thread: t.id };
    },
    step(id, head) {
      const run = runs.get(id);
      const t = registry.threads.thread(id);
      if (run === undefined || t === undefined || t.status !== "active") return { kind: "void" };
      if (run.kind === "done" || run.kind === "void" || run.kind === "unrunnable") return run;
      const pylon = registry.threads.pylon(t.pylonId)!;
      if (pylon.failed !== null) return { kind: "unrunnable", output: `The ${gate.pylon} pylon did not boot: ${pylon.failed}` };
      // Agent activity keeps the pylon running while the check does.
      registry.threads.recordActivity(id, { agent: Date.now() });
      wake(t);
      if (run.kind === "running") return { kind: "running" };
      const probe = runningProbe(registry, probes, t, "work");
      if (probe !== null) open(t, head, probe);
      if (runs.get(id)!.kind === "running") return { kind: "running" };
      const inLine = lineWait(registry, pylon)?.why;
      return inLine === undefined ? { kind: "waiting" } : { kind: "waiting", inLine };
    },
    result(id) {
      const run = runs.get(id);
      return run?.kind === "done" && registry.threads.thread(id)?.status === "active" ? run : null;
    },
    discard(id) {
      runs.delete(id);
      remove(id);
    },
  };
}
