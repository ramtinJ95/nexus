import type { Journey } from "../../src/lib/tour/types.ts";

export const anEngineersThread: Journey = {
  id: "an-engineers-thread",
  title: "An engineer starts a thread",
  edition: "multiplayer",
  summary:
    "The thread gets an owner, the pylon gets its owner's credentials and setup, and a start that does not fit waits in line.",
  steps: [
    {
      id: "logins-and-setup",
      label: "Once",
      kind: "storage",
      title: "Once: your logins and your setup",
      body: `Before a first thread, an engineer stores their own credentials with \`nexus login claude\`, \`nexus login github\` and \`nexus login chatgpt\`. Each goes into a file of that person's on the control plane. No route ever returns a value from it.

\`nexus setup sync\` uploads their Claude and Codex config files, with credentials and their own hooks left out, and a bundle of their plugins and skills.`,
      calls: [
        { from: "cli", to: "api", label: "nexus login · setup sync" },
        { from: "api", to: "logins" },
        { from: "api", to: "setups" }
      ],
      code: [
        { path: "src/cli/commands/logins.ts", symbol: "loginsCommands" },
        { path: "src/control/logins.ts", symbol: "loginStore" },
        { path: "src/control/api/setup-routes.ts", symbol: "setupRoutes" }
      ]
    },
    {
      id: "the-start",
      label: "Start",
      kind: "call",
      title: "The start records an owner, and names its agent",
      body: `\`nexus start\` posts to the same route as on main. The thread starter records the caller's login as the thread's owner.

The start must name Claude Code as the thread's agent. A start that would run on the harness is refused, and so no conversation is created on the control plane. On a shared install the control plane's one model login does nobody's work.`,
      calls: [
        { from: "cli", to: "api", label: "POST /v1/threads" },
        { from: "api", to: "threads" },
        { from: "threads", to: "registry", label: "thread, pylon and owner" }
      ],
      code: [
        { path: "src/control/threads.ts", symbol: "threadStarter" },
        { path: "src/control/people.ts", symbol: "pylonAgentsOnly" }
      ]
    },
    {
      id: "the-owners-logins",
      label: "Logins",
      kind: "call",
      title: "The pylon will run on its owner's logins",
      body: `The starter reads the owner's stored logins. If one that the pylon needs is missing, the start is refused, and the refusal names the command that stores it.

There is no shared value to fall back on. The git identity comes from the owner's GitHub login, so the commits are theirs.`,
      calls: [{ from: "threads", to: "logins" }],
      code: [{ path: "src/control/owner-logins.ts", symbol: "ownerLogins" }]
    },
    {
      id: "the-handover",
      label: "Handover",
      kind: "call",
      title: "The control plane hands the node what this pylon needs",
      body: `Still within the start, before the pylon exists, the control plane puts the owner's bundle on the node. At the same time it hands the probe the owner's values, one for each secret, for this pylon only.

The probe keeps them in memory, apart from every other pylon's. Tokens that expire are handed over again as they are refreshed. If the start fails, the probe is told to forget them.`,
      calls: [
        { from: "setups", to: "probe" },
        { from: "logins", to: "probe" }
      ],
      code: [
        { path: "src/control/setups.ts", symbol: "bundleDelivery" },
        { path: "src/protocol/secret-grants.ts", symbol: "ownerGrants" }
      ]
    },
    {
      id: "the-line",
      label: "Line",
      kind: "background",
      title: "A start that does not fit waits in line",
      body: `Each person may run a few pylons at once, two unless the list of people says otherwise. On main a start with no room is refused. Here it is accepted and placed, and the reconcile loop holds its boot.

When room comes free, it goes to the person who runs the fewest pylons, and among one person's waiting pylons to the one that has waited longest. No pylon in use is paused to make room. Only a pylon that a review keeps awake gives its room back early.`,
      calls: [
        { from: "reconciler", to: "people" },
        { from: "reconciler", to: "registry", label: "held: cap or memory" }
      ],
      callout: {
        kind: "watch-out",
        text: "A held start can boot much later. The thread shows why it waits, and who holds the room."
      },
      code: [
        { path: "src/control/placement.ts", symbol: "wakeShort" },
        { path: "src/control/placement.ts", symbol: "placeAuto" }
      ]
    },
    {
      id: "the-boot",
      label: "Boot",
      kind: "call",
      title: "The pylon boots as its owner",
      body: `The boot differs from main in three ways. There is no SSH key: git goes over HTTPS only. The GitHub guard is part of the pylon's boot spec. And the owner's setup is unpacked over a clean base image.

Then Claude Code starts in a terminal, on the owner's own login. Inside the pylon the token is a placeholder. The node swaps the real one in as each request leaves.`,
      calls: [
        { from: "reconciler", to: "probe", label: "PUT the spawn job" },
        { from: "probe", to: "backend" },
        { from: "backend", to: "workspace", label: "the owner's setup" },
        { from: "backend", to: "herdr-core" },
        { from: "herdr-core", to: "claude-code" },
        { from: "claude-code", to: "models", label: "the owner's subscription" }
      ],
      code: [
        { path: "src/backends/pylon-vm/pylon-vm-backend.ts", symbol: "githubGuardOf" },
        { path: "src/backends/owner-setup.ts" }
      ]
    },
    {
      id: "recap",
      label: "Recap",
      kind: "recap",
      title: "The same pylon, with one person's name on everything",
      body: `The machinery is main's: a request, two rows, a job, a boot. What changed is whose it is. The thread has an owner. The pylon holds that owner's logins and setup and nobody else's. And the agent that works in it is paid for by its owner.

That is also why the harness steps aside. One shared model login for eight people's work is the thing a shared install cannot have.`
    }
  ]
};
