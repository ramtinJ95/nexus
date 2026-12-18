import type { Journey } from "../../src/lib/tour/types.ts";

export const pullRequestToDeployed: Journey = {
  id: "pull-request-to-deployed",
  title: "From pull request to deployed",
  summary:
    "The agent opens a pull request. Nexus reviews it on another model, checks it, merges it, deploys it, and rolls back if that fails.",
  steps: [
    {
      id: "the-agent-pushes",
      label: "Push",
      title: "The agent opens the pull request itself",
      lead: "Nexus has no operation that opens a pull request. The agent does it with its own tools, like any other command it runs in its **pylon**, the microVM that holds the checkout.",
      calls: [
        {
          from: "harness",
          to: "probe",
          label: "a tool call",
          does: "The harness, which runs the agent loop on the control plane, sends the command as a tool call."
        },
        {
          from: "probe",
          to: "pi-env",
          does: "The probe on the pylon's machine passes it to the daemon in the pylon."
        },
        {
          from: "pi-env",
          to: "workspace",
          does: "The daemon runs `git push` and `gh pr create` in the checkout."
        },
        {
          from: "workspace",
          to: "github",
          label: "push · open the PR",
          does: "The branch and the pull request reach the project's repository."
        }
      ],
      points: [
        "Nexus does not take the agent's word for it. The probe reads the checkout's git facts, and the control plane sees a branch that was pushed to the project's repository."
      ],
      code: [{ path: "src/control/pr-watch-model.ts", symbol: "pushedBranches" }]
    },
    {
      id: "the-watch",
      label: "Watch",
      title: "PR watch links and reads the pull request",
      lead: "**PR watch** finds the pull request that belongs to the pushed branch and keeps reading it. News of it goes to the agent as one message, which wakes the agent on purpose.",
      calls: [
        {
          from: "pr-watch",
          to: "github",
          does: "Asks which pull request belongs to the branch. Then reads it every two minutes, and at once when a turn of the thread ends."
        },
        {
          from: "pr-watch",
          to: "registry",
          label: "save the link",
          does: "Saves the link in the registry, the control plane's SQLite file."
        },
        {
          from: "pr-watch",
          to: "harness",
          does: "Sends failed checks, a merge conflict, and reviews and comments to the agent as one message."
        }
      ],
      points: [
        "Reviews and comments count only from the repository's owner, members and collaborators.",
        "Ten wakes in a row for comments alone end the watch, so a loop of comments cannot run forever."
      ],
      facts: [
        { label: "It reads GitHub every", value: "2 minutes" },
        { label: "The watch ends after", value: "10 comment wakes in a row" }
      ],
      callout: {
        kind: "good-to-know",
        text: "The reads use the control plane's own GitHub token, which never goes to a pylon. So watching a pull request wakes no pylon."
      },
      code: [
        { path: "src/control/pr-watch.ts", symbol: "prWatcher" },
        { path: "src/control/pr-watch-model.ts", symbol: "commentCap" }
      ]
    },
    {
      id: "a-reviewer",
      label: "Reviewer",
      title: "A reviewer starts on another model",
      lead: "The **review loop** starts a reviewer as a thread of its own, with its own pylon, on the pull request's branch. The reviewer runs a different model from the builder, the agent that opened the pull request.",
      calls: [
        {
          from: "pr-watch",
          to: "review-loop",
          does: "Tells the review loop that a pull request is linked."
        },
        {
          from: "review-loop",
          to: "github",
          label: "the PR and its files",
          does: "Reads the pull request and the files it changes."
        },
        {
          from: "review-loop",
          to: "registry",
          label: "save the review",
          does: "Saves the new review."
        },
        {
          from: "review-loop",
          to: "threads",
          label: "start the reviewer",
          does: "Asks the thread starter for the reviewer's thread and its pylon."
        }
      ],
      points: [
        "A review starts when you ask for one with `nexus review`, or on its own if the project says so.",
        "A builder on the harness gets a Claude worker as its reviewer, which is Claude Code in the pylon as the agent. A Claude worker gets the harness.",
        "Nexus does not land on a Claude reviewer's approval, and your Land does not get past that hold: code in its pylon could have written its verdict. To land is to merge and, for Nexus's own repository, to deploy.",
        "A project can ask for a second reviewer on large or sensitive changes."
      ],
      code: [
        { path: "src/control/review.ts", symbol: "reviewLoop" },
        { path: "src/control/review-seats.ts", symbol: "reviewerFor" },
        { path: "src/control/policy.ts", symbol: "secondReviewRule" }
      ]
    },
    {
      id: "findings",
      label: "Findings",
      title: "Findings go back to the builder",
      lead: "The reviewer lists what it found, and the **review loop** works the verdict out itself. Open findings go to the builder, and then the reviewer looks again.",
      calls: [
        {
          from: "review-loop",
          to: "harness",
          label: "read the verdict · send findings",
          does: "Reads the block of JSON that ends the reviewer's reply, and sends the open findings to the builder as a message."
        },
        {
          from: "review-loop",
          to: "github",
          label: "read the new head",
          does: "Reads the pull request's new head before the next round."
        }
      ],
      points: [
        "Each finding has a priority from P0 to P3. The review is approved exactly when no finding from P0 to P2 is open. P3 findings are notes.",
        "The builder answers each finding as fixed, which takes a push, or as rejected, with a reason.",
        "The reviewer looks again for up to five rounds, or the project's limit for a review that started on its own. After that the review goes to you."
      ],
      facts: [
        { label: "A finding's priority", value: "P0 to P3" },
        { label: "Approved with none open in", value: "P0 to P2" },
        { label: "Rounds, at most", value: "5" }
      ],
      callout: {
        kind: "key-idea",
        text: "The reviewer does not decide whether it approved. Code does, from the findings it listed."
      },
      code: [
        { path: "src/control/review-model.ts", symbol: "verdictSchema" },
        { path: "src/control/agent-protocol.ts", symbol: "tokenBlocks" }
      ]
    },
    {
      id: "the-checks",
      label: "Checks",
      title: "The checks run in pylons of their own",
      lead: "Two scripts of the project decide whether the change works. The **review loop** runs each in a pylon of its own and reads the result through the **probe**.",
      calls: [
        {
          from: "review-loop",
          to: "threads",
          label: "start a check thread",
          does: "Starts a check thread: a fresh pylon with no agent in it, cloned at the pull request's head."
        },
        {
          from: "review-loop",
          to: "probe",
          label: "run .nexus/check",
          does: "Runs `.nexus/check` in that pylon. The verdict is the script's exit status as the probe reports it."
        },
        {
          from: "review-loop",
          to: "github",
          label: "is there a .nexus/verify?",
          does: "Checks whether the project has a `.nexus/verify`."
        }
      ],
      points: [
        "`.nexus/check` is the typecheck and the tests. `.nexus/verify` is a live check of the running system.",
        "Nothing that is written inside the pylon counts.",
        "A failure goes back to the builder as a P0 finding."
      ],
      callout: {
        kind: "watch-out",
        text: "The builder's pylon and the reviewer's never run the check. Code in them could change what it says."
      },
      code: [
        { path: "src/control/gate.ts", symbol: "checkRuns" },
        { path: "src/control/gate.ts", symbol: "verifyGate" }
      ]
    },
    {
      id: "holds",
      label: "Holds",
      title: "What holds a landing, and who lets it through?",
      lead: "Before anything merges, the **review loop** lists the holds: reasons this change must not land by itself. You can let some of them through. Others nobody can.",
      calls: [
        {
          from: "review-loop",
          to: "github",
          label: "what does it change?",
          does: "Reads what the pull request changes."
        },
        {
          from: "review-loop",
          to: "registry",
          label: "ask the person",
          does: "Asks you a question about the holds a person may let through."
        },
        {
          from: "browser",
          to: "api",
          label: "the answer: Land",
          does: "Your answer, Land, lets the change through."
        }
      ],
      points: [
        "**Yours to let through.** Holds that come from what the change is, such as secrets, login, the egress allowlist, or a migration that deletes data.",
        "The reviewer names those holds. In Nexus's own repository the changed paths name them too.",
        "**Nobody's to let through.** A reviewer on the builder's own model, an approval by a Claude reviewer, open findings, a failed check, a merge conflict."
      ],
      code: [
        { path: "src/control/policy.ts", symbol: "headHolds" },
        { path: "src/control/holds.ts", symbol: "holdRule" },
        { path: "src/control/policy.ts", symbol: "landPress" }
      ]
    },
    {
      id: "the-merge",
      label: "Merge",
      title: "The landing takes its turn and merges",
      lead: "The **review loop** lands the pull request with a squash-merge. A landing that also deploys must take its turn first, because those land one at a time.",
      calls: [
        {
          from: "review-loop",
          to: "registry",
          label: "take the turn",
          does: "Takes the turn, and writes down the release that runs now, to have something to roll back to."
        },
        {
          from: "review-loop",
          to: "github",
          label: "squash-merge this commit",
          does: "Checks the whole policy against GitHub once more, then squash-merges."
        }
      ],
      points: [
        "A pull request into `main` of Nexus's own repository also deploys. A pull request of any other project is landed once it merges.",
        "A landing that deploys waits while another one merges, deploys or rolls back, and while the release that should run is not healthy on every node.",
        "The merge names the approved head's commit, so GitHub refuses it if the branch moved in between."
      ],
      code: [
        { path: "src/control/landing.ts", symbol: "landing" },
        { path: "src/contract/reviews.ts", symbol: "Phase" }
      ]
    },
    {
      id: "the-deploy",
      label: "Deploy",
      title: "Each node's deployer installs the release",
      lead: "The merge becomes the release that every node should run. On each node a **deployer**, a root worker that is no part of the probe, installs it.",
      calls: [
        {
          from: "review-loop",
          to: "registry",
          label: "the release that should run",
          does: "Sets the merge as the release that should run."
        },
        {
          from: "api",
          to: "probe",
          label: "wake the deployer",
          does: "Asks each probe to wake its deployer."
        },
        {
          from: "probe",
          to: "deployer",
          does: "Wakes the deployer, through a file that a systemd path unit watches."
        },
        {
          from: "deployer",
          to: "api",
          label: "what should run? · report",
          does: "Asks the control plane what should run, and reports the health of what it installed."
        },
        {
          from: "deployer",
          to: "github",
          does: "Fetches the commit it installs. It refuses a commit that is not on the release branch."
        }
      ],
      points: [
        "The control plane installs first, and waits until no turn is running. The probes follow once it is healthy.",
        "An install is a build, a switch of a link, and a restart.",
        "The release counts as healthy only when every node says so."
      ],
      code: [
        { path: "src/protocol/deploy.ts", symbol: "releaseOutcome" },
        { path: "src/deploy/plan.ts", symbol: "planDeploy" },
        { path: "src/deploy/worker.ts", symbol: "reconcileRole" }
      ]
    },
    {
      id: "rollback",
      label: "Rollback",
      title: "A failed deploy rolls back twice over",
      lead: "A release that does not come up healthy is undone in two places: by the **deployer** on the node, and by the **review loop** on the control plane.",
      calls: [
        {
          from: "deployer",
          to: "api",
          label: "report: rolled back",
          does: "Reports that the release failed and the node rolled back."
        },
        {
          from: "review-loop",
          to: "registry",
          label: "run the previous release",
          does: "Sees the failed report, and sets the release that should run back to the one it wrote down."
        }
      ],
      points: [
        "The deployer undoes the release from a journal it keeps locally. It moves the link back and restarts the old release, without asking an API that may be the thing that broke.",
        "After it sets the release back, the loop waits for every node to be healthy on it.",
        "Either way the review ends with you, and the merge stays on `main`."
      ],
      code: [
        { path: "src/deploy/install.ts", symbol: "ReleaseInstaller" },
        { path: "src/deploy/plan.ts", symbol: "quarantined" }
      ]
    },
    {
      id: "recap",
      label: "Recap",
      title: "Automatic where safe, yours where not",
      lead: "A Claude worker's change can go from pushed to deployed without you. It stops and asks you when a rule says it must.",
      points: [
        "On its own, a change is reviewed by another model, checked in a clean pylon, merged at exactly the approved commit, and installed node by node, with a way back.",
        "It asks you when the change touches secrets, login, the network or data.",
        "It asks you when the rounds run out, and when a deploy fails."
      ],
      recap: true
    }
  ]
};
