import { error } from "@sveltejs/kit";

import { tour } from "#lib/server/tour.ts";

import type { EntryGenerator, PageServerLoad } from "./$types";

export const entries: EntryGenerator = () =>
  Object.keys(tour.components).map((component) => ({ component }));

export const load: PageServerLoad = ({ params }) => {
  const component = tour.components[params.component];
  if (!component) error(404, "The tour has no such component.");
  return { component };
};
