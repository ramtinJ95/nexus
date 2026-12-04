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
      title: "An admin names the person",
      lead: "On a single-person install, the configuration lists devices. On a shared install it lists **people**: a tailnet login, and the role admin or engineer.",
      focus: ["people"],
      points: [
        "The installer writes the list, with `--person <login>=engineer`, and restarts the control plane. It refuses to remove the only admin.",
        "The list is read once, at startup.",
        "Everything else asks the list one question: is this install shared, and if so, who is this login?"
      ],
      callout: {
        kind: "key-idea",
        text: "The list is the switch. With no people listed, a caller is a device again and one person owns every thread, so single-person and shared installs run from the same code."
      },
      code: [
        { path: "src/control/people.ts", symbol: "peopleSchema" },
        { path: "src/deploy/setup.ts", symbol: "setup" }
      ]
    },
    {
      id: "whois",
      label: "Whois",
      title: "Whois gives a login, not only a machine",
      lead: "As on a single-person install, the **Control API** asks **tailscaled** who is at the other end of a connection. On a shared install it keeps more of the answer.",
      calls: [
        { from: "cli", to: "api", does: "A request arrives from a laptop." },
        {
          from: "api",
          to: "tailnet",
          label: "whois: login and tags",
          does: "Asks who is calling, and keeps the node's ID, the tailnet login of its user, and the device's tags."
        }
      ],
      points: [
        "A device with tags belongs to no user, so it has no login. That is how a server on the tailnet can never pass for a person."
      ],
      code: [{ path: "src/node-base/tailscaled.ts", symbol: "parseWhois" }]
    },
    {
      id: "a-role",
      label: "Role",
      title: "The login becomes a role",
      lead: "Now the **Control API** has a login. The list of **people** decides whether the caller is a person, and with which role.",
      calls: [
        {
          from: "api",
          to: "people",
          does: "Looks the login up in the list, which gives it the role admin or engineer."
        }
      ],
      points: [
        "A caller is a person when their device is neither the control node nor a registered node, and their login is on the list.",
        "An admin also holds the role that may deploy.",
        "Anyone else on the tailnet gets nothing, however their device is set up.",
        "The one exception is the control node's own address, which is no person and may only read."
      ],
      code: [
        { path: "src/control/people.ts", symbol: "personOf" },
        { path: "src/control/api/access.ts", symbol: "apiAccess" }
      ]
    },
    {
      id: "owner-only",
      label: "Owner",
      title: "Each route says who may call it",
      lead: "Every route has a policy: any person, the thread's owner, or an admin. The **registry**, the SQLite file with every thread, holds each thread's owner, so the **Control API** can refuse a teammate.",
      calls: [
        {
          from: "api",
          to: "registry",
          label: "who owns the thread?",
          does: "Reads the thread's owner, the login of whoever started it."
        }
      ],
      points: [
        "A teammate who tries to message your thread gets a 403 that names you.",
        "Reading is open to the whole team. But a teammate's read never wakes your pylon, the microVM of your thread, and does not count as you being active.",
        "Creating and editing projects takes an admin."
      ],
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
      title: "The same door, with a name on every caller",
      lead: "A single-person install asks which machine is calling and stops there. A shared install asks which person, what role they hold, and whether the thread is theirs.",
      points: [
        "Nothing about the tailnet changed. There is still no password and no token for a person.",
        "The identity was already in the whois answer, and a single-person install did not need it."
      ],
      recap: true
    }
  ]
};
