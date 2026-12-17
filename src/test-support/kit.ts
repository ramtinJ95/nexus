/**
 * Helpers any test may import: it loads nothing from src/control, so deploy, CLI and probe tests use it without
 * the registry. The registry's fixtures are in registry-kit.ts.
 */
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import fs, { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import { connect, createServer as createTcpServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { ImageManifest } from "../protocol/images.ts";
import type { ImageId, NodeName, PylonId } from "../foundation/ids.ts";
import type { NodeCapacity, NodeObservation, PylonObservation } from "../protocol/observations.ts";

/** Whether `tar` is GNU tar, which artifact archives need for byte-stable output. */
export const gnuTar = spawnSync("tar", ["--version"], { encoding: "utf8" }).stdout?.includes("GNU tar") === true;

/** The processes whose HOME is `home`, such as a bridge or an outbox sender a test started detached. Linux only. */
export function runningUnder(home: string): string[] {
  if (process.platform !== "linux") return [];
  return readdirSync("/proc").filter((pid) => /^\d+$/.test(pid) && (() => {
    try { return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`HOME=${home}`); } catch { return false; }
  })());
}

/** Waits for the check. The deadline only ends a hang: a loaded suite can take seconds over what takes milliseconds alone. */
export async function until(what: string, check: () => boolean | Promise<boolean>, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Reads whether the promise has settled, after the turns of the event loop it would need to. */
export function watch(promise: Promise<unknown>): () => Promise<boolean> {
  let settled = false;
  void promise.then(() => { settled = true; });
  return async () => { await new Promise((resolve) => setImmediate(resolve)); return settled; };
}

/**
 * A loopback port nothing listened on a moment ago. Nothing holds it once this returns, so a parallel test can take it
 * before the caller listens there. Listen on port 0 instead where the code allows it, and take a port nothing may
 * answer on from `deadPort`.
 */
export async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Listens on a port of 127.0.0.1 the system picks, until `t` ends, and answers the port. */
export async function listening(t: TestContext, server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return (server.address() as { port: number }).port;
}

/**
 * A port on 127.0.0.1 that refuses each connection until `t` ends. It is the local end of a connection this process
 * holds open, which has no listener. On Linux it is bound without SO_REUSEADDR, so a listen there fails with
 * EADDRINUSE. macOS lets a listener that names the port take it anyway. Other connections may share the port, since
 * none of them listens. It holds nothing on ::1.
 */
export async function deadPort(t: Pick<TestContext, "after">): Promise<number> {
  const anchor = createTcpServer((socket) => socket.on("error", () => {})).listen(0, "127.0.0.1");
  await once(anchor, "listening");
  const holder = connect((anchor.address() as { port: number }).port, "127.0.0.1").on("error", () => {});
  t.after(() => { holder.destroy(); return new Promise((resolve) => anchor.close(resolve)); });
  await once(holder, "connect");
  return holder.localPort!;
}

/** The directories `tempDir` made with no test to own them, removed as the process exits. */
const unowned = new Set<string>();
process.on("exit", () => { for (const dir of unowned) rmSync(dir, { recursive: true, force: true }); });

/**
 * A new directory under the system's temporary one, removed with all it holds once `t` ends. Without `t`, it goes as
 * the process exits. node:test runs a file's top-level after hooks each time the tests it holds so far end, which a
 * top-level await between tests makes come before the file's last test.
 */
export async function tempDir(prefix: string, t?: Pick<TestContext, "after">): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  if (t === undefined) unowned.add(dir);
  else t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Each file under `root`, with its bytes, mode, owner and modification time. */
export async function snapshot(root: string): Promise<Record<string, string>> {
  const entries = await Promise.all((await readdir(root, { recursive: true })).map(async (name) => {
    const s = await stat(join(root, name));
    return s.isDirectory() ? [] : [[name, `${(await readFile(join(root, name))).toString("base64")} ${(s.mode & 0o777).toString(8)} ${s.uid}:${s.gid} ${s.mtimeMs}`]];
  }));
  return Object.fromEntries(entries.flat());
}

/** An image manifest whose pins pass `pinsSchema`, so POST /v1/images takes it. */
export function testImage(over: Partial<ImageManifest> = {}): ImageManifest {
  return {
    id: "img-0123456789ab" as ImageId, gondolinBuildId: "b1", builtOn: "rj-firebat" as NodeName, builtAt: "2027-01-01T00:00:00Z", sha256: "a".repeat(64),
    pins: {
      debianDigest: `sha256:${"d".repeat(64)}`, node: "24.22.1", nodeSha256: "e".repeat(64), claudeCode: "c", pi: "p", piEnv: "e",
      piEnvSha256: "f".repeat(64), gondolin: "0.13.0", alpineKernel: "k", dotfilesCommon: "f", gh: "2.103.2", ghSha256: "a".repeat(64),
      neovim: "0.12.6", neovimSha256: "b".repeat(64),
    },
    ...over,
  };
}

/** A node's capacity with nothing committed. */
export function testCapacity(over: Partial<NodeCapacity> = {}): NodeCapacity {
  return { cpus: 16, committedCpus: 0, memoryGiB: 64, committedMemoryGiB: 0, diskFreeGiB: 100, committedDiskGiB: 0, ...over };
}

type RunningPylon = Extract<PylonObservation, { phase: "running" }>;
type StoppedPylon = Extract<PylonObservation, { phase: "stopped" }>;

/** A pylon running img-000000000000 since before any turn a test stamps, with nothing read from it yet. */
export const defaultBootedAt = "1970-01-01T00:00:00Z";
export function runningPylon(pylonId: PylonId, over: Partial<Omit<RunningPylon, "pylonId" | "phase">> = {}): RunningPylon {
  return {
    pylonId, phase: "running", liveHash: null, bootedAt: defaultBootedAt, bootedFrom: { image: "img-000000000000" as ImageId, checkpoint: null },
    services: [], listening: [], previews: [], sessions: [], git: null, declaredOutputs: [], attachedClients: 0, ...over,
  };
}

export function stoppedPylon(pylonId: PylonId, over: Partial<Omit<StoppedPylon, "pylonId" | "phase">> = {}): StoppedPylon {
  return { pylonId, phase: "stopped", checkpoint: null, sessions: [], ...over };
}

/** A snapshot of `node` read now, by a probe that grants nothing and routes no preview. */
export function testObservation(node: NodeName, over: Partial<NodeObservation> = {}): NodeObservation {
  return {
    node, observedAt: new Date().toISOString(), probeBootId: "b", events: [], capacity: testCapacity(), artifacts: [], jobs: [], pylons: [],
    grants: { secrets: [], gitSsh: false }, previewRoutes: [], heldSecrets: [], ownerGrants: true, initialLaunch: true, importedHistory: true, ...over,
  };
}

interface CallOptions {
  host: string;
  port: number;
  method: string;
  path: string;
  /** Sent as is when a string, else as JSON. */
  body?: unknown;
  /** Overrides any header, so a test can pose as a browser page. */
  headers?: Record<string, string>;
}

/** Sends a request as the dashboard and CLI do, and reads the reply as text. */
export function callText({ host, port, method, path, body, headers = {} }: CallOptions): Promise<{ status: number; headers: IncomingHttpHeaders; text: string }> {
  const payload = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request({
      // The servers under test share this event loop, so a pooled socket could be reused after its keep-alive expired.
      host, port, method, path, agent: false,
      // As fetch and the CLI do. Node frames a DELETE's body only with an explicit length.
      headers: { host: `${host}:${port}`, ...(method === "GET" ? {} : { "content-type": "application/json" }), ...(payload === undefined ? {} : { "content-length": String(Buffer.byteLength(payload)) }), ...headers },
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, text }));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

/** `callText`, with the reply parsed as JSON. An empty reply reads as null. */
export async function call(options: CallOptions): Promise<{ status: number; body: any }> {
  const { status, text } = await callText(options);
  return { status, body: text === "" ? null : JSON.parse(text) };
}

/** Guest scripts that find the core by its socket read the kernel's table of Unix sockets. */
export const unixSockets = process.platform === "linux" || "reads /proc/net/unix";

/**
 * A home whose Herdr Core is a real Unix socket, as the guest's guard finds one: its state folder's core.lock names
 * the socket, and the guard sees it while something listens there. `listen` starts the core or its holder, `close`
 * ends it, as a crash does. `env` runs a guest script as a user of that home.
 */
export async function coreHome(t: Pick<TestContext, "after">): Promise<{ home: string; socket: string; env: NodeJS.ProcessEnv; listen(what: "core" | "holder"): Promise<void>; close(what: "core" | "holder"): Promise<void> }> {
  const home = await tempDir("nexus-core-home-", t);
  const state = join(home, ".local/state/herdr-core/default");
  await mkdir(state, { recursive: true });
  const socket = { core: join(home, "default.sock"), holder: join(home, "default.holder.0a1b2c3d.sock") };
  await writeFile(join(state, "core.lock"), socket.core);
  const servers = new Map<string, Server>();
  const close = async (what: "core" | "holder") => {
    const server = servers.get(what);
    servers.delete(what);
    if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  };
  t.after(async () => { await close("core"); await close("holder"); });
  const { XDG_STATE_HOME: _state, HC_SESSION: _session, ...inherited } = process.env;
  return {
    home,
    socket: socket.core,
    env: { ...inherited, HOME: home },
    async listen(what) {
      const server = createTcpServer();
      server.listen(socket[what]);
      await once(server, "listening");
      servers.set(what, server);
    },
    close,
  };
}

/**
 * A file that starts with a qcow2 header of `gib` GiB of virtual size, naming `backing` as its backing file when given,
 * which is all shareDisk reads.
 */
export async function qcow2Header(path: string, gib: number, backing?: string): Promise<void> {
  const header = Buffer.alloc(64);
  header.write("QFI\xfb", 0, "latin1");
  header.writeBigUInt64BE(BigInt(gib) << 30n, 24);
  if (backing === undefined) return writeFile(path, header);
  header.writeBigUInt64BE(64n, 8);
  header.writeUInt32BE(Buffer.byteLength(backing), 16);
  await writeFile(path, Buffer.concat([header, Buffer.from(backing)]));
}

/** Makes every hard link fail with `code` while `work` runs, as linking across two filesystems does. */
export async function linksFail<T>(code: string, work: () => Promise<T>): Promise<T> {
  const original = fs.link;
  fs.link = async () => {
    throw Object.assign(new Error(`${code}: link refused`), { code });
  };
  syncBuiltinESMExports();
  try {
    return await work();
  } finally {
    fs.link = original;
    syncBuiltinESMExports();
  }
}
