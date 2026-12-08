/** The cleanup through the API: deletes with no card anywhere, the deployer's releases route, and the Cluster page's line. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanupPass, type CleanupPass } from "./cleanup.ts";
import { observeNode } from "../test-support/registry-kit.ts";
import { solo } from "./people.ts";
import { testImage } from "../test-support/kit.ts";
import { deployment, laptop, node, reporterHeaders, testApi } from "../test-support/api-kit.ts";
import type { DeleteOutcome } from "../protocol/cleanup.ts";
import type { ImageId, NodeName, PortableArtifactId, TailnetNodeId } from "../foundation/ids.ts";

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
    registry: s.registry, log: () => {}, people: solo, setups: { stored: async () => ({ bundle: null }) },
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
