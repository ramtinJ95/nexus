import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tempDir } from "../../test-support/kit.ts";
import { asset, assetUrl, entry, setAssetDir } from "./assets.ts";

test("the routes import without a built dashboard, which the first asset reads, and once it is built the next read serves it", async (t) => {
  const dist = join(await tempDir("nexus-dashboard-assets-", t), "dashboard");
  setAssetDir(dist);
  t.after(() => setAssetDir());
  await import("../api/dashboard-routes.ts");
  assert.throws(() => asset(entry), /The dashboard client is not built/);
  await mkdir(dist, { recursive: true });
  await writeFile(join(dist, entry), "export {};");
  await writeFile(join(dist, "chunk-ABC.js"), "export {};");
  await writeFile(join(dist, "metafile.json"), JSON.stringify({ inputs: {}, outputs: { [`dist/dashboard/${entry}`]: {}, "dist/dashboard/chunk-ABC.js": {} } }));
  assert.match(assetUrl(entry), /^\/assets\/client\.js\?v=[0-9a-f]{12}$/);
  assert.equal(asset("chunk-ABC.js")?.version, null, "a chunk is named by its hash, so it carries no version");
  assert.equal(asset("metafile.json"), undefined, "the metafile is not served");
  assert.throws(() => assetUrl("chunk-ABC.js"), /links only the files assets.ts versions/);
});
