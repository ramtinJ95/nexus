import { error } from "@sveltejs/kit";

import { tour } from "#lib/server/tour.ts";

import type { EntryGenerator, PageServerLoad } from "./$types";

export const entries: EntryGenerator = () =>
  Object.values(tour.journeys).flatMap((journey) =>
    journey.steps.map((step) => ({ journey: journey.id, step: step.id }))
  );

export const load: PageServerLoad = ({ params }) => {
  const journey = tour.journeys[params.journey];
  const step = journey?.steps.find(({ id }) => id === params.step);
  if (!journey || !step) error(404, "The tour has no such step.");
  return { journey, stepIndex: step.index };
};
