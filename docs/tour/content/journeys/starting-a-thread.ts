import type { Journey } from "../../src/lib/tour/types.ts";

export const startingAThread: Journey = {
  id: "starting-a-thread",
  title: "Starting a thread",
  summary:
    "From `nexus start` on the Mac to a pylon that runs: one request, one transaction, one job.",
  steps: [
    {
      id: "one-request",
      label: "Request",
      title: "The CLI sends one request",
      lead: `You run \`nexus start --project hello --message "Say hello"\`. The **CLI** turns the flags into a brief and posts it. That one request carries both the thread and its first message.`,
      calls: [
        {
          from: "cli",
          to: "api",
          label: "POST /v1/threads",
          does: "Posts the brief to `/v1/threads`. The answer is the new thread, and the CLI prints its ID."
        }
      ],
      points: [
        "The CLI checks the brief with the same rules the API uses, so a bad flag fails before anything is sent."
      ],
      callout: {
        kind: "watch-out",
        text: "A start is safe to repeat only with `--request-id`. The same ID answers the same thread. Without one, a second start makes a second thread."
      },
      code: [
        { path: "src/cli/commands/start.ts", symbol: "startCommands" },
        { path: "src/cli/brief.ts", symbol: "briefOf" }
      ]
    },
    {
      id: "who-is-calling",
      label: "Who",
      title: "The API asks which machine is calling",
      lead: "Before it does anything else, the **Control API** finds out who sent the request. It asks tailscaled which machine owns the other end of the connection, then works out what that machine may do.",
      calls: [
        {
          from: "api",
          to: "tailnet",
          label: "whois of the caller",
          does: "Asks who owns the other end of the connection, and gets a tailnet node ID."
        },
        {
          from: "api",
          to: "registry",
          label: "is it a node?",
          does: "Checks whether that ID belongs to a registered node."
        }
      ],
      points: [
        "A caller is a person if it is on the allowed list and is neither the control node nor a registered node. The API works this out again on every request.",
        "Starting a thread takes a person, so a node or a pylon gets a 403.",
        "The route also starts a turn, so a control plane that is draining for a deploy refuses it."
      ],
      callout: {
        kind: "key-idea",
        text: "For a person there are no tokens and no logins. The machine is the identity, so any program on an admitted laptop is the person."
      },
      code: [
        { path: "src/control/api/access.ts", symbol: "apiAccess" },
        { path: "src/node-base/tailscaled.ts", symbol: "localApiWhois" }
      ]
    },
    {
      id: "check-and-place",
      label: "Place",
      title: "Checked, placed, matched to a template",
      lead: "The **thread starter** makes three decisions: whether the start may go ahead, which node gets the pylon, and how the pylon will boot.",
      calls: [
        { from: "api", to: "threads", does: "Passes the start on to the thread starter." },
        {
          from: "threads",
          to: "registry",
          label: "nodes · pylons · image",
          does: "Reads the nodes, their pylons and the current pylon image, to check the start and pick a node."
        },
        {
          from: "threads",
          to: "github",
          does: "Reads the project's `.nexus/setup`, which a template must match."
        }
      ],
      points: [
        "**Checked.** An unknown project, a node that does not exist, and a start when no pylon image is current are all refused.",
        "**Placed.** With `auto`, a node must be online, hold the current image and the project's secrets, and have disk and memory to spare. The one with the most memory left wins.",
        "**Matched.** A template is a disk that already has the checkout and the result of the project's setup script. If one matches, the pylon starts from a copy of it. If not, it boots fresh and runs the setup."
      ],
      callout: {
        kind: "watch-out",
        text: "A start that finds no room is refused. It does not wait. Only a start with `--after` and the items of a pipeline wait in a queue."
      },
      code: [
        { path: "src/control/threads.ts", symbol: "threadStarter" },
        { path: "src/control/placement.ts", symbol: "placeAuto" },
        { path: "src/control/templates.ts", symbol: "chooseTemplate" }
      ]
    },
    {
      id: "one-transaction",
      label: "Records",
      title: "A conversation, then one transaction",
      lead: "Now the thread is written down. The **harness** creates its conversation, and one transaction puts the thread and its pylon in the **registry**. No machine has been touched yet.",
      calls: [
        { from: "threads", to: "harness", does: "Creates the thread's conversation first." },
        {
          from: "threads",
          to: "registry",
          label: "thread + pylon rows",
          does: "Writes two rows: the thread, with who started it and where it was placed, and its pylon, with everything a boot needs."
        }
      ],
      points: [
        "What the pylon *should* be is not stored. The reconcile loop works it out each time it looks, from when the agent and the person were last active.",
        "So no job is sent here. The thread starter only wakes the loop for that node."
      ],
      code: [
        { path: "src/control/thread-store.ts", symbol: "threadStore" },
        { path: "src/control/reconcile.ts", symbol: "desiredPhase" }
      ]
    },
    {
      id: "first-message",
      label: "Message",
      title: "The message arrives before the pylon",
      lead: "Still inside the same request, the **API** hands the first message to the **harness**. The agent loop runs on the control plane, so the message is safe there before any pylon exists.",
      calls: [
        {
          from: "api",
          to: "harness",
          label: "submit the brief",
          does: "Hands over the message, then answers the CLI with the thread."
        }
      ],
      points: [
        "The harness does not call the model yet. Before a run's first model request it saves a snapshot of the checkout, so it waits until the registry says the pylon runs.",
        "It waits for up to five minutes. After that it goes on without the snapshot."
      ],
      code: [
        { path: "src/control/api/thread-routes.ts", symbol: "threadRoutes" },
        { path: "src/control/locator.ts", symbol: "registryLocator" }
      ]
    },
    {
      id: "a-job",
      label: "Job",
      title: "The loop turns the row into a job",
      lead: "So far there are only rows. The **reconcile loop** sees a pylon that should run and does not, decides on a spawn job, and sends it to the node's **probe**.",
      calls: [
        {
          from: "reconciler",
          to: "registry",
          label: "read · save the job",
          does: "Reads the node's pylons, and saves the job to the pylon's row before it sends it."
        },
        {
          from: "reconciler",
          to: "probe",
          label: "PUT the spawn job",
          does: "Sends the job. It expires after 30 seconds, so a late copy cannot arrive after a newer decision."
        }
      ],
      facts: [
        { label: "A pass, at least every", value: "5 s" },
        { label: "A job expires after", value: "30 s" },
        { label: "Retries wait", value: "5, 15, 45, 120 s" },
        { label: "The pylon is failed after", value: "5 failures" }
      ],
      points: [
        "The loop passes over a node when it is woken, after every event from the node's probe, and every 5 seconds.",
        "For each pylon it goes down a list of rules in order. Node offline? Wait. A job already in flight? Wait. The node lacks the image? Fetch it from another node. Otherwise: spawn.",
        "A job that fails is tried again. After five failures the pylon stays failed until a person retries it.",
        "A failure that a retry cannot fix, such as a setup script that failed, fails the pylon at once."
      ],
      code: [
        { path: "src/control/loop.ts", symbol: "startLoop" },
        { path: "src/control/reconcile.ts", symbol: "planPylon" }
      ]
    },
    {
      id: "the-probe-runs-it",
      label: "Spawn",
      title: "The probe runs the job",
      lead: "The **probe** takes the job, checks that the node can carry it, and tells its **backend** to make sure the pylon runs. The backend creates the VM.",
      calls: [
        {
          from: "probe",
          to: "backend",
          label: "make sure it runs",
          does: "Checks the secrets and the disk, then asks for a running pylon. A spawn has five minutes."
        }
      ],
      points: [
        "The probe takes one job for a pylon at a time. It answers a job it already knows as accepted, so a repeated send is harmless.",
        "The backend creates a VM named after the pylon, and the VM's controller boots it through Gondolin.",
        "A start from a template copies the template's disk, and may take a VM that was booted ahead of time."
      ],
      code: [
        { path: "src/probe/jobs.ts", symbol: "createJobTable" },
        { path: "src/probe/run.ts", symbol: "runJob" },
        { path: "src/backends/pylon-vm/pylon-vm-backend.ts", symbol: "createPylonVmBackend" }
      ]
    },
    {
      id: "inside-the-pylon",
      label: "Boot",
      title: "What boots inside the pylon",
      lead: "Inside the new VM, the boot sets up the agent's surroundings, puts the checkout in place, and starts the project's services. Then the pylon is running.",
      calls: [
        {
          from: "backend",
          to: "herdr-core",
          does: "A boot hook signs the agents in, sets the git identity, and starts Herdr Core."
        },
        {
          from: "backend",
          to: "workspace",
          label: "clone · .nexus/setup",
          does: "Puts the checkout in place and runs the project's script: `.nexus/setup` on a fresh boot, `.nexus/resume` from a template."
        },
        {
          from: "workspace",
          to: "github",
          label: "fetch one branch",
          does: "A fresh boot fetches one branch of the repository. A boot from a template fetches only when the template lacks the commit."
        }
      ],
      points: [
        "Before anything else, the backend writes three small files that tell the agent about its pylon, and the placeholders for its secrets. Another hook pulls your dotfiles.",
        "`.nexus/setup` has 20 minutes.",
        "A boot from a template only moves the checkout to the right commit before it runs `.nexus/resume`."
      ],
      callout: {
        kind: "good-to-know",
        text: "The daemon that runs the agent's tools is not part of the boot. The harness's first tool call starts it."
      },
      code: [
        { path: "src/backends/pylon-boot.ts", symbol: "bootHooks" },
        { path: "src/backends/pylon-boot.ts", symbol: "diskSetup" }
      ]
    },
    {
      id: "it-runs",
      label: "Running",
      title: "The control plane learns it runs",
      lead: "The **probe** reports that the job ended, and the **registry** now says the pylon runs. The agent's first model request, which has waited since the message arrived, goes out.",
      calls: [
        {
          from: "reconciler",
          to: "probe",
          label: "the observe stream",
          back: true,
          does: "The loop holds one long request open to each probe. The probe writes an event on it whenever a job ends, and a full snapshot every 60 seconds."
        },
        {
          from: "reconciler",
          to: "registry",
          label: "observed: running",
          does: "Stores what the probe observed: the pylon runs."
        },
        {
          from: "harness",
          to: "probe",
          label: "the first tool call",
          does: "The harness stops waiting. Its tool calls can now reach the pylon, through the probe."
        }
      ],
      points: [
        "The boot counts as activity, so the clocks that pause an idle pylon start now."
      ],
      code: [
        { path: "src/control/reconcile.ts", symbol: "ingest" },
        { path: "src/probe/pylon-facts.ts", symbol: "createPylonStates" }
      ]
    },
    {
      id: "recap",
      label: "Recap",
      title: "One request, one transaction, one job",
      lead: "The request made two rows and handed the agent its message. Nothing in it touched a machine. The rest happened because a loop noticed.",
      points: [
        "The reconcile loop saw a pylon that should run and did not, and sent a job.",
        "The probe ran the job, and reported back on a stream the control plane had opened.",
        "Every change to a pylon goes this way: something changes what should be true, and the loop makes it true."
      ],
      recap: true
    }
  ]
};
