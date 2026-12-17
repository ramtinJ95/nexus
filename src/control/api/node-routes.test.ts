import { test } from "node:test";
import assert from "node:assert/strict";
import type { Thread } from "../../contract/threads.ts";
import { stoppedPylon, testCapacity, testObservation } from "../../test-support/kit.ts";
import type { ImageId, NodeName, PylonId, TailnetNodeId } from "../../foundation/ids.ts";
import type { ProjectPlacement, NodeMetrics } from "../../contract/reports.ts";
import type { NodeHealth } from "../../protocol/client.ts";
import { node, laptop, phone, image, project, testApi, observeNode, withImage, deployment, admitStep, withThread } from "../../test-support/api-kit.ts";
import { sampleOf } from "../node-metrics.ts";

test("nodes are listed with their state and capacity, without the observation", async (t) => {
  const s = await testApi(t);
  const offline = { name: node, tailnetHost: "rj-firebat.tail.ts.net", tailnetNodeId: "nFIREBAT", state: "offline", capacity: null, observedAt: null, overcommitted: false, pylons: null };
  assert.deepEqual(await s.call("GET", "/v1/nodes"), { status: 200, body: [offline] });
  const capacity = testCapacity();
  const none = { pylons: 0, cpus: 0, memoryGiB: 0 };
  s.registry.threads.apply({ record: "node", node, state: "online", capacity });
  s.registry.threads.ingested(testObservation(node, { observedAt: "2027-01-01T00:01:00Z" }), []);
  assert.deepEqual((await s.call("GET", "/v1/nodes")).body, [{ ...offline, state: "online", capacity, observedAt: "2027-01-01T00:01:00Z", pylons: { up: none, paused: none, archived: none, crashed: none, orphaned: [], stuck: [] } }]);
});

test("nodes report whether they are overcommitted, and their observed pylons as up, paused, archived, crashed and orphaned", async (t) => {
  const s = await withImage(t);
  const started = async (title: string) => (await s.call("POST", "/v1/threads", { project: "acme", title, node: "a" })).body as Thread;
  observeNode(s, "a", { total: 64, committed: 0 });
  const [up, paused, archived, failing, crashed, given] = [await started("Up"), await started("Paused"), await started("Archived"), await started("Failing"), await started("Crashed"), await started("Given up")];
  for (const thread of [archived, given]) assert.equal((await s.call("POST", `/v1/threads/${thread.id}/archive`)).status, 200);
  s.registry.threads.savePylon({ ...s.registry.threads.pylon(up.pylonId)!, boot: { ...s.registry.threads.pylon(up.pylonId)!.boot, resources: { cpus: 4, memoryGiB: 8, diskGiB: 10 } } });
  const stopped = (t: Thread) => stoppedPylon(t.pylonId, { sessions: null });
  observeNode(s, "a", { total: 6, committed: 8 }, {
    pylons: [{ pylonId: up.pylonId, phase: "booting" }, stopped(paused), stopped(archived), { pylonId: "pylon-gone" as PylonId, phase: "booting" },
      { pylonId: failing.pylonId, phase: "broken", detail: "a service did not start", cause: "services", logTail: "" },
      { pylonId: crashed.pylonId, phase: "broken", detail: "the controller exited", cause: "controller", logTail: "" },
      { pylonId: given.pylonId, phase: "broken", detail: "the controller exited", cause: "controller", logTail: "" }],
  });
  const nodes = (await s.call("GET", "/v1/nodes")).body as { name: string; overcommitted: boolean; pylons: unknown }[];
  const of = (name: string) => nodes.find((n) => n.name === name)!;
  assert.equal(of("a").overcommitted, true);
  assert.deepEqual(of("a").pylons, {
    up: { pylons: 2, cpus: 6, memoryGiB: 12 }, paused: { pylons: 1, cpus: 2, memoryGiB: 4 }, archived: { pylons: 2, cpus: 4, memoryGiB: 8 },
    crashed: { pylons: 1, cpus: 2, memoryGiB: 4 }, orphaned: ["pylon-gone"], stuck: [],
  }, "a VM whose service failed still holds its CPUs and memory, one whose controller exited holds only its disk, and with its thread archived it waits for an unarchive, not a retry");
  assert.deepEqual([of(node).overcommitted, of(node).pylons], [false, null], "a node never observed has no pylons to report");
});

const health: NodeHealth = {
  node, readAt: "2027-01-01T00:00:00.000Z", cpus: 16, load: { one: 2.5, five: 1.75, fifteen: 1 },
  memory: { totalGiB: 62.8, availableGiB: 40.2, swapTotalGiB: 8, swapFreeGiB: 8 }, disk: { path: "/var/lib/nexus", totalGiB: 457, freeGiB: 180.3 },
  temperatures: null, pylons: [{ pylonId: "pylon-th-aaaaaaaaaaaa" as PylonId, processes: 2, cpuPercent: 12.5, residentGiB: 6.2 }],
};

test("only a deployer reads a node's health, which the node's probe answers, and no route under it changes the node", async (t) => {
  const s = await testApi(t, { deployment });
  let reads = 0;
  s.nodeHealth(async () => { reads++; return health; });
  assert.deepEqual(await s.call("GET", `/v1/nodes/${node}/health`), { status: 200, body: health });
  s.callAs(phone);
  assert.deepEqual(await s.call("GET", `/v1/nodes/${node}/health`), { status: 403, body: { error: `caller may not read a node's health: only deployers may, never infrastructure nodes or pylons${admitStep(phone, "deploy")}`, code: null, retryable: false } });
  s.callAs("nFIREBAT" as TailnetNodeId);
  assert.equal((await s.call("GET", `/v1/nodes/${node}/health`)).status, 403, "the control node is never a deployer, though listed");
  s.callAs(laptop);
  assert.deepEqual(await s.call("GET", "/v1/nodes/nowhere/health"), { status: 404, body: { error: "no node nowhere", code: null, retryable: false } });
  for (const method of ["POST", "PUT", "DELETE"]) assert.equal((await s.call(method, `/v1/nodes/${node}/health`, {})).status, 405, `${method} is no route`);
  s.nodeHealth(async () => { throw Object.assign(new Error(`${node}: connect ECONNREFUSED`), { code: "unreachable" }); });
  assert.deepEqual(await s.call("GET", `/v1/nodes/${node}/health`), { status: 503, body: { error: `${node}: connect ECONNREFUSED`, code: "probe-unreachable", retryable: false } });
  assert.equal(reads, 1, "a refused caller reaches no probe");
  const off = await testApi(t);
  assert.equal((await off.call("GET", `/v1/nodes/${node}/health`)).status, 403, "with no deployers configured, nobody reads it");
});

test("placement preview uses the start's project and dotfiles inputs, protects health, and reserves nothing", async (t) => {
  const s = await testApi(t, { deployment });
  assert.equal((await s.call("POST", "/v1/projects", { ...project, repoUrl: "https://example.com/acme.git", defaultNode: "auto" })).status, 201);
  assert.equal((await s.call("GET", "/v1/placement/acme")).status, 409, "no image yet is explicit, not a guessed decision");
  assert.equal((await s.call("POST", "/v1/images", image)).status, 201);
  s.registry.images.setCurrentImage(image.id as ImageId);
  observeNode(s, "full", { total: 32, committed: 24 });
  observeNode(s, "no-ssh", { total: 32, committed: 0 }, { grants: { secrets: ["STRIPE_KEY", "NEXUS_CHATGPT_TOKEN", "NEXUS_CHATGPT_CODEX_TOKEN"], gitSsh: false } });
  const at = Date.now();
  s.registry.nodeMetrics.recordHealthSample("full", { at, values: { memAvailable: 4.5 } });
  const reply = await s.call("GET", "/v1/placement/acme");
  assert.equal(reply.status, 200);
  const report = reply.body as ProjectPlacement;
  assert.deepEqual(report.resources, project.resources);
  assert.equal(report.defaultNode, "auto");
  assert.equal(report.best, null);
  assert.deepEqual(report.nearest, { node: "full", missingGiB: 0.5 });
  assert.match(report.nodes.find((n) => n.node === "no-ssh")!.reason!, /dotfiles.git/, "HTTPS project still needs the configured SSH dotfiles grant");
  assert.equal(report.nodes.find((n) => n.node === "full")!.memory!.sampledAt, at);
  assert.deepEqual(report.nodes.find((n) => n.node === node), { node, admitted: false, reason: "is offline", memory: null });
  assert.equal(s.registry.threads.threads().length, 0);
  assert.deepEqual(s.registry.placement.reserved("full" as NodeName), []);
  assert.equal((await s.call("GET", "/v1/placement/missing")).status, 404);
  assert.equal((await s.call("POST", "/v1/placement/acme", {})).status, 405);
  const start = await s.call("POST", "/v1/threads", { project: "acme", title: "No room", node: "auto" });
  assert.equal(start.status, 409);
  for (const n of report.nodes) assert.ok(start.body.error.includes(`${n.node} ${n.reason}`));
  assert.match(start.body.error, /nearest node: full needs 0.5 GiB more memory$/);
  s.callAs(phone);
  assert.equal((await s.call("GET", "/v1/placement/acme")).status, 403);
  s.callAs("nFIREBAT" as TailnetNodeId);
  assert.equal((await s.call("GET", "/v1/placement/acme")).status, 403);
  s.callAs(laptop);
  assert.equal((await s.call("DELETE", "/v1/projects/acme")).status, 200);
  assert.equal((await s.call("GET", "/v1/placement/acme")).status, 409);
});

const hour = 3_600_000;
const day = 24 * hour;

test("a node's metrics are labelled for a person: a plain series by name, a sensor by its own, and a pylon by its thread's title or else its ID", async (t) => {
  const s = await withThread(t, { deployment });
  const health: NodeHealth = {
    node, readAt: "2027-01-01T00:00:00.000Z", cpus: 16, load: { one: 2.5, five: 1.75, fifteen: 1 },
    memory: { totalGiB: 62.8, availableGiB: 40.2, swapTotalGiB: 8, swapFreeGiB: 8 }, disk: { path: "/var/lib/nexus", totalGiB: 457, freeGiB: 180.3 },
    temperatures: [{ sensor: "Composite", celsius: 41 }, { sensor: "Composite", celsius: 44 }],
    pylons: [{ pylonId: s.thread.pylonId, processes: 2, cpuPercent: 12.5, residentGiB: 6.2 }, { pylonId: "pylon-gone" as PylonId, processes: 1, cpuPercent: 3, residentGiB: 0.5 }],
  };
  const at = Date.now() - 1_000;
  s.registry.nodeMetrics.recordHealthSample(node, sampleOf(health, at, (p) => s.registry.threads.pylon(p)?.thread ?? null));
  const { status, body } = await s.call("GET", `/v1/nodes/${node}/metrics?from=${at - hour}&to=${at + 1}`);
  assert.equal(status, 200);
  const metrics = body as NodeMetrics;
  assert.deepEqual([metrics.node, metrics.from, metrics.to, metrics.tier, metrics.bucketMs, metrics.sampledAt], [node, at - hour, at + 1, "raw", 4_000, at]);
  assert.deepEqual(Object.fromEntries(metrics.series.map((m) => [m.key, m.label])), {
    cpus: "CPUs", diskFree: "Disk free", diskTotal: "Disk total", load1: "1-minute load", load15: "15-minute load", load5: "5-minute load",
    memAvailable: "Memory available", memTotal: "Memory total", swapTotal: "Swap total", swapUsed: "Swap used",
    [`pylonCpu:${s.thread.pylonId}:${s.thread.id}`]: "Fix checkout", [`pylonResident:${s.thread.pylonId}:${s.thread.id}`]: "Fix checkout",
    "pylonCpu:pylon-gone:": "pylon-gone", "pylonResident:pylon-gone:": "pylon-gone", "temp:Composite": "Composite", "temp:Composite (2)": "Composite (2)",
  });
  assert.deepEqual(metrics.series.find((m) => m.key === "load1"), { key: "load1", series: { kind: "load1" }, label: "1-minute load", t: [at], min: [2.5], avg: [2.5], max: [2.5], n: [1] });
});

test("a node's metrics never hold more than 1,000 points a series, whatever the range", async (t) => {
  const s = await testApi(t, { deployment });
  const now = Date.now();
  for (let at = now - 25 * hour; at < now - 2 * hour; at += 60_000) s.registry.nodeMetrics.recordHealthSample(node, { at, values: { load1: 1 } });
  for (let at = now - 2 * hour; at < now; at += 4_000) s.registry.nodeMetrics.recordHealthSample(node, { at, values: { load1: 1 } });
  for (const span of [hour, 2 * hour, 6 * hour, day, 31 * day]) {
    const { body } = await s.call("GET", `/v1/nodes/${node}/metrics?from=${now - span}&to=${now}`);
    const points = (body as NodeMetrics).series[0]!.t.length;
    assert.ok(points > 0 && points <= 1_000, `${span / hour} h: ${points} points`);
  }
});

test("only a deployer reads a node's metrics, of a node that exists, over a range of at most 31 days", async (t) => {
  const s = await testApi(t, { deployment });
  const to = Date.now();
  const path = (query: string, name: string = node) => `/v1/nodes/${name}/metrics?${query}`;
  const refused = (error: string) => ({ status: 400, body: { error, code: null, retryable: false } });
  assert.deepEqual(await s.call("GET", path(`from=${to - hour}&to=${to}`)), { status: 200, body: { node, from: to - hour, to, tier: "raw", bucketMs: 4_000, sampledAt: null, series: [], otherPylons: [] } });
  assert.deepEqual(await s.call("GET", path("")), refused("from must be a whole number of milliseconds since the epoch"));
  for (const bad of ["from=1.5", "from=-1", "from=soon", `from=1&to=${to}x`]) assert.equal((await s.call("GET", path(bad))).status, 400, bad);
  assert.deepEqual(await s.call("GET", path(`from=${to}&to=${to}`)), refused("from must be before to"));
  assert.deepEqual(await s.call("GET", path(`from=${to - 31 * day - 1}&to=${to}`)), refused("the range must span at most 31 days, as long as the registry keeps a node's metrics"));
  assert.equal((await s.call("GET", path(`from=${to - 31 * day}&to=${to}`))).status, 200, "31 days exactly");
  assert.equal((await s.call("GET", path(`from=${to - hour}`))).body.to >= to, true, "to defaults to now");
  assert.deepEqual(await s.call("GET", path(`from=${to - hour}`, "nowhere")), { status: 404, body: { error: "no node nowhere", code: null, retryable: false } });
  s.callAs(phone);
  assert.deepEqual(await s.call("GET", path(`from=${to - hour}`)), { status: 403, body: { error: `caller may not read a node's metrics: only deployers may, never infrastructure nodes or pylons${admitStep(phone, "deploy")}`, code: null, retryable: false } });
  s.callAs("nFIREBAT" as TailnetNodeId);
  assert.equal((await s.call("GET", path(`from=${to - hour}`))).status, 403, "the control node is never a deployer, though listed");
  const off = await testApi(t);
  assert.equal((await off.call("GET", path(`from=${to - hour}`))).status, 403, "with no deployers configured, nobody reads it");
});

test("a node's metrics name the newest sample their points hold, even from a bucketed tier, and none before the node was read", async (t) => {
  const s = await testApi(t, { deployment });
  const now = Date.now();
  const empty = (await s.call("GET", `/v1/nodes/${node}/metrics?from=${now - day}&to=${now}`)).body as NodeMetrics;
  assert.equal(empty.sampledAt, null);
  const health: NodeHealth = { node, readAt: "2027-01-01T00:00:00.000Z", cpus: 4, load: null, memory: null, disk: { path: "/", totalGiB: 20, freeGiB: 10 }, temperatures: null, pylons: null };
  for (const ago of [70_000, 40_000, 10_000]) s.registry.nodeMetrics.recordHealthSample(node, sampleOf(health, now - ago, () => null));
  const served = (await s.call("GET", `/v1/nodes/${node}/metrics?from=${now - day}&to=${now}`)).body as NodeMetrics;
  assert.equal(served.tier, "2m");
  assert.equal(served.sampledAt, now - 10_000, "a bucket's time is its first sample, so the newest sample is named apart");
  assert.equal(((await s.call("GET", `/v1/nodes/${node}/metrics?from=${now - day}&to=${now - 20_000}`)).body as NodeMetrics).sampledAt, now - 40_000, "only samples up to the range's end count");
});

test("a node's metrics give at most eight pylons a line of their own, and name the rest summed in one", async (t) => {
  const s = await testApi(t, { deployment });
  const now = Date.now();
  const values = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [[`pylonCpu:pylon-th-${i}:`, i], [`pylonResident:pylon-th-${i}:`, 1]]).flat());
  for (let at = now - 25 * hour + 30_000; at < now; at += 10 * 60_000) s.registry.nodeMetrics.recordHealthSample(node, { at, values });
  for (const span of [hour, day, 30 * day]) {
    const m = (await s.call("GET", `/v1/nodes/${node}/metrics?from=${now - span}&to=${now}`)).body as NodeMetrics;
    assert.equal(m.series.filter((x) => x.series.kind === "pylonCpu").length, 8, `${span}`);
    assert.equal(m.otherPylons.length, 12);
    const other = m.series.find((x) => x.key === "otherPylonsCpu")!;
    assert.equal(other.label, "12 other pylons, summed");
    assert.equal(other.avg.at(-1), 66, "0 + 1 + ... + 11");
  }
});
