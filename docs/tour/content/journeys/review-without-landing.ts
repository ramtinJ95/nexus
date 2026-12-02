import type { Journey } from "../../src/lib/tour/types.ts";

export const reviewWithoutLanding: Journey = {
  id: "review-without-landing",
  title: "A pull request that Nexus will not merge",
  edition: "multiplayer",
  summary:
    "Review stays. Merging goes back to people, and a guard on the node makes sure an agent cannot do it either.",
  steps: [
    {
      id: "the-push",
      label: "Push",
      kind: "call",
      title: "The agent pushes with its owner's token",
      body: `The agent pushes its branch and opens a pull request, as on main. But every request the pylon sends to GitHub now passes a guard on the node first. A push to a branch that is not the default one and a new pull request are on its list, so they pass.

Then the node swaps the owner's token in. The pull request's author is the engineer whose thread opened it.`,
      calls: [
        { from: "workspace", to: "github-guard", label: "git push · gh pr create" },
        { from: "github-guard", to: "github" }
      ],
      code: [{ path: "src/pylon-vm/github-guard.ts", symbol: "githubGuardHook" }]
    },
    {
      id: "asking",
      label: "Ask",
      kind: "call",
      title: "The owner asks for a review",
      body: `Only the thread's owner can ask: \`nexus review\`. The project does not start reviews by itself here.

The same route family has a request to land. On a shared install it is refused before anything happens, and the refusal says that an engineer merges on GitHub.`,
      calls: [{ from: "cli", to: "api", label: "POST …/review" }],
      code: [
        { path: "src/control/api/review-routes.ts", symbol: "reviewRoutes" },
        { path: "src/control/people.ts", symbol: "landingOff" }
      ]
    },
    {
      id: "the-reviewer",
      label: "Reviewer",
      kind: "call",
      title: "One reviewer, on the asker's login",
      body: `The review loop starts one reviewer: a Claude worker in a pylon of its own, owned by the builder's owner and running on that owner's login. There is no second reviewer.

The reviewer's pylon counts against its owner's cap like any other, and waits in the same line. The time it waits there does not count against the three hours a reviewer has.`,
      calls: [
        { from: "review-loop", to: "threads", label: "start the reviewer" },
        { from: "review-loop", to: "registry", label: "save the review" }
      ],
      callout: {
        kind: "watch-out",
        text: "With a cap of two, a review's check pylon can wait for room behind the builder and the reviewer themselves."
      },
      code: [{ path: "src/control/review.ts", symbol: "reviewLoop" }]
    },
    {
      id: "the-guard",
      label: "Guard",
      kind: "insight",
      title: "An agent that tries to approve or merge gets a 403",
      body: `The agent holds a real person's token, and that person may well have the right to merge. So the control plane refusing to land is not enough. The guard looks at each request by its host and what it asks, before the token is swapped in.

A merge, an approving review, a write to the default branch and a deleted ref get a 403 that names the guard. The refusal goes to the pylon's log.`,
      calls: [{ from: "workspace", to: "github-guard", label: "gh pr merge → 403", back: true }],
      callout: {
        kind: "key-idea",
        text: "The rule is enforced where the token is added, outside the VM. Code inside the pylon cannot get round it, because it never holds the token."
      },
      code: [{ path: "src/pylon-vm/github-guard.ts", symbol: "refusal" }]
    },
    {
      id: "a-person-merges",
      label: "Merge",
      kind: "question",
      title: "So who merges?",
      body: `A person does, on GitHub, in their browser. The approved review tells the owner so. Nexus sets no release afterwards, and nothing deploys because a pull request merged.

What stands between an approval and the default branch is then the repository's own rules on GitHub, which is where a team usually wants them.`,
      focus: ["github", "review-loop"],
      code: [{ path: "src/control/github.ts", symbol: "controlGitHub" }]
    },
    {
      id: "recap",
      label: "Recap",
      kind: "recap",
      title: "Review by agents, merge by people",
      body: `On main, one person trusts their own install to merge and deploy their own work. On a shared install the changes belong to a team, so the last step goes back to a person.

Nexus enforces that twice: the control plane lands nothing, and the node refuses a merge that an agent sends with its owner's token.`
    }
  ]
};
