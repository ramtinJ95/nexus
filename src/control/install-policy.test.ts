import { test } from "node:test";
import assert from "node:assert/strict";
import type { Person } from "../foundation/ids.ts";
import { installPolicy } from "./install-policy.ts";
import { operator, peopleOf, solo } from "./people.ts";

const alice = "alice@example.com" as Person;
const bob = "bob@example.com" as Person;
const gone = "gone@example.com" as Person;

test("solo InstallPolicy permits operator work, landing, arbitrary templates, all workers, and unqueued wakes", () => {
  const policy = installPolicy(solo);
  assert.equal(policy.fairShare, false);
  assert.equal(policy.personScopedLogins, false);
  assert.equal(policy.harnessJudgmentsOnly, false);
  assert.equal(policy.landingEnabled, true);
  assert.equal(policy.startsReviews, true);
  assert.equal(policy.defaultBranchTemplatesOnly, false);
  assert.equal(policy.previewHitsOwnerOnly, false);
  assert.equal(policy.ownersCanLeave, false);
  assert.equal(policy.workerAllowed({ shared: false }), true);
  assert.equal(policy.workerAllowed({ shared: true }), true);
  assert.equal(policy.templateReusable({ state: "ready" }), true);
  assert.equal(policy.wakeQueue(operator), null);
  assert.deepEqual([...policy.bundleOwners()], [operator]);
  assert.deepEqual(policy.loginOwners(), []);
  assert.equal(policy.ownerLeft(gone), false);
});

test("shared InstallPolicy enables fair-share caps, person-scoped logins, default-branch templates, and judgments-only harness", () => {
  const people = peopleOf({ [alice]: "admin", [bob]: { role: "engineer", pylonCap: 3 } });
  const policy = installPolicy(people);
  assert.equal(policy.fairShare, true);
  assert.equal(policy.personScopedLogins, true);
  assert.equal(policy.harnessJudgmentsOnly, true);
  assert.equal(policy.landingEnabled, false);
  assert.equal(policy.startsReviews, false);
  assert.equal(policy.defaultBranchTemplatesOnly, true);
  assert.equal(policy.previewHitsOwnerOnly, true);
  assert.equal(policy.ownersCanLeave, true);
  assert.equal(policy.workerAllowed({ shared: false }), false);
  assert.equal(policy.workerAllowed({ shared: true }), true);
  assert.equal(policy.templateReusable({ state: "ready" }), false);
  assert.equal(policy.templateReusable({ state: "ready", defaultHead: true }), true);
  assert.equal(policy.templateReusable({ state: "failed" }), true);
  assert.deepEqual(policy.wakeQueue(alice), { cap: { person: alice, pylons: 2 } });
  assert.deepEqual(policy.wakeQueue(bob), { cap: { person: bob, pylons: 3 } });
  assert.deepEqual(policy.wakeQueue(operator), { cap: null });
  assert.deepEqual([...policy.bundleOwners()], [alice, bob]);
  assert.deepEqual(policy.loginOwners(), [alice, bob]);
  assert.equal(policy.ownerLeft(operator), false);
  assert.equal(policy.ownerLeft(alice), false);
  assert.equal(policy.ownerLeft(gone), true);
});
