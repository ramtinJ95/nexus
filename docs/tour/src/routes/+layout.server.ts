import { tour } from "#lib/server/tour.ts";

export function load() {
  return {
    maps: tour.maps,
    // What a page needs of a component to name it and link to it.
    components: Object.fromEntries(
      Object.values(tour.components).map(({ id, name, kind, caption, only }) => [
        id,
        { id, name, kind, caption, only }
      ])
    ),
    sections: tour.sections.map((section) => ({
      id: section.id,
      title: section.title,
      edition: section.edition,
      journeys: section.journeys.map((id) => {
        const journey = tour.journeys[id]!;
        return {
          id,
          title: journey.title,
          summary: journey.summary,
          firstStep: journey.steps[0]!.id,
          steps: journey.steps.map((step) => ({ id: step.id, title: step.title }))
        };
      })
    }))
  };
}
