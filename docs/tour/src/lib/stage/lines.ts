// The lines the stage draws for a step: the step's own calls, which carry a moving dot, and the
// calls of the steps before it, which stay as quiet lines.

export type StageLine = {
  from: string;
  to: string;
  label: string;
  // The dot travels from `to` to `from`: the step is about what comes back.
  back: boolean;
  state: "now" | "before";
  // Its turn among the step's own lines, from 0. The dots travel one after another.
  order: number;
  // How far to move the line sideways, so that two lines between one pair of cards stay apart.
  shift: number;
};

type Call = { from: string; to: string; label: string; back: boolean };

const APART = 16;
const pairOf = (line: { from: string; to: string }) => [line.from, line.to].sort().join(" ");

export function stageLines(steps: { calls: Call[] }[], current: number): StageLine[] {
  const now = (steps[current]?.calls ?? []).map((call, order) => ({ ...call, state: "now" as const, order }));
  const drawn = new Set(now.map((line) => `${line.from} ${line.to}`));
  const before: (Call & { state: "before"; order: number })[] = [];
  for (const step of steps.slice(0, current))
    for (const call of step.calls) {
      const key = `${call.from} ${call.to}`;
      if (drawn.has(key)) continue;
      drawn.add(key);
      before.push({ ...call, back: false, state: "before", order: 0 });
    }
  return spread([...before, ...now]);
}

// Lines between the same two cards, in either direction, are moved apart around the middle.
export function spread<Line extends { from: string; to: string }>(lines: Line[]): (Line & { shift: number })[] {
  const count = new Map<string, number>();
  for (const line of lines) count.set(pairOf(line), (count.get(pairOf(line)) ?? 0) + 1);
  const seen = new Map<string, number>();
  return lines.map((line) => {
    const pair = pairOf(line);
    const index = seen.get(pair) ?? 0;
    seen.set(pair, index + 1);
    return { ...line, shift: (index - ((count.get(pair) ?? 1) - 1) / 2) * APART };
  });
}

// Every edge of a map as a quiet line, for a stage that shows the whole map.
export function mapLines(edges: { from: string; to: string; label: string }[]): StageLine[] {
  return spread(edges.map(({ from, to, label }) => ({ from, to, label, back: false, state: "before" as const, order: 0 })));
}

// How long one dot travels, how long the next one waits for it, and the rest before the
// step's dots start over, in seconds.
export const TRAVEL = 0.9;
export const TURN = 0.75;
export const REST = 1.6;

// When in the step's loop the dot of a line travels, as fractions of the loop.
export function turnOf(order: number, count: number) {
  const loop = Math.max(count - 1, 0) * TURN + TRAVEL + REST;
  const start = Math.max((order * TURN) / loop, 0.0005);
  const end = (order * TURN + TRAVEL) / loop;
  return { loop, start, end };
}
