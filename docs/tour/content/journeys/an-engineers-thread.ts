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
      title: "Once: your logins and your setup",
      lead: "Before a first thread, an engineer stores their own credentials in the **login store** and uploads their own setup to the **setup store**. Every thread they start later runs on both.",
      calls: [
        {
          from: "cli",
          to: "api",
          label: "nexus login · setup sync",
          does: "Sends the logins, with `nexus login claude`, `nexus login github` and `nexus login chatgpt`, and the setup, with `nexus setup sync`."
        },
        {
          from: "api",
          to: "logins",
          does: "Puts each login into a file of that person's on the control plane."
        },
        {
          from: "api",
          to: "setups",
          does: "Stores their Claude and Codex config files, and a bundle of their plugins and skills."
        }
      ],
      points: [
        "No route ever returns a value from a person's file of logins.",
        "The config files are uploaded with credentials and the engineer's own hooks left out."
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
      title: "The start records an owner, and names its agent",
      lead: "The **thread starter** records the caller's login as the thread's owner. The start must also name Claude Code as the thread's agent.",
      calls: [
        {
          from: "cli",
          to: "api",
          label: "POST /v1/threads",
          does: "`nexus start` posts to `/v1/threads`, the same route as on a single-person install."
        },
        { from: "api", to: "threads", does: "Passes the start on to the thread starter." },
        {
          from: "threads",
          to: "registry",
          label: "thread, pylon and owner",
          does: "Writes the thread and its pylon, the microVM it will run in, and the owner with them."
        }
      ],
      points: [
        "A start that would run on the harness, the agent loop inside the control plane's process, is refused. So no conversation is created on the control plane.",
        "On a shared install the control plane's one model login does nobody's work."
      ],
      code: [
        { path: "src/control/threads.ts", symbol: "threadStarter" },
        { path: "src/control/people.ts", symbol: "pylonAgentsOnly" }
      ]
    },
    {
      id: "the-owners-logins",
      label: "Logins",
      title: "The pylon will run on its owner's logins",
      lead: "The **thread starter** reads the owner's stored logins from the **login store**. The pylon will run on those and on nobody else's.",
      calls: [
        {
          from: "threads",
          to: "logins",
          does: "Reads the logins that the owner stored with `nexus login`."
        }
      ],
      points: [
        "If a login that the pylon needs is missing, the start is refused, and the refusal names the command that stores it.",
        "There is no shared value to fall back on.",
        "The git identity comes from the owner's GitHub login, so the commits are theirs."
      ],
      code: [{ path: "src/control/owner-logins.ts", symbol: "ownerLogins" }]
    },
    {
      id: "the-handover",
      label: "Handover",
      title: "The node gets what this pylon needs",
      lead: "Still within the start, before the pylon exists, the control plane gives the node what this pylon needs. The **setup store** and the **login store** hand over their parts at the same time.",
      calls: [
        {
          from: "setups",
          to: "probe",
          label: "the owner's bundle",
          does: "Puts the owner's bundle on the node. It goes to the node's probe, the agent on each machine."
        },
        {
          from: "logins",
          to: "probe",
          does: "Hands the probe the owner's values, one for each secret, for this pylon only."
        }
      ],
      points: [
        "The probe keeps the values in memory, apart from every other pylon's.",
        "Tokens that expire are handed over again as they are refreshed.",
        "If the start fails, the probe is told to forget the values."
      ],
      code: [
        { path: "src/control/setups.ts", symbol: "bundleDelivery" },
        { path: "src/protocol/secret-grants.ts", symbol: "ownerGrants" }
      ]
    },
    {
      id: "the-line",
      label: "Line",
      title: "A start that does not fit waits in line",
      lead: "Each person may run a few pylons at once. On a single-person install a start with no room is refused. Here it is accepted and placed, and the **reconcile loop**, which sends the job that boots a pylon, holds its boot.",
      calls: [
        {
          from: "reconciler",
          to: "people",
          does: "Reads the owner's cap on running pylons: two unless the list of people says otherwise."
        },
        {
          from: "reconciler",
          to: "registry",
          label: "held: cap or memory",
          does: "The pylon is held, by the cap or by memory, and its boot waits."
        }
      ],
      points: [
        "When room comes free, it goes to the person who runs the fewest pylons. Among one person's waiting pylons, it goes to the one that has waited longest.",
        "No pylon in use is paused to make room. Only a pylon that a review keeps awake gives its room back early."
      ],
      callout: {
        kind: "watch-out",
        text: "A held start can boot much later. The thread shows why it waits, and who holds the room."
      },
      code: [
        { path: "src/control/fair-share.ts", symbol: "wakeShort" },
        { path: "src/control/placement.ts", symbol: "placeAuto" }
      ]
    },
    {
      id: "the-boot",
      label: "Boot",
      title: "The pylon boots as its owner",
      lead: "The boot differs from a single-person install in two ways: no SSH key and a GitHub guard. It unpacks the owner's setup over the image, then **Claude Code** starts in a terminal, on the owner's own login.",
      calls: [
        {
          from: "reconciler",
          to: "probe",
          label: "PUT the spawn job",
          does: "Sends the spawn job to the node's probe."
        },
        {
          from: "probe",
          to: "backend",
          does: "Has the VM backend run the job. It boots the pylon with no SSH key, and with the GitHub guard in the pylon's boot spec."
        },
        {
          from: "backend",
          to: "workspace",
          label: "the owner's setup",
          does: "Unpacks the owner's setup over a clean base image."
        },
        {
          from: "backend",
          to: "herdr-core",
          does: "Starts Herdr Core, which hosts the pylon's sessions as terminals."
        },
        {
          from: "herdr-core",
          to: "claude-code",
          does: "Starts Claude Code in one of those terminals."
        },
        {
          from: "claude-code",
          to: "models",
          label: "the owner's subscription",
          does: "Sends its model requests on the owner's subscription."
        }
      ],
      points: [
        "With no SSH key, git goes over HTTPS only.",
        "The GitHub guard is a list of what a pylon may ask of GitHub, applied on the node.",
        "Inside the pylon the token is a placeholder. The node swaps the real one in as each request leaves."
      ],
      code: [
        { path: "src/backends/pylon-vm/pylon-vm-backend.ts", symbol: "githubGuardOf" },
        { path: "src/backends/owner-setup.ts" }
      ]
    },
    {
      id: "recap",
      label: "Recap",
      title: "The same pylon, in one person's name",
      lead: "The machinery is the same: a request, two rows, a job, a boot. What changed is whose it is.",
      points: [
        "The thread has an owner.",
        "The pylon holds that owner's logins and setup and nobody else's.",
        "The agent that works in it is paid for by its owner.",
        "That is also why the harness steps aside. One shared model login for a whole team's work is the thing a shared install cannot have."
      ],
      recap: true
    }
  ]
};
