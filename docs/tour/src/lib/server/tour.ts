import { resolve } from "node:path";

import { tourOfRepository } from "../tour/repository.ts";

// The tour, put together once for the build. Vite runs from docs/tour, two folders below the
// repository's root.
//
// The workflow that publishes the tour sets TOUR_REF to the commit it builds, so that every link
// to main's code is a permanent one, and TOUR_REQUIRE_MULTIPLAYER, so that a build that could
// not check the multiplayer branch's code fails where it would otherwise only say so.
const ref = process.env.TOUR_REF;
export const tour = tourOfRepository(resolve(process.cwd(), "../.."), {
  ...(ref ? { ref } : {}),
  requireMultiplayer: process.env.TOUR_REQUIRE_MULTIPLAYER === "1"
});

for (const note of tour.notes) console.warn(`tour: ${note}`);
