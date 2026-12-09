import type { Journey } from "../../src/lib/tour/types.ts";

export const attachingATerminal: Journey = {
  id: "attaching-a-terminal",
  title: "Attaching a terminal",
  summary:
    "`nexus attach` puts your terminal on a session in the pylon, through the control plane and the probe.",
  steps: [
    {
      id: "a-websocket",
      label: "Connect",
      title: "The client opens a WebSocket",
      lead: "`nexus attach <thread>` and the dashboard's Terminal tab both open a WebSocket to the **Control API**. It is the first of three hops to the thread's pylon, the microVM that its sessions run in.",
      calls: [
        {
          from: "cli",
          to: "api",
          label: "WebSocket: attach",
          does: "Opens a WebSocket to `/v1/threads/<thread>/attach`, with the size of your terminal."
        },
        {
          from: "browser",
          to: "api",
          label: "the Terminal tab",
          does: "The dashboard's Terminal tab opens the same WebSocket."
        }
      ],
      points: [
        "Binary frames carry the terminal's bytes. Text frames carry small JSON messages, such as `waiting`, `attached` and `resize`.",
        "Attaching takes a person. A node, which is a machine that runs pylons, is refused, and so is a pylon.",
        "A page of another site in your browser, such as a preview, is refused too. It cannot open a terminal."
      ],
      code: [
        { path: "src/cli/attach.ts", symbol: "attachTerminal" },
        { path: "src/control/api/access.ts", symbol: "apiAccess" }
      ]
    },
    {
      id: "wake-and-wait",
      label: "Wait",
      title: "The API wakes the pylon and waits",
      lead: "A pylon that is paused has no terminal to show yet. So the **Control API** has the **reconcile loop** wake it, and tries again until the terminal is there.",
      calls: [
        {
          from: "api",
          to: "registry",
          label: "a person is active",
          does: "Records that a person is active. Each try does this."
        },
        {
          from: "api",
          to: "reconciler",
          does: "Wakes the reconcile loop, also on each try. The loop wakes the pylon."
        },
        {
          from: "cli",
          to: "api",
          label: "waiting…",
          back: true,
          does: "The control plane tells the client what it is waiting for."
        }
      ],
      facts: [
        { label: "Tries again every", value: "1 s" },
        { label: "Keeps trying for up to", value: "2 minutes" }
      ],
      points: [
        "Keys you type before the terminal is attached are dropped. Nothing you typed blind reaches a session."
      ],
      code: [{ path: "src/control/attach.ts", symbol: "serveAttach" }]
    },
    {
      id: "through-the-probe",
      label: "Probe",
      title: "A raw stream through the probe",
      lead: "Once the pylon runs, the **Control API** asks the **probe**, the agent on the pylon's machine, for a byte stream into the pylon.",
      calls: [
        {
          from: "api",
          to: "probe",
          label: "open a guest stream",
          does: "Asks for the stream. The probe starts the guest's side over ssh before it answers."
        },
        {
          from: "probe",
          to: "tailnet",
          label: "is it the control plane?",
          does: "Asks tailscaled who is calling. A probe admits these routes from one caller only, the control plane's node."
        }
      ],
      points: [
        "The stream is the same kind the harness, which runs the agent loop on the control plane, uses for tool calls.",
        "Why not connect to the probe yourself? Roles, activity and waking all live on the control plane, so every terminal goes through it."
      ],
      callout: {
        kind: "key-idea",
        text: "Two different wires. Client to control plane is a WebSocket. Control plane to probe is an upgraded HTTP connection with Nexus's own frames."
      },
      code: [
        { path: "src/protocol/streams.ts", symbol: "serveByteStream" },
        { path: "src/backends/pylon-vm/pylon-guest.ts", symbol: "pylonGuest" }
      ]
    },
    {
      id: "a-pty",
      label: "Terminal",
      title: "A relay in the pylon makes the terminal",
      lead: "The stream is a plain pipe, and a terminal program needs a pty. A small relay in the pylon makes one, for the client of **Herdr Core**, which hosts every session of the pylon as a terminal.",
      calls: [
        {
          from: "probe",
          to: "herdr-core",
          label: "relay, then attach",
          does: "The first thing down the stream is a small Python relay. It makes a pty of the right size and runs Herdr Core's client in it."
        }
      ],
      points: [
        "The client attaches to the terminal you named.",
        "If you named none, it takes the terminal of the Claude worker (Claude Code as the thread's agent), or else a session Nexus opened, or else any live terminal.",
        "With no terminal at all, it shows Core's picker."
      ],
      code: [
        { path: "src/guest-terminal.ts", symbol: "openTerminal" },
        { path: "src/guest-contract.ts", symbol: "attachScript" }
      ]
    },
    {
      id: "staying-up",
      label: "Attached",
      title: "An attached terminal keeps the pylon up",
      lead: "The **probe** counts the terminals that someone is looking at. While you are attached, the pylon does not pause under your hands.",
      calls: [
        {
          from: "reconciler",
          to: "probe",
          label: "viewers: 1",
          back: true,
          does: "The count comes back with each of the probe's observations. More than zero counts as a person being active."
        }
      ],
      points: [
        "Closing your terminal only detaches. The session keeps running in Herdr Core, and the agent in it does not notice."
      ],
      code: [
        { path: "src/probe/guest/sessions.ts", symbol: "attachedTerminals" },
        { path: "src/guest-contract.ts", symbol: "coreViewer" }
      ]
    },
    {
      id: "reconnect",
      label: "Reconnect",
      title: "A dropped link attaches again",
      lead: "If the connection drops, the **CLI** attaches again, and keeps trying for about two minutes. That is long enough to ride through a deploy, which restarts the control plane and the probes.",
      calls: [
        {
          from: "cli",
          to: "api",
          label: "attach again",
          does: "Attaches again, with a longer wait before each of the first tries."
        }
      ],
      facts: [
        { label: "First retries after", value: "1, 2, 4, 8, 16 s" },
        { label: "Then every", value: "30 s" },
        { label: "Keeps trying for about", value: "2 minutes" },
        { label: "Hidden page detaches after", value: "10 minutes" }
      ],
      points: [
        "It lands on the same session, because the session never left.",
        "The dashboard does the same while its page shows.",
        "A page that has been hidden for 10 minutes detaches, so the pylon can pause."
      ],
      code: [
        { path: "src/cli/wait.ts", symbol: "reconnectMs" },
        { path: "src/control/dashboard/terminal.js", symbol: "keepAttached" }
      ]
    },
    {
      id: "recap",
      label: "Recap",
      title: "Your terminal, three hops away",
      lead: "Three hops put your terminal on a session: a WebSocket to the control plane, a byte stream through the probe, and a relay that makes a pty in the pylon.",
      points: [
        "Every hop checks who is calling.",
        "The first hop wakes the pylon if it sleeps.",
        "The session itself lives in Herdr Core. Attaching and detaching only change who is looking."
      ],
      recap: true
    }
  ]
};
