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
      kind: "question",
      title: "What do you hold in your hands?",
      body: `Nexus runs coding agents in microVMs on your own Linux machines. You drive it from a laptop: the \`nexus\` CLI in a terminal, or the dashboard in a browser. Both show the same threads, because both ask the same API.

A thread is one unit of work. It has one conversation with an agent and one microVM, called a pylon, that holds the repository and the tools. You start a thread, close the laptop, and come back later to steer it.`,
      calls: [
        { from: "cli", to: "api" },
        { from: "browser", to: "api" }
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
      kind: "storage",
      title: "One process holds what should be true",
      body: `The control plane is one process on the main node. Its API is the only door in. Behind the API, the registry is a SQLite file with every thread, every pylon and every node, and with the facts that decide what each pylon *should* be: running, paused or gone.

The rest of the process is a handful of loops that read the registry and act on it. The thread starter makes threads. The reconcile loop makes the machines match the registry. The harness runs agents. The review loop and the PR watch follow pull requests.`,
      calls: [
        { from: "api", to: "registry" },
        { from: "api", to: "threads" },
        { from: "threads", to: "registry" }
      ],
      focus: ["reconciler", "harness", "review-loop", "pr-watch"],
      code: [
        { path: "src/control/main.ts", symbol: "startControlPlane" },
        { path: "src/control/registry.ts", symbol: "openRegistry" }
      ]
    },
    {
      id: "nodes",
      label: "Nodes",
      kind: "call",
      title: "A probe on each machine does the work",
      body: `Every machine that runs pylons has a probe. The reconcile loop sends it jobs, such as spawn, pause and delete, and the probe reports back what it observes. The probe does not make a VM itself. It drives a backend, today pylon-vm on Gondolin and QEMU.

Each VM has a controller process of its own, apart from the probe. So a pylon keeps running while the probe restarts, which is what a deploy does.`,
      calls: [
        { from: "reconciler", to: "probe" },
        { from: "probe", to: "backend" }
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
      kind: "call",
      title: "A pylon is one microVM for one thread",
      body: `A pylon boots from an image with git, Node, Python, Claude Code and pi already in it. The backend clones the project into the workspace, runs the project's setup script, and starts the services the project declares.

Every session in a pylon is a terminal in Herdr Core: a shell, pi, or Claude Code. That is what you see when you attach, and a wake brings it back: Claude Code and pi resume their sessions, and a shell starts again.`,
      calls: [
        { from: "backend", to: "workspace" },
        { from: "backend", to: "herdr-core" },
        { from: "herdr-core", to: "claude-code" }
      ],
      code: [
        { path: "src/backends/pylon-boot.ts", symbol: "bootHooks" },
        { path: "src/probe/guest/core.ts", symbol: "core" }
      ]
    },
    {
      id: "the-split",
      label: "The split",
      kind: "insight",
      title: "The agent thinks in one place and works in another",
      body: `Nexus copies a split from Amp. The harness runs the agent loop on the control plane: it holds the model login, calls the model, and commits each step. The pylon only executes tools. When the model asks to run a command, the call travels through the probe to a daemon in the pylon.

Two things follow. The model login's value never enters a pylon, where the agent's own code runs. A pylon that is granted it gets a placeholder, which its node swaps for the token. And the conversation does not live in the pylon, so a pylon can be lost or rebuilt without losing it.`,
      calls: [
        { from: "harness", to: "models" },
        { from: "harness", to: "probe" },
        { from: "probe", to: "pi-env" },
        { from: "pi-env", to: "workspace" }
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
      kind: "insight",
      title: "Tailscale says who is calling",
      body: `Nothing in Nexus asks for a password. Every machine is on one tailnet, and each service asks tailscaled on its own machine who is at the other end of a connection. The answer is the caller's identity. Nothing in the request can claim another.

The API admits the devices its configuration lists. A probe admits control-plane routes from one node only, the control plane's, so no client can reach a probe directly.`,
      calls: [
        { from: "api", to: "tailnet" },
        { from: "probe", to: "tailnet" }
      ],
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
      kind: "insight",
      title: "What a pylon can reach",
      body: `A pylon runs code that an agent wrote, so it gets little. It can reach only the hosts on an allowlist, such as GitHub and the model providers. The secrets it uses are placeholders: the node swaps in the real value as a request leaves, so the value is never in the pylon.

A pylon cannot dial the control plane or its probe. Its one call inward is to the name \`nexus.pylon\`, which the node catches and passes to the probe with the pylon's name attached. The pylon holds no token for it and can ask only for a fixed set of things.`,
      calls: [
        { from: "workspace", to: "github" },
        { from: "claude-code", to: "models" },
        { from: "workspace", to: "probe" }
      ],
      code: [
        { path: "src/pylon-vm/network.ts", symbol: "networkOptions" },
        { path: "src/pylon-vm/host-bridge.ts", symbol: "bridgePylonHeader" }
      ]
    },
    {
      id: "recap",
      label: "Recap",
      kind: "recap",
      title: "The whole map",
      body: `Your devices ask the API. The control plane holds what should be true and runs the agent loop. A probe on each machine makes it true, through a backend that owns the VMs. A pylon holds the checkout and runs the tools.

The other journeys follow one request each across this map. Start with a thread: what happens between \`nexus start\` and a pylon that runs.`
    }
  ]
};
