import type { Journey } from "../../src/lib/tour/types.ts";

export const admittingAPerson: Journey = {
  id: "admitting-a-person",
  title: "Who is calling?",
  edition: "multiplayer",
  summary: "On a shared install a caller is a person with a role, not a device on a list.",
  steps: [
    {
      id: "naming-a-person",
      label: "People",
      kind: "storage",
      title: "An admin names the person",
      body: `On main, the configuration lists devices. On a shared install it lists people: a tailnet login, and the role admin or engineer. The installer writes the list, with \`--person <login>=engineer\`, and restarts the control plane. It refuses to remove the only admin.

The list is read once, at startup. Everything else asks it one question: is this install shared, and if so, who is this login?`,
      focus: ["people"],
      callout: {
        kind: "key-idea",
        text: "The list is the switch. With no people listed, a caller is a device again and one person owns every thread, so the single-person install keeps working on the branch."
      },
      code: [
        { path: "src/control/people.ts", symbol: "peopleSchema" },
        { path: "src/deploy/setup.ts", symbol: "setup" }
      ]
    },
    {
      id: "whois",
      label: "Whois",
      kind: "call",
      title: "Whois gives a login, not only a machine",
      body: `A request arrives from a laptop. As on main, the API asks tailscaled who is at the other end. On this branch it keeps more of the answer: the node's ID, the tailnet login of its user, and the device's tags.

A device with tags belongs to no user, so it has no login. That is how a server on the tailnet can never pass for a person.`,
      calls: [
        { from: "cli", to: "api" },
        { from: "api", to: "tailnet", label: "whois: login and tags" }
      ],
      code: [{ path: "src/node-base/tailscaled.ts", symbol: "parseWhois" }]
    },
    {
      id: "a-role",
      label: "Role",
      kind: "call",
      title: "The login becomes a role",
      body: `The API looks the login up in the list of people. A caller is a person when their device is neither the control node nor a registered node, and their login is on the list. An admin also holds the role that may deploy.

Anyone else on the tailnet gets nothing, however their device is set up. The one exception is the control node's own address, which is no person and may only read.`,
      calls: [{ from: "api", to: "people" }],
      code: [
        { path: "src/control/people.ts", symbol: "personOf" },
        { path: "src/control/api/access.ts", symbol: "apiAccess" }
      ]
    },
    {
      id: "owner-only",
      label: "Owner",
      kind: "insight",
      title: "Each route says who may call it",
      body: `Every route has a policy: any person, the thread's owner, or an admin. The registry holds each thread's owner, the login of whoever started it. A teammate who tries to message your thread gets a 403 that names you.

Reading is open to the whole team. But a teammate's read never wakes your pylon, and does not count as you being active. Creating and editing projects takes an admin.`,
      calls: [{ from: "api", to: "registry", label: "who owns the thread?" }],
      callout: {
        kind: "good-to-know",
        text: "An admin can abort, archive and delete anyone's thread. An admin cannot message it or attach to it: those are the owner's."
      },
      code: [
        { path: "src/control/api/access.ts", symbol: "adminPolicy" },
        { path: "src/control/thread-store.ts", symbol: "threadStore" }
      ]
    },
    {
      id: "recap",
      label: "Recap",
      kind: "recap",
      title: "The same door, with a name on every caller",
      body: `Main asks which machine is calling and stops there. Multiplayer asks which person, what role they hold, and whether the thread is theirs.

Nothing about the tailnet changed. There is still no password and no token for a person. The identity was already in the whois answer, and main did not need it.`
    }
  ]
};
