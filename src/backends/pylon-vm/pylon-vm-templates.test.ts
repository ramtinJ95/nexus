/** A template build's publish: the prepared disk goes into the artifact store as a hard link, and nothing hashes it. */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildTemplate } from "./pylon-vm-templates.ts";
import { artifactDirectory, tarCodec } from "../../image/artifacts.ts";
import { directory, instanceFiles } from "../../pylon-vm/instance-layout.ts";
import { linksFail, tempDir } from "../../test-support/kit.ts";
import type { Sandbox } from "./pylon-guest.ts";
import type { ImageId, ProjectId, TemplateId } from "../../foundation/ids.ts";

const template: TemplateId = "tpl-0123456789ab";
const image: ImageId = "img-0123456789ab";

/** A state root holding a prepared build of `template`, and a fork that lists it until it is destroyed. */
async function preparedBuild(t: TestContext, statesBeforePrepared: string[] = []) {
  const root = await tempDir("nexus-tpl-publish-", t);
  const stateRoot = join(root, "state");
  const dir = directory(stateRoot, "templates", template);
  await mkdir(dir, { recursive: true });
  await writeFile(instanceFiles(dir).disk, "prepared template disk");
  const actions: string[] = [];
  const sandbox = (async (action: { action: string }) => {
    actions.push(action.action);
    if (action.action === "list") return existsSync(dir) ? [{ name: template, labels: { "nexus.image": image }, status: { name: template, state: statesBeforePrepared.shift() ?? "prepared" } }] : [];
    if (action.action === "destroy") {
      await rm(dir, { recursive: true, force: true });
      return { name: template, destroyed: true };
    }
    throw new Error(`unexpected ${action.action}`);
  }) as unknown as Sandbox;
  const store = artifactDirectory(join(root, "artifacts"), tarCodec);
  const prepare = {
    config: { version: 1 as const, diskGiB: 8, image: join(root, "artifacts", image), workspace: "/home/user/workspace", setup: [], retrySetup: false, resume: [], services: {} },
    boot: { resources: { cpus: 2, memoryGiB: 4 }, allowedHosts: [], secrets: {}, ssh: null, files: [], beforeSetupHooks: [], besideSetupHooks: [], publicUrls: {}, hostBridge: null },
    manifest: { id: template, key: { project: "p" as ProjectId, image, setupHash: "h".repeat(64) }, commit: "c0ffee" },
  };
  const disk = instanceFiles(dir).disk;
  return { store, actions, disk, build: () => buildTemplate(stateRoot, sandbox, store, prepare, AbortSignal.timeout(10_000)) };
}

test("a build publishes its prepared disk as a hard link, with no sha256 until an export asks for one", async (t) => {
  const { store, actions, disk, build } = await preparedBuild(t);
  const built = (await stat(disk)).ino;
  await build();
  const published = join(store.path(template), "disk.qcow2");
  assert.equal((await stat(published)).ino, built, "the store holds the build's own disk, not a copy");
  assert.equal(existsSync(disk), false, "the destroy after the publish removes only the build's name for it");
  assert.equal(await readFile(published, "utf8"), "prepared template disk");
  const manifest = await store.manifest(template);
  assert.ok(manifest !== null && !("sha256" in manifest), JSON.stringify(manifest));
  assert.deepEqual(actions, ["list", "destroy"]);
});

test("a build whose store is on another filesystem than its state root publishes a copy", async (t) => {
  const { store, disk, build } = await preparedBuild(t);
  const built = (await stat(disk)).ino;
  await linksFail("EXDEV", build);
  const published = join(store.path(template), "disk.qcow2");
  assert.notEqual((await stat(published)).ino, built);
  assert.equal(await readFile(published, "utf8"), "prepared template disk");
});

test("a build replayed while its prepare still checkpoints waits for it and publishes it, rather than destroying it", async (t) => {
  const { store, actions, build } = await preparedBuild(t, ["stopping", "stopping"]);
  await build();
  assert.equal(await readFile(join(store.path(template), "disk.qcow2"), "utf8"), "prepared template disk");
  assert.deepEqual(actions, ["list", "list", "list", "destroy"]);
});
