import type { Journey } from "../../src/lib/tour/types.ts";

export const archiveAndWake: Journey = {
  id: "archive-and-wake",
  title: "Archive and wake",
  summary:
    "A pylon pauses when nobody needs it and comes back with its disk, its services and its sessions.",
  steps: [
    {
      id: "what-should-be",
      label: "Wanted",
      kind: "storage",
      title: "Archiving only changes what should be true",
      body: `\`nexus archive\` sets the thread's status in the registry and wakes the reconcile loop. That is all the request does.

What a pylon should be is never stored. The loop works it out each time it looks. An archived thread's pylon should be paused. After 24 hours, once its token usage is read and backed up, it should be deleted, and an unarchive then boots a fresh pylon without the unpushed work. An open thread's pylon should run while a turn runs, for 5 minutes after the agent was last active, and for 20 minutes after a person was. After that it should be paused too, and no event has to say so.`,
      calls: [
        { from: "cli", to: "api", label: "POST …/archive" },
        { from: "api", to: "registry", label: "status: archived" },
        { from: "api", to: "reconciler" }
      ],
      code: [
        { path: "src/control/reconcile.ts", symbol: "desiredPhase" },
        { path: "src/control/api/thread-routes.ts", symbol: "threadRoutes" }
      ]
    },
    {
      id: "the-pause-job",
      label: "Compare",
      kind: "background",
      title: "The loop compares, and sends a pause",
      body: `The probe's observations arrive on the stream the loop holds open. The loop writes them to the registry and sets them beside what should be: should be paused, observed running. So it sends a pause job.

The job expires after 30 seconds. A pause that was delayed on the way cannot arrive after a newer decision to wake.`,
      calls: [
        { from: "reconciler", to: "probe", label: "the observe stream", back: true },
        { from: "reconciler", to: "registry" },
        { from: "reconciler", to: "probe", label: "PUT the pause job" }
      ],
      code: [
        { path: "src/control/reconcile.ts", symbol: "planPylon" },
        { path: "src/control/loop.ts", symbol: "startLoop" }
      ]
    },
    {
      id: "pausing",
      label: "Pause",
      kind: "call",
      title: "The probe records the sessions and stops the VM",
      body: `While the guest still runs, the probe writes down its sessions: which terminals there are and what runs in each. Then the backend stops the services, closes the terminals, takes a checkpoint of the disk, and stops the VM.

The disk is kept. The memory is not, so every process ends. The pylon's previews stay published, so their addresses keep working.`,
      calls: [
        { from: "probe", to: "herdr-core", label: "record the sessions" },
        { from: "probe", to: "backend", label: "make sure it is paused" }
      ],
      code: [
        { path: "src/probe/run.ts", symbol: "runJob" },
        { path: "src/backends/backend.ts", symbol: "VmBackend" }
      ]
    },
    {
      id: "activity",
      label: "Activity",
      kind: "insight",
      title: "Nothing sends a wake. Activity changes what should be true",
      body: `A message, an attach, a visit to a preview and a turn of the agent all count as activity. Activity moves a timestamp forward, and the next time the loop looks, the pylon should run again.

Some things do not count, on purpose. \`nexus exec\` is refused unless the pylon runs. Opening a thread's page counts, and so does reading its files. What an open page does by itself does not: its refreshes wake nothing, so a page left open lets the pylon sleep. Nor do the reads the control plane makes by itself. And an archived thread ignores all of it: only unarchiving wakes it for work.`,
      calls: [
        { from: "cli", to: "api", label: "a message · an attach" },
        { from: "browser", to: "previews", label: "a visit" },
        { from: "api", to: "registry", label: "a person was active" }
      ],
      callout: {
        kind: "key-idea",
        text: "No job says wake. Even `nexus wake` only records that a person is active. There is only what should be true, and a loop that makes it true."
      },
      code: [
        { path: "src/control/api/pylon-access.ts", symbol: "pylonAccess" },
        { path: "src/control/reconcile.ts", symbol: "ingest" }
      ]
    },
    {
      id: "waking",
      label: "Wake",
      kind: "call",
      title: "A spawn from the checkpoint brings everything back",
      body: `Should run, observed stopped with a checkpoint: the loop sends a spawn job whose source is that checkpoint. The backend boots the VM from it, runs the boot hooks and \`.nexus/resume\`, and starts the services again.

Then the sessions come back. Herdr Core restores each shell in place, at the same address. An agent is resumed in the shell it had, so a terminal you left attached is the same terminal when you return.`,
      calls: [
        { from: "reconciler", to: "probe", label: "PUT the spawn job" },
        { from: "probe", to: "backend", label: "make sure it runs" },
        { from: "backend", to: "workspace", label: ".nexus/resume · services" },
        { from: "backend", to: "herdr-core" },
        { from: "probe", to: "herdr-core", label: "relaunch the sessions" }
      ],
      callout: {
        kind: "good-to-know",
        text: "A session that cannot be restored does not fail the wake. It stays on the list for the next one."
      },
      code: [
        { path: "src/probe/guest/session-wake.ts", symbol: "finishRelaunch" },
        { path: "src/backends/pylon-boot.ts", symbol: "resumeCommands" }
      ]
    },
    {
      id: "delete",
      label: "Delete",
      kind: "call",
      title: "Deleting is the same loop, to the end",
      body: `\`nexus delete\` sets the status, ends the thread's streams and terminals, and wakes the loop. The loop sends a delete job. The probe takes the previews down and tells the backend to remove the VM and its disk.

The loop is done only when the node no longer lists the pylon and no preview leads to it. Pylons are ephemeral: Nexus keeps no copy, so what matters has to be pushed before the delete.`,
      calls: [
        { from: "cli", to: "api", label: "DELETE the thread" },
        { from: "api", to: "registry", label: "status: deleted" },
        { from: "reconciler", to: "probe", label: "PUT the delete job" },
        { from: "probe", to: "previews", label: "unpublish" },
        { from: "probe", to: "backend", label: "make sure it is gone" }
      ],
      code: [
        { path: "src/control/reconcile.ts", symbol: "deleteAttempts" },
        { path: "src/control/tick.ts", symbol: "tick" }
      ]
    },
    {
      id: "recap",
      label: "Recap",
      kind: "recap",
      title: "Wanted, observed, and one loop between them",
      body: `Archive, wake and delete are the same mechanism as a start. A request or a clock changes what the pylon should be. The probe says what it is. The reconcile loop sends the job that closes the gap, and tries again if the job fails.

That is why a pylon wakes whichever way you come back to it: a message, a terminal, or a preview's address.`
    }
  ]
};
