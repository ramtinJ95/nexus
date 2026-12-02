/** A drop request against a bundle the node was asked to hold again after the request arrived, by a put or a copy from a peer. */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startProbe } from "./server.ts";
import { nodeSecrets } from "./config.ts";
import { artifactDirectory, bundleArchive, fileCodec, type ArtifactDirectory } from "../image/artifacts.ts";
import { connectProbe } from "../protocol/client.ts";
import { envelope } from "../control/reconcile.ts";
import { tempDir } from "../test-support/kit.ts";
import type { VmBackend } from "../backends/backend.ts";
import type { BundleManifest } from "../protocol/images.ts";
import type { JobStatus } from "../protocol/jobs.ts";
import type { BundleId, NodeName, PortableArtifactId, TailnetNodeId } from "../ids.ts";

const node = "test-node" as NodeName;
const peerNode = "peer-node" as NodeName;
const controlPlane = "nCONTROL" as TailnetNodeId;
const peer = "nPEER" as TailnetNodeId;
const first: BundleId = "bnd-000000000001";
const second: BundleId = "bnd-000000000002";

/** A wait the test holds open: `running` settles once something enters it, and `release` lets it go on. */
function gate(t: TestContext) {
  let entered!: () => void;
  let release!: () => void;
  const running = new Promise<void>((resolve) => { entered = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  // A failed assertion still lets it go, or the probe's close would wait for the request held in it.
  t.after(release);
  return { running, release, pass: () => { entered(); return released; } };
}

/** A node's real artifact store, whose drop of an ID can be held open until the test lets it go. */
async function storeBackend(t: TestContext, prefix: string) {
  const store = artifactDirectory(await tempDir(prefix, t), fileCodec("disk"));
  const fail = (): never => { throw new Error("no pylon here"); };
  const held = new Map<PortableArtifactId, ReturnType<typeof gate>>();
  const backend: VmBackend = {
    ensureRunning: fail, ensurePaused: fail, ensureDeleted: fail, buildTemplate: fail, buildImage: fail, guest: fail,
    list: async () => [], state: async () => "absent", updateSecret: async () => [],
    gitSsh: false, nestedVirtualization: false, eventJournal: null, hostBridge: null, storage: null, processes: async () => null,
    artifacts: {
      list: () => store.list(), has: async (id) => (await store.manifest(id)) !== null, manifest: (id) => store.manifest(id),
      export: (id) => store.export(id), import: (manifest, stream, signal) => store.import(manifest, stream, signal),
      bytes: async (id) => existsSync(store.path(id)) ? 1 : null,
      async drop(id) {
        await held.get(id)?.pass();
        await store.drop(id, []);
      },
    },
  };
  function holdDrop(id: PortableArtifactId) {
    const waiting = gate(t);
    held.set(id, waiting);
    return waiting;
  }
  return { store, backend, holdDrop };
}

async function publishBundle(store: ArtifactDirectory, id: BundleId): Promise<BundleManifest> {
  return store.publish(id, async (dir) => {
    await writeFile(join(dir, bundleArchive), `the setup of ${id}`);
    return { bytes: 1, builtAt: "2027-01-01T00:00:00.000Z" };
  }, AbortSignal.timeout(10_000));
}

async function archiveOf(store: ArtifactDirectory, id: BundleId): Promise<{ manifest: BundleManifest; archive: Buffer }> {
  const { manifest, stream } = await store.export(id);
  return { manifest: manifest as BundleManifest, archive: Buffer.concat(await stream.toArray()) };
}

/** The node under test, and a peer that holds each bundle, which the node's fetch-artifact copies from. */
async function setup(t: TestContext) {
  const local = await storeBackend(t, "nexus-drop-fence-node-");
  const source = await storeBackend(t, "nexus-drop-fence-peer-");
  const holder = await startProbe({
    node: peerNode, host: "127.0.0.1", port: 0, auth: { controlPlane, peers: [peer] }, whois: async () => peer,
    backend: source.backend, secrets: nodeSecrets({ value: () => undefined, names: () => [] }), log: () => undefined,
  });
  t.after(() => holder.close());
  let whoisHeld: ReturnType<typeof gate> | null = null;
  const probe = await startProbe({
    node, host: "127.0.0.1", port: 0, auth: { controlPlane, peers: [peer] },
    // The holder answers as the configured peer, and every other caller is the control plane.
    async whois(_address, port) {
      if (port === holder.port) return peer;
      const held = whoisHeld;
      whoisHeld = null;
      await held?.pass();
      return controlPlane;
    },
    peerAddress: () => ({ host: "127.0.0.1", port: holder.port }),
    backend: local.backend, secrets: nodeSecrets({ value: () => undefined, names: () => [] }), log: () => undefined,
  });
  t.after(() => probe.close());
  const connect = () => connectProbe(node, "127.0.0.1", "nPROBE" as TailnetNodeId, { port: probe.port, whois: async () => "nPROBE" as TailnetNodeId });
  const client = connect();
  for (const id of [first, second]) await publishBundle(source.store, id);
  const put = async (id: BundleId) => { const { manifest, archive } = await archiveOf(source.store, id); await client.putBundle(manifest, archive); };
  const fetch = async (id: BundleId): Promise<JobStatus> => {
    const { manifest } = await archiveOf(source.store, id);
    const env = envelope({ kind: "fetch-artifact", artifact: id, from: peerNode, sha256: manifest.sha256 }, node, Date.now());
    await client.submit(env);
    for (;;) {
      const status = await client.job(env.jobId);
      if (status !== "unknown" && status.state !== "running") return status;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const holds = async (id: BundleId) => (await local.store.list()).includes(id) && existsSync(join(local.store.path(id), bundleArchive));
  /** Holds the next connection from the control plane in its whois. The probe asks whois once a connection, so only a new one's first request waits. */
  const holdWhois = () => (whoisHeld = gate(t));
  return { client, connect, local, put, fetch, holds, holdWhois };
}

/** Settles once the held delete runs, and fails if the request ends without reaching it. */
const deleteRunning = (gate: { running: Promise<void> }, request: Promise<unknown>) =>
  Promise.race([gate.running, request.then((reply) => assert.fail(`the request ended before its held delete ran: ${JSON.stringify(reply)}`))]);

const putAgain = /^bnd-000000000002 was put on this node again after the request to delete it arrived$/;

for (const [how, heldBefore] of [["found held", true], ["imported", false]] as const) {
  test(`a drop request whose first delete is still running skips a bundle a put ${how} meanwhile`, async (t) => {
    const { client, local, put, holds } = await setup(t);
    await put(first);
    if (heldBefore) await put(second);
    const firstDrop = local.holdDrop(first);
    const dropping = client.dropArtifacts([first, second]);
    await deleteRunning(firstDrop, dropping);
    await put(second);
    firstDrop.release();
    const { outcomes } = await dropping;
    assert.equal(outcomes[first]?.state, "deleted");
    const skipped = outcomes[second];
    assert.ok(skipped?.state === "skipped" && putAgain.test(skipped.reason), JSON.stringify(skipped));
    assert.equal(await holds(second), true, "the start's bundle is still on the node");
  });

  test(`a drop request whose first delete is still running skips a bundle a copy from a peer ${how} meanwhile`, async (t) => {
    const { client, local, put, fetch, holds } = await setup(t);
    await put(first);
    if (heldBefore) await put(second);
    const firstDrop = local.holdDrop(first);
    const dropping = client.dropArtifacts([first, second]);
    await deleteRunning(firstDrop, dropping);
    assert.equal((await fetch(second)).state, "succeeded");
    firstDrop.release();
    const { outcomes } = await dropping;
    assert.equal(outcomes[first]?.state, "deleted");
    const skipped = outcomes[second];
    assert.ok(skipped?.state === "skipped" && putAgain.test(skipped.reason), JSON.stringify(skipped));
    assert.equal(await holds(second), true, "the moved pylon's bundle is still on the node");
  });
}

test("a drop request that arrives after the put deletes the bundle, while an older request still running skips it", async (t) => {
  const { client, local, put, holds } = await setup(t);
  await put(first);
  const firstDrop = local.holdDrop(first);
  const older = client.dropArtifacts([first, second]);
  await deleteRunning(firstDrop, older);
  await put(second);
  const newer = await client.dropArtifacts([second]);
  assert.equal(newer.outcomes[second]?.state, "deleted");
  assert.equal(await holds(second), false);
  firstDrop.release();
  assert.equal((await older).outcomes[second]?.state, "skipped");
});

for (const how of ["put", "copy from a peer"] as const) {
  test(`a ${how} beside the running delete of the same bundle waits for it, then imports it again, so the node holds what it answered for`, async (t) => {
    const { client, local, put, fetch, holds } = await setup(t);
    await put(second);
    const secondDrop = local.holdDrop(second);
    const dropping = client.dropArtifacts([second]);
    await deleteRunning(secondDrop, dropping);
    let answered = false;
    const asking = (how === "put" ? put(second) : fetch(second).then((status) => assert.equal(status.state, "succeeded"))).then(() => { answered = true; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(answered, false, "it waits for the delete already running");
    secondDrop.release();
    await asking;
    assert.equal((await dropping).outcomes[second]?.state, "deleted");
    assert.equal(await holds(second), true, "the delete ran first and the bundle was imported after it");
  });
}

test("a drop request still waiting to learn its caller skips a bundle put meanwhile", async (t) => {
  const { connect, put, holds, holdWhois } = await setup(t);
  await put(second);
  const whois = holdWhois();
  // A client of its own, so the drop opens a connection whose whois is held rather than reusing the put's.
  const dropping = connect().dropArtifacts([second]);
  await whois.running;
  await put(second);
  whois.release();
  const skipped = (await dropping).outcomes[second];
  assert.ok(skipped?.state === "skipped" && putAgain.test(skipped.reason), JSON.stringify(skipped));
  assert.equal(await holds(second), true);
});
