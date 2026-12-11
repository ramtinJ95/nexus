/**
 * A drop request against a bundle the node was asked to hold again after the request arrived, by a put or a copy from a
 * peer, and a request's deletes running side by side.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startProbe } from "./server.ts";
import { artifactCleanup, dropsAtOnce } from "./artifacts-route.ts";
import { nodeSecrets } from "./config.ts";
import { artifactDirectory, bundleArchive, fileCodec, type ArtifactDirectory } from "../image/artifacts.ts";
import { connectProbe } from "../protocol/client.ts";
import { envelope } from "../control/reconcile.ts";
import { tempDir } from "../test-support/kit.ts";
import { noSessionWake } from "../test-support/session-hooks.ts";
import type { VmBackend } from "../backends/backend.ts";
import type { BundleManifest } from "../protocol/images.ts";
import type { JobStatus } from "../protocol/jobs.ts";
import type { BundleId, NodeName, PortableArtifactId, TailnetNodeId } from "../foundation/ids.ts";

const node = "test-node" as NodeName;
const peerNode = "peer-node" as NodeName;
const controlPlane = "nCONTROL" as TailnetNodeId;
const peer = "nPEER" as TailnetNodeId;
const first: BundleId = "bnd-000000000001";
const second: BundleId = "bnd-000000000002";
/** As many bundles as a request deletes at once, `first` among them, so while their deletes are held the request's next item waits for its turn. */
const ahead: BundleId[] = [first, ...Array.from({ length: dropsAtOnce - 1 }, (_, i): BundleId => `bnd-0000000001${i.toString(16).padStart(2, "0")}`)];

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
  const importing = new Map<PortableArtifactId, ReturnType<typeof gate>>();
  const backend: VmBackend = {
    ensureRunning: fail, ensurePaused: fail, sessionWake: noSessionWake, ensureDeleted: fail, buildTemplate: fail, buildImage: fail, guest: fail,
    list: async () => [], state: async () => "absent", updateSecret: async () => [],
    gitSsh: false, nestedVirtualization: false, eventJournal: null, hostBridge: null, storage: null, processes: async () => null,
    artifacts: {
      list: () => store.list(), has: async (id) => (await store.manifest(id)) !== null, manifest: (id) => store.manifest(id),
      export: (id) => store.export(id),
      async import(manifest, stream, signal) {
        const result = await store.import(manifest, stream, signal);
        await importing.get(manifest.id)?.pass();
        return result;
      },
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
  /** Holds the import of `id` open once the bundle is kept, before the put that imports it answers. */
  function holdImport(id: PortableArtifactId) {
    const waiting = gate(t);
    importing.set(id, waiting);
    return waiting;
  }
  return { store, backend, holdDrop, holdImport };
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
  for (const id of [...ahead, second]) await publishBundle(source.store, id);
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

/** Holds the delete of every bundle in `ahead`, so a request that names them first leaves its next item waiting for a turn. */
async function holdAhead(local: Awaited<ReturnType<typeof storeBackend>>, request: () => Promise<unknown>) {
  const drops = ahead.map((id) => local.holdDrop(id));
  const dropping = request();
  await Promise.all(drops.map((drop) => deleteRunning(drop, dropping)));
  return () => { for (const drop of drops) drop.release(); };
}

for (const [how, heldBefore] of [["found held", true], ["imported", false]] as const) {
  test(`a drop request whose first deletes are still running skips a bundle a put ${how} meanwhile`, async (t) => {
    const { client, local, put, holds } = await setup(t);
    for (const id of ahead) await put(id);
    if (heldBefore) await put(second);
    const dropping = client.dropArtifacts([...ahead, second]);
    const release = await holdAhead(local, () => dropping);
    await put(second);
    release();
    const { outcomes } = await dropping;
    for (const id of ahead) assert.equal(outcomes[id]?.state, "deleted");
    const skipped = outcomes[second];
    assert.ok(skipped?.state === "skipped" && putAgain.test(skipped.reason), JSON.stringify(skipped));
    assert.equal(await holds(second), true, "the start's bundle is still on the node");
  });

  test(`a drop request whose first deletes are still running skips a bundle a copy from a peer ${how} meanwhile`, async (t) => {
    const { client, local, put, fetch, holds } = await setup(t);
    for (const id of ahead) await put(id);
    if (heldBefore) await put(second);
    const dropping = client.dropArtifacts([...ahead, second]);
    const release = await holdAhead(local, () => dropping);
    assert.equal((await fetch(second)).state, "succeeded");
    release();
    const { outcomes } = await dropping;
    for (const id of ahead) assert.equal(outcomes[id]?.state, "deleted");
    const skipped = outcomes[second];
    assert.ok(skipped?.state === "skipped" && putAgain.test(skipped.reason), JSON.stringify(skipped));
    assert.equal(await holds(second), true, "the moved pylon's bundle is still on the node");
  });
}

test("a drop request that arrives after the put deletes the bundle, while an older request still running skips it", async (t) => {
  const { client, local, put, holds } = await setup(t);
  for (const id of ahead) await put(id);
  const older = client.dropArtifacts([...ahead, second]);
  const release = await holdAhead(local, () => older);
  await put(second);
  const newer = await client.dropArtifacts([second]);
  assert.equal(newer.outcomes[second]?.state, "deleted");
  assert.equal(await holds(second), false);
  release();
  assert.equal((await older).outcomes[second]?.state, "skipped");
});

test("a request deletes its distinct artifacts at most dropsAtOnce at a time, and answers each in the shape a one-at-a-time delete did", async () => {
  const ids = Array.from({ length: 2 * dropsAtOnce }, (_, i): BundleId => `bnd-0000000002${i.toString(16).padStart(2, "0")}`);
  const held = new Set<PortableArtifactId>(ids.slice(1));
  let running = 0, most = 0, hasCalls = 0, listCalls = 0;
  const artifacts: VmBackend["artifacts"] = {
    list: async () => { listCalls++; return [...held]; },
    has: async (id) => { hasCalls++; return held.has(id); },
    manifest: async () => null, export: () => assert.fail("no export"), import: () => assert.fail("no import"),
    bytes: async (id) => held.has(id) ? 10 : null,
    async drop(id) {
      running++;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 20));
      running--;
      if (id === ids[2]) throw new Error(`${id} is still needed by pylon pylon-th-1`);
      held.delete(id);
    },
  };
  const request = artifactCleanup(artifacts, () => undefined).arrived();
  const outcomes = await request.drop([...ids, ids[1]!]);
  request.end();
  assert.equal(most, dropsAtOnce);
  assert.deepEqual(Object.keys(outcomes), ids, "one answer for each distinct ID, in the order asked");
  assert.deepEqual(outcomes[ids[0]!], { state: "gone" });
  assert.deepEqual(outcomes[ids[2]!], { state: "skipped", reason: `${ids[2]} is still needed by pylon pylon-th-1` });
  for (const id of ids.slice(1)) if (id !== ids[2]) assert.deepEqual(outcomes[id], { state: "deleted", bytes: 10 });
  assert.deepEqual([listCalls, hasCalls], [0, ids.length], "each item asks only whether the node holds its own ID");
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

test("a request deletes every template before any image, whatever order it names them in, so an image its templates held still goes", async () => {
  const image = "img-000000000301" as PortableArtifactId, template = "tpl-000000000301" as PortableArtifactId;
  const held = new Set<PortableArtifactId>([image, template]);
  const artifacts: VmBackend["artifacts"] = {
    list: async () => [...held], has: async (id) => held.has(id),
    manifest: async () => null, export: () => assert.fail("no export"), import: () => assert.fail("no import"),
    bytes: async (id) => held.has(id) ? 10 : null,
    async drop(id) {
      // As the pylon-vm backend does: an image is refused while a template over it is held.
      if (id === image && held.has(template)) throw new Error(`${image} is still needed by template ${template}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      held.delete(id);
    },
  };
  const request = artifactCleanup(artifacts, () => undefined).arrived();
  assert.deepEqual(await request.drop([image, template]), { [image]: { state: "deleted", bytes: 10 }, [template]: { state: "deleted", bytes: 10 } });
  request.end();
});

test("a drop request that arrives while a put of the bundle is still importing skips it, though the put answers before the request reads its list", async (t) => {
  const { connect, local, put, holds, holdWhois } = await setup(t);
  const importing = local.holdImport(second);
  const putting = put(second);
  await importing.running;
  const whois = holdWhois();
  const dropping = connect().dropArtifacts([second]);
  await whois.running;
  importing.release();
  await putting;
  whois.release();
  const skipped = (await dropping).outcomes[second];
  assert.ok(skipped?.state === "skipped" && putAgain.test(skipped.reason), JSON.stringify(skipped));
  assert.equal(await holds(second), true, "the bundle the put answered for is still on the node");
});
