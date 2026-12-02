import type { Journey } from "../../src/lib/tour/types.ts";

export const oneTurn: Journey = {
  id: "one-turn",
  title: "One turn of the agent",
  summary:
    "A message goes in, the model asks for a tool, the tool runs in the pylon, and the answer streams to every client.",
  steps: [
    {
      id: "a-message",
      label: "Message",
      kind: "call",
      title: "A client posts the message",
      body: `\`nexus send\` and the dashboard's composer post to the same route, \`/v1/threads/<thread>/messages\`. The body has the text, a request ID that the client made up, and a mode: \`followUp\`, the default, or \`steer\`.

The answer comes at once, with 202. It says only that the message was taken, not that the model has answered.`,
      calls: [
        { from: "cli", to: "api", label: "POST …/messages" },
        { from: "browser", to: "api", label: "the composer" }
      ],
      callout: {
        kind: "key-idea",
        text: "The request ID is what makes a resend safe. The same ID is the same message, however often it arrives."
      },
      code: [
        { path: "src/control/api/thread-routes.ts", symbol: "threadRoutes" },
        { path: "src/contract/threads-parse.ts", symbol: "messageSchema" }
      ]
    },
    {
      id: "wake-and-submit",
      label: "Submit",
      kind: "call",
      title: "The API records it, wakes the pylon, and submits the input",
      body: `The API records that a person was active and wakes the reconcile loop for the thread's node. If the pylon was paused, it starts to wake now. The harness waits for it before the run's first model request, because it first saves a snapshot of the checkout.

Then it submits the message to the harness. A conversation that is busy keeps a \`followUp\` until the run ends. A \`steer\` goes in after the tools the agent is running now.`,
      calls: [
        { from: "api", to: "registry", label: "a person was active" },
        { from: "api", to: "reconciler" },
        { from: "api", to: "harness", label: "submit the input" }
      ],
      callout: {
        kind: "good-to-know",
        text: "The conversation is not in the registry. The harness keeps it in a SQLite file of its own, and the registry holds only its ID."
      },
      code: [
        { path: "src/control/thread-agent.ts", symbol: "threadAgents" },
        { path: "src/control/harness/host.ts", symbol: "openHarnessHost" }
      ]
    },
    {
      id: "the-model",
      label: "Model",
      kind: "call",
      title: "The harness calls the model",
      body: `The harness runs inside the control plane's process. Its model login is in a file that only the control plane opens. It sends the conversation to the model and commits what comes back.

When a run starts, the harness marks the thread's turn as running in the registry. The reconcile loop reads that mark, and keeps the pylon running for as long as the turn lasts.`,
      calls: [
        { from: "harness", to: "models" },
        { from: "harness", to: "registry", label: "a turn is running" }
      ],
      callout: {
        kind: "watch-out",
        text: "The harness has an OpenAI provider only. Anthropic is reached from Claude Code inside a pylon, never from the control plane."
      },
      code: [
        { path: "src/control/harness/credentials.ts", symbol: "harnessModels" },
        { path: "src/control/harness/activity.ts", symbol: "trackActivity" }
      ]
    },
    {
      id: "a-tool-call",
      label: "Tool",
      kind: "call",
      title: "The model asks for a tool, and the harness opens the pylon's pipe",
      body: `The model answers with a tool call: run this command, read that file. The harness waits until the pylon runs, then opens a connection to the pylon's probe and asks to upgrade it to a raw byte stream.

There is one such pipe for each pylon. It is opened at the first tool call, and again after a lost link.`,
      calls: [{ from: "harness", to: "probe", label: "open the pipe" }],
      code: [
        { path: "src/control/harness/pylon-env.ts", symbol: "pylonEnvs" },
        { path: "src/control/locator.ts", symbol: "registryLocator" }
      ]
    },
    {
      id: "in-the-pylon",
      label: "Run",
      kind: "call",
      title: "The tool runs in the checkout",
      body: `Before it answers, the probe starts a daemon in the pylon, over ssh into the guest. The daemon's input and output are the stream. The harness writes the tool call, the daemon runs it in the checkout, and the result travels back the same way.

If the pylon does not run, the probe answers 409. If the daemon does not start within 8 seconds, it answers 504.`,
      calls: [
        { from: "probe", to: "pi-env", label: "start the daemon" },
        { from: "pi-env", to: "workspace" }
      ],
      code: [
        { path: "src/protocol/streams.ts", symbol: "serveByteStream" },
        { path: "src/backends/pylon-vm/pylon-guest.ts", symbol: "pylonGuest" }
      ]
    },
    {
      id: "when-it-breaks",
      label: "Failure",
      kind: "insight",
      title: "A tool call that is cut off is never run again",
      body: `A pipe carries a call at most once. If the link drops, the daemon kills every command it started, and the tool call fails with "connection lost". The model sees an ordinary error, and decides for itself what to do next.

If the control plane itself dies in the middle of a call, the harness picks its unfinished runs up when it starts again, and tells the model that the tool was interrupted and may have partly run.`,
      calls: [{ from: "harness", to: "probe", label: "the link drops", back: true }],
      callout: {
        kind: "key-idea",
        text: "Nexus does not guess whether a command is safe to repeat. It tells the model what happened."
      },
      code: [
        { path: "src/protocol/streams.ts", symbol: "StreamEnd" },
        { path: "src/control/harness/host.ts", symbol: "HarnessHost" }
      ]
    },
    {
      id: "streaming",
      label: "Stream",
      kind: "call",
      title: "Every commit streams to every client",
      body: `The API watches the conversation, and holds a server-sent event stream open to each client that follows it. The first frame is the whole view. Each one after it carries only what changed.

A slow client does not hold the agent up. It gets the latest view once it catches up.`,
      calls: [
        { from: "api", to: "harness", label: "watch the conversation" },
        { from: "cli", to: "api", label: "frames", back: true },
        { from: "browser", to: "api", label: "frames", back: true }
      ],
      code: [
        { path: "src/control/api/sse.ts", symbol: "eventStreams" },
        { path: "src/control/conversation-view.ts", symbol: "viewFrames" }
      ]
    },
    {
      id: "the-reply",
      label: "Reply",
      kind: "storage",
      title: "The run ends: a reply, an event, and attention",
      body: `When the run ends, the harness records the reply. One transaction moves the thread's last reply forward, adds a turn-ended event to the event log, and works out the thread's attention: the one thing that most needs you, such as a failure, a question, or a reply you have not read.

The dashboard marks a reply seen while its thread's page is open and focused, and \`nexus seen\` does it from the CLI. The mark is shared by every client and is not activity. Opening the thread's page is activity, and wakes a paused pylon. With the turn over, the pylon pauses after it has been idle for a while.`,
      calls: [
        { from: "harness", to: "registry", label: "the reply · turn ended" },
        { from: "cli", to: "api", label: "attention changed", back: true },
        { from: "browser", to: "api", label: "mark seen" }
      ],
      callout: {
        kind: "key-idea",
        text: "Unread is a fact the control plane holds. The CLI, the dashboard and the extensions all show the same one."
      },
      code: [
        { path: "src/control/attention.ts", symbol: "attentionOf" },
        { path: "src/control/thread-store.ts", symbol: "threadStore" }
      ]
    },
    {
      id: "a-claude-worker",
      label: "Claude worker",
      kind: "insight",
      title: "A Claude worker runs its loop in the pylon",
      body: `A thread's agent can be Claude Code in place of the harness. Then the loop runs inside the pylon, on the node's Claude token. A message takes the same route into the API, but the API hands it to the probe, which types it into Claude Code's terminal.

The conversation is pulled, not pushed. Claude Code's hooks tell the probe when a turn starts and ends. The control plane then reads the session's transcript through the probe, stores it, and streams it to the clients.`,
      calls: [
        { from: "api", to: "probe", label: "type the message" },
        { from: "probe", to: "herdr-core" },
        { from: "herdr-core", to: "claude-code" },
        { from: "claude-code", to: "models" },
        { from: "claude-code", to: "probe" }
      ],
      code: [
        { path: "src/control/claude-conversation.ts", symbol: "claudeConversations" },
        { path: "src/control/inbox.ts", symbol: "typeIntoClaude" }
      ]
    },
    {
      id: "recap",
      label: "Recap",
      kind: "recap",
      title: "The loop on one side, the tools on the other",
      body: `A message became an input to the harness. The harness called the model, sent each tool call down a pipe to the pylon, and committed every step. Each commit went out to every client that was watching.

The pylon never saw the model login, and the conversation never lived in the pylon.`
    }
  ]
};
