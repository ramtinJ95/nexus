import { tour } from "#lib/server/tour.ts";

export function load() {
  return {
    multiplayer: tour.multiplayer,
    // What a shared install adds to the single-person map, and what it changes about shared parts.
    added: Object.values(tour.components).filter((component) => component.only === "multiplayer"),
    changed: Object.values(tour.components).filter((component) => component.inMultiplayer !== null),
    gone: Object.values(tour.components).filter((component) => component.only === "main")
  };
}
