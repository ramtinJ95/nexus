/** What a node could delete, and what a rollback keeps. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { artifactKept, cleanupCandidates, type NodeFacts } from "./cleanup-model.ts";
import { garbage, type TemplateRecord } from "./templates.ts";
import type { ImageId, NodeName, ProjectId, PylonId, TemplateId } from "../foundation/ids.ts";

const now = 1_800_000_000_000;
const hour = 3_600_000;
const node = "rj-firebat" as NodeName;
const current: ImageId = "img-000000000003";
const previous: ImageId = "img-000000000002";
const older: ImageId = "img-000000000001";
const acme = "acme" as ProjectId;
const ready = (id: string, builtAt: number, project = acme, image = current): TemplateRecord =>
  ({ id: id as TemplateId, key: { project, image, setupHash: id }, state: "ready", builtOn: node, builtAt, commit: "c" });

const oldTemplate = ready("tpl-00000000000a", now - 200 * hour);
const agedToo = ready("tpl-00000000000b", now - 100 * hour);
const loneOfItsProject = ready("tpl-00000000000c", now - 500 * hour, "lone" as ProjectId);
const young = ready("tpl-00000000000d", now - hour);
const facts: NodeFacts = {
  held: [current, previous, older, oldTemplate.id, agedToo.id, loneOfItsProject.id, young.id],
  templates: [oldTemplate, agedToo, loneOfItsProject, young],
  current, previous, operated: current,
  boots: [],
};
const candidates = (f: NodeFacts) => cleanupCandidates(node, f, now);

test("garbage keeps the previous image, which a rollback rolls out again, as it keeps the current one", () => {
  assert.deepEqual(garbage([current, previous, older], [], { imageBuildNode: node, current }, now), [previous, older], "without the previous image named, it goes");
  assert.deepEqual(garbage([current, previous, older], [], { imageBuildNode: node, current, previous }, now), [older]);
});

test("a node's candidates: aged templates but each project's newest ready one, then images but the current and previous", () => {
  assert.deepEqual(candidates(facts), [oldTemplate.id, agedToo.id, older], "each project's newest ready template stays, as do the current and previous image");
  assert.equal(artifactKept(node, facts, loneOfItsProject.id, now), "it is its project's newest ready template", "though it is 500 hours old");
  assert.equal(artifactKept(node, facts, young.id, now), "it is under 72 hours old");
  assert.equal(artifactKept(node, facts, previous, now), "it is the previous image, which a rollback rolls out again");
  assert.equal(artifactKept(node, facts, current, now), "it is the current image");
  assert.equal(artifactKept(node, facts, oldTemplate.id, now), null, "a candidate is not kept");
});

test("the image of the latest build or rollout is kept, as is one the node no longer lists but that a rule now keeps", () => {
  const rolling: NodeFacts = { ...facts, operated: older };
  assert.deepEqual(candidates(rolling).filter((id) => id.startsWith("img-")), [], "a rollout copies it to the nodes before it becomes current");
  assert.equal(artifactKept(node, rolling, older, now), "the latest image build or rollout is of it");
  const unlisted: NodeFacts = { ...facts, held: facts.held!.filter((id) => id !== previous && id !== oldTemplate.id) };
  assert.equal(artifactKept(node, unlisted, previous, now), "it is the previous image, which a rollback rolls out again", "a copy may have brought it back since the observation");
  assert.equal(artifactKept(node, unlisted, oldTemplate.id, now), null, "one no rule keeps goes to the probe, which reports it gone");
});

test("an image or template a pylon on the node boots from is no candidate, and is kept with why", () => {
  const booting: NodeFacts = { ...facts, boots: [{ pylon: "pylon-th-1" as PylonId, image: older, template: oldTemplate.id }] };
  assert.deepEqual(candidates(booting), [agedToo.id]);
  assert.equal(artifactKept(node, booting, oldTemplate.id, now), "pylon pylon-th-1 boots from it");
});

test("an offline node, or one before any image is current, has no candidates", () => {
  assert.deepEqual(candidates({ ...facts, held: null }), [], "an offline node's artifacts are unknown");
  assert.deepEqual(candidates({ ...facts, current: null }), []);
});
