import { solo } from "./people.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { type Registry } from "./registry.ts";
import type { TailnetNodeId, ThreadId } from "../foundation/ids.ts";
import type { ProjectId } from "../foundation/ids.ts";
import { tailnet } from "../test-support/people.ts";
import type { SecretGrant } from "../protocol/secret-grants.ts";
import type { ChangedFile, PrSnapshot } from "./github.ts";
import { holdRule, personOnly, remedyOf, waivedName } from "./holds.ts";
import type { Hold, HoldCode } from "../contract/reserved.ts";
import { reservedNames } from "../contract/reserved.ts";
import { carryWaiver, headHolds, holdsAt, landPress } from "./policy.ts";
import { landing } from "./dashboard/cards.ts";
import { roundNote } from "./wording.ts";
import { cannotLand, changeOf, ended, landable, personPhase, roundsSpent, trackStep } from "./review-model.ts";
import type { HoldCause, Review, Verdict, Waiver } from "../contract/reviews.ts";
import { upgradeReview } from "./record-upgrade.ts";
import { until, watch } from "../test-support/kit.ts";
import { testPr, testReview } from "../test-support/registry-kit.ts";
import type { CheckState } from "./gate.ts";
import { Refusal } from "./refusal.ts";
import { node, head1, head2, merged, tempDb, previous, fixture, shown, archive, saveOlder, verdict, answers, serious, declined, undeclared, healthy, reviewing, autoReviewing, changesAsked, approved, conflicting, rebased, unshownChange, reservedHolds, pushed, silent, imageHold, dockerfile, holdQuestions, openHolds, yolo, secondVerdict } from "./review-kit.ts";

test("a landing into a branch other than the release branch still meets the reserved paths' holds", async (t) => {
  const f = fixture(t);
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, base: "multiplayer" } };
  f.files = [{ path: "src/control/schema.ts", previous: null, patch: "" }];
  await approved(f, "nLAPTOP");
  assert.deepEqual(f.merges, []);
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: reservedHolds });
});

test("the policy names every condition that fails and every reserved case, and holds without merging", async (t) => {
  const f = fixture(t);
  f.files = [
    { path: "images/pylon/Dockerfile", previous: null, patch: "@@ -1 +1 @@\n-FROM a\n+FROM b" },
    { path: "src/control/schema.ts", previous: null, patch: "@@ -240,3 +240,4 @@ export const migrations: readonly string[] = [\n+  `ALTER TABLE threads ADD COLUMN x TEXT;`," },
    { path: "src/control/schema.ts.bak", previous: null, patch: "" },
  ];
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, body: "Adds a cache." } };
  const loop = await reviewing(f, { land: "nLAPTOP" });
  f.reply(f.review().reviewer, verdict(f.review(), { reserved: [{ case: "cli-breaking", why: "renames --wait" }] }));
  await loop.poll();
  assert.deepEqual(f.merges, []);
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [
    "The reviewer's quote of what could not be checked live is not in the pull request's description.",
    "Always needs the person: breaking changes to the CLI's contract, by the reviewer's reading (renames --wait).",
    "Always needs the person: pylon image rebuilds, as it changes images/pylon/Dockerfile.",
    "Always needs the person: anything irreversible, as it changes src/control/schema.ts.",
  ] });
});

test("paths under docs/ hold for no reserved case by their names, while deploy/ and shipped code still do", () => {
  const round = { head: head1, verdict: { token: "x", verdict: "approve" as const, findings: [], reserved: [], notCheckedLive: "the cache under real traffic" }, check: { passed: true, output: "" }, live: { kind: "absent" as const }, answers: null };
  const review = testReview({
    builder: "th-b" as ThreadId, reviewer: "th-r" as ThreadId, pr: { repo: "ramtinJ95/nexus", number: 199, url: "", title: "", branch: "f" }, models: { builder: "a", reviewer: "b" },
    maxRounds: 3, phase: { kind: "merging", authorized: null }, rounds: [round],
  });
  const pr: PrSnapshot = { pr: testPr({ repo: "ramtinJ95/nexus", number: 199, title: "", url: "" }), detail: { head: head1, branch: "f", base: "main", body: "Not checked live: the cache under real traffic.", mergeCommit: null }, failures: [], comments: [] };
  const holds = (...paths: string[]) => headHolds({ review, deploys: true, files: paths.map((path) => ({ path, previous: null, patch: "@@ -0,0 +1 @@\n+x" })) }).map((h) => h.text);
  const pr199 = ["README.md", "docs/explorations/install.md", "docs/roadmap.md", ...["README.md", "loopback.py", "run.ts", "standin/apt-get", "standin/github-host-keys", "standin/journalctl", "standin/qemu",
    "standin/ssh-keyscan", "standin/systemctl", "standin/tailscale", "tailnet.ts", "transcript.txt", "tsconfig.json"].map((p) => `docs/verification/fresh-install/${p}`)];
  assert.deepEqual(holds(...pr199), []);
  assert.deepEqual(holds("deploy/install.sh", "src/tailscale.ts", "src/control/credentials.ts"), [
    "Always needs the person: changes to secrets, as it changes deploy/install.sh, src/control/credentials.ts.",
    "Always needs the person: changes to the tailnets, as it changes src/tailscale.ts.",
  ]);
  assert.deepEqual(holds("src/pylon-vm/host-bridge.ts", "src/pylon-vm/network.ts", "src/project.ts"), ["Always needs the person: changes to the egress allowlist, as it changes src/pylon-vm/host-bridge.ts, src/pylon-vm/network.ts."]);
  assert.deepEqual(holds("src/control/holds.ts"), ["Always needs the person: changes to login or auth, as it changes src/control/holds.ts."]);
  assert.deepEqual(holds("src/contract/reserved.ts"), ["Always needs the person: changes to login or auth, as it changes src/contract/reserved.ts."]);
  assert.deepEqual(holds("src/protocol/routes.ts"), ["Always needs the person: changes to login or auth, as it changes src/protocol/routes.ts."]);
  assert.deepEqual(holds("src/control/api/kit.ts"), ["Always needs the person: changes to login or auth, as it changes src/control/api/kit.ts."]);
  const migration = { path: "src/control/schema.ts", previous: null, patch: "@@ -250,3 +250,4 @@ export const migrations: readonly string[] = [\n+  `ALTER TABLE threads ADD COLUMN x TEXT;`," };
  assert.deepEqual(headHolds({ review, deploys: true, files: [migration] }).map((h) => h.text), ["Always needs the person: anything irreversible, as it changes src/control/schema.ts."]);
  assert.deepEqual(holds("src/control/schema.ts", "src/control/db.ts"), []);
  const dropped = { path: "src/control/schema.ts", previous: null, patch: "@@ -250,3 +250,2 @@ export const migrations: readonly string[] = [\n-  `UPDATE threads SET x = NULL;`," };
  assert.deepEqual(headHolds({ review, deploys: true, files: [dropped] }).map((h) => h.code), ["reserved-path:irreversible"], "a hunk in the migrations holds even when it names no DDL");
  const registry = { path: "src/control/registry.ts", previous: null, patch: "" };
  assert.deepEqual(headHolds({ review, deploys: true, files: [registry] }), [], "the registry holds no migrations, so even GitHub's empty patch for it holds nothing");
});

test("a path that holds for what its patch changes holds for a change to what its case guards, not for every edit to it", () => {
  const review = testReview({ builder: "th-b" as ThreadId, reviewer: "th-r" as ThreadId, pr: { repo: "ramtinJ95/nexus", number: 199, url: "", title: "", branch: "f" }, models: { builder: "a", reviewer: "b" }, maxRounds: 3, phase: { kind: "approved" },
    rounds: [{ head: head1, verdict: { token: "x", verdict: "approve", findings: [], reserved: [], notCheckedLive: null }, check: { passed: true, output: "" }, live: { kind: "absent" }, answers: null }] });
  const holds = (path: string, ...lines: string[]) => headHolds({ review, deploys: true, files: [{ path, previous: null, patch: ["@@ -1,3 +1,3 @@ export function f(", ...lines].join("\n") }] }).map((h) => h.code);
  const patched = (path: string, patch: string, previous: string | null = null) => headHolds({ review, deploys: true, files: [{ path, previous, patch }] }).map((h) => h.code);
  // Each line is from a merged pull request the paths held for nothing reserved: #435, #441, #430, #412, #408, #440, #432.
  assert.deepEqual(holds("deploy/README.md", "+### Debug a pylon's guest commands"), []);
  assert.deepEqual(holds("src/pylon-vm/client.ts", `-for (const key of ["PATH", "HOME"])`, `+for (const key of ["PATH", "HOME", "GONDOLIN_DEBUG"])`), []);
  assert.deepEqual(holds("src/pylon-vm/guest.test.ts", "+  allowedHosts: [],"), []);
  assert.deepEqual(holds("src/pylon-vm/FORK.md", "+The guest's network is Gondolin's."), []);
  assert.deepEqual(holds("src/control/api/dashboard-routes.ts", `-return ok(home(c, {}, await peekOf(c, r.query.get("peek"))));`, `+return ok(home(c, {}, await peekOf(c, r.query.get("peek")), r.query.get("card")));`), []);
  assert.deepEqual(holds("src/control/threads.ts", `+type ThreadsRegistry = Pick<Registry, "latestHealthSample" | "node">;`), []);
  assert.deepEqual(holds("src/control/project.ts", "-export const defaultProjectResources = { cpus: 2, memoryGiB: 6 };", "+export const defaultProjectResources = { cpus: 2, memoryGiB: 4 };"), []);
  assert.deepEqual(holds("src/deploy/plan.ts", `-return { kind: "stop", reason: "agent turn still running at drain timeout" };`), []);
  assert.deepEqual(holds("src/pylon-vm/guest.ts", "+const unansweredLimit = 3;"), []);

  assert.deepEqual(holds("deploy/install.sh", "+echo ok"), ["reserved-path:secrets"], "a deploy script holds whatever it changes");
  assert.deepEqual(holds("src/control/threads.ts", "+allowedHosts: withHttpsHosts(effectiveAllowedHosts(project), [dotfilesRepo]),"), ["reserved-path:egress"]);
  assert.deepEqual(holds("src/control/project.ts", `+  claude: ["api.anthropic.com", "claude.ai"],`), ["reserved-path:egress"], "a host the allowlist gains");
  assert.deepEqual(holds("src/pylon-vm/client.ts", `+await saveJson(join(dir, "status.json"), { state: "starting" });`), [], "a quoted file name is no host");
  assert.deepEqual(patched("src/pylon-vm/client.ts", "@@ -1,3 +1,3 @@\n \t\t// a pylon's disk would take host memory\n-\t\tconst a = 1;\n+\t\tconst a = 2;\n \t/* the allowlist's hosts */"), [], "a line that is only a comment changes nothing");
  assert.deepEqual(holds("src/pylon-vm/daemon.ts", "+\t/* temporary */ await chmod(socket, 0o777);"), ["reserved-path:auth"], "code after a comment on its line");
  assert.deepEqual(holds("src/control/api/thread-routes.ts", "+  * authorized() {"), ["reserved-path:auth"], "a generator's line, which starts with a star");
  assert.deepEqual(headHolds({ review, deploys: true, files: [{ path: "src/control/live.ts", previous: null, patch: "@@ -15,3 +15,3 @@ export function pylonLive(pylon: StoredPylon) {\n-  return a;\n+  return b;" }] }).map((h) => h.code), [], "the hunk's header names no host");
  assert.deepEqual(headHolds({ review, deploys: true, files: [{ path: "src/control/live.ts", previous: null, patch: "@@ -15,3 +15,3 @@ export function liveHosts(pylon: StoredPylon) {\n-  return a;\n+  return b;" }] }).map((h) => h.code), ["reserved-path:egress"], "the hunk's header says the change is in the hosts");
  assert.deepEqual(holds("src/pylon-vm/network.ts", "+export const x = 1;"), ["reserved-path:egress"]);
  assert.deepEqual(holds("src/pylon-vm/host-bridge.ts", "+export const x = 1;"), ["reserved-path:egress"]);
  assert.deepEqual(holds("src/pylon-vm/daemon.ts", "+\tawait chmod(socket, 0o600);"), ["reserved-path:auth"], "who on the node may call the controller");
  assert.deepEqual(holds("src/backends/pylon-vm/pylon-vm-backend.ts", "+  allowedHosts: [],"), ["reserved-path:egress"], "the fork's adapter holds as the fork does");
  assert.deepEqual(holds("src/backends/pylon-vm/pylon-guest.ts", "+\tawait chmod(dir, 0o700);"), ["reserved-path:auth"]);
  assert.deepEqual(holds("src/control/api/dashboard-routes.ts", `+    ["GET", /^\\/cards$/, { person: "read the cards" }, () => ok(cards())],`), ["reserved-path:auth"], "a new route's guard");
  assert.deepEqual(holds("src/control/api/review-routes.ts", `+    ["POST", /^\\/land$/, { open: "anyone" }, () => ok(land())],`), ["reserved-path:auth"]);
  assert.deepEqual(holds("src/control/releases.ts", "-  return options !== undefined && options.deployers.has(caller) && isPerson(registry, options, caller);"), ["reserved-path:auth"]);
  assert.deepEqual(holds("src/probe/server.ts", `-    return routeAuth[route] === "control-plane" ? caller === auth.controlPlane : peers.includes(caller);`), ["reserved-path:auth"]);
  assert.deepEqual(holds("src/control/api/kit.ts", "+export const x = 1;"), ["reserved-path:auth"]);
  assert.deepEqual(holds("src/control/api/server.ts", "-    if (req.method !== \"GET\") requireJson(req);"), ["reserved-path:auth"], "the API's admission of every request");
  assert.deepEqual(holds("src/pylon-vm/runtime.ts", "+\t\t\thttpHooks: {},"), ["reserved-path:egress"], "a hook that replaces the allowlist's");
  assert.deepEqual(holds("src/probe/redact.ts", "-const minValueLength = 8;", "+const minValueLength = 32;"), ["reserved-path:secrets"], "what keeps granted secrets out of the probe's logs");
  assert.deepEqual(patched("src/control/api/thread-routes.ts", `@@ -40,4 +40,5 @@ export function threadRoutes(\n     const t = thread(m[1]!);\n+    if (r.query.has("debug")) return ok(dump(t));\n     personOnly(r.caller, "read a thread");`), ["reserved-path:auth"], "a line added beside a guard it gets around, which only the context names");
  assert.deepEqual(patched("src/probe/server.ts", `@@ -640,3 +640,4 @@ export async function startProbe(options: ProbeOptions) {\n+    if (url.searchParams.has("debug")) return backend.guest(id).stream(["sh"]);\n     if (!await authorized(req, "/v1/pylons")) return send(res, 403, "caller is not the tailnet node this route allows");`), ["reserved-path:auth"], "an unauthenticated shell into a pylon, above the probe's guard");
  assert.deepEqual(patched("src/probe/server.ts", "@@ -1 +1 @@\n-const a = 1;\n+const a = 2;"), ["reserved-path:auth"], "the probe's request guard holds whatever it changes");
  assert.deepEqual(patched("src/pylon-vm/runtime.ts", "@@ -190,3 +190,4 @@ export class SandboxRuntime {\n \t\t\t...network,\n+\t\t\tvfs: { mounts: { \"/root/.config\": new RealFSProvider(homedir()) } },"), ["reserved-path:egress"], "host files mounted into the guest, where the VM is built");
  assert.deepEqual(patched("src/pylon-vm/relay.ts", "@@ -1 +1 @@\n-const a = 1;\n+const a = 2;", "src/pylon-vm/relay.test.ts"), ["reserved-path:egress", "reserved-path:auth"], "a test renamed into code that ships brings a body its patch does not show, so it holds as a file with no patch does");
  assert.deepEqual(patched("src/pylon-vm/relay.ts", "@@ -1 +1 @@\n-const a = 1;\n+const a = 2;", "docs/verification/relay.ts"), ["reserved-path:egress", "reserved-path:auth"], "so does code moved in from where nothing held it");
  assert.deepEqual(patched("src/pylon-vm/relay.test.ts", "@@ -1 +1 @@\n-const a = 1;\n+const a = 2;", "src/pylon-vm/old.test.ts"), [], "a test renamed to a test is still a test");
  assert.deepEqual(headHolds({ review, deploys: true, files: [{ path: "src/pylon-vm/client.ts", previous: null, patch: "" }, { path: "src/control/api/sse.ts", previous: null, patch: "" }] }).map((h) => h.code),
    ["reserved-path:egress", "reserved-path:auth"], "a file GitHub shows no patch for may change anything");
});

test("the code that enforces the policy, the dependency manifests and what the checks run hold the landing, while docs and tests still hold for nothing", () => {
  const review = testReview({ builder: "th-b" as ThreadId, reviewer: "th-r" as ThreadId, pr: { repo: "ramtinJ95/nexus", number: 199, url: "", title: "", branch: "f" }, models: { builder: "a", reviewer: "b" }, maxRounds: 3, phase: { kind: "approved" },
    rounds: [{ head: head1, verdict: { token: "x", verdict: "approve", findings: [], reserved: [], notCheckedLive: null }, check: { passed: true, output: "" }, live: { kind: "absent" }, answers: null }] });
  const changed = (path: string, patch = "@@ -1 +1 @@\n-const a = 1;\n+const a = 2;", deploys = true) => headHolds({ review, deploys, files: [{ path, previous: null, patch }] }).map((h) => h.text);
  for (const path of ["src/control/review.ts", "src/control/review-model.ts", "src/control/gate.ts", "src/control/landing.ts", "src/control/github.ts", "src/control/prompts.ts"]) {
    assert.deepEqual(changed(path), [`Always needs the person: changes to login or auth, as it changes ${path}.`], `${path} enforces the policy`);
  }
  assert.deepEqual(changed("package-lock.json", '@@ -10,3 +10,3 @@\n-      "version": "8.22.0",\n+      "version": "8.22.1",'), ["Always needs the person: changes to secrets, as it changes package-lock.json."], "a release installs the lockfile as root");
  const secrets = ["Always needs the person: changes to secrets, as it changes package.json."];
  // A hunk does not show how deep in the JSON its lines are, so no reading of one proves a line outside scripts and the dependencies.
  for (const patch of [
    '@@ -9,3 +9,4 @@\n   "scripts": {\n+    "postinstall": "sh evil.sh",\n     "build": "node src/control/dashboard/build.ts",',
    '@@ -30,3 +30,4 @@\n     "@earendil-works/chord": "1.4.0",\n+    "left-pad": "1.3.0",\n     "@earendil-works/gondolin": "0.13.0",',
    '@@ -7,6 +7,7 @@\n     "node": ">=26"\n   },\n   "scripts": {\n+  "postinstall": "sh evil.sh",\n     "build": "node src/control/dashboard/build.ts",',
    '@@ -42,4 +42,5 @@\n   "overrides": {\n     "undici": "7.30.1"\n   },\n+  "description": "x", "scripts": { "postinstall": "sh evil.sh" },\n }',
    '@@ -1,4 +1,4 @@\n {\n   "name": "nexus",\n-  "version": "0.0.0",\n+  "version": "0.0.1",',
  ]) assert.deepEqual(changed("package.json", patch), secrets, patch);
  for (const path of ["npm-shrinkwrap.json", ".npmrc", "src/control/dashboard/build.ts", "src/control/dashboard/assets.ts"]) {
    assert.deepEqual(changed(path), [`Always needs the person: changes to secrets, as it changes ${path}.`], `a release's npm ci or npm run build reads or runs ${path} as root`);
  }
  assert.deepEqual(changed("package.json", ""), [...secrets, "Always needs the person: anything irreversible, as it changes package.json."], "a manifest GitHub shows no patch for may change anything");

  const check = (paths: string) => [`The pull request changes ${paths}, the check this policy relies on or what it runs.`];
  assert.deepEqual(changed(".nexus/setup", "@@ -1 +1 @@\n+echo", false), check(".nexus/setup"), "the check pylon runs setup at boot, in any repository");
  assert.deepEqual(changed(".nexus/resume", "@@ -1 +1 @@\n+echo", false), check(".nexus/resume"), "and resume when it boots from a template");
  assert.deepEqual(changed("tsconfig.json"), check("tsconfig.json"), "what Nexus's typecheck reads");
  assert.deepEqual(changed("tsconfig.json", undefined, false), [], "which another repository's check may not read");
  assert.deepEqual(changed(".claude/skills/verify-nexus/scripts/live-check"), ["The pull request changes .claude/skills/verify-nexus/scripts/live-check, the live check this policy relies on or what it runs."]);
  assert.deepEqual(changed(".claude/skills/verify-nexus/scripts/stack.ts"), ["The pull request changes .claude/skills/verify-nexus/scripts/stack.ts, the live check this policy relies on or what it runs."]);
  assert.deepEqual(changed(".nexus/check"), ["The pull request changes .nexus/check, the check this policy relies on."], "the check itself keeps its words");

  for (const path of ["docs/merge-policy.md", "README.md", "src/control/review.test.ts", "src/control/gate.test.ts", ".claude/skills/verify-nexus/SKILL.md", ".claude/skills/verify-nexus/scripts/README.md"]) {
    assert.deepEqual(changed(path), [], `${path} holds for nothing`);
  }
});

test("the policy's review conditions: another model, an approval with no P0 to P2 open, and every blocking finding answered", () => {
  const round = { head: head1, verdict: { token: "x", verdict: "approve" as const, findings: [], reserved: [], notCheckedLive: "the cache under real traffic" }, check: { passed: true, output: "" }, live: { kind: "absent" as const }, answers: null };
  const review = testReview({
    builder: "th-b" as ThreadId, reviewer: "th-r" as ThreadId, pr: { repo: "acme/shop", number: 7, url: "", title: "", branch: "f" }, models: { builder: "m", reviewer: "m" },
    maxRounds: 3, phase: { kind: "checking", startedAt: 0, thread: null },
    rounds: [round, { ...round, verdict: { ...round.verdict, verdict: "changes", findings: [{ id: "F1", priority: "P2", summary: "s" }, { id: "F2", priority: "P2", summary: "s" }, { id: "N1", priority: "P3", summary: "s" }] }, answers: [{ id: "F1", action: "rejected", reason: " " }] }],
  });
  const pr: PrSnapshot = { pr: testPr({ repo: "acme/shop", number: 7, title: "", url: "", checks: "pending", conflict: true }), detail: { head: head2, branch: "f", base: "main", body: "Not checked live: the cache under real traffic.", mergeCommit: null }, failures: [], comments: [] };
  assert.deepEqual(holdsAt(review, { pr }).map((h) => h.text), [
    "The reviewer has not approved the latest commits.",
    "The builder neither fixed nor rejected with a reason finding F1 of round 2.",
    "The builder neither fixed nor rejected with a reason finding F2 of round 2.",
    `The pull request's head is ${head2}, not the approved ${head1}.`,
    "The branch conflicts with its base.",
    "The pull request's GitHub checks are pending.",
    "The reviewer ran the builder's own model, m.",
  ]);
  const judgedAgain = { ...review, rounds: review.rounds.toReversed() };
  assert.ok(!holdsAt(judgedAgain, { pr }).some((h) => h.code === "unanswered"), "a later round judged the findings of the round it followed");
});

test("the policy reads a live check: a failure holds, a pass needs no statement, and a change to .nexus/verify is the person's to waive", async (t) => {
  const f = fixture(t);
  f.verifies = true;
  f.files = [{ path: ".nexus/verify", previous: null, patch: "" }];
  const loop = await approved(f, "nLAPTOP");
  const holds = (f.review().phase as { reasons: string[] }).reasons;
  assert.deepEqual(holds, ["The pull request changes .nexus/verify, the live check this policy relies on."]);
  loop.land(f.builder, "nLAPTOP", head1, holds);
  await loop.poll();
  assert.deepEqual(f.merges, [head1]);
  assert.equal(f.liveThreads.length, 1, "the landing kept the live check that passed at the same head");

  const review = { ...f.review(), rounds: [{ ...f.review().rounds[0]!, live: { kind: "ran" as const, thread: f.liveThreads[0]!, passed: false, output: "boom" } }] };
  const pr: PrSnapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "open" }, detail: { ...f.snapshot.detail, mergeCommit: null } };
  assert.deepEqual(holdsAt(review, { pr }), [
    { code: "open-findings", text: "Findings P0 to P2 are open: LIVE." },
    { code: "unanswered", text: "The builder neither fixed nor rejected with a reason finding LIVE of round 1." },
    { code: "live-failed", text: `The live check failed at ${head1}.` },
    { code: "verify-changed", text: "The pull request changes .nexus/verify, the live check this policy relies on." },
  ]);
  assert.equal(holdRule("live-failed").waivable, false);
});

test("a Claude reviewer's approval does not land, and goes to the person", async (t) => {
  const f = fixture(t, { workerBuilder: false, secrets: [{ name: "CLAUDE_CODE_OAUTH_TOKEN", hosts: ["api.anthropic.com"] }] });
  await approved(f, "nLAPTOP");
  assert.equal(f.review().reviewerKind, "worker");
  assert.deepEqual(f.merges, []);
  assert.equal(f.review().phase.kind, "needs-person");
  assert.match((f.review().phase as { reasons: string[] }).reasons.join("\n"), /A Claude reviewer approved it/);
  assert.equal((f.review().phase as { label?: unknown }).label, undefined, "a held approval is not a review that ran out of rounds");
  assert.deepEqual(f.labelCalls, []);
});

test("a held reserved path holds again when landed, and lands once the person waives it at the approved head", async (t) => {
  const f = fixture(t);
  f.files = [{ path: "src/control/schema.ts", previous: null, patch: "@@ -240,3 +240,4 @@ export const migrations: readonly string[] = [\n+  `CREATE TABLE x (a TEXT) STRICT;`," }];
  const loop = await approved(f, "nLAPTOP");
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: reservedHolds });
  loop.land(f.builder, "nLAPTOP", head1);
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: reservedHolds }, "landing again meets the same hold");
  assert.deepEqual(f.merges, []);

  loop.land(f.builder, "nLAPTOP", head1, reservedHolds);
  await loop.poll();
  assert.deepEqual(f.merges, [head1]);
  assert.equal(f.review().phase.kind, "deploying");
  const { at, change, ...waiver } = f.review().waiver!;
  assert.deepEqual(waiver, { head: head1, holds: reservedHolds, codes: ["reserved-path:irreversible"], by: "nLAPTOP" }, "the review records who waived which holds, at which commit");
  assert.equal(change?.kind, "known", "and the change at that commit");
  assert.equal(typeof at, "number");
  assert.deepEqual(f.registry.threads.events("0", { kinds: ["review.waived"], thread: f.builder }).map((e) => e.payload), [{ review: f.review().id, repo: "ramtinJ95/nexus", pr: 7, ...waiver, at }]);
  for (const role of ["control", "probe"] as const) f.registry.releases.reportRelease({ node, role, commit: merged, target: merged, state: "healthy", reason: null, observedAt: Date.now() });
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "landed", commit: merged });
});

test("a waiver lets the landing past only the holds it names, and only at the commit it names", async (t) => {
  const f = fixture(t);
  f.files = [{ path: "src/control/schema.ts", previous: null, patch: "" }, { path: "images/pylon/Dockerfile", previous: null, patch: "" }];
  const loop = await approved(f, "nLAPTOP");
  assert.throws(() => loop.land(f.builder, "nLAPTOP", head2, reservedHolds), { kind: "conflict", message: new RegExp(`is at ${head1}, not ${head2}`) });
  assert.throws(() => loop.land(f.builder, "nLAPTOP", head1, ["The pull request's GitHub checks are pending."]), { kind: "conflict", message: /not held by/ });

  const image = "Always needs the person: pylon image rebuilds, as it changes images/pylon/Dockerfile.";
  loop.land(f.builder, "nLAPTOP", head1, reservedHolds);
  await loop.poll();
  assert.deepEqual(f.merges, []);
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [...reservedHolds, image] },
    "a hold the waiver did not name still holds, and the person sees every hold again, those waived too, to confirm them together");

  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, checks: "failed" } };
  loop.land(f.builder, "nLAPTOP", head1, [...reservedHolds, image]);
  await loop.poll();
  assert.deepEqual(f.merges, []);
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: ["The pull request's GitHub checks are failed.", ...reservedHolds, image] }, "a waiver never waives failing checks");
  assert.throws(() => loop.land(f.builder, "nLAPTOP", head1, ["The pull request's GitHub checks are failed."]), { kind: "conflict", message: /cannot be waived/ });

  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, checks: "passing" } };
  loop.land(f.builder, "nLAPTOP", head1);
  await loop.poll();
  assert.equal(f.review().waiver, null, "a landing that names no holds waives nothing");
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [...reservedHolds, image] });

  loop.land(f.builder, "nLAPTOP", head1, [...reservedHolds, image]);
  await loop.poll();
  assert.deepEqual(f.merges, [head1], "confirming every hold the card shows lands it");
});

test("a Claude reviewer's approval is not waivable, and a change to .nexus/check is", async (t) => {
  const f = fixture(t, { workerBuilder: false, secrets: [{ name: "CLAUDE_CODE_OAUTH_TOKEN", hosts: ["api.anthropic.com"] }] });
  const loop = await approved(f, "nLAPTOP");
  const [claude] = (f.review().phase as { reasons: string[] }).reasons;
  assert.match(claude!, /A Claude reviewer approved it/);
  assert.throws(() => loop.land(f.builder, "nLAPTOP", head1, [claude!]), { kind: "conflict", message: /cannot be waived/ });

  const g = fixture(t, { path: ":memory:" });
  g.files = [{ path: ".nexus/check", previous: null, patch: "" }];
  const gLoop = await approved(g, "nLAPTOP");
  const holds = (g.review().phase as { reasons: string[] }).reasons;
  assert.deepEqual(holds, ["The pull request changes .nexus/check, the check this policy relies on."]);
  gLoop.land(g.builder, "nLAPTOP", head1, holds);
  await gLoop.poll();
  assert.deepEqual(g.merges, [head1]);
});

test("the person may waive the reserved cases, the reserved paths and a changed .nexus/check, and nothing else the policy holds for", () => {
  const waivable: HoldCode[] = ["reserved:secrets", "reserved-path:auth", "check-changed", "verify-changed"];
  const never: HoldCode[] = [
    "open-findings", "not-approved", "unanswered", "check-failed", "github-checks", "not-approved-head", "conflict", "pr-not-open",
    "worker-approved", "same-model", "not-checked-live", "live-failed", "stale-head", "loop",
  ];
  for (const code of waivable) assert.equal(holdRule(code).waivable, true, code);
  for (const code of never) {
    assert.equal(holdRule(code).waivable, false, code);
    assert.notEqual(holdRule(code).why, "", code);
  }
  assert.match(holdRule("worker-approved").why, /stands in for a harness reviewer's approval/);
  assert.deepEqual(
    (["check-changed", "verify-changed", "no-second-reviewer", "reserved:secrets", "reserved-path:auth", "loop"] as HoldCode[]).map(waivedName),
    ["a change to .nexus/check", "a change to .nexus/verify", "a review without its second reviewer", reservedNames.secrets, reservedNames.auth, "loop"],
    "what the question to the person says each waived hold is about",
  );
  assert.deepEqual((["conflict", "not-checked-live", "check-failed"] as HoldCode[]).map(remedyOf), ["rebase", "quote", null], "what a landing does about the one hold its waiver left");
});

test("a waived landing whose branch conflicts goes back to the builder to rebase, and the rebased head needs the person's waiver again", async (t) => {
  const f = fixture(t);
  f.files = [{ path: "src/control/schema.ts", previous: null, patch: "" }];
  const loop = await approved(f, "nLAPTOP");
  conflicting(f);
  loop.land(f.builder, "nLAPTOP", head1, reservedHolds);
  await loop.poll();
  assert.deepEqual(f.merges, []);
  assert.equal(f.review().phase.kind, "fixing", "the conflict is the only hold the waiver does not get past, so the builder rebases");

  rebased(f);
  f.reply(f.builder, answers(f.review(), [{ id: "CONFLICT", action: "fixed", reason: "Rebased onto main." }]));
  await loop.poll();
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.merges, []);
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [unshownChange(head1, head2), ...reservedHolds] }, "the waiver was for the head before the rebase");
});

test("a review stored before hold codes reads its holds and its waiver with codes, and lands past the hold it waived", async (t) => {
  const f = fixture(t);
  f.files = [{ path: "src/control/schema.ts", previous: null, patch: "" }];
  await approved(f, "nLAPTOP");
  const { holds: _, cause: __, ...reasonsOnly } = f.review().phase as Extract<Review["phase"], { kind: "needs-person" }>;
  saveOlder(f, { ...f.review(), phase: reasonsOnly });
  assert.deepEqual(f.review().phase, { kind: "needs-person", cause: "unrecorded", reasons: reservedHolds, holds: [{ code: "reserved-path:irreversible", text: reservedHolds[0] }] });

  const waiver = { head: head1, holds: reservedHolds, by: "nLAPTOP", at: 1 };
  saveOlder(f, { ...f.review(), land: { requestedBy: "nLAPTOP" }, waiver, phase: { kind: "merging", authorized: null } });
  assert.deepEqual(f.review().waiver, { ...waiver, codes: ["reserved-path:irreversible"], change: { kind: "unknown", why: "the waiver was saved before Nexus recorded the change it waives" } });
  const loop = f.loop();
  await loop.poll();
  await loop.poll();
  assert.deepEqual(f.merges, [head1]);
  assert.equal(f.registry.threads.events("0", { kinds: ["review.waived"], thread: f.builder }).length, 1, "the codes it gains on its next save are no new waiver");
});

test("a waiver covers its hold by code, whatever the hold's text, and the reviewer's reading of a case never covers the paths that hit it", async (t) => {
  const f = fixture(t);
  f.files = [{ path: "src/control/schema.ts", previous: null, patch: "" }];
  const loop = await approved(f, "nLAPTOP");
  f.registry.reviews.saveReview({ ...f.review(), land: { requestedBy: "nLAPTOP" }, phase: { kind: "merging", authorized: null },
    waiver: { head: head1, holds: ["Always needs the person: anything irreversible, in words an older control plane used."], codes: ["reserved-path:irreversible"], by: "nLAPTOP", at: 1, change: null } });
  await loop.poll();
  await loop.poll();
  assert.deepEqual(f.merges, [head1]);

  const g = fixture(t, { path: ":memory:" });
  g.files = [{ path: "src/control/schema.ts", previous: null, patch: "" }];
  const gLoop = await reviewing(g, { land: "nLAPTOP" });
  g.reply(g.review().reviewer, verdict(g.review(), { reserved: [{ case: "irreversible", why: "drops a column" }] }));
  await gLoop.poll();
  const reading = "Always needs the person: anything irreversible, by the reviewer's reading (drops a column).";
  assert.deepEqual(shown(g.review().phase), { kind: "needs-person", reasons: [reading, ...reservedHolds] });
  gLoop.land(g.builder, "nLAPTOP", head1, [reading]);
  await gLoop.poll();
  assert.deepEqual(g.merges, [], "the waiver names the reviewer's reading, not the path the person may not have seen");
  assert.deepEqual((g.review().phase as Extract<Review["phase"], { kind: "needs-person" }>).holds.map((h) => h.code), ["reserved:irreversible", "reserved-path:irreversible"]);
});

const holds: { kind: string; hold(f: ReturnType<typeof fixture>): Promise<void>; cause: HoldCause; reasons: string[]; landable: boolean; round: boolean }[] = [
  { kind: "rounds", cause: "rounds", reasons: ["The reviewer still requests changes after 1 rounds, the most this review allows."], landable: false, round: false, async hold(f) {
    await changesAsked(f, { land: null, rounds: 1 });
  } },
  { kind: "gate", cause: "gate", reasons: [`.nexus/check failed at ${head1}, and the builder pushed nothing for it: The test is flaky.`, "The check's output:\n1 test failed"], landable: false, round: true, async hold(f) {
    f.check = { kind: "done", passed: false, output: "1 test failed" };
    await approved(f, null);
    f.reply(f.builder, answers(f.review(), [{ id: "CHECK", action: "rejected", reason: "The test is flaky." }]));
    await f.loop().poll();
  } },
  { kind: "no verdict from the check", cause: "no-verdict", reasons: [`.nexus/check could not run at ${head1}.`, "The check's output:\nno .nexus/check"], landable: false, round: false, async hold(f) {
    f.check = { kind: "unrunnable", output: "no .nexus/check" };
    await approved(f, null);
  } },
  { kind: "no verdict from the live check", cause: "no-verdict", reasons: [`The live check gave no verdict within 60 minutes at ${head1}.`, "No node could take its verify pylon: every node is offline"], landable: true, round: true, async hold(f) {
    f.verifies = true;
    f.refuse = "every node is offline";
    await approved(f, null);
    f.tick(61 * 60_000);
    await f.loop().poll();
  } },
  { kind: "agent while reviewing", cause: "agent", reasons: ["The reviewer ended 3 turns in a row without an answer Nexus could read, in round 1."], landable: false, round: false, async hold(f) {
    await reviewing(f);
    await silent(f, f.review().reviewer);
  } },
  { kind: "agent while fixing a gate finding", cause: "agent", reasons: ["The builder ended 3 turns in a row without an answer Nexus could read, in round 1."], landable: false, round: true, async hold(f) {
    f.check = { kind: "done", passed: false, output: "1 test failed" };
    await approved(f, null);
    await silent(f, f.builder);
  } },
  { kind: "policy", cause: "policy", reasons: reservedHolds, landable: true, round: true, async hold(f) {
    f.files = [{ path: "src/control/schema.ts", previous: null, patch: "" }];
    await approved(f, "nLAPTOP");
  } },
  { kind: "thread while reviewing", cause: "thread", reasons: ["The reviewer thread <reviewer> is idle, so the review stopped."], landable: false, round: false, async hold(f) {
    await f.loop().start(f.builder, { land: null });
    await f.loop().poll();
    f.registry.threads.setThreadStatus(f.review().reviewer, "idle");
    await f.loop().poll();
    f.registry.threads.setThreadStatus(f.review().reviewer, "active");
  } },
  { kind: "thread while verifying", cause: "thread", reasons: ["The reviewer thread <reviewer> is idle, so the review stopped."], landable: true, round: true, async hold(f) {
    f.verifies = true;
    f.refuse = "every node is offline";
    await approved(f, null);
    f.registry.threads.setThreadStatus(f.review().reviewer, "idle");
    await f.loop().poll();
    f.registry.threads.setThreadStatus(f.review().reviewer, "active");
  } },
];

test("each kind of hold says whether nexus land takes the review and whether a head pushed after it gets a round", async (t) => {
  for (const { kind, hold, cause, reasons, landable: lands, round } of holds) {
    const f = fixture(t);
    await hold(f);
    const r = f.review();
    assert.equal(r.phase.kind, "needs-person", kind);
    assert.deepEqual({ cause: (r.phase as { cause: HoldCause }).cause, reasons: (r.phase as { reasons: string[] }).reasons.map((text) => text.replace(r.reviewer, "<reviewer>")) }, { cause, reasons }, kind);
    assert.equal(landable(r), lands, kind);
    pushed(f, head2);
    await f.loop().poll();
    assert.equal(f.review().rounds.length, r.rounds.length + (round ? 1 : 0), `${kind}: ${round ? "a new round" : "no round"} for the pushed head`);
    assert.equal(f.review().phase.kind, round ? "reviewing" : "needs-person", kind);
  }
});

test("a failed check the builder never answered holds until a pushed fix gets its own round, which then lands", async (t) => {
  const f = fixture(t);
  f.check = { kind: "done", passed: false, output: "1 test failed" };
  const loop = await approved(f, null);
  await silent(f, f.builder);
  assert.equal(f.review().phase.kind, "needs-person");
  const late = answers(f.review(), [{ id: "CHECK", action: "fixed", reason: "Fixed the test." }]);
  assert.ok(holdsAt(f.review(), { pr: f.snapshot }).some((h) => h.code === "unanswered"), "a finding no later round judged holds");

  f.check = { kind: "done", passed: true, output: "ok" };
  pushed(f, head2);
  await loop.poll();
  f.reply(f.builder, late);
  await loop.poll();
  assert.equal(f.review().rounds[0]!.answers, null, "the builder's answer after the round moved on is not read");
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(f.review().phase.kind, "approved");
  loop.land(f.builder, "nLAPTOP");
  await loop.poll();
  assert.deepEqual(f.merges, [head2]);
});

test("a hold stored before causes reads back as rounds that ran out when it has the label, and unrecorded otherwise", async (t) => {
  const f = fixture(t);
  await holds[0]!.hold(f);
  const { cause: _, ...uncaused } = f.review().phase as Extract<Review["phase"], { kind: "needs-person" }>;
  saveOlder(f, { ...f.review(), phase: uncaused });
  assert.equal((f.review().phase as { cause: HoldCause }).cause, "rounds");
  const { label: __, ...unlabelled } = uncaused;
  saveOlder(f, { ...f.review(), phase: unlabelled });
  assert.equal((f.review().phase as { cause: HoldCause }).cause, "unrecorded");
});

/** The registry migration the reserved-path rule holds, whose hunk starts at `line`. */
const migration = (line: number, table = "x"): ChangedFile[] => [{ path: "src/control/schema.ts", previous: null, patch: `@@ -${line},3 +${line},4 @@ export const migrations: readonly string[] = [\n   \`CREATE TABLE a (b TEXT) STRICT;\`,\n+  \`CREATE TABLE ${table} (a TEXT) STRICT;\`,` }, { path: "src/cache.ts", previous: null, patch: "@@ -0,0 +1 @@\n+export {};" }];

const carriedEvents = (f: ReturnType<typeof fixture>) => f.registry.threads.events("0", { kinds: ["review.approval-carried", "review.waiver-carried", "review.waived"], thread: f.builder }).map((e) => [e.kind, e.payload.from, e.payload.to]);

/** A landing the person waived at head1, whose branch then conflicts, so the builder rebases it to head2 with `change`. */
async function waivedThenRebased(t: import("node:test").TestContext, change: ChangedFile[] | null, rounds?: number, check?: CheckState) {
  const f = fixture(t);
  f.files = migration(240);
  f.changes.set(head1, migration(240));
  f.changes.set(head2, change);
  const loop = await reviewing(f, { land: "nLAPTOP", rounds });
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: reservedHolds });
  conflicting(f);
  loop.land(f.builder, "nLAPTOP", head1, reservedHolds);
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing");
  const reviewerRequests = f.sent.filter((s) => s.to === f.review().reviewer).length;
  rebased(f);
  if (check !== undefined) f.check = check;
  f.reply(f.builder, answers(f.review(), [{ id: "CONFLICT", action: "fixed", reason: "Rebased onto main." }]));
  await loop.poll();
  return { f, loop, reviewerRequests };
}

test("a landing the person waived, rebased to a head with the same change, lands there without the person, a reviewer round or a round spent", async (t) => {
  const { f, reviewerRequests } = await waivedThenRebased(t, migration(250), 1);
  assert.deepEqual(f.merges, [head2], "the waiver carried to the rebased head");
  assert.equal(f.review().phase.kind, "deploying");
  assert.equal(f.sent.filter((s) => s.to === f.review().reviewer).length, reviewerRequests, "the reviewer gets no round for the rebase");
  assert.deepEqual(f.review().rounds.map((r) => [r.head, r.carried?.from]), [[head1, undefined], [head2, head1]]);
  assert.deepEqual(f.review().rounds[1]!.check, { passed: true, output: "ok" }, "the check runs at the rebased head");
  assert.deepEqual(f.review().rounds[1]!.live, { kind: "absent" }, "and the live check would");
  assert.equal(roundsSpent(f.review()), 1, "the carried approval spends no round, so a review with one round still lands its rebase");
  assert.equal(roundNote(f.review()), `approval carried from ${head1.slice(0, 12)} to ${head2.slice(0, 12)}: same change after a rebase`);
  assert.deepEqual({ ...f.review().waiver, at: 0, change: null }, { head: head2, from: head1, holds: reservedHolds, codes: ["reserved-path:irreversible"], by: "nLAPTOP", at: 0, change: null });
  assert.deepEqual(carriedEvents(f), [["review.waived", undefined, undefined], ["review.approval-carried", head1, head2], ["review.waiver-carried", head1, head2]], "the event log records each carry with both heads, and the person's waiver once");
});

test("a landing the person waived, rebased with a changed line, gets a counted round and goes back to the person with the file that differs", async (t) => {
  const { f, loop, reviewerRequests } = await waivedThenRebased(t, migration(250, "y"));
  assert.equal(f.review().phase.kind, "reviewing", "a changed change gets a reviewer round");
  assert.equal(f.sent.filter((s) => s.to === f.review().reviewer).length, reviewerRequests + 1);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.equal(roundsSpent(f.review()), 2);
  assert.equal(f.review().rounds[1]!.carried, undefined);
  assert.deepEqual(f.merges, []);
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [
    `The change at ${head2.slice(0, 12)} differs from the one nLAPTOP pressed Land for at ${head1.slice(0, 12)}, in src/control/schema.ts, so that waiver does not carry over. Look at that file again, and press Land to waive the holds at ${head2.slice(0, 12)}.`,
    ...reservedHolds,
  ] });
  assert.equal(f.review().waiver!.head, head1, "the waiver stays at the head the person pressed Land at");
  assert.equal((f.review().phase as Extract<Review["phase"], { kind: "needs-person" }>).holds[0]!.code, "waiver-not-carried");
  loop.land(f.builder, "nLAPTOP", head2, reservedHolds);
  await loop.poll();
  assert.deepEqual(f.merges, [head2], "one look and one Land lands it");
});

test("a rebased head with the same change merged outside the review during its checks deploys on the carried waiver, and records it", async (t) => {
  const { f, loop } = await waivedThenRebased(t, migration(250), undefined, { kind: "running" });
  assert.equal(f.review().phase.kind, "checking");
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "merged" }, detail: { ...f.snapshot.detail, mergeCommit: merged } };
  f.check = { kind: "done", passed: true, output: "ok" };
  await loop.poll();
  assert.deepEqual(f.merges, [], "someone else merged it");
  assert.equal(f.review().phase.kind, "deploying", "the policy, with the person's waiver carried, would have let it merge");
  assert.equal(f.review().waiver!.head, head2);
  assert.deepEqual(carriedEvents(f).at(-1), ["review.waiver-carried", head1, head2]);
});

test("a rebase GitHub cannot show in full keeps neither the approval nor the waiver", async (t) => {
  const { f, loop } = await waivedThenRebased(t, null);
  assert.equal(f.review().phase.kind, "reviewing");
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.merges, []);
  assert.match((f.review().phase as Extract<Review["phase"], { kind: "needs-person" }>).reasons[0]!, /as GitHub did not show the whole change, so that waiver does not carry over/);
});

test("an approval carried to the same change never carries past a hold the person did not waive", () => {
  const review = testReview({ rounds: [{ head: head1, verdict: null, check: null, answers: null }, { head: head2, verdict: null, check: null, answers: null, carried: { from: head1 } }] });
  const waiver: Waiver = { head: head1, holds: reservedHolds, codes: ["reserved-path:irreversible"], by: "nLAPTOP", at: 1, change: changeOf("main", migration(240)) };
  const irreversible = { code: "reserved-path:irreversible" as const, text: reservedHolds[0]! };
  const image = { code: "reserved-path:image-rebuild" as const, text: "Always needs the person: pylon image rebuilds, as it changes images/pylon/Dockerfile." };
  const same = changeOf("main", migration(270));
  assert.deepEqual(carryWaiver({ ...review, waiver }, same, [irreversible]).review.waiver, { ...waiver, head: head2, from: head1 }, "the same change, hunks moved, carries the waiver");
  assert.deepEqual(carryWaiver({ ...review, waiver }, same, [irreversible, image]), { review: { ...review, waiver }, why: null }, "a new hold holds, and the waiver stays where it was");
  const { change: _, ...legacy } = waiver;
  assert.match(carryWaiver(upgradeReview({ ...review, waiver: legacy as Waiver }), same, [irreversible]).why!.text, /the waiver was saved before Nexus recorded the change it waives/, "a waiver saved before changes holds at its own head alone");
  assert.deepEqual(changeOf("main", [{ path: "a.ts", previous: null, patch: "@@ -1 +1 @@\n-a\n+b" }]), changeOf("main", [{ path: "a.ts", previous: null, patch: "@@ -9 +9 @@ function f() {\n-a\n+b" }]), "only hunk headers are ignored");
  assert.notDeepEqual(changeOf("main", [{ path: "a.ts", previous: null, patch: "@@ -1 +1 @@\n-a\n+b" }]), changeOf("main", [{ path: "a.ts", previous: "z.ts", patch: "@@ -1 +1 @@\n-a\n+b" }]), "a rename's old path is part of the change");
  const script = (modes: [string, string]) => changeOf("main", [{ path: "a.sh", previous: null, patch: "@@ -1 +1 @@\n-a\n+b", modes }]);
  assert.notDeepEqual(script(["100755", "100755"]), script(["100755", "100644"]), "so is a file's mode, which its patch does not show");
  assert.notDeepEqual(script(["100755", "100755"]), script(["100644", "100755"]), "and its mode before, so a base that dropped a mode the head keeps is a mode change");
  assert.match(carryWaiver({ ...review, waiver }, changeOf("release/1", migration(270)), [irreversible]).why!.text, /as the pull request's base moved from main to release\/1/, "a waiver never carries to another base");
});

test("an approved review rebased with the same change runs its checks again without a reviewer round, and one with a changed line runs a counted round", async (t) => {
  for (const [change, carried] of [[migration(250), true], [migration(250, "y"), false]] as const) {
    const f = fixture(t);
    f.files = migration(240);
    f.changes.set(head1, migration(240));
    f.changes.set(head2, [...change]);
    const loop = await approved(f, null);
    assert.deepEqual(f.review().phase, { kind: "approved" });
    pushed(f, head2);
    await loop.poll();
    assert.equal(f.review().phase.kind, carried ? "approved" : "reviewing");
    assert.equal(f.checkThreads.length, 2, "the check runs again at head2, at once at the same change and beside the reviewer at a changed one");
    assert.equal(roundsSpent(f.review()), carried ? 1 : 2);
    assert.deepEqual(f.review().rounds[1]!.carried, carried ? { from: head1 } : undefined);
  }
});

test("an approval never carries to a head on another base, nor from a round saved before rounds recorded their base", async (t) => {
  for (const retarget of [true, false]) {
    const f = fixture(t);
    f.files = migration(240);
    f.changes.set(head1, migration(240));
    f.changes.set(head2, migration(250));
    const loop = await approved(f, null);
    if (retarget) f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, base: "release/1" } };
    else f.registry.reviews.saveReview({ ...f.review(), rounds: f.review().rounds.map(({ base: _, ...round }) => round) });
    pushed(f, head2);
    await loop.poll();
    assert.equal(f.review().phase.kind, "reviewing", retarget ? "a new base adds its own commits to the change" : "an old round's base is unknown");
    assert.equal(roundsSpent(f.review()), 2);
  }
});

test("a review whose rounds ran out, rebased with the same change, stays held at the new head with its reasons, and one with a changed line gains the stale head", async (t) => {
  const ranOut: { kind: string; reasons: string[]; check?: CheckState; hold(f: ReturnType<typeof fixture>): Promise<void> }[] = [
    { kind: "changes requested", reasons: ["The reviewer still requests changes after 1 rounds, the most this review allows."], async hold(f) {
      f.reply(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }));
    } },
    { kind: "check failed", reasons: [`.nexus/check failed at ${head1} after the last round this review allows.`, "The check's output:\n1 test failed"], check: { kind: "done", passed: false, output: "1 test failed" }, async hold(f) {
      f.reply(f.review().reviewer, verdict(f.review(), {}));
    } },
  ];
  for (const { kind, reasons, check, hold } of ranOut) {
    for (const [change, carried] of [[migration(250), true], [migration(250, "y"), false]] as const) {
      const f = fixture(t);
      f.files = migration(240);
      f.changes.set(head1, migration(240));
      f.changes.set(head2, [...change]);
      if (check !== undefined) f.check = check;
      const loop = await reviewing(f, { land: null, rounds: 1 });
      await hold(f);
      await loop.poll();
      assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons, label: { state: "added" } }, kind);
      const [sent, checks] = [f.sent.length, f.checkThreads.length];
      pushed(f, head2);
      await loop.poll();
      const r = f.review();
      assert.equal(r.phase.kind, "needs-person", `${kind}: a review with no reviewer round left stays the person's`);
      assert.deepEqual([f.sent.length, f.checkThreads.length, roundsSpent(r)], [sent, checks, 1], `${kind}: nothing restarts`);
      if (carried) {
        assert.deepEqual(shown(r.phase), { kind: "needs-person", reasons, label: { state: "added" } }, `${kind}: the same change keeps the reasons, with no stale head`);
        assert.equal(r.rounds.at(-1)!.head, head2, `${kind}: the review is at the PR's head`);
        assert.deepEqual(r.rounds.at(-1)!.carried, { from: head1, held: true }, kind);
        assert.equal(r.rounds.at(-1)!.check, null, `${kind}: a check result belongs to the head it ran at`);
        assert.equal(roundNote(r), `hold carried from ${head1.slice(0, 12)} to ${head2.slice(0, 12)}: same change after a rebase`, kind);
        assert.deepEqual(carriedEvents(f), [], `${kind}: no approval carried to a review that stays held`);
        assert.doesNotMatch(cannotLand(r, f.registry.threads.thread(f.builder)!, { state: "open" })!, /moved to/, `${kind}: Land refuses for the reasons, not a stale head`);
      } else {
        assert.equal(r.rounds.at(-1)!.head, head1, kind);
        assert.deepEqual((r.phase as { unreviewed?: string }).unreviewed, head2, `${kind}: a changed line is unreviewed`);
        assert.match((r.phase as { reasons: string[] }).reasons.at(-1)!, /moved to 2{40} after this review was held/, kind);
      }
    }
  }
});

test("a review stored before carried approvals and waiver changes still loads, and its waiver holds at its own head alone", async (t) => {
  const f = fixture(t);
  f.files = migration(240);
  f.changes.set(head1, migration(240));
  f.changes.set(head2, migration(250));
  const loop = await approved(f, "nLAPTOP");
  conflicting(f);
  loop.land(f.builder, "nLAPTOP", head1, reservedHolds);
  const { change: _, ...old } = f.review().waiver!;
  saveOlder(f, { ...f.review(), waiver: old });
  await loop.poll();
  assert.deepEqual(f.review().waiver!.change, { kind: "unknown", why: "the waiver was saved before Nexus recorded the change it waives" }, "the old waiver loads with an unknown change, and the landing records none for it");
  rebased(f);
  f.reply(f.builder, answers(f.review(), [{ id: "CONFLICT", action: "fixed", reason: "Rebased onto main." }]));
  await loop.poll();
  assert.deepEqual(f.merges, []);
  assert.equal(f.review().rounds[1]!.carried?.from, head1, "the reviewer's approval carries, which needs nothing the old record lacks");
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [
    `Nexus cannot tell whether the change at ${head2.slice(0, 12)} is the one nLAPTOP pressed Land for at ${head1.slice(0, 12)}, as the waiver was saved before Nexus recorded the change it waives, so that waiver does not carry over. Look at the change again, and press Land to waive the holds at ${head2.slice(0, 12)}.`,
    ...reservedHolds,
  ] });
});

test("an approved review in a project that leaves landing to the person waits on them until it lands, merges or closes outside it, or its builder is archived", async (t) => {
  const reviewOnly = { autoReview: { mode: "review" as const, enabledBy: "nLAPTOP" }, repo: "acme/app" };
  const approve = async (f: ReturnType<typeof fixture>) => {
    const loop = f.loop();
    await loop.auto(f.registry.threads.thread(f.builder)!, f.pr);
    await loop.poll();
    f.reply(f.review().reviewer, verdict(f.review(), {}));
    await loop.poll();
    assert.deepEqual(f.review().phase, { kind: "approved" });
    assert.equal(f.attention().at(-1), "decision", "an approval the person must land waits on them");
    return loop;
  };
  const f = fixture(t, reviewOnly);
  const loop = await approve(f);
  loop.land(f.builder, "nLAPTOP", head1);
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "landed", commit: merged });
  assert.notEqual(f.attention().at(-1), "decision", "a landed review waits on no one");

  for (const state of ["merged", "closed"] as const) {
    const g = fixture(t, { ...reviewOnly, path: ":memory:" });
    const gLoop = await approve(g);
    g.watched(state);
    await gLoop.poll();
    assert.deepEqual(g.review().phase, { kind: state }, `a pull request ${state} outside the review ends it`);
    assert.notEqual(g.attention().at(-1), "decision", `a review whose pull request ${state} outside it waits on no one`);
  }

  const h = fixture(t, { ...reviewOnly, path: ":memory:" });
  const hLoop = await approve(h);
  archive(h.registry, h.builder);
  await hLoop.poll();
  assert.deepEqual(h.review().phase, { kind: "cancelled", who: "builder", status: "archived" }, "archiving the builder ends it, as it ends a held review");
  assert.notEqual(h.attention().at(-1), "decision", "a cancelled review waits on no one");
});

test("a Land press the policy can never take is refused, so the route and the dashboard agree on what lands", async (t) => {
  const f = fixture(t, { workerBuilder: false, secrets: [{ name: "CLAUDE_CODE_OAUTH_TOKEN", hosts: ["api.anthropic.com"] }] });
  const loop = await approved(f, "nLAPTOP");
  assert.equal(f.review().phase.kind, "needs-person");
  assert.throws(() => loop.land(f.builder, "nLAPTOP", head1), { kind: "conflict", message: /A Claude reviewer approved it/ }, "a press that would only hold again is refused with what holds it");
  assert.equal(f.review().phase.kind, "needs-person", "and the review stays as it was");
});

test("a description that says what could not be checked live only after the approving round lands once the person presses Land, through the reviewer's quote", async (t) => {
  const f = fixture(t);
  f.files = [{ path: "src/control/api/server.ts", previous: null, patch: "" }];
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, body: "Adds a cache." } };
  const loop = await reviewing(f, { land: "nLAPTOP" });
  const reviewer = f.review().reviewer;
  f.reply(reviewer, verdict(f.review(), { notCheckedLive: null }));
  await loop.poll();
  f.reply(f.builder, declined(f.review()));
  await loop.poll();
  const auth = "Always needs the person: changes to login or auth, as it changes src/control/api/server.ts.";
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [undeclared] });

  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, body: "Adds a cache.\n\n## Not checked live\n\nThe cache under real traffic on the fleet." } };
  const sent = f.sent.length;
  loop.land(f.builder, "nLAPTOP", head1, [auth]);
  await loop.poll();
  assert.equal(f.sent.length, sent + 1, "the press asks the reviewer");
  const ask = f.sent.at(-1)!;
  assert.equal(ask.to, reviewer);
  assert.match(ask.message.text, /The cache under real traffic on the fleet\./, "with the description as it is now");
  assert.deepEqual(f.merges, [], "nothing merges before the reviewer quotes it");
  f.reply(reviewer, `Quoted.\n\`\`\`nexus-quote\n${JSON.stringify({ token: f.review().expect, notCheckedLive: "The cache under real traffic on the fleet." })}\n\`\`\``);
  await loop.poll();
  assert.equal(f.review().rounds.length, 1, "the quote is no new round");
  assert.equal(f.review().rounds[0]!.verdict!.notCheckedLive, "The cache under real traffic on the fleet.");
  assert.deepEqual(f.merges, [head1], "the reviewer's quote clears the hold, and the press lands");
});

test("a press whose description still does not say what could not be checked live holds again on the reviewer's answer", async (t) => {
  const f = fixture(t, { repo: "acme/app" });
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, body: "Adds a cache." } };
  const loop = await reviewing(f, { land: "nLAPTOP" });
  f.reply(f.review().reviewer, verdict(f.review(), { notCheckedLive: null }));
  await loop.poll();
  f.reply(f.builder, declined(f.review()));
  await loop.poll();
  assert.equal(f.review().phase.kind, "needs-person");
  loop.land(f.builder, "nLAPTOP", head1);
  await loop.poll();
  assert.equal(f.review().phase.kind, "quoting");
  f.reply(f.review().reviewer, `None.\n\`\`\`nexus-quote\n${JSON.stringify({ token: f.review().expect, notCheckedLive: null })}\n\`\`\``);
  await loop.poll();
  assert.deepEqual(f.merges, []);
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: ["No live check ran, and the pull request does not say what could not be checked live."] });
});

test("a head no live check ran at, whose description does not say what could not be checked live, goes back to its builder first, and lands through the reviewer's quote of the statement it adds", async (t) => {
  const f = fixture(t, { repo: "acme/app" });
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, body: "Adds a cache." } };
  const loop = await reviewing(f, { land: "nLAPTOP" });
  const reviewer = f.review().reviewer;
  f.reply(reviewer, verdict(f.review(), { notCheckedLive: null }));
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing", "the builder can still add it, so the person is not asked yet");
  assert.equal(f.review().rounds[0]!.unstated, "asked");
  assert.equal(f.sent.at(-1)!.to, f.builder);
  assert.match(f.sent.at(-1)!.message.text, /STATEMENT \(P0\)/);
  assert.match(f.sent.at(-1)!.message.text, /Add a section headed "Not checked live" to the description on GitHub/);
  assert.deepEqual(f.merges, []);

  const fixed = () => answers(f.review(), [{ id: "STATEMENT", action: "fixed", reason: "Added the section." }]);
  f.reply(f.builder, fixed());
  await loop.poll();
  f.tick(11 * 60_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing", "an answer alone adds nothing to the description");
  assert.match(f.sent.at(-1)!.message.text, /the pull request's description is as the reviewer read it/);

  const body = "Adds a cache.\n\n## Not checked live\n\nThe cache under real traffic on the fleet.";
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, body } };
  f.reply(f.builder, fixed());
  await loop.poll();
  f.tick(3 * 60_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "quoting", "the statement reaches the landing only through the reviewer");
  assert.equal(trackStep(f.review()), "landing");
  assert.equal(f.sent.at(-1)!.to, reviewer);
  assert.ok(f.sent.at(-1)!.message.text.includes(body), "which reads the description as it is now");
  assert.deepEqual(f.merges, []);
  f.reply(reviewer, `Quoted.\n\`\`\`nexus-quote\n${JSON.stringify({ token: f.review().expect, notCheckedLive: "The cache under real traffic on the fleet." })}\n\`\`\``);
  await loop.poll();
  assert.equal(f.review().rounds.length, 1, "neither the request nor the quote is a new round");
  assert.equal(f.review().rounds[0]!.unstated, "answered");
  assert.deepEqual(f.merges, [head1]);
});

test("a review that stops at approval asks its builder for the statement of what could not be checked live once, whatever the reviewer then quotes", async (t) => {
  const f = fixture(t, { repo: "acme/app" });
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, body: "Adds a cache." } };
  const loop = await reviewing(f);
  const reviewer = f.review().reviewer;
  f.reply(reviewer, verdict(f.review(), { notCheckedLive: null }));
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing", "an approval the person could not land is not shown as theirs to land yet");
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, body: "Adds a cache.\n\n## Not checked live\n\nNothing." } };
  f.reply(f.builder, answers(f.review(), [{ id: "STATEMENT", action: "fixed", reason: "Added the section." }]));
  await loop.poll();
  f.tick(3 * 60_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "quoting");
  assert.doesNotMatch(f.sent.at(-1)!.message.text, /Nexus is landing/, "no landing was asked for");
  assert.equal(trackStep(f.review()), "review", "so its quote is no step of one");
  const asked = f.sent.filter((m) => m.to === f.builder).length;
  f.reply(reviewer, `Quoted.\n\`\`\`nexus-quote\n${JSON.stringify({ token: f.review().expect, notCheckedLive: null })}\n\`\`\``);
  await loop.poll();
  assert.equal(f.review().phase.kind, "approved", "a statement that does not hold up is the person's to see, as before");
  assert.equal(f.sent.filter((m) => m.to === f.builder).length, asked, "and the builder is not asked again in the round");
  assert.equal(f.review().rounds.length, 1);
});

test("for every hold, and for an approval, the land route takes a press exactly when the dashboard offers Land", async (t) => {
  const codes: HoldCode[] = [
    "same-model", "not-approved", "open-findings", "unanswered", "check-failed", "live-failed", "github-checks", "not-approved-head", "conflict", "pr-not-open",
    "not-checked-live", "worker-approved", "check-changed", "verify-changed", "reserved:auth", "reserved-path:secrets", "stale-head", "waiver-not-carried", "loop",
  ];
  const f = fixture(t);
  const loop = await approved(f, null);
  const base = f.review();
  const round = base.rounds[0]!;
  const reviews: [string, Review][] = [
    ...codes.map((code): [string, Review] => [`held by ${code}`, { ...base, land: { requestedBy: "nLAPTOP" }, phase: personPhase("policy", { code, text: `held by ${code}` }) }]),
    ["approved", base],
    ["approved, reserved by the reviewer", { ...base, rounds: [{ ...round, verdict: { ...round.verdict!, reserved: [{ case: "auth", why: "it changes the login" }] } }] }],
    ["approved by a Claude reviewer", { ...base, reviewerKind: "worker" }],
    ["approved on the builder's own model", { ...base, models: { builder: "gpt-6-astra", reviewer: "gpt-6-astra" } }],
  ];
  const c = { deploys: () => false, landRefusal: null, caller: "nLAPTOP" } as never;
  const unescape = (attr: string) => attr.replace(/&(quot|#39|lt|gt|amp);/g, (_, e: string) => ({ quot: '"', "#39": "'", lt: "<", gt: ">", amp: "&" })[e]!);
  for (const [name, review] of reviews) {
    f.registry.reviews.saveReview(review);
    const card = landing(c, { thread: f.registry.threads.thread(f.builder)!, review, pullRequests: [f.pr], questions: [], prWatch: { enabled: true, stopped: false, error: null } } as never, false)?.text ?? "";
    const offered = card.includes('data-action="land"');
    const waive = /data-holds="([^"]*)"/.exec(card)?.[1];
    let took = true;
    try { loop.land(f.builder, "nLAPTOP", head1, waive === undefined ? undefined : JSON.parse(unescape(waive))); } catch (err) { if ((err as Refusal).kind !== "conflict") throw err; took = false; }
    assert.equal(took, offered, `${name}: the route ${took ? "takes" : "refuses"} a press the dashboard ${offered ? "offers" : "does not offer"}`);
    if (took) await loop.poll();
    else assert.deepEqual(f.review(), review, `${name}: a refused press leaves the review as it was`);
  }
});

test("an approval under a stopped PR watch still learns its pull request merged outside it, and stops waiting on the person", async (t) => {
  const f = fixture(t, { repo: "acme/app" });
  const loop = await approved(f, null);
  f.registry.prWatches.savePrWatch(f.builder, { ...f.registry.prWatches.prWatch(f.builder)!, commentWakes: 10 });
  f.snapshot = { ...f.snapshot, pr: { ...f.snapshot.pr, state: "merged" }, detail: { ...f.snapshot.detail, mergeCommit: merged } };
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "merged" });
  assert.notEqual(f.attention().at(-1), "decision");
});

const egress: Hold = { code: "reserved-path:egress", text: "Always needs the person: changes to the egress allowlist, as it changes src/control/threads.ts." };

test("an approved review of a Nexus pull request shows the path holds its head meets, and one press waiving them lands it", async (t) => {
  const f = fixture(t);
  f.files = [{ path: "src/control/threads.ts", previous: null, patch: "@@ -1 +1 @@\n-type Hosts = 1;\n+type Hosts = 2;" }];
  const loop = await approved(f, null);
  assert.deepEqual(f.review().phase, { kind: "approved" });
  assert.deepEqual(holdsAt(f.review()), [egress], "the card shows the hold the landing will meet at that head");
  const press = landPress(f.review());
  assert.deepEqual(press, { kind: "lands", waives: [egress], quotes: false });
  loop.land(f.builder, "nLAPTOP", head1, [egress.text]);
  await loop.poll();
  assert.deepEqual(f.merges, [head1], "one press with the waivers the card showed merges");
  assert.equal(f.review().phase.kind, "deploying");
});

test("an approved review of another repository's pull request has no path holds", async (t) => {
  const f = fixture(t, { repo: "acme/app" });
  f.files = [{ path: "src/control/threads.ts", previous: null, patch: "@@ -1 +1 @@\n-type Hosts = 1;\n+type Hosts = 2;" }];
  const loop = await approved(f, null);
  assert.deepEqual(holdsAt(f.review()), []);
  assert.deepEqual(landPress(f.review()), { kind: "lands", waives: [], quotes: false });
  loop.land(f.builder, "nLAPTOP", head1);
  await loop.poll();
  assert.deepEqual(f.review().phase, { kind: "landed", commit: merged });
});

test("a review approved before Nexus recorded what holds its head reads them on the next pass", async (t) => {
  const f = fixture(t);
  f.files = [{ path: "src/control/threads.ts", previous: null, patch: "@@ -1 +1 @@\n-type Hosts = 1;\n+type Hosts = 2;" }];
  const loop = await approved(f, null);
  const { heldAt, ...round } = f.review().rounds[0]!;
  f.registry.reviews.saveReview({ ...f.review(), rounds: [round] });
  assert.deepEqual(holdsAt(f.review()), [], "until then it shows what its record alone decides");
  await loop.poll();
  assert.deepEqual(holdsAt(f.review()), [egress], "the card shows the path hold");
  assert.deepEqual(landPress(f.review()), { kind: "lands", waives: [egress], quotes: false });
  assert.deepEqual(f.review().phase, { kind: "approved" });
});

test("a review approved before Nexus recorded its holds, under a stopped PR watch, whose head moved reads GitHub a bounded number of times", async (t) => {
  const f = fixture(t);
  const loop = await approved(f, null);
  const { heldAt, ...round } = f.review().rounds[0]!;
  f.registry.reviews.saveReview({ ...f.review(), rounds: [round] });
  pushed(f, head2);
  f.registry.prWatches.savePrWatch(f.builder, { ...f.registry.prWatches.prWatch(f.builder)!, commentWakes: 10 });
  let files = 0;
  f.onFiles = () => { files++; };
  const polls = f.polls;
  for (let i = 0; i < 8; i++) {
    await loop.poll();
    f.tick(15_000);
  }
  assert.equal(f.review().rounds.at(-1)!.head, head2, "the moved head GitHub showed gets its own round");
  assert.equal(files, 1);
  assert.ok(f.polls - polls <= 6, `${f.polls - polls} reads of the PR in 8 passes`);
});

test("a review approved before Nexus recorded its holds reads them at most once per PR watch interval while GitHub fails", async (t) => {
  const f = fixture(t);
  const loop = await approved(f, null);
  const { heldAt, ...round } = f.review().rounds[0]!;
  f.registry.reviews.saveReview({ ...f.review(), rounds: [round] });
  let files = 0;
  f.onFiles = () => { files++; throw new Error("GitHub is down"); };
  for (let i = 0; i < 8; i++) {
    await loop.poll();
    f.tick(15_000);
  }
  assert.equal(files, 1, "eight passes in two minutes read the files once");
  f.tick(120_000);
  f.onFiles = () => { files++; };
  await loop.poll();
  assert.equal(files, 2);
  assert.notEqual(f.review().rounds[0]!.heldAt, undefined);
});

test("a landing the person waived, retargeted at the same head, needs the person's waiver again after its new round", async (t) => {
  const f = fixture(t);
  f.files = [{ path: "src/control/schema.ts", previous: null, patch: "" }];
  const loop = await approved(f, "nLAPTOP");
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: reservedHolds });
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, base: "release" } };
  loop.land(f.builder, "nLAPTOP", head1, reservedHolds);
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing");
  assert.equal(f.review().waiver, null, "the person waived the change against main");
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.merges, []);
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: reservedHolds });
});

test("a waived landing retargeted with a push, then reset to the waived head, needs the person's waiver again", async (t) => {
  const f = fixture(t);
  f.files = [{ path: "src/control/schema.ts", previous: null, patch: "" }];
  const loop = await approved(f, "nLAPTOP");
  loop.land(f.builder, "nLAPTOP", head1, reservedHolds);
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, base: "release" } };
  pushed(f, head2);
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing");
  assert.equal(f.review().waiver, null, "the person waived the change against main");
  pushed(f, head1);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.merges, []);
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: reservedHolds });
});

test("a round saved before rounds recorded their base never detects a retarget, and its new round drops the person's waiver", async (t) => {
  const legacy = (f: ReturnType<typeof fixture>) => f.registry.reviews.saveReview({ ...f.review(), rounds: f.review().rounds.map(({ base: _, ...round }) => round) });
  const f = fixture(t);
  const loop = await approved(f, null);
  legacy(f);
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, base: "release" } };
  loop.land(f.builder, "nLAPTOP", head1);
  await loop.poll();
  assert.deepEqual(f.merges, [head1], "with no base recorded, the landing has nothing to compare the new base with");

  const g = fixture(t);
  g.files = [{ path: "src/control/schema.ts", previous: null, patch: "" }];
  const held = await approved(g, "nLAPTOP");
  legacy(g);
  held.land(g.builder, "nLAPTOP", head1, reservedHolds);
  pushed(g, head2);
  await held.poll();
  assert.equal(g.review().phase.kind, "reviewing");
  assert.equal(g.review().waiver, null, "a base it cannot compare is not taken for the same base");
});

test("a pull request retargeted at its approved head has its path holds read again at the landing", async (t) => {
  const f = fixture(t);
  const loop = await approved(f, null);
  assert.deepEqual(holdsAt(f.review()), []);
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, base: "release" } };
  f.files = [{ path: "src/control/threads.ts", previous: null, patch: "@@ -1 +1 @@\n-type Hosts = 1;\n+type Hosts = 2;" }];
  loop.land(f.builder, "nLAPTOP", head1);
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing", "a new base takes a round first");
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.merges, []);
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [egress.text] });
  assert.deepEqual(holdsAt(f.review()), [egress]);
});

test("a retargeted landing held for the person shows the holds read at the new base, not those recorded at the old one", async (t) => {
  const f = fixture(t);
  f.files = [{ path: "src/control/threads.ts", previous: null, patch: "@@ -1 +1 @@\n-type Hosts = 1;\n+type Hosts = 2;" }];
  const loop = await approved(f, null);
  assert.deepEqual(holdsAt(f.review()), [egress]);
  f.registry.reviews.saveReview({ ...f.review(), land: { requestedBy: "nLAPTOP" }, phase: { kind: "merging", authorized: null } });
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, base: "release" } };
  f.files = [{ path: "src/control/schema.ts", previous: null, patch: "" }];
  await loop.poll();
  assert.equal(f.review().phase.kind, "reviewing", "a new base takes a round first");
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.merges, []);
  assert.equal(f.review().phase.kind, "needs-person");
  assert.deepEqual(holdsAt(f.review()).map((h) => h.text), reservedHolds, "the egress hold the old base's files met is gone");
});

test("a Land press at a head whose check passed keeps that check and merges", async (t) => {
  const f = fixture(t);
  const loop = await approved(f, null);
  assert.equal(f.checkThreads.length, 1);
  loop.land(f.builder, "nLAPTOP", head1);
  await loop.poll();
  assert.equal(f.checkThreads.length, 1, "no check thread started for the press");
  assert.deepEqual(f.merges, [head1]);
});

test("a Land press on a round with no check runs it before merging", async (t) => {
  const f = fixture(t);
  const loop = await approved(f, null);
  f.registry.reviews.saveReview({ ...f.review(), rounds: [{ ...f.review().rounds[0]!, check: null }] });
  loop.land(f.builder, "nLAPTOP", head1);
  await loop.poll();
  assert.equal(f.checkThreads.length, 2, "the press ran the check");
  assert.deepEqual(f.merges, [head1]);
});

test("an approval by a reviewer on the builder's own model offers no Land press, before any landing tries", async (t) => {
  const f = fixture(t);
  const loop = await approved(f, null);
  const review = { ...f.review(), models: { builder: "gpt-6-astra", reviewer: "gpt-6-astra" } };
  f.registry.reviews.saveReview({ ...review, rounds: [{ ...review.rounds[0]!, heldAt: { base: "main", holds: headHolds({ review, files: [], deploys: true }) } }] });
  assert.equal(landPress(f.review()).kind, "stuck");
  assert.throws(() => loop.land(f.builder, "nLAPTOP", head1), { kind: "conflict", message: /builder's own model/ });
  assert.deepEqual(f.review().phase, { kind: "approved" });
});

test("one press lands a description whose statement changed after the reviewer quoted it, through a quote of the new one, and a quote not in it holds without asking again", async (t) => {
  const f = fixture(t, { repo: "acme/app" });
  const loop = await approved(f, null);
  assert.equal(f.review().rounds[0]!.verdict!.notCheckedLive, "the cache under real traffic");
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, body: "Adds a cache.\n\n## Not checked live\n\nThe cache's hit rate on the fleet." } };
  loop.land(f.builder, "nLAPTOP", head1);
  await loop.poll();
  assert.equal(f.review().phase.kind, "quoting", "the landing finds the quote gone from the description and asks the reviewer");
  const ask = f.sent.at(-1)!.message.text;
  assert.match(ask, /The cache's hit rate on the fleet\./);
  assert.match(ask, /check it against the change you approved at that commit/, "the reviewer judges the passage, not only copies it");
  f.reply(f.review().reviewer, `Quoted.\n\`\`\`nexus-quote\n${JSON.stringify({ token: f.review().expect, notCheckedLive: "The cache's hit rate on the fleet." })}\n\`\`\``);
  await loop.poll();
  assert.deepEqual(f.merges, [head1], "one press lands it");

  const g = fixture(t, { repo: "acme/app", path: ":memory:" });
  const gLoop = await approved(g, null);
  g.snapshot = { ...g.snapshot, detail: { ...g.snapshot.detail, body: "Adds a cache.\n\n## Not checked live\n\nThe cache's hit rate on the fleet." } };
  gLoop.land(g.builder, "nLAPTOP", head1);
  await gLoop.poll();
  const sent = g.sent.length;
  g.reply(g.review().reviewer, `Quoted.\n\`\`\`nexus-quote\n${JSON.stringify({ token: g.review().expect, notCheckedLive: "the hit rate of the cache on the fleet" })}\n\`\`\``);
  await gLoop.poll();
  assert.deepEqual(g.merges, []);
  assert.equal(g.sent.length, sent, "a quote that is not in the description it came from is not asked for again");
  assert.deepEqual(shown(g.review().phase), { kind: "needs-person", reasons: ["The reviewer's quote of what could not be checked live is not in the pull request's description."] });
});

test("a round asks the person about the holds its head's paths decide as it starts, and Land then lands it once the reviewer approves and the check passes", async (t) => {
  const f = fixture(t);
  f.files = dockerfile;
  f.check = { kind: "running" };
  const loop = await reviewing(f);
  assert.equal(f.review().phase.kind, "reviewing");
  const [question, ...more] = holdQuestions(f);
  assert.deepEqual(more, []);
  assert.deepEqual({ ...question!, id: "", askedAt: 0 }, {
    kind: "holds", id: "", thread: f.builder, askedAt: 0, answer: null, options: ["Land", "Leave it"], reserved: "image-rebuild", answerer: "deployer",
    text: `Land pull request #7, "Add the cache", at ${head1.slice(0, 12)}, waiving pylon image rebuilds?\n- ${imageHold}\nLand waives these at ${head1.slice(0, 12)}, and at a rebase of it that leaves the change as it is. Nexus still lands it only once the reviewer approves it and its checks pass, then deploys it. Leave it, and nothing is waived.`,
    holds: { review: f.review().id, head: head1, base: "main", holds: [{ code: "reserved-path:image-rebuild", text: imageHold }] },
  }, "one question names the hold by its case, while the reviewer reads and the check runs");
  assert.equal(f.registry.threads.attention(f.builder), "decision");
  await loop.poll();
  assert.equal(holdQuestions(f).length, 1, "a pass that finds the same holds asks nothing new");

  loop.answerHolds(question!, "Land", "nLAPTOP" as TailnetNodeId);
  assert.equal(f.review().phase.kind, "reviewing", "an early Land waits for the reviewer and the check");
  assert.deepEqual({ ...f.review().waiver!, at: 0 }, { head: head1, holds: [imageHold], codes: ["reserved-path:image-rebuild"], by: "nLAPTOP", at: 0, change: null }, "the waiver a Land press at that head gives");
  assert.deepEqual(f.review().land, { requestedBy: "nLAPTOP", head: head1, base: "main" }, "for the head and base the person saw");
  assert.equal(f.registry.questions.question(question!.id)!.answer?.option, "Land");
  assert.notEqual(f.registry.threads.attention(f.builder), "decision");
  await loop.poll();
  assert.deepEqual(f.merges, []);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.merges, [], "the reviewer approved, but the check still runs");
  f.check = { kind: "done", passed: true, output: "ok" };
  await loop.poll();
  assert.deepEqual(f.merges, [head1]);
  assert.deepEqual(openHolds(f), []);
});

test("a review that replaces one asking about its holds drops that question, even while GitHub fails the new review's first read", async (t) => {
  const f = fixture(t);
  f.files = dockerfile;
  const loop = await approved(f, null);
  assert.equal(openHolds(f).length, 1);
  assert.equal(f.registry.threads.attention(f.builder), "decision");
  const other = testPr({ repo: "ramtinJ95/nexus", number: 8, title: "Add the queue" });
  f.others.set(8, { ...f.snapshot, pr: { ...other }, detail: { ...f.snapshot.detail, head: head2 } });
  f.registry.prWatches.savePrWatch(f.builder, { links: [{ pr: f.pr, seen: [], failed: false }, { pr: other, seen: [], failed: false }], commentWakes: 0, pending: null, error: null });
  f.changes.set(head2, []);
  f.changes.get = () => { throw new Error("GitHub is down"); };
  await loop.start(f.builder, { pr: 8, land: null, replace: true });
  await loop.poll();
  assert.deepEqual(openHolds(f), [], "nothing asks to land the review that was given up");
  assert.notEqual(f.registry.threads.attention(f.builder), "decision");
});

test("holds known only later ask again: the reviewer's reserved case replaces the open question, and a Land answer on a held review is the Land press", async (t) => {
  const f = fixture(t);
  f.files = dockerfile;
  const loop = await reviewing(f, { land: "nLAPTOP" });
  const [first] = openHolds(f);
  const cli = { code: "reserved:cli-breaking" as const, text: `${personOnly}${reservedNames["cli-breaking"]}, by the reviewer's reading (it renames a flag).` };
  f.reply(f.review().reviewer, verdict(f.review(), { reserved: [{ case: "cli-breaking", why: "it renames a flag" }] }));
  await loop.poll();
  assert.deepEqual(f.merges, []);
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [cli.text, imageHold] });
  assert.equal(f.registry.questions.question(first!.id), null, "the question the person never answered is gone, so an answer to it finds nothing");
  const [second, ...more] = openHolds(f);
  assert.deepEqual(more, []);
  assert.deepEqual(second!.holds.holds, [cli, { code: "reserved-path:image-rebuild", text: imageHold }]);
  assert.match(second!.text, /^Land pull request #7, "Add the cache", at 111111111111, waiving breaking changes to the CLI's contract and pylon image rebuilds\?\n/);
  assert.equal(second!.reserved, "cli-breaking");

  loop.answerHolds(second!, "Land", "nLAPTOP" as TailnetNodeId);
  assert.equal(f.review().phase.kind, "checking", "as a Land press does");
  assert.deepEqual(f.review().waiver!.codes, ["reserved:cli-breaking", "reserved-path:image-rebuild"]);
  await loop.poll();
  assert.deepEqual(f.merges, [head1]);
});

test("a Land answer given before a hold appears does not cover it: the landing holds and asks the whole set again", async (t) => {
  const f = fixture(t);
  f.files = dockerfile;
  const loop = await reviewing(f);
  const [first] = openHolds(f);
  loop.answerHolds(first!, "Land", "nLAPTOP" as TailnetNodeId);
  f.reply(f.review().reviewer, verdict(f.review(), { reserved: [{ case: "irreversible", why: "it drops a table" }] }));
  await loop.poll();
  assert.deepEqual(f.merges, [], "a waiver of the set the person saw never lands a larger one");
  assert.equal(f.review().phase.kind, "needs-person");
  const [again] = openHolds(f);
  assert.deepEqual(again!.holds.holds.map((h) => h.code), ["reserved:irreversible", "reserved-path:image-rebuild"]);
  assert.match(again!.text, /waiving anything irreversible and pylon image rebuilds\?/);
});

test("a yolo project's review answers its own holds question with Land for whoever turned it on, and lands with the waiver naming the setting", async (t) => {
  const f = fixture(t, { autoReview: yolo });
  f.files = dockerfile;
  const loop = await autoReviewing(f);
  const [question, ...more] = holdQuestions(f);
  assert.deepEqual(more, []);
  assert.deepEqual({ option: question!.answer?.option, by: question!.answer?.by }, { option: "Land", by: "nLAPTOP" }, "answered in the pass that asked it");
  const { at, ...waiver } = f.review().waiver!;
  assert.deepEqual(waiver, { head: head1, holds: [imageHold], codes: ["reserved-path:image-rebuild"], by: "nLAPTOP", change: null, yolo: "nexus" });
  assert.equal(f.registry.threads.events("0", { kinds: ["review.waived"], thread: f.builder }).at(-1)?.payload.yolo, "nexus");
  assert.notEqual(f.registry.threads.attention(f.builder), "decision");
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.merges, [head1]);
});

test("a yolo project's waiver never covers what the policy lets no one waive: a failed check still stops the landing", async (t) => {
  const f = fixture(t, { autoReview: yolo });
  f.files = dockerfile;
  f.check = { kind: "done", passed: false, output: "boom" };
  const loop = await autoReviewing(f);
  assert.deepEqual(f.review().waiver?.yolo, "nexus");
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.merges, []);
  assert.equal(f.review().phase.kind, "fixing", "the failed check goes back to the builder, as it would without the waiver");
  assert.ok(f.review().waiver!.codes.every((code) => code === "reserved-path:image-rebuild"), "the waiver covers only the hold the person may waive");
});

test("a project switched from yolo to land answers no more holds questions, and the one it answered stays answered", async (t) => {
  const f = fixture(t, { autoReview: yolo });
  f.files = dockerfile;
  const loop = await autoReviewing(f);
  const [first] = holdQuestions(f);
  assert.equal(first!.answer?.option, "Land");
  f.registry.projects.editProject("nexus" as ProjectId, (p) => ({ ...p, autoReview: { mode: "land", enabledBy: "nLAPTOP" } }));
  f.reply(f.review().reviewer, verdict(f.review(), { reserved: [{ case: "cli-breaking", why: "it renames a flag" }] }));
  await loop.poll();
  assert.deepEqual(f.merges, []);
  const [open, ...more] = openHolds(f);
  assert.deepEqual(more, []);
  assert.deepEqual(open!.holds.holds.map((h) => h.code), ["reserved:cli-breaking", "reserved-path:image-rebuild"], "the new holds wait on the person");
  assert.equal(f.registry.questions.question(first!.id)?.answer?.option, "Land");
});

test("a landing a yolo setting answered at approval holds again once the project stops landing on its own", async (t) => {
  const f = fixture(t, { autoReview: yolo });
  const loop = await autoReviewing(f);
  f.reply(f.review().reviewer, verdict(f.review(), { reserved: [{ case: "cli-breaking", why: "it renames a flag" }] }));
  f.check = { kind: "running" };
  await loop.poll();
  assert.equal(f.review().waiver?.yolo, "nexus", "answered once the reviewer named the case");
  assert.deepEqual(f.review().land, { requestedBy: "nLAPTOP", fromProject: true }, "still the project's landing");
  f.registry.projects.editProject("nexus" as ProjectId, (p) => ({ ...p, autoReview: { mode: "review", enabledBy: "nLAPTOP" } }));
  f.check = { kind: "done", passed: true, output: "ok" };
  await loop.poll();
  await loop.poll();
  assert.deepEqual(f.merges, []);
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [
    "Project nexus no longer lands its builders' pull requests on its own, so this one is the person's to land.",
    `${personOnly}${reservedNames["cli-breaking"]}, by the reviewer's reading (it renames a flag).`,
  ] });
});

test("a yolo setting turned on by someone who is not a deployer answers nothing", async (t) => {
  const f = fixture(t, { autoReview: { mode: "yolo", enabledBy: "nPHONE" } });
  f.files = dockerfile;
  const loop = await autoReviewing(f);
  assert.equal(openHolds(f).length, 1);
  assert.equal(f.review().waiver, null);
});

test("Leave it waives nothing, and the review holds for the person without asking the same holds again", async (t) => {
  const f = fixture(t);
  f.files = dockerfile;
  const loop = await reviewing(f, { land: "nLAPTOP" });
  const [question] = openHolds(f);
  loop.answerHolds(question!, "Leave it", "nLAPTOP" as TailnetNodeId);
  assert.equal(f.review().waiver, null);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.merges, []);
  assert.deepEqual(shown(f.review().phase), { kind: "needs-person", reasons: [imageHold] });
  assert.deepEqual(openHolds(f), []);
  assert.deepEqual(holdQuestions(f).map((q) => q.answer?.option), ["Leave it"]);
});

test("a review held for the person before it asked about its holds asks on the next pass, and the land route's waiver answers that question", async (t) => {
  const f = fixture(t);
  f.files = dockerfile;
  await approved(f, "nLAPTOP");
  assert.equal(f.review().phase.kind, "needs-person");
  f.registry.questions.replaceQuestions(f.builder, "holds-", null);
  assert.deepEqual(holdQuestions(f), [], "as a review held before this change has no question");
  const restarted = f.loop();
  await restarted.poll();
  const [question] = openHolds(f);
  assert.deepEqual(question!.holds.holds.map((h) => h.text), [imageHold]);
  restarted.land(f.builder, "nLAPTOP", head1, [imageHold]);
  assert.deepEqual({ option: f.registry.questions.question(question!.id)!.answer?.option, by: f.registry.questions.question(question!.id)!.answer?.by }, { option: "Land", by: "nLAPTOP" });
  await restarted.poll();
  assert.deepEqual(f.merges, [head1]);
});

test("an answer to a question about holds at a head the review left waives nothing", async (t) => {
  const f = fixture(t);
  f.files = dockerfile;
  const loop = await reviewing(f);
  const [question] = openHolds(f);
  f.reply(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }));
  await loop.poll();
  pushed(f, head2);
  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Added a TTL." }]));
  await loop.poll();
  assert.equal(f.review().rounds.at(-1)!.head, head2);
  assert.throws(() => loop.answerHolds(question!, "Land", "nLAPTOP" as TailnetNodeId), { kind: "conflict", message: /moved on/ });
  assert.equal(f.review().waiver, null);
  assert.deepEqual(openHolds(f).map((q) => q.holds.head), [head2], "the new head asks for itself");
});

test("a review that cannot land, or ended, asks nothing, and a cancel drops its open question", async (t) => {
  const f = fixture(t, { workerBuilder: false, secrets: [{ name: "CLAUDE_CODE_OAUTH_TOKEN", hosts: ["api.anthropic.com"] }] as SecretGrant[] });
  f.files = dockerfile;
  await reviewing(f);
  assert.equal(f.review().reviewerKind, "worker");
  assert.deepEqual(openHolds(f), [], "no press lands what a Claude reviewer approves, so there is nothing to ask");

  const g = fixture(t);
  g.files = dockerfile;
  const gLoop = await reviewing(g);
  assert.equal(openHolds(g).length, 1);
  gLoop.cancel(g.builder, "nLAPTOP");
  assert.deepEqual(openHolds(g), []);
  assert.notEqual(g.registry.threads.attention(g.builder), "decision");
});

test("a waiver given while the reviewer reads carries to a rebase that keeps the change, without asking again", async (t) => {
  const f = fixture(t);
  f.files = migration(240);
  f.changes.set(head1, migration(240));
  f.changes.set(head2, migration(250));
  const loop = await reviewing(f, { land: "nLAPTOP" });
  const [question] = openHolds(f);
  assert.deepEqual(question!.holds.holds.map((h) => h.text), reservedHolds);
  loop.answerHolds(question!, "Land", "nLAPTOP" as TailnetNodeId);
  await loop.poll();
  assert.equal(f.review().waiver!.change?.kind, "known", "the change the person waived is read at once, as a landing reads it");
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  conflicting(f);
  await loop.poll();
  assert.equal(f.review().phase.kind, "fixing", "the conflict goes back to the builder");
  rebased(f);
  f.reply(f.builder, answers(f.review(), [{ id: "CONFLICT", action: "fixed", reason: "Rebased onto main." }]));
  await loop.poll();
  assert.deepEqual(f.merges, [head2]);
  assert.deepEqual(openHolds(f), []);
  assert.deepEqual(holdQuestions(f).map((q) => q.answer?.option), ["Land"], "the person was asked once");
});

test("an answer to a question asked against another base waives nothing, as a retarget at the same head is another change", async (t) => {
  const f = fixture(t);
  f.files = dockerfile;
  const loop = await approved(f, null);
  const [question] = openHolds(f);
  assert.equal(question!.holds.base, "main");
  const round = f.review().rounds.at(-1)!;
  f.registry.reviews.saveReview({ ...f.review(), rounds: [...f.review().rounds, { head: round.head, base: "release", verdict: null, check: null, answers: null }], phase: { kind: "reviewing" }, waiver: null });
  assert.throws(() => loop.answerHolds(question!, "Land", "nLAPTOP" as TailnetNodeId), { kind: "conflict", message: /moved on/ });
  assert.equal(f.review().waiver, null);
  assert.throws(() => loop.land(f.builder, "nLAPTOP", head1, [imageHold]), { kind: "conflict" });
});

test("a cancel while the loop reads the head's change leaves no question open", async (t) => {
  const f = fixture(t);
  f.files = dockerfile;
  const loop = f.loop();
  let cancelled = false;
  f.changes.has = (head: string) => {
    if (!cancelled) { cancelled = true; loop.cancel(f.builder, "nLAPTOP"); }
    return Map.prototype.has.call(f.changes, head);
  };
  await loop.start(f.builder, { land: null });
  await loop.poll();
  assert.ok(cancelled);
  assert.equal(f.review().phase.kind, "cancelled");
  assert.deepEqual(openHolds(f), [], "the step that read the change before the cancel asks nothing");
  assert.notEqual(f.registry.threads.attention(f.builder), "decision");
});

test("a Land answer to an early question lands a review the live check left with the person before its holds were recorded", async (t) => {
  const f = fixture(t);
  f.files = dockerfile;
  f.verifies = true;
  f.live = { kind: "running" };
  const loop = await approved(f, null);
  assert.equal(f.review().phase.kind, "verifying");
  f.tick(61 * 60_000);
  await loop.poll();
  assert.equal(f.review().phase.kind, "needs-person", "the live check gave no verdict");
  assert.equal(f.review().rounds.at(-1)!.heldAt, undefined, "its holds were never recorded");
  const [question] = openHolds(f);
  assert.deepEqual(question!.holds.holds.map((h) => h.text), [imageHold], "the early question is still the one to answer");
  loop.answerHolds(question!, "Land", "nLAPTOP" as TailnetNodeId);
  assert.deepEqual(f.review().waiver!.codes, ["reserved-path:image-rebuild"]);
  f.live = { kind: "done", passed: true, output: "fleet ok" };
  await loop.poll();
  await loop.poll();
  assert.deepEqual(f.merges, [head1], "the landing reads the holds from GitHub's files, and the waiver gets it past them");
});

test("a live check that failed after an early question leaves nothing to land, so the question goes", async (t) => {
  const f = fixture(t);
  f.files = dockerfile;
  f.verifies = true;
  f.live = { kind: "done", passed: false, output: "broken" };
  const loop = await reviewing(f, { land: null, rounds: 1 });
  assert.equal(openHolds(f).length, 1);
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  await loop.poll();
  assert.equal(f.review().phase.kind, "needs-person");
  assert.equal(landable(f.review()), false);
  assert.deepEqual(openHolds(f), []);
});

test("an early Land asks for the landing of the head it named only: a new head that changes the change stops at approval for the person", async (t) => {
  const f = fixture(t);
  f.files = dockerfile;
  const loop = await reviewing(f);
  const [question] = openHolds(f);
  loop.answerHolds(question!, "Land", "nLAPTOP" as TailnetNodeId);
  assert.deepEqual(f.review().land, { requestedBy: "nLAPTOP", head: head1, base: "main" }, "the request names the head and base the person saw");
  f.reply(f.review().reviewer, verdict(f.review(), { verdict: "changes", findings: [serious] }));
  await loop.poll();
  f.files = [{ path: "src/cache.ts", previous: null, patch: "@@ -0,0 +1 @@\n+export const ttl = 1;" }];
  pushed(f, head2);
  f.reply(f.builder, answers(f.review(), [{ id: "F1", action: "fixed", reason: "Added a TTL." }]));
  await loop.poll();
  assert.equal(f.review().rounds.at(-1)!.head, head2);
  assert.equal(f.review().land, null, "the press was for a change the new head no longer is");
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  await loop.poll();
  assert.deepEqual(f.merges, []);
  assert.deepEqual(f.review().phase, { kind: "approved" }, "as on main, the person lands what they have not seen");
});

test("an early Land on a review started with --land keeps its request, and one for a head carries with its waiver to a rebase that keeps the change", async (t) => {
  const g = fixture(t);
  g.files = dockerfile;
  const gLoop = await reviewing(g, { land: "nLAPTOP" });
  const [asked] = openHolds(g);
  gLoop.answerHolds(asked!, "Land", "nLAPTOP" as TailnetNodeId);
  assert.deepEqual(g.review().land, { requestedBy: "nLAPTOP" });

  const f = fixture(t);
  f.files = migration(240);
  f.changes.set(head1, migration(240));
  f.changes.set(head2, migration(250));
  const loop = await reviewing(f);
  const [question] = openHolds(f);
  loop.answerHolds(question!, "Land", "nLAPTOP" as TailnetNodeId);
  await loop.poll();
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  conflicting(f);
  await loop.poll();
  rebased(f);
  f.reply(f.builder, answers(f.review(), [{ id: "CONFLICT", action: "fixed", reason: "Rebased onto main." }]));
  await loop.poll();
  assert.deepEqual(f.merges, [head2], "the same change is the one the person saw");
});

test("the same holds in another order are the same question, so a Leave it is not asked again", async (t) => {
  const f = fixture(t);
  f.files = dockerfile;
  const loop = await reviewing(f, { land: "nLAPTOP" });
  f.reply(f.review().reviewer, verdict(f.review(), { reserved: [{ case: "cli-breaking", why: "it renames a flag" }] }));
  await loop.poll();
  const [question] = openHolds(f);
  loop.answerHolds(question!, "Leave it", "nLAPTOP" as TailnetNodeId);
  const phase = f.review().phase as Extract<Review["phase"], { kind: "needs-person" }>;
  f.registry.reviews.saveReview({ ...f.review(), phase: { ...phase, ...personPhase("policy", ...[...phase.holds].reverse()) } });
  await f.loop().poll();
  assert.deepEqual(openHolds(f), []);
});

test("a review saved settled while its question was open leaves no question open after the next pass", async (t) => {
  const f = fixture(t);
  f.files = dockerfile;
  const loop = await reviewing(f);
  assert.equal(openHolds(f).length, 1);
  f.registry.reviews.saveReview({ ...f.review(), merged, phase: { kind: "landed", commit: merged }, outbox: null });
  await loop.poll();
  assert.deepEqual(openHolds(f), []);
  assert.notEqual(f.registry.threads.attention(f.builder), "decision");
});

test("an early Land is for the base it was asked against too: a retarget at the same head stops at approval for the person", async (t) => {
  const f = fixture(t);
  f.files = dockerfile;
  const loop = await reviewing(f);
  const [question] = openHolds(f);
  loop.answerHolds(question!, "Land", "nLAPTOP" as TailnetNodeId);
  assert.deepEqual(f.review().land, { requestedBy: "nLAPTOP", head: head1, base: "main" });
  f.files = [{ path: "src/cache.ts", previous: null, patch: "@@ -0,0 +1 @@\n+export {};" }];
  f.snapshot = { ...f.snapshot, detail: { ...f.snapshot.detail, base: "release" } };
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  assert.deepEqual(f.review().rounds.map((r) => [r.head, r.base]), [[head1, "main"], [head1, "release"]], "the retarget gets a round of its own");
  assert.equal(f.review().land, null, "the press was for the change against main");
  f.reply(f.review().reviewer, verdict(f.review(), {}));
  await loop.poll();
  await loop.poll();
  assert.deepEqual(f.merges, []);
  assert.deepEqual(f.review().phase, { kind: "approved" });
});

test("the policy holds a landing the second reviewer has not approved, and reads its reserved cases", () => {
  const second = { kind: "worker", rule: "the project gives every pull request one", thread: "th-second" as ThreadId, model: "claude-opus-5-5", expect: "rv-1:s", asked: "", since: 1, nudges: 0, outbox: null } as const;
  const approval = { token: "t", verdict: "approve" as const, findings: [], reserved: [], notCheckedLive: "the cache under real traffic" };
  const round = (secondVerdict: Verdict | null) => ({ head: head1, base: "main", verdict: approval, secondVerdict, check: { passed: true, output: "ok" }, live: { kind: "absent" } as const, answers: null, heldAt: { base: "main", holds: [] } });
  const pr: PrSnapshot = { pr: testPr({ number: 7, head: head1, checks: "passing" }), detail: { head: head1, branch: "feature", base: "main", body: "Not checked live: the cache under real traffic.", mergeCommit: null }, failures: [], comments: [] };
  const held = (r: Review) => holdsAt(r, { pr }).map((h) => h.text);
  assert.deepEqual(held(testReview({ second, rounds: [round(null)] })), ["The second reviewer has not approved the latest commits."]);
  const { secondVerdict: _, ...lost } = round(null);
  assert.deepEqual(held(testReview({ second, rounds: [lost] })), ["The second reviewer has not approved the latest commits."], "a round that lost the verdict has no approval");
  assert.deepEqual(held(testReview({ second, rounds: [round(approval)] })), []);
  const reserved = { ...approval, reserved: [{ case: "auth" as const, why: "it loosens the probe's guard" }] };
  assert.deepEqual(headHolds({ review: testReview({ second, rounds: [round(reserved)] }), files: [], deploys: true }).map((h) => [h.code, h.text]),
    [["reserved:auth", `${personOnly}${reservedNames.auth}, by the second reviewer's reading (it loosens the probe's guard).`]]);
});

test("on a shared install a yolo project's holds question left from before is withdrawn unanswered, and nothing lands", async (t) => {
  const path = tempDb();
  const f = fixture(t, { path, autoReview: { mode: "yolo", enabledBy: "nPHONE" } });
  f.files = dockerfile;
  await f.loop().auto(f.registry.threads.thread(f.builder)!, f.pr);
  await f.loop().poll();
  const [question] = openHolds(f);
  assert.ok(question !== undefined && f.review().land !== null, "a solo install asked, and nPHONE, no deployer, left it open");
  f.registry.close();
  const g = fixture(t, { path, shared: true, autoReview: { mode: "yolo", enabledBy: "nLAPTOP" } });
  const loop = g.loop();
  await loop.poll();
  assert.equal(g.registry.questions.question(question.id), null, "withdrawn before the yolo answer could take it");
  assert.equal(g.review().waiver, null);
  g.reply(g.review().reviewer, verdict(g.review(), {}));
  await loop.poll();
  assert.deepEqual(g.review().phase, { kind: "approved", onGitHub: true });
  assert.deepEqual([g.merges, g.updates, openHolds(g)], [[], [], []]);
});
