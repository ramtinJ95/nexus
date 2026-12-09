import { test } from "node:test";
import assert from "node:assert/strict";
import type { ImageId, JobId, NodeName, ProjectId, PylonId, TailnetNodeId, ThreadId } from "../foundation/ids.ts";
import type { ReleaseReport } from "../protocol/deploy.ts";
import type { DiskFact } from "../protocol/observations.ts";
import { testCapacity } from "../test-support/kit.ts";
import { releasePins } from "../image/recipe.ts";
import { doctorReport, type DoctorFacts } from "./doctor.ts";
import { reviewerCaller, verifyCaller } from "./agent-protocol.ts";
import type { Check, Status } from "./doctor-model.ts";
import type { ImageFetch } from "./image-store.ts";
import type { NodeSummary } from "./wire.ts";
import type { HarnessDefinition } from "../protocol/harnesses.ts";

const now = Date.parse("2026-11-01T12:00:00Z");
const iso = (at: number) => new Date(at).toISOString();
const hour = 3_600_000;
const day = 24 * hour;
const commit = "c".repeat(40);
const older = "b".repeat(40);
const node = "rj-firebat" as NodeName;
const peer = "infra-testbench" as NodeName;
const none = { pylons: 0, cpus: 0, memoryGiB: 0 };
const pylonsDisk = { paths: ["/var/lib/nexus/pylons", "/var/lib/nexus"], totalGiB: 500, freeGiB: 300, pylons: true as const };
const controlDisk = { paths: ["/var/lib/nexus-control"], totalGiB: 100, freeGiB: 60 };
const current = "img-0123456789ab" as ImageId;
const pins = await releasePins();

function nodeOf(name: NodeName, over: Partial<NodeSummary> = {}): NodeSummary {
  return {
    name, tailnetHost: `${name}.example.ts.net`, tailnetNodeId: `n${name}` as TailnetNodeId, state: "online",
    capacity: testCapacity({ disks: [pylonsDisk, controlDisk] }), observedAt: iso(now - 30_000), overcommitted: false,
    pylons: { up: { pylons: 2, cpus: 4, memoryGiB: 8 }, paused: none, archived: none, crashed: none, orphaned: [], stuck: [] }, ...over,
  };
}
const report = (n: NodeName, role: ReleaseReport["role"], over: Partial<ReleaseReport> = {}): ReleaseReport =>
  ({ node: n, role, commit, target: commit, state: "healthy", reason: null, observedAt: now - 10_000, ...over });

const device = (name: NodeName, keyExpiry: string | null) => ({ id: `n${name}`, host: `${name}.example.ts.net`, ipv4: "100.64.0.1", keyExpiry });

function healthy(over: Partial<DoctorFacts> = {}): DoctorFacts {
  return {
    now,
    upSince: now - 3 * day,
    nodes: [nodeOf(node), nodeOf(peer)],
    release: { desired: { commit, requestedBy: "nLAPTOP", requestedAt: now - day }, nodes: [report(node, "control"), report(node, "probe"), report(peer, "probe")] },
    controlNode: node,
    loop: { slowest: { overMs: 60_000, p99Ms: 3, maxMs: 40, busy: 0.05 }, minutes: 5 },
    backup: { ranAt: iso(now - 3 * hour), succeeded: true, newest: { name: "2026-11-01T09-00-00Z", verified: true, createdAt: iso(now - 3 * hour) } },
    login: { provider: "openai", modelId: "gpt-6-astra", credential: "oauth", offered: ["gpt-6-astra", "gpt-6-mini"], refresh: { ok: true } },
    tokenProjects: [],
    certificate: { kind: "served", hostname: "rj-firebat.example.ts.net", validTo: iso(now + 60 * day), forHostname: true },
    github: { kind: "accepted", expiresAt: iso(now + 90 * day) },
    tailnet: [device(node, iso(now + 120 * day)), device(peer, null)],
    keptArchives: [],
    unreviewed: [],
    image: { current, holders: [node, peer], fetches: [] },
    pins: { release: pins, overrides: {} },
    claudeModels: { file: "/etc/nexus/claude-managed-settings.json", recipe: current },
    harnesses: {},
    ...over,
  };
}

function check(facts: DoctorFacts, where: NodeName | null, name: Check["name"]): Check {
  const found = doctorReport(facts).checks.find((c) => c.node === where && c.name === name);
  assert.ok(found !== undefined, `${where ?? "control plane"} has a ${name} check`);
  return found;
}
function expect(facts: DoctorFacts, where: NodeName | null, name: Check["name"], status: Status, text: RegExp) {
  const found = check(facts, where, name);
  assert.equal(found.status, status, `${where ?? "control plane"} ${name}: ${found.text}`);
  assert.match(found.text, text);
  assert.doesNotMatch(found.text, /\n/, "one line");
}

test("a healthy install passes every check, the control plane's first and then each node's, and the report is ok", () => {
  const r = doctorReport(healthy());
  assert.equal(r.at, iso(now));
  assert.equal(r.status, "ok");
  assert.deepEqual(r.checks.map((c) => [c.node, c.name, c.status]), [
    [null, "release", "ok"], [null, "event-loop", "ok"], [null, "backup", "ok"], [null, "login", "ok"], [null, "github-token", "ok"], [null, "certificate", "ok"], [null, "archived-disks", "ok"], [null, "unreviewed-prs", "ok"], [null, "image-pins", "ok"], [null, "claude-models", "ok"], [null, "harnesses", "ok"],
    [node, "online", "ok"], [node, "release", "ok"], [node, "disk", "ok"], [node, "pylons", "ok"], [node, "tailnet-key", "ok"], [node, "image", "ok"],
    [peer, "online", "ok"], [peer, "release", "ok"], [peer, "disk", "ok"], [peer, "pylons", "ok"], [peer, "tailnet-key", "ok"], [peer, "image", "ok"],
  ]);
});

test("the event loop's check says how late the control plane ran in its slowest minute, warns from half a second and fails from 2 seconds", () => {
  const loop = (p99Ms: number, maxMs: number, busy: number, minutes = 5, overMs = 60_000) => healthy({ loop: { slowest: { overMs, p99Ms, maxMs, busy }, minutes } });
  expect(loop(3, 40, 0.05), null, "event-loop", "ok", /^in the slowest of its last 5 minutes the control plane ran what was due 3 ms late at the 99th percentile, 40 ms at worst, and was at work 5 % of the time$/);
  expect(loop(499, 3_000, 0.2, 1), null, "event-loop", "ok", /^in its last minute the control plane ran what was due 499 ms late at the 99th percentile, 3\.0 s at worst/);
  expect(loop(0, 0, 0, 0, 12_400), null, "event-loop", "ok", /^in the 12 s since it started the control plane ran what was due 0 ms late/);
  // The evening of 2026-11-14, hours before the control plane stopped answering.
  expect(loop(1_500, 1_600, 0.3), null, "event-loop", "warn", /ran what was due 1\.5 s late at the 99th percentile, 1\.6 s at worst, and was at work 30 % of the time\. Every request and every probe's event waits that long\. A loop at work most of that time is held by its own work, which a restart helps only until it returns\. One at work little of it was more likely stopped, or its machine suspended or short of CPU\. journalctl -u nexus-control on its machine shows what it logged$/);
  expect(loop(500, 500, 0.1), null, "event-loop", "warn", /500 ms late/);
  // A machine suspended for nearly the whole minute: late, and at work none of it.
  expect(loop(59_180, 59_180, 0), null, "event-loop", "fail", /59\.2 s late at the 99th percentile, 59\.2 s at worst, and was at work 0 % of the time\. Every request/);
  // And the night that followed.
  expect(loop(2_000, 5_800, 1), null, "event-loop", "fail", /2\.0 s late at the 99th percentile, 5\.8 s at worst, and was at work 100 % of the time\. Every request/);
});

test("the report is as bad as its worst check", () => {
  assert.equal(doctorReport(healthy({ nodes: [nodeOf(node, { overcommitted: true })] })).status, "warn");
  assert.equal(doctorReport(healthy({ nodes: [nodeOf(node, { overcommitted: true }), nodeOf(peer, { state: "offline" })] })).status, "fail");
});

test("a node is ok online and observed lately, warns when its link is up but its snapshots stopped, and fails offline or never observed", () => {
  expect(healthy(), peer, "online", "ok", /online/);
  expect(healthy({ nodes: [nodeOf(peer, { observedAt: iso(now - 12 * 60_000) })] }), peer, "online", "warn", /last observed 12 min ago.*journalctl -u nexus-probe/);
  expect(healthy({ nodes: [nodeOf(peer, { state: "offline", observedAt: iso(now - 3 * hour) })] }), peer, "online", "fail", /offline, last observed 3 h ago.*nexus-probe/);
  expect(healthy({ nodes: [nodeOf(peer, { state: "offline", observedAt: null, capacity: null, pylons: null })] }), peer, "online", "fail", /never observed/);
});

test("each role is ok on the desired release and healthy, warns while it deploys or its deployer stopped reporting, and fails once it failed or rolled back", () => {
  const releaseOf = (...nodes: ReleaseReport[]) => ({ desired: { commit, requestedBy: "nLAPTOP", requestedAt: 0 }, nodes });
  expect(healthy(), null, "release", "ok", /control on rj-firebat runs the desired cccccccccccc and is healthy/);
  expect(healthy({ release: releaseOf(report(node, "control"), report(node, "probe"), report(peer, "probe", { state: "installing", commit: older })) }), peer, "release", "warn", /probe on infra-testbench runs bbbbbbbbbbbb and is installing toward cccccccccccc/);
  expect(healthy({ release: releaseOf(report(node, "control"), report(node, "probe"), report(peer, "probe", { state: "pending", reason: "deployer report is stale" })) }), peer, "release", "warn", /pending.*deployer report is stale.*nexus-deployer\.timer on infra-testbench/);
  expect(healthy({ release: releaseOf(report(node, "control"), report(node, "probe"), report(peer, "probe", { commit: older })) }), peer, "release", "warn", /runs bbbbbbbbbbbb and is healthy toward cccccccccccc/);
  expect(healthy({ release: releaseOf(report(node, "control", { state: "failed", commit: older, reason: "health check timed out" }), report(node, "probe"), report(peer, "probe")) }), null, "release", "fail", /control on rj-firebat failed toward cccccccccccc: health check timed out\. journalctl -u nexus-deployer on rj-firebat/);
  expect(healthy({ release: releaseOf(report(node, "control"), report(node, "probe", { state: "rolled-back", commit: older }), report(peer, "probe")) }), node, "release", "fail", /rolled-back/);
  expect(healthy({ release: { desired: null, nodes: [report(node, "control", { state: "pending", reason: "no deployer report", commit: null, target: null })] } }), null, "release", "ok", /no release is desired/);
  expect(healthy({ controlNode: null }), null, "release", "warn", /no node is the control plane's/);
});

test("a node's filesystems are ok with room, warn when one is low, and fail when the pylons' one is under the reserve every start keeps", () => {
  const with_ = (disks: DiskFact[]) => healthy({ nodes: [nodeOf(peer, { capacity: testCapacity({ disks }) })] });
  expect(healthy(), peer, "disk", "ok", /2 filesystems, none under 10% or 20 GiB free/);
  expect(with_([pylonsDisk, { ...controlDisk, freeGiB: 8 }]), peer, "disk", "warn", /8\.0 of 100\.0 GiB free at \/var\/lib\/nexus-control, low\. Free space/);
  expect(with_([{ ...pylonsDisk, freeGiB: 40 }, controlDisk]), peer, "disk", "warn", /40\.0 of 500\.0 GiB free.*low/);
  expect(with_([{ ...pylonsDisk, freeGiB: 20 }, controlDisk]), peer, "disk", "fail", /20\.0 of 500\.0 GiB free.*under the 25\.0 GiB it keeps free, so it refuses every start and wake/);
  expect(with_([pylonsDisk, { ...controlDisk, freeGiB: 2 }]), peer, "disk", "warn", /2\.0 of 100\.0 GiB free at \/var\/lib\/nexus-control, low/);
  expect(healthy({ nodes: [nodeOf(peer, { capacity: testCapacity() })] }), peer, "disk", "warn", /older than the filesystems it reports/);
});

test("a node's pylons are ok when none crashed or is orphaned, and warn for each crashed or orphaned pylon and an overcommitted node", () => {
  const pylons = nodeOf(peer).pylons!;
  expect(healthy(), peer, "pylons", "ok", /2 up, 0 paused, none stuck, crashed or orphaned/);
  const stuck = [
    { pylonId: "pylon-th-boot" as PylonId, thread: "th-boot", doing: "booting" as const, since: iso(now - 3 * hour), deleteAskedAt: null, cpus: 2, memoryGiB: 4 },
    { pylonId: "pylon-th-gone" as PylonId, thread: "th-gone", doing: "deleting" as const, since: iso(now - 17 * hour), deleteAskedAt: iso(now - 17 * hour), cpus: 0, memoryGiB: 0 },
    { pylonId: "pylon-th-hung" as PylonId, thread: "th-hung", doing: "booting" as const, since: iso(now - 23 * hour), deleteAskedAt: iso(now - 16 * hour), cpus: 2, memoryGiB: 4 },
  ];
  expect(healthy({ nodes: [nodeOf(peer, { pylons: { ...pylons, stuck } })] }), peer, "pylons", "warn",
    /^3 stuck: pylon-th-boot of th-boot booting for 3 h, holding 2 CPUs and 4 GiB; pylon-th-gone of th-gone deleting for 17 h; pylon-th-hung of th-hung booting for 23 h, its delete asked 16 h ago, holding 2 CPUs and 4 GiB\. A boot or a delete that stays stuck needs its node/);
  expect(healthy({ nodes: [nodeOf(peer, { pylons: { ...pylons, crashed: { pylons: 2, cpus: 0, memoryGiB: 0 } } })] }), peer, "pylons", "warn", /2 crashed pylons/);
  expect(healthy({ nodes: [nodeOf(peer, { pylons: { ...pylons, orphaned: ["pylon-gone" as PylonId] } })] }), peer, "pylons", "warn", /1 orphaned \(pylon-gone\)/);
  expect(healthy({ nodes: [nodeOf(peer, { overcommitted: true })] }), peer, "pylons", "warn", /overcommitted/);
});

test("the backup is ok while the newest is verified and under 26 hours old, warns when the last run failed, and fails when it is missing, unverified or old", () => {
  const ran = iso(now - hour);
  expect(healthy(), null, "backup", "ok", /the newest backup, 2026-11-01T09-00-00Z, is 3 h old and verified/);
  expect(healthy({ backup: { ranAt: ran, succeeded: false, newest: { name: "2026-11-01T09-00-00Z", verified: true, createdAt: iso(now - 3 * hour) } } }), null, "backup", "warn", /the run at .* failed, so the newest backup is 2026-11-01T09-00-00Z, 3 h old\. .*journalctl -u nexus-backup/);
  expect(healthy({ backup: { ranAt: ran, succeeded: true, newest: { name: "2026-11-01T05-00-00Z", verified: true, createdAt: iso(now - 7 * hour) } } }), null, "backup", "ok", /is 7 h old and verified/);
  expect(healthy({ backup: { ranAt: ran, succeeded: true, newest: { name: "2026-11-01T04-00-00Z", verified: true, createdAt: iso(now - 8 * hour) } } }), null, "backup", "fail", /is 8 h old\. /);
  expect(healthy({ backup: { ranAt: ran, succeeded: false, newest: { name: "2026-10-30T09-00-00Z", verified: true, createdAt: iso(now - 3 * day) } } }), null, "backup", "fail", /is 3 days old, and the run at .* failed/);
  expect(healthy({ backup: { ranAt: ran, succeeded: false, newest: { name: "2026-11-01T09-00-00Z", verified: false, createdAt: null } } }), null, "backup", "fail", /does not verify\. .*backup\.ts check says why/);
  expect(healthy({ backup: { ranAt: ran, succeeded: false, newest: null } }), null, "backup", "fail", /no complete backup exists/);
  expect(healthy({ backup: "missing" }), null, "backup", "fail", /no backup run is recorded in the 3 days this control plane has run.*nexus-backup\.timer is enabled/);
  expect(healthy({ backup: { unreadable: "EACCES: permission denied" } }), null, "backup", "fail", /unreadable: EACCES/);
});

test("archived disks are ok kept for a fresh backup, warn while one waits for its usage to be read, and fail after 3 failed reads in a row, once one is unread 48 hours after its archive, or once the oldest read waits on a backup over 7 hours", () => {
  const archived = (id: string, over: Partial<DoctorFacts["keptArchives"][number]> = {}): DoctorFacts["keptArchives"][number] => ({
    id: id as ThreadId, title: `thread ${id}`, status: "archived", agentTurnRunning: false, lastAgentActivityAt: 0, lastHumanActivityAt: 0, archivedAt: now - 25 * hour, startedBy: "nLAPTOP", ...over,
  });
  const failure = (count: number, reason = "its pylon did not boot within 10 minutes") => ({ settleFailure: { reason, at: now - hour, count } });
  const keptArchives = (...threads: DoctorFacts["keptArchives"]) => healthy({ keptArchives: threads });
  expect(keptArchives(), null, "archived-disks", "ok", /^no archived disk is kept past its hold$/);
  expect(keptArchives(archived("th-young", { archivedAt: now - 23 * hour })), null, "archived-disks", "ok", /no archived disk is kept/);
  expect(keptArchives(archived("th-gone", { usageSettledAt: now - 2 * hour, backedUpAt: now - hour })), null, "archived-disks", "ok", /no archived disk is kept/);
  expect(keptArchives(archived("th-read", { usageSettledAt: now - 2 * hour, backedUpAt: now - 3 * hour })), null, "archived-disks", "ok", /^1 archived disk waits past its hold for the next backup, and then goes$/);
  expect(keptArchives(archived("th-unread")), null, "archived-disks", "warn", /^th-unread \(thread th-unread\) is kept past its 24 h hold, as its token usage is not read to its end yet\. Each is read once its pylon paused/);
  expect(keptArchives(archived("th-person", { archivedAt: now - 2 * hour })), null, "archived-disks", "ok", /^no archived disk is kept past its hold$/);
  expect(keptArchives(archived("th-review", { archivedAt: now - 2 * hour, startedBy: reviewerCaller })), null, "archived-disks", "warn", /^th-review \(thread th-review\) is kept past its 1 h hold, as its token usage is not read to its end yet\./);
  expect(keptArchives(archived("th-a", failure(2)), archived("th-b")), null, "archived-disks", "warn", /^2 archived disks wait past their holds for the token usage on them to be read to its end, 1 after a failed read, the last because its pylon did not boot/);
  expect(keptArchives(archived("th-a", failure(3, "its pylon failed: gave up after 5 failed attempts")), archived("th-b", failure(1))), null, "archived-disks", "fail",
    /^reading the token usage on the disk of th-a \(thread th-a\) failed 3 or more times in a row, the last because its pylon failed: gave up after 5 failed attempts, so it is kept\. nexus show says why, and nexus delete deletes a thread with its disk and the usage on it unread$/);
  expect(keptArchives(archived("th-read", { usageSettledAt: now - 7 * hour })), null, "archived-disks", "ok", /^1 archived disk waits past its hold for the next backup/);
  expect(keptArchives(archived("th-read", { usageSettledAt: now - 8 * hour })), null, "archived-disks", "fail",
    /^1 archived disk waits past its hold for a backup that begins after the token usage on it was read, the oldest read 8 h ago\. The backup check says why.*nexus-backup/);
  expect(keptArchives(archived("th-read", { usageSettledAt: now - 27 * hour, backedUpAt: now - 28 * hour })), null, "archived-disks", "fail", /the oldest read 27 h ago/);
  expect(keptArchives(archived("th-unreadable", { archivedAt: now - 72 * hour, usageUnread: "its pylon failed: gave up after 5 failed attempts" })), null, "archived-disks", "ok", /^no archived disk is kept past its hold$/);
  expect(keptArchives(archived("th-full", { archivedAt: now - 47 * hour, settleWaiting: "infra-testbench would have 2 GiB of memory left" })), null, "archived-disks", "warn", /Its next read waits, as infra-testbench would have 2 GiB/);
  expect(keptArchives(archived("th-full", { archivedAt: now - 48 * hour, settleWaiting: "infra-testbench would have 2 GiB of memory left" })), null, "archived-disks", "fail",
    /^th-full \(thread th-full\) is still unread 2 days after its archive, so its disk is kept, the first as .*Its next read waits, as infra-testbench would have 2 GiB of memory left\. Bring its node online or free room there, or delete the thread with its disk and its unread usage$/);
  expect(keptArchives(archived("th-verify", { archivedAt: now - 3 * hour, startedBy: verifyCaller })), null, "archived-disks", "warn", /^th-verify \(thread th-verify\) is kept past its 1 h hold/);
  expect(keptArchives(archived("th-verify", { archivedAt: now - 47 * hour, startedBy: verifyCaller })), null, "archived-disks", "warn", /^th-verify \(thread th-verify\) is kept past its 1 h hold/);
  expect(keptArchives(archived("th-verify", { archivedAt: now - 48 * hour, startedBy: verifyCaller })), null, "archived-disks", "fail", /^th-verify \(thread th-verify\) is still unread 2 days after its archive/);
});

test("the harness's login is ok signed in and offering its model, and fails without the provider, refusing to refresh, or not offering the model", () => {
  const login = healthy().login;
  expect(healthy(), null, "login", "ok", /signed in to openai with ChatGPT, which offers gpt-6-astra/);
  expect(healthy({ login: { ...login, credential: "api_key" } }), null, "login", "ok", /an API key for openai, which Nexus cannot check without calling a model/);
  expect(healthy({ login: { ...login, provider: "anthropic", credential: null, offered: null } }), null, "login", "fail", /provider anthropic, which the harness does not have/);
  // With no login at all the Nexus agent is off, which a healthy install with a Claude credential only may be.
  expect(healthy({ login: { ...login, credential: null, offered: [] } }), null, "login", "ok",
    /^the harness has no openai login, so the Nexus agent is off: a Nexus agent thread, a planning thread and a failure judgment are refused, and so are pi and Codex sessions, which sign in with its ChatGPT token\. Stop the control plane and sign it in with node src\/control\/login\.ts as nexus-control to turn them on$/);
  assert.equal(doctorReport(healthy({ login: { ...login, credential: null, offered: [] } })).status, "ok");
  expect(healthy({ login: { ...login, refresh: { ok: false, code: "oauth" } } }), null, "login", "fail", /no longer resolves, with pi-ai's oauth error\. Stop the control plane and sign it in/);
  expect(healthy({ login: { ...login, offered: ["gpt-6-mini"] } }), null, "login", "fail", /does not offer harness\.model gpt-6-astra\. Name one of gpt-6-mini/);
  // A dead sign-in stops more than the reviews: the probes get no token, so the pylons granted it stop booting.
  const granted = { tokenProjects: ["first-game", "nexus"] as ProjectId[] };
  const stopsBoots = /sign it in with node src\/control\/login\.ts as nexus-control\. Pylons of first-game, nexus reach OpenAI with its token, so none of them boots or wakes on a node whose probe has restarted since, which `nexus show` says of each thread it holds$/;
  expect(healthy({ ...granted, login: { ...login, refresh: { ok: false, code: "oauth" } } }), null, "login", "fail", stopsBoots);
  expect(healthy({ ...granted, login: { ...login, credential: null, offered: [] } }), null, "login", "warn", /to turn them on\. Pylons of first-game, nexus reach OpenAI with its token, so none of them boots/);
  expect(healthy(granted), null, "login", "ok", /^signed in to openai with ChatGPT, which offers gpt-6-astra$/);
  expect(healthy({ ...granted, login: { ...login, provider: "anthropic", credential: null, offered: ["claude"] } }), null, "login", "fail", /as nexus-control$/);
});

test("the dashboard's certificate is ok with weeks left or without https, warns under 6 days, and fails under 2, expired, for another name, or unreachable", () => {
  const served = (left: number, forHostname = true) => healthy({ certificate: { kind: "served", hostname: "rj-firebat.example.ts.net", validTo: iso(now + left), forHostname } });
  expect(healthy(), null, "certificate", "ok", /valid for 60 days/);
  expect(healthy({ certificate: { kind: "none" } }), null, "certificate", "ok", /sets no https/);
  expect(served(5 * day), null, "certificate", "warn", /expires in 5 days, so its renewal is failing/);
  expect(served(30 * hour), null, "certificate", "fail", /expires in 30 h/);
  expect(served(-hour), null, "certificate", "fail", /expired at/);
  expect(served(60 * day, false), null, "certificate", "fail", /is not for rj-firebat\.example\.ts\.net/);
  expect(healthy({ certificate: { kind: "unreachable", hostname: "rj-firebat.example.ts.net", error: "connect ECONNREFUSED" } }), null, "certificate", "fail", /does not answer: connect ECONNREFUSED/);
});

test("a role still rolling out toward a release requested under 30 minutes ago is ok, and warns once the rollout overstays that, while a failure fails at once", () => {
  const rollout = (minutesAgo: number, control: Partial<ReleaseReport>) => healthy({ release: { desired: { commit, requestedBy: "nLAPTOP", requestedAt: now - minutesAgo * 60_000 }, nodes: [report(node, "control", control), report(node, "probe", { state: "waiting-for-control", commit: older }), report(peer, "probe", { state: "pending", reason: "deployer report is stale" })] } });
  expect(rollout(12, { state: "waiting-for-idle", commit: older }), null, "release", "ok", /control on rj-firebat is waiting-for-idle toward cccccccccccc, requested 12 min ago, which a rollout may take up to 30 min/);
  expect(rollout(12, { state: "installing", commit: older }), node, "release", "ok", /probe on rj-firebat is waiting-for-control/);
  expect(rollout(12, { state: "installing", commit: older }), peer, "release", "ok", /is pending toward/);
  expect(rollout(31, { state: "installing", commit: older }), null, "release", "warn", /is installing toward cccccccccccc/);
  expect(rollout(31, { state: "installing", commit: older }), peer, "release", "warn", /deployer report is stale/);
  expect(rollout(2, { state: "failed", commit: older, reason: "build failed" }), null, "release", "fail", /failed toward cccccccccccc: build failed/);
});

test("a missing backup status only warns while this control plane has run under 7 hours, since the unit records a run from this release on", () => {
  expect(healthy({ backup: "missing", upSince: now - 10 * 60_000 }), null, "backup", "warn", /no backup run is recorded yet.*its next run, which comes every 6 h, records one/);
  expect(healthy({ backup: "missing", upSince: now - 6 * hour }), null, "backup", "warn", /recorded yet/);
  expect(healthy({ backup: "missing", upSince: now - 8 * hour }), null, "backup", "fail", /no backup run is recorded in the 8 h this control plane has run/);
});

test("a login that could not be read fails the login check with the error's code", () => {
  expect(healthy({ login: { unreadable: "EACCES" } }), null, "login", "fail", /could not be read, with a EACCES error/);
});

test("the control plane's GitHub token is ok with weeks left or no expiry, warns under 14 days or unread, and fails expired or refused, naming the pylons' copy it does not read", () => {
  const expiring = (left: number) => healthy({ github: { kind: "accepted", expiresAt: iso(now + left) } });
  const copy = /each node's GH_TOKEN in \/etc\/nexus\/secrets\.env, which the pylons get, is another copy this check does not read/i;
  expect(healthy(), null, "github-token", "ok", /valid for 90 days/);
  expect(healthy(), null, "github-token", "ok", copy);
  expect(expiring(14 * day), null, "github-token", "ok", /valid for 14 days/);
  expect(healthy({ github: { kind: "accepted", expiresAt: null } }), null, "github-token", "ok", /no expiry/);
  expect(healthy({ github: { kind: "accepted", expiresAt: null, source: "app" } }), null, "github-token", "ok", /GitHub App installation token is valid and renews automatically/);
  expect(healthy({ github: { kind: "refused", source: "app" } }), null, "github-token", "fail", /GitHub App credentials.*github\.privateKeyFile/);
  expect(healthy({ github: { kind: "unread", error: "HTTP-503", source: "app" } }), null, "github-token", "warn", /GitHub App installation token, with a HTTP-503 error/);
  expect(healthy({ github: { kind: "none" } }), null, "github-token", "ok", /names no github\.tokenFile, so the PR watch, the review loop and landings are off/);
  expect(expiring(13 * day), null, "github-token", "warn", /expires in 13 days, at 2026-11-14T12:00:00\.000Z.*Install a new token in github\.tokenFile/);
  expect(expiring(13 * day), null, "github-token", "warn", copy);
  expect(expiring(5 * hour), null, "github-token", "warn", /expires in 5 h/);
  expect(healthy({ github: { kind: "unread", error: "TimeoutError" } }), null, "github-token", "warn", /no answer .* TimeoutError error, so its expiry is unknown/);
  expect(expiring(0), null, "github-token", "fail", /expired at 2026-11-01T12:00:00\.000Z, so the PR watch, the review loop and landings fail/);
  expect(healthy({ github: { kind: "refused" } }), null, "github-token", "fail", /GitHub refuses the control plane's token/);
  expect(healthy({ github: { kind: "refused" } }), null, "github-token", "fail", copy);
});

test("each node's tailnet key is ok with weeks left or expiry off, warns under 14 days or when tailscaled's status does not tell, and fails expired", () => {
  const keys = (control: string | null, other: string | null) => healthy({ tailnet: [device(node, control), device(peer, other)] });
  expect(healthy(), node, "tailnet-key", "ok", /^its tailnet key is valid for 120 days$/);
  expect(healthy(), peer, "tailnet-key", "ok", /^key expiry is off for it in the tailnet$/);
  expect(keys(iso(now + 14 * day), null), node, "tailnet-key", "ok", /valid for 14 days/);
  expect(keys(null, iso(now + 3 * day)), peer, "tailnet-key", "warn", /expires in 3 days, at 2026-11-04T12:00:00\.000Z, and then it drops off the tailnet\. Turn off key expiry/);
  expect(keys(null, iso(now + 3 * day)), peer, "tailnet-key", "warn", /^(?!.*the API)/);
  expect(keys(null, iso(now + 3 * day)), node, "tailnet-key", "ok", /off/);
  expect(keys(iso(now + 10 * day), null), node, "tailnet-key", "warn", /expires in 10 days.*drops off the tailnet, which takes the API, the dashboard, the CLI and every alert with it/);
  expect(keys(null, iso(now - hour)), peer, "tailnet-key", "fail", /expired at 2026-11-01T11:00:00\.000Z, so it is off the tailnet\. .*tailscale up --force-reauth/);
  expect(healthy({ tailnet: [device(node, null)] }), peer, "tailnet-key", "warn", /does not list tailnet node ninfra-testbench, so its key expiry is unknown\. Check that infra-testbench\.example\.ts\.net is in the tailnet/);
  expect(healthy({ tailnet: { unreadable: "ECONNREFUSED" } }), node, "tailnet-key", "warn", /status .* could not be read, with a ECONNREFUSED error/);
});

test("a node's image check is ok while it holds the current image or none is current, and warns while it is online and lacks it, saying what the control plane does about it", () => {
  const lacking = (fetches: ImageFetch[], holders = [node]) => healthy({ image: { current, holders, fetches } });
  const fetch = (over: Partial<ImageFetch>): ImageFetch => ({ node: peer, image: current, state: "waiting", job: null, failures: 0, failedAt: null, reason: null, ...over });
  const reason = "backend: the copy hashes to 0000, so it was thrown away\ntar: short read";
  const lacks = `^lacks the current image ${current}, so auto placement passes over it\\. `;
  expect(healthy(), peer, "image", "ok", new RegExp(`^holds the current image ${current}$`));
  expect(healthy({ image: { current: null, holders: [], fetches: [] } }), peer, "image", "ok", /^no image is current$/);
  for (const offline of [nodeOf(peer, { state: "offline" }), nodeOf(peer, { state: "offline", observedAt: null })]) {
    expect(healthy({ nodes: [nodeOf(node), offline], image: { current, holders: [node], fetches: [] } }), peer, "image", "ok", /^offline, which the online check reports, and the control plane sends it the current image img-0123456789ab once it is back online$/);
  }
  expect(lacking([]), peer, "image", "warn", new RegExp(`${lacks}The control plane sends it a fetch-artifact job on its next pass$`));
  expect(lacking([fetch({ state: "running", job: { id: "j-1" as JobId, notAfter: iso(now) } })]), peer, "image", "warn", new RegExp(`${lacks}A fetch-artifact job copies it there now$`));
  expect(lacking([fetch({ failures: 2, failedAt: now, reason })]), peer, "image", "warn", new RegExp(`${lacks}The last of 2 fetches of it failed with backend: the copy hashes to 0000, so it was thrown away, and another is sent after the backoff$`));
  expect(lacking([fetch({ reason: "no other online node holds it" })], []), peer, "image", "warn", new RegExp(`${lacks}No other online node holds it to copy it from$`));
  expect(healthy({ nodes: [nodeOf(node, { state: "offline" }), nodeOf(peer)], image: { current, holders: [node], fetches: [fetch({ failures: 1, reason: "no other online node holds it" })] } }), peer, "image", "warn", /No other online node holds it to copy it from$/);
  expect(lacking([fetch({ state: "failed", failures: 3, failedAt: now, reason })]), peer, "image", "warn", new RegExp(`${lacks}3 fetches of it in a row failed, the last with backend: the copy hashes to 0000, so it was thrown away\\. nexus image rollout ${current} tries again$`));
  expect(lacking([fetch({ state: "failed", failures: 1, failedAt: now, reason: "sha256 is not 64 hex digits" })]), peer, "image", "warn", new RegExp(`${lacks}Its probe refused the fetch of it as invalid: sha256 is not 64 hex digits\\. nexus image rollout ${current} tries again$`));
  expect(lacking([fetch({ image: "img-000000000001" as ImageId, state: "failed", failures: 3, reason })]), peer, "image", "warn", /The control plane sends it a fetch-artifact job on its next pass$/);
});

test("the claude-models check warns while the current image was built from another recipe than the one that holds the managed settings a start refuses by", () => {
  const file = "/etc/nexus/claude-managed-settings.json";
  const other = "img-000000000002" as ImageId;
  expect(healthy(), null, "claude-models", "ok", new RegExp(`^the current image ${current} was built from this control plane's recipe, so its Claude Code denies the models ${file} denies`));
  expect(healthy({ claudeModels: { file, recipe: other } }), null, "claude-models", "warn", new RegExp(`^the current image ${current} was not built from this control plane's recipe, ${other}, .* nexus image build, then nexus image rollout, makes them one$`));
  expect(healthy({ claudeModels: { file, recipe: { unreadable: "ENOENT" } } }), null, "claude-models", "warn", /^the image recipe could not be read \(ENOENT\)/);
  expect(healthy({ image: { current: null, holders: [], fetches: [] }, claudeModels: { file, recipe: other } }), null, "claude-models", "ok", /^no image is current, and the next build installs/);
});

test("the harnesses check lists the hosts each definition adds to egress, and names one the current image may not hold", () => {
  const base: HarnessDefinition = { label: "Tool", menu: { text: "New Tool", place: 9 }, activity: "herdr", signIn: null, session: { command: "tool", flags: [], oneTerminal: false, prompt: false }, setup: { files: [] }, shared: false, install: { kind: "none" } };
  const keyed = { ...base, signIn: { grants: [{ name: "TOOL_KEY", hosts: ["api.tool.example", "auth.tool.example"] }], held: false } };
  const npm = { ...base, install: { kind: "npm" as const, package: "@example/tool", version: "1.2.3", sha256: "a".repeat(64) } };
  const recipe = "img-fedcba987654" as ImageId;
  const built = (image: ImageId | { unreadable: string }) => ({ claudeModels: { file: "/etc/nexus/claude-managed-settings.json", recipe: image } });
  expect(healthy(), null, "harnesses", "ok", /^control\.json defines no harnesses/);
  expect(healthy({ ...built(recipe), harnesses: { repl: base, tool: keyed } }), null, "harnesses", "ok",
    /^control\.json defines repl, tool\. repl signs in nowhere; tool's key adds api\.tool\.example, auth\.tool\.example to egress wherever it is granted$/);
  expect(healthy({ harnesses: { tool: npm } }), null, "harnesses", "ok", /^control\.json defines tool\. tool signs in nowhere/);
  expect(healthy({ ...built(recipe), harnesses: { tool: npm } }), null, "harnesses", "warn",
    /the current image img-0123456789ab is not img-fedcba987654, the image this control plane's recipe builds with them, so it may not hold tool\. nexus image build --wait builds it/);
  expect(healthy({ ...built({ unreadable: "ENOENT" }), harnesses: { tool: npm } }), null, "harnesses", "warn", /whether the current image holds tool is unknown, as the image recipe could not be read \(ENOENT\)/);
});

test("the image-pins check names each pin control.json overrides, and says the transcript parser was written against the release's Claude Code", () => {
  expect(healthy(), null, "image-pins", "ok", /^control\.json sets no imagePins/);
  expect(healthy({ pins: { release: pins, overrides: { pnpm: "13.0.0" } } }), null, "image-pins", "ok", new RegExp(`^control\\.json's imagePins overrides this release's pins with pnpm 13\\.0\\.0 over ${pins.pnpm}$`));
  expect(healthy({ pins: { release: pins, overrides: { claudeCode: "9.9.9", pnpm: "13.0.0" } } }), null, "image-pins", "ok",
    new RegExp(`claudeCode 9\\.9\\.9 over ${pins.claudeCode}, pnpm 13\\.0\\.0 over ${pins.pnpm}\\. This release's transcript parser was written against Claude Code ${pins.claudeCode}, so token usage and activity may read wrong from another$`));
});

test("the Antigravity login's check is absent without antigravityClientFile, warns before a sign-in, and fails once Google signed it out", () => {
  assert.equal(doctorReport(healthy()).checks.some((c) => c.name === "antigravity-login"), false, "an install that never set the key hears nothing of Antigravity");
  expect(healthy({ antigravity: { state: "signed-in" } }), null, "antigravity-login", "ok", /^signed in to Google for Antigravity/);
  expect(healthy({ antigravity: { state: "none" } }), null, "antigravity-login", "warn", /no one has signed in .* Run nexus login antigravity$/);
  expect(healthy({ antigravity: { state: "signed-out", at: "2026-11-01T11:00:00.000Z", why: "Google refused its refresh with invalid_grant" } }), null, "antigravity-login", "fail",
    /^the Antigravity login is signed out since 2026-11-01T11:00:00.000Z, as Google refused its refresh with invalid_grant, .* Run nexus login antigravity$/);
  expect(healthy({ antigravity: { unreadable: "EACCES" } }), null, "antigravity-login", "fail", /EACCES/);
});
