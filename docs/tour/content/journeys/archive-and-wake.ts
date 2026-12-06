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
      title: "Archiving only sets what should be true",
      lead: "`nexus archive` sets the thread's status in the **registry** and wakes the **reconcile loop**. That is all the request does. What the thread's pylon, its microVM, should be is never stored. The loop works it out each time it looks.",
      calls: [
        {
          from: "cli",
          to: "api",
          label: "POST …/archive",
          does: "Asks the API to archive the thread."
        },
        {
          from: "api",
          to: "registry",
          label: "status: archived",
          does: "Sets the thread's status to archived."
        },
        { from: "api", to: "reconciler", does: "Wakes the loop's pass over the pylon's node." }
      ],
      points: [
        "**Archived.** The pylon should be paused. Once its hold is up and its token usage is read and backed up, it should be deleted. An unarchive then boots a fresh pylon, without the unpushed work.",
        "**Open.** The pylon should run while a turn runs, for 5 minutes after the agent was last active, and for 20 minutes after a person was. After that it should be paused too, and no event has to say so."
      ],
      facts: [
        { label: "Runs on after the agent", value: "5 min" },
        { label: "Runs on after a person", value: "20 min" },
        { label: "Disk kept, person's thread", value: "24 hours" },
        { label: "Disk kept, Nexus's thread", value: "1 hour" }
      ],
      code: [
        { path: "src/control/reconcile.ts", symbol: "desiredPhase" },
        { path: "src/control/api/thread-routes.ts", symbol: "threadRoutes" }
      ]
    },
    {
      id: "the-pause-job",
      label: "Compare",
      title: "The loop compares, and sends a pause",
      lead: "The **probe**, the agent on each machine that runs pylons, reports what it observes. The **reconcile loop** sets that beside what should be: should be paused, observed running. So it sends a pause job.",
      calls: [
        {
          from: "reconciler",
          to: "probe",
          label: "the observe stream",
          back: true,
          does: "The probe's observations arrive on the stream the loop holds open."
        },
        { from: "reconciler", to: "registry", does: "Writes the observations to the registry." },
        {
          from: "reconciler",
          to: "probe",
          label: "PUT the pause job",
          does: "Sends the pause job. It expires after 30 seconds, so a delayed pause cannot arrive after a newer decision to wake."
        }
      ],
      code: [
        { path: "src/control/reconcile.ts", symbol: "planPylon" },
        { path: "src/control/loop.ts", symbol: "startLoop" }
      ]
    },
    {
      id: "pausing",
      label: "Pause",
      title: "Sessions recorded, then the VM stops",
      lead: "The **probe** writes down the pylon's sessions, then has the **VM backend** pause it. The disk is kept. The memory is not, so every process ends.",
      calls: [
        {
          from: "probe",
          to: "herdr-core",
          label: "record the sessions",
          does: "Records the sessions while the guest still runs: which terminals there are and what runs in each."
        },
        {
          from: "probe",
          to: "backend",
          label: "make sure it is paused",
          does: "The backend stops the services, closes the terminals, takes a checkpoint of the disk, and stops the VM."
        }
      ],
      points: ["The pylon's previews stay published, so their addresses keep working."],
      code: [
        { path: "src/probe/run.ts", symbol: "runJob" },
        { path: "src/backends/backend.ts", symbol: "VmBackend" }
      ]
    },
    {
      id: "activity",
      label: "Activity",
      title: "Nothing sends a wake",
      lead: "Activity moves a timestamp forward. The next time the **reconcile loop** looks, the pylon should run again. Some things do not count as activity, on purpose.",
      calls: [
        {
          from: "cli",
          to: "api",
          label: "a message · an attach",
          does: "A message or an attach comes in through the API. Each counts as activity."
        },
        {
          from: "browser",
          to: "previews",
          label: "a visit",
          does: "A visit to a preview counts as well."
        },
        {
          from: "api",
          to: "registry",
          label: "a person was active",
          does: "Records the activity: a person was active."
        }
      ],
      points: [
        "A turn of the agent counts as activity too. So do opening a thread's page and reading its files.",
        "What an open page does by itself does not count. Its refreshes wake nothing, so a page left open lets the pylon sleep.",
        "The reads the control plane makes by itself do not count.",
        "`nexus exec` does not count. It is refused unless the pylon runs.",
        "An archived thread ignores all of it. Only unarchiving wakes it for work."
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
      title: "A wake is a spawn from the checkpoint",
      lead: "The pylon should run, and it is observed stopped with a checkpoint. So the **reconcile loop** sends a spawn job, and the pylon comes back with its disk, its services and its sessions.",
      calls: [
        {
          from: "reconciler",
          to: "probe",
          label: "PUT the spawn job",
          does: "Sends a spawn job whose source is that checkpoint."
        },
        {
          from: "probe",
          to: "backend",
          label: "make sure it runs",
          does: "Tells the backend to make sure the pylon runs. The backend boots the VM from the checkpoint."
        },
        {
          from: "backend",
          to: "herdr-core",
          does: "The boot hooks run, and Herdr Core, which hosts the pylon's terminals, starts."
        },
        {
          from: "backend",
          to: "workspace",
          label: ".nexus/resume · services",
          does: "Runs `.nexus/resume` and starts the services again."
        },
        {
          from: "probe",
          to: "herdr-core",
          label: "relaunch the sessions",
          does: "Relaunches the sessions. Herdr Core restores each shell in place, at the same address, and an agent is resumed in the shell it had."
        }
      ],
      points: ["A terminal you left attached is the same terminal when you return."],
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
      title: "Deleting is the same loop, to the end",
      lead: "`nexus delete` goes through the same **reconcile loop** as an archive. This time the **probe** removes the pylon for good: its previews, its VM and its disk.",
      calls: [
        {
          from: "cli",
          to: "api",
          label: "DELETE the thread",
          does: "Asks the API to delete the thread."
        },
        {
          from: "api",
          to: "registry",
          label: "status: deleted",
          does: "Sets the thread's status to deleted. The API then ends the thread's streams and terminals, and wakes the loop."
        },
        {
          from: "reconciler",
          to: "probe",
          label: "PUT the delete job",
          does: "Sends the delete job."
        },
        {
          from: "probe",
          to: "previews",
          label: "unpublish",
          does: "Takes the pylon's previews down."
        },
        {
          from: "probe",
          to: "backend",
          label: "make sure it is gone",
          does: "Tells the backend to remove the VM and its disk."
        }
      ],
      points: [
        "The loop is done only when the node no longer lists the pylon and no preview leads to it.",
        "Pylons are ephemeral. Nexus keeps no copy, so what matters has to be pushed before the delete."
      ],
      code: [
        { path: "src/control/reconcile.ts", symbol: "deleteAttempts" },
        { path: "src/control/tick.ts", symbol: "tick" }
      ]
    },
    {
      id: "recap",
      label: "Recap",
      title: "Wanted, observed, and one loop between them",
      lead: "Archive, wake and delete are the same mechanism as a start.",
      points: [
        "A request or a clock changes what the pylon should be.",
        "The probe says what it is.",
        "The reconcile loop sends the job that closes the gap, and tries again if the job fails.",
        "So a pylon wakes whichever way you come back to it: a message, a terminal, or a preview's address."
      ],
      recap: true
    }
  ]
};
