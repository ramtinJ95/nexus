import assert from "node:assert/strict";
import { test } from "node:test";

import { buildTour, type TourSources } from "./build.ts";
import type { Component, Journey } from "./types.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

const files: Record<string, string> = {
  "src/api.ts": "export function serve() {}\nexport function send() {}\n",
  "src/probe.ts": 'import { serve } from "./api.ts";\nexport function run() {}\n',
  src: ""
};
const branchFiles: Record<string, string> = { ...files, "src/people.ts": "export const people = [];\n" };

const component = (name: string, at: [number, number], more: Partial<Component> = {}): Component => ({
  name,
  kind: "service",
  at,
  caption: name,
  summary: name,
  paths: ["src"],
  ...more
});

const journey: Journey = {
  id: "one-call",
  title: "One call",
  summary: "The API calls the probe.",
  steps: [
    {
      id: "the-call",
      label: "Call",
      title: "The API calls the probe",
      lead: "It does.",
      calls: [{ from: "api", to: "probe", does: "Sends the job." }],
      code: [{ path: "src/probe.ts", symbol: "run" }]
    },
    { id: "recap", label: "Recap", title: "That was it", lead: "Yes.", recap: true }
  ]
};

// A tour of two components and one call, which builds. Each test breaks one thing about it.
function sources(change: (sources: TourSources) => void = () => {}): TourSources {
  const made: TourSources = {
    groups: [{ id: "node", label: "Node" }],
    components: {
      api: component("API", [0, 0]),
      probe: component("Probe", [1, 0], { group: "node", inMultiplayer: "Checks a key." }),
      people: component("People", [0, 1], { only: "multiplayer", paths: ["src/people.ts"] })
    },
    edges: [
      { from: "api", to: "probe", label: "run the job", transport: "HTTP", code: { path: "src/api.ts", symbol: "send" } },
      {
        from: "api",
        to: "people",
        label: "who is it",
        transport: "in-process",
        code: { path: "src/people.ts", symbol: "people" },
        only: "multiplayer"
      }
    ],
    sections: [{ id: "start", title: "Start", journeys: ["one-call"] }],
    journeys: [structuredClone(journey)],
    multiplayer: { commit: COMMIT, commitDate: "2026-12-01", summary: "", questions: [], switchedOn: "", status: [], differences: [] },
    repository: "https://example.test/repo",
    main: { ref: "abc", read: (path) => files[path] ?? null },
    multiplayerSource: { ref: COMMIT, read: (path) => branchFiles[path] ?? null }
  };
  change(made);
  return made;
}

const refuses = (change: (sources: TourSources) => void, message: RegExp) =>
  assert.throws(() => buildTour(sources(change)), message);

test("a step's call takes the edge's label, transport and line of code", () => {
  const tour = buildTour(sources());
  const call = tour.journeys["one-call"]!.steps[0]!.calls[0]!;
  assert.equal(call.label, "run the job");
  assert.equal(call.does, "Sends the job.");
  assert.equal(call.transport, "HTTP");
  assert.equal(call.code.line, 2);
  assert.equal(call.code.href, "https://example.test/repo/blob/abc/src/api.ts#L2");
});

test("a folder links to a tree, and a part of the branch to the branch's commit", () => {
  const tour = buildTour(sources());
  assert.equal(tour.components["api"]!.paths[0]!.href, "https://example.test/repo/tree/abc/src");
  assert.equal(tour.components["people"]!.paths[0]!.href, `https://example.test/repo/blob/${COMMIT}/src/people.ts`);
});

test("each map has the parts of its version, and the branch's map says what is new and changed", () => {
  const { maps } = buildTour(sources());
  assert.deepEqual(maps.main.nodes.map((node) => node.id), ["api", "probe"]);
  assert.deepEqual(maps.main.edges.map((edge) => edge.to), ["probe"]);
  assert.deepEqual(
    maps.multiplayer.nodes.map((node) => [node.id, node.standing]),
    [["api", "same"], ["probe", "changed"], ["people", "added"]]
  );
});

test("a recap shows the components of the steps before it", () => {
  const steps = buildTour(sources()).journeys["one-call"]!.steps;
  assert.deepEqual(steps[1]!.active, []);
  assert.deepEqual(steps[1]!.visible, ["api", "probe"]);
});

test("a component knows who it calls, who calls it, and the steps about it", () => {
  const { components } = buildTour(sources());
  assert.deepEqual(components["api"]!.calls.main.to.map((call) => call.other), ["probe"]);
  assert.deepEqual(components["api"]!.calls.multiplayer.to.map((call) => call.other), ["probe", "people"]);
  assert.deepEqual(components["probe"]!.calls.main.from.map((call) => call.other), ["api"]);
  assert.deepEqual(components["probe"]!.appearsIn.map((step) => [step.step, step.number]), [["the-call", 1]]);
});

test("a name that its file no longer declares is refused", () => {
  refuses((s) => (s.edges[0]!.code = { path: "src/api.ts", symbol: "sendJob" }), /names sendJob in src\/api\.ts, which does not declare it/);
});

test("a name that its file only imports is refused", () => {
  refuses((s) => (s.journeys[0]!.steps[0]!.code = [{ path: "src/probe.ts", symbol: "serve" }]), /names serve in src\/probe\.ts, which does not declare it/);
});

test("a path that does not exist is refused", () => {
  refuses((s) => (s.components["api"]!.paths = ["src/gone.ts"]), /Component "api" names src\/gone\.ts, which does not exist/);
});

test("a part of the branch is looked up in the branch's files", () => {
  refuses(
    (s) => (s.multiplayerSource = { ref: COMMIT, read: (path) => files[path] ?? null }),
    /src\/people\.ts, which does not exist on the multiplayer branch/
  );
});

test("a step's call that the map does not draw is refused, and one drawn the other way says so", () => {
  refuses((s) => (s.journeys[0]!.steps[0]!.calls = [{ from: "probe", to: "api", does: "Asks." }]), /draws it the other way round/);
  refuses((s) => {
    s.components["previews"] = component("Previews", [2, 0]);
    s.journeys[0]!.steps[0]!.calls = [{ from: "api", to: "previews", does: "Asks." }];
  }, /is not an edge of the main map/);
});

test("a journey on main cannot show a part that only the branch has", () => {
  refuses((s) => (s.journeys[0]!.steps[0]!.focus = ["people"]), /"people", which the main map does not have/);
});

test("a step with nothing for the map to show is refused", () => {
  refuses((s) => delete s.journeys[0]!.steps[0]!.calls, /has no calls and no focus/);
});

test("a step's words are held to their lengths", () => {
  const step = (s: TourSources) => s.journeys[0]!.steps[0]!;
  refuses((s) => (step(s).title = "x".repeat(53)), /a title of 53 characters, and the limit is 52/);
  refuses((s) => (step(s).lead = "x".repeat(301)), /a lead of 301 characters/);
  refuses((s) => (step(s).lead = " "), /an empty lead/);
  refuses((s) => (step(s).calls![0]!.does = "x".repeat(151)), /sentence for the call api → probe of 151 characters/);
  refuses((s) => (step(s).points = Array.from({ length: 6 }, (_, index) => `Point ${index}.`)), /has 6 points/);
  refuses((s) => (step(s).points = ["x".repeat(221)]), /a point of 221 characters/);
  refuses((s) => (step(s).callout = { kind: "key-idea", text: "x".repeat(261) }), /a callout of 261 characters/);
});

test("a step has no facts, or two to four of them", () => {
  const fact = { label: "A job expires after", value: "30 s" };
  const step = (s: TourSources) => s.journeys[0]!.steps[0]!;
  refuses((s) => (step(s).facts = [fact]), /has one fact/);
  refuses((s) => (step(s).facts = [fact, fact, fact, fact, fact]), /has 5 facts/);
  refuses((s) => (step(s).facts = [fact, { label: "x".repeat(27), value: "1" }]), /fact's label of 27 characters/);
  const built = buildTour(sources((s) => (step(s).facts = [fact, { label: "Retries", value: "5" }])));
  assert.deepEqual(built.journeys["one-call"]!.steps[0]!.facts.map(({ value }) => value), ["30 s", "5"]);
});

test("a caption too long for its card is refused", () => {
  refuses((s) => (s.components["api"]!.caption = "x".repeat(37)), /caption of 37 characters/);
});

test("an id that cannot be an address is refused", () => {
  refuses((s) => (s.journeys[0]!.id = "components"), /cannot have that id/);
  refuses((s) => (s.journeys[0]!.steps[0]!.id = "The Call"), /cannot have that id/);
});

test("every problem is reported at once", () => {
  refuses((s) => {
    s.components["api"]!.paths = ["src/gone.ts"];
    s.components["api"]!.caption = "x".repeat(37);
  }, /gone\.ts[\s\S]*caption of 37|caption of 37[\s\S]*gone\.ts/);
});

test("without the branch's commit, the branch's code is not checked, and a note says so", () => {
  const tour = buildTour(sources((s) => (s.multiplayerSource = null)));
  assert.equal(tour.multiplayer.checked, false);
  assert.match(tour.notes.join("\n"), /was not checked/);
  assert.equal(tour.components["people"]!.calls.multiplayer.from[0]!.code.line, null);
});

test("a component that no step is about, and a call that no step shows, are noted", () => {
  const notes = buildTour(sources()).notes.join("\n");
  assert.match(notes, /No step of a journey is about the component "people"/);
  assert.match(notes, /1 call that no step shows: api → people/);
});
