/**
 * Probe contract, the control plane's client for one probe.
 *
 * The wire encoding of node health is private to this module, which reads it in `health`.
 */
import { Agent, request, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { asSent, named, parseJson, unchecked } from "../foundation/parse.ts";
import type { ArtifactManifest, BundleManifest } from "./images.ts";
import type { JobId, NodeName, PortableArtifactId, PylonId, TailnetNodeId, TemplateId } from "../foundation/ids.ts";
import { jobStatusSchema, parseSubmitReply, type JobEnvelope, type JobStatus, type SubmitReply } from "./jobs.ts";
import { OlderProbe, parseProbeEvent, type DiskFact, type ProbeEvent } from "./observations.ts";
import { parseCommandResult, type CommandResult, type PylonCommand } from "./commands.ts";
import { clientByteStream, streamAnswerMs, streamPath, type ByteStream } from "./streams.ts";
import { artifactHeaders, parseArtifactManifest } from "./artifacts.ts";
import { artifactUsageSchema, dropReplySchema, type ArtifactUsage, type DropReply, type DropRequest } from "./cleanup.ts";
import { gitReadReplySchema, probeKeepAliveMs, probePort, probeRoutes, type ProbeRoute } from "./routes.ts";
import { routePath } from "../util/route-path.ts";
import { perSocket } from "../util/per-socket.ts";
import { isProbeError, probeError, ProbeHttpError, text, verifyPeer, type Whois } from "./http.ts";

/** Whether `observe()` has seen a compatible snapshot, an older probe below `minProbeContract`, or no snapshot yet. */
export type ProbeContractState =
  | { status: "unobserved" }
  | { status: "compatible" }
  | { status: "older"; reason: string };

/**
 * The control plane's handle on one probe. Methods reject with ProbeError when the probe cannot be reached or is not
 * the node whois must name, with ProbeHttpError for a status the method gives no meaning, and with a plain Error for
 * a reply that fails its checks.
 */
export interface ProbeClient {
  readonly node: NodeName;
  /** PUT /v1/jobs/{jobId}. Retry the same envelope on a transport error until it is accepted, expires, or `signal` aborts. */
  submit(env: JobEnvelope, signal?: AbortSignal): Promise<SubmitReply>;
  job(jobId: JobId): Promise<JobStatus | "unknown">;
  /** Ends when the link drops. The registry marks the node offline after 30 s without a reconnect. */
  observe(signal: AbortSignal): AsyncIterable<ProbeEvent>;
  /**
   * Rejects as not-running, sending nothing, while the last snapshot observe read was below `minProbeContract`, since
   * such a probe would act on the command and answer in a shape this control plane cannot read.
   */
  command(pylonId: PylonId, command: PylonCommand): Promise<CommandResult>;
  /** Explicit state of the probe contract observed via `observe()`, which gates `command()`. */
  contractState?(): ProbeContractState;
  /** Closes pooled keep-alive connections held by this client. */
  close?(): void;
  stream(pylonId: PylonId, argv: readonly string[]): Promise<ByteStream>;
  /** GET /v1/manifests/{id}: the manifest of an image or template the node holds, or null when it holds none. */
  manifest(artifact: PortableArtifactId): Promise<ArtifactManifest | null>;
  /** PUT /v1/secrets/{name}: the current value of one of heldSecrets. The probe holds it in memory and applies it to its running pylons. */
  putSecret(name: string, value: string): Promise<void>;
  /** PUT /v1/secrets/{name}/pylons/{pylon}: one pylon's (or template build's) own value of a secret, which it reads before the node's. The probe holds it in memory and applies it to that pylon alone. */
  putPylonSecret(pylonId: PylonId | TemplateId, name: string, value: string): Promise<void>;
  /** POST /v1/secrets/forget/{pylon}: the probe forgets every value it holds for the pylon or template build. */
  dropPylonSecrets(pylonId: PylonId | TemplateId): Promise<void>;
  /**
   * PUT /v1/bundles/{bundle}: a person's bundle, its gzipped archive and its manifest, which the node keeps in its
   * artifact store. Holding it already is a no-op. A probe older than the route rejects with an HTTP 404.
   */
  putBundle(manifest: BundleManifest, archive: Buffer): Promise<void>;
  /** PUT /v1/peers: every other node, whose probes may fetch this node's images and templates and serve it theirs. */
  putPeers(peers: readonly TailnetNodeId[]): Promise<void>;
  /** GET /v1/node-health: the node's host as the probe reads it now. It answers after sampling its pylons' CPU for a second. */
  health(): Promise<NodeHealth>;
  /** GET /v1/cleanup: the bytes each image and template in the node's artifact directory takes. */
  artifactUsage(): Promise<ArtifactUsage>;
  /** POST /v1/cleanup: deletes each artifact in order, unless the node finds it in use, and answers what each delete did. */
  dropArtifacts(ids: readonly PortableArtifactId[]): Promise<DropReply>;
  /** POST /v1/deployer/wake: starts the node's deployer now rather than at its timer's next tick. */
  wakeDeployer(): Promise<void>;
  /**
   * POST /v1/pylons/{id}/git: has a snapshot read the pylon's git again, past the probe's reuse of its last read, and
   * answers once that snapshot is published, with when it was observed. It fails when none was published.
   */
  readGit(pylonId: PylonId): Promise<string>;
}

/**
 * A node's host, read when asked. A reading is null where the host does not expose it, such as temperatures in a VM, or
 * load and memory on a host without Linux's /proc. `disk` is the filesystem the backend keeps its pylons' disks on.
 * `pylons` lists each running pylon's processes, its controller and what it started, such as QEMU, with the percent of
 * one CPU they used over the sample and their resident memory. It is null from a backend that cannot name them.
 */
export interface NodeHealth {
  node: NodeName;
  /** The ISO time the probe read it. */
  readAt: string;
  /** What capacity counts. */
  cpus: number;
  load: { one: number; five: number; fifteen: number } | null;
  memory: { totalGiB: number; availableGiB: number; swapTotalGiB: number; swapFreeGiB: number } | null;
  disk: { path: string; totalGiB: number; freeGiB: number };
  /** Each filesystem Nexus writes to, the pylons' first. Absent from a probe older than the field. */
  disks?: readonly DiskFact[];
  temperatures: readonly { sensor: string; celsius: number }[] | null;
  pylons: readonly { pylonId: PylonId; processes: number; cpuPercent: number; residentGiB: number }[] | null;
}
const nodeHealthSchema = z.looseObject({
  node: named<NodeName>(), readAt: unchecked<string>(), cpus: unchecked<number>(), load: unchecked<NodeHealth["load"]>(), memory: unchecked<NodeHealth["memory"]>(),
  disk: unchecked<NodeHealth["disk"]>(), disks: unchecked<readonly DiskFact[]>().exactOptional(), temperatures: unchecked<NodeHealth["temperatures"]>(), pylons: unchecked<NodeHealth["pylons"]>(),
}) satisfies z.ZodType<NodeHealth>;

const requestTimeoutMs = 10_000;
/** A bundle is at most a few MiB gzipped, which the probe hashes and renames in. */
const bundleTimeoutMs = 60_000;
/** Each artifact's drop is a rename and a removal, which a large one takes seconds for. */
const dropTimeoutMs = 120_000;
/** A command answers only when it is done: an exec of up to 60 s, or a session open that waits for its agent. */
const commandTimeoutMs = 90_000;
/** How long a call's connection waits idle for the next call: a second short of the probe's, so the probe never closes one as it is reused. */
const pooledMs = probeKeepAliveMs - 1_000;
/** Cap on retries when the probe resets a reused keep-alive socket before answering. */
const maxKeepAliveRetries = 3;

/** A connection the probe closed while it sat idle, found as a call reused it. */
const isReset = (err: NodeJS.ErrnoException) => err.code === "ECONNRESET" || err.code === "EPIPE";

/** `whois` is the local tailscaled's, or a test's fake. `port` exists so tests can run a probe on a free loopback port. */
export function connectProbe(node: NodeName, tailnetHost: string, expected: TailnetNodeId, options: { whois: Whois; port?: number; streamTimeoutMs?: number; probeKey?: string | undefined; retryDelay?: (ms: number, signal?: AbortSignal) => Promise<void> }): ProbeClient & { contractState(): ProbeContractState; close(): void } {
  // Plain HTTP, because WireGuard already encrypts the link. The identity check is whois on the socket we got, plus the shared probeKey when configured.
  const port = options.port ?? probePort;
  const { whois, probeKey } = options;
  const retryDelay = options.retryDelay ?? ((ms: number, signal?: AbortSignal) => delay(ms, undefined, signal === undefined ? undefined : { signal }));
  // The calls share kept-alive connections, so a pass's calls to a node open one or two rather than one each. The agent
  // unrefs an idle one, so a process with nothing else to do still exits. observe and stream hold theirs open for
  // good, so each opens its own.
  const agent = new Agent({ keepAlive: true, timeout: pooledMs });
  /** whois of each connection's peer: the node at the other end of a connection never changes while it is open. */
  const peerOf = perSocket<TailnetNodeId | null>();
  const streamTimeoutMs = options.streamTimeoutMs ?? streamAnswerMs;
  let contract: ProbeContractState = { status: "unobserved" };

  function sendAfterWhois(req: ReturnType<typeof request>, what: "connection" | "stream", body?: string | Buffer): void {
    if (probeKey !== undefined) req.setHeader("authorization", `Bearer ${probeKey}`);
    // A body or probeKey is a secret, so not even the request line goes out until whois names the connected peer.
    req.once("socket", (socket) => {
      verifyExpected(socket, what).then(() => req.end(body), (err: Error) => req.destroy(err));
    });
  }

  /**
   * A silent socket for `timeoutMs` fails the call as unreachable. Observe lifts the limit once its stream starts, on a
   * connection of its own, as `pooled` false gives it. A call whose kept connection the probe reset before it answered
   * is sent again on another (at most `maxKeepAliveRetries` times), unless it is a POST whose request went out: only a
   * GET or a PUT may run twice.
   */
  function open(method: ProbeRoute["method"], path: string, body: string | Buffer | null, { signal, timeoutMs = requestTimeoutMs, contentType = "application/json", headers = {}, pooled = true }: { signal?: AbortSignal; timeoutMs?: number; contentType?: string; headers?: Record<string, string>; pooled?: boolean } = {}, retriesLeft = maxKeepAliveRetries): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
      let answered = false;
      const req = request({ host: tailnetHost, port, method, path, agent: pooled ? agent : false, timeout: timeoutMs, ...(signal ? { signal } : {}) }, (res) => {
        answered = true;
        if (res.statusCode === 403) {
          res.destroy();
          return reject(statusError(method, path, 403, ""));
        }
        resolve(res);
      });
      req.on("timeout", () => req.destroy(new Error(`no answer within ${timeoutMs} ms`)));
      req.on("error", (err: NodeJS.ErrnoException) => {
        if (retriesLeft > 0 && req.reusedSocket && !answered && !signal?.aborted && isReset(err) && (method !== "POST" || !req.writableEnded)) {
          return resolve(open(method, path, body, { ...signal ? { signal } : {}, timeoutMs, contentType, headers, pooled }, retriesLeft - 1));
        }
        reject(signal?.aborted || isProbeError(err) ? err : probeError("unreachable", `${node}: ${err.message}`));
      });
      if (body !== null) req.setHeader("content-type", contentType);
      for (const [name, value] of Object.entries(headers)) req.setHeader(name, value);
      sendAfterWhois(req, "connection", body ?? undefined);
    });
  }

  function verifyExpected(socket: Socket, what: "connection" | "stream"): Promise<void> {
    return verifyPeer(socket, (address, port) => peerOf(socket, () => whois(address, port)), (id) => id === expected, `${node}: the ${what} closed before whois`, (id, at) => `${node}: ${at} is tailnet node ${id ?? "unknown"}, expected ${expected}`);
  }

  function statusError(method: string, path: string, status: number, body: string, conflict?: "not-running"): ProbeHttpError {
    if (status === 403) return new ProbeHttpError(`${node} refused this caller`, 403, "forbidden");
    if (status === 409 && conflict !== undefined) return new ProbeHttpError(`${node}: ${body}`, 409, conflict);
    return new ProbeHttpError(`${node}: ${method} ${path}: HTTP ${status}: ${body}`, status);
  }

  interface Reply { method: string; path: string; status: number; body: string }

  /** Throws for any status but `expected`. `conflict` is what a 409 means to a method that gives it one. */
  function expectStatus(res: Reply, expected: number, conflict?: "not-running"): void {
    if (res.status !== expected) throw statusError(res.method, res.path, res.status, res.body, conflict);
  }

  async function call(method: ProbeRoute["method"], path: string, body: string | Buffer | null = null, timeoutMs = requestTimeoutMs, contentType?: string, headers?: Record<string, string>, signal?: AbortSignal): Promise<Reply> {
    const res = await open(method, path, body, { timeoutMs, ...signal === undefined ? {} : { signal }, ...contentType === undefined ? {} : { contentType }, ...headers === undefined ? {} : { headers } });
    try {
      return { method, path, status: res.statusCode ?? 0, body: await text(res) };
    } catch (err) {
      if (signal?.aborted) throw err;
      throw probeError("unreachable", `${node}: the response broke off: ${(err as Error).message}`);
    }
  }

  return {
    node,
    contractState: () => contract,
    close: () => { agent.destroy(); },
    async submit(env, signal) {
      const { method } = probeRoutes.submit;
      for (;;) {
        signal?.throwIfAborted();
        try {
          const res = await call(method, routePath(probeRoutes.submit, { jobId: env.jobId }), JSON.stringify(env), requestTimeoutMs, undefined, undefined, signal);
          return parseSubmitReply(res.status, res.body);
        } catch (err) {
          if (signal?.aborted || !isProbeError(err) || err.code !== "unreachable" || Date.now() >= Date.parse(env.notAfter)) throw err;
          await retryDelay(500, signal);
        }
      }
    },
    async job(jobId) {
      const res = await call(probeRoutes.job.method, routePath(probeRoutes.job, { jobId }));
      if (res.status === 404) return "unknown";
      expectStatus(res, 200);
      return parseJson(asSent(jobStatusSchema), res.body, "status");
    },
    async *observe(signal) {
      const { method } = probeRoutes.observe;
      const path = routePath(probeRoutes.observe);
      const res = await open(method, path, null, { signal, pooled: false });
      if (res.statusCode !== 200) expectStatus({ method, path, status: res.statusCode ?? 0, body: await text(res) }, 200);
      // The first snapshot arrives with the headers. After that, events can be a minute apart.
      res.socket.setTimeout(0);
      for await (const line of lines(res)) {
        let event: ProbeEvent;
        try {
          event = parseProbeEvent(line);
        } catch (err) {
          if (err instanceof OlderProbe) contract = { status: "older", reason: err.message };
          throw err;
        }
        if (event.type === "snapshot") contract = { status: "compatible" };
        yield event;
      }
    },
    /** Never retried here. */
    async command(pylonId, command) {
      if (contract.status === "older") throw probeError("not-running", contract.reason);
      const res = await call(probeRoutes.command.method, routePath(probeRoutes.command, { pylonId }), JSON.stringify(command), commandTimeoutMs);
      expectStatus(res, 200, "not-running");
      return parseCommandResult(command, res.body);
    },
    async health() {
      const res = await call(probeRoutes.health.method, routePath(probeRoutes.health));
      expectStatus(res, 200);
      return parseJson(asSent(nodeHealthSchema), res.body, "health");
    },
    async putSecret(name, value) {
      const res = await call(probeRoutes.putSecret.method, routePath(probeRoutes.putSecret, { name }), value, requestTimeoutMs, "text/plain; charset=utf-8");
      expectStatus(res, 204);
    },
    async putPylonSecret(pylonId, name, value) {
      const res = await call(probeRoutes.putPylonSecret.method, routePath(probeRoutes.putPylonSecret, { name, pylon: pylonId }), value, requestTimeoutMs, "text/plain; charset=utf-8");
      expectStatus(res, 204);
    },
    async dropPylonSecrets(pylonId) {
      expectStatus(await call(probeRoutes.dropPylonSecrets.method, routePath(probeRoutes.dropPylonSecrets, { pylon: pylonId })), 204);
    },
    async putBundle(manifest, archive) {
      const { "content-type": type, ...headers } = artifactHeaders(manifest);
      const res = await call(probeRoutes.putBundle.method, routePath(probeRoutes.putBundle, { bundle: manifest.id }), archive, bundleTimeoutMs, type, headers);
      expectStatus(res, 204);
    },
    async artifactUsage() {
      const res = await call(probeRoutes.artifactUsage.method, routePath(probeRoutes.artifactUsage));
      expectStatus(res, 200);
      return parseJson(artifactUsageSchema, res.body, "artifact usage");
    },
    async dropArtifacts(ids) {
      const res = await call(probeRoutes.dropArtifacts.method, routePath(probeRoutes.dropArtifacts), JSON.stringify({ drop: ids } satisfies DropRequest), dropTimeoutMs);
      expectStatus(res, 200);
      return parseJson(dropReplySchema, res.body, "cleanup");
    },
    async readGit(pylonId) {
      const res = await call(probeRoutes.readGit.method, routePath(probeRoutes.readGit, { pylonId }));
      expectStatus(res, 200, "not-running");
      return parseJson(gitReadReplySchema, res.body, "git read").observedAt;
    },
    async wakeDeployer() {
      const res = await call(probeRoutes.wakeDeployer.method, routePath(probeRoutes.wakeDeployer));
      expectStatus(res, 204);
    },
    async putPeers(peers) {
      const res = await call(probeRoutes.putPeers.method, routePath(probeRoutes.putPeers), JSON.stringify(peers));
      expectStatus(res, 204);
    },
    stream(pylonId, argv) {
      const { method, upgrade } = probeRoutes.stream;
      const path = streamPath(pylonId, argv);
      return new Promise((resolve, reject) => {
        const req = request({ host: tailnetHost, port, method, path, agent: false, timeout: streamTimeoutMs, headers: { connection: "upgrade", upgrade } });
        let sent = false;
        req.once("finish", () => { sent = true; });
        req.on("upgrade", (_res, socket, head) => {
          // Node hands over an upgraded socket without its error handler. A reset ends the stream as lost.
          socket.on("error", () => undefined);
          // pi-env pings every 5 s, but a terminal can be silent for hours.
          socket.setTimeout(0);
          resolve(clientByteStream(socket, head));
        });
        req.on("response", (res) => {
          text(res).then((body) => reject(res.statusCode === 504 ? probeError("unreachable", `${node}: ${body}`) : statusError(method, path, res.statusCode ?? 0, body, "not-running")), reject);
        });
        // The probe answers a slow guest itself before this runs out, so a probe that took the request and is silent is stuck.
        req.on("timeout", () => req.destroy(sent
          ? probeError("unreachable", `${node}: its probe took a stream request for pylon ${pylonId} and did not answer within ${streamTimeoutMs / 1000} s, so the probe itself may be stuck`)
          : new Error(`no answer within ${streamTimeoutMs} ms`)));
        req.on("error", (err) => reject(isProbeError(err) ? err : probeError("unreachable", `${node}: ${err.message}`)));
        sendAfterWhois(req, "stream");
      });
    },
    async manifest(artifact) {
      const res = await call(probeRoutes.manifest.method, routePath(probeRoutes.manifest, { artifact }));
      if (res.status === 404) return null;
      expectStatus(res, 200);
      return parseArtifactManifest(JSON.parse(res.body));
    },
  };
}

/** Ends quietly when the link drops or the caller aborts: that is how observe reports a lost link. */
async function* lines(res: IncomingMessage): AsyncGenerator<string> {
  res.setEncoding("utf8");
  let buffered = "";
  try {
    for await (const chunk of res as AsyncIterable<string>) {
      buffered += chunk;
      for (let nl = buffered.indexOf("\n"); nl !== -1; nl = buffered.indexOf("\n")) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        if (line !== "") yield line;
      }
    }
  } catch {
    return;
  } finally {
    res.destroy();
  }
}
