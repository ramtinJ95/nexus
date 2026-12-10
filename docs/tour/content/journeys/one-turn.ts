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
      title: "A client posts the message",
      lead: "`nexus send` on the **CLI** and the dashboard's composer post a message to the same route of the **Control API**. It answers at once with 202, which says only that the message was taken, not that the model has answered.",
      calls: [
        {
          from: "cli",
          to: "api",
          label: "POST …/messages",
          does: "Posts to `/v1/threads/<thread>/messages`. The body has the text, a request ID that the client made up, and a mode."
        },
        {
          from: "browser",
          to: "api",
          label: "the composer",
          does: "The dashboard's composer posts a body of the same form to the same route."
        }
      ],
      points: ["The mode is `followUp`, the default, or `steer`."],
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
      title: "The API wakes the pylon and submits the input",
      lead: "The **Control API** gets the thread's pylon, the microVM that holds its checkout, to wake if it was paused. Then it submits the message to the **harness**, which runs the agent loop on the control plane.",
      calls: [
        {
          from: "api",
          to: "registry",
          label: "a person was active",
          does: "Records that a person was active."
        },
        {
          from: "api",
          to: "reconciler",
          does: "Wakes the reconcile loop for the thread's node. A paused pylon starts to wake now."
        },
        {
          from: "api",
          to: "harness",
          label: "submit the input",
          does: "Submits the message to the harness as an input."
        }
      ],
      points: [
        "The harness waits for the pylon before the run's first model request, because it first saves a snapshot of the checkout.",
        "A conversation that is busy keeps a `followUp` until the run ends.",
        "A `steer` goes in after the tools the agent is running now."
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
      title: "The harness calls the model",
      lead: "The **harness** calls the model from inside the control plane's process. Its model login is in a file that only the control plane opens.",
      calls: [
        {
          from: "harness",
          to: "models",
          does: "Sends the conversation to the model, and commits what comes back."
        },
        {
          from: "harness",
          to: "registry",
          label: "a turn is running",
          does: "When a run starts, marks the thread's turn as running."
        }
      ],
      points: [
        "The reconcile loop reads that mark, and keeps the pylon running for as long as the turn lasts."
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
      title: "A tool call opens the pylon's pipe",
      lead: "The model answers with a tool call: run this command, read that file. The **harness** runs no tool itself. It opens a pipe to the pylon through the **probe**, the agent on the pylon's machine.",
      calls: [
        {
          from: "harness",
          to: "probe",
          label: "open the pipe",
          does: "Waits until the pylon runs, then opens a connection to the pylon's probe and asks to upgrade it to a raw byte stream."
        }
      ],
      points: [
        "There is one such pipe for each pylon.",
        "It is opened at the first tool call, and again after a lost link."
      ],
      code: [
        { path: "src/control/harness/pylon-env.ts", symbol: "pylonEnvs" },
        { path: "src/control/locator.ts", symbol: "registryLocator" }
      ]
    },
    {
      id: "in-the-pylon",
      label: "Run",
      title: "The tool runs in the checkout",
      lead: "Before it answers, the **probe** starts the **pi-env daemon** inside the pylon. From then on a tool call goes down the stream, and its result travels back the same way.",
      calls: [
        {
          from: "probe",
          to: "pi-env",
          label: "start the daemon",
          does: "Starts the daemon over ssh into the guest. The daemon's input and output are the stream."
        },
        {
          from: "pi-env",
          to: "workspace",
          does: "The harness writes the tool call to the stream, and the daemon runs it in the checkout."
        }
      ],
      points: [
        "If the pylon does not run, the probe answers 409.",
        "If the daemon does not start within 8 seconds, the probe answers 504."
      ],
      code: [
        { path: "src/protocol/streams.ts", symbol: "serveByteStream" },
        { path: "src/backends/pylon-vm/pylon-guest.ts", symbol: "pylonGuest" }
      ]
    },
    {
      id: "when-it-breaks",
      label: "Failure",
      title: "A cut-off tool call is never run again",
      lead: "A pipe carries a call at most once. If the link drops, the tool call fails, and the model decides for itself what to do next.",
      calls: [
        {
          from: "harness",
          to: "probe",
          label: "the link drops",
          back: true,
          does: 'The tool call fails with "connection lost". The model sees an ordinary error.'
        }
      ],
      points: [
        "When the link drops, the daemon kills every command it started.",
        "If the control plane itself dies in the middle of a call, the harness picks its unfinished runs up when it starts again, and tells the model that the tool was interrupted and may have partly run."
      ],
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
      title: "Every commit streams to every client",
      lead: "The **Control API** watches the conversation, and holds a server-sent event stream open to each client that follows it. Every commit of the **harness** goes out to all of them.",
      calls: [
        {
          from: "api",
          to: "harness",
          label: "watch the conversation",
          does: "Watches the conversation for each new commit."
        },
        {
          from: "cli",
          to: "api",
          label: "frames",
          back: true,
          does: "Frames arrive on the CLI's stream. The first is the whole view. Each one after it carries only what changed."
        },
        {
          from: "browser",
          to: "api",
          label: "frames",
          back: true,
          does: "The dashboard gets the same frames on a stream of its own."
        }
      ],
      points: [
        "A slow client does not hold the agent up. It gets the latest view once it catches up."
      ],
      code: [
        { path: "src/control/api/sse.ts", symbol: "eventStreams" },
        { path: "src/control/conversation-view.ts", symbol: "viewFrames" }
      ]
    },
    {
      id: "the-reply",
      label: "Reply",
      title: "The run ends: reply, event, attention",
      lead: "When the run ends, the **harness** records the reply in the **registry**. With it comes the thread's attention: the one thing that most needs you, such as a failure, a question, or a reply you have not read.",
      calls: [
        {
          from: "harness",
          to: "registry",
          label: "the reply · turn ended",
          does: "One transaction moves the thread's last reply forward, adds a turn-ended event to the event log, and works out the thread's attention."
        },
        {
          from: "cli",
          to: "api",
          label: "attention changed",
          back: true,
          does: "The CLI hears from the API that the thread's attention changed."
        },
        {
          from: "browser",
          to: "api",
          label: "mark seen",
          does: "The dashboard marks the reply seen while its thread's page is open and focused."
        }
      ],
      points: [
        "`nexus seen` marks a reply seen from the CLI.",
        "The seen mark is shared by every client, and it is not activity.",
        "Opening the thread's page is activity, and wakes a paused pylon.",
        "With the turn over, the pylon pauses after it has been idle for a while."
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
      title: "A Claude worker runs its loop in the pylon",
      lead: "A thread's agent can be **Claude Code** in place of the harness. Then the loop runs inside the pylon, on the node's Claude token, and a message reaches it through the **probe**.",
      calls: [
        {
          from: "api",
          to: "probe",
          label: "type the message",
          does: "A message takes the same route into the API, but the API hands it to the probe."
        },
        {
          from: "probe",
          to: "herdr-core",
          does: "Types the message into a terminal of Herdr Core, which hosts every session of the pylon."
        },
        {
          from: "herdr-core",
          to: "claude-code",
          does: "The terminal is the one Claude Code runs in, so the message reaches the agent."
        },
        {
          from: "claude-code",
          to: "models",
          does: "Claude Code runs the loop itself, and calls the model on the node's Claude token."
        },
        {
          from: "claude-code",
          to: "probe",
          does: "Claude Code's hooks tell the probe when a turn starts and ends."
        }
      ],
      points: [
        "The conversation is pulled, not pushed. After the hooks report, the control plane reads the session's transcript through the probe, stores it, and streams it to the clients."
      ],
      code: [
        { path: "src/control/worker-conversation.ts", symbol: "claudeConversations" },
        { path: "src/control/inbox.ts", symbol: "typeIntoClaude" }
      ]
    },
    {
      id: "recap",
      label: "Recap",
      title: "The loop on one side, the tools on the other",
      lead: "The loop ran on the control plane and the tools ran in the pylon. The pylon never saw the model login, and the conversation never lived in the pylon.",
      points: [
        "A message became an input to the harness.",
        "The harness called the model, sent each tool call down a pipe to the pylon, and committed every step.",
        "Each commit went out to every client that was watching."
      ],
      recap: true
    }
  ]
};
