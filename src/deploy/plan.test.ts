import assert from "node:assert/strict";
import { test } from "node:test";
import { type DeployInput, planDeploy, prepareTries, releaseMigrations, retryAfter, retryBaseMs, schemaStep, storedVersion } from "./plan.ts";
import { migrations } from "../control/schema.ts";
import { versionBefore } from "../test-support/schema-kit.ts";

const commit = "a".repeat(40);
const input: DeployInput = {
  desired: { commit, requestedBy: "nMac", requestedAt: 1 }, role: "control",
  current: { commit: "b".repeat(40), healthy: true }, control: { commit, healthy: true },
  attempts: [], turnRunning: false, now: 1000,
};

test("release planning is idle without a desired release, and converges on healthy observations", () => {
  assert.deepEqual(planDeploy({ ...input, desired: null }), { kind: "idle" });
  assert.deepEqual(planDeploy(input), { kind: "install", commit });
  assert.deepEqual(planDeploy({ ...input, current: { commit, healthy: true } }), { kind: "healthy" });
  assert.deepEqual(planDeploy({ ...input, current: { commit, healthy: false } }), { kind: "install", commit });
});

test("probes require the desired control release to be healthy", () => {
  for (const control of [{ commit, healthy: false }, { commit: null, healthy: true }]) {
    assert.deepEqual(planDeploy({ ...input, role: "probe", control }), { kind: "wait", reason: "control-first" });
  }
  assert.deepEqual(planDeploy({ ...input, role: "probe", turnRunning: true }), { kind: "install", commit });
});

test("control drain waits while a turn runs, and installs only once idle", () => {
  assert.deepEqual(planDeploy({ ...input, turnRunning: true }), { kind: "wait", reason: "idle" });
  assert.deepEqual(planDeploy({ ...input, turnRunning: false }), { kind: "install", commit });
});

test("a failure recorded at the desired commit stops it before health or drain, and the report's reason comes first", () => {
  const healthy = { ...input, current: { commit, healthy: true } };
  for (const state of ["failed", "rolled-back"] as const) {
    const journal = { commit, requestedAt: 1, state, reason: "candidate API failed" };
    const report = { commit, requestedAt: 1, state, reason: "build failed" };
    assert.deepEqual(planDeploy({ ...healthy, attempts: [journal] }), { kind: "stop", reason: "candidate API failed" });
    assert.deepEqual(planDeploy({ ...input, turnRunning: true, attempts: [report] }), { kind: "stop", reason: report.reason });
    assert.deepEqual(planDeploy({ ...input, attempts: [report, journal] }), { kind: "stop", reason: report.reason });
    assert.deepEqual(planDeploy({ ...input, attempts: [{ commit, requestedAt: 1, state, reason: null }] }), { kind: "stop", reason: state });
    assert.deepEqual(planDeploy({ ...input, attempts: [{ ...journal, commit: "c".repeat(40) }, { ...report, commit: null }] }), { kind: "install", commit });
    assert.deepEqual(planDeploy({ ...input, desired: null, attempts: [journal] }), { kind: "idle" });
  }
  for (const state of ["healthy", "installing", "waiting-for-idle"] as const) {
    assert.deepEqual(planDeploy({ ...input, attempts: [{ commit, requestedAt: 1, state, reason: null }] }), { kind: "install", commit });
  }
});

test("a new request for a quarantined commit tries it again, and a rollback stays quarantined at its own request", () => {
  const rollback = { commit, requestedAt: 1, state: "rolled-back" as const, reason: "candidate API failed" };
  assert.deepEqual(planDeploy({ ...input, attempts: [rollback] }), { kind: "stop", reason: rollback.reason });
  const again = { ...input.desired!, requestedAt: 2 };
  assert.deepEqual(planDeploy({ ...input, desired: again, attempts: [rollback] }), { kind: "install", commit });
  assert.deepEqual(planDeploy({ ...input, desired: again, attempts: [{ ...rollback, requestedAt: 2 }] }), { kind: "stop", reason: rollback.reason });
});

test("a failure before the link switch waits out its backoff, then installs, and the last allowed try quarantines", () => {
  const at = retryAfter(1, input.now)!;
  assert.equal(at, input.now + retryBaseMs);
  assert.equal(retryAfter(2, input.now), input.now + 2 * retryBaseMs, "the wait doubles");
  const waiting = { commit, requestedAt: 1, state: "pending" as const, reason: "try 1 failed: npm ci timed out", retryAt: at };
  assert.deepEqual(planDeploy({ ...input, attempts: [waiting] }), { kind: "retry", attempt: waiting });
  assert.deepEqual(planDeploy({ ...input, now: at, attempts: [waiting] }), { kind: "install", commit });
  assert.deepEqual(planDeploy({ ...input, desired: { ...input.desired!, requestedAt: 2 }, attempts: [waiting] }), { kind: "install", commit }, "a new request does not wait");
  assert.deepEqual(planDeploy({ ...input, current: { commit, healthy: true }, attempts: [waiting] }), { kind: "healthy" });
  assert.equal(retryAfter(prepareTries, input.now), null);
});

test("a release migrates a registry behind its code, refuses one ahead of it or that it cannot name, and starts on one it matches or none", () => {
  const at = (main: number, arc = 0) => ({ main, arc, harness: 2 });
  assert.equal(schemaStep({ registry: at(3), release: at(4) }), "migrates");
  assert.equal(schemaStep({ registry: at(4), release: at(3) }), "refuses");
  assert.equal(schemaStep({ registry: at(4), release: at(4) }), "starts");
  assert.equal(schemaStep({ registry: null, release: at(4) }), "starts", "the control plane has not made a registry yet");
  assert.equal(schemaStep({ registry: at(4), release: null }), "refuses", "a release from before schema.ts");
});

test("the arc's list counts as the main list does: a registry behind in it migrates, and one ahead in it is refused whatever the main list says", () => {
  const at = (main: number, arc: number) => ({ main, arc, harness: 2 });
  assert.equal(schemaStep({ registry: at(4, 0), release: at(4, 1) }), "migrates", "a registry before the arc's first migration");
  assert.equal(schemaStep({ registry: at(4, 1), release: at(4, 1) }), "starts");
  assert.equal(schemaStep({ registry: at(4, 1), release: at(4, 0) }), "refuses", "a release from before the arc's migration, such as one from main");
  assert.equal(schemaStep({ registry: at(3, 1), release: at(4, 0) }), "refuses", "a main list ahead does not hide the arc's migration it lacks");
  assert.equal(schemaStep({ registry: at(4, 1), release: at(5, 2) }), "migrates");
  assert.equal(storedVersion({ registry: at(4, 0), release: at(3, 0) }), "the registry is at schema version 4", "an install without the arc's migrations reads as before");
  assert.equal(storedVersion({ registry: at(4, 1), release: at(4, 0) }), "the registry is at schema version 4 and arc schema version 1");
  assert.equal(releaseMigrations({ registry: at(4, 1), release: at(4, 0) }), "4 registry migrations");
});

test("harness.sqlite counts as a list does: behind the release it migrates, and ahead of it it refuses whatever the registry says", () => {
  const at = (harness: number, main = 4, arc = 1) => ({ main, arc, harness });
  assert.equal(schemaStep({ registry: at(2), release: at(3) }), "migrates", "a release whose pi-durable migrates harness.sqlite");
  assert.equal(schemaStep({ registry: at(0), release: at(2) }), "migrates", "a control plane that has not made harness.sqlite yet");
  assert.equal(schemaStep({ registry: at(3), release: at(2) }), "refuses", "a release whose pi-durable is older than harness.sqlite");
  assert.equal(schemaStep({ registry: at(3), release: at(2, 5, 2) }), "refuses", "a registry behind does not hide harness.sqlite ahead");
  assert.equal(schemaStep({ registry: at(2, 5), release: at(3) }), "refuses", "harness.sqlite behind does not hide a registry ahead");
  assert.equal(schemaStep({ registry: at(3), release: at(3) }), "starts");
});

test("a refusal names harness.sqlite's version when it is ahead, the registry's as before when only it is, and both when both are", () => {
  const at = (harness: number, main = 4, arc = 0) => ({ main, arc, harness });
  assert.equal(storedVersion({ registry: at(3), release: at(2) }), "harness.sqlite is at schema version 3");
  assert.equal(releaseMigrations({ registry: at(3), release: at(2) }), "2 harness.sqlite migrations");
  assert.equal(storedVersion({ registry: at(2, 5), release: at(3) }), "the registry is at schema version 5");
  assert.equal(releaseMigrations({ registry: at(2, 5), release: at(3) }), "4 registry migrations");
  assert.equal(storedVersion({ registry: at(3, 5, 1), release: at(2, 4, 1) }), "the registry is at schema version 5 and arc schema version 1, and harness.sqlite at schema version 3");
  assert.equal(releaseMigrations({ registry: at(3, 5, 1), release: at(2, 4, 1) }), "4 registry migrations and 1 of the arc's, and 2 harness.sqlite migrations");
});

test("a deployer from main that reads only user_version and the main migration list sees this release as migrating and refuses rollback after it", () => {
  // origin/main's deployer reads PRAGMA user_version and migrations.length, ignoring arc_schema and arcMigrations.
  // Passing arc: 0 to schemaStep applies that exact rule to main's pre-merge registry and this release's main list.
  const mainBeforeMerge = versionBefore(/CREATE INDEX IF NOT EXISTS questions_thread\b/) + 1;
  const atMain = (main: number) => ({ main, arc: 0, harness: 2 });
  assert.equal(
    schemaStep({ registry: atMain(mainBeforeMerge), release: atMain(migrations.length) }),
    "migrates",
    "main's deployer backs up the registry before switching links",
  );
  assert.equal(
    schemaStep({ registry: atMain(migrations.length), release: atMain(mainBeforeMerge) }),
    "refuses",
    "main's deployer refuses rollback once the release has raised user_version",
  );
});
