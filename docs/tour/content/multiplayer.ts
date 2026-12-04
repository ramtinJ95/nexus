import type { Multiplayer } from "../src/lib/tour/types.ts";

// The Multiplayer tab: what the `multiplayer` branch changes, set beside main.
//
// The branch moves on its own, so the tour describes it at one commit. The build checks the
// multiplayer journeys' code references against that commit and links to it, and prints a note
// when the branch has moved past it. To bring the tab up to date, set `commit` and `commitDate`
// to the branch's head, run the build, and change what it refuses.

export const multiplayer: Multiplayer = {
  commit: "0f7a55eb49250eea774adfe68ada9d3d94a8a2e0",
  commitDate: "2026-12-02",
  summary:
    "Main is an install for one person: every device you admit is you, every thread is yours, and one set of credentials serves them all. The `multiplayer` branch turns that into a shared install, for a team of about eight engineers on a company tailnet.",
  questions: [
    {
      question: "Who is calling?",
      answer:
        "A person, not a device. Whois gives the caller's tailnet login, and `people` gives that login the role admin or engineer."
    },
    {
      question: "Whose thread is this?",
      answer:
        "It belongs to the engineer who started it. Only that owner messages it, attaches to it or asks for its review."
    },
    {
      question: "Whose credentials does this pylon use?",
      answer:
        "Its owner's. A pylon gets its owner's logins and nobody else's, as placeholders that the node swaps at the network edge."
    }
  ],
  switchedOn:
    "A list of `people` in the control plane's configuration switches it on. Without that list the people rules are off: a caller is a device again, and one person owns every thread. A few of the branch's defaults still differ from main.",
  status: [
    "A long-lived branch, not merged into main. Main is merged into it regularly.",
    "All 37 planned slices have code on the branch.",
    "The last slice, GitHub App logins, merged on 1 December 2026, after the branch's handoff notes were written. It has not been tried live.",
    "Before that, the branch was rehearsed as a real install with VM pylons and one person.",
    "It has not yet run on the machine it is meant for, nor with two real people."
  ],
  differences: [
    {
      aspect: "Who a caller is",
      main: "A device. The API admits the tailnet devices that its configuration lists, and any of them is the person.",
      multiplayer:
        "A person. Whois gives the caller's tailnet login, and `people` gives that login the role admin or engineer. A tagged device or a node is never a person."
    },
    {
      aspect: "Who may act on a thread",
      main: "Any admitted device, on every thread.",
      multiplayer:
        "The thread belongs to the engineer who started it. Only the owner messages it, attaches to it or asks for its review. An admin may also abort, archive and delete it."
    },
    {
      aspect: "Reading someone else's thread",
      main: "There is nobody else. A read by a person counts as activity and can wake the pylon.",
      multiplayer:
        "Teammates may read it. Only the owner's requests wake its pylon or keep it awake, and read marks are kept for each person."
    },
    {
      aspect: "Where the agent runs",
      main: "By default in the harness on the control plane, on the install's one model login. A Claude worker in the pylon is the other choice.",
      multiplayer:
        "Always in the pylon: Claude Code, on the owner's own login. The harness runs no thread, and is kept only to judge why a pylon failed."
    },
    {
      aspect: "Credentials",
      main: "One value for each secret, in a file on the node. A project grants its pylons the ones they need.",
      multiplayer:
        "One file for each person on the control plane, with their Claude, GitHub and ChatGPT logins. A pylon gets its owner's logins and nobody else's, as placeholders that the node swaps at the network edge. A project's other secrets still come from the file on the node."
    },
    {
      aspect: "Git and GitHub",
      main: "A pylon may use SSH with the node's one key. Commits carry the identity the install configures.",
      multiplayer:
        "HTTPS only, with no SSH key. Pushes carry the owner's token, and the commits and the pull request are the owner's."
    },
    {
      aspect: "Who merges",
      main: "The review loop can: it squash-merges with the control plane's token, deploys, and rolls back.",
      multiplayer:
        "Nexus never merges. Every request to land is refused, and an engineer merges on GitHub."
    },
    {
      aspect: "Review",
      main: "A reviewer on another model than the builder's, a second reviewer where the project asks, and reviews a project starts by itself.",
      multiplayer:
        "One reviewer, a Claude worker that the builder's owner owns, on that owner's login. No second reviewer."
    },
    {
      aspect: "What a pylon may ask of GitHub",
      main: "Whatever its token allows, on the hosts the allowlist names.",
      multiplayer:
        "A guard on the node passes a push to a branch, a pull request, a comment and a read. It answers 403 to a merge, an approving review and a write to the default branch."
    },
    {
      aspect: "Capacity",
      main: "No limit for each person. A start that finds no room is refused.",
      multiplayer:
        "A cap on running pylons for each person, two unless `people` says otherwise. A start that does not fit is accepted and waits in its node's line. No pylon in use is paused to make room."
    },
    {
      aspect: "Templates",
      main: "Built from the commit of the thread that needs one.",
      multiplayer:
        "Built only from the head of the default branch. A thread whose setup differs boots fresh."
    },
    {
      aspect: "Your own setup in a pylon",
      main: "A dotfiles repository that every pylon pulls, and the setup baked into the image.",
      multiplayer:
        "A clean base image, and the dotfiles repository if the install names one. On top of that, `nexus setup sync` uploads an engineer's Claude and Codex config files, without credentials, and a bundle of their plugins and skills."
    },
    {
      aspect: "Releases",
      main: "The deployer installs only commits on `main`.",
      multiplayer: "The deployer follows a configured release branch, `multiplayer` on the shared install."
    },
    {
      aspect: "Removing someone",
      main: "Does not arise.",
      multiplayer:
        "The installer's `--remove-person` takes a person out of `people` and deletes their stored logins. At the next start their open threads are archived, and the probes forget their values."
    }
  ]
};
