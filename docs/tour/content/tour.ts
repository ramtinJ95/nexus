import type { Journey, Section } from "../src/lib/tour/types.ts";
import { admittingAPerson } from "./journeys/admitting-a-person.ts";
import { anEngineersThread } from "./journeys/an-engineers-thread.ts";
import { archiveAndWake } from "./journeys/archive-and-wake.ts";
import { attachingATerminal } from "./journeys/attaching-a-terminal.ts";
import { oneTurn } from "./journeys/one-turn.ts";
import { openingAPreview } from "./journeys/opening-a-preview.ts";
import { pullRequestToDeployed } from "./journeys/pull-request-to-deployed.ts";
import { reviewWithoutLanding } from "./journeys/review-without-landing.ts";
import { startingAThread } from "./journeys/starting-a-thread.ts";
import { theMap } from "./journeys/the-map.ts";

// The tour's table of contents. A journey shows once it is in `journeys` and in a section. A
// section of the multiplayer edition is listed on the Multiplayer tab, not on the first page.

export const sections: Section[] = [
  { id: "the-parts", title: "Start here", journeys: ["the-map"] },
  {
    id: "a-thread",
    title: "Follow a thread",
    journeys: ["starting-a-thread", "one-turn", "archive-and-wake"]
  },
  {
    id: "reaching-in",
    title: "Reach into a pylon",
    journeys: ["attaching-a-terminal", "opening-a-preview"]
  },
  { id: "shipping", title: "Ship the work", journeys: ["pull-request-to-deployed"] },
  {
    id: "multiplayer",
    title: "What multiplayer changes",
    edition: "multiplayer",
    journeys: ["admitting-a-person", "an-engineers-thread", "review-without-landing"]
  }
];

export const journeys: Journey[] = [
  theMap,
  startingAThread,
  oneTurn,
  archiveAndWake,
  attachingATerminal,
  openingAPreview,
  pullRequestToDeployed,
  admittingAPerson,
  anEngineersThread,
  reviewWithoutLanding
];
