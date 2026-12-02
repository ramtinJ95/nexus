import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";

import { tourOfRepository } from "../tour/repository.ts";
import { around, cameraOn, cardOf, centre, connector, crosses, groupBoxes, overlap, zoomed } from "./layout.ts";

const tour = tourOfRepository(resolve(import.meta.dirname, "../../../../.."));
const maps = [tour.maps.main, tour.maps.multiplayer];

// The map is laid out by hand, in content/components.ts. These hold for whatever is there.
for (const map of maps) {
  const cards = new Map(map.nodes.map((node) => [node.id, cardOf(node)]));
  const ids = [...cards.keys()];

  test(`no two cards of the ${map.edition} map touch`, () => {
    const touching = ids.flatMap((a, index) =>
      ids.slice(index + 1).filter((b) => overlap(cards.get(a)!, cards.get(b)!, 12)).map((b) => `${a} and ${b}`)
    );
    assert.deepEqual(touching, []);
  });

  test(`no line of the ${map.edition} map runs through a card`, () => {
    const through = map.edges.flatMap((edge) => {
      const line = connector(cards.get(edge.from)!, cards.get(edge.to)!);
      return ids
        .filter((id) => id !== edge.from && id !== edge.to && crosses(line.start, line.end, cards.get(id)!))
        .map((id) => `${edge.from} → ${edge.to} through ${id}`);
    });
    assert.deepEqual(through, []);
  });

  test(`no group of the ${map.edition} map holds a card of another`, () => {
    const everything = map.nodes.map((node) => node.id);
    const inside = groupBoxes(map.nodes, map.groups, everything).flatMap((group) =>
      map.nodes
        .filter((node) => node.group !== group.id && overlap(group.box, cards.get(node.id)!))
        .map((node) => `${node.id} in ${group.id}`)
    );
    assert.deepEqual(inside, []);
  });
}

test("the camera shows all it frames, in the middle, and no closer than asked", () => {
  const boxes = [cardOf({ x: 0, y: 0 }), cardOf({ x: 6, y: 4 })];
  const viewport = { width: 800, height: 500 };
  const camera = cameraOn(boxes, viewport, 40);
  const box = around(boxes)!;
  assert.ok(box.width * camera.scale <= viewport.width - 80 + 1e-9);
  assert.ok(box.height * camera.scale <= viewport.height - 80 + 1e-9);
  const middle = centre(box);
  assert.ok(Math.abs(middle.x * camera.scale + camera.x - 400) < 1e-9);
  assert.ok(Math.abs(middle.y * camera.scale + camera.y - 250) < 1e-9);
  assert.equal(cameraOn([cardOf({ x: 0, y: 0 })], viewport, 40, 1.1).scale, 1.1);
});

test("zooming keeps the point under the pointer where it is", () => {
  const camera = { x: 30, y: -20, scale: 0.8 };
  const at = { x: 200, y: 150 };
  const next = zoomed(camera, 1.5, at);
  const world = { x: (at.x - camera.x) / camera.scale, y: (at.y - camera.y) / camera.scale };
  assert.ok(Math.abs(world.x * next.scale + next.x - at.x) < 1e-9);
  assert.ok(Math.abs(world.y * next.scale + next.y - at.y) < 1e-9);
  assert.equal(zoomed(camera, 100, at).scale, 2);
});

test("a line runs from border to border, and its shift is the same side in both directions", () => {
  const a = cardOf({ x: 0, y: 0 });
  const b = cardOf({ x: 2, y: 0 });
  const line = connector(a, b);
  assert.ok(line.start.x > a.x + a.width && line.end.x < b.x);
  assert.equal(line.start.y, line.end.y);
  assert.equal(connector(a, b, 8).start.y, connector(b, a, 8).start.y);
  assert.notEqual(connector(a, b, 8).start.y, connector(a, b, -8).start.y);
});

test("a segment crosses a box only when it passes through it", () => {
  const box = { x: 10, y: 10, width: 20, height: 10 };
  assert.equal(crosses({ x: 0, y: 15 }, { x: 40, y: 15 }, box), true);
  assert.equal(crosses({ x: 0, y: 0 }, { x: 40, y: 5 }, box), false);
  assert.equal(crosses({ x: 0, y: 15 }, { x: 5, y: 15 }, box), false);
});
