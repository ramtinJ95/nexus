/** A node's probe for the tests that run the reconcile loop behind the API: it boots what the loop spawns. */
import type { ImageId, JobId, NodeName, PylonId } from "../foundation/ids.ts";
import type { Job, JobStatus } from "../protocol/jobs.ts";
import type { CommandResult, PylonCommand } from "../protocol/commands.ts";
import type { NodeObservation, ProbeEvent, PylonObservation } from "../protocol/observations.ts";
import type { ProbeClient } from "../protocol/client.ts";
import { runningPylon, testObservation } from "./kit.ts";

type Opened = Extract<CommandResult, { kind: "open-session" }>;

/**
 * A probe of `node` that runs every job at once and boots each spawned pylon, recording the jobs and commands it
 * takes. It answers an open-session as `opens` does, with a terminal unless given, and takes no other command.
 */
export function bootingProbe(node: NodeName, image: ImageId, secrets: readonly string[], opens: (command: Extract<PylonCommand, { kind: "open-session" }>) => Promise<Opened> = async () => ({ kind: "open-session", terminal: "t1" })) {
  const jobs: Job[] = [];
  const commands: [PylonId, PylonCommand][] = [];
  const statuses = new Map<JobId, JobStatus>();
  const pylons = new Map<PylonId, PylonObservation>();
  const streams = new Set<(event: ProbeEvent | null) => void>();
  const observation = (): NodeObservation => testObservation(node, {
    artifacts: [image], pylons: [...pylons.values()], jobs: [...statuses.values()], grants: { secrets: [...secrets], gitSsh: true },
  });
  const emit = (event: ProbeEvent | null) => { for (const push of streams) push(event); };
  const probe = {
    node,
    async submit(env) {
      const known = statuses.get(env.jobId);
      if (known !== undefined) return { accepted: known };
      jobs.push(env.job);
      const subject = "pylonId" in env.job ? env.job.pylonId : "";
      const startedAt = new Date().toISOString();
      const running: JobStatus = { jobId: env.jobId, subject: subject as PylonId, kind: env.job.kind, state: "running", startedAt };
      statuses.set(env.jobId, running);
      setTimeout(() => {
        if (env.job.kind === "spawn") pylons.set(env.job.pylonId, runningPylon(env.job.pylonId, { liveHash: env.job.liveHash, bootedAt: new Date().toISOString(), sessions: [] }));
        const done: JobStatus = { jobId: env.jobId, subject: subject as PylonId, kind: env.job.kind, state: "succeeded", finishedAt: new Date().toISOString() };
        statuses.set(env.jobId, done);
        emit({ type: "job", status: done });
        emit({ type: "snapshot", observation: observation() });
      }, 5);
      return { accepted: running };
    },
    async job(jobId) { return statuses.get(jobId) ?? "unknown"; },
    async *observe(signal) {
      const queue: (ProbeEvent | null)[] = [{ type: "snapshot", observation: observation() }];
      let notify = () => {};
      const push = (event: ProbeEvent | null) => { queue.push(event); notify(); };
      streams.add(push);
      signal.addEventListener("abort", () => push(null));
      try {
        for (;;) {
          while (queue.length > 0) {
            const event = queue.shift()!;
            if (event === null) return;
            yield event;
          }
          await new Promise<void>((resolve) => { notify = resolve; });
        }
      } finally {
        streams.delete(push);
      }
    },
    async command(pylonId, command) {
      commands.push([pylonId, command]);
      if (command.kind === "open-session") return await opens(command);
      throw new Error(`the fake probe takes no ${command.kind} command`);
    },
  } satisfies Partial<ProbeClient>;
  return { probe: probe as unknown as ProbeClient, observation, jobs, commands };
}
