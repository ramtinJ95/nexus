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
      kind: "call",
      title: "The agent pushes a branch and opens the pull request itself",
      body: `Nexus has no operation that opens a pull request. The agent does it with its own tools, \`git push\` and \`gh pr create\`, like any other command it runs in the pylon.

Nexus does not take the agent's word for it either. The probe reads the checkout's git facts, and the control plane sees a branch that was pushed to the project's repository.`,
      calls: [
        { from: "harness", to: "probe", label: "a tool call" },
        { from: "probe", to: "pi-env" },
        { from: "pi-env", to: "workspace" },
        { from: "workspace", to: "github", label: "push · open the PR" }
      ],
      code: [{ path: "src/control/pr-watch-model.ts", symbol: "pushedBranches" }]
    },
    {
      id: "the-watch",
      label: "Watch",
      kind: "background",
      title: "PR watch links the pull request and keeps reading it",
      body: `PR watch asks GitHub which pull request belongs to the pushed branch, and saves the link. From then on it reads that pull request every two minutes, and at once when a turn of the thread ends.

Failed checks, a merge conflict, and reviews and comments from the repository's owner, members and collaborators go to the agent as one message. That wakes the agent on purpose. Ten wakes in a row for comments alone end the watch, so a loop of comments cannot run forever.`,
      calls: [
        { from: "pr-watch", to: "github" },
        { from: "pr-watch", to: "registry", label: "save the link" },
        { from: "pr-watch", to: "harness" }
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
      kind: "call",
      title: "A review starts, with a reviewer on another model",
      body: `A review starts when you ask for one with \`nexus review\`, or on its own if the project says so. The review loop starts the reviewer as a thread of its own, with its own pylon, on the pull request's branch.

The reviewer runs a different model from the builder. A builder on the harness gets a Claude worker as its reviewer, and a Claude worker gets the harness. Only you can land what a Claude reviewer approved, because code in its pylon could have written its verdict. A project can ask for a second reviewer on large or sensitive changes.`,
      calls: [
        { from: "pr-watch", to: "review-loop" },
        { from: "review-loop", to: "github", label: "the PR and its files" },
        { from: "review-loop", to: "registry", label: "save the review" },
        { from: "review-loop", to: "threads", label: "start the reviewer" }
      ],
      code: [
        { path: "src/control/review.ts", symbol: "reviewLoop" },
        { path: "src/control/review.ts", symbol: "reviewerFor" },
        { path: "src/control/policy.ts", symbol: "secondReviewRule" }
      ]
    },
    {
      id: "findings",
      label: "Findings",
      kind: "call",
      title: "Findings go back to the builder",
      body: `The reviewer ends its reply with a block of JSON: its findings, each with a priority from P0 to P3. The review loop reads the block and works the verdict out itself. The review is approved exactly when no finding from P0 to P2 is open. P3 findings are notes.

Open findings go to the builder as a message. The builder answers each one as fixed, which takes a push, or as rejected, with a reason. Then the reviewer looks again, for up to five rounds. After that the review goes to you.`,
      calls: [
        { from: "review-loop", to: "harness", label: "read the verdict · send findings" },
        { from: "review-loop", to: "github", label: "read the new head" }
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
      kind: "call",
      title: "The checks run in pylons of their own",
      body: `Two scripts of the project decide whether the change works. \`.nexus/check\` is the typecheck and the tests. \`.nexus/verify\` is a live check of the running system. Each runs in a fresh pylon with no agent in it, cloned at the pull request's head.

The verdict is the script's exit status as the probe reports it. Nothing that is written inside the pylon counts. A failure goes back to the builder as a P0 finding.`,
      calls: [
        { from: "review-loop", to: "threads", label: "start a check thread" },
        { from: "review-loop", to: "probe", label: "run .nexus/check" },
        { from: "review-loop", to: "github", label: "is there a .nexus/verify?" }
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
      kind: "question",
      title: "What holds a landing, and who may wave it through?",
      body: `Before anything merges, the loop lists the holds: reasons this change must not land by itself. Some come from what the change is: the reviewer names them, such as secrets, login, the egress allowlist, or a migration that deletes data. In Nexus's own repository the changed paths name them too. For those the loop asks you a question, and your answer Land lets it through.

Other holds nobody can wave through: a reviewer on the builder's own model, an approval by a Claude reviewer, open findings, a failed check, a merge conflict.`,
      calls: [
        { from: "review-loop", to: "github", label: "what does it change?" },
        { from: "review-loop", to: "registry", label: "ask the person" },
        { from: "browser", to: "api", label: "the answer: Land" }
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
      kind: "call",
      title: "The landing takes its turn and merges",
      body: `A pull request into \`main\` of Nexus's own repository also deploys, and those land one at a time. A pull request of any other project is landed once it merges. A landing that deploys waits while another one merges, deploys or rolls back, and while the release that should run is not healthy on every node. When it takes its turn, it writes down the release that runs now, to have something to roll back to.

It checks the whole policy against GitHub once more, then squash-merges. The merge names the approved head's commit, so GitHub refuses it if the branch moved in between.`,
      calls: [
        { from: "review-loop", to: "registry", label: "take the turn" },
        { from: "review-loop", to: "github", label: "squash-merge this commit" }
      ],
      code: [
        { path: "src/control/landing.ts", symbol: "landing" },
        { path: "src/control/review-model.ts", symbol: "Phase" }
      ]
    },
    {
      id: "the-deploy",
      label: "Deploy",
      kind: "background",
      title: "Each node's deployer installs the release",
      body: `The loop sets the merge as the release every node should run. The API asks each probe to wake its deployer, a root worker that is no part of the probe. The deployer asks the control plane what should run, and refuses a commit that is not on the release branch.

The control plane installs first, and waits until no turn is running. The probes follow once it is healthy. An install is a build, a switch of a link, and a restart. The release counts as healthy only when every node says so.`,
      calls: [
        { from: "review-loop", to: "registry", label: "the release that should run" },
        { from: "api", to: "probe", label: "wake the deployer" },
        { from: "probe", to: "deployer" },
        { from: "deployer", to: "api", label: "what should run? · report" },
        { from: "deployer", to: "github" }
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
      kind: "insight",
      title: "A failed deploy rolls back twice over",
      body: `On the node, a release that does not come up healthy is undone from a journal the deployer keeps locally. It moves the link back and restarts the old release, without asking an API that may be the thing that broke.

On the control plane, the loop sees the failed report, sets the release that should run back to the one it wrote down, and waits for every node to be healthy on it. Either way the review ends with you, and the merge stays on \`main\`.`,
      calls: [
        { from: "deployer", to: "api", label: "report: rolled back" },
        { from: "review-loop", to: "registry", label: "run the previous release" }
      ],
      code: [
        { path: "src/deploy/install.ts", symbol: "ReleaseInstaller" },
        { path: "src/deploy/plan.ts", symbol: "quarantined" }
      ]
    },
    {
      id: "recap",
      label: "Recap",
      kind: "recap",
      title: "Automatic where it is safe, yours where it is not",
      body: `A Claude worker's change can go from pushed to deployed without you: reviewed by another model, checked in a clean pylon, merged at exactly the approved commit, and installed node by node, with a way back.

It stops and asks you when a rule says it must: when the change touches secrets, login, the network or data, when the rounds run out, and when a deploy fails.`
    }
  ]
};
