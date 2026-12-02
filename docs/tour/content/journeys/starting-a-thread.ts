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
      kind: "call",
      title: "The CLI sends one request",
      body: `You run \`nexus start --project hello --message "Say hello"\`. The CLI builds a brief from the flags and checks it with the same rules the API uses, so a bad flag fails before anything is sent. Then it posts the brief to \`/v1/threads\`.

That one request carries the thread and its first message. The answer is the new thread, and the CLI prints its ID.`,
      calls: [{ from: "cli", to: "api", label: "POST /v1/threads" }],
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
      kind: "call",
      title: "The API finds out which machine is calling",
      body: `The API asks tailscaled who owns the other end of the connection, and gets a tailnet node ID. It works out the caller's roles again on every request: a caller is a person if it is on the allowed list and is neither the control node nor a registered node.

Starting a thread takes a person, so a node or a pylon gets a 403. The route also starts a turn, so a control plane that is draining for a deploy refuses it.`,
      calls: [
        { from: "api", to: "tailnet", label: "whois of the caller" },
        { from: "api", to: "registry", label: "is it a node?" }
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
      kind: "call",
      title: "The start is checked, placed and matched to a template",
      body: `The thread starter refuses an unknown project, a node that does not exist, and a start when no pylon image is current. Then it picks the node. With \`auto\`, a node must be online, hold the current image and the project's secrets, and have disk and memory to spare. Among those it takes the one with the most memory left.

Last it decides how the pylon boots. A template is a disk that already has the checkout and the result of the project's setup script. If one matches, the pylon starts from a copy of it. If not, it boots fresh and runs the setup.`,
      calls: [
        { from: "api", to: "threads" },
        { from: "threads", to: "registry", label: "nodes · pylons · image" },
        { from: "threads", to: "github" }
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
      kind: "storage",
      title: "A conversation, then one transaction",
      body: `The harness creates the conversation first. Then one transaction writes two rows: the thread, with who started it and where it was placed, and its pylon, with everything a boot needs.

What the pylon *should* be is not stored. The reconcile loop works it out each time it looks, from when the agent and the person were last active. So no job is sent here. The thread starter only wakes the loop for that node.`,
      calls: [
        { from: "threads", to: "harness" },
        { from: "threads", to: "registry", label: "thread + pylon rows" }
      ],
      code: [
        { path: "src/control/thread-store.ts", symbol: "threadStore" },
        { path: "src/control/reconcile.ts", symbol: "desiredPhase" }
      ]
    },
    {
      id: "first-message",
      label: "Message",
      kind: "insight",
      title: "The first message goes to the harness before the pylon exists",
      body: `Still inside the same request, the API hands the message to the harness and answers the CLI with the thread. The agent loop runs on the control plane, so the message is safe there before any pylon exists.

The harness does not call the model yet. Before a run's first model request it saves a snapshot of the checkout, so it waits until the registry says the pylon runs, for up to five minutes. After that it goes on without the snapshot.`,
      calls: [{ from: "api", to: "harness", label: "submit the brief" }],
      code: [
        { path: "src/control/api/thread-routes.ts", symbol: "threadRoutes" },
        { path: "src/control/locator.ts", symbol: "registryLocator" }
      ]
    },
    {
      id: "a-job",
      label: "Job",
      kind: "background",
      title: "The reconcile loop turns the row into a job",
      body: `The loop passes over a node when it is woken, after every event from the node's probe, and every 5 seconds. For each pylon it goes down a list of rules in order. Is the node offline? Wait. Is a job already in flight? Wait. Does the node lack the image? Fetch it from another node. Otherwise: spawn.

It saves the job to the pylon's row before it sends it, and the job expires after 30 seconds, so a late copy cannot arrive after a newer decision. A job that fails is tried again after 5, 15, 45 and 120 seconds. After five failures the pylon is failed until a person retries it. A failure that a retry cannot fix, such as a setup script that failed, fails the pylon at once.`,
      calls: [
        { from: "reconciler", to: "registry", label: "read · save the job" },
        { from: "reconciler", to: "probe", label: "PUT the spawn job" }
      ],
      code: [
        { path: "src/control/loop.ts", symbol: "startLoop" },
        { path: "src/control/reconcile.ts", symbol: "planPylon" }
      ]
    },
    {
      id: "the-probe-runs-it",
      label: "Spawn",
      kind: "call",
      title: "The probe runs the job on its backend",
      body: `The probe takes one job for a pylon at a time, and answers a job it already knows as accepted, so a repeated send is harmless. It checks the secrets and the disk, then tells the backend to make sure the pylon runs. A spawn has five minutes.

The backend creates a VM named after the pylon. A start from a template copies the template's disk, and may take a VM that was booted ahead of time. The VM's controller boots it through Gondolin.`,
      calls: [{ from: "probe", to: "backend", label: "make sure it runs" }],
      code: [
        { path: "src/probe/jobs.ts", symbol: "createJobTable" },
        { path: "src/probe/run.ts", symbol: "runJob" },
        { path: "src/backends/pylon-vm/pylon-vm-backend.ts", symbol: "createPylonVmBackend" }
      ]
    },
    {
      id: "inside-the-pylon",
      label: "Boot",
      kind: "call",
      title: "What boots inside the pylon",
      body: `First the backend writes three small files that tell the agent about its pylon, and the placeholders for its secrets. One hook pulls your dotfiles. A second signs the agents in, sets the git identity, and starts Herdr Core.

A fresh boot then fetches one branch of the repository and runs \`.nexus/setup\`, which has 20 minutes. A boot from a template only moves the checkout to the right commit, with a fetch when the template lacks it, and runs \`.nexus/resume\`. Then the services start, and the pylon is running.`,
      calls: [
        { from: "backend", to: "workspace", label: "clone · .nexus/setup" },
        { from: "workspace", to: "github", label: "fetch one branch" },
        { from: "backend", to: "herdr-core" }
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
      kind: "background",
      title: "The control plane learns that the pylon runs",
      body: `The reconcile loop holds one long request open to each probe, and the probe writes an event on it whenever a job ends, and a full snapshot every 60 seconds. The loop stores what the probe observed: the pylon runs.

The boot counts as activity, so the clocks that pause an idle pylon start now. And the agent's first model request, which has waited for the pylon since the message arrived, goes out.`,
      calls: [
        { from: "reconciler", to: "probe", label: "the observe stream", back: true },
        { from: "reconciler", to: "registry", label: "observed: running" },
        { from: "harness", to: "probe", label: "the first tool call" }
      ],
      code: [
        { path: "src/control/reconcile.ts", symbol: "ingest" },
        { path: "src/probe/pylon-facts.ts", symbol: "createPylonStates" }
      ]
    },
    {
      id: "recap",
      label: "Recap",
      kind: "recap",
      title: "One request, one transaction, one job",
      body: `The request made two rows and handed the agent its message. Nothing in it touched a machine. The reconcile loop saw a pylon that should run and did not, and sent a job. The probe ran it, and reported back on a stream the control plane had opened.

Every change to a pylon goes this way: something changes what should be true, and the loop makes it true. The next journey follows the agent's turn.`
    }
  ]
};
