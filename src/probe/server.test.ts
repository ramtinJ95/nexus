import { test } from "node:test";
import { createHash } from "node:crypto";
import { connect } from "node:net";
import assert from "node:assert/strict";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { isDeepStrictEqual, promisify } from "node:util";
import { Agent as HttpAgent, createServer, request } from "node:http";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startProbe, type Probe, type ProbeOptions } from "./server.ts";
import { nodeSecrets, parseProbeConfig, probeAuth } from "./config.ts";
import { parseSecretsEnv } from "../node-base/secrets-env.ts";
import { readControlPlane } from "../deploy/control-plane.ts";
import type { ArtifactId, CheckpointId, ImageId, JobId, LiveHash, NodeName, PortableArtifactId, PylonId, TailnetNodeId, TemplateId } from "../foundation/ids.ts";
import { jobDeadlineMs, JobFailure, type Job, type JobEnvelope, type JobStatus } from "../protocol/jobs.ts";
import { gitPollMs, type DeclaredOutput, type GitFacts, type NodeObservation, type ProbeEvent, type ServiceFact } from "../protocol/observations.ts";
import { maxMessageChars, type PylonCommand } from "../protocol/commands.ts";
import { streamPath, streamProtocol, type ByteStream } from "../protocol/streams.ts";
import { fetchArtifact } from "../protocol/artifacts.ts";
import { connectProbe } from "../protocol/client.ts";
import { probeRoutes, type CallerRole, type ProbeRoute } from "../protocol/routes.ts";
import { envelope, ingest } from "../control/reconcile.ts";
import { processStream } from "../backends/process-stream.ts";
import { type BackendPylon, type Guest, type VmBackend } from "../backends/backend.ts";
import { fakeTailscale, nodeHost, viaGateway } from "../test-support/fake-tailscale.ts";
import type { BootInputs } from "../protocol/spawn.ts";
import type { ProjectId } from "../foundation/ids.ts";
import { Agent, fetch as undiciFetch } from "undici";

/**
 * A request on a connection of its own. The probe asks whois once a connection, and `callAs` stands in for another
 * machine, which calls on another connection, so no request here reuses one an earlier caller opened.
 */
const ownConnection = new Agent().compose((dispatch) => (options, handler) => dispatch({ ...options, reset: true }, handler));
const fetch = (url: string, init: Parameters<typeof undiciFetch>[1] = {}) => undiciFetch(url, { ...init, dispatcher: ownConnection });
import type { ArtifactManifest, BundleManifest, HashedManifest, ImageManifest, TemplateManifest } from "../protocol/images.ts";
import { coreError, coreNotRunning, coreOk, coreRequest, fakeCore, fakeGuest, type FakeTerminal } from "../test-support/fake-guest.ts";
import { noSessionWake } from "../test-support/session-hooks.ts";
import { ensureCore } from "../guest-contract.ts";
import { checkoutReader } from "../checkout-files.ts";
import type { HostBridge, HostBridgeAnswer } from "../host-bridge.ts";
import { freePort, listening, tempDir, testImage, until, watch } from "../test-support/kit.ts";
import { acpBridge, outputsDir, sessionsFile, workersDir } from "../../images/pylon/nexus-contract.ts";

const node = "test-node" as NodeName;
const controlPlane = "nCONTROL" as TailnetNodeId;
const peer = "nPEER" as TailnetNodeId;
const probeNodeId = "nPROBE" as TailnetNodeId;
const pylonId = "pylon-unit" as PylonId;
const image: ImageId = "img-000000000000";
const boot: BootInputs = {
  pylonId, image, source: { kind: "fresh", preSetup: null },
  resources: { cpus: 1, memoryGiB: 1, diskGiB: 1 },
  network: { allowedHosts: [], secrets: [] },
  repo: { kind: "clone", url: "git@example.com:r.git", checkout: { branch: "main", commit: "c0ffee" } },
  dotfiles: { repo: "https://example.com/dotfiles.git", ref: "main" },
};
const spawnJob: Job = { kind: "spawn", pylonId, boot, live: { previews: [], overlay: [] }, liveHash: "hash-1" as LiveHash };
const template: TemplateId = "tpl-000000000000";
const templateManifest = (sha256: string): TemplateManifest & { sha256: string } => ({
  id: template, key: { project: "p" as ProjectId, image, setupHash: "h" }, commit: "c0ffee", builtAt: "2027-01-01T00:00:00.000Z", sha256,
});

/** An in-memory backend. `gate` holds every lifecycle call until it is released or the job's signal aborts. */
function fakeBackend(guest: Guest | null = null) {
  const pylons = new Map<PylonId, BackendPylon>();
  const calls: string[] = [];
  const offered = new Map<PortableArtifactId, { manifest: HashedManifest; body: string }>();
  const imported = new Map<PortableArtifactId, { manifest: ArtifactManifest; body: string }>();
  /** Each secret update the backend was asked for, and the pylons it then fails to reach. */
  const secretUpdates: [string, PylonId | null][] = [];
  const unreachable: PylonId[] = [];
  const relaunches: boolean[] = [];
  const pendingRelaunch = new Set<PylonId>();
  let gate: PromiseWithResolvers<void> | null = null;
  const held = (signal: AbortSignal) => gate === null ? Promise.resolve() : new Promise<void>((resolve, reject) => {
    gate!.promise.then(resolve);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const backend: VmBackend = {
    async ensureRunning(b, _live, signal) {
      await held(signal);
      if (pylons.get(b.pylonId)?.vm === "stopped") pendingRelaunch.add(b.pylonId);
      pylons.set(b.pylonId, { pylonId: b.pylonId, vm: "running", checkpoint: null, image: b.image, bootedAt: "2027-01-01T00:00:00Z" });
    },
    sessionWake: guest === null ? noSessionWake : (id: PylonId) => ({
      log: async () => {},
      mark: {
        pending: async () => {
          const isPending = pendingRelaunch.has(id);
          relaunches.push(isPending);
          return isPending;
        },
        clear: async () => { pendingRelaunch.delete(id); },
        lastRecorded: async () => null,
      },
    }),
    async ensurePaused(id, checkpoint, signal) {
      await held(signal);
      pylons.set(id, { pylonId: id, vm: "stopped", checkpoint, image, sessions: null });
    },
    async ensureDeleted(id, signal) {
      await held(signal);
      pylons.delete(id);
    },
    async list() { return [...pylons.values()]; },
    async state(id) { return pylons.get(id)?.vm ?? "absent"; },
    async buildTemplate(id) { calls.push(`build-template ${id}`); },
    async buildImage(id, _recipe, on) { calls.push(`build-image ${id} on ${on}`); },
    guest: () => guest ?? {
      exec: () => Promise.reject(new Error("this test has no guest")),
      stream: () => Promise.reject(new Error("this test has no guest")),
      writeFiles: () => Promise.reject(new Error("this test has no guest")),
      services: () => Promise.reject(new Error("this test has no guest")),
      startService: () => Promise.reject(new Error("this test has no guest")),
      linkPort: () => Promise.reject(new Error("this test has no guest")),
      unlinkPort: () => Promise.reject(new Error("this test has no guest")),
      previewOrigin: () => { throw new Error("this test has no guest"); },
    },
    gitSsh: false, nestedVirtualization: false, eventJournal: null, hostBridge: null, storage: null, processes: async () => null,
    async updateSecret(name, only) {
      secretUpdates.push([name, only]);
      return unreachable.map((id) => ({ pylonId: id, reason: "its controller did not answer" }));
    },
    artifacts: {
      list: async () => [image, ...offered.keys(), ...imported.keys()],
      has: async (id) => id === image || offered.has(id) || imported.has(id),
      manifest: async (id) => imported.get(id)?.manifest ?? offered.get(id)?.manifest ?? null,
      async export(id) {
        const held = offered.get(id) ?? assert.fail(`export of ${id}, which the fake does not hold`);
        return { manifest: held.manifest, stream: Readable.from([Buffer.from(held.body)]) };
      },
      async import(manifest, stream) { imported.set(manifest.id, { manifest, body: Buffer.concat(await stream.toArray()).toString() }); },
      async drop(id) { calls.push(`drop ${id}`); },
      bytes: async () => null,
    },
  };
  return {
    backend, pylons, calls, imported, secretUpdates, unreachable, relaunches,
    offer(manifest: HashedManifest, body: string) { offered.set(manifest.id, { manifest, body }); },
    hold() { gate = Promise.withResolvers(); }, release() { gate?.resolve(); gate = null; },
  };
}

async function setup(t: import("node:test").TestContext, overrides: Partial<ProbeOptions> = {}, guest: Guest | null = null) {
  const fake = fakeBackend(guest);
  let caller: TailnetNodeId | null = controlPlane;
  const probe: Probe = await startProbe({
    node, host: "127.0.0.1", port: 0,
    auth: { controlPlane, peers: [peer] },
    whois: async () => caller,
    backend: fake.backend,
    secrets: nodeSecrets({ value: () => undefined, names: () => [] }),
    ...overrides,
  });
  t.after(() => probe.close());
  /** A client of its own, whose calls open their own connections, as another machine's would. */
  const connect = () => connectProbe(node, "127.0.0.1", probeNodeId, { port: probe.port, whois: async () => probeNodeId });
  const client = connect();
  const base = `http://127.0.0.1:${probe.port}`;
  return { fake, probe, client, connect, base, callAs(id: TailnetNodeId | null) { caller = id; } };
}

async function finished(client: ReturnType<typeof connectProbe>, jobId: JobId): Promise<JobStatus> {
  for (;;) {
    const status = await client.job(jobId);
    assert.notEqual(status, "unknown");
    if (status !== "unknown" && status.state !== "running") return status;
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("callers that are not the configured node get 403", async (t) => {
  const { base, callAs } = await setup(t);
  callAs(null);
  assert.equal((await fetch(`${base}/v1/jobs/x`)).status, 403);
  callAs(peer);
  assert.equal((await fetch(`${base}/v1/jobs/x`)).status, 403);
  assert.equal((await fetch(`${base}/v1/observe`)).status, 403);
  assert.equal((await fetch(`${base}/v1/artifacts/img-1`)).status, 400, "a fetch names the sha256 it wants");
  assert.equal((await fetch(`${base}/v1/artifacts/img-1?sha256=${"0".repeat(64)}`)).status, 404, "a peer may reach the artifacts route, and this node holds no img-1");
  callAs(controlPlane);
  assert.equal((await fetch(`${base}/v1/artifacts/img-1`)).status, 403);
  assert.equal((await fetch(`${base}/v1/jobs/x`)).status, 404);
});

test("the probe trusts the control plane control-plane.json names, and no other", async (t) => {
  const dir = await tempDir("nexus-control-plane-", t);
  const moved = "nMOVED" as TailnetNodeId;
  const controlPlaneFile = join(dir, "control-plane.json");
  await writeFile(controlPlaneFile, JSON.stringify({ tailnetNodeId: moved, url: "http://100.64.0.9:7470/" }));
  const config = parseProbeConfig(JSON.stringify({
    node, listen: { host: "100.64.0.7" }, auth: { peers: [peer] },
    backend: { kind: "pylon-vm", stateRoot: "/var/lib/nexus/pylons", artifacts: "/var/lib/nexus/artifacts" },
    secretsFile: "/etc/nexus/secrets.env",
  }));
  const { base, callAs } = await setup(t, { auth: probeAuth(config, await readControlPlane(controlPlaneFile)) });
  callAs(controlPlane);
  assert.equal((await fetch(`${base}/v1/jobs/x`)).status, 403);
  callAs(moved);
  assert.equal((await fetch(`${base}/v1/jobs/x`)).status, 404);
});

test("each route of the table answers only its caller role, and refuses every other caller with 403", async (t) => {
  const { base, probe, callAs } = await setup(t);
  const params: Record<string, string> = { jobId: "job-x", pylonId: "pylon-x", artifact: image, name: "NOT_A_SECRET", pylon: "pylon-x" };
  const status = async (route: ProbeRoute): Promise<number> => {
    const path = route.path.replace(/\{(\w+)\}/g, (_, key: string) => params[key]!);
    if (route.upgrade !== undefined) {
      const socket = connect(probe.port, "127.0.0.1");
      socket.write(`${route.method} ${path}?request=${encodeURIComponent(JSON.stringify({ argv: ["true"] }))} HTTP/1.1\r\nhost: probe\r\nconnection: upgrade\r\nupgrade: ${route.upgrade}\r\n\r\n`);
      const [head] = await once(socket, "data") as [Buffer];
      socket.destroy();
      return Number(/^HTTP\/1\.1 (\d+)/.exec(head.toString())![1]);
    }
    const left = new AbortController();
    const body = route === probeRoutes.command ? JSON.stringify({ kind: "exec", argv: ["true"], cwd: "/", timeoutMs: 1000 }) : null;
    const res = await fetch(`${base}${path}`, { method: route.method, body, signal: left.signal });
    left.abort();
    return res.status;
  };
  const answered: Record<keyof typeof probeRoutes, number> = {
    submit: 400, job: 404, observe: 200, command: 409, readGit: 409, stream: 409, manifest: 404, putSecret: 404, putPylonSecret: 400, dropPylonSecrets: 204, putPeers: 400,
    health: process.platform === "linux" ? 200 : 500, artifactUsage: 200, dropArtifacts: 400, wakeDeployer: 404, fetchArtifact: 400, putBundle: 400,
  };
  const callers: [CallerRole | null, TailnetNodeId | null][] = [["control-plane", controlPlane], ["peer-probe", peer], [null, "nSTRANGER" as TailnetNodeId], [null, null]];
  for (const [name, route] of Object.entries(probeRoutes) as [keyof typeof probeRoutes, ProbeRoute][]) {
    for (const [role, caller] of callers) {
      callAs(caller);
      assert.equal(await status(route), role === route.role ? answered[name] : 403, `${route.method} ${route.path} as ${caller ?? "an unknown caller"}`);
    }
  }
});

test("the probe answers GET /v1/health from its own host with its commit, before any caller check", async (t) => {
  const { base, callAs } = await setup(t);
  callAs(null);
  const res = await fetch(`${base}/v1/health`);
  assert.deepEqual([res.status, await res.json()], [200, { commit: null }], "a checkout runs as no commit");
  assert.equal((await fetch(`${base}/v1/health?x`)).status, 404, "only the exact path is the health answer");
});

test("an upgrade is authorized by its path's role like any request, then reaches only a route that upgrades to its protocol", async (t) => {
  const { probe, callAs } = await setup(t);
  const upgrade = async (path: string, protocol = "nexus-stream") => {
    const socket = connect(probe.port, "127.0.0.1");
    socket.write(`GET ${path} HTTP/1.1\r\nhost: probe\r\nconnection: upgrade\r\nupgrade: ${protocol}\r\n\r\n`);
    const [head] = await once(socket, "data") as [Buffer];
    socket.destroy();
    return head.toString().split("\r\n\r\n");
  };
  const status = (answer: string[]) => answer[0]!.split("\r\n")[0];
  assert.deepEqual([status(await upgrade("/v1/other")), (await upgrade("/v1/other"))[1]], ["HTTP/1.1 404 Not Found", "no upgrade route /v1/other"]);
  callAs(peer);
  assert.equal(status(await upgrade("/v1/jobs/x")), "HTTP/1.1 403 Forbidden");
  assert.equal(status(await upgrade(`/v1/pylons/${pylonId}/stream`)), "HTTP/1.1 403 Forbidden");
  callAs(controlPlane);
  assert.deepEqual((await upgrade("/v1/jobs/x"))[1], "no upgrade route /v1/jobs/x for nexus-stream");
  assert.deepEqual((await upgrade(`/v1/pylons/${pylonId}/stream`, "websocket"))[1], `no upgrade route /v1/pylons/${pylonId}/stream for websocket`);
  assert.deepEqual((await upgrade(`/v1/pylons/${pylonId}/stream`))[1], `${pylonId} is absent, not running`, "the pylon is checked before the request is read");
});

test("a stream upgrade is served only with the table's method", async (t) => {
  const { probe, guestStreams } = await streaming(t);
  const upgrade = async (method: string) => {
    const socket = connect(probe.port, "127.0.0.1");
    socket.write(`${method} ${streamPath(pylonId, ["true"])} HTTP/1.1\r\nhost: probe\r\nconnection: upgrade\r\nupgrade: ${streamProtocol}\r\n\r\n`);
    const [head] = await once(socket, "data") as [Buffer];
    socket.destroy();
    return head.toString();
  };
  for (const method of ["POST", "PUT"]) {
    const refused = await upgrade(method);
    assert.match(refused, /^HTTP\/1\.1 404 /, method);
    assert.ok(refused.endsWith(`no upgrade route /v1/pylons/${pylonId}/stream for nexus-stream`), refused);
  }
  assert.equal(guestStreams.length, 0, "nothing started in the guest");
  assert.match(await upgrade("GET"), /^HTTP\/1\.1 101 /);
  assert.equal(guestStreams.length, 1);
});

test("a route on a pylon refuses a pylon that is not running before it reads the request", async (t) => {
  const { base } = await setup(t);
  const res = await fetch(`${base}/v1/pylons/${pylonId}/commands`, { method: "POST", body: "not a command" });
  assert.deepEqual([res.status, await res.text()], [409, `${pylonId} is absent, not running`]);
  assert.equal((await fetch(`${base}/v1/jobs/%E0`)).status, 400, "a path parameter that does not decode is the caller's error");
});

test("a method a route does not serve gets that route's answer: 405 or 404", async (t) => {
  const { base, callAs } = await setup(t);
  const answer = async (method: string, path: string) => {
    const res = await fetch(`${base}${path}`, { method });
    return [res.status, await res.text()];
  };
  assert.deepEqual(await answer("PATCH", "/v1/jobs/x"), [405, "PATCH is not allowed on /v1/jobs/x"]);
  assert.deepEqual(await answer("POST", "/v1/observe"), [404, "no route POST /v1/observe"]);
  assert.deepEqual(await answer("GET", "/v1/pylons/x/commands"), [404, "no route GET /v1/pylons/x/commands"]);
  assert.deepEqual(await answer("PUT", "/v1/manifests/img-000000000000"), [404, "no route PUT /v1/manifests/img-000000000000"]);
  assert.deepEqual(await answer("GET", "/v1/secrets/NEXUS_CHATGPT_TOKEN"), [405, "GET is not allowed on /v1/secrets/NEXUS_CHATGPT_TOKEN"]);
  assert.deepEqual(await answer("GET", "/v1/peers"), [405, "GET is not allowed on /v1/peers"]);
  assert.deepEqual(await answer("POST", "/v1/node-health"), [405, "POST is not allowed on /v1/node-health: node health is read-only"]);
  callAs(peer);
  assert.deepEqual(await answer("PUT", "/v1/artifacts/img-000000000000"), [404, "no route PUT /v1/artifacts/img-000000000000"]);
});

test("a peer's fetch of a checkpoint or of an artifact this node lacks is 404, and lists nothing", async (t) => {
  const { base, fake, callAs } = await setup(t);
  fake.pylons.set(pylonId, { pylonId, vm: "stopped", checkpoint: "ckpt-held-1", image, sessions: null });
  let lists = 0;
  fake.backend.artifacts.list = async () => { lists++; return [image]; };
  callAs(peer);
  const sha256 = "0".repeat(64);
  assert.equal((await fetch(`${base}/v1/artifacts/ckpt-held-1?sha256=${sha256}`)).status, 404, "a checkpoint never leaves its node");
  assert.equal((await fetch(`${base}/v1/artifacts/${template}?sha256=${sha256}`)).status, 404);
  assert.equal(lists, 0);
});

test("the control plane's list of peers replaces probe.json's, and only the control plane may put it", async (t) => {
  const { base, client, callAs } = await setup(t);
  const joined = "nJOINED" as TailnetNodeId;
  const artifacts = `${base}/v1/artifacts/img-1?sha256=${"0".repeat(64)}`;
  callAs(joined);
  assert.equal((await fetch(artifacts)).status, 403, "probe.json names only peer");
  assert.equal((await fetch(`${base}/v1/peers`, { method: "PUT", body: JSON.stringify([joined]) })).status, 403, "a node may not make itself a peer");
  callAs(controlPlane);
  await assert.rejects(client.putPeers(["not-a-node-id" as TailnetNodeId]), /HTTP 400/);
  await client.putPeers([joined]);
  callAs(joined);
  assert.equal((await fetch(artifacts)).status, 404, "a peer now, and this node holds no img-1");
  callAs(peer);
  assert.equal((await fetch(artifacts)).status, 403, "the control plane's list replaced probe.json's");
});

test("the client sends nothing, not even the request line, to a peer that whois does not name", async (t) => {
  const received: Buffer[] = [];
  const closed = Promise.withResolvers<void>();
  const server = createServer();
  server.on("connection", (socket) => socket.on("data", (chunk: Buffer) => received.push(chunk)).on("close", () => closed.resolve()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const impostor = connectProbe(node, "127.0.0.1", probeNodeId, { port, whois: async () => "nOTHER" as TailnetNodeId });
  await assert.rejects(impostor.putSecret("NEXUS_CHATGPT_TOKEN", "a-real-looking-token"), { code: "forbidden" });
  await closed.promise;
  assert.equal(Buffer.concat(received).length, 0, "the other node received no bytes");
});

test("a repeated jobId returns the job's current status", async (t) => {
  const { client, fake } = await setup(t);
  fake.hold();
  const env = envelope(spawnJob, node, Date.now());
  const first = await client.submit(env);
  assert.ok("accepted" in first && first.accepted.state === "running");
  assert.deepEqual(await client.submit(env), first);
  fake.release();
  const status = await finished(client, env.jobId);
  assert.equal(status.state, "succeeded");
  assert.deepEqual(await client.submit(env), { accepted: status });
  // An old envelope that the probe already accepted still answers with its status, not "expired".
  assert.deepEqual(await client.submit({ ...env, notAfter: new Date(Date.now() - 1).toISOString() }), { accepted: status });
});

test("one job per subject: a second gets busy", async (t) => {
  const { client, fake } = await setup(t);
  fake.hold();
  const pause = envelope({ kind: "pause", pylonId, checkpoint: "ckpt-unit-1" }, node, Date.now());
  await client.submit(pause);
  assert.deepEqual(await client.submit(envelope({ kind: "delete", pylonId }, node, Date.now())), { rejected: "busy", inFlight: pause.jobId });
  fake.release();
  assert.equal((await finished(client, pause.jobId)).state, "succeeded");
  const del = envelope({ kind: "delete", pylonId }, node, Date.now());
  assert.ok("accepted" in await client.submit(del));
});

test("an expired envelope is rejected and not recorded", async (t) => {
  const { client } = await setup(t);
  const env = envelope(spawnJob, node, Date.now() - 31_000);
  assert.deepEqual(await client.submit(env), { rejected: "expired" });
  assert.equal(await client.job(env.jobId), "unknown");
});

test("malformed envelopes and envelopes for another node are invalid", async (t) => {
  const { client, base } = await setup(t);
  const other = envelope(spawnJob, "elsewhere" as NodeName, Date.now());
  assert.deepEqual(await client.submit(other), { rejected: "invalid", message: `envelope is for elsewhere, this probe is ${node}` });
  const res = await fetch(`${base}/v1/jobs/abc`, { method: "PUT", body: JSON.stringify({ jobId: "abc" }) });
  assert.equal(res.status, 400);
  assert.equal(((await res.json()) as { rejected: string }).rejected, "invalid");
});

test("build and drop jobs reach the backend, and one that names a checkpoint or a path is refused at the door", async (t) => {
  const { client, fake } = await setup(t);
  const recipe = { files: [], pins: {} } as unknown as Extract<Job, { kind: "build-image" }>["recipe"];
  const inputs = { key: templateManifest("0".repeat(64)).key } as Extract<Job, { kind: "build-template" }>["inputs"];
  for (const job of [{ kind: "drop-artifact", artifact: image }, { kind: "build-template", template, inputs }, { kind: "build-image", image, recipe }] satisfies Job[]) {
    const env: JobEnvelope = envelope(job, node, Date.now());
    assert.ok("accepted" in await client.submit(env));
    assert.equal((await finished(client, env.jobId)).state, "succeeded", job.kind);
  }
  assert.deepEqual(fake.calls, [`drop ${image}`, `build-template ${template}`, `build-image ${image} on ${node}`]);
  const checkpoint = envelope({ kind: "drop-artifact", artifact: "ckpt-unit-1" } as unknown as Job, node, Date.now());
  assert.deepEqual(await client.submit(checkpoint), { rejected: "invalid", message: "envelope.job.artifact: expected an image, template or bundle ID, and no job drops a checkpoint" });
  const outside = [
    { kind: "drop-artifact", artifact: "tpl-x/../../pylons" },
    { kind: "fetch-artifact", artifact: "img-x/..", from: node, sha256: "0".repeat(64) },
    { kind: "build-template", template: "tpl-..", inputs },
    { kind: "build-image", image: "img-a/b", recipe },
    { ...spawnJob, boot: { ...spawnJob.boot, source: { kind: "template", template: "tpl-../../x" } } },
  ];
  for (const job of outside) {
    const reply = await client.submit(envelope(job as unknown as Job, node, Date.now()));
    assert.ok("rejected" in reply && reply.rejected === "invalid" && /^envelope\.job\.[a-z.]+: expected an? (image, template or bundle|template|image|artifact) ID/.test(reply.message ?? ""), JSON.stringify(reply));
  }
  assert.equal(fake.calls.length, 3, "nothing outside the store reached the backend");
});

test("a peer probe fetches an artifact as its manifest in a header and its archive as the body, and other bytes are refused unsent", async (t) => {
  const logged: string[] = [];
  const { probe, fake, callAs } = await setup(t, { log: (line) => logged.push(line) });
  const manifest = templateManifest("a".repeat(64));
  fake.offer(manifest, "archive bytes");
  const fetchAs = (answering: TailnetNodeId, artifact: PortableArtifactId = template, sha256 = manifest.sha256) =>
    fetchArtifact({ host: "127.0.0.1", port: probe.port }, artifact, sha256, { whois: async () => answering, peers: [probeNodeId] }, AbortSignal.timeout(60_000));
  callAs(peer);
  const copy = await fetchAs(probeNodeId);
  assert.ok("manifest" in copy);
  assert.deepEqual(copy.manifest, manifest);
  assert.equal(Buffer.concat(await copy.stream.toArray()).toString(), "archive bytes");
  const refusal = `this node holds ${template} with sha256 ${"a".repeat(64)}, and the fetch asks for ${"f".repeat(64)}`;
  assert.deepEqual(await fetchAs(probeNodeId, template, "f".repeat(64)), { refused: refusal });
  assert.deepEqual(logged.filter((line) => line.startsWith("artifact ")), [`artifact ${template}: refused a copy: ${refusal}`], "a refusal is logged with its reason, and no copy broke off");
  const encodingFor = (accept: string | undefined) => new Promise<string | undefined>((resolve, reject) => {
    request({ host: "127.0.0.1", port: probe.port, path: `/v1/artifacts/${template}?sha256=${manifest.sha256}`, headers: accept === undefined ? {} : { "accept-encoding": accept } }, (res) => {
      res.resume().on("end", () => resolve(res.headers["content-encoding"]));
    }).on("error", reject).end();
  });
  assert.deepEqual([await encodingFor("zstd"), await encodingFor(undefined)], ["zstd", undefined], "the probe compresses only for a peer that asks");
  await assert.rejects(fetchAs("nOTHER" as TailnetNodeId), { code: "forbidden" }, "the fetching probe checks who answered");
  await assert.rejects(fetchAs(probeNodeId, "tpl-ffffffffffff"), /HTTP 404: this node holds no image, template or bundle tpl-ffffffffffff/);
  callAs(controlPlane);
  await assert.rejects(fetchAs(probeNodeId), /HTTP 403/, "only a peer probe may copy artifacts");
});

test("the control plane reads the manifest of an artifact the node holds, and a peer may not", async (t) => {
  const { client, fake, base, callAs } = await setup(t);
  const built: ImageManifest = {
    id: "img-0123456789ab", gondolinBuildId: "b1", builtOn: node, builtAt: "2027-01-01T00:00:00.000Z", sha256: "a".repeat(64),
    pins: testImage().pins,
  };
  fake.offer(built, "image bytes");
  fake.offer(templateManifest("b".repeat(64)), "template bytes");
  assert.deepEqual(await client.manifest(built.id), built);
  assert.deepEqual(await client.manifest(template), templateManifest("b".repeat(64)));
  assert.equal(await client.manifest("img-ffffffffffff"), null, "a node that holds no such artifact answers 404");
  assert.equal((await fetch(`${base}/v1/manifests/ckpt-unit-1`)).status, 400, "a checkpoint has no manifest to read");
  callAs(peer);
  assert.equal((await fetch(`${base}/v1/manifests/${built.id}`)).status, 403);
});

test("the control plane puts a bundle with its manifest, which the node keeps once, and a bundle of other bytes under that ID is refused", async (t) => {
  const { client, connect, fake, base, callAs } = await setup(t);
  const archive = Buffer.from("gzipped bundle bytes");
  const manifest: BundleManifest = { id: "bnd-0123456789ab", sha256: createHash("sha256").update(archive).digest("hex"), bytes: archive.length, builtAt: "2027-01-01T00:00:00.000Z" };
  await client.putBundle(manifest, archive);
  assert.deepEqual(fake.imported.get(manifest.id), { manifest, body: archive.toString() });
  await client.putBundle({ ...manifest, builtAt: "2027-01-02T00:00:00.000Z" }, archive);
  assert.deepEqual(fake.imported.get(manifest.id)?.manifest, manifest, "a bundle held already stays as it was");
  await assert.rejects(client.putBundle({ ...manifest, sha256: "f".repeat(64) }, archive), /HTTP 409: this node holds bnd-0123456789ab with sha256/);
  const unnamed = await fetch(`${base}/v1/bundles/bnd-ffffffffffff`, { method: "PUT", body: archive });
  assert.equal(unnamed.status, 400, "a put carries its manifest");
  callAs(peer);
  await assert.rejects(connect().putBundle(manifest, archive), /refused this caller/, "only the control plane puts a bundle");
});

test("fetch-artifact imports from the peer probe, and refuses a copy whose sha256 differs from the job's", async (t) => {
  const source = fakeBackend();
  const peerNode = "peer-node" as NodeName;
  const holder = await startProbe({
    node: peerNode, host: "127.0.0.1", port: 0, auth: { controlPlane, peers: [probeNodeId] }, whois: async () => probeNodeId,
    backend: source.backend, secrets: nodeSecrets({ value: () => undefined, names: () => [] }), log: () => undefined,
  });
  t.after(() => holder.close());
  const manifest = templateManifest("b".repeat(64));
  source.offer(manifest, "template bytes");
  const { client, fake } = await setup(t, {
    peerAddress: (from) => { assert.equal(from, peerNode); return { host: "127.0.0.1", port: holder.port }; },
    // The holder answers as the configured peer, and every other caller is the control plane.
    whois: async (_address, port) => port === holder.port ? peer : controlPlane,
  });
  const fetchWith = async (sha256: string, artifact: ArtifactId = template) => {
    const env = envelope({ kind: "fetch-artifact", artifact, from: peerNode, sha256 }, node, Date.now());
    await client.submit(env);
    return finished(client, env.jobId);
  };
  const refused = await fetchWith("c".repeat(64));
  assert.ok(refused.state === "failed" && refused.code === "invalid" && /peer-node refuses the copy: this node holds tpl-000000000000 with sha256 b{64}, and the fetch asks for c{64}/.test(refused.message), JSON.stringify(refused));
  assert.equal(fake.imported.size, 0);
  assert.equal((await fetchWith(manifest.sha256)).state, "succeeded");
  assert.deepEqual(fake.imported.get(template), { manifest, body: "template bytes" });
  await holder.close();
  assert.equal((await fetchWith(manifest.sha256)).state, "succeeded", "a held artifact is not fetched again");
  const differs = await fetchWith("e".repeat(64));
  assert.ok(differs.state === "failed" && differs.code === "invalid" && /holds tpl-000000000000 with sha256 b{64}, and the job asks for e{64}/.test(differs.message), JSON.stringify(differs));
  const checkpoint = await fetchWith("d".repeat(64), "ckpt-unit-1");
  assert.ok(checkpoint.state === "failed" && checkpoint.code === "invalid", JSON.stringify(checkpoint));
});

test("a job past its deadline fails with deadline", async (t) => {
  const { client, fake } = await setup(t, { jobDeadlineMs: { ...jobDeadlineMs, spawn: 50 } });
  fake.hold();
  const env = envelope(spawnJob, node, Date.now());
  await client.submit(env);
  const status = await finished(client, env.jobId);
  assert.ok(status.state === "failed" && status.code === "deadline", JSON.stringify(status));
});

test("spawn checks secret grants before booting", async (t) => {
  const { client, fake } = await setup(t);
  const job: Job = { ...spawnJob, boot: { ...boot, network: { allowedHosts: [], secrets: [{ name: "STRIPE_KEY", hosts: ["api.stripe.com"] }] } } } as Job;
  const env = envelope(job, node, Date.now());
  await client.submit(env);
  const status = await finished(client, env.jobId);
  assert.ok(status.state === "failed" && status.code === "secret-missing");
  assert.equal(fake.pylons.size, 0);
});

test("a spawn granted a held secret boots before the control plane hands it over, rather than failing for good", async (t) => {
  const { client, fake } = await setup(t);
  const job: Job = { ...spawnJob, boot: { ...boot, network: { allowedHosts: [], secrets: [{ name: "NEXUS_CHATGPT_TOKEN", hosts: ["api.openai.com"] }] } } } as Job;
  const env = envelope(job, node, Date.now());
  await client.submit(env);
  assert.equal((await finished(client, env.jobId)).state, "succeeded");
  assert.equal(fake.pylons.get(pylonId)?.vm, "running");
});

test("jobs that finish together publish fewer snapshots than jobs, and the last shows every one's result", async (t) => {
  const { client, fake } = await setup(t, { log: () => {}, listeningPollMs: 600_000 });
  const ids = Array.from({ length: 5 }, (_, i) => `pylon-burst-${i}` as PylonId);
  fake.hold();
  const envs = ids.map((id) => envelope({ ...spawnJob, pylonId: id, boot: { ...boot, pylonId: id } } as Job, node, Date.now()));
  for (const env of envs) await client.submit(env);
  const events = observing(t, client);
  assert.equal((await events.next()).value?.type, "snapshot");
  const list = fake.backend.list;
  const firstEntered = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  let listCalls = 0;
  fake.backend.list = async () => {
    listCalls++;
    if (listCalls === 1) {
      firstEntered.resolve();
      await releaseFirst.promise;
    }
    return list();
  };
  const snapshots: string[][] = [];
  const waiters = new Set<() => void>();
  const nextSnapshot = () => new Promise<void>((resolve) => waiters.add(resolve));
  void (async () => {
    for (let e = await events.next(); !e.done; e = await events.next()) {
      if (e.value.type === "snapshot") {
        snapshots.push(e.value.observation.pylons.filter((p) => p.phase === "running").map((p) => p.pylonId));
        for (const resolve of waiters) resolve();
        waiters.clear();
      }
    }
  })().catch(() => undefined);
  fake.release();
  for (const env of envs) await finished(client, env.jobId);
  await firstEntered.promise;
  // Let every finished job's publishSnapshot() queue behind the held read before releasing it.
  await new Promise((resolve) => setImmediate(resolve));
  releaseFirst.resolve();
  while (snapshots.length === 0 || snapshots.at(-1)!.length < ids.length) await nextSnapshot();
  // A fresh observe runs its initial snapshot at the back of betweenReads, after any snapshot the burst queued.
  await observing(t, client).next();
  const emitted = listCalls - 1;
  while (snapshots.length < emitted) await nextSnapshot();
  assert.ok(snapshots.length > 0 && snapshots.length < ids.length, `${snapshots.length} snapshots`);
  assert.deepEqual(snapshots.at(-1), ids);
});

test("a snapshot lists the checkpoints of the stopped pylons it reports, also when a pylon stops while it is read", async (t) => {
  const { client, fake } = await setup(t);
  const down = "pylon-down" as PylonId;
  const up = "pylon-up" as PylonId;
  fake.pylons.set(down, { pylonId: down, vm: "stopped", checkpoint: "ckpt-down-1", image, sessions: null });
  fake.pylons.set(up, { pylonId: up, vm: "running", checkpoint: null, image, bootedAt: "2027-01-01T00:00:00Z" });
  fake.backend.list = async () => {
    const listed = [...fake.pylons.values()];
    fake.pylons.set(up, { pylonId: up, vm: "stopped", checkpoint: "ckpt-up-1", image, sessions: null });
    return listed;
  };
  const observed = async () => {
    for await (const e of client.observe(AbortSignal.timeout(60_000))) return e.type === "snapshot" ? e.observation : assert.fail(e.type);
    return assert.fail("observe ended");
  };
  const first = await observed();
  assert.deepEqual(first.pylons.map((p) => [p.pylonId, p.phase]), [[down, "stopped"], [up, "running"]]);
  assert.deepEqual(first.artifacts, [image, "ckpt-down-1"], "the pause that finished after the list shows in the next snapshot, with its pylon");
  const next = await observed();
  assert.deepEqual(next.pylons.map((p) => [p.pylonId, p.phase]), [[down, "stopped"], [up, "stopped"]]);
  assert.deepEqual(next.artifacts, [image, "ckpt-down-1", "ckpt-up-1"]);
});

test("observe starts with a snapshot carrying the applied liveHash, and a new probe reports none", async (t) => {
  const { client, fake } = await setup(t);
  const env = envelope(spawnJob, node, Date.now());
  await client.submit(env);
  await finished(client, env.jobId);

  const abort = new AbortController();
  const events = client.observe(abort.signal)[Symbol.asyncIterator]();
  const first = await events.next();
  assert.equal(first.value?.type, "snapshot");
  const observation = first.value.type === "snapshot" ? first.value.observation : assert.fail();
  assert.equal(observation.node, node);
  assert.deepEqual(observation.artifacts, [image]);
  const pylon = observation.pylons[0];
  assert.ok(pylon?.phase === "running" && pylon.liveHash === "hash-1");

  const del = envelope({ kind: "delete", pylonId }, node, Date.now());
  await client.submit(del);
  const seen: string[] = [];
  for (let e = await events.next(); !e.done; e = await events.next()) {
    seen.push(e.value.type === "job" ? `job:${e.value.status.state}` : e.value.type);
    if (e.value.type === "snapshot") {
      assert.deepEqual(e.value.observation.pylons, []);
      break;
    }
  }
  assert.deepEqual(seen.slice(-2), ["job:succeeded", "snapshot"]);
  abort.abort();

  const restarted = await setup(t, { backend: fake.backend });
  await fake.backend.ensureRunning(boot, spawnJob.kind === "spawn" ? spawnJob.live : assert.fail(), AbortSignal.timeout(60_000));
  for await (const e of restarted.client.observe(AbortSignal.timeout(60_000))) {
    assert.ok(e.type === "snapshot");
    assert.notEqual(e.observation.probeBootId, observation.probeBootId);
    const p = e.observation.pylons[0];
    assert.ok(p?.phase === "running" && p.liveHash === null);
    break;
  }
});

test("a spawn without its sessions leaves the relaunch mark pending, and its pylon reports no liveHash until a spawn that brings them back", async (t) => {
  const { client, fake } = await setup(t, {}, fakeGuest(() => ({ exitCode: 3, output: "" })));
  const run = async (job: Job) => {
    const env = envelope(job, node, Date.now());
    await client.submit(env);
    assert.equal((await finished(client, env.jobId)).state, "succeeded");
  };
  const liveHash = async () => {
    for await (const e of client.observe(AbortSignal.timeout(60_000))) {
      assert.ok(e.type === "snapshot");
      const p = e.observation.pylons[0];
      return p?.phase === "running" ? p.liveHash : assert.fail(`the pylon is ${p?.phase}`);
    }
  };
  await run(spawnJob);
  assert.equal(await liveHash(), "hash-1");
  await run({ kind: "pause", pylonId, checkpoint: "ckpt-unit-1" });
  await run({ ...spawnJob, relaunch: false } as Job);
  assert.equal(await liveHash(), null);
  assert.deepEqual(fake.relaunches, [false], "the relaunch: false spawn did not check or clear the pending mark");
  await run(spawnJob);
  assert.equal(await liveHash(), "hash-1");
  assert.deepEqual(fake.relaunches, [false, true], "the follow-up spawn found the pending mark and cleared it");
});

test("capacity counts the CPUs and memory of VMs that are up and the disk of every pylon, paused ones included", async (t) => {
  const { client, fake } = await setup(t);
  const at = (id: string) => id as PylonId;
  fake.pylons.set(at("pylon-a"), { pylonId: at("pylon-a"), vm: "running", checkpoint: null, image, bootedAt: "2027-01-01T00:00:00Z", holds: { cpus: 4, memoryGiB: 8, diskGiB: 60 } });
  fake.pylons.set(at("pylon-b"), { pylonId: at("pylon-b"), vm: "booting", checkpoint: null, image, holds: { cpus: 2, memoryGiB: 8, diskGiB: 30 } });
  fake.pylons.set(at("pylon-c"), { pylonId: at("pylon-c"), vm: "stopped", checkpoint: "ckpt-c-1", image, sessions: null, holds: { cpus: 0, memoryGiB: 0, diskGiB: 60 } });
  fake.pylons.set(at("pylon-d"), { pylonId: at("pylon-d"), vm: "running", checkpoint: null, image, bootedAt: "2027-01-01T00:00:00Z" });
  for await (const e of client.observe(AbortSignal.timeout(60_000))) {
    const capacity = (e.type === "snapshot" ? e.observation : assert.fail()).capacity ?? assert.fail();
    assert.deepEqual([capacity.committedCpus, capacity.committedMemoryGiB, capacity.committedDiskGiB], [6, 16, 150], "a pylon whose backend reserves nothing counts for nothing");
    assert.ok(capacity.cpus > 0 && capacity.memoryGiB > 0);
    break;
  }
});

test("a broken pylon's log tail and a failed job's log leave the node with the values it holds and secret-shaped text redacted", async (t) => {
  const secrets = nodeSecrets(parseSecretsEnv("STRIPE_KEY=rk_live_0123456789abcdef\n", []));
  secrets.hold("NEXUS_CHATGPT_TOKEN", "held-token-value-0123");
  const { base, client, fake } = await setup(t, { secrets });
  assert.equal((await fetch(`${base}/v1/secrets/NEXUS_CHATGPT_TOKEN`, { method: "PUT", body: "held-token-value-0123" })).status, 204);
  await client.putPylonSecret("pylon-alice" as PylonId, "GH_TOKEN", "opaque-pylon-value-0123");
  const log = [
    "request to api.stripe.com with rk_live_0123456789abcdef failed",
    "pi: refresh with held-token-value-0123",
    "git push with opaque-pylon-value-0123",
    "guest env GH_TOKEN=GONDOLIN_SECRET_0123456789abcdef0123456789abcdef0123456789abcdef",
    "curl sent 0123456789abcdef0123456789abcdef0123456789abcdef.stripe_key",
    "Error: Guest command got no answer within 13000 ms",
  ].join("\n");
  const redactedLog = [
    "request to api.stripe.com with [redacted] failed",
    "pi: refresh with [redacted]",
    "git push with [redacted]",
    "guest env GH_TOKEN=[redacted]",
    "curl sent [redacted].stripe_key",
    "Error: Guest command got no answer within 13000 ms",
  ].join("\n");
  const broken = "pylon-broken" as PylonId;
  fake.pylons.set(broken, { pylonId: broken, vm: "broken", checkpoint: null, image, detail: "the controller failed to boot the VM", cause: "controller", logTail: log });
  for await (const e of client.observe(AbortSignal.timeout(60_000))) {
    const observed = (e.type === "snapshot" ? e.observation : assert.fail()).pylons.find((p) => p.pylonId === broken);
    assert.deepEqual(observed, { pylonId: broken, phase: "broken", detail: "the controller failed to boot the VM", cause: "controller", logTail: redactedLog });
    break;
  }
  fake.backend.ensureRunning = async () => { throw new JobFailure("setup-failed", "setup failed with rk_live_0123456789abcdef", log); };
  const env = envelope(spawnJob, node, Date.now());
  await client.submit(env);
  const status = await finished(client, env.jobId);
  assert.deepEqual(status.state === "failed" && [status.message, status.logTail], ["setup failed with [redacted]", redactedLog]);
});

test("node health is the control plane's to read, read-only, with the backend's storage and its pylons' processes", { skip: process.platform !== "linux" && "node health reads Linux's /proc" }, async (t) => {
  const storage = await tempDir("nexus-storage-", t);
  const backend: VmBackend = { ...fakeBackend().backend, storage, processes: async () => [{ pylonId, pid: process.pid }] };
  const { base, client, callAs } = await setup(t, { backend });
  const health = await client.health();
  assert.equal(health.node, node);
  assert.equal(health.disk.path, storage);
  assert.ok(health.load !== null && health.memory !== null && health.memory.availableGiB <= health.memory.totalGiB);
  assert.equal(health.pylons?.length, 1);
  assert.deepEqual([health.pylons![0]!.pylonId, health.pylons![0]!.processes >= 1, health.pylons![0]!.residentGiB > 0], [pylonId, true, true], "this test's own process stands in for a controller");
  for (const method of ["POST", "PUT", "DELETE"]) assert.equal((await fetch(`${base}/v1/node-health`, { method })).status, 405, `${method} changes nothing`);
  callAs(peer);
  assert.equal((await fetch(`${base}/v1/node-health`)).status, 403, "a peer probe may not read it");
  backend.processes = async () => null;
  callAs(controlPlane);
  assert.equal((await client.health()).pylons, null, "a backend that cannot name its pylons' processes");
});

test("the snapshot's capacity and node health report each filesystem Nexus writes to once, the pylons' first, and leave out a path that is absent", async (t) => {
  const root = await tempDir("nexus-watched-", t);
  const [storage, artifacts] = [join(root, "pylons"), join(root, "artifacts")];
  await Promise.all([mkdir(storage), mkdir(artifacts)]);
  const { client } = await setup(t, { backend: { ...fakeBackend().backend, storage }, watched: [artifacts, join(root, "absent")] });
  const snapshot = await (async () => {
    for await (const e of client.observe(AbortSignal.timeout(60_000))) return e.type === "snapshot" ? e.observation : assert.fail(e.type);
  })();
  const disks = snapshot!.capacity?.disks;
  assert.deepEqual(disks?.map((d) => [d.paths, d.pylons]), [[[storage, artifacts], true]], "one filesystem holds both directories");
  assert.equal(disks![0]!.freeGiB, snapshot!.capacity!.diskFreeGiB);
  assert.deepEqual((await client.health()).disks?.map((d) => d.paths), [[storage, artifacts]]);

  const docker = await setup(t, { watched: [artifacts] });
  for await (const e of docker.client.observe(AbortSignal.timeout(60_000))) {
    assert.equal(e.type === "snapshot" && e.observation.capacity?.disks?.some((d) => d.pylons === true), false, "a backend that keeps no pylon disks marks no filesystem as the pylons'");
    break;
  }
});

test("a held secret from the control plane is held, applied to the running pylons, and then reported as one the node holds", async (t) => {
  const secrets = nodeSecrets({ value: () => undefined, names: () => [] });
  const logged: string[] = [];
  const { base, client, fake } = await setup(t, { secrets, log: (line) => logged.push(line) });
  const token = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.c2lnbmF0dXJl-_";
  fake.unreachable.push("pylon-stuck" as PylonId);
  const put = await fetch(`${base}/v1/secrets/NEXUS_CHATGPT_TOKEN`, { method: "PUT", body: token });
  assert.equal(put.status, 204);
  assert.deepEqual(fake.secretUpdates, [["NEXUS_CHATGPT_TOKEN", null]]);
  assert.equal(secrets.value("NEXUS_CHATGPT_TOKEN"), token, "the backend boots new pylons with it");
  assert.deepEqual(logged, ["pylon-stuck: NEXUS_CHATGPT_TOKEN was not updated: its controller did not answer"]);
  for await (const e of client.observe(AbortSignal.timeout(60_000))) {
    const observation = e.type === "snapshot" ? e.observation : assert.fail();
    assert.deepEqual(observation.grants, { secrets: ["NEXUS_CHATGPT_TOKEN"], gitSsh: false });
    assert.ok(!JSON.stringify(observation).includes(token));
    break;
  }
  await client.putSecret("NEXUS_CHATGPT_TOKEN", `${token}2`);
  assert.equal(secrets.value("NEXUS_CHATGPT_TOKEN"), `${token}2`, "the client puts the value as the probe takes it");
});

test("a held secret is taken only from the control plane, only under a held name, and only as a token, and a refusal never echoes the value", async (t) => {
  const secrets = nodeSecrets({ value: () => undefined, names: () => [] });
  const { base, client, fake, callAs } = await setup(t, { secrets });
  const put = (name: string, body: string) => fetch(`${base}/v1/secrets/${name}`, { method: "PUT", body });
  callAs(peer);
  assert.equal((await put("NEXUS_CHATGPT_TOKEN", "peer-token")).status, 403);
  callAs(controlPlane);
  assert.equal((await put("GH_TOKEN", "ghp_token")).status, 404, "a file secret is the node's own");
  await assert.rejects(client.putSecret("STRIPE_KEY", "sk_live_x"), /HTTP 404/);
  for (const [value, what] of [["", "empty"], ["hunter2".repeat(2341), "over 16 KiB"], ["bad hunter2", "a space"], ["hunter2\nX-Injected: 1", "a newline"], ["héllo-hunter2", "a non-ASCII letter"]] as const) {
    const response = await put("NEXUS_CHATGPT_TOKEN", value);
    assert.equal(response.status, 400, what);
    assert.doesNotMatch(await response.text(), /hunter2/, `${what}: the refusal echoes the value`);
  }
  assert.equal((await fetch(`${base}/v1/secrets/NEXUS_CHATGPT_TOKEN`)).status, 405);
  assert.deepEqual(fake.secretUpdates, [], "nothing refused reached a pylon");
  assert.deepEqual(secrets.names(), []);
});

test("two pylons hold their own values under one secret name, an update reaches only its pylon, and neither leaks in observations", async (t) => {
  const file = parseSecretsEnv("GH_TOKEN=ghp_node\n", []);
  const [alice, bob, carol] = ["pylon-alice" as PylonId, "pylon-bob" as PylonId, "pylon-carol" as PylonId];
  const first = nodeSecrets(file);
  const { client, fake } = await setup(t, { secrets: first });
  await client.putPylonSecret(alice, "GH_TOKEN", "ghp_alice");
  await client.putPylonSecret(bob, "GH_TOKEN", "ghp_bob");
  assert.deepEqual([first.value("GH_TOKEN", alice), first.value("GH_TOKEN", bob)], ["ghp_alice", "ghp_bob"]);
  assert.equal(first.value("GH_TOKEN", carol), "ghp_node", "a pylon with no value of its own reads the node's");
  assert.equal(first.value("GH_TOKEN"), "ghp_node");
  await client.putPylonSecret(alice, "GH_TOKEN", "ghp_alice2");
  assert.deepEqual([first.value("GH_TOKEN", alice), first.value("GH_TOKEN", bob)], ["ghp_alice2", "ghp_bob"], "bob's value is unchanged");
  assert.deepEqual(fake.secretUpdates, [["GH_TOKEN", alice], ["GH_TOKEN", bob], ["GH_TOKEN", alice]], "each update reaches its own pylon alone");
  assert.deepEqual(first.names(), ["GH_TOKEN"], "a pylon's value adds nothing the node reports holding");
  for await (const e of client.observe(AbortSignal.timeout(60_000))) {
    assert.ok(!JSON.stringify(e).includes("ghp_alice") && !JSON.stringify(e).includes("ghp_bob"));
    break;
  }
});

test("a pylon's value that its running instance did not take is refused with 503, so the control plane hands it again", async (t) => {
  const secrets = nodeSecrets({ value: () => undefined, names: () => [] });
  const { client, fake } = await setup(t, { secrets });
  const pylon = "pylon-bob" as PylonId;
  fake.unreachable.push(pylon);
  await assert.rejects(client.putPylonSecret(pylon, "GH_TOKEN", "ghp_bobUnswapped"), (err: Error) => /503/.test(err.message) && /its running instance was not updated: its controller did not answer/.test(err.message) && !err.message.includes("ghp_bobUnswapped"));
  assert.equal(secrets.value("GH_TOKEN", pylon, true), "ghp_bobUnswapped", "the next boot reads it all the same");
  fake.unreachable.length = 0;
  await client.putPylonSecret(pylon, "GH_TOKEN", "ghp_bobUnswapped");
});

test("a pylon's value is taken only from the control plane, under a secret name, for a pylon ID, and only as a token, and a refusal never echoes the value", async (t) => {
  const secrets = nodeSecrets({ value: () => undefined, names: () => [] });
  const { base, fake, callAs } = await setup(t, { secrets });
  const put = (name: string, pylon: string, body: string) => fetch(`${base}/v1/secrets/${name}/pylons/${pylon}`, { method: "PUT", body });
  callAs(peer);
  assert.equal((await put("GH_TOKEN", "pylon-a", "ghp_peer")).status, 403);
  callAs(controlPlane);
  assert.equal((await put("gh-token", "pylon-a", "ghp_x")).status, 400, "a lower-case name");
  assert.equal((await put("GH_TOKEN", "Pylon_A", "ghp_x")).status, 400, "not a pylon ID");
  for (const [value, what] of [["", "empty"], ["hunter2".repeat(2341), "over 16 KiB"], ["bad hunter2", "a space"], ["hunter2\nX-Injected: 1", "a newline"]] as const) {
    const response = await put("GH_TOKEN", "pylon-a", value);
    assert.equal(response.status, 400, what);
    assert.doesNotMatch(await response.text(), /hunter2/, `${what}: the refusal echoes the value`);
  }
  assert.equal((await fetch(`${base}/v1/secrets/GH_TOKEN/pylons/pylon-a`)).status, 405);
  assert.deepEqual(fake.secretUpdates, [], "nothing refused reached a pylon");
  assert.equal(secrets.value("GH_TOKEN", "pylon-a" as PylonId), undefined);
  assert.equal((await put("GH_TOKEN", "pylon-a", "ghp_x")).status, 204, "a pylon that is not running yet takes its value for its next boot");
  assert.equal(secrets.value("GH_TOKEN", "pylon-a" as PylonId), "ghp_x");
});

test("a secret body that is not valid HTTP is answered as malformed, not as too large, and the probe logs why it read none", async (t) => {
  const secrets = nodeSecrets({ value: () => undefined, names: () => [] });
  const logged: string[] = [];
  const { base, fake } = await setup(t, { secrets, log: (line) => logged.push(line) });
  const { hostname, port } = new URL(base);
  const socket = connect(Number(port), hostname);
  socket.end("PUT /v1/secrets/NEXUS_CHATGPT_TOKEN HTTP/1.1\r\nHost: probe\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\nnot-a-chunk-size\r\n");
  let reply = "";
  socket.on("data", (data: Buffer) => { reply += data; });
  await once(socket, "close");
  assert.match(reply, /^HTTP\/1\.1 400 Bad Request\r\n/);
  assert.doesNotMatch(reply, /at most/);
  const read = () => logged.filter((line) => line.startsWith("PUT /v1/secrets/NEXUS_CHATGPT_TOKEN: "));
  for (const deadline = Date.now() + 60_000; read().length === 0 && Date.now() < deadline;) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(read(), ["PUT /v1/secrets/NEXUS_CHATGPT_TOKEN: aborted"]);
  assert.deepEqual([secrets.names(), fake.secretUpdates], [[], []], "nothing was held or applied");
});

test("an observer learns at once that the probe got a held secret it did not have", async (t) => {
  const { base, client } = await setup(t, { secrets: nodeSecrets({ value: () => undefined, names: () => [] }) });
  const events = client.observe(AbortSignal.timeout(60_000))[Symbol.asyncIterator]();
  const first = (await events.next()).value;
  assert.deepEqual(first?.type === "snapshot" && first.observation.grants?.secrets, []);
  assert.equal((await fetch(`${base}/v1/secrets/NEXUS_CHATGPT_TOKEN`, { method: "PUT", body: "eyJhbGciOiJSUzI1NiJ9.e30.c2ln" })).status, 204);
  const next = (await events.next()).value;
  assert.deepEqual(next?.type === "snapshot" && next.observation.grants?.secrets, ["NEXUS_CHATGPT_TOKEN"], "the snapshot comes before the 60 s one");
  await events.return?.();
});

test("observations say the node nests KVM only when its backend does", async (t) => {
  for (const nestedVirtualization of [true, false]) {
    const { client } = await setup(t, { backend: { ...fakeBackend().backend, nestedVirtualization } });
    for await (const e of client.observe(AbortSignal.timeout(60_000))) {
      const observation = e.type === "snapshot" ? e.observation : assert.fail();
      assert.equal(observation.nestedVirtualization, nestedVirtualization ? true : undefined);
      break;
    }
  }
});

test("observations name the secrets the node holds, never their values, and whether it has a git SSH key", async (t) => {
  const { client } = await setup(t, { secrets: nodeSecrets({ value: () => "s3cr3t", names: () => ["GH_TOKEN"] }), backend: { ...fakeBackend().backend, gitSsh: true } });
  for await (const e of client.observe(AbortSignal.timeout(60_000))) {
    const observation = e.type === "snapshot" ? e.observation : assert.fail();
    assert.deepEqual(observation.grants, { secrets: ["GH_TOKEN"], gitSsh: true });
    assert.deepEqual(observation.heldSecrets, ["NEXUS_CHATGPT_TOKEN", "NEXUS_CHATGPT_CODEX_TOKEN", "NEXUS_ANTIGRAVITY_TOKEN"], "it takes the held secrets from the control plane, handed over or not");
    assert.ok(!JSON.stringify(observation).includes("s3cr3t"));
    break;
  }
});

/** The events `client` observes from here on, which the test's end stops. */
function observing(t: import("node:test").TestContext, client: ReturnType<typeof connectProbe>) {
  const abort = new AbortController();
  t.after(() => abort.abort());
  return client.observe(abort.signal)[Symbol.asyncIterator]();
}

/** The snapshot an observe of `client` opens with, read once. */
async function snapshotOf(client: ReturnType<typeof connectProbe>) {
  const abort = new AbortController();
  const snapshot: ProbeEvent | undefined = (await client.observe(abort.signal)[Symbol.asyncIterator]().next()).value;
  abort.abort();
  assert.ok(snapshot?.type === "snapshot");
  return snapshot;
}

async function running(client: ReturnType<typeof connectProbe>) {
  const env = envelope(spawnJob, node, Date.now());
  await client.submit(env);
  assert.equal((await finished(client, env.jobId)).state, "succeeded");
}

/** The terminal of a Claude Code session Nexus opened, with `status` as Claude last said it. */
const claudeTerminal = (session: string, status: string): Partial<FakeTerminal> => ({
  argv: ["claude", "--resume", session], labels: { "nexus.title": "Claude Code", "nexus.harness": "claude-code" }, status: { state: status, app: "claude-code" },
});

test("commands run in a running pylon's guest and return its result", async (t) => {
  const core = fakeCore();
  const guest = fakeGuest((argv) => core.reply(argv) ?? { exitCode: 0, output: `ran ${argv.join(" ")}` });
  const { client } = await setup(t, {}, guest);
  await running(client);

  assert.deepEqual(await client.command(pylonId, { kind: "exec", argv: ["git", "status"], cwd: "/home/user/workspace/repo", timeoutMs: 5000 }),
    { kind: "exec", exitCode: 0, output: "ran git status", truncated: false });
  assert.deepEqual(await client.command(pylonId, { kind: "open-session", harness: "claude-code", title: "review" }), { kind: "open-session", terminal: "t1" });
  const run = core.calls.find((c) => c.method === "terminal.run")!.params as { cwd: string; labels: Record<string, string> };
  assert.deepEqual([run.cwd, run.labels["nexus.title"]], ["/home/user/workspace/repo", "review"], "sessions open in the checkout");
  assert.deepEqual(await client.command(pylonId, { kind: "close-session", terminal: "t1" }), { kind: "close-session", outcome: "closed" });
  assert.deepEqual(await client.command(pylonId, { kind: "close-session", terminal: "t1" }), { kind: "close-session", outcome: "not-open" }, "a terminal that is not open is not reported closed");
});

test("an open-session of a harness control.json added runs where the pylon's guest has its definition, and is refused where it has not", async (t) => {
  const nodeRepl = {
    label: "Node REPL", menu: { text: "New Node REPL", place: 9 }, activity: "herdr", signIn: null,
    session: { command: "node", flags: [], oneTerminal: false, prompt: false }, setup: { files: [] }, shared: false, install: { kind: "none" },
  } as const;
  const core = fakeCore();
  const guest = fakeGuest((argv) => core.reply(argv) ?? { exitCode: 0, output: "" });
  const { client } = await setup(t, {}, { ...guest, harnesses: async () => ({ "node-repl": nodeRepl }) });
  await running(client);
  assert.deepEqual(await client.command(pylonId, { kind: "open-session", harness: "node-repl", title: "repl" }), { kind: "open-session", terminal: "t1" });
  const run = core.calls.find((c) => c.method === "terminal.run")!.params as { labels: Record<string, string> };
  assert.equal(run.labels["nexus.harness"], "node-repl");

  const bare = await setup(t, {}, fakeGuest(() => { throw new Error("no exec expected"); }));
  await running(bare.client);
  const refused = await fetch(`${bare.base}/v1/pylons/${pylonId}/commands`, { method: "POST", body: JSON.stringify({ kind: "open-session", harness: "node-repl", title: "repl" }) });
  assert.deepEqual([refused.status, await refused.text()], [400, 'command.harness: no harness is named "node-repl". The harnesses are claude-code, pi, codex, antigravity, shell']);
});

test("a send to a worker of a harness control.json added reaches its ACP bridge with the definition's command, and is refused where the guest lacks it", async (t) => {
  const fakeAcp = {
    label: "Fake ACP", menu: { text: "New Fake ACP", place: 9 }, activity: "herdr", signIn: null,
    session: { command: "node", flags: [], oneTerminal: false, prompt: false }, setup: { files: [] }, shared: false, install: { kind: "none" },
    worker: { driver: "acp", argv: ["node", "/opt/fake-acp-agent.mjs"] },
  } as const;
  const guest = fakeGuest((argv) => ({ exitCode: 0, output: argv.includes("cancel") ? "interrupted\n" : `${JSON.stringify({ outcome: "sent", resumed: true })}\n` }));
  const { client } = await setup(t, {}, { ...guest, harnesses: async () => ({ "fake-acp": fakeAcp }) });
  await running(client);
  const sent = await client.command(pylonId, { kind: "send-worker", harness: "fake-acp", session: "s-1", text: "fix it", requestId: "msg:1" });
  assert.deepEqual(sent, { kind: "send-worker", outcome: "sent", terminal: `${workersDir}/s-1.jsonl`, resumed: true });
  assert.deepEqual(guest.execs[0]!.slice(1, 3), [acpBridge, "send"]);
  assert.deepEqual(guest.execs[0]!.slice(-4), ["msg:1", "--", "node", "/opt/fake-acp-agent.mjs"]);
  assert.deepEqual(await client.command(pylonId, { kind: "send-worker-outcome", harness: "fake-acp", requestId: "msg:1" }), { kind: "send-worker-outcome", send: { outcome: "sent", terminal: `${workersDir}/s-1.jsonl`, resumed: true } });
  assert.deepEqual(await client.command(pylonId, { kind: "interrupt-worker", harness: "fake-acp", session: "s-1" }), { kind: "interrupt-worker", outcome: "interrupted" });
  assert.deepEqual(guest.execs.at(-1)!.slice(1), [acpBridge, "cancel", "s-1", "--workers", workersDir]);

  const bare = await setup(t, {}, fakeGuest(() => { throw new Error("no exec expected"); }));
  await running(bare.client);
  const refused = await fetch(`${bare.base}/v1/pylons/${pylonId}/commands`, { method: "POST", body: JSON.stringify({ kind: "send-worker", harness: "fake-acp", session: "s-1", text: "fix it" }) });
  assert.deepEqual([refused.status, await refused.text()], [400, 'command.harness: no harness is named "fake-acp". The harnesses are claude-code, pi, codex, antigravity, shell']);
});

test("a command for a pylon that is not running is refused as not-running", async (t) => {
  const guest = fakeGuest(() => { throw new Error("no exec expected"); });
  const { client, fake } = await setup(t, {}, guest);
  await assert.rejects(client.command(pylonId, { kind: "exec", argv: ["true"], cwd: "/", timeoutMs: 1000 }), { code: "not-running" });
  fake.pylons.set(pylonId, { pylonId, vm: "stopped", checkpoint: "ckpt-unit-1", image, sessions: null });
  await assert.rejects(client.command(pylonId, { kind: "close-session", terminal: "t1" }), { code: "not-running" });
  assert.deepEqual(guest.execs, []);
});

test("a command and a stream ask the backend for their own pylon's state and list no pylons", async (t) => {
  const fake = fakeBackend();
  const asked: string[] = [];
  const guest = { ...fakeGuest(() => ({ exitCode: 0, output: "ran" })), stream: async (argv: readonly string[], log: (text: string) => void) => processStream(argv[0]!, argv.slice(1), log) };
  const backend: VmBackend = {
    ...fake.backend,
    guest: () => guest,
    list: async () => { asked.push("list"); return fake.backend.list(); },
    state: async (id) => { asked.push(`state ${id}`); return fake.backend.state(id); },
  };
  const { client } = await setup(t, { backend });
  await fake.backend.ensureRunning(boot, { previews: [], overlay: [] }, AbortSignal.timeout(60_000));
  assert.deepEqual(await client.command(pylonId, { kind: "exec", argv: ["true"], cwd: "/", timeoutMs: 1000 }), { kind: "exec", exitCode: 0, output: "ran", truncated: false });
  assert.deepEqual(await (await client.stream(pylonId, ["true"])).done, { kind: "exited", code: 0 });
  await assert.rejects(client.command("pylon-gone" as PylonId, { kind: "exec", argv: ["true"], cwd: "/", timeoutMs: 1000 }), { code: "not-running" });
  assert.deepEqual(asked, [`state ${pylonId}`, `state ${pylonId}`, "state pylon-gone"]);
});

test("the outcome of a Claude send is answered from the probe's record, without reaching the pylon's guest", async (t) => {
  const { client } = await setup(t);
  await running(client);
  assert.deepEqual(await client.command(pylonId, { kind: "send-worker-outcome", requestId: "msg:never" }), { kind: "send-worker-outcome", send: "unknown" });
});

test("a command or job body over a mebibyte is refused and reaches no guest", async (t) => {
  const guest = fakeGuest(() => { throw new Error("no exec expected"); });
  const { client, base } = await setup(t, {}, guest);
  await running(client);
  const big = "x".repeat((1 << 20) + 1);
  const command = await fetch(`${base}/v1/pylons/${pylonId}/commands`, { method: "POST", body: big });
  assert.deepEqual([command.status, await command.text()], [400, "request body over 1048576 bytes"]);
  const job = await fetch(`${base}/v1/jobs/job-big`, { method: "PUT", body: big });
  assert.deepEqual([job.status, await job.text()], [500, "request body over 1048576 bytes"]);
  assert.deepEqual(guest.execs, []);
});

test("malformed commands get 400 and reach no guest", async (t) => {
  const guest = fakeGuest(() => { throw new Error("no exec expected"); });
  const { client, base } = await setup(t, {}, guest);
  await running(client);
  const post = (body: unknown) => fetch(`${base}/v1/pylons/${pylonId}/commands`, { method: "POST", body: JSON.stringify(body) }).then((r) => r.status);
  assert.equal(await post({ kind: "exec", argv: ["sleep", "90"], cwd: "/", timeoutMs: 90_000 }), 400);
  assert.equal(await post({ kind: "exec", argv: [], cwd: "/", timeoutMs: 1000 }), 400);
  assert.equal(await post({ kind: "open-session", harness: "nosuchagent", title: "x" }), 400);
  assert.equal(await post({ kind: "open-session", harness: "shell", title: "x", resume: "abc" }), 400);
  assert.equal(await post({ kind: "drop-failed-session" }), 400);
  assert.equal(await post({ kind: "close-session", terminal: "t1", session: { harness: "No Such Agent", harnessSessionId: null, title: null } }), 400);
  assert.equal(await post({ kind: "close-session", terminal: "t1", session: { harness: "pi", title: null } }), 400);
  assert.equal(await post({ kind: "reboot" }), 400);
  const send = { kind: "send-worker", session: "0b5e3a52-5d0f-4c1e-9a43-1f2a6c7d8e90", text: "hi" };
  for (const bad of [{ session: undefined }, { session: "../etc" }, { session: "a".repeat(201) }, { text: "" }, { text: "x".repeat(500_001) }, { text: "a\tb" }, { text: "a\rb" }, { model: "" }, { model: "m".repeat(201) }, { requestId: "" }, { requestId: 1 }]) {
    assert.equal(await post({ ...send, ...bad }), 400, JSON.stringify(bad));
  }
  assert.equal(await post({ kind: "send-worker-outcome" }), 400);
  assert.deepEqual(guest.execs, []);
});

test("a Claude message of maxMessageChars passes the request's limit whatever its characters, since the limit counts characters, not bytes", async (t) => {
  const guest = fakeGuest(() => { throw new Error("the guest is not reached in this test"); });
  const { client, base } = await setup(t, {}, guest);
  await running(client);
  const post = (text: string) => fetch(`${base}/v1/pylons/${pylonId}/commands`, { method: "POST", body: JSON.stringify({ kind: "send-worker", session: "0b5e3a52-5d0f-4c1e-9a43-1f2a6c7d8e90", text }) })
    .then(async (r) => ({ status: r.status, body: await r.text() }));
  // 界 is 3 bytes of UTF-8 and an emoji 4, so these bodies are 1.5 and 1 MB; a newline escapes to 2 characters.
  for (const text of ["界".repeat(maxMessageChars), "😀".repeat(maxMessageChars / 2), `a${"\n".repeat(maxMessageChars - 2)}b`]) {
    const { status, body } = await post(text);
    assert.notEqual(status, 400, body.slice(0, 200));
  }
  const over = await post("界".repeat(maxMessageChars + 1));
  assert.equal(over.status, 400);
  assert.doesNotMatch(over.body, /request body over/, "the schema refuses it, not the body's limit");
});

test("a message that resumes its Claude session publishes the session's new terminal at once", async (t) => {
  const session = "0b5e3a52-5d0f-4c1e-9a43-1f2a6c7d8e90";
  const core = fakeCore();
  // The seed and the transcript lookup succeed, so the session resumes, and the pylon never paused.
  const guest = fakeGuest((argv) => core.reply(argv)
    ?? (argv[0] === "node" || argv[0] === "sh" ? { exitCode: argv.at(-1) === sessionsFile ? 3 : 0, output: "" } : assert.fail(`unexpected exec ${argv.join(" ")}`)));
  const { client } = await setup(t, {}, guest);
  await running(client);
  const events = observing(t, client);
  assert.equal((await events.next()).value?.type, "snapshot");
  assert.deepEqual(await client.command(pylonId, { kind: "send-worker", session, text: "carry on" }), { kind: "send-worker", outcome: "sent", terminal: "t1", resumed: true });
  const e = (await events.next()).value;
  const p = e?.type === "snapshot" ? e.observation.pylons[0] : assert.fail(`a snapshot, not ${e?.type}`);
  assert.deepEqual(p?.phase === "running" ? p.sessions?.map((f: { harnessSessionId: string | null }) => f.harnessSessionId) : assert.fail("the pylon runs"), [session], "the control plane sees the resumed session without waiting a minute");
});

test("a message for a Claude session is sent to its terminal, and the result says how Claude took it", async (t) => {
  const session = "0b5e3a52-5d0f-4c1e-9a43-1f2a6c7d8e90";
  const core = fakeCore();
  const claude = core.add(claudeTerminal(session, "working"));
  const guest = fakeGuest((argv) => core.reply(argv) ?? assert.fail(`unexpected exec ${argv.join(" ")}`));
  const { client } = await setup(t, {}, guest);
  await running(client);
  const text = "line one\n\"quoted\" `ticks` $HOME";
  assert.deepEqual(await client.command(pylonId, { kind: "send-worker", session, text }), { kind: "send-worker", outcome: "queued", terminal: "t1", resumed: false });
  assert.deepEqual(claude.sent, [text]);
  await assert.rejects(client.command(pylonId, { kind: "send-worker", session, text: "a\tb" }), /HTTP 400: .*Replace tabs with spaces/);
});

test("two messages for one Claude session run one after the other, so the session opens once and their typing never overlaps", async (t) => {
  const session = "0b5e3a52-5d0f-4c1e-9a43-1f2a6c7d8e90";
  const core = fakeCore();
  const base = fakeGuest((argv) => core.reply(argv)
    ?? (argv[0] === "node" || argv[0] === "sh" ? { exitCode: argv.at(-1) === sessionsFile ? 3 : 0, output: "" } : assert.fail(`unexpected exec ${argv.join(" ")}`)));
  let typing = 0;
  const typed: string[] = [];
  const guest: Guest = {
    ...base,
    async exec(argv, options) {
      const request = coreRequest(argv);
      if (request?.method !== "terminal.send") return base.exec(argv, options);
      assert.equal(typing++, 0, "no message is sent while another is");
      await new Promise((resolve) => setTimeout(resolve, 50));
      typed.push(request.params.text as string);
      typing--;
      return base.exec(argv, options);
    },
  };
  const { client } = await setup(t, {}, guest);
  await running(client);
  const sends = await Promise.all(["first", "second"].map((text) => client.command(pylonId, { kind: "send-worker", session, text })));
  assert.deepEqual(sends.map((r) => r.kind === "send-worker" && r.resumed), [true, false], "the second message finds the session the first resumed");
  assert.equal(core.calls.filter((c) => c.method === "terminal.run").length, 1);
  assert.deepEqual(typed, ["first", "second"]);
});

test("the outcome of a Claude send waits for one queued behind a slow send, types nothing, and says when a send failed or is unknown", async (t) => {
  const session = "0b5e3a52-5d0f-4c1e-9a43-1f2a6c7d8e90";
  const core = fakeCore();
  core.add(claudeTerminal(session, "working"));
  const base = fakeGuest((argv) => core.reply(argv) ?? assert.fail(`unexpected exec ${argv.join(" ")}`));
  const slowEntered = Promise.withResolvers<void>();
  const slow = Promise.withResolvers<void>();
  const typed: string[] = [];
  const guest: Guest = {
    ...base,
    async exec(argv, options) {
      const request = coreRequest(argv);
      if (request?.method !== "terminal.send") return base.exec(argv, options);
      const text = request.params.text as string;
      if (text === "slow") {
        slowEntered.resolve();
        await slow.promise;
      }
      typed.push(text);
      return text === "breaks" ? { exitCode: 1, output: "herdr-core: connection to the core closed", truncated: false } : base.exec(argv, options);
    },
  };
  let whoisCalls = 0;
  const { client, connect } = await setup(t, { whois: async () => { whoisCalls++; return controlPlane; } }, guest);
  await running(client);
  const slowSend = client.command(pylonId, { kind: "send-worker", session, text: "slow", requestId: "msg:slow" });
  await slowEntered.promise;
  const queuedClient = connect();
  t.after(() => queuedClient.close());
  const whoisBeforeQueued = whoisCalls;
  const queuedSend = queuedClient.command(pylonId, { kind: "send-worker", session, text: "queued", requestId: "msg:queued" });
  await until("the queued send reached the probe", () => whoisCalls > whoisBeforeQueued);
  // A full round-trip on the probe ensures the queued POST body has been parsed and remembered before asking for its outcome.
  assert.deepEqual(await client.command(pylonId, { kind: "send-worker-outcome", requestId: "msg:never" }), { kind: "send-worker-outcome", send: "unknown" });
  const outcomeClient = connect();
  t.after(() => outcomeClient.close());
  const whoisBeforeOutcome = whoisCalls;
  const outcome = outcomeClient.command(pylonId, { kind: "send-worker-outcome", requestId: "msg:queued" });
  const outcomeSettled = watch(outcome);
  await until("the outcome query reached the probe", () => whoisCalls > whoisBeforeOutcome);
  assert.equal(await client.job("job-none" as JobId), "unknown");
  assert.equal(await outcomeSettled(), false, "the outcome waits while the send waits behind the slow one");
  slow.resolve();
  const queued = { outcome: "queued", terminal: "t1", resumed: false };
  assert.deepEqual(await outcome, { kind: "send-worker-outcome", send: queued });
  assert.deepEqual(await Promise.all([slowSend, queuedSend]), [{ kind: "send-worker", ...queued }, { kind: "send-worker", ...queued }]);
  assert.deepEqual(await client.command(pylonId, { kind: "send-worker-outcome", requestId: "msg:queued" }), { kind: "send-worker-outcome", send: queued }, "a settled send is still known");

  await assert.rejects(client.command(pylonId, { kind: "send-worker", session, text: "breaks", requestId: "msg:breaks" }), /whether the message went in is unknown/);
  assert.deepEqual(await client.command(pylonId, { kind: "send-worker-outcome", requestId: "msg:breaks" }), { kind: "send-worker-outcome", send: "failed" });
  assert.deepEqual(await client.command(pylonId, { kind: "send-worker-outcome", requestId: "msg:never" }), { kind: "send-worker-outcome", send: "unknown" });
  assert.deepEqual(typed, ["slow", "queued", "breaks"], "asking for an outcome sends nothing");
});

test("a prompted Claude launch sent again while the first still runs waits for it", async (t) => {
  const execs: string[] = [];
  const firstEntered = Promise.withResolvers<void>();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const core = fakeCore();
  const base = fakeGuest((argv) => core.reply(argv) ?? { exitCode: 1, output: "no node in this guest" });
  const guest: Guest = {
    ...base,
    async exec(argv, options) {
      execs.push(argv[2] === ensureCore ? "ensureCore" : coreRequest(argv)?.method ?? argv[0]!);
      if (execs.length === 1) {
        firstEntered.resolve();
        await held;
      }
      return base.exec(argv, options);
    },
  };
  let whoisCalls = 0;
  const { client, connect } = await setup(t, { whois: async () => { whoisCalls++; return controlPlane; } }, guest);
  await running(client);
  const launch = { kind: "open-session" as const, harness: "claude-code" as const, title: "worker", resume: "6f1c2a9e-3b7d-4e05-8c21-9d4b7a1e5f30", prompt: "hello" };
  execs.length = 0;
  const first = client.command(pylonId, launch);
  await firstEntered.promise;
  const secondClient = connect();
  t.after(() => secondClient.close());
  const whoisBeforeAgain = whoisCalls;
  const again = secondClient.command(pylonId, launch);
  await until("the second launch reached the probe", () => whoisCalls > whoisBeforeAgain);
  assert.equal(await client.job("job-none" as JobId), "unknown");
  assert.equal(execs.length, 1, "the second launch ran nothing while the first held the guest");
  release();
  await Promise.all([assert.rejects(first, /seeding Claude state failed: no node in this guest/), assert.rejects(again, /seeding Claude state failed/)]);
  assert.deepEqual(execs, ["terminal.list", "node", "sh", "terminal.list", "node", "sh"], "the first launch ran to its end before the second began");
});

test("each command kind waits for the reads or its Claude session or nothing, publishes a snapshot or not, and a send is remembered by its request ID", async (t) => {
  const session = "0b5e3a52-5d0f-4c1e-9a43-1f2a6c7d8e90";
  const core = fakeCore();
  /** Leaves one live terminal, Claude working on the session. */
  const working = () => {
    core.terminals.splice(0);
    return core.add(claudeTerminal(session, "working"));
  };
  working();
  // The seed succeeds and the session has a transcript, so a prompted launch fails at once and never waits for a submission here.
  const base = fakeGuest((argv) => core.reply(argv) ?? { exitCode: argv.at(-1) === sessionsFile ? 3 : 0, output: "" });
  let typing: PromiseWithResolvers<void> | null = null;
  const typingHeld = Promise.withResolvers<void>();
  const guest: Guest = {
    ...base,
    async exec(argv, options) {
      const request = coreRequest(argv);
      if (request?.method === "terminal.send" && request.params.text === "hold") {
        typingHeld.resolve();
        await typing?.promise;
      }
      return base.exec(argv, options);
    },
    services: async () => ({ services: [] }),
    async linkPort(port) {
      if (port === sentinelPort) sentinelReads.push(listed);
      return `port-${port}`;
    },
    unlinkPort: async () => null,
  };
  const sentinelPort = 4000;
  /** The pylon reads made so far, as each sentinel link found them, which is after every read queued before it ran. */
  const sentinelReads: number[] = [];
  let listed = 0;
  const { client, fake } = await setup(t, { listeningPollMs: 600_000 }, guest);
  await running(client);
  const commands: Record<string, PylonCommand> = {
    "exec": { kind: "exec", argv: ["true"], cwd: "/", timeoutMs: 1000 },
    "open-session": { kind: "open-session", harness: "shell", title: "shell" },
    "open-session with resume": { kind: "open-session", harness: "claude-code", title: "Claude Code", resume: session },
    "open-session with prompt and resume": { kind: "open-session", harness: "claude-code", title: "Claude Code", resume: session, prompt: "go" },
    "close-session": { kind: "close-session", terminal: "t99" },
    "drop-failed-session": { kind: "drop-failed-session", id: "s1" },
    "send-worker": { kind: "send-worker", session, text: "hi" },
    "send-worker-outcome": { kind: "send-worker-outcome", requestId: "msg:never" },
    "interrupt-worker": { kind: "interrupt-worker", session },
    "service": { kind: "service", op: "ensure" },
    "link-port": { kind: "link-port", port: 3000 },
    "unlink-port": { kind: "unlink-port", port: 3000 },
  };
  /**
   * Which commands, sent all at once while `hold` holds the probe, are still unanswered once every command but `expected`
   * has answered, done or failed. Those answers get 60 s, which only ends a hang.
   */
  async function waiting(expected: readonly string[], hold: () => Promise<() => void>): Promise<string[]> {
    const release = await hold();
    const answered = new Set<string>();
    const sent = Object.entries(commands).map(([name, command]) => client.command(pylonId, command).catch(() => undefined).finally(() => answered.add(name)));
    const others = Object.keys(commands).filter((name) => !expected.includes(name));
    for (const deadline = Date.now() + 60_000; others.some((name) => !answered.has(name)) && Date.now() < deadline;) await new Promise((r) => setTimeout(r, 5));
    const unanswered = Object.keys(commands).filter((name) => !answered.has(name));
    release();
    await Promise.all(sent);
    return unanswered;
  }

  const artifacts = fake.backend.artifacts.list;
  const reads = new AbortController();
  t.after(() => reads.abort());
  const readsWaiting = ["link-port", "unlink-port"];
  const readsWait = await waiting(readsWaiting, async () => {
    const held = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    fake.backend.artifacts.list = async () => {
      reached.resolve();
      await held.promise;
      return artifacts();
    };
    void client.observe(reads.signal)[Symbol.asyncIterator]().next().catch(() => undefined);
    await reached.promise;
    return () => {
      fake.backend.artifacts.list = artifacts;
      held.resolve();
    };
  });
  reads.abort();
  assert.deepEqual(readsWait, readsWaiting, "a link or unlink waits for a read in flight, and nothing else does");

  working();
  const sessionWaiting = ["open-session with resume", "open-session with prompt and resume", "send-worker", "interrupt-worker"];
  const sessionWaits = await waiting(sessionWaiting, async () => {
    typing = Promise.withResolvers<void>();
    void client.command(pylonId, { kind: "send-worker", session, text: "hold" }).catch(() => undefined);
    await typingHeld.promise;
    return () => typing!.resolve();
  });
  assert.deepEqual(sessionWaits, sessionWaiting, "only a send, a launch or open that resumes the session, and an interrupt wait for another command to the same Claude session");

  const list = fake.backend.list;
  fake.backend.list = () => { listed++; return list(); };
  const events = observing(t, client);
  assert.equal((await events.next()).value?.type, "snapshot");
  let received = 1;
  void (async () => {
    for (let e = await events.next(); !e.done; e = await events.next()) if (e.value.type === "snapshot") received++;
  })().catch(() => undefined);
  /** Settles once the observer got a snapshot from every read so far, so no publish waits to read again. */
  const quiet = async () => { while (received < listed) await new Promise((resolve) => setTimeout(resolve, 5)); };
  /**
   * Whether answering the command queued a snapshot read for the observers. A link runs in the read queue, so the reads
   * between two sentinel links are the first one's own publish and any read the command queued. A command checks its
   * pylon with the backend's state, which lists nothing.
   */
  const sentinel = () => client.command(pylonId, { kind: "link-port", port: sentinelPort });
  async function publishes(command: PylonCommand): Promise<boolean> {
    await quiet();
    await sentinel();
    const before = sentinelReads.at(-1)!;
    await quiet();
    await client.command(pylonId, command);
    await sentinel();
    return sentinelReads.at(-1)! - before - 1 > 0;
  }
  const published: Record<string, boolean> = {};
  for (const name of ["exec", "open-session", "close-session", "drop-failed-session", "send-worker-outcome", "service", "link-port", "unlink-port"]) published[name] = await publishes(commands[name]!);
  working();
  published["interrupt-worker"] = await publishes(commands["interrupt-worker"]!);
  published["send-worker to a running session"] = await publishes(commands["send-worker"]!);
  core.terminals.splice(0);
  published["send-worker that resumes its session"] = await publishes(commands["send-worker"]!);
  assert.deepEqual(published, {
    "exec": false, "open-session": true, "close-session": true, "drop-failed-session": false, "send-worker-outcome": false, "service": false, "link-port": true, "unlink-port": true,
    "send-worker to a running session": false, "send-worker that resumes its session": true, "interrupt-worker": false,
  });

  const kept = working();
  await client.command(pylonId, { kind: "send-worker", session, text: "kept", requestId: "msg:kept" });
  assert.deepEqual(await client.command(pylonId, { kind: "send-worker-outcome", requestId: "msg:kept" }), { kind: "send-worker-outcome", send: { outcome: "queued", terminal: kept.address, resumed: false } }, "a send-worker is remembered under its request ID");
  await client.command(pylonId, { kind: "exec", argv: ["true"], cwd: "/", timeoutMs: 1000 });
  assert.deepEqual(await client.command(pylonId, { kind: "send-worker-outcome", requestId: "msg:never" }), { kind: "send-worker-outcome", send: "unknown" });
});

test("a failing command rejects with the guest's error", async (t) => {
  const core = fakeCore({ answer: () => coreError("invalid_params", "terminal t9 is malformed") });
  const guest = fakeGuest((argv) => core.reply(argv) ?? { exitCode: 0, output: "" });
  const { client } = await setup(t, {}, guest);
  await running(client);
  await assert.rejects(client.command(pylonId, { kind: "close-session", terminal: "t9" }), /HTTP 500: terminal.get: terminal t9 is malformed/);
});

test("observations carry session facts from Herdr Core, and null when Core cannot be read", async (t) => {
  let readable = true;
  const core = fakeCore();
  core.add({ argv: ["claude"], labels: { "nexus.title": "review", "nexus.harness": "claude-code", "claude.session_id": "bd2c2d6b" }, status: { state: "working", app: "claude-code" } });
  const guest = fakeGuest((argv) => {
    if (argv[2]?.includes(outputsDir)) return { exitCode: 0, output: "" };
    if (argv[0] === "pgrep") return { exitCode: 1, output: "0\n" };
    if (argv.at(-1) === sessionsFile) return { exitCode: 3, output: "" }; // never paused, so no failed sessions
    assert.equal(coreRequest(argv)?.method, "terminal.list", "observing runs only a terminal.list, the sessions file read, the outputs listing and the count of attached terminals");
    return readable ? core.reply(argv)! : { exitCode: 1, output: "Error: exec failed" };
  });
  const logged: string[] = [];
  const { client } = await setup(t, { log: (line) => logged.push(line) }, guest);
  await running(client);

  const sessionsSeen = async () => {
    for await (const e of client.observe(AbortSignal.timeout(60_000))) {
      const p = e.type === "snapshot" ? e.observation.pylons[0] : assert.fail("the first event is a snapshot");
      return p?.phase === "running" ? p.sessions : assert.fail("the pylon runs");
    }
  };
  assert.deepEqual(await sessionsSeen(), [{ id: "t1", state: "running", terminal: "t1", harness: "claude-code", harnessSessionId: "bd2c2d6b", status: "working", title: "review" }]);
  readable = false;
  assert.equal(await sessionsSeen(), null);
  assert.equal(await sessionsSeen(), null);
  assert.deepEqual(logged.filter((l) => l.includes("sessions")), [`${pylonId} sessions: terminal.list exited 1 without a JSON reply: Error: exec failed. The control plane keeps the last list read until a read succeeds`], "logged once");
});

test("a stopped pylon's observation carries the sessions its backend kept from the pause", async (t) => {
  const { client, fake } = await setup(t, {}, fakeGuest(() => { throw new Error("a stopped pylon has no guest"); }));
  const recorded = [{ id: "t1", terminal: "t1", harness: "claude-code" as const, harnessSessionId: "bd2c2d6b", title: "review" }];
  const seen = async () => {
    for await (const e of client.observe(AbortSignal.timeout(60_000))) return e.type === "snapshot" ? e.observation.pylons[0] : assert.fail("the first event is a snapshot");
  };
  fake.pylons.set(pylonId, { pylonId, vm: "stopped", checkpoint: "ckpt-unit-1", image, sessions: recorded });
  assert.deepEqual(await seen(), { pylonId, phase: "stopped", checkpoint: "ckpt-unit-1", sessions: recorded });
  fake.pylons.set(pylonId, { pylonId, vm: "stopped", checkpoint: "ckpt-unit-1", image, sessions: null });
  assert.deepEqual(await seen(), { pylonId, phase: "stopped", checkpoint: "ckpt-unit-1", sessions: null });
});

test("NEXUS_API calls reach the API as the pylon the bridge named, get the URL once a spawn publishes the preview, and end with the probe", async (t) => {
  const bridge: { answer?: HostBridgeAnswer; closed: boolean } = { closed: false };
  const hostBridge: HostBridge = async (answer) => {
    bridge.answer = answer;
    return { async close() { bridge.closed = true; } };
  };
  const dir = await mkdtemp(join(tmpdir(), "nexus-probe-"));
  t.after(() => rm(dir, { recursive: true }));
  const gatewayPort = await freePort();
  const fake = fakeBackend();
  const guest = { ...fakeGuest(() => ({ exitCode: 1, output: "unused" })), linkPort: async () => "web", previewOrigin: () => "http://127.0.0.1:9" as const };
  const previews = { gatewayPort, routesFile: join(dir, "routes.json"), tailscale: fakeTailscale().cli, get: viaGateway(() => `http://127.0.0.1:${gatewayPort}`).get };
  const { client, probe } = await setup(t, { backend: { ...fake.backend, guest: () => guest, hostBridge }, previews });
  assert.ok(bridge.answer, "the probe started its bridge");
  const preview = bridge.answer(pylonId, JSON.stringify({ op: "preview", port: 3000 }));
  const env = envelope({ ...spawnJob, live: { previews: [{ service: "web", httpsPort: 10101 }], overlay: [] } }, node, Date.now());
  await client.submit(env);
  assert.equal((await finished(client, env.jobId)).state, "succeeded");
  assert.deepEqual(await preview, { status: 200, body: JSON.stringify({ service: "web", port: 3000, url: `https://${nodeHost}:10101/` }) });
  await probe.close();
  assert.ok(bridge.closed, "closing the probe closed its bridge");
});

test("observations carry the pylon's declared outputs", async (t) => {
  const output: DeclaredOutput = { id: "out-1-00000000", kind: "diff", base: "c".repeat(40), sha256: "0".repeat(64), title: null };
  const guest = fakeGuest((argv) => {
    if (coreRequest(argv) !== null) return coreOk({ terminals: [] });
    assert.ok(argv[2]?.includes(outputsDir));
    return { exitCode: 0, output: `${output.id}.json\t${JSON.stringify(output)}\n` };
  });
  const { client } = await setup(t, {}, guest);
  await running(client);
  for await (const e of client.observe(AbortSignal.timeout(60_000))) {
    const p = e.type === "snapshot" ? e.observation.pylons[0] : assert.fail("the first event is a snapshot");
    assert.deepEqual(p?.phase === "running" ? p.declaredOutputs : assert.fail("the pylon runs"), [output]);
    break;
  }
});

/** A running pylon whose guest runs each stream's argv as a local process, as docker exec or ssh would. */
async function streaming(t: import("node:test").TestContext) {
  const fake = fakeBackend();
  const logged: string[] = [];
  const guestStreams: ByteStream[] = [];
  const guest = {
    async stream(argv: readonly string[], log: (text: string) => void) {
      const stream = processStream(argv[0]!, argv.slice(1), log);
      guestStreams.push(stream);
      return stream;
    },
  } as Partial<Guest> as Guest;
  const ctx = await setup(t, { backend: { ...fake.backend, guest: () => guest }, log: (line) => logged.push(line) });
  await fake.backend.ensureRunning(boot, { previews: [], overlay: [] }, AbortSignal.timeout(60_000));
  return { ...ctx, logged, guestStreams };
}

async function readAll(stream: ByteStream): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

test("a raw pipe carries stdout only, and its stderr goes to the probe's log", async (t) => {
  const { client, logged } = await streaming(t);
  const stream = await client.stream(pylonId, ["sh", "-c", "printf out-bytes; printf err-bytes >&2; exit 3"]);
  assert.equal(await readAll(stream), "out-bytes");
  assert.deepEqual(await stream.done, { kind: "exited", code: 3 });
  assert.ok(logged.some((line) => line.includes(pylonId) && line.includes("err-bytes")), JSON.stringify(logged));
});

test("stdin reaches the guest process, and close ends it", async (t) => {
  const { client } = await streaming(t);
  const stream = await client.stream(pylonId, ["cat"]);
  await stream.write(new TextEncoder().encode("hello through the probe"));
  await stream.close();
  assert.equal(await readAll(stream), "hello through the probe");
  assert.deepEqual(await stream.done, { kind: "exited", code: 0 });
});

test("a stream whose caller left while the guest started it is told so, and the process it got anyway has its stdin closed", async (t) => {
  const fake = fakeBackend();
  const logged: string[] = [];
  const starts: { signal: AbortSignal; start(stream: ByteStream): void }[] = [];
  const guest = {
    stream: (_argv: readonly string[], _log: (text: string) => void, signal?: AbortSignal) => new Promise<ByteStream>((start) => starts.push({ signal: signal!, start })),
  } as Partial<Guest> as Guest;
  const { probe } = await setup(t, { backend: { ...fake.backend, guest: () => guest }, log: (line) => logged.push(line) });
  await fake.backend.ensureRunning(boot, { previews: [], overlay: [] }, AbortSignal.timeout(60_000));
  const caller = connect({ host: "127.0.0.1", port: probe.port, allowHalfOpen: true });
  t.after(() => caller.destroy());
  let answered = "";
  caller.on("data", (chunk: Buffer) => { answered += chunk.toString(); });
  caller.write(`GET ${streamPath(pylonId, ["cat"])} HTTP/1.1\r\nhost: probe\r\nconnection: upgrade\r\nupgrade: ${streamProtocol}\r\n\r\n`);
  await until("the guest is asked to start the stream", () => starts.length === 1);
  assert.equal(starts[0]!.signal.aborted, false);
  caller.end();
  await until("the start is aborted", () => starts[0]!.signal.aborted);
  const late = processStream("cat", [], () => undefined);
  starts[0]!.start(late);
  assert.deepEqual(await late.done, { kind: "exited", code: 0 }, "cat exits once its stdin ends");
  await until("the probe closes the connection of a caller that gave up", () => caller.readableEnded);
  assert.equal(answered, "", "no 101");
  assert.deepEqual(logged.filter((line) => /EPIPE|write after/.test(line)), []);
});

/** A guest whose stream starts when the test says, with the signal the probe passed. */
async function slowStarts(t: import("node:test").TestContext, streamTiming: { startMs: number; hangUpMs: number }) {
  const fake = fakeBackend();
  const starts: { signal: AbortSignal; start(stream: ByteStream): void }[] = [];
  const guest = {
    stream: (_argv: readonly string[], _log: (text: string) => void, signal?: AbortSignal) => new Promise<ByteStream>((start) => starts.push({ signal: signal!, start })),
  } as Partial<Guest> as Guest;
  const ctx = await setup(t, { backend: { ...fake.backend, guest: () => guest }, streamTiming });
  await fake.backend.ensureRunning(boot, { previews: [], overlay: [] }, AbortSignal.timeout(60_000));
  return { ...ctx, starts };
}

/** A process that takes its stdin's end and never exits until it is dropped, writing until then unless `closesOutput`. */
function hangingStream(closesOutput = false) {
  let dropped = false;
  let drop!: () => void;
  const gone = new Promise<void>((resolve) => { drop = resolve; });
  const stream: ByteStream = {
    async write() {},
    async close() {},
    abort() { dropped = true; drop(); },
    done: gone.then(() => ({ kind: "lost" as const })),
    async *[Symbol.asyncIterator]() { if (!closesOutput) await gone; },
  };
  return { stream, dropped: () => dropped };
}

test("a guest that does not start the stream in time gets a 504 that says its pylon is not answering, and its start is aborted", async (t) => {
  const { client, starts } = await slowStarts(t, { startMs: 50, hangUpMs: 50 });
  await assert.rejects(client.stream(pylonId, ["herdr"]), (err: Error & { code?: string }) => {
    assert.equal(err.code, "unreachable");
    assert.equal(err.message, `${node}: pylon ${pylonId} is not answering: it did not start a process within 0.05 s. It may be out of memory or busy. Pausing and waking it, as archiving and unarchiving its thread does, gives it a fresh VM`);
    return true;
  });
  assert.equal(starts[0]!.signal.aborted, true);
  const late = hangingStream();
  starts[0]!.start(late.stream);
  await until("the late process is dropped", late.dropped);
});

test("a process nobody reads that does not exit once its stdin closes is dropped after the hang-up time, even once its output ends", async (t) => {
  const { probe, starts } = await slowStarts(t, { startMs: 60_000, hangUpMs: 50 });
  for (const closesOutput of [false, true]) {
    const caller = connect({ host: "127.0.0.1", port: probe.port, allowHalfOpen: true });
    t.after(() => caller.destroy());
    caller.write(`GET ${streamPath(pylonId, ["cat"])} HTTP/1.1\r\nhost: probe\r\nconnection: upgrade\r\nupgrade: ${streamProtocol}\r\n\r\n`);
    await until("the guest is asked to start the stream", () => starts.length === 1);
    caller.end();
    await until("the start is aborted", () => starts[0]!.signal.aborted);
    const late = hangingStream(closesOutput);
    starts.shift()!.start(late.stream);
    await until(`the late process is dropped, closing its output: ${closesOutput}`, late.dropped, 5000);
  }
});

test("a checkout read fits the probe's stream request and comes back through it", async (t) => {
  const { client } = await streaming(t);
  const repo = await mkdtemp(join(tmpdir(), "nexus-probe-checkout-"));
  t.after(() => rm(repo, { recursive: true }));
  await writeFile(join(repo, "app.txt"), "one\n");
  await promisify(execFile)("git", ["-C", repo, "init", "-q"]);
  const reader = checkoutReader((request) => client.stream(pylonId, request), repo);
  assert.deepEqual(await reader.list(""), { path: "", entries: [{ name: ".git", kind: "dir", size: null }, { name: "app.txt", kind: "file", size: 4 }], truncated: false });
  assert.equal((await reader.read("app.txt")).toString(), "one\n");
});

test("a process that closes its stdin still delivers its output and exit code", async (t) => {
  const { client } = await streaming(t);
  const dir = await mkdtemp(join(tmpdir(), "nexus-probe-stdin-"));
  t.after(() => rm(dir, { recursive: true }));
  const written = join(dir, "written");
  const stream = await client.stream(pylonId, ["sh", "-c", 'exec 0<&-; printf closed; until [ -e "$0" ]; do sleep 0.01; done; printf done; exit 7', written]);
  const output = stream[Symbol.asyncIterator]();
  assert.equal(Buffer.from((await output.next()).value!).toString(), "closed");
  await stream.write(new TextEncoder().encode("nobody reads this"));
  await writeFile(written, "");
  const rest: Uint8Array[] = [];
  for (let chunk = await output.next(); !chunk.done; chunk = await output.next()) rest.push(chunk.value);
  assert.equal(Buffer.concat(rest).toString(), "done");
  assert.deepEqual(await stream.done, { kind: "exited", code: 7 });
});

test("a caller that resets its stream connection during whois does not take the probe down", async (t) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const reset = Promise.withResolvers<void>();
  const { client, probe } = await setup(t, {
    whois: async () => { entered.resolve(); await release.promise; return controlPlane; },
    log: () => reset.resolve(),
  });
  const socket = connect(probe.port, "127.0.0.1");
  socket.write(`GET /v1/pylons/${pylonId}/stream?request=${encodeURIComponent(JSON.stringify({ argv: ["true"] }))} HTTP/1.1\r\nhost: probe\r\nconnection: upgrade\r\nupgrade: nexus-stream\r\n\r\n`);
  await entered.promise;
  socket.resetAndDestroy();
  await reset.promise;
  release.resolve();
  assert.equal(await client.job("after-reset" as JobId), "unknown", "the probe still answers");
});

test("a stream to a pylon that is not running is refused as not-running", async (t) => {
  const { client } = await setup(t);
  await assert.rejects(client.stream(pylonId, ["true"]), { code: "not-running" });
});

test("a stream request with a pty is refused with 400, and one without the pty key is served", async (t) => {
  const { probe, guestStreams } = await streaming(t);
  const ask = async (request: unknown) => {
    const socket = connect(probe.port, "127.0.0.1");
    socket.write(`GET /v1/pylons/${pylonId}/stream?request=${encodeURIComponent(JSON.stringify(request))} HTTP/1.1\r\nhost: probe\r\nconnection: upgrade\r\nupgrade: nexus-stream\r\n\r\n`);
    const [head] = await once(socket, "data") as [Buffer];
    socket.destroy();
    return head.toString();
  };
  const refused = await ask({ pty: { cols: 80, rows: 24 }, argv: ["cat"] });
  assert.match(refused, /^HTTP\/1\.1 400 /);
  assert.match(refused, /a stream request has no pty\. A terminal's pty is made in the guest, as guest-terminal\.ts does$/);
  assert.equal(guestStreams.length, 0, "nothing started in the guest");
  assert.match(await ask({ argv: ["true"] }), /^HTTP\/1\.1 101 /);
});

test("terminals attached to Herdr in the guest, such as nexus attach, count as attached clients", async (t) => {
  const guest = fakeGuest((argv) => coreRequest(argv) !== null ? coreNotRunning
    : argv[0] === "pgrep" ? { exitCode: 0, output: "2\n" } : { exitCode: 0, output: "" });
  const { client } = await setup(t, {}, guest);
  await running(client);
  for await (const e of client.observe(AbortSignal.timeout(60_000))) {
    const p = e.type === "snapshot" ? e.observation.pylons[0] : assert.fail(e.type);
    assert.ok(p?.phase === "running" && p.attachedClients === 2, JSON.stringify(p));
    break;
  }
});

test("a count of attached terminals that fails reads as none, is logged once, and fails nothing else of the observation", async (t) => {
  const logged: string[] = [];
  let counted = false;
  const guest = fakeGuest((argv) => coreRequest(argv) !== null ? coreNotRunning
    : argv[0] === "pgrep" ? (counted ? { exitCode: 0, output: "1\n" } : { exitCode: 127, output: "sh: pgrep: not found" }) : { exitCode: 0, output: "" });
  const { client } = await setup(t, { log: (line) => logged.push(line) }, guest);
  await running(client);
  const attachedClients = async () => {
    for await (const e of client.observe(AbortSignal.timeout(60_000))) {
      const p = e.type === "snapshot" ? e.observation.pylons[0] : assert.fail(e.type);
      return p?.phase === "running" ? p.attachedClients : assert.fail(JSON.stringify(p));
    }
  };
  assert.equal(await attachedClients(), 0);
  assert.equal(await attachedClients(), 0);
  assert.equal(logged.filter((line) => line.includes("attached terminals")).length, 1, logged.join("\n"));
  assert.match(logged.find((line) => line.includes("attached terminals"))!, /pgrep exited 127: sh: pgrep: not found. They count as none until a count succeeds/);
  counted = true;
  assert.equal(await attachedClients(), 1, "a count that succeeds again is reported");
});

test("a count of attached terminals that fails is logged again after its pylon was seen stopped and running again", async (t) => {
  const logged: string[] = [];
  const guest = fakeGuest((argv) => coreRequest(argv) !== null ? coreNotRunning
    : argv[0] === "pgrep" ? { exitCode: 127, output: "sh: pgrep: not found" } : { exitCode: 0, output: "" });
  const { client, fake } = await setup(t, { log: (line) => logged.push(line) }, guest);
  await running(client);
  const phase = async () => {
    for await (const e of client.observe(AbortSignal.timeout(60_000))) return e.type === "snapshot" ? e.observation.pylons[0]?.phase : assert.fail(e.type);
  };
  const failures = () => logged.filter((line) => line.includes("attached terminals")).length;
  assert.equal(await phase(), "running");
  assert.equal(failures(), 1);
  fake.pylons.set(pylonId, { pylonId, vm: "stopped", checkpoint: "ckpt-unit-1", image, sessions: null });
  assert.equal(await phase(), "stopped");
  fake.pylons.set(pylonId, { pylonId, vm: "running", checkpoint: "ckpt-unit-1", image, bootedAt: "2027-01-01T01:00:00Z" });
  assert.equal(await phase(), "running");
  assert.equal(failures(), 2, logged.join("\n"));
});

test("a dropped connection is a lost stream, and the guest process's stdin ends", async (t) => {
  const { client, probe, guestStreams } = await streaming(t);
  const stream = await client.stream(pylonId, ["cat"]);
  await probe.close();
  assert.deepEqual(await stream.done, { kind: "lost" });
  assert.deepEqual(await guestStreams[0]!.done, { kind: "exited", code: 0 });
});

/** A fixed gateway port, as a real probe has, so a second probe in the same test recognizes the first one's entries. */
async function previewSetup(t: import("node:test").TestContext, services: Guest["services"] = () => Promise.reject(new Error("unused"))) {
  const dir = await mkdtemp(join(tmpdir(), "nexus-probe-"));
  t.after(() => rm(dir, { recursive: true }));
  const gatewayPort = await freePort();
  const tailscale = fakeTailscale();
  const fake = fakeBackend();
  let answer: HostBridgeAnswer | undefined;
  const backend: VmBackend = {
    ...fake.backend,
    hostBridge: async (a) => {
      answer = a;
      return { async close() {} };
    },
    guest: (id) => ({
      // Nothing listens there.
      previewOrigin: () => fake.pylons.get(id)?.vm === "running" ? "http://127.0.0.1:9" : { unavailable: `${id} is not running` },
      services, linkPort: async (port: number) => `port-${port}`, unlinkPort: async () => null,
    }) as unknown as Guest,
  };
  const logged: string[] = [];
  const previews = { gatewayPort, routesFile: join(dir, "routes.json"), tailscale: tailscale.cli, get: viaGateway(() => `http://127.0.0.1:${gatewayPort}`).get };
  const open = () => setup(t, { backend, previews, log: (line) => logged.push(line) });
  const run = async (client: ReturnType<typeof connectProbe>, job: Job, state: JobStatus["state"] = "succeeded") => {
    const env = envelope(job, node, Date.now());
    await client.submit(env);
    assert.equal((await finished(client, env.jobId)).state, state);
  };
  const visit = (httpsPort: number, headers: Record<string, string> = {}) => new Promise<{ status: number; type: string | undefined; body: string }>((resolve, reject) => {
    request({ host: "127.0.0.1", port: gatewayPort, headers: { host: `${nodeHost}:${httpsPort}`, ...headers } }, async (res) => {
      let body = "";
      for await (const chunk of res) body += chunk;
      resolve({ status: res.statusCode!, type: res.headers["content-type"], body });
    }).on("error", reject).end();
  });
  /** A NEXUS_API call from the pylon. */
  const api = async (request: object) => {
    assert.ok(answer, "the probe started its bridge");
    return answer(pylonId, JSON.stringify(request));
  };
  return { tailscale, open, run, visit, api, gatewayPort, logged, fake };
}

const withPreview = (id: PylonId, httpsPort: number): Job =>
  ({ ...spawnJob, pylonId: id, boot: { ...boot, pylonId: id }, live: { previews: [{ service: "web", httpsPort }], overlay: [] } }) as Job;

test("spawn publishes its previews, a hit arrives on observe, pause keeps them and delete unpublishes them", async (t) => {
  const { tailscale, open, run, visit } = await previewSetup(t);
  const { client } = await open();
  await run(client, withPreview(pylonId, 10000));
  assert.deepEqual(Object.keys(tailscale.entries()), ["10000"]);

  const events = observing(t, client);
  const snapshot: ProbeEvent | undefined = (await events.next()).value;
  assert.ok(snapshot?.type === "snapshot");
  const observed = snapshot.observation.pylons.find((p) => p.pylonId === pylonId);
  assert.ok(observed?.phase === "running");
  assert.deepEqual(observed.previews, [{ service: "web", httpsPort: 10000 }], "observations report the published previews");
  assert.deepEqual(snapshot.observation.previewRoutes, [{ httpsPort: 10000, pylonId, service: "web" }], "and the node's routes");
  assert.equal((await visit(10000, { "tailscale-user-login": "someone@example.com" })).status, 502, "the fake guest origin is not listening");
  const hit = (await events.next()).value;
  assert.ok(hit?.type === "preview-hit");
  assert.deepEqual({ pylonId: hit.pylonId, service: hit.service, login: hit.login }, { pylonId, service: "web", login: "someone@example.com" });

  const routesAfter = async (kind: Job["kind"]) => {
    for (;;) {
      const event: ProbeEvent | undefined = (await events.next()).value;
      if (event?.type === "snapshot" && event.observation.jobs.some((j) => j.kind === kind && j.state === "succeeded")) return event.observation.previewRoutes;
    }
  };
  await run(client, { kind: "pause", pylonId, checkpoint: "ckpt-unit-1" });
  assert.deepEqual(Object.keys(tailscale.entries()), ["10000"]);
  assert.deepEqual(await routesAfter("pause"), [{ httpsPort: 10000, pylonId, service: "web" }], "a paused pylon keeps its route");
  await run(client, { kind: "delete", pylonId });
  assert.deepEqual(tailscale.entries(), {});
  assert.deepEqual(await routesAfter("delete"), []);
});

test("observations carry the supervisor's services, and null when it cannot be read", async (t) => {
  let web: ServiceFact | Error = { name: "web", state: "ready", port: 3000, declared: true, wantsPreview: true };
  const ops: string[] = [];
  const { open, run, logged } = await previewSetup(t, async (op) => {
    ops.push(op);
    if (web instanceof Error) throw web;
    return { services: [web] };
  });
  const { client } = await open();
  await run(client, withPreview(pylonId, 10000));
  const seen = async () => {
    for await (const e of client.observe(AbortSignal.timeout(60_000))) {
      const p = e.type === "snapshot" ? e.observation.pylons[0] : assert.fail("the first event is a snapshot");
      return p?.phase === "running" ? p.services : assert.fail("the pylon runs");
    }
  };
  assert.deepEqual(await seen(), [web]);
  web = new Error("the controller is gone");
  assert.equal(await seen(), null);
  assert.ok(logged.includes(`${pylonId} services: the controller is gone`));
  assert.deepEqual(new Set(ops), new Set(["list"]), "observing starts and stops nothing");
});

/** /proc/net/tcp with these ports listening on 0.0.0.0. */
const procTcp = (...ports: number[]) => [
  "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
  ...ports.map((port, i) => `   ${i}: 00000000:${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 ${2000 + i} 1 0000000000000000 100 0 0 10 0`),
].join("\n");

/** A guest whose only answers are /proc/net/tcp with `ports()`, no Herdr Core running, and `linkPort`. */
function listeningGuest(ports: () => number[], linked: number[] = []): Guest {
  return {
    ...fakeGuest((argv) => coreRequest(argv) !== null ? coreNotRunning
      : argv[0] === "sh" && argv[2]!.includes("/proc/net/tcp") ? { exitCode: 0, output: procTcp(...ports()) }
      : { exitCode: 1, output: `unexpected ${argv.join(" ")}` }),
    services: async () => ({ services: [] }),
    async linkPort(port) {
      linked.push(port);
      return `port-${port}`;
    },
  };
}

const runningPylon = (e: ProbeEvent) => {
  const p = e.type === "snapshot" ? e.observation.pylons.find((o) => o.pylonId === pylonId) : undefined;
  return p?.phase === "running" ? p : undefined;
};

test("observations carry the ports the guest listens on, and one that starts listening between snapshots publishes a snapshot", async (t) => {
  let ports = [5173];
  const { client } = await setup(t, { listeningPollMs: 20 }, listeningGuest(() => ports));
  const env = envelope(spawnJob, node, Date.now());
  await client.submit(env);
  await finished(client, env.jobId);
  const events = observing(t, client);
  assert.deepEqual(runningPylon((await events.next()).value)?.listening, [{ port: 5173 }]);
  ports = [3000, 5173];
  for (;;) {
    const listening = runningPylon((await events.next()).value)?.listening;
    if (listening === undefined) continue;
    assert.deepEqual(listening, [{ port: 3000 }, { port: 5173 }]);
    break;
  }
});

test("a listening poll reads the ports of the pylons the last snapshot saw running, and lists no pylons", async (t) => {
  let ports = [5173];
  let reads = 0;
  const readWaiters = new Set<() => void>();
  const { client, fake } = await setup(t, { listeningPollMs: 5 }, listeningGuest(() => {
    reads++;
    for (const resolve of readWaiters) resolve();
    readWaiters.clear();
    return ports;
  }));
  const env = envelope(spawnJob, node, Date.now());
  await client.submit(env);
  await finished(client, env.jobId);
  const events = observing(t, client);
  assert.deepEqual(runningPylon((await events.next()).value)?.listening, [{ port: 5173 }]);
  let listed = 0;
  const list = fake.backend.list;
  fake.backend.list = () => { listed++; return list(); };
  const target = reads + 15;
  while (reads < target) await new Promise<void>((resolve) => readWaiters.add(resolve));
  assert.equal(listed, 0, "15 polls listed nothing");
  ports = [3000, 5173];
  assert.deepEqual(runningPylon((await events.next()).value)?.listening, [{ port: 3000 }, { port: 5173 }], "a poll still sees the new port");
  assert.equal(listed, 1, "only the snapshot that the change published listed the pylons");
});

test("a link-port command links the port in the guest, answers its service, and publishes a snapshot", async (t) => {
  const linked: number[] = [];
  const { client } = await setup(t, { listeningPollMs: 60_000 }, listeningGuest(() => [3000], linked));
  const env = envelope(spawnJob, node, Date.now());
  await client.submit(env);
  await finished(client, env.jobId);
  const events = observing(t, client);
  assert.equal((await events.next()).value?.type, "snapshot");
  assert.deepEqual(await client.command(pylonId, { kind: "link-port", port: 3000 }), { kind: "link-port", service: "port-3000" });
  assert.deepEqual(linked, [3000]);
  assert.equal((await events.next()).value?.type, "snapshot", "the control plane sees the new service without waiting a minute");
  await assert.rejects(client.command(pylonId, { kind: "link-port", port: 0 }), /HTTP 400: command.port: Too small: expected number to be >=1$/);
  await assert.rejects(client.command(pylonId, { kind: "link-port", port: 22 }), /HTTP 400: command.port: is Nexus's own: sshd's 22/);
  assert.deepEqual(linked, [3000], "a refused port reaches no guest");
});

test("opening or closing a session publishes a snapshot that lists the change", async (t) => {
  // Claude waits at its login, which keeps the session open for its human.
  const core = fakeCore({ start: (t) => { t.status = { state: "blocked", app: "claude-code" }; } });
  const guest = fakeGuest((argv) => core.reply(argv) ?? { exitCode: argv.at(-1) === sessionsFile ? 3 : 0, output: "" });
  const { client } = await setup(t, {}, guest);
  await running(client);
  const events = observing(t, client);
  assert.equal((await events.next()).value?.type, "snapshot");
  const sessions = async () => {
    const e = (await events.next()).value;
    const p = e?.type === "snapshot" ? e.observation.pylons[0] : assert.fail(`a snapshot, not ${e?.type}`);
    return p?.phase === "running" ? p.sessions?.map((f: { title?: string }) => f.title) : assert.fail("the pylon runs");
  };
  assert.deepEqual(await client.command(pylonId, { kind: "open-session", harness: "claude-code", title: "review" }), { kind: "open-session", terminal: "t1" });
  assert.deepEqual(await sessions(), ["review"], "the control plane sees the new session without waiting a minute");
  await client.command(pylonId, { kind: "close-session", terminal: "t1" });
  assert.deepEqual(await sessions(), []);
});

test("an unlink-port command waits for a read in flight, which is published before it answers, and the next read leaves the port out", async (t) => {
  let ports = [3000];
  let linked = [3000];
  let gate: PromiseWithResolvers<void> | null = null;
  let reads = 0;
  let unlinkedDuringRead = false;
  const guest: Guest = {
    ...listeningGuest(() => ports),
    async services() {
      reads++;
      await gate?.promise;
      return { services: linked.map((port): ServiceFact => ({ name: `port-${port}`, state: "ready", port, declared: false, wantsPreview: true })) };
    },
    async unlinkPort(port) {
      unlinkedDuringRead ||= gate !== null;
      // A pylon's unlink is a controller round trip, long after the read published before it reached the control plane.
      await until("the read in flight reaches the observer", () => seen.length === 2);
      linked = linked.filter((p) => p !== port);
      return null;
    },
  };
  const { client } = await setup(t, { listeningPollMs: 20 }, guest);
  const env = envelope(spawnJob, node, Date.now());
  await client.submit(env);
  await finished(client, env.jobId);
  const abort = new AbortController();
  t.after(() => abort.abort());
  const seen: string[] = [];
  void (async () => {
    for await (const event of client.observe(abort.signal)) {
      const services = runningPylon(event)?.services;
      if (services) seen.push(`read ${services.map((s) => s.name).join(" ") || "none"}`);
    }
  })().catch(() => undefined);
  /** The deadline only ends a hang: a loaded suite can take seconds over what takes milliseconds alone. */
  const until = async (what: string, predicate: () => boolean) => {
    for (const deadline = Date.now() + 60_000; !predicate();) {
      if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  await until("the first snapshot arrives", () => seen.length === 1);

  gate = Promise.withResolvers();
  const before = reads;
  ports = [3000, 5173];
  await until("a read is in flight", () => reads > before);
  const reply = client.command(pylonId, { kind: "unlink-port", port: 3000 }).then((result) => { seen.push("reply"); return result; });
  // Nothing shows the command has reached the probe's queue, so it gets a moment to overtake the read.
  await new Promise((r) => setTimeout(r, 50));
  gate.resolve();
  gate = null;
  assert.deepEqual(await reply, { kind: "unlink-port", refused: null });
  assert.equal(unlinkedDuringRead, false, "the unlink waits for the read in flight");
  assert.deepEqual(linked, []);
  await until("the next read is published", () => seen.at(-1) === "read none");
  assert.deepEqual(seen, ["read port-3000", "read port-3000", "reply", "read none"]);
  await assert.rejects(client.command(pylonId, { kind: "unlink-port", port: 22 }), /HTTP 400: command.port: is Nexus's own: sshd's 22/);
});

test("observations report the previews of the pylon's last successful spawn, not of a spawn that failed", async (t) => {
  const { tailscale, open, run, gatewayPort } = await previewSetup(t);
  const { client } = await open();
  const observedPreviews = async () => {
    const snapshot = await snapshotOf(client);
    const observed = snapshot.observation.pylons.find((p) => p.pylonId === pylonId);
    assert.ok(observed?.phase === "running");
    return observed.previews;
  };
  await run(client, withPreview(pylonId, 10000));
  tailscale.failOnce(`serve --bg --https=10001 http://127.0.0.1:${gatewayPort}`);
  const both: Job = { ...spawnJob, live: { previews: [{ service: "web", httpsPort: 10000 }, { service: "api", httpsPort: 10001 }], overlay: [] }, liveHash: "hash-2" as LiveHash };
  await run(client, both, "failed");
  assert.deepEqual(await observedPreviews(), [{ service: "web", httpsPort: 10000 }]);
  await run(client, both);
  assert.deepEqual(await observedPreviews(), [{ service: "web", httpsPort: 10000 }, { service: "api", httpsPort: 10001 }]);
});

test("an unlinked port's route is withdrawn at once, and the pylon counts as unapplied until a spawn that started after it", async (t) => {
  const { open, run, visit, fake } = await previewSetup(t);
  const { client } = await open();
  const linked: Job = { ...spawnJob, live: { previews: [{ service: "web", httpsPort: 10000 }, { service: "port-3000", httpsPort: 10001 }], overlay: [] } };
  const observed = async () => {
    const snapshot = await snapshotOf(client);
    const pylon = snapshot.observation.pylons.find((p) => p.pylonId === pylonId);
    assert.ok(pylon?.phase === "running");
    return { liveHash: pylon.liveHash, previews: pylon.previews.map((p) => p.service) };
  };
  await run(client, linked);
  assert.equal((await visit(10001)).status, 502, "routed to the guest, where nothing listens");

  // A spawn of the same live spec in flight, as when the port is linked again before a snapshot reads the gap.
  fake.hold();
  const inFlight = envelope(linked, node, Date.now());
  await client.submit(inFlight);
  assert.deepEqual(await client.command(pylonId, { kind: "unlink-port", port: 3000 }), { kind: "unlink-port", refused: null });
  assert.equal((await visit(10001)).status, 404);
  assert.deepEqual(await observed(), { liveHash: null, previews: ["web"] }, "the planner sees the pylon unapplied, so it spawns again");
  fake.release();
  assert.equal((await finished(client, inFlight.jobId)).state, "succeeded");
  assert.deepEqual(await observed(), { liveHash: null, previews: ["web"] }, "a spawn that started before the withdraw does not count as applied");
});

test("a spawn planned before an unlink that reaches the probe after it leaves the port unrouted, until the port is linked again", async (t) => {
  const { open, run, visit } = await previewSetup(t);
  const { client } = await open();
  const linked: Job = { ...spawnJob, live: { previews: [{ service: "web", httpsPort: 10000 }, { service: "port-3000", httpsPort: 10001 }], overlay: [] } };
  const observed = async () => {
    const snapshot = await snapshotOf(client);
    const pylon = snapshot.observation.pylons.find((p) => p.pylonId === pylonId);
    assert.ok(pylon?.phase === "running");
    return { liveHash: pylon.liveHash, previews: pylon.previews.map((p) => p.service), routes: snapshot.observation.previewRoutes?.map((r) => r.service) };
  };
  await run(client, linked);
  assert.deepEqual(await client.command(pylonId, { kind: "unlink-port", port: 3000 }), { kind: "unlink-port", refused: null });

  await run(client, linked);
  assert.equal((await visit(10001)).status, 404);
  assert.deepEqual(await observed(), { liveHash: null, previews: ["web"], routes: ["web"] }, "it does not count as applied, so the planner spawns again");

  assert.deepEqual(await client.command(pylonId, { kind: "link-port", port: 3000 }), { kind: "link-port", service: "port-3000" });
  await run(client, linked);
  assert.equal((await visit(10001)).status, 502, "linking it again is what lets a spawn route it");
  assert.deepEqual(await observed(), { liveHash: "hash-1", previews: ["web", "port-3000"], routes: ["web", "port-3000"] });
});

test("NEXUS_API's unpreview withdraws the port's route and its preview lets a spawn route it again, as the commands do", async (t) => {
  const { open, run, visit, api } = await previewSetup(t);
  const { client } = await open();
  const linked: Job = { ...spawnJob, live: { previews: [{ service: "web", httpsPort: 10000 }, { service: "port-3000", httpsPort: 10001 }], overlay: [] } };
  await run(client, linked);
  assert.deepEqual(await api({ op: "unpreview", port: 3000 }), { status: 200, body: JSON.stringify({ port: 3000 }) });
  assert.equal((await visit(10001)).status, 404, "the route is withdrawn before the reply");
  await run(client, linked);
  assert.equal((await visit(10001)).status, 404, "a spawn planned before the unlink leaves it unrouted");

  const preview = api({ op: "preview", port: 3000 });
  const abort = new AbortController();
  await client.observe(abort.signal)[Symbol.asyncIterator]().next(); // read after the link, which runs in the read queue
  abort.abort();
  await run(client, linked);
  assert.deepEqual(await preview, { status: 200, body: JSON.stringify({ service: "port-3000", port: 3000, url: `https://${nodeHost}:10001/` }) });
  assert.equal((await visit(10001)).status, 502, "linking it again is what lets a spawn route it");
});

test("a spawn that started before an unlink leaves the unlinked port unrouted, so a pause right after keeps no route to it", async (t) => {
  const { tailscale, open, run, visit, fake } = await previewSetup(t);
  const { client } = await open();
  const linked: Job = { ...spawnJob, live: { previews: [{ service: "web", httpsPort: 10000 }, { service: "port-3000", httpsPort: 10001 }], overlay: [] } };
  await run(client, linked);
  fake.hold();
  const stale = envelope(linked, node, Date.now());
  await client.submit(stale);
  assert.deepEqual(await client.command(pylonId, { kind: "unlink-port", port: 3000 }), { kind: "unlink-port", refused: null });
  fake.release();
  assert.equal((await finished(client, stale.jobId)).state, "succeeded");
  assert.equal((await visit(10001)).status, 404, "the stale spawn's converge left the withdrawn port out");
  assert.deepEqual(Object.keys(tailscale.entries()), ["10000"]);

  await run(client, { kind: "pause", pylonId, checkpoint: "ckpt-unit-1" });
  const snapshot = await snapshotOf(client);
  assert.deepEqual(snapshot.observation.previewRoutes, [{ httpsPort: 10000, pylonId, service: "web" }], "the paused pylon keeps only web's route");
});

test("a service declared under an unlinked port's name with a preview is routed again once a read shows it", async (t) => {
  let facts: ServiceFact[] = [];
  const { open, run, visit } = await previewSetup(t, async () => ({ services: facts }));
  const { client } = await open();
  const linked: Job = { ...spawnJob, live: { previews: [{ service: "web", httpsPort: 10000 }, { service: "port-3000", httpsPort: 10001 }], overlay: [] } };
  const observedHash = async () => {
    const snapshot = await snapshotOf(client);
    const pylon = snapshot.observation.pylons.find((p) => p.pylonId === pylonId);
    assert.ok(pylon?.phase === "running");
    return pylon.liveHash;
  };
  await run(client, linked);
  assert.deepEqual(await client.command(pylonId, { kind: "unlink-port", port: 3000 }), { kind: "unlink-port", refused: null });
  facts = [{ name: "port-3000", state: "ready", port: 4000, declared: true, wantsPreview: true }];
  assert.equal(await observedHash(), null);

  await run(client, linked);
  assert.equal((await visit(10001)).status, 502, "routed to the declared service");
  assert.equal(await observedHash(), "hash-1");
});

test("after a probe restart a paused pylon keeps its preview, and a hit gets the waking page and is reported", async (t) => {
  const { tailscale, open, run, visit } = await previewSetup(t);
  const first = await open();
  await run(first.client, withPreview(pylonId, 10000));
  await run(first.client, { kind: "pause", pylonId, checkpoint: "ckpt-unit-1" });
  await first.probe.close();

  const { client } = await open();
  // Another pylon's spawn sweeps entries the table does not map. The paused pylon's is on file, so it stays.
  await run(client, withPreview("pylon-other" as PylonId, 10001));
  assert.deepEqual(Object.keys(tailscale.entries()).sort(), ["10000", "10001"]);

  const events = observing(t, client);
  assert.equal((await events.next()).value?.type, "snapshot");
  const page = await visit(10000, { accept: "text/html,application/xhtml+xml" });
  assert.equal(page.status, 503);
  assert.match(page.type ?? "", /^text\/html/);
  assert.match(page.body, /http-equiv="refresh"/);
  const hit = (await events.next()).value;
  assert.ok(hit?.type === "preview-hit" && hit.pylonId === pylonId && hit.service === "web");
});

test("probe git observations derive pushed-branch outputs and bound reads across snapshots and failures", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let reads = 0;
  let readable = true;
  const facts: GitFacts = { head: "a".repeat(40), branch: "agent-deploys", dirty: true, branches: [{ name: "agent-deploys", head: "a".repeat(40), pushedAs: "origin/agent-deploys" }] };
  const guest = fakeGuest((argv) => {
    if (argv[0] === "python3" && argv[3]?.includes("for-each-ref")) {
      reads++;
      return readable ? { exitCode: 0, output: JSON.stringify(facts) } : { exitCode: null, output: "" };
    }
    if (coreRequest(argv) !== null) return coreOk({ terminals: [] });
    if (argv.at(-1) === sessionsFile) return { exitCode: 3, output: "" };
    if (argv[2]?.includes(outputsDir)) return { exitCode: 0, output: "" };
    return { exitCode: 1, output: "" };
  });
  const logged: string[] = [];
  const { client, fake } = await setup(t, { log: (line) => logged.push(line) }, guest);
  fake.pylons.set(pylonId, { pylonId, vm: "running", checkpoint: null, image, bootedAt: "2027-01-01T00:00:00Z" });
  const snapshot = async () => {
    for await (const event of client.observe(AbortSignal.timeout(60_000))) {
      assert.equal(event.type, "snapshot");
      if (event.type === "snapshot") return event;
    }
    return assert.fail("missing snapshot");
  };
  const first = await snapshot();
  const p = first.observation.pylons[0]!;
  assert.ok(p.phase === "running");
  assert.deepEqual(p.git, facts);
  assert.equal(reads, 1);
  const outputs = ingest(first, node, new Map([[pylonId, "absent"]]), now).filter((w) => w.record === "output");
  assert.deepEqual(outputs, [
    { record: "output", pylonId, kind: "branch", ref: "origin/agent-deploys" },
    { record: "output", pylonId, kind: "diff", ref: facts.head },
  ]);
  await snapshot();
  assert.equal(reads, 1, "reconnecting observers reuse the same bounded read");
  readable = false;
  now += 60_000;
  const failed = (await snapshot()).observation.pylons[0]!;
  assert.ok(failed.phase === "running");
  assert.equal(failed.git, null);
  assert.deepEqual(failed.sessions, []);
  await snapshot();
  assert.equal(reads, 2, "failures are cached too");
  now += 60_000;
  await snapshot();
  assert.equal(reads, 3);
  assert.equal(logged.filter((line) => line.includes(" git:")).length, 1, "persistent failures log only once");
  fake.pylons.set(pylonId, { pylonId, vm: "stopped", checkpoint: null, image, sessions: null });
  await snapshot();
  assert.equal(reads, 3, "paused pylons are not read or woken");
  readable = true;
  fake.pylons.set(pylonId, { pylonId, vm: "running", checkpoint: null, image, bootedAt: "2027-01-01T00:01:00Z" });
  const resumed = (await snapshot()).observation.pylons[0]!;
  assert.ok(resumed.phase === "running");
  assert.deepEqual(resumed.git, facts);
  assert.equal(reads, 4, "a wake invalidates the cache");
  now += 60_000;
  readable = false;
  await snapshot();
  assert.equal(logged.filter((line) => line.includes(" git:")).length, 2, "a recovered read allows a later failure to be logged");
});

test("a branch pushed just after a git read reaches the snapshots only once that read is gitPollMs old", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const before: GitFacts = { head: "a".repeat(40), branch: "feat/x", dirty: false, branches: [{ name: "feat/x", head: "a".repeat(40), pushedAs: null }] };
  let facts = before;
  const guest = fakeGuest((argv) => {
    if (argv[0] === "python3" && argv[3]?.includes("for-each-ref")) return { exitCode: 0, output: JSON.stringify(facts) };
    if (coreRequest(argv) !== null) return coreOk({ terminals: [] });
    if (argv.at(-1) === sessionsFile) return { exitCode: 3, output: "" };
    if (argv[2]?.includes(outputsDir)) return { exitCode: 0, output: "" };
    return { exitCode: 1, output: "" };
  });
  const { client, fake } = await setup(t, {}, guest);
  fake.pylons.set(pylonId, { pylonId, vm: "running", checkpoint: null, image, bootedAt: "2027-01-01T00:00:00Z" });
  const branches = async () => {
    for await (const event of client.observe(AbortSignal.timeout(60_000))) {
      if (event.type !== "snapshot") continue;
      return ingest(event, node, new Map([[pylonId, "absent"]]), now).flatMap((w) => w.record === "output" && w.kind === "branch" ? [w.ref] : []);
    }
    return assert.fail("missing snapshot");
  };
  assert.deepEqual(await branches(), []);
  facts = { ...before, branches: [{ ...before.branches[0]!, pushedAs: "origin/feat/x" }] };
  now += gitPollMs - 1;
  assert.deepEqual(await branches(), [], "a snapshot reuses the read from before the push");
  now += 1;
  assert.deepEqual(await branches(), ["origin/feat/x"]);
});

test("a git read again is answered once a snapshot that read it is published, though the last read is younger than gitPollMs", async (t) => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const before: GitFacts = { head: "a".repeat(40), branch: "feat/x", dirty: false, branches: [{ name: "feat/x", head: "a".repeat(40), pushedAs: null }] };
  let facts = before;
  const guest = fakeGuest((argv) => {
    if (argv[0] === "python3" && argv[3]?.includes("for-each-ref")) return { exitCode: 0, output: JSON.stringify(facts) };
    if (coreRequest(argv) !== null) return coreOk({ terminals: [] });
    if (argv.at(-1) === sessionsFile) return { exitCode: 3, output: "" };
    if (argv[2]?.includes(outputsDir)) return { exitCode: 0, output: "" };
    return { exitCode: 1, output: "" };
  });
  const { client, fake } = await setup(t, {}, guest);
  fake.pylons.set(pylonId, { pylonId, vm: "running", checkpoint: null, image, bootedAt: "2027-01-01T00:00:00Z" });
  const events = client.observe(AbortSignal.timeout(60_000))[Symbol.asyncIterator]();
  const snapshot = async () => {
    for (let next = await events.next(); !next.done; next = await events.next()) if (next.value.type === "snapshot") return next.value.observation;
    return assert.fail("missing snapshot");
  };
  const pushed = (o: NodeObservation) => o.pylons.flatMap((p) => p.phase === "running" ? p.git?.branches.flatMap((b) => b.pushedAs ?? []) ?? [] : []);
  assert.deepEqual(pushed(await snapshot()), []);
  facts = { ...before, branches: [{ ...before.branches[0]!, pushedAs: "origin/feat/x" }] };
  const at = await client.readGit!(pylonId);
  let next = await snapshot();
  while (next.observedAt !== at) next = await snapshot();
  assert.deepEqual(pushed(next), ["origin/feat/x"]);
  await assert.rejects(client.readGit!("pylon-gone" as PylonId), { code: "not-running" });
});

test("a git read again with nothing observing the node fails, rather than answer with an older snapshot", async (t) => {
  const { client, fake } = await setup(t);
  fake.pylons.set(pylonId, { pylonId, vm: "running", checkpoint: null, image, bootedAt: "2027-01-01T00:00:00Z" });
  await assert.rejects(client.readGit!(pylonId), /503/);
});

test("a deployer wake writes the file the deployer's path unit watches, and a probe with none refuses it", async (t) => {
  const dir = await tempDir("nexus-deployer-wake-", t);
  const file = join(dir, "deployer-wake");
  const { client } = await setup(t, { deployerWakeFile: file });
  await client.wakeDeployer!();
  const first = await readFile(file, "utf8");
  assert.ok(!Number.isNaN(Date.parse(first.trim())), "the file holds the time of the wake");
  const { client: without } = await setup(t);
  await assert.rejects(without.wakeDeployer!(), /404/);
});

test("stalled controller RPCs cannot hold healthy pylon facts or pile up behind later snapshots", { timeout: 60_000 }, async (t) => {
  const stalled = "pylon-stalled" as PylonId;
  const gitStalled = "pylon-git-stalled" as PylonId;
  const facts: GitFacts = { head: "a".repeat(40), branch: "main", dirty: false, branches: [] };
  const healthy = fakeGuest((argv) => {
    if (argv[0] === "python3") return { exitCode: 0, output: JSON.stringify(facts) };
    if (coreRequest(argv) !== null) return coreOk({ terminals: [] });
    if (argv.at(-1) === sessionsFile) return { exitCode: 3, output: "" };
    if (argv[0] === "pgrep") return { exitCode: 1, output: "0\n" };
    return { exitCode: 0, output: "" };
  });
  healthy.services = async () => ({ services: [] });
  const gate = Promise.withResolvers<void>();
  t.after(() => gate.resolve());
  let blockedCalls = 0;
  let gitCalls = 0;
  const allStuck = Promise.withResolvers<void>();
  const stuck = () => {
    if (blockedCalls === 7 && gitCalls === 1) allStuck.resolve();
    return gate.promise;
  };
  const lateGit = Promise.withResolvers<void>();
  let recovering = false;
  const blocked: Guest = {
    ...healthy,
    async exec(argv, opts) { blockedCalls++; await stuck(); return healthy.exec(argv, opts); },
    async services() { blockedCalls++; await stuck(); return { services: [] }; },
  };
  const gitBlocked: Guest = {
    ...healthy,
    async exec(argv, opts) {
      if (argv[0] !== "python3") return healthy.exec(argv, opts);
      gitCalls++;
      await stuck();
      const reply = await healthy.exec(argv, opts);
      lateGit.resolve();
      return reply;
    },
  };
  const fake = fakeBackend();
  for (const id of [pylonId, stalled, gitStalled]) fake.pylons.set(id, { pylonId: id, vm: "running", checkpoint: null, image, bootedAt: "2027-01-01T00:00:00Z" });
  const { client } = await setup(t, {
    backend: { ...fake.backend, guest: (id) => recovering ? healthy : id === stalled ? blocked : id === gitStalled ? gitBlocked : healthy },
    listeningPollMs: 60_000, log: () => {},
  });
  const snapshot = async () => {
    for await (const event of client.observe(AbortSignal.timeout(60_000))) {
      assert.ok(event.type === "snapshot");
      return event.observation.pylons;
    }
    return assert.fail("missing snapshot");
  };
  // Timers fire only on a tick, so a snapshot that waits on a deadline the ticks do not reach never comes.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reading = snapshot();
  await allStuck.promise; // all fact deadlines run in parallel, not sequentially
  await new Promise((resolve) => setImmediate(resolve)); // the healthy pylon's reads answer within these microtasks
  t.mock.timers.tick(5_000); // the longest fact deadline, not 180 seconds
  const first = await reading;
  const good = first.find((p) => p.pylonId === pylonId)!;
  assert.ok(good.phase === "running");
  assert.deepEqual(good.git, facts);
  const bad = first.find((p) => p.pylonId === stalled)!;
  assert.ok(bad.phase === "running");
  assert.equal(bad.git, null);
  assert.equal(bad.services, null);
  assert.equal(bad.sessions, null);
  const partial = first.find((p) => p.pylonId === gitStalled)!;
  assert.ok(partial.phase === "running");
  assert.equal(partial.git, null);
  assert.deepEqual(partial.sessions, []);
  assert.deepEqual(partial.services, []);
  assert.equal(blockedCalls, 7);
  assert.equal(gitCalls, 1);
  // Expire the Git cache and change the healthy facts while the underlying RPCs are still stuck.
  t.mock.method(Date, "now", () => Date.parse("2099-01-01T00:00:00Z"));
  facts.dirty = true;
  // No tick, so a later snapshot queued behind the timed-out controller calls would never come.
  const second = await snapshot();
  const next = second.find((p) => p.pylonId === pylonId)!;
  assert.ok(next.phase === "running");
  assert.equal(next.git?.dirty, true);
  assert.equal(blockedCalls, 7);
  assert.equal(gitCalls, 1, "even an expired Git cache cannot start another outstanding controller RPC");
  gate.resolve();
  await lateGit.promise;
  const late = (await snapshot()).find((p) => p.pylonId === gitStalled)!;
  assert.ok(late.phase === "running");
  assert.equal(late.git, null, "late replies do not overwrite the timed-out snapshot or its cache");
  recovering = true;
  fake.pylons.set(stalled, { pylonId: stalled, vm: "running", checkpoint: null, image, bootedAt: "2027-01-01T00:01:00Z" });
  // No snapshot waits for a read that was late, so one may go without it, and the read's answer asks for the snapshot that carries it (pylon-facts.test.ts).
  for await (const event of client.observe(AbortSignal.timeout(60_000))) {
    assert.ok(event.type === "snapshot");
    const recovered = event.observation.pylons.find((p) => p.pylonId === stalled)!;
    assert.ok(recovered.phase === "running");
    if (recovered.git === null) continue;
    assert.deepEqual(recovered.git, facts);
    break;
  }
});

async function shutdownFile(t: import("node:test").TestContext): Promise<string> {
  const dir = await tempDir("nexus-shutdown-", t);
  return join(dir, "shutdown.json");
}
const recordIn = async (file: string): Promise<unknown> => JSON.parse(await readFile(file, "utf8"));
const up = (id: PylonId): BackendPylon => ({ pylonId: id, vm: "running", checkpoint: null, image, bootedAt: "2027-01-01T00:00:00Z" });
const down = (id: PylonId, checkpoint: CheckpointId): BackendPylon => ({ pylonId: id, vm: "stopped", checkpoint, image, sessions: null });
const first = async (client: ReturnType<typeof connectProbe>) => {
  for await (const e of client.observe(AbortSignal.timeout(60_000))) return e.type === "snapshot" ? e.observation : assert.fail(e.type);
  return assert.fail("observe ended");
};
const pylonA = "pylon-a" as PylonId;
const pylonB = "pylon-b" as PylonId;
const pylonC = "pylon-c" as PylonId;
const pylonD = "pylon-d" as PylonId;
const pylonE = "pylon-e" as PylonId;

test("a drain for the node's shutdown records every running pylon before its first pause, then pauses each as a job, on a shutdown checkpoint", async (t) => {
  const file = await shutdownFile(t);
  const { probe, fake, client } = await setup(t, { shutdownFile: file, log: () => {} });
  fake.pylons.set(pylonA, up(pylonA));
  fake.pylons.set(pylonB, up(pylonB));
  fake.pylons.set(pylonC, { pylonId: pylonC, vm: "booting", checkpoint: null, image });
  fake.pylons.set(pylonD, down(pylonD, "ckpt-d-1"));
  fake.pylons.set(pylonE, { pylonId: pylonE, vm: "broken", checkpoint: "ckpt-e-1", image, detail: "qcow2 header unreadable", cause: "controller" });
  const recordAtPauses: unknown[] = [];
  const pause = fake.backend.ensurePaused;
  fake.backend.ensurePaused = async (id, checkpoint, signal, retry, sessions) => {
    recordAtPauses.push(await recordIn(file));
    return pause(id, checkpoint, signal, retry, sessions);
  };
  const events = observing(t, client);
  assert.equal((await events.next()).value?.type, "snapshot");
  const before = Date.now();

  const outcomes = await probe.drain(5_000);
  const after = Date.now();
  const recorded = { pylons: { [pylonA]: {}, [pylonB]: {}, [pylonC]: {} } };
  assert.deepEqual(recordAtPauses, [recorded, recorded, recorded], "every pause starts with the record written");
  assert.deepEqual(await recordIn(file), recorded);
  assert.deepEqual(outcomes.map((o) => [o.pylonId, "pausedInMs" in o]), [[pylonA, true], [pylonB, true], [pylonC, true]]);
  for (const [id, thread] of [[pylonA, "a"], [pylonB, "b"], [pylonC, "c"]] as const) {
    const paused = fake.pylons.get(id);
    assert.ok(paused?.vm === "stopped", JSON.stringify(paused));
    const at = Number(new RegExp(`^ckpt-${thread}-shutdown-(\\d+)$`).exec(paused.checkpoint ?? "")?.[1]);
    assert.ok(at >= before && at <= after, paused.checkpoint ?? "no checkpoint");
  }
  assert.deepEqual(fake.pylons.get(pylonD), down(pylonD, "ckpt-d-1"), "a paused pylon is left as it is");
  assert.equal(fake.pylons.get(pylonE)?.vm, "broken", "and so is a broken one");

  const ended = new Set<string>();
  for (let e = await events.next(); !e.done && ended.size < 3; e = await events.next()) {
    if (e.value.type === "job" && e.value.status.kind === "pause" && e.value.status.state === "succeeded") ended.add(e.value.status.subject);
  }
  assert.deepEqual(ended, new Set([pylonA, pylonB, pylonC]), "the control plane sees each pause as a job");
});

test("the control plane gets the snapshot that shows a drained pylon paused, though the probe closes as soon as the drain ends", async (t) => {
  const { probe, fake, client } = await setup(t, { log: () => {} });
  fake.pylons.set(pylonA, up(pylonA));
  const events = client.observe(new AbortController().signal)[Symbol.asyncIterator]();
  assert.equal((await events.next()).value?.type, "snapshot");
  const seen: ProbeEvent[] = [];
  const read = (async () => {
    try {
      for (let e = await events.next(); !e.done; e = await events.next()) seen.push(e.value);
    } catch { /* The close ends the stream. */ }
  })();

  await probe.drain(5_000);
  await probe.close();
  await read;
  const phases = seen.flatMap((e) => e.type === "snapshot" ? e.observation.pylons.filter((p) => p.pylonId === pylonA).map((p) => p.phase) : []);
  assert.equal(phases.at(-1), "stopped", JSON.stringify(seen.map((e) => e.type)));
});

test("a drain stops a running spawn, lets a pause the control plane sent finish, and refuses every new job with draining until close", async (t) => {
  const file = await shutdownFile(t);
  const { probe, fake, client, base } = await setup(t, { shutdownFile: file, log: () => {} });
  fake.pylons.set(pylonC, up(pylonC));
  const dropped = envelope({ kind: "drop-artifact", artifact: template }, node, Date.now());
  await client.submit(dropped);
  const droppedStatus = await finished(client, dropped.jobId);
  fake.hold();
  const spawning = envelope(spawnJob, node, Date.now());
  await client.submit(spawning);
  const pausing = envelope({ kind: "pause", pylonId: pylonC, checkpoint: "ckpt-c-1" }, node, Date.now());
  await client.submit(pausing);

  const drained = probe.drain(5_000);
  const spawned = await finished(client, spawning.jobId);
  assert.ok(spawned.state === "failed" && spawned.code === "backend" && spawned.message === "the node is shutting down", JSON.stringify(spawned));
  assert.deepEqual(await client.submit(envelope({ ...spawnJob, pylonId: pylonD, boot: { ...boot, pylonId: pylonD } } as Job, node, Date.now())), { rejected: "draining" });
  const res = await fetch(`${base}/v1/jobs/raw`, { method: "PUT", body: "not an envelope" });
  assert.deepEqual([res.status, await res.json()], [503, { rejected: "draining" }]);
  assert.deepEqual(await client.submit(dropped), { accepted: droppedStatus }, "a job the probe knows still answers its status");
  fake.release();

  assert.deepEqual(await drained, [], "the control plane's pause left nothing running");
  assert.equal((await finished(client, pausing.jobId)).state, "succeeded");
  assert.deepEqual(fake.pylons.get(pylonC), down(pylonC, "ckpt-c-1"));
  assert.equal(fake.pylons.has(pylonId), false, "the stopped spawn booted nothing");
  assert.deepEqual(await recordIn(file), { pylons: {} });
  assert.deepEqual(await client.submit(envelope({ kind: "delete", pylonId: pylonC }, node, Date.now())), { rejected: "draining" }, "draining lasts until close");
});

function fakeDrainClock(start = 10_000) {
  let now = start;
  const timers: { at: number; fire: () => void }[] = [];
  const schedule = (ms: number, fire: () => void) => {
    if (ms <= 0) { queueMicrotask(fire); return; }
    timers.push({ at: now + ms, fire });
  };
  return {
    timing: {
      now: () => now,
      sleep: (ms: number) => new Promise<void>((resolve) => schedule(ms, resolve)),
      timeoutSignal: (ms: number) => {
        const ac = new AbortController();
        schedule(ms, () => ac.abort(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" })));
        return ac.signal;
      },
    },
    async advance(ms: number) {
      now += ms;
      for (const timer of timers.filter((entry) => entry.at <= now)) {
        const i = timers.indexOf(timer);
        if (i !== -1) timers.splice(i, 1);
        timer.fire();
      }
      await new Promise((resolve) => setImmediate(resolve));
    },
    pending: () => timers.length,
  };
}

test("a drain records why a pause failed, and a pause still running when its time is up as out of time, within that time", async (t) => {
  const file = await shutdownFile(t);
  const clock = fakeDrainClock();
  const { probe, fake } = await setup(t, { shutdownFile: file, log: () => {}, timing: clock.timing });
  fake.pylons.set(pylonA, up(pylonA));
  fake.pylons.set(pylonB, up(pylonB));
  const pausedB = Promise.withResolvers<void>();
  fake.backend.ensurePaused = async (id, _checkpoint, signal) => {
    if (id === pylonA) throw new JobFailure("checkpoint-failed", `${pylonA}: qemu refused the checkpoint`);
    pausedB.resolve();
    await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  };
  const draining = probe.drain(300);
  const settled = watch(draining);
  await pausedB.promise;
  await clock.advance(299);
  assert.equal(await settled(), false, "the drain waits out the full 300 ms budget");
  await clock.advance(1);
  const outcomes = await draining;
  const failures = { [pylonA]: `${pylonA}: qemu refused the checkpoint`, [pylonB]: "it did not pause within the shutdown's 0.3 s" };
  assert.deepEqual(outcomes, [{ pylonId: pylonA, failed: failures[pylonA] }, { pylonId: pylonB, failed: failures[pylonB] }]);
  assert.deepEqual(await recordIn(file), { pylons: { [pylonA]: { failed: failures[pylonA] }, [pylonB]: { failed: failures[pylonB] } } });
});

test("a drain keeps its time though the backend's pause ignores the abort, and records that pylon as out of time", async (t) => {
  const file = await shutdownFile(t);
  const clock = fakeDrainClock();
  const { probe, fake } = await setup(t, { shutdownFile: file, log: () => {}, timing: clock.timing });
  fake.pylons.set(pylonA, up(pylonA));
  const pausedStarted = Promise.withResolvers<void>();
  const paused = Promise.withResolvers<void>();
  fake.backend.ensurePaused = () => { pausedStarted.resolve(); return paused.promise; };
  try {
    const draining = probe.drain(300);
    const settled = watch(draining);
    await pausedStarted.promise;
    await clock.advance(299);
    assert.equal(await settled(), false, "the drain waits out the full 300 ms budget");
    await clock.advance(1);
    const outcomes = await draining;
    const failed = "it did not pause within the shutdown's 0.3 s";
    assert.deepEqual(outcomes, [{ pylonId: pylonA, failed }]);
    assert.deepEqual(await recordIn(file), { pylons: { [pylonA]: { failed } } });
  } finally {
    paused.resolve();
  }
});

test("a close right after a wake leaves the record without the woken pylon, so a restart does not mark it again", async (t) => {
  const file = await shutdownFile(t);
  await writeFile(file, JSON.stringify({ pylons: { [pylonA]: {} } }));
  const { probe, client, fake } = await setup(t, { shutdownFile: file, log: () => {} });
  fake.pylons.set(pylonA, down(pylonA, "ckpt-a-shutdown-1"));
  const wake = envelope({ ...spawnJob, pylonId: pylonA, boot: { ...boot, pylonId: pylonA, source: { kind: "resume", checkpoint: "ckpt-a-shutdown-1" } } } as Job, node, Date.now());
  await client.submit(wake);
  assert.equal((await finished(client, wake.jobId)).state, "succeeded");
  await probe.close();
  assert.deepEqual(await recordIn(file), { pylons: {} });
});

test("the next boot's probe marks for a wake each pylon the shutdown paused, says why on one it did not finish, and the draining probe shows no mark", async (t) => {
  const file = await shutdownFile(t);
  const draining = await setup(t, { shutdownFile: file, log: () => {} });
  const { fake } = draining;
  fake.pylons.set(pylonA, up(pylonA));
  fake.pylons.set(pylonB, up(pylonB));
  fake.pylons.set(pylonC, down(pylonC, "ckpt-c-1"));
  const pause = fake.backend.ensurePaused;
  fake.backend.ensurePaused = async (id, checkpoint, signal, retry, sessions) => {
    if (id !== pylonB) return pause(id, checkpoint, signal, retry, sessions);
    fake.pylons.set(pylonB, { pylonId: pylonB, vm: "broken", checkpoint: null, image, detail: "The VM stopped outside a completed pause", cause: "controller" });
    throw new JobFailure("checkpoint-failed", `${pylonB}: qemu refused the checkpoint`);
  };
  const [paused] = await draining.probe.drain(5_000);
  assert.ok(paused !== undefined && "pausedInMs" in paused);
  const checkpoint = fake.pylons.get(pylonA)?.checkpoint ?? assert.fail("pylon-a has no checkpoint");
  assert.deepEqual((await first(draining.client)).pylons.filter((p) => "wakeAfterBoot" in p), [], "what the draining probe writes reaches only the next boot");

  const booted = await setup(t, { shutdownFile: file, backend: fake.backend, log: () => {} });
  assert.deepEqual((await first(booted.client)).pylons, [
    { pylonId: pylonA, phase: "stopped", checkpoint, sessions: null, wakeAfterBoot: true },
    {
      pylonId: pylonB, phase: "broken", cause: "controller", logTail: "", wakeAfterBoot: true,
      detail: `The node's last shutdown did not finish pausing it: ${pylonB}: qemu refused the checkpoint. The VM stopped outside a completed pause`,
    },
    { pylonId: pylonC, phase: "stopped", checkpoint: "ckpt-c-1", sessions: null },
  ]);
});

test("a mark goes, from the snapshots and the record, once a spawn of its pylon succeeds or its node no longer lists it", async (t) => {
  const file = await shutdownFile(t);
  // As a power cut in the middle of a drain leaves it: every pylon recorded, no pause's outcome.
  await writeFile(file, JSON.stringify({ pylons: { [pylonA]: {}, [pylonB]: {}, [pylonC]: {} } }));
  const { client, fake } = await setup(t, { shutdownFile: file, log: () => {} });
  fake.pylons.set(pylonA, down(pylonA, "ckpt-a-shutdown-1"));
  fake.pylons.set(pylonB, { pylonId: pylonB, vm: "broken", checkpoint: "ckpt-b-1", image, detail: "The VM was interrupted", cause: "controller" });
  fake.pylons.set(pylonC, down(pylonC, "ckpt-c-shutdown-1"));
  const marked = async () => (await first(client)).pylons.flatMap((p) => "wakeAfterBoot" in p ? [p.pylonId] : []);
  const broken = (await first(client)).pylons.find((p) => p.pylonId === pylonB);
  assert.ok(broken?.phase === "broken" && broken.detail === "The node's last shutdown did not finish pausing it. The VM was interrupted", JSON.stringify(broken));
  assert.deepEqual(await marked(), [pylonA, pylonB, pylonC]);

  const wake = envelope({ ...spawnJob, pylonId: pylonA, boot: { ...boot, pylonId: pylonA, source: { kind: "resume", checkpoint: "ckpt-a-shutdown-1" } } } as Job, node, Date.now());
  await client.submit(wake);
  assert.equal((await finished(client, wake.jobId)).state, "succeeded");
  await until("the record forgets pylon-a", async () => isDeepStrictEqual(await recordIn(file), { pylons: { [pylonB]: {}, [pylonC]: {} } }), 5_000);
  const sleep = envelope({ kind: "pause", pylonId: pylonA, checkpoint: "ckpt-a-1" }, node, Date.now());
  await client.submit(sleep);
  assert.equal((await finished(client, sleep.jobId)).state, "succeeded");
  assert.deepEqual(await marked(), [pylonB, pylonC], "a pause after the wake leaves no mark");

  fake.pylons.delete(pylonC);
  assert.deepEqual(await marked(), [pylonB]);
  await until("the record forgets pylon-c", async () => isDeepStrictEqual(await recordIn(file), { pylons: { [pylonB]: {} } }), 5_000);
  fake.pylons.set(pylonC, down(pylonC, "ckpt-c-shutdown-1"));
  assert.deepEqual(await marked(), [pylonB], "a pylon listed again has no mark");
});

test("a pause leaves a pylon's values on its probe, and the control plane's drop forgets them all, for that pylon alone", async (t) => {
  const secrets = nodeSecrets({ value: () => undefined, names: () => [] });
  const { client } = await setup(t, { secrets });
  const other = "pylon-other" as PylonId;
  await client.putPylonSecret(pylonId, "GH_TOKEN", "ghp_removedPersonsToken");
  await client.putPylonSecret(pylonId, "CLAUDE_CODE_OAUTH_TOKEN", "sk-ant-removedPersonsToken");
  await client.putPylonSecret(other, "GH_TOKEN", "ghp_staysWithItsPylon");
  for (const job of [spawnJob, { kind: "pause", pylonId, checkpoint: "ckpt-unit-1" as CheckpointId }] satisfies Job[]) {
    const env = envelope(job, node, Date.now());
    await client.submit(env);
    assert.equal((await finished(client, env.jobId)).state, "succeeded");
  }
  assert.equal(secrets.value("GH_TOKEN", pylonId, true), "ghp_removedPersonsToken", "a stopped pylon's values stay held until the control plane drops them");
  await client.dropPylonSecrets(pylonId);
  await client.dropPylonSecrets(pylonId);
  const standIn = secrets.value("GH_TOKEN", "pylon-never-handed" as PylonId, true);
  assert.deepEqual([secrets.value("GH_TOKEN", pylonId, true), secrets.value("CLAUDE_CODE_OAUTH_TOKEN", pylonId, true), secrets.value("GH_TOKEN", other, true)],
    [standIn, standIn, "ghp_staysWithItsPylon"], "the pylon's next boot reads stand-ins, and the other pylon keeps its value");
  assert.deepEqual(secrets.values(), ["ghp_staysWithItsPylon"], "the probe holds no value of the dropped pylon");
});

test("spawn with initialSession overlaps Claude startup and the follow-up open-session command joins the in-flight launch", async (t) => {
  const session = "6f1c2a9e-3b7d-4e05-8c21-9d4b7a1e5f30";
  const core = fakeCore();
  const base = fakeGuest((argv) => {
    const coreReply = core.reply(argv);
    if (coreReply !== undefined) return coreReply;
    if (argv[0] === "node") return { exitCode: 0, output: "" };
    if (argv[0] === "sh" && argv[3] === "claude-submitted") return { exitCode: 0, output: "" };
    if (argv[0] === "sh" && argv[3] === session) return { exitCode: 1, output: "" };
    return { exitCode: argv.at(-1) === sessionsFile ? 3 : 0, output: "" };
  });
  const launchStarted = Promise.withResolvers<void>();
  const releaseSubmit = Promise.withResolvers<void>();
  let terminalRuns = 0;
  let terminalLists = 0;
  const guest: Guest = {
    ...base,
    async exec(argv, options) {
      const req = coreRequest(argv);
      if (req?.method === "terminal.list") terminalLists++;
      if (req?.method === "terminal.run") terminalRuns++;
      if (argv[0] === "sh" && argv[3] === "claude-submitted") {
        launchStarted.resolve();
        await releaseSubmit.promise;
      }
      return base.exec(argv, options);
    },
  };
  const { client } = await setup(t, {}, guest);
  const initial = await first(client);
  assert.equal(initial.initialLaunch, true, "probe advertises initialLaunch");

  const initialSession = { harness: "claude-code" as const, title: "worker", resume: session, prompt: "hello", model: "claude-opus-5-5" };
  const env = envelope({ ...spawnJob, initialSession } as Job, node, Date.now());
  assert.ok("accepted" in await client.submit(env));
  assert.equal((await finished(client, env.jobId)).state, "succeeded", "spawn completes without blocking on Claude submission");
  await launchStarted.promise;
  assert.equal(terminalRuns, 1, "spawn already started Claude before open-session arrived");

  const joined = client.command(pylonId, { kind: "open-session", ...initialSession });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(terminalRuns, 1, "follow-up open-session does not start a second terminal");
  releaseSubmit.resolve();
  const result = await joined;
  assert.equal(result.kind, "open-session");
  if (result.kind !== "open-session") assert.fail();
  assert.equal(result.stalled, undefined);
  assert.ok(result.terminal.length > 0);
  assert.equal(terminalRuns, 1);
  assert.equal(terminalLists, 1, "joined open-session reused the in-flight launch without re-listing terminals");
});

test("when auth.controlPlaneKey is set, control-plane HTTP and stream calls require the matching Bearer key while peer-probe routes stay unaffected", async (t) => {
  const probeKey = "a".repeat(64);
  const guest: Guest = {
    ...fakeGuest(() => ({ exitCode: 0, output: "" })),
    async stream(argv, log) { return processStream(argv[0]!, argv.slice(1), log); },
  };
  const { probe, base, callAs } = await setup(t, { auth: { controlPlane, controlPlaneKey: probeKey, peers: [peer] } }, guest);
  const authed = connectProbe(node, "127.0.0.1", probeNodeId, { port: probe.port, whois: async () => probeNodeId, probeKey });
  const unauthed = connectProbe(node, "127.0.0.1", probeNodeId, { port: probe.port, whois: async () => probeNodeId });
  const wrongKey = connectProbe(node, "127.0.0.1", probeNodeId, { port: probe.port, whois: async () => probeNodeId, probeKey: "b".repeat(64) });

  // Same tailnet node ID without key (e.g. an ordinary local user on the control plane's machine) is refused with 403 and a distinct key reason.
  callAs(controlPlane);
  const missingKeyRes = await fetch(`${base}/v1/jobs/x`);
  assert.equal(missingKeyRes.status, 403);
  assert.equal(await missingKeyRes.text(), "caller did not present the probe key this route requires");
  const wrongKeyRes = await fetch(`${base}/v1/jobs/x`, { headers: { authorization: `Bearer ${"b".repeat(64)}` } });
  assert.equal(wrongKeyRes.status, 403);
  assert.equal(await wrongKeyRes.text(), "caller did not present the probe key this route requires");
  assert.equal((await fetch(`${base}/v1/jobs/x`, { headers: { authorization: `Basic ${probeKey}` } })).status, 403);
  await assert.rejects(unauthed.job("job-1" as JobId), { code: "forbidden" });
  await assert.rejects(wrongKey.job("job-1" as JobId), { code: "forbidden" });

  // Matching Bearer key succeeds on HTTP routes.
  assert.equal(await authed.job("job-1" as JobId), "unknown");
  const env = envelope(spawnJob, node, Date.now());
  assert.ok("accepted" in await authed.submit(env));
  assert.equal((await finished(authed, env.jobId)).state, "succeeded");

  // Stream upgrade requires the matching key too, and rejects unauthenticated or wrong-key callers with 403.
  await assert.rejects(unauthed.stream(pylonId, ["echo", "hi"]), { code: "forbidden" });
  await assert.rejects(wrongKey.stream(pylonId, ["echo", "hi"]), { code: "forbidden" });
  const stream = await authed.stream(pylonId, ["echo", "hi"]);
  await stream.close();
  await stream.done;

  // Peer-probe artifact route does not ask for controlPlaneKey.
  callAs(peer);
  assert.equal((await fetch(`${base}/v1/artifacts/img-1?sha256=${"0".repeat(64)}`)).status, 404);
});

test("connectProbe never sends probeKey over HTTP or stream upgrade to a socket whose whois does not match expected", async (t) => {
  const probeKey = "c".repeat(64);
  let sawRequest = false;
  const server = createServer((req, res) => {
    sawRequest = true;
    res.writeHead(200).end(req.headers.authorization ?? "");
  });
  server.on("upgrade", (_req, socket) => {
    sawRequest = true;
    socket.destroy();
  });
  const port = await listening(t, server);

  const client = connectProbe(node, "127.0.0.1", probeNodeId, { port, whois: async () => "nImpostorCNTRL" as TailnetNodeId, probeKey });
  await assert.rejects(client.job("job-1" as JobId), /expected nPROBE/);
  await assert.rejects(client.stream(pylonId, ["echo", "hi"]), /expected nPROBE/);
  assert.equal(sawRequest, false, "no request line or authorization header reached the impostor");
});

/** A GET on `agent`'s connections, which it keeps alive between requests, with its status. */
function keptGet(port: number, path: string, agent: HttpAgent, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port, path, agent, headers }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    }).on("error", reject).end();
  });
}

test("the probe asks whois once a connection, and checks the peers the control plane puts at every request on it", async (t) => {
  let asked = 0;
  let caller: TailnetNodeId = peer;
  const { probe, connect } = await setup(t, { whois: async () => { asked++; return caller; } });
  const agent = new HttpAgent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const artifact = `/v1/artifacts/img-1?sha256=${"0".repeat(64)}`;
  for (let i = 0; i < 3; i++) assert.equal(await keptGet(probe.port, artifact, agent), 404, "a peer, and this node holds no img-1");
  assert.equal(asked, 1, "three requests on one connection, one whois");
  caller = controlPlane;
  await connect().putPeers([]);
  assert.equal(asked, 2, "the control plane's connection asked for itself");
  assert.equal(await keptGet(probe.port, artifact, agent), 403, "the peer's kept connection is refused at once once the peers drop it");
  assert.equal(asked, 2, "and asked no whois for it");
});

test("the probe key is checked at every request on a connection whose whois is kept", async (t) => {
  let asked = 0;
  const probeKey = "a".repeat(64);
  const { probe } = await setup(t, { auth: { controlPlane, controlPlaneKey: probeKey, peers: [peer] }, whois: async () => { asked++; return controlPlane; } });
  const agent = new HttpAgent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  assert.equal(await keptGet(probe.port, "/v1/jobs/x", agent, { authorization: `Bearer ${probeKey}` }), 404);
  assert.equal(await keptGet(probe.port, "/v1/jobs/x", agent), 403, "no key, no route, though the connection is the control plane's");
  assert.equal(await keptGet(probe.port, "/v1/jobs/x", agent, { authorization: `Bearer ${"b".repeat(64)}` }), 403);
  assert.equal(await keptGet(probe.port, "/v1/jobs/x", agent, { authorization: `Bearer ${probeKey}` }), 404);
  assert.equal(asked, 1);
});

test("the client's calls share a kept-alive connection, and it checks whois once for it", async (t) => {
  const { probe } = await setup(t);
  let asked = 0;
  const client = connectProbe(node, "127.0.0.1", probeNodeId, { port: probe.port, whois: async () => { asked++; return probeNodeId; } });
  for (let i = 0; i < 5; i++) assert.equal(await client.job("x" as JobId), "unknown");
  assert.equal(asked, 1);
});
