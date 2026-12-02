// Where things are on the stage. The map's content places each component on a grid. This turns
// the grid into boxes, lines between boxes, and a camera that frames some of them.

export type Point = { x: number; y: number };
export type Box = { x: number; y: number; width: number; height: number };
export type Size = { width: number; height: number };

// One step of the grid, and the card that sits at each place on it.
export const COLUMN = 236;
export const ROW = 122;
export const CARD: Size = { width: 196, height: 64 };

// Room between a group's border and its cards, and above them for the group's label.
const GROUP_PADDING = 20;
const GROUP_LABEL = 26;
// How far from a card's border a line starts and ends.
const LINE_GAP = 5;

export type Placed = { id: string; x: number; y: number; group: string | null };

// The card of a component, by the place the content gives it.
export function cardOf(node: { x: number; y: number }): Box {
  return {
    x: node.x * COLUMN - CARD.width / 2,
    y: node.y * ROW - CARD.height / 2,
    width: CARD.width,
    height: CARD.height
  };
}

export function centre(box: Box): Point {
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

// The smallest box around all of them. Null for none.
export function around(boxes: Box[]): Box | null {
  if (boxes.length === 0) return null;
  const left = Math.min(...boxes.map((box) => box.x));
  const top = Math.min(...boxes.map((box) => box.y));
  const right = Math.max(...boxes.map((box) => box.x + box.width));
  const bottom = Math.max(...boxes.map((box) => box.y + box.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

// The box of each group that has a card among `shown`, around those cards.
export function groupBoxes(nodes: Placed[], groups: { id: string; label: string }[], shown: string[]) {
  return groups.flatMap((group) => {
    const cards = nodes
      .filter((node) => node.group === group.id && shown.includes(node.id))
      .map(cardOf);
    const box = around(cards);
    if (!box) return [];
    return [
      {
        id: group.id,
        label: group.label,
        box: {
          x: box.x - GROUP_PADDING,
          y: box.y - GROUP_PADDING - GROUP_LABEL,
          width: box.width + 2 * GROUP_PADDING,
          height: box.height + 2 * GROUP_PADDING + GROUP_LABEL
        }
      }
    ];
  });
}

// How the stage looks at the map: the map is scaled, then moved by x and y.
export type Camera = { x: number; y: number; scale: number };

export const MIN_SCALE = 0.3;
export const MAX_SCALE = 2;

// The camera that shows all of `boxes` in the middle of the viewport, as large as fits but no
// larger than `closest`, so that two cards do not fill the stage.
export function cameraOn(boxes: Box[], viewport: Size, margin = 64, closest = 1.1): Camera {
  const box = around(boxes);
  if (!box || viewport.width <= 0 || viewport.height <= 0) return { x: 0, y: 0, scale: 1 };
  const room = {
    width: Math.max(viewport.width - 2 * margin, 80),
    height: Math.max(viewport.height - 2 * margin, 80)
  };
  const scale = Math.max(
    MIN_SCALE,
    Math.min(closest, room.width / box.width, room.height / box.height)
  );
  const middle = centre(box);
  return {
    x: viewport.width / 2 - middle.x * scale,
    y: viewport.height / 2 - middle.y * scale,
    scale
  };
}

// The camera after zooming by `factor`, with the point `at` of the viewport staying put.
export function zoomed(camera: Camera, factor: number, at: Point): Camera {
  const scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, camera.scale * factor));
  const applied = scale / camera.scale;
  return {
    x: at.x - (at.x - camera.x) * applied,
    y: at.y - (at.y - camera.y) * applied,
    scale
  };
}

// Where the ray from a box's centre towards `towards` leaves the box.
function leaves(box: Box, towards: Point): Point {
  const from = centre(box);
  const dx = towards.x - from.x;
  const dy = towards.y - from.y;
  if (dx === 0 && dy === 0) return from;
  const reach = Math.min(
    dx === 0 ? Infinity : box.width / 2 / Math.abs(dx),
    dy === 0 ? Infinity : box.height / 2 / Math.abs(dy)
  );
  return { x: from.x + dx * reach, y: from.y + dy * reach };
}

export type Connector = { start: Point; end: Point; middle: Point; length: number };

// The straight line from one card to another, from border to border. `shift` moves it sideways,
// to keep two lines between the same pair of cards apart. The side does not depend on which of
// the two cards the line starts from.
export function connector(from: Box, to: Box, shift = 0): Connector {
  const a = centre(from);
  const b = centre(to);
  const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  // A normal that points the same way for a → b and b → a.
  const flip = a.x < b.x || (a.x === b.x && a.y < b.y) ? 1 : -1;
  const normal = { x: (-(b.y - a.y) / length) * flip, y: ((b.x - a.x) / length) * flip };
  const moved = (point: Point) => ({ x: point.x + normal.x * shift, y: point.y + normal.y * shift });
  const startAt = leaves(from, b);
  const endAt = leaves(to, a);
  const along = { x: (b.x - a.x) / length, y: (b.y - a.y) / length };
  const start = moved({ x: startAt.x + along.x * LINE_GAP, y: startAt.y + along.y * LINE_GAP });
  const end = moved({ x: endAt.x - along.x * LINE_GAP, y: endAt.y - along.y * LINE_GAP });
  return {
    start,
    end,
    middle: { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 },
    length: Math.hypot(end.x - start.x, end.y - start.y)
  };
}

export function pathOf(from: Point, to: Point) {
  const number = (value: number) => Math.round(value * 10) / 10;
  return `M${number(from.x)} ${number(from.y)}L${number(to.x)} ${number(to.y)}`;
}

// Whether the segment from `a` to `b` passes through the box.
export function crosses(a: Point, b: Point, box: Box): boolean {
  let enter = 0;
  let leave = 1;
  const clip = (delta: number, low: number, high: number) => {
    if (delta === 0) return low <= 0 && high >= 0;
    const first = low / delta;
    const second = high / delta;
    enter = Math.max(enter, Math.min(first, second));
    leave = Math.min(leave, Math.max(first, second));
    return enter < leave;
  };
  return (
    clip(b.x - a.x, box.x - a.x, box.x + box.width - a.x) &&
    clip(b.y - a.y, box.y - a.y, box.y + box.height - a.y)
  );
}

export function overlap(a: Box, b: Box, room = 0) {
  return (
    a.x < b.x + b.width + room &&
    b.x < a.x + a.width + room &&
    a.y < b.y + b.height + room &&
    b.y < a.y + a.height + room
  );
}
