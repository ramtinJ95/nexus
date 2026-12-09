/**
 * WebSocket upgrades served by the control-plane API: `attach`, `exec`, and `seed` in one upgrade table, sharing
 * admission, cross-site checks, per-caller limits, and graceful shutdown.
 */
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocketServer, type WebSocket } from "ws";
import { execRoute } from "../../contract/attach.ts";
import { attachRoute, parseAttachQuery } from "../../contract/attach-parse.ts";
import { maxFileBytes, seedRoute } from "../../contract/handoff.ts";
import type { NodeName, TailnetNodeId, ThreadId } from "../../foundation/ids.ts";
import { attachScript } from "../../guest-contract.ts";
import { openTerminal } from "../../guest-terminal.ts";
import type { ProbeClient } from "../../protocol/client.ts";
import { harnesses, workerNames, type HarnessDefinitions } from "../../protocol/harnesses.ts";
import { probeError, type ProbeError } from "../../protocol/http.ts";
import type { ByteStream } from "../../protocol/streams.ts";
import { serveAttach, type AttachTiming, type Ending, type PylonDoor } from "../attach.ts";
import { applyArgv, placesOf, recordSeed, seedPipe } from "../handoff.ts";
import { runningNode, runsSealed } from "../locator.ts";
import type { Log } from "../log-once.ts";
import { Refusal } from "../refusal.ts";
import type { Registry } from "../registry.ts";
import type { StoredPylon, Thread } from "../thread-store.ts";
import type { Access, Policy } from "./access.ts";
import { foreignSite, type Admission } from "./admission.ts";
import { serveExec } from "./exec.ts";
import { pathOf } from "./http-server.ts";
import { notRunning, type PylonAccess } from "./pylon-access.ts";
import { maxStreams, type EventStreams } from "./sse.ts";
import type { ThreadViews } from "./thread-view.ts";

export const maxExecs = 64;
export const maxExecsPerCaller = 32;

export const attachPolicy = { role: "owner", action: "attach to a thread's pylon" } satisfies Policy;
const execPolicy = { role: "owner", action: "run a command in a thread's pylon" } satisfies Policy;
const seedPolicy = { role: "owner", action: "seed a thread's handoff" } satisfies Policy;

interface UpgradeSpec<P = unknown> {
  readonly name: "attach" | "exec" | "seed";
  readonly route: RegExp;
  readonly policy: Policy;
  prepare(id: string, query: URLSearchParams, caller: TailnetNodeId): P;
  run(req: IncomingMessage, socket: Duplex, head: Buffer, caller: TailnetNodeId, prepared: P): Promise<void>;
}

export interface WsUpgradesOptions {
  registry: Registry;
  access: Pick<Access, "thread" | "threadRefusal" | "guard" | "current">;
  pylon: Pick<PylonAccess, "probeOf">;
  views: Pick<ThreadViews, "pylonState">;
  sse: Pick<EventStreams, "open" | "noRoom">;
  admission: Admission;
  wake(node: NodeName): void;
  woken?: (() => Promise<void>) | undefined;
  timing: AttachTiming;
  harnessDefinitions?: HarnessDefinitions | undefined;
  log: Log;
}

export function wsUpgrades(options: WsUpgradesOptions) {
  const {
    registry,
    access: { thread, threadRefusal, guard, current },
    pylon: { probeOf },
    views: { pylonState },
    sse: { open, noRoom },
    admission: { admitted, enforce },
    wake,
    woken,
    timing,
    harnessDefinitions,
    log,
  } = options;

  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1 << 20, perMessageDeflate: false });
  /** Attached terminals, which close() ends, because closeAllConnections does not reach upgraded sockets. */
  const attached = new Set<{ end(why: Ending): void; served: Promise<void> }>();
  /** Set by close(), so an upgrade still waiting on whois opens no terminal close() would miss. */
  let stopping = false;
  /**
   * Every upgraded socket until it closes, from the upgrade on: closeAllConnections does not reach them, and one still
   * at whois has no WebSocket yet, so close() drops what is left of them itself.
   */
  const upgraded = new Set<Duplex>();
  /**
   * Open execs, apart from the streams' places: Herdr Core holds one per thread machine for as long as it is
   * connected, and it renders nothing. A delete ends its thread's.
   */
  const execs = new Set<{ thread: ThreadId; caller: TailnetNodeId; end(): void }>();
  /** The threads whose seed's script runs in their pylon now, where a second beside it would write the same files. */
  const seeding = new Set<ThreadId>();

  /** The Core terminal an attach to the thread shows: its worker's, while the node reports it running. */
  function agentTerminal(t: Thread): string | null {
    const worker = registry.threads.claudeWorker(t.id);
    if (worker === undefined || worker.session === null) return null;
    return registry.threads.sessions(t.pylonId).find((s) => s.state === "running" && s.harness === worker.harness && s.harnessSessionId === worker.session)?.terminal ?? null;
  }

  function door(t: Thread, { pylonId, node }: StoredPylon, probe: Pick<ProbeClient, "stream">): PylonDoor {
    return {
      thread: t.id,
      look() {
        const now = current(t);
        const refused = threadRefusal(now, { status: "active" });
        if (refused !== null) return { kind: "over", error: { kind: "conflict", message: refused } };
        const { pylon, actualState } = pylonState(now);
        if (actualState === "failed") return { kind: "over", error: { kind: "failed", message: `the pylon of ${t.id} failed: ${pylon.failed ?? "no reason given"}` } };
        return { kind: "pylon", state: actualState };
      },
      open({ size, term, terminal }) {
        registry.threads.recordActivity(t.id, { human: Date.now() });
        wake(node);
        // A sealed boot runs no work, so the attach waits for the boot after its pause.
        if (runsSealed(registry, { node, pylonId })) return Promise.reject(probeError("not-running", `pylon ${pylonId} is pausing a boot that ran no work, and opens on the next`));
        return openTerminal((argv) => probe.stream(pylonId, argv), size, term, ["sh", "-c", attachScript, "attach", terminal ?? agentTerminal(t) ?? ""]);
      },
      ...woken === undefined ? {} : { woken },
    };
  }

  /** Upgrades the request and serves its WebSocket as one of the attached, until `serve` ends. False is a socket that closed before the upgrade. */
  async function serveSocket(req: IncomingMessage, socket: Duplex, head: Buffer, stop: AbortController, serve: (ws: WebSocket) => Promise<void>): Promise<boolean> {
    // ws answers a malformed handshake with a 400 itself and never calls back, so the socket's close ends the wait.
    const ws = await new Promise<WebSocket | null>((resolve) => {
      socket.once("close", () => resolve(null));
      sockets.handleUpgrade(req, socket, head, resolve);
    });
    if (ws === null) return false;
    if (stopping) stop.abort("stopping" satisfies Ending);
    const session = { end: (why: Ending) => stop.abort(why), served: serve(ws) };
    attached.add(session);
    await session.served.finally(() => attached.delete(session));
    return true;
  }

  /** Serves the pipe `opened` gives over the request's WebSocket, as control/api/exec.ts does, in one of the execs' places. */
  async function servePipe(req: IncomingMessage, socket: Duplex, head: Buffer, threadId: ThreadId, caller: TailnetNodeId, opened: () => Promise<ByteStream>) {
    const stop = new AbortController();
    const handle = { thread: threadId, caller, end: () => stop.abort("deleted" satisfies Ending) };
    execs.add(handle);
    try {
      const stream = await opened();
      if (socket.destroyed || stop.signal.aborted) return stream.abort();
      if (!await serveSocket(req, socket, head, stop, (ws) => serveExec(ws, stream, stop.signal, timing.pingMs))) return stream.abort();
    } finally {
      execs.delete(handle);
    }
  }

  /** Refuses an exec or a seed once every place is taken, or once `caller` holds its share. */
  function execRoom(caller: TailnetNodeId) {
    if (execs.size >= maxExecs) throw new Refusal("unavailable", `${maxExecs} execs are open, the most this control plane serves at once`);
    if ([...execs].filter((e) => e.caller === caller).length >= maxExecsPerCaller) {
      throw new Refusal("unavailable", `${maxExecsPerCaller} execs of ${caller} are open, the most one caller holds at once`);
    }
  }

  /** What the attach route checks of the thread and the query before it upgrades. */
  function attachable(id: string, query: URLSearchParams, caller: TailnetNodeId) {
    if (stopping) throw new Refusal("unavailable", "the control plane is stopping");
    const t = thread(id);
    let request: ReturnType<typeof parseAttachQuery>;
    try {
      request = parseAttachQuery(query);
    } catch (err) {
      throw new Refusal("invalid", (err as Error).message);
    }
    guard(t, { status: "active" });
    const { pylon, probe } = probeOf(t);
    const full = noRoom(caller, `${maxStreams} streams are open, the most this control plane serves at once`);
    if (full !== null) throw new Refusal("unavailable", full);
    return { t, pylon, probe, request };
  }

  const attachSpec: UpgradeSpec<ReturnType<typeof attachable>> = {
    name: "attach",
    route: attachRoute,
    policy: attachPolicy,
    prepare: attachable,
    async run(req, socket, head, caller, { t, pylon, probe, request }) {
      if (socket.destroyed) return;
      const stop = new AbortController();
      const handle = { thread: t.id, caller, end: () => stop.abort("deleted" satisfies Ending) };
      open.add(handle);
      try {
        await serveSocket(req, socket, head, stop, (ws) => serveAttach(ws, door(t, pylon, probe), request, stop.signal, timing));
      } finally {
        open.delete(handle);
      }
    },
  };

  /**
   * GET /v1/threads/<thread>/exec?line=L as a WebSocket, which control/api/exec.ts serves. It never wakes the pylon, so a
   * pylon that does not run is refused before the 101.
   */
  function execable(id: string, query: URLSearchParams, caller: TailnetNodeId) {
    if (stopping) throw new Refusal("unavailable", "the control plane is stopping");
    const line = query.get("line");
    if (line === null || line === "") throw new Refusal("invalid", "line must be the shell line to run in the pylon");
    const t = thread(id);
    guard(t, { status: "active" });
    const { actualState } = pylonState(current(t));
    if (actualState !== "running") throw new Refusal("conflict", `the pylon of ${t.id} is ${actualState}, and exec does not wake it`);
    const { pylon, probe } = probeOf(t);
    execRoom(caller);
    return { t, pylon, probe, line };
  }

  const execSpec: UpgradeSpec<ReturnType<typeof execable>> = {
    name: "exec",
    route: execRoute,
    policy: execPolicy,
    prepare: execable,
    run: (req, socket, head, caller, { t, pylon, probe, line }) =>
      servePipe(req, socket, head, t.id, caller, () => probe.stream(pylon.pylonId, ["sh", "-c", line])),
  };

  /**
   * GET /v1/threads/<thread>/seed?files=N,... as a WebSocket: the seed of a handoff (control/handoff.ts), on the exec
   * route's pipe. Only a thread a handoff started takes one, and only until one is applied, since a seed over a
   * session that has started would overwrite its work. The owner's asking wakes the pylon, as a message does, and is
   * refused until it runs.
   */
  function seedable(id: string, query: URLSearchParams, caller: TailnetNodeId) {
    if (stopping) throw new Refusal("unavailable", "the control plane is stopping");
    const files = query.get("files")?.split(",").map((given) => /^[1-9]\d{0,14}$/.test(given) ? Number(given) : 0) ?? [];
    const sizes = `files must be the size in bytes of each of the conversation's files, in its order and separated by commas, each from 1 to ${maxFileBytes}`;
    if (files.some((bytes) => bytes === 0 || bytes > maxFileBytes)) throw new Refusal("invalid", sizes);
    const t = thread(id);
    guard(t, { status: "active" });
    const worker = registry.threads.claudeWorker(t.id);
    const handoff = worker?.handoff;
    if (worker === undefined || handoff === undefined) throw new Refusal("conflict", `thread ${t.id} was not started by a handoff, so it takes no seed`);
    if (worker.state !== "seeding") throw new Refusal("conflict", `thread ${t.id} has its handoff's seed already, and a second would overwrite what its session did since`);
    if (seeding.has(t.id)) throw new Refusal("conflict", `another seed of thread ${t.id} runs in its pylon now. Hand off again once it has ended`);
    const known = harnessDefinitions ?? harnesses;
    const places = placesOf(handoff, known);
    if (files.length !== places.length) throw new Refusal("invalid", `${sizes}, and thread ${t.id}'s handoff has ${places.length}`);
    const { pylon, probe } = probeOf(t);
    execRoom(caller);
    registry.threads.recordActivity(t.id, { human: Date.now() });
    wake(pylon.node);
    if (runningNode(registry, pylon.pylonId, "work") === null) throw notRunning.owner(pylon.pylonId, t.owner);
    const branch = pylon.boot.repo.kind === "clone" ? pylon.boot.repo.checkout.branch : pylon.boot.repo.branch;
    const argv = applyArgv(handoff, branch, places.map((place, i) => ({ place, bytes: files[i]! })), known);
    return { t, pylon, probe, argv, record: (output: string) => recordSeed(registry, t.id, handoff, files, output, workerNames(worker.harness, known).label) };
  }

  const seedSpec: UpgradeSpec<ReturnType<typeof seedable>> = {
    name: "seed",
    route: seedRoute,
    policy: seedPolicy,
    prepare: seedable,
    async run(req, socket, head, caller, { t, pylon, probe, argv, record }) {
      seeding.add(t.id);
      try {
        await servePipe(req, socket, head, t.id, caller, async () => seedPipe(await probe.stream(pylon.pylonId, argv), (output) => {
          record(output);
          wake(pylon.node);
        }, (message) => log(`${pylon.pylonId}: ${message}`)));
      } catch (err) {
        // The probe refuses a pylon that stopped since its node last reported it running.
        if ((err as Partial<ProbeError>).code === "not-running") throw notRunning.owner(pylon.pylonId, t.owner);
        throw err;
      } finally {
        seeding.delete(t.id);
      }
    },
  };

  const specs: readonly UpgradeSpec<any>[] = [attachSpec, execSpec, seedSpec];

  /** Only a WebSocket to the attach, exec or seed route upgrades. Any other request is handled as one, Upgrade header or not. */
  const shouldUpgrade = (req: IncomingMessage) =>
    req.headers.upgrade?.toLowerCase() === "websocket" && specs.some((s) => s.route.test(pathOf(req.url) ?? ""));

  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const path = pathOf(req.url) ?? "";
    const spec = specs.find((s) => s.route.test(path))!;
    const { caller, identity, roles } = await admitted(req, spec.policy);
    const id = spec.route.exec(path)![1]!;
    enforce(spec.policy, { caller, identity, roles }, id);
    // CORS does not guard a WebSocket handshake, so without this a preview's page could open a terminal or exec from the
    // browser of anyone allowed.
    const foreign = foreignSite(req);
    if (foreign !== null) throw new Refusal("forbidden", `the ${spec.name} route does not answer pages from ${foreign}`);
    const prepared = spec.prepare(id, new URL(req.url ?? "/", "http://nexus").searchParams, caller);
    await spec.run(req, socket, head, caller, prepared);
  }

  return {
    upgraded,
    execs,
    attachable,
    shouldUpgrade,
    upgrade,
    async close(closeWaitMs: number) {
      stopping = true;
      for (const session of attached) session.end("stopping");
      // Each hang-up waits for its node's probe, and an upgrade still at admission for whois. A node that stopped
      // answering, or a whois that never returns, would hold the close forever.
      const ends = [...[...attached].map((session) => session.served), ...[...upgraded].map((socket) => new Promise((resolve) => socket.once("close", resolve)))];
      await Promise.race([Promise.all(ends), sleep(closeWaitMs, undefined, { ref: false })]);
      for (const socket of upgraded) socket.destroy();
    },
  };
}
