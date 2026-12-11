/**
 * The probe's HTTP server: lifecycle jobs and observations. It keeps job results and applied live hashes in
 * memory only. Everything durable is the backend's, so a restart loses nothing a later job cannot rebuild.
 */
import { dirname } from "node:path";
import { eventJournal } from "./event-journal.ts";
import { answerLocalHealth, runningCommit } from "../deploy/health.ts";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import { type BackendPylon, type VmBackend } from "../backends/backend.ts";
import { createInitialLaunches, type ProbeDeps } from "./run.ts";
import { createJobTable } from "./jobs.ts";
import { isBundleId, isPortableArtifactId, isPylonId, isTemplateId, type JobId, type NodeName, type PylonId, type TailnetNodeId } from "../foundation/ids.ts";
import { maxSecretBytes, secretNamePattern, secretValueFault } from "../protocol/secret-grants.ts";
import { jobDeadlineMs, JobFailure, type Job } from "../protocol/jobs.ts";
import { encodeProbeEvent, heldSecrets, type NodeObservation, type ProbeEvent } from "../protocol/observations.ts";
import { needsHarnesses, parseCommandBody, parsePylonCommandValue, type PylonCommand } from "../protocol/commands.ts";
import { withBuiltIns } from "../protocol/harnesses.ts";
import { notAnswering, parseStreamRequest, serveByteStream, streamAnswerMs, streamUpgradeResponse, type ByteStream } from "../protocol/streams.ts";
import { artifactResponse, fetchArtifact, sentManifest } from "../protocol/artifacts.ts";
import type { ArtifactManifest } from "../protocol/images.ts";
import { dropRequestSchema, type DropRequest } from "../protocol/cleanup.ts";
import { peersSchema, probeKeepAliveMs, probePort, probeRoutes, routeRole, type CallerRole, type GitReadReply, type ProbeAuthConfig, type ProbeRoute } from "../protocol/routes.ts";
import type { ParamsOf } from "../util/route-path.ts";
import { perSocket } from "../util/per-socket.ts";
import { linkedName, type ServiceName } from "../services-file.ts";
import type { Whois } from "../protocol/http.ts";
import { BodyTooLarge, readBody } from "../node-base/request-body.ts";
import { bearerMatches } from "../node-base/probe-key.ts";
import { redact } from "./redact.ts";
import { hostCapacity, readNodeHealth } from "./host.ts";
import { rawResponse } from "./gateway.ts";
import { createPylonApi } from "./pylon-api.ts";
import { startPreviews, type HttpsGet } from "./serve.ts";
import type { TailscaleCli } from "../tailscale.ts";
import { serialQueue, singleFlight } from "../util/single-flight.ts";
import type { NodeSecrets } from "./config.ts";
import { createPylonStates } from "./pylon-facts.ts";
import { probeShutdown, type DrainOutcome, type ShutdownTiming } from "./shutdown.ts";
import { artifactCleanup } from "./artifacts-route.ts";
import { createCommands } from "./commands-route.ts";
import { createWorkerSessionLocks } from "./guest/session-wake.ts";

export interface ProbeOptions {
  node: NodeName;
  host: string;
  /** 0 picks a free port. */
  port: number;
  auth: ProbeAuthConfig;
  whois: Whois;
  backend: VmBackend;
  secrets: NodeSecrets;
  jobDeadlineMs?: { readonly [K in Job["kind"]]: number };
  /** Tests only. How long a stream's guest has to start its process, and a process nobody reads to end once its stdin closes. */
  streamTiming?: { startMs: number; hangUpMs: number };
  /** Tests only. Overrides the clock, sleep and job deadline signal for shutdown drain tests. */
  timing?: ShutdownTiming & { timeoutSignal?(ms: number): AbortSignal };
  /** The probe's log, which also receives the stderr of raw pipes. Default console.error. */
  log?: (message: string) => void;
  /** Omitted: the probe publishes no previews, and a spawn that assigns one fails. */
  previews?: {
    /** Keep it fixed across restarts. Serve entries that proxy to this loopback port are the probe's. */
    gatewayPort: number;
    /** A JSON file in the probe's state directory. It keeps paused pylons' routes across probe restarts. */
    routesFile: string;
    tailscale: TailscaleCli;
    /** Tests only. The probe warms each new URL with fetch. */
    get?: HttpsGet;
  };
  /** Tests only. A peer probe is its tailnet machine name on probePort. */
  peerAddress?: (node: NodeName) => { host: string; port: number };
  /** How often each running pylon's listening ports are read for a change between snapshots. Default 10 s. */
  listeningPollMs?: number;
  /** The node's shutdown record, in the probe's state directory (see shutdown.ts). Omitted: it lives in memory only. */
  shutdownFile?: string;
  /** The file whose change starts the node's deployer, through deploy/nexus-deployer.path. Omitted: a wake is refused. */
  deployerWakeFile?: string;
  /** The paths Nexus writes to besides the backend's storage, whose filesystems the node reports. */
  watched?: readonly string[];
}

export interface Probe {
  readonly port: number;
  readonly bootId: string;
  /**
   * For the node's shutdown: refuses every new job until close, stops the spawns that run and waits for every other
   * job on a pylon, then pauses each running pylon, all within `withinMs`. The shutdown record names each of them
   * before the first pause starts, so the probe of the next boot marks them for a wake even after a crash. A second
   * call gets the first one's outcomes.
   */
  drain(withinMs: number): Promise<readonly DrainOutcome[]>;
  /** Aborts running jobs, as a crash would, and closes every connection. */
  close(): Promise<void>;
}

const snapshotIntervalMs = 60_000;
const healthSampleMs = 1_000;
const sum = (pylons: readonly BackendPylon[], resource: keyof NonNullable<BackendPylon["holds"]>) => pylons.reduce((total, p) => total + (p.holds?.[resource] ?? 0), 0);

/** A probe without a preview gateway. An empty set is already converged. */
const noPreviews: ProbeDeps["serve"] = {
  async converge(_pylonId, previews) {
    if (previews.length > 0) throw new JobFailure("invalid", "this probe was started without a preview gateway");
  },
  async withdraw() {},
};

export async function startProbe(options: ProbeOptions): Promise<Probe> {
  const { node, backend, auth, whois } = options;
  /** probe.json's peers until the control plane puts its list, which a restart forgets until the next put. */
  let peers = auth.peers;
  const deadlines = options.jobDeadlineMs ?? jobDeadlineMs;
  // Under the control plane's wait, so a slow guest gets an answer that names it, not the control plane's timeout.
  const streamTiming = options.streamTiming ?? { startMs: streamAnswerMs - 2_000, hangUpMs: 10_000 };
  const peerAddress = options.peerAddress ?? ((peer: NodeName) => ({ host: peer, port: probePort }));
  const bootId = randomUUID();
  const log = options.log ?? console.error;
  const nodeShutdown = await probeShutdown(options.shutdownFile, log, options.timing);
  if (backend.eventJournal !== null) await mkdir(dirname(backend.eventJournal), { recursive: true, mode: 0o700 });
  const journal = eventJournal(backend.eventJournal ?? ":memory:");
  const shutdown = new AbortController();
  const previews = options.previews === undefined ? null : await startPreviews({
    port: options.previews.gatewayPort,
    origin: ({ pylonId, service }) => backend.guest(pylonId).previewOrigin(service),
    onHit: (hit) => emit({ type: "preview-hit", ...hit }),
    log,
    cli: options.previews.tailscale,
    routesFile: options.previews.routesFile,
    get: options.previews.get,
  });
  /** What leaves the node in a failure, with every value this probe holds, and what looks like a secret, redacted. */
  const redacted = (text: string) => redact(text, auth.controlPlaneKey === undefined ? options.secrets.values() : [...options.secrets.values(), auth.controlPlaneKey]);
  const pylons = createPylonStates({ backend, log, redacted, changed: () => void publishSnapshot() });
  const serve = previews ?? noPreviews;
  const cleanup = artifactCleanup(backend.artifacts, log);
  const sessionLocks = createWorkerSessionLocks();
  const deps: ProbeDeps = {
    backend,
    secrets: options.secrets,
    serve: {
      converge: (pylonId, assigned, signal) => serve.converge(pylonId, pylons.routed(pylonId, assigned), signal),
      withdraw: (pylonId, service) => pylons.withdraw(pylonId, service, () => serve.withdraw(pylonId, service)),
    },
    ports: { link: linkPort, unlink: unlinkPort },
    sessionLocks,
    initialLaunches: createInitialLaunches(backend, () => void publishSnapshot(), sessionLocks),
    node,
    fetchPeer: (from, artifact, sha256, signal) => fetchArtifact(peerAddress(from), artifact, sha256, { whois, peers }, signal),
    hold: cleanup.hold,
  };
  /** `flushed` settles once the observer's last write has left the probe, or failed to. */
  const observers = new Set<{ write(event: ProbeEvent): void; drop(err: Error): void; flushed(): Promise<void> }>();
  /** Upgraded sockets, which the HTTP server no longer tracks, so close() ends them itself. */
  const streamSockets = new Set<Duplex>();

  const emit = (event: ProbeEvent) => { if (!shutdown.signal.aborted) for (const observer of observers) observer.write(event); };
  const api = createPylonApi({
    event: (pylon, event) => emit({ type: "session-event", report: journal.append(pylon, event) }),
    guest: (pylonId) => backend.guest(pylonId),
    published: pylons.published,
    changed: () => void publishSnapshot(),
    ports: deps.ports,
    previewUrls: async () => previews === null ? new Map() : previews.urls(shutdown.signal),
  });

  const jobs = createJobTable({
    node, deadlines, deps, closed: shutdown.signal, draining: nodeShutdown.draining, emit, redacted, publishSnapshot: () => publishSnapshot(),
    effects: { pylons, republished: () => api.republished(), forgetShutdown: nodeShutdown.forget },
    ...(options.timing?.timeoutSignal === undefined ? {} : { timeoutSignal: options.timing.timeoutSignal }),
  });

  /** Between snapshots, a change in what a running pylon listens on publishes one. Without observers nobody would see it, so nothing is read. */
  const listeningPoll = singleFlight(async () => {
    if (observers.size === 0) return;
    if (await pylons.listeningChanged()) await publishSnapshot();
  }, () => shutdown.signal.aborted);

  const watched = options.watched ?? [];

  /**
   * Reads run one at a time, so snapshots resolve, and are published, in the order they were read. Otherwise a
   * slow periodic read could publish a pylon as running after a later read reported it paused.
   */
  function snapshot(): Promise<NodeObservation> {
    return betweenReads(readSnapshot);
  }

  /** Runs `work` in the read queue, so no read overlaps it, and each read queued before it is published before it starts. */
  const betweenReads = serialQueue().run;

  /*
   * A link or unlink, with its route bookkeeping, runs in the read queue: the control plane writes its preview as soon
   * as the call answers, and a read from before the call, published after that, would undo the write until the next read.
   */
  function linkPort(pylonId: PylonId, port: number, title?: string): Promise<ServiceName> {
    return betweenReads(async () => {
      const service = await backend.guest(pylonId).linkPort(port, title);
      pylons.relinked(pylonId, service);
      return service;
    });
  }
  function unlinkPort(pylonId: PylonId, port: number): Promise<string | null> {
    return betweenReads(async () => {
      const refused = await backend.guest(pylonId).unlinkPort(port);
      if (refused === null) await deps.serve.withdraw(pylonId, linkedName(port));
      return refused;
    });
  }

  const commands = createCommands(deps, () => void publishSnapshot());

  async function readSnapshot(): Promise<NodeObservation> {
    // Jobs before pylons, so the pylons show the result of every job listed as finished. See NodeObservation.jobs.
    const retained = jobs.retained();
    const [listed, host, storedArtifacts] = await Promise.all([backend.list(), hostCapacity(backend.storage, watched), backend.artifacts.list()]);
    // A running pylon's disk has moved on from the checkpoint it booted from, so only stopped disks count.
    const artifacts = [...storedArtifacts, ...listed.flatMap((p) => p.vm === "stopped" && p.checkpoint !== null ? [p.checkpoint] : [])];
    const present = new Set(listed.map((p) => p.pylonId));
    pylons.missing(present);
    nodeShutdown.listed(present);
    return {
      node,
      observedAt: new Date().toISOString(),
      probeBootId: bootId,
      events: journal.recent(),
      capacity: {
        cpus: host.cpus, committedCpus: sum(listed, "cpus"),
        memoryGiB: host.memoryGiB, committedMemoryGiB: sum(listed, "memoryGiB"),
        diskFreeGiB: host.disk.freeGiB, committedDiskGiB: sum(listed, "diskGiB"), disks: host.disks,
      },
      artifacts,
      jobs: retained,
      pylons: await Promise.all(listed.map(async (p) => nodeShutdown.marked(await pylons.observation(p)))),
      previewRoutes: previews?.routes() ?? [],
      grants: { secrets: options.secrets.names(), gitSsh: backend.gitSsh },
      ...backend.nestedVirtualization ? { nestedVirtualization: true as const } : {},
      longPrompts: true,
      ownerGrants: true,
      initialLaunch: true,
      importedHistory: true,
      heldSecrets,
    };
  }

  let publishedAt: string | null = null;
  let published = 0;
  /**
   * A full snapshot rather than a pylon event, because a pylon event cannot say that a pylon is gone. Calls while one
   * is read share one more read after it, which runs in the read queue, so it sees each link or unlink queued before it.
   */
  const publisher = singleFlight(async () => {
    if (observers.size === 0) return;
    // Observers that cannot get the new state lose their link, so they reconnect for a fresh snapshot.
    await snapshot().then((observation) => {
      publishedAt = observation.observedAt;
      published++;
      emit({ type: "snapshot", observation });
    }, (err: Error) => { for (const o of observers) o.drop(err); });
  }, () => shutdown.signal.aborted);
  const publishSnapshot = (): Promise<void> => publisher.rerun();

  async function observe(res: ServerResponse) {
    // Events that arrive while the first snapshot is built go out after it, in order, except older snapshots.
    const queued: ProbeEvent[] = [];
    let write = (event: ProbeEvent) => { queued.push(event); };
    let sent = Promise.resolve();
    const observer = { write: (event: ProbeEvent) => write(event), drop: (err: Error) => res.destroy(err), flushed: () => sent };
    observers.add(observer);
    const timer = setInterval(() => { snapshot().then((observation) => write({ type: "snapshot", observation }), observer.drop); }, snapshotIntervalMs);
    res.on("close", () => { observers.delete(observer); clearInterval(timer); });
    const first = await snapshot();
    res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
    res.write(encodeProbeEvent({ type: "snapshot", observation: first }));
    write = (event) => { sent = new Promise((resolve) => res.write(encodeProbeEvent(event), () => resolve())); };
    // Reads run in order, so a queued snapshot was read before `first`. Sent after it, it would undo newer state.
    for (const event of queued) if (event.type !== "snapshot") write(event);
  }

  /**
   * whois of each connection's peer, asked once for every request a kept-alive connection carries: the node at the
   * other end never changes while it is open. Whether that node may call a route is checked again for each request.
   */
  const peerOf = perSocket<TailnetNodeId | null>();
  /** Whether the caller may reach a route of `role`, by the peers, control plane and key it holds at this request. */
  async function authorized(req: IncomingMessage, role: CallerRole): Promise<"ok" | "node" | "key"> {
    const { remoteAddress, remotePort } = req.socket;
    if (remoteAddress === undefined || remotePort === undefined) return "node";
    const caller = await peerOf(req.socket, () => whois(remoteAddress, remotePort));
    if (caller === null) return "node";
    if (role !== "control-plane") return peers.includes(caller) ? "ok" : "node";
    if (caller !== auth.controlPlane) return "node";
    return auth.controlPlaneKey === undefined || bearerMatches(req.headers.authorization, auth.controlPlaneKey) ? "ok" : "key";
  }

  /**
   * The route a request reaches, or the status it is refused with. A route on a pylon is reached only while the pylon
   * runs. `upgrade` is the protocol an upgrade asks for, which only a route that upgrades to it serves.
   */
  async function routeOf(req: IncomingMessage, path: string, upgrade?: string): Promise<Routed> {
    const role = routeRole(path);
    if (role === undefined) return { status: 404, reason: upgrade === undefined ? `no route ${path}` : `no upgrade route ${path}` };
    const authResult = await authorized(req, role);
    if (authResult === "node") return { status: 403, reason: "caller is not the tailnet node this route allows" };
    if (authResult === "key") return { status: 403, reason: "caller did not present the probe key this route requires" };
    const noRoute = { status: 404, reason: upgrade === undefined ? `no route ${req.method} ${path}` : `no upgrade route ${path} for ${upgrade}` };
    const at = tablePaths.find(({ pattern }) => pattern.test(path));
    if (at === undefined) return noRoute;
    const name = at.names.find((n) => probeRoutes[n].method === req.method && (probeRoutes[n] as ProbeRoute).upgrade === upgrade?.toLowerCase());
    if (name === undefined) {
      const suffix = upgrade === undefined ? at.names.map((n) => notAllowed[n]).find((r) => r !== undefined) : undefined;
      return suffix === undefined ? noRoute : { status: 405, reason: `${req.method} is not allowed on ${path}${suffix}` };
    }
    let params: Record<string, string>;
    try {
      params = Object.fromEntries(Object.entries(at.pattern.exec(path)!.groups ?? {}).map(([key, value]) => [key, decodeURIComponent(value)]));
    } catch (err) {
      return { status: 400, reason: (err as Error).message };
    }
    if (params.pylonId !== undefined) {
      const vm = await backend.state(params.pylonId as PylonId);
      if (vm !== "running") return { status: 409, reason: `${params.pylonId} is ${vm}, not running` };
    }
    return { name, params };
  }

  /** No reply or log carries the value, so a refusal says what a value must be, never what this one was. Null: refused, and answered. */
  async function secretValue(req: IncomingMessage, res: ServerResponse): Promise<string | null> {
    let value: string;
    try {
      value = await readBody(req, maxSecretBytes);
    } catch (err) {
      if (!(err instanceof BodyTooLarge)) throw err;
      send(res, 400, `a secret value is at most ${maxSecretBytes} bytes`);
      return null;
    }
    const fault = secretValueFault(value);
    if (fault === null) return value;
    send(res, 400, fault);
    return null;
  }

  async function applySecret(name: string, only: PylonId | null): Promise<readonly { pylonId: PylonId; reason: string }[]> {
    const failed = await backend.updateSecret(name, only);
    for (const { pylonId, reason } of failed) log(`${pylonId}: ${name} was not updated: ${reason}`);
    return failed;
  }

  const handlers: { [K in HttpRouteName]: (req: IncomingMessage, res: ServerResponse, params: ParamsOf<(typeof probeRoutes)[K]["path"]>, drop: ReturnType<typeof cleanup.arrived> | null) => Promise<unknown> | void } = {
    async submit(req, res, { jobId }) {
      const reply = jobs.submit(jobId as JobId, await readBody(req));
      return send(res, reply.status, reply.body, "application/json");
    },
    job(_req, res, { jobId }) {
      const status = jobs.status(jobId as JobId);
      return status ? send(res, 200, JSON.stringify(status), "application/json") : send(res, 404, `no job ${jobId}`);
    },
    observe(req, res) {
      // whois is async, so the caller or the probe may be gone by now, and nothing would remove the observer.
      if (req.socket.destroyed || shutdown.signal.aborted) return;
      return observe(res);
    },
    async command(req, res, params) {
      let command: PylonCommand;
      try {
        const raw = parseCommandBody(await readBody(req));
        command = parsePylonCommandValue(raw, needsHarnesses(raw) ? withBuiltIns(await backend.guest(params.pylonId as PylonId).harnesses?.()) : undefined);
      } catch (err) {
        return send(res, 400, (err as Error).message);
      }
      return send(res, 200, JSON.stringify(await commands(params.pylonId as PylonId, command)), "application/json");
    },
    async readGit(_req, res, params) {
      const pylonId = params.pylonId as PylonId;
      // In the read queue, so no read in flight stores a git read from before the drop, and every snapshot published
      // after it reads git again.
      const before = await betweenReads(async () => { pylons.dropGit(pylonId); return published; });
      await publishSnapshot();
      if (published === before) return send(res, 503, "no snapshot was published, as nothing observes this node or the read failed");
      return send(res, 200, JSON.stringify({ observedAt: publishedAt! } satisfies GitReadReply), "application/json");
    },
    async manifest(_req, res, { artifact }) {
      if (!isPortableArtifactId(artifact)) return send(res, 400, `${JSON.stringify(artifact)} is not an image, template or bundle ID`);
      const manifest = await backend.artifacts.manifest(artifact);
      return manifest === null ? send(res, 404, `this node holds no ${artifact}`) : send(res, 200, JSON.stringify(manifest), "application/json");
    },
    async putSecret(req, res, { name }) {
      if (!heldSecrets.includes(name)) return send(res, 404, `${name} is not a secret the control plane hands over`);
      const value = await secretValue(req, res);
      if (value === null) return;
      const first = !options.secrets.names().includes(name);
      options.secrets.hold(name, value);
      await applySecret(name, null);
      res.writeHead(204).end();
      // Boots that need it wait for a snapshot that lists it.
      if (first) void publishSnapshot();
    },
    async putPylonSecret(req, res, { name, pylon }) {
      if (!secretNamePattern.test(name)) return send(res, 400, `${JSON.stringify(name)} is not a secret name`);
      const isTemplate = isTemplateId(pylon);
      if (!isPylonId(pylon) && !isTemplate) return send(res, 400, `${JSON.stringify(pylon)} is not a pylon or template ID`);
      const value = await secretValue(req, res);
      if (value === null) return;
      options.secrets.holdFor(pylon, name, value);
      if (isTemplate) return void res.writeHead(204).end();
      // The pylon's next boot reads the held value, but a running one keeps what it had, so the control plane hands it again.
      const [failed] = await applySecret(name, pylon);
      if (failed !== undefined) return send(res, 503, redacted(`${pylon} holds the new ${name}, but its running instance was not updated: ${failed.reason}`));
      res.writeHead(204).end();
    },
    async dropPylonSecrets(_req, res, { pylon }) {
      if (!isPylonId(pylon) && !isTemplateId(pylon)) return send(res, 400, `${JSON.stringify(pylon)} is not a pylon or template ID`);
      options.secrets.forget(pylon);
      log(`forgot every value held for ${pylon}, at the control plane's request`);
      res.writeHead(204).end();
    },
    async putPeers(req, res) {
      let next: readonly TailnetNodeId[];
      try {
        next = peersSchema.parse(JSON.parse(await readBody(req)));
      } catch (err) {
        return send(res, 400, `the peers are a JSON array of tailnet node IDs: ${(err as Error).message}`);
      }
      if (next.join() !== peers.join()) log(`peers: ${next.join(", ") || "none"}, from the control plane`);
      peers = next;
      return void res.writeHead(204).end();
    },
    async wakeDeployer(_req, res) {
      if (options.deployerWakeFile === undefined) return send(res, 404, "this probe wakes no deployer");
      try {
        await writeFile(options.deployerWakeFile, `${new Date().toISOString()}\n`);
      } catch (err) {
        return send(res, 503, `the deployer's wake file could not be written: ${(err as Error).message}`);
      }
      return void res.writeHead(204).end();
    },
    async fetchArtifact(req, res, { artifact: id }) {
      const wanted = new URL(req.url ?? "/", "http://probe").searchParams.get("sha256");
      if (wanted === null) return send(res, 400, "name the sha256 the copy must have, as ?sha256=");
      if (!isPortableArtifactId(id) || !await backend.artifacts.has(id)) return send(res, 404, `this node holds no image, template or bundle ${id}. A checkpoint never leaves its node`);
      // The export's manifest, since a template's sha256 is only known once its first export has hashed it.
      const { manifest, stream } = await backend.artifacts.export(id);
      if (manifest.sha256 !== wanted) {
        stream.destroy();
        const reason = `this node holds ${id} with sha256 ${manifest.sha256}, and the fetch asks for ${wanted}`;
        log(`artifact ${id}: refused a copy: ${reason}`);
        return send(res, 409, reason);
      }
      const { headers, body } = artifactResponse(req.headers, manifest, stream);
      res.writeHead(200, headers);
      // A failed archive destroys the response, so the peer's copy breaks off instead of ending as if complete.
      return pipeline(body, res).catch((err: Error) => log(`artifact ${id}: ${err.message}`));
    },
    /**
     * A start's put of its owner's bundle, before the pylon exists. Held already with the same sha256, it is a no-op; with
     * another, a conflict. The copy is checked against its manifest's sha256 before it is kept.
     */
    async putBundle(req, res, { bundle }) {
      let manifest: ArtifactManifest;
      try {
        manifest = sentManifest(req.headers);
      } catch (err) {
        req.resume();
        return send(res, 400, `a bundle's put carries its manifest: ${(err as Error).message}`);
      }
      if (!isBundleId(bundle) || manifest.id !== bundle) {
        req.resume();
        return send(res, 400, `the put of ${JSON.stringify(bundle)} carries the manifest of ${manifest.id}, and only a bundle is put`);
      }
      // The store imports one write of an ID at a time, so a put beside a fetch of the same bundle waits for it.
      return cleanup.hold(bundle, async () => {
        const held = await backend.artifacts.manifest(bundle);
        if (held !== null) {
          req.resume();
          return held.sha256 === manifest.sha256 ? void res.writeHead(204).end() : send(res, 409, `this node holds ${bundle} with sha256 ${held.sha256}, not ${manifest.sha256}`);
        }
        try {
          await backend.artifacts.import(manifest, req, shutdown.signal, { onDuplicate: "drain" });
        } catch (err) {
          return send(res, 503, `${bundle} was not kept: ${(err as Error).message}`);
        }
        log(`artifact ${bundle}: put by the control plane`);
        void publishSnapshot();
        return void res.writeHead(204).end();
      });
    },
    async artifactUsage(_req, res) {
      return send(res, 200, JSON.stringify(await cleanup.usage()), "application/json");
    },
    async dropArtifacts(req, res, _params, drop) {
      let asked: DropRequest;
      try {
        asked = dropRequestSchema.parse(JSON.parse(await readBody(req)));
      } catch (err) {
        return send(res, 400, `a cleanup names the artifacts to delete, as {"drop": [...]}: ${(err as Error).message}`);
      }
      const outcomes = await drop!.drop(asked.drop);
      void publishSnapshot();
      return send(res, 200, JSON.stringify({ outcomes }), "application/json");
    },
    async health(_req, res) {
      const health = await readNodeHealth(node, { root: "/", storage: backend.storage, watched, pylons: await backend.processes(), sampleMs: healthSampleMs });
      return send(res, 200, JSON.stringify(health), "application/json");
    },
  };

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (answerLocalHealth(req, res, () => ({ commit: runningCommit }))) return;
    const path = new URL(req.url ?? "/", "http://probe").pathname;
    const drop = req.method === probeRoutes.dropArtifacts.method && path === probeRoutes.dropArtifacts.path ? cleanup.arrived() : null;
    try {
      const routed = await routeOf(req, path);
      if ("status" in routed) return send(res, routed.status, routed.reason);
      // routeOf reaches an upgrade route only for an upgrade, and gives each route the parameters its path names.
      const handler = handlers[routed.name as HttpRouteName] as (req: IncomingMessage, res: ServerResponse, params: Readonly<Record<string, string>>, drop: ReturnType<typeof cleanup.arrived> | null) => Promise<unknown> | void;
      return await handler(req, res, routed.params, drop);
    } finally {
      drop?.end();
    }
  }

  /** GET /v1/pylons/{id}/stream. The guest process starts before the 101, so a pylon that cannot run it gets an HTTP error instead. */
  async function stream(req: IncomingMessage, socket: Duplex, head: Buffer, left: AbortSignal) {
    const url = new URL(req.url ?? "/", "http://probe");
    const routed = await routeOf(req, url.pathname, req.headers.upgrade ?? "");
    if ("status" in routed) return refuse(socket, routed.status, routed.reason);
    let parsed: ReturnType<typeof parseStreamRequest>;
    try {
      parsed = parseStreamRequest(req.headers.upgrade, url);
    } catch (err) {
      return refuse(socket, 400, (err as Error).message);
    }
    if (parsed === null) return refuse(socket, 404, `no upgrade route ${url.pathname} for ${req.headers.upgrade}`);
    const { pylonId, argv } = parsed;
    const gone = AbortSignal.any([left, shutdown.signal]);
    if (gone.aborted) return void socket.destroy();
    const slow = AbortSignal.timeout(streamTiming.startMs);
    const given = AbortSignal.any([gone, slow]);
    const starting = backend.guest(pylonId).stream(argv, (text) => log(`${pylonId} stream ${argv[0]}: ${text.trimEnd()}`), given);
    const started = await Promise.race([starting.then((guest) => ({ guest }), (err: unknown) => ({ err })), abortedSignal(given)]);
    if (started !== null && "guest" in started && !given.aborted) {
      socket.write(streamUpgradeResponse);
      return await serveByteStream(socket, head, started.guest);
    }
    // A guest that ignores the signal can still start the process, and nobody will read it.
    void starting.then(letGo, () => undefined);
    if (gone.aborted) return void socket.destroy();
    if (slow.aborted) return refuse(socket, 504, notAnswering(pylonId, streamTiming.startMs));
    throw (started as { err: unknown }).err;
  }

  /** Closes the stdin of a process nobody reads, which a relay takes as a hang-up, and drops it unless it exits within hangUpMs. */
  async function letGo(guest: ByteStream) {
    const drained = (async () => { for await (const _ of guest) { /* drained, so the process can exit */ } })().catch(() => undefined);
    const ended = await Promise.race([guest.close().catch(() => undefined).then(() => drained).then(() => guest.done).then(() => true), delay(streamTiming.hangUpMs, false, { ref: false })]);
    if (!ended) guest.abort();
    await drained;
  }

  const server = createServer({ keepAliveTimeout: probeKeepAliveMs }, (req, res) => {
    handle(req, res).catch((err: unknown) => {
      // A request whose body broke off, or a reply that broke off, has nobody left to tell.
      if (res.headersSent || res.destroyed) log(`${req.method} ${req.url}: ${(err as Error).message}`);
      if (res.headersSent) return res.destroy(err as Error);
      send(res, 500, (err as Error).message);
    });
  });
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // Node hands over an upgraded socket without its error handler, and a reset during whois would crash the probe.
    socket.on("error", (err) => log(`stream ${req.url}: ${err.message}`));
    streamSockets.add(socket);
    const left = new AbortController();
    // The server keeps a socket half open, so a caller that gave up before the 101 only ends its side.
    socket.once("end", () => left.abort());
    socket.on("close", () => {
      streamSockets.delete(socket);
      left.abort();
    });
    stream(req, socket, head, left.signal).catch((err: unknown) => {
      log(`stream ${req.url}: ${(err as Error).message}`);
      refuse(socket, 502, (err as Error).message);
    });
  });
  try {
    server.listen(options.port, options.host);
    await once(server, "listening");
  } catch (err) {
    await previews?.close(); // its port is fixed, so a retry in this process needs it free
    throw err;
  }
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error(`unexpected server address ${address}`);
  const bridge = await backend.hostBridge?.(api.answer).catch(async (err: unknown) => {
    await Promise.all([new Promise((resolve) => server.close(resolve)), previews?.close()]);
    throw err;
  });
  const listeningTimer = setInterval(() => void listeningPoll.join(), options.listeningPollMs ?? 10_000);

  return {
    port: address.port,
    bootId,
    drain: (withinMs) => nodeShutdown.drain(withinMs, {
      node, backend, jobs,
      flushed: async () => { await Promise.all([...observers].map((o) => o.flushed())); },
    }),
    async close() {
      shutdown.abort(new Error("probe closed"));
      clearInterval(listeningTimer);
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      for (const socket of streamSockets) socket.destroy();
      await Promise.allSettled([...jobs.running.keys()]);
      // A spawn that woke a pylon drops its mark, which a restart right after must not read back.
      await nodeShutdown.saved();
      await Promise.all([closed, previews?.close(), bridge?.close(), deps.backend.close?.()]);
      journal.close();
    },
  };
}

/** An HTTP error on a socket that asked to upgrade, which has no ServerResponse. Does nothing once the socket is gone. */
function refuse(socket: Duplex, status: number, body: string) {
  if (!socket.destroyed) socket.end(rawResponse(status, { "content-type": "text/plain; charset=utf-8", connection: "close" }, body));
}

type RouteName = keyof typeof probeRoutes;
type Routed = { name: RouteName; params: Readonly<Record<string, string>> } | { status: number; reason: string };
type HttpRouteName = { [K in RouteName]: (typeof probeRoutes)[K] extends { upgrade: string } ? never : K }[RouteName];
/** Each path of probeRoutes as a pattern that names its parameters, with the routes that serve it. */
const tablePaths = [...new Set(Object.values(probeRoutes).map((route) => route.path))].map((path) => ({
  pattern: new RegExp(`^${path.split(/\{(\w+)\}/).map((part, i) => i % 2 === 1 ? `(?<${part}>[^/]+)` : RegExp.escape(part)).join("")}$`),
  names: (Object.keys(probeRoutes) as RouteName[]).filter((name) => probeRoutes[name].path === path),
}));
/** A method no route of a path serves answers 405, with the entry after the reason, at these paths, and 404 at the others. */
const notAllowed: Partial<Record<RouteName, string>> = { submit: "", putSecret: "", putPylonSecret: "", dropPylonSecrets: "", putPeers: "", wakeDeployer: "", putBundle: "", health: ": node health is read-only" };

function send(res: ServerResponse, status: number, body: string, contentType = "text/plain; charset=utf-8") {
  res.writeHead(status, { "content-type": contentType }).end(body);
}

const abortedSignal = (signal: AbortSignal) => new Promise<null>((resolve) => {
  if (signal.aborted) return resolve(null);
  signal.addEventListener("abort", () => resolve(null), { once: true });
});
