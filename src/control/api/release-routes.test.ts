import { operator, solo } from "../people.ts";
import { reportSchema } from "../../contract/release-parse.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { turnGate } from "../drain.ts";
import type { Thread } from "../../contract/threads.ts";
import { usageBackfill } from "../usage-backfill.ts";
import { releaseOutcome, reportStates, type ReleaseReport } from "../../protocol/deploy.ts";
import type { TailnetNodeId, ImageId, NodeName, PortableArtifactId } from "../../foundation/ids.ts";
import { node, laptop, testApi, withThread, deployCommit, deployment, reporterHeaders, seedApi } from "../../test-support/api-kit.ts";
import { cleanupPass, type CleanupPass } from "../cleanup.ts";
import { soloPolicy } from "../install-policy.ts";
import { observeNode } from "../../test-support/registry-kit.ts";
import { testImage } from "../../test-support/kit.ts";
import type { DeleteOutcome } from "../../protocol/cleanup.ts";

test("deploy defaults off, main resolves, and release records the authenticated caller", async (t) => {
  const off = await testApi(t);
  assert.equal((await off.call("PUT", "/v1/release", { commit: "main" })).status, 403);
  const on = await testApi(t, { deployment });
  const r = await on.call("PUT", "/v1/release", { commit: "main" });
  assert.equal(r.status, 200);
  assert.equal(r.body.desired.commit, deployCommit);
  assert.equal(r.body.desired.requestedBy, laptop);
  assert.equal(r.body.nodes.length, 2);
  assert.equal(r.body.controlNode, node);
  assert.equal((await on.call("PUT", "/v1/release", { commit: "--evil" })).status, 400);
  const unknown = await testApi(t, { deployment: null });
  assert.equal((await unknown.call("GET", "/v1/release")).body.controlNode, null, "without a deployment the control plane does not know its node");
});

test("the release view shows a deployer report 90 s old as pending, so a wait on that release is pending", async (t) => {
  const s = await testApi(t, { deployment });
  assert.equal((await s.call("PUT", "/v1/release", { commit: "main" })).status, 200);
  s.callAs("nFIREBAT" as TailnetNodeId);
  for (const role of ["control", "probe"]) {
    const report = { role, commit: deployCommit, target: deployCommit, state: "healthy", reason: null };
    assert.equal((await s.call("POST", "/v1/deployer/report", report, reporterHeaders)).status, 200);
  }
  s.callAs(laptop);
  assert.equal(releaseOutcome((await s.call("GET", "/v1/release")).body, deployCommit), "healthy");
  for (const report of s.registry.releases.releaseReports()) s.registry.releases.reportRelease({ ...report, observedAt: Date.now() - 90_000 });
  const view = (await s.call("GET", "/v1/release")).body;
  assert.deepEqual(view.nodes.map((r: ReleaseReport) => [r.role, r.state, r.reason]), [["control", "pending", "deployer report is stale"], ["probe", "pending", "deployer report is stale"]]);
  assert.equal(releaseOutcome(view, deployCommit), "pending");
});

test("a deployer report may say which worker sent it, bootstrap or a release's commit, and the release view shows it", async (t) => {
  const s = await testApi(t, { deployment });
  assert.equal((await s.call("PUT", "/v1/release", { commit: "main" })).status, 200);
  s.callAs("nFIREBAT" as TailnetNodeId);
  const report = { role: "probe", commit: deployCommit, target: deployCommit, state: "healthy", reason: null };
  assert.equal((await s.call("POST", "/v1/deployer/report", { ...report, worker: "current" }, reporterHeaders)).status, 400);
  for (const worker of [deployCommit, "bootstrap"]) assert.equal((await s.call("POST", "/v1/deployer/report", { ...report, worker }, reporterHeaders)).status, 200);
  s.callAs(laptop);
  assert.deepEqual((await s.call("GET", "/v1/release")).body.nodes.map((r: ReleaseReport) => [r.role, r.worker]), [["control", undefined], ["probe", "bootstrap"]], "a node with no report yet has no worker");
});

test("a deployer report may carry every report state", () => {
  for (const state of reportStates) assert.equal(reportSchema.parse({ role: "probe", commit: deployCommit, target: null, state, reason: null }).state, state);
});

test("anyone allowed reads the usage backfill and its dry run, only a deployer starts or stops it, and without one its routes answer 409", async (t) => {
  const off = await testApi(t, { deployment });
  for (const method of ["GET", "POST", "DELETE"]) assert.deepEqual(await off.call(method, "/v1/usage/backfill"), { status: 409, body: { error: "the usage backfill is not configured", code: null, retryable: false } });
  const s = await testApi(t, {
    deployment,
    usageBackfill: (registry) => usageBackfill({ registry, counter: { readWhole: () => assert.fail("nothing is read") }, wake: () => {}, intervalMs: 3_600_000, log: () => {} }),
  });
  await seedApi(s);
  const thread = (await s.call("POST", "/v1/threads", { project: "acme", title: "Old work" })).body as Thread;
  assert.equal((await s.call("POST", `/v1/threads/${thread.id}/archive`)).status, 200);
  assert.deepEqual(await s.call("GET", "/v1/usage/backfill"), {
    status: 200, body: { backfill: { state: "never" }, plan: [{ thread: thread.id, project: "acme", node, title: "Old work", reason: null }] },
  });

  s.callAs("nFIREBAT" as TailnetNodeId);
  const refused = { status: 403, body: { error: "caller may not start or stop the usage backfill: only deployers may, never infrastructure nodes or pylons", code: null, retryable: false } };
  assert.deepEqual(await s.call("POST", "/v1/usage/backfill"), refused);
  assert.deepEqual(await s.call("DELETE", "/v1/usage/backfill"), refused);
  assert.deepEqual((await s.call("GET", "/v1/usage/backfill")).body.backfill, { state: "never" });
  s.callAs(laptop);
  const started = await s.call("POST", "/v1/usage/backfill");
  assert.equal(started.status, 200);
  assert.deepEqual([started.body.state, started.body.read, started.body.of, started.body.current], ["running", 0, 1, null]);
  assert.equal((await s.call("GET", "/v1/usage?since=all")).body.backfill.state, "running", "the usage report carries the backfill");
  const stopped = await s.call("DELETE", "/v1/usage/backfill");
  assert.deepEqual([stopped.status, stopped.body.state], [200, "stopped"]);
});

test("a root-authenticated drain blocks every turn-entry route and can be released", async (t) => {
  const s = await testApi(t, { deployment });
  await s.call("PUT", "/v1/release", { commit: deployCommit });
  s.callAs("nFIREBAT" as TailnetNodeId);
  const drain = await s.call("POST", "/v1/deployer/drain", { commit: deployCommit }, reporterHeaders);
  assert.equal(drain.status, 200);
  assert.equal(drain.body.idle, true);
  s.callAs(laptop);
  for (const path of ["/v1/threads", "/v1/threads/anything/messages", "/v1/threads/anything/retry", "/v1/threads/anything/start"]) {
    const refused = await s.call("POST", path, {});
    assert.equal(refused.status, 409);
    assert.deepEqual(refused.body, { error: "control plane is draining for deployment; retry after the release completes", code: "draining", retryable: true });
  }
  assert.equal((await s.call("PUT", "/v1/release", { commit: "b".repeat(40) })).status, 409);
  s.callAs("nFIREBAT" as TailnetNodeId);
  const released = await s.call("POST", "/v1/deployer/drain", { commit: deployCommit, release: true }, reporterHeaders);
  assert.deepEqual(released.body, { idle: false, expiresAt: null });
  assert.equal(s.registry.releases.drain(), null);
});

test("drain reads committed live and queued work rather than a lagging activity flag", async (t) => {
  const s = await withThread(t, { deployment });
  await s.call("PUT", "/v1/release", { commit: deployCommit });
  s.callAs("nFIREBAT" as TailnetNodeId);
  for (const docs of [{ "pi.live": { run: {} } }, { "pi.inbox": { items: [{ id: 1 }] } }]) {
    s.fake.transcript(s.thread.id).docs = docs as never;
    s.fake.commit(s.thread.id);
    const result = await s.call("POST", "/v1/deployer/drain", { commit: deployCommit }, reporterHeaders);
    assert.equal(result.body.idle, false);
    assert.deepEqual(result.body.threads, [s.thread.id]);
  }
  s.fake.transcript(s.thread.id).docs = {};
  s.fake.commit(s.thread.id);
  assert.equal((await s.call("POST", "/v1/deployer/drain", { commit: deployCommit }, reporterHeaders)).body.idle, true);
});

test("drain reads only harness conversations, so Claude worker and bare threads never reach the harness", async (t) => {
  const s = await withThread(t, { deployment });
  await s.call("POST", "/v1/threads", { project: "acme", title: "Claude worker", claude: "fix it" });
  await s.startThread({ request: { project: "acme", title: "Check" }, caller: laptop, owner: operator, role: "check" });
  await s.call("PUT", "/v1/release", { commit: deployCommit });
  s.callAs("nFIREBAT" as TailnetNodeId);
  s.calls.length = 0;
  assert.equal((await s.call("POST", "/v1/deployer/drain", { commit: deployCommit }, reporterHeaders)).body.idle, true);
  assert.deepEqual(s.calls, [["watch", s.thread.id], ["unwatch", s.thread.id]]);
});

test("drain waits for a turn entering through the gate it was given, which the API shares with the harness", async (t) => {
  const gate = turnGate(() => false);
  const s = await testApi(t, { deployment, gate });
  await s.call("PUT", "/v1/release", { commit: deployCommit });
  s.callAs("nFIREBAT" as TailnetNodeId);
  let end = () => {};
  const held = gate.run(() => new Promise<void>((resolve) => { end = resolve; }));
  assert.equal((await s.call("POST", "/v1/deployer/drain", { commit: deployCommit }, reporterHeaders)).body.idle, false);
  end();
  await held;
  assert.equal((await s.call("POST", "/v1/deployer/drain", { commit: deployCommit }, reporterHeaders)).body.idle, true);
});

test("expired drain leases no longer block callers", async (t) => {
  const s = await withThread(t, { deployment });
  s.registry.releases.setDrain({ commit: deployCommit, expiresAt: Date.now() - 1 });
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/messages`, { text: "hello", requestId: "after-drain" })).status, 202);
});

test("drain cannot declare idle while a previously admitted message is still entering the harness", async (t) => {
  const s = await withThread(t, { deployment });
  await s.call("PUT", "/v1/release", { commit: deployCommit });
  const entering = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const send = s.fake.harness.send;
  s.fake.harness.send = async (...args) => { entering.resolve(); await finish.promise; return send(...args); };
  const sending = s.call("POST", `/v1/threads/${s.thread.id}/messages`, { text: "hello", requestId: "entering-drain" });
  await entering.promise;
  s.callAs("nFIREBAT" as TailnetNodeId);
  try {
    assert.equal((await s.call("POST", "/v1/deployer/drain", { commit: deployCommit }, reporterHeaders)).body.idle, false);
  } finally { finish.resolve(); }
  assert.equal((await sending).status, 202);
  assert.equal((await s.call("POST", "/v1/deployer/drain", { commit: deployCommit }, reporterHeaders)).body.idle, true);
});

test("the final idle fence holds across lease expiry until rollback or success releases it", async (t) => {
  const s = await testApi(t, { deployment });
  await s.call("PUT", "/v1/release", { commit: deployCommit });
  s.callAs("nFIREBAT" as TailnetNodeId);
  assert.equal((await s.call("POST", "/v1/deployer/drain", { commit: deployCommit, hold: true }, reporterHeaders)).body.idle, true);
  assert.equal(s.registry.releases.drain()!.locked, true);
  s.registry.releases.setDrain({ ...s.registry.releases.drain()!, expiresAt: 0 });
  s.callAs(laptop);
  assert.equal((await s.call("POST", "/v1/threads", {})).status, 409);
  s.callAs("nFIREBAT" as TailnetNodeId);
  await s.call("POST", "/v1/deployer/drain", { commit: deployCommit, release: true }, reporterHeaders);
  assert.equal(s.registry.releases.drain(), null);
});

const [older, current] = ["img-000000000001", "img-000000000003"] as [ImageId, ImageId];
const [r1, r2] = ["1".repeat(40), "2".repeat(40)];
const inventory = {
  releases: [{ name: r1, commit: r1, bytes: 300 * 1024 ** 2, installedAt: 1 }, { name: r2, commit: r2, bytes: 300 * 1024 ** 2, installedAt: 2 }, { name: "3".repeat(40), commit: null, bytes: 1, installedAt: 3 }],
  links: { current: "3".repeat(40), "control-current": "3".repeat(40), "deployer-current": null },
  replaced: { probe: r2, control: r2 },
  running: {},
};
const gib = 1024 ** 3;
const hour = 3_600_000;
const textOf = (html: string) => html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
const cleanupLine = (page: string) => /<p class="cleanup-line[^"]*">[\s\S]*?<\/p>/.exec(page)?.[0] ?? "";
const needsCount = (page: string) => /<span class="side-count" id="needs-count" data-live>([^<]*)<\/span>/.exec(page)![1];

test("the cleanup deletes through the node's probe and its deployer with no card or count anywhere, and the Cluster page says what it freed", async (t) => {
  let pass: CleanupPass | undefined;
  const cleanup: CleanupPass = { poll: () => pass!.poll(), close: () => pass!.close(), releases: (...args) => pass!.releases(...args) };
  const s = await testApi(t, { deployment, cleanup });
  const dropped: PortableArtifactId[][] = [];
  pass = cleanupPass({
    registry: s.registry, log: () => {}, policy: soloPolicy, setups: { stored: async () => ({ bundle: null }) },
    probes: new Map([[node, {
      artifactUsage: async () => ({ artifacts: [{ id: older, bytes: 2 * gib }, { id: current, bytes: 2 * gib }] }),
      dropArtifacts: async (ids: readonly PortableArtifactId[]) => {
        dropped.push([...ids]);
        return { outcomes: Object.fromEntries(ids.map((id): [string, DeleteOutcome] => [id, { state: "deleted", bytes: 2 * gib }])) };
      },
    }]]),
  });
  for (const id of [older, "img-000000000002", current] as ImageId[]) { s.registry.images.saveImage(testImage({ id }), null); s.registry.images.setCurrentImage(id); }
  observeNode(s.registry, { node, artifacts: [older, current] });
  const html = async (path: string) => (await s.raw(path)).body.toString();
  const report = (body: unknown) => s.call("POST", "/v1/deployer/releases", body, reporterHeaders);

  s.callAs("nFIREBAT" as TailnetNodeId);
  assert.deepEqual((await report({ inventory })).body, { delete: [r1] }, "the release nothing keeps, at once");
  assert.equal((await report({ inventory: { ...inventory, links: { ...inventory.links, current: "../x" } } })).status, 400);
  s.callAs(laptop);
  await pass.poll();
  assert.deepEqual(dropped, [[older]]);

  const page = await html(`/nodes/${node}`);
  assert.equal(textOf(cleanupLine(page)), `Cleanup: 2.0 GiB freed on ${node} in the last 24 hours, last just now`);
  assert.doesNotMatch(page, /id="node-cleanup"|cleanup-items|data-option="Delete"/, "no cleanup card or section on the node's page");
  const home = await html("/");
  assert.equal(needsCount(home), "", "nothing waits on the person");
  assert.doesNotMatch(home, /need-cleanup/);

  s.callAs("nFIREBAT" as TailnetNodeId);
  assert.deepEqual((await report({ inventory: { ...inventory, releases: inventory.releases.slice(1) }, outcomes: { [r1]: { state: "deleted", bytes: 300 * 1024 ** 2 } } })).body, { delete: [] });
  s.callAs(laptop);
  assert.equal(textOf(cleanupLine(await html(`/nodes/${node}`))), `Cleanup: 2.3 GiB freed on ${node} in the last 24 hours, last just now`, "the release the deployer deleted counts too");
});

test("the Cluster page says in one line the space each node's deletes freed in the last 24 hours and when it last deleted, and names no node that deleted nothing then", async (t) => {
  const s = await testApi(t, { deployment });
  const testbench = "infra-testbench" as NodeName;
  const spare = "spare" as NodeName;
  observeNode(s.registry, { node });
  for (const [name, id] of [[testbench, "nINFRA"], [spare, "nSPARE"]] as const) {
    s.registry.nodes.upsertNode({ name, tailnetHost: `${name}.tail.ts.net`, tailnetNodeId: id as TailnetNodeId });
    observeNode(s.registry, { node: name });
  }
  const page = async () => (await s.raw(`/nodes/${node}`)).body.toString();
  assert.equal(cleanupLine(await page()), "", "no line before any delete");

  const now = Date.now();
  s.registry.cleanup.recordDeletes(testbench, now - 50 * hour, [{ kind: "image", item: older, bytes: 9 * gib }]);
  s.registry.cleanup.recordDeletes(testbench, now - 14 * hour, [{ kind: "image", item: current, bytes: 1.5 * gib }]);
  s.registry.cleanup.recordDeletes(testbench, now - 13 * hour, [{ kind: "release", item: r1, bytes: 300 * 1024 ** 2 }]);
  s.registry.cleanup.recordDeletes(node, now - 30 * hour, [{ kind: "image", item: older, bytes: Math.round(1.2 * gib) }]);
  s.registry.cleanup.recordDeletes(node, now - 2 * hour, [{ kind: "template", item: "tpl-00000000000a", bytes: gib }, { kind: "image", item: current, bytes: 0 }]);
  s.registry.cleanup.recordDeletes(spare, now - 25 * hour, [{ kind: "image", item: older, bytes: gib }]);

  const shown = await page();
  assert.equal(textOf(cleanupLine(shown)), `Cleanup: 1.8 GiB freed on ${testbench} in the last 24 hours, last 13 h ago, and 1.0 GiB on ${node}, last 2 h ago`,
    "a delete older than 24 hours counts for nothing, and a node with only such deletes is not named");
  assert.ok(shown.indexOf(cleanupLine(shown)) < shown.indexOf('class="node-cards"'), "the line sits with the Nodes heading");
});
