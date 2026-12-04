import assert from "node:assert/strict";
import { test } from "node:test";

import { spread, stageLines, turnOf } from "./lines.ts";

const call = (from: string, to: string, back = false) => ({ from, to, label: `${from} to ${to}`, back });

test("a step's own calls travel in order, and the calls before it stay as quiet lines", () => {
  const steps = [{ calls: [call("cli", "api")] }, { calls: [call("api", "probe"), call("probe", "vm")] }];
  const lines = stageLines(steps, 1);
  assert.deepEqual(
    lines.map((line) => [line.from, line.to, line.state, line.order]),
    [["cli", "api", "before", 0], ["api", "probe", "now", 0], ["probe", "vm", "now", 1]]
  );
});

test("a call the step shows again is drawn once, as the step's own", () => {
  const steps = [{ calls: [call("cli", "api")] }, { calls: [call("cli", "api", true)] }];
  const lines = stageLines(steps, 1);
  assert.equal(lines.length, 1);
  assert.deepEqual([lines[0]!.state, lines[0]!.back], ["now", true]);
});

test("a step that the journey does not have draws only what came before", () => {
  assert.deepEqual(stageLines([{ calls: [call("cli", "api")] }], 5).map((line) => line.state), ["before"]);
});

test("two lines between one pair of cards are moved apart, and a single line is not moved", () => {
  const lines = spread([call("api", "probe"), call("probe", "api"), call("api", "vm")]);
  assert.deepEqual(lines.map((line) => line.shift), [-8, 8, 0]);
});

test("the dots of a step travel one after another within the loop", () => {
  const first = turnOf(0, 3);
  const second = turnOf(1, 3);
  const last = turnOf(2, 3);
  assert.ok(first.start > 0 && first.start < first.end);
  assert.ok(second.start > first.start && last.start > second.start);
  assert.ok(last.end < 1);
  assert.equal(first.loop, second.loop);
});
