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
      title: "The agent pushes with its owner's token",
      lead: "The agent pushes its branch and opens a pull request, as on a single-person install. But every request that its pylon, the thread's microVM, sends to GitHub now passes the **GitHub guard** on the node first.",
      calls: [
        {
          from: "workspace",
          to: "github-guard",
          label: "git push · gh pr create",
          does: "A push to a branch that is not the default one and a new pull request are on the guard's list, so they pass."
        },
        {
          from: "github-guard",
          to: "github",
          does: "The node swaps the owner's token in, and the requests go on to GitHub."
        }
      ],
      points: ["The pull request's author is the engineer whose thread opened it."],
      code: [{ path: "src/pylon-vm/github-guard.ts", symbol: "githubGuardHook" }]
    },
    {
      id: "asking",
      label: "Ask",
      title: "The owner asks for a review",
      lead: "Only the thread's owner can ask the **Control API** for a review: `nexus review`. The project does not start reviews by itself here.",
      calls: [
        {
          from: "cli",
          to: "api",
          label: "POST …/review",
          does: "Posts the owner's request for a review."
        }
      ],
      points: [
        "The same route family has a request to land, which on a single-person install has Nexus merge. On a shared install it is refused before anything happens.",
        "The refusal says that an engineer merges on GitHub."
      ],
      code: [
        { path: "src/control/api/review-routes.ts", symbol: "reviewRoutes" },
        { path: "src/control/people.ts", symbol: "landingOff" }
      ]
    },
    {
      id: "the-reviewer",
      label: "Reviewer",
      title: "One reviewer, on the asker's login",
      lead: "The **review loop** starts one reviewer: a Claude worker, which is Claude Code as the agent, in a pylon of its own. The builder's owner owns it, and it runs on that owner's login.",
      calls: [
        {
          from: "review-loop",
          to: "threads",
          label: "start the reviewer",
          does: "Starts the reviewer as a thread of its own, through the thread starter."
        },
        {
          from: "review-loop",
          to: "registry",
          label: "save the review",
          does: "Saves the review to the registry, the control plane's SQLite file."
        }
      ],
      points: [
        "There is no second reviewer.",
        "The reviewer's pylon counts against its owner's cap on running pylons like any other, and waits in the same line for room.",
        "The time it waits in line does not count against the three hours a reviewer has."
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
      title: "An agent's merge or approval gets a 403",
      lead: "The agent's requests carry a real person's token, and that person may well have the right to merge. So the control plane refusing to land is not enough. The **GitHub guard** refuses the request itself.",
      calls: [
        {
          from: "workspace",
          to: "github-guard",
          label: "gh pr merge → 403",
          back: true,
          does: "A 403 that names the guard comes back to the pylon in answer to the agent's merge."
        }
      ],
      points: [
        "The guard looks at each request by its host and what it asks, before the token is swapped in.",
        "A merge, an approving review, a write to the default branch and a deleted ref are all refused this way.",
        "The refusal goes to the pylon's log."
      ],
      callout: {
        kind: "key-idea",
        text: "The rule is enforced where the token is added, outside the VM. Code inside the pylon cannot get round it, because it never holds the token."
      },
      code: [{ path: "src/pylon-vm/github-guard.ts", symbol: "refusal" }]
    },
    {
      id: "a-person-merges",
      label: "Merge",
      title: "So who merges?",
      lead: "A person does, on **GitHub**, in their browser. The approved review tells the owner so.",
      focus: ["github", "review-loop"],
      points: [
        "Nexus sets no release afterwards, and nothing deploys because a pull request merged.",
        "What stands between an approval and the default branch is then the repository's own rules on GitHub, which is where a team usually wants them."
      ],
      code: [{ path: "src/control/github.ts", symbol: "controlGitHub" }]
    },
    {
      id: "recap",
      label: "Recap",
      title: "Review by agents, merge by people",
      lead: "On a single-person install, one person trusts their own install to merge and deploy their own work. On a shared install the changes belong to a team, so the last step goes back to a person. Nexus enforces that twice.",
      points: [
        "**The control plane** lands nothing.",
        "**The node** refuses a merge that an agent sends with its owner's token."
      ],
      recap: true
    }
  ]
};
