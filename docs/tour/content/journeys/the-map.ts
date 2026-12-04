import type { Journey } from "../../src/lib/tour/types.ts";

export const theMap: Journey = {
  id: "the-map",
  title: "The parts of Nexus",
  summary:
    "What runs where: your devices, the control plane, a probe on each machine, and a microVM for each thread.",
  steps: [
    {
      id: "your-devices",
      label: "Your devices",
      title: "What do you hold in your hands?",
      lead: "Nexus runs coding agents in microVMs on your own Linux machines. You drive it from a laptop, with the **nexus CLI** in a terminal or the dashboard in a **browser**. What you drive is a *thread*: one unit of work.",
      calls: [
        {
          from: "cli",
          to: "api",
          does: "Sends JSON requests to the API and follows its event streams."
        },
        {
          from: "browser",
          to: "api",
          does: "Shows the dashboard, which the control plane serves, with live updates."
        }
      ],
      points: [
        "A thread has one conversation with an agent and one microVM, called a *pylon*, that holds the repository and the tools.",
        "The CLI and the dashboard show the same threads, because both ask the same API.",
        "You start a thread, close the laptop, and come back later to steer it."
      ],
      callout: {
        kind: "good-to-know",
        text: "The Claude Code mod and the pi extension are clients too. They run the CLI and read its JSON, so the CLI's output is the contract all of them share."
      },
      code: [
        { path: "src/cli/transport.ts", symbol: "call" },
        { path: "src/control/api/server.ts", symbol: "startApi" }
      ]
    },
    {
      id: "control-plane",
      label: "Control plane",
      title: "One process holds what should be true",
      lead: "The *control plane* is one process on the main node. Its **API** is the only door in. Behind it, the **registry** holds every thread, every pylon and every node, with the facts that decide what each pylon *should* be.",
      calls: [
        {
          from: "api",
          to: "registry",
          does: "Reads and writes the registry, which is one SQLite file."
        },
        {
          from: "api",
          to: "threads",
          does: "Hands a start to the thread starter, the part that makes threads."
        },
        {
          from: "threads",
          to: "registry",
          does: "Writes the new thread and its pylon, in one transaction."
        }
      ],
      focus: ["reconciler", "harness", "review-loop", "pr-watch"],
      points: [
        "A pylon should be one of three things: running, paused or gone.",
        "The rest of the process is a handful of loops that read the registry and act on it.",
        "**Reconcile loop.** Makes the machines match the registry.",
        "**Harness.** Runs agents.",
        "**Review loop and PR watch.** Follow pull requests."
      ],
      code: [
        { path: "src/control/main.ts", symbol: "startControlPlane" },
        { path: "src/control/registry.ts", symbol: "openRegistry" }
      ]
    },
    {
      id: "nodes",
      label: "Nodes",
      title: "A probe on each machine does the work",
      lead: "A *node* is a machine that runs pylons. Every node has a **probe**: the agent that runs the control plane's jobs on that machine, through a **VM backend** that makes the VMs.",
      calls: [
        {
          from: "reconciler",
          to: "probe",
          does: "Sends the probe jobs, such as spawn, pause and delete. The probe reports back what it observes."
        },
        {
          from: "probe",
          to: "backend",
          does: "Drives the backend to run the job. The probe does not make a VM itself."
        }
      ],
      points: [
        "The backend today is pylon-vm, on Gondolin and QEMU.",
        "Each VM has a controller process of its own, apart from the probe. So a pylon keeps running while the probe restarts, which is what a deploy does."
      ],
      callout: {
        kind: "key-idea",
        text: "The control plane opens every connection to a probe. A probe never dials the control plane: what it has to say travels back on a stream the control plane opened."
      },
      code: [
        { path: "src/probe/server.ts", symbol: "startProbe" },
        { path: "src/backends/backend.ts", symbol: "VmBackend" }
      ]
    },
    {
      id: "pylon",
      label: "Pylon",
      title: "A pylon is one microVM for one thread",
      lead: "A *pylon* is the microVM of one thread. It boots from an image that already has the tools, gets the project cloned into its **workspace**, and runs every session as a terminal in **Herdr Core**.",
      calls: [
        {
          from: "backend",
          to: "workspace",
          does: "Clones the project into the workspace, runs the project's setup script, and starts the services the project declares."
        },
        {
          from: "backend",
          to: "herdr-core",
          does: "Starts Herdr Core, which hosts the pylon's sessions."
        },
        {
          from: "herdr-core",
          to: "claude-code",
          does: "Runs Claude Code in one of its terminals."
        }
      ],
      points: [
        "The image has git, Node, Python, Claude Code and pi already in it.",
        "A session is a shell, pi, or Claude Code. Its terminal is what you see when you attach.",
        "A wake brings the sessions back: Claude Code and pi resume their sessions, and a shell starts again."
      ],
      code: [
        { path: "src/backends/pylon-boot.ts", symbol: "bootHooks" },
        { path: "src/probe/guest/core.ts", symbol: "core" }
      ]
    },
    {
      id: "the-split",
      label: "The split",
      title: "Thinks in one place, works in another",
      lead: "The **harness** runs the agent loop on the control plane: it holds the model login, calls the model, and commits each step. The pylon only executes tools. Nexus copies this split from Amp.",
      calls: [
        {
          from: "harness",
          to: "models",
          does: "Calls the model, with the login that the harness holds."
        },
        {
          from: "harness",
          to: "probe",
          does: "When the model asks to run a command, sends the tool call to the pylon's probe."
        },
        {
          from: "probe",
          to: "pi-env",
          does: "Passes the call on to the **pi-env daemon**, a daemon in the pylon."
        },
        {
          from: "pi-env",
          to: "workspace",
          does: "Runs the command, or reads and writes files, in the checkout."
        }
      ],
      points: [
        "The model login's value never enters a pylon, where the agent's own code runs. A pylon that is granted it gets a placeholder, which its node swaps for the token.",
        "The conversation does not live in the pylon, so a pylon can be lost or rebuilt without losing it."
      ],
      callout: {
        kind: "good-to-know",
        text: "A thread can also run a Claude worker: Claude Code in the pylon is the agent, with its own loop and its own login, and the harness is not involved."
      },
      code: [
        { path: "src/control/harness/host.ts", symbol: "openHarnessHost" },
        { path: "src/control/harness/pylon-env.ts", symbol: "pylonEnvs" }
      ]
    },
    {
      id: "identity",
      label: "Identity",
      title: "Tailscale says who is calling",
      lead: "Nothing in Nexus asks for a password. Every machine is on one tailnet, and each service asks **tailscaled**, Tailscale's daemon on its own machine, who is at the other end of a connection.",
      calls: [
        {
          from: "api",
          to: "tailnet",
          does: "Asks who is calling. The API admits the devices its configuration lists."
        },
        {
          from: "probe",
          to: "tailnet",
          does: "Asks who is calling. A probe admits control-plane routes from one node only, the control plane's, so no client can reach a probe directly."
        }
      ],
      points: ["The answer is the caller's identity. Nothing in the request can claim another."],
      callout: {
        kind: "watch-out",
        text: "Whois names a machine, not a program. Any program on an admitted laptop is the person, which is why the API refuses requests that a page of another site makes in your browser."
      },
      code: [
        { path: "src/node-base/tailscaled.ts", symbol: "localApiWhois" },
        { path: "src/control/api/access.ts", symbol: "apiAccess" }
      ]
    },
    {
      id: "what-a-pylon-reaches",
      label: "Egress",
      title: "What a pylon can reach",
      lead: "A pylon runs code that an agent wrote, so it gets little. It can reach only the hosts on an allowlist, such as GitHub and the model providers, and it has one call inward, which its node catches.",
      calls: [
        {
          from: "workspace",
          to: "github",
          does: "Reaches GitHub, a host on the allowlist, with `git` and `gh`."
        },
        {
          from: "claude-code",
          to: "models",
          does: "Reaches Anthropic through the allowlist, with a Claude token that the pylon holds only as a placeholder."
        },
        {
          from: "workspace",
          to: "probe",
          does: "Calls the name `nexus.pylon`. The node catches the call and passes it to the probe with the pylon's name attached."
        }
      ],
      points: [
        "The secrets a pylon uses are placeholders. The node swaps in the real value as a request leaves, so the value is never in the pylon.",
        "A pylon cannot dial the control plane or its probe. `nexus.pylon` is its one call inward.",
        "The pylon holds no token for that call, and can ask only for a fixed set of things."
      ],
      code: [
        { path: "src/pylon-vm/network.ts", symbol: "networkOptions" },
        { path: "src/pylon-vm/host-bridge.ts", symbol: "bridgePylonHeader" }
      ]
    },
    {
      id: "recap",
      label: "Recap",
      title: "The whole map",
      lead: "Four places make up the map, and each of the other journeys follows one request across it.",
      points: [
        "**Your devices** ask the API.",
        "**The control plane** holds what should be true and runs the agent loop.",
        "**A probe** on each machine makes it true, through a backend that owns the VMs.",
        "**A pylon** holds the checkout and runs the tools."
      ],
      recap: true
    }
  ]
};
