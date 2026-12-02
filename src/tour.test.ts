import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { tourOfRepository } from "../docs/tour/src/lib/tour/repository.ts";

// The tour in docs/tour names files and the functions they declare. It is published from main,
// so a change that renames one of them must fail here, in the change, and not in the publish
// after it has landed.
test("the tour in docs/tour names only code that the repository has", () => {
  const tour = tourOfRepository(resolve(import.meta.dirname, ".."));
  assert.ok(Object.keys(tour.journeys).length > 0);
});
