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
      kind: "call",
      title: "The client opens a WebSocket to the control plane",
      body: `\`nexus attach <thread>\` and the dashboard's Terminal tab both open a WebSocket to \`/v1/threads/<thread>/attach\`, with the size of your terminal. Binary frames carry the terminal's bytes. Text frames carry small JSON messages, such as \`waiting\`, \`attached\` and \`resize\`.

Attaching takes a person. A node or a pylon is refused, and so is a page of another site in your browser, such as a preview: it cannot open a terminal.`,
      calls: [
        { from: "cli", to: "api", label: "WebSocket: attach" },
        { from: "browser", to: "api", label: "the Terminal tab" }
      ],
      code: [
        { path: "src/cli/attach.ts", symbol: "attachTerminal" },
        { path: "src/control/api/access.ts", symbol: "apiAccess" }
      ]
    },
    {
      id: "wake-and-wait",
      label: "Wait",
      kind: "background",
      title: "The control plane wakes the pylon and waits",
      body: `A pylon that is paused has no terminal to show yet. So each try records that a person is active and wakes the reconcile loop, which wakes the pylon. The control plane tries again every second, for up to two minutes, and tells the client what it is waiting for.

Keys you type before the terminal is attached are dropped. Nothing you typed blind reaches a session.`,
      calls: [
        { from: "api", to: "registry", label: "a person is active" },
        { from: "api", to: "reconciler" },
        { from: "cli", to: "api", label: "waiting…", back: true }
      ],
      code: [{ path: "src/control/attach.ts", symbol: "serveAttach" }]
    },
    {
      id: "through-the-probe",
      label: "Probe",
      kind: "call",
      title: "The control plane opens a raw stream through the probe",
      body: `Once the pylon runs, the control plane asks the probe for a byte stream into it, the same kind the harness uses for tool calls. The probe starts the guest's side over ssh before it answers.

Why not connect to the probe yourself? A probe admits these routes from one caller only, the control plane's node. Roles, activity and waking all live on the control plane, so every terminal goes through it.`,
      calls: [
        { from: "api", to: "probe", label: "open a guest stream" },
        { from: "probe", to: "tailnet", label: "is it the control plane?" }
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
      kind: "call",
      title: "A relay in the pylon makes the terminal",
      body: `The stream is a plain pipe, and a terminal program needs a pty. So the first thing sent down the stream is a small Python relay. It makes a pty of the right size and runs Herdr Core's client in it.

The client attaches to the terminal you named. If you named none, it takes the Claude worker's terminal, or else a session Nexus opened, or else any live terminal. With none at all it shows Core's picker.`,
      calls: [{ from: "probe", to: "herdr-core", label: "relay, then attach" }],
      code: [
        { path: "src/guest-terminal.ts", symbol: "openTerminal" },
        { path: "src/guest-contract.ts", symbol: "attachScript" }
      ]
    },
    {
      id: "staying-up",
      label: "Attached",
      kind: "background",
      title: "An attached terminal keeps the pylon up",
      body: `With each observation the probe counts the terminals that someone is looking at. More than zero counts as a person being active, so the pylon does not pause under your hands.

Closing your terminal only detaches. The session keeps running in Herdr Core, and the agent in it does not notice.`,
      calls: [{ from: "reconciler", to: "probe", label: "viewers: 1", back: true }],
      code: [
        { path: "src/probe/guest/sessions.ts", symbol: "attachedTerminals" },
        { path: "src/guest-contract.ts", symbol: "coreViewer" }
      ]
    },
    {
      id: "reconnect",
      label: "Reconnect",
      kind: "insight",
      title: "A dropped link attaches again",
      body: `If the connection drops, the client tries again after 1, 2, 4, 8 and 16 seconds, then every 30, for about two minutes. That is long enough to ride through a deploy, which restarts the control plane and the probes.

It lands on the same session, because the session never left. The dashboard does the same while its page shows. A page that has been hidden for 10 minutes detaches, so the pylon can pause.`,
      calls: [{ from: "cli", to: "api", label: "attach again" }],
      code: [
        { path: "src/cli/kit.ts", symbol: "reconnectMs" },
        { path: "src/control/dashboard/terminal.js", symbol: "keepAttached" }
      ]
    },
    {
      id: "recap",
      label: "Recap",
      kind: "recap",
      title: "Your terminal, three hops away",
      body: `A WebSocket to the control plane, a byte stream through the probe, and a relay that makes a pty in the pylon. Every hop checks who is calling, and the first one wakes the pylon if it sleeps.

The session itself lives in Herdr Core. Attaching and detaching only change who is looking.`
    }
  ]
};
