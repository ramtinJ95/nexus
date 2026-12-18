/** The API wired as the control plane wires it, over a fake harness and probe, for the API, dashboard and CLI suites. */
import type { BootInputs } from "../protocol/spawn.ts";
import { workerAt } from "./registry-kit.ts";
import type { DeploymentOptions } from "../control/api/release-routes.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { readdirSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { checkoutDir, claudeHook, claudeProjects } from "../../images/pylon/nexus-contract.ts";
import { request } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { WebSocket } from "ws";
import type { ApiAuthOptions, ApiFeatureOptions, ApiListenOptions, ApiServicesOptions } from "../control/api/server.ts";
import { composeControlPlane, type ComposedApiOptions } from "../control/compose.ts";
import { loginStore } from "../control/logins.ts";
import { setupStore } from "../control/setups.ts";
import type { Features } from "../control/features.ts";
import type { AttachTiming } from "../control/attach.ts";
import type { ReviewLoop } from "../control/review.ts";
import { readEvents, type EventReader } from "./event-reader.ts";
import { maxStreamsPerCaller } from "../control/api/sse.ts";
import { fakeHarness } from "./fake-harness.ts";
import { openRegistry, type Registry } from "../control/registry.ts";
import type { JoinedNode } from "../control/node-store.ts";
import type { Thread } from "../contract/threads.ts";
import type { ApiRoute } from "../contract/route.ts";
import type { ImageRollout } from "../control/image-rollout.ts";
import type { UsageBackfillJob } from "../control/usage-backfill.ts";
import type { ProjectMirror } from "../control/templates.ts";
import { processStream } from "../backends/process-stream.ts";
import { tokenDigest } from "../protocol/deploy.ts";
import { tailnet, type WhoisAnswer } from "./people.ts";
import { peopleOf, solo } from "../control/people.ts";
import { installPolicy } from "../control/install-policy.ts";
import { call as callJson, runningPylon, tempDir, testCapacity, testImage, testObservation } from "./kit.ts";
import type { ImageId, NodeName, Person, PylonId, TailnetNodeId, ThreadId } from "../foundation/ids.ts";
import { parseWhois, type TailnetCaller } from "../node-base/tailscaled.ts";
import type { NodeObservation, ServiceFact } from "../protocol/observations.ts";
import type { CommandResult, PylonCommand } from "../protocol/commands.ts";
import type { ByteStream } from "../protocol/streams.ts";
import type { NodeHealth } from "../protocol/client.ts";
import type { BundleManifest } from "../protocol/images.ts";
import { releasePins } from "../image/recipe.ts";
import type { ClaudeModelPolicy } from "../protocol/models.ts";
import type { RolesLayer } from "../protocol/roles.ts";

/** The denied models of an install whose claudeManagedSettingsFile denies Fable, as the operator's does. */
export const operatorModels: ClaudeModelPolicy = { file: "/etc/nexus/claude-managed-settings.json", deniedModels: ["fable"] };

export const node = "rj-firebat" as NodeName;
export const laptop = "nLAPTOP" as TailnetNodeId;
/** An allowed person's device that is not a deployer. */
export const phone = "nPHONE" as TailnetNodeId;
/** Two allowed people, each on their own device, whose whois answers people.ts holds. */
export const alice = tailnet.alice.Node.StableID;
export const bob = tailnet.bob.Node.StableID;
/** The two people's logins, and a shared install's people: alice its admin and bob an engineer. */
export const aliceLogin = tailnet.alice.UserProfile!.LoginName as Person;
export const bobLogin = tailnet.bob.UserProfile!.LoginName as Person;
export const twoPeople = peopleOf({ [aliceLogin]: "admin", [bobLogin]: "engineer" });
/** What the API's whois keeps of a whois answer: the device's ID and the identity tailscaled gives it. */
export const callerOfAnswer = (a: WhoisAnswer): TailnetCaller => ({ id: a.Node.StableID, ...parseWhois(a).identity });
/** The whois answer tailscaled would give for each caller people.ts knows, user fields and tags included. */
const answers = new Map<TailnetNodeId, WhoisAnswer>(Object.values(tailnet).map((a) => [a.Node.StableID, a]));
/** What the API's whois keeps of `id`'s answer. A device people.ts does not know answers with no user and no tags. */
const callerOf = (id: TailnetNodeId): TailnetCaller => {
  const { identity } = parseWhois(answers.get(id) ?? { Node: { StableID: id } });
  return { id, ...identity };
};
/** The step a refusal names that lets a person's device `caller` do `what`. */
export const admitStep = (caller: TailnetNodeId, what: string) => `. If it is your own device, run this on the control plane's machine, in its nexus checkout after git pull, to let it ${what}: sudo deploy/install.sh --admit ${caller}`;
export const project = {
  id: "acme", repoUrl: "git@example.com:acme.git", defaultBranch: "main", defaultNode: node,
  resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 }, allowedHosts: ["registry.npmjs.org"],
  secrets: [{ name: "STRIPE_KEY", hosts: ["api.stripe.com"] }], logins: ["chatgpt"], preSetup: null,
};
/** A shared install takes HTTPS git URLs only. */
export const sharedProject = { ...project, repoUrl: "https://example.com/acme.git" };
export const sharedDotfiles = { repo: "https://github.com/ramtin/dotfiles.git", ref: "main" };
export const image = testImage();

export const dotfiles = { repo: "git@github.com:ramtin/dotfiles.git", ref: "main" };

export const dir = await tempDir("nexus-api-");

export const claudeSession = "11111111-2222-4333-8444-555555555501";
/** The lines of a real Claude Code 2.1.308 transcript, each with its newline. */
export const fixture = (await readFile(new URL("../fixtures/claude-transcript.jsonl", import.meta.url), "utf8")).split("\n").filter((line) => line !== "").map((line) => `${line}\n`);

/** Every API option but the services the kit builds, which a test asks for by flag or factory. */
export type TestApiOptions = Partial<ApiListenOptions> & Omit<Partial<ApiAuthOptions>, "deployment"> & Omit<Partial<ApiServicesOptions>, "log" | "dotfiles"> & Partial<Pick<ApiFeatureOptions, "prWatchEnabled" | "config">> & Partial<Pick<Features, "reviews" | "cleanup" | "doctor">> & {
  /** null leaves deployments off. */
  deployment?: DeploymentOptions | null;
  /** control.json's roles, which the registry holds. */
  controlRoles?: RolesLayer;
  images?(registry: Registry): ImageRollout;
  usageBackfill?(registry: Registry): UsageBackfillJob;
  /** Each turns on the queue, which brings the pipeline with it, as in production. */
  queue?: boolean;
  /** control.json's harness definitions, which each start's boot carries. */
  harnesses?: BootInputs["harnesses"];
  pipeline?: boolean;
  /** Defaults to `pipeline`. */
  planning?: boolean;
  /** null is a control.json that names no dotfiles repository. */
  dotfiles?: typeof dotfiles | null;
  gitIdentity?: { name: string; email: string };
  /** The registry's clock. */
  clock?: () => number;
  /** Clock for the per-connection caller whois cache, kept separate from the registry clock. */
  callerClock?: () => number;
  /** The registry file to open, as a restart of the control plane opens the one it ran on. */
  db?: string;
  /** The text of control.json's guideFile, which takes the built-in "Review before a pull request" section's place. */
  guide?: string | undefined;
};

export async function testApi(t: Pick<import("node:test").TestContext, "after">, options: TestApiOptions = {}) {
  const { deployment, controlRoles, images: imagesOf, usageBackfill: backfillOf, queue: queued, pipeline: piped, planning: planned = piped, dotfiles: dots, gitIdentity, reviews = null, cleanup = null, doctor = null, clock, callerClock, db = join(dir, `${randomUUID()}.db`), guide, harnesses, ...apiOptions } = options;
  const people = apiOptions.people ?? solo;
  const policy = installPolicy(people);
  const registry = openRegistry(db, clock, undefined, controlRoles, harnesses, policy);
  const images = imagesOf?.(registry);
  const backfill = backfillOf?.(registry);
  registry.nodes.upsertNode({ name: node, tailnetHost: "rj-firebat.tail.ts.net", tailnetNodeId: "nFIREBAT" as TailnetNodeId });
  // A shared install starts a pylon only on a node whose probe said it keeps owner grants apart, as this release's does.
  if (apiOptions.people?.shared === true) registry.threads.ingested(testObservation(node, { artifacts: [image.id], grants: { secrets: ["STRIPE_KEY", "NEXUS_CHATGPT_TOKEN"], gitSsh: true } }), []);
  let caller: TailnetNodeId | null = laptop;
  let requests = 0;
  /** Every whois waits for it, so a test can hold a request at admission, and tells `asked` it got there. */
  let admitted = Promise.resolve();
  let asked = () => {};
  const woken: NodeName[] = [];
  /** What the control plane logged. */
  const logged: string[] = [];
  /** What `POST /v1/join` recorded, and the MagicDNS name whois gives each caller that joins. */
  const joined: JoinedNode[] = [];
  const hosts = new Map<TailnetNodeId, string>();
  const fake = fakeHarness({ onParked: (id, parked) => registry.threads.recordParked(id as ThreadId, parked) });
  const { calls } = fake;
  // A test that brings its own harness, such as the real one, has the API and the thread services share it.
  const harness = apiOptions.harness ?? fake.harness;
  const commands: [PylonId, PylonCommand][] = [];
  /** What the node's probe answers a guest command with. Tests replace it. */
  let answer = async (command: PylonCommand): Promise<CommandResult> => {
    if (command.kind === "link-port") return { kind: "link-port", service: `port-${command.port}` };
    if (command.kind === "unlink-port") return { kind: "unlink-port", refused: null };
    if (command.kind === "open-session") return { kind: "open-session", terminal: "t1" };
    if (command.kind === "close-session") return { kind: "close-session", outcome: "closed" };
    if (command.kind === "drop-failed-session") return { kind: "drop-failed-session", dropped: true };
    if (command.kind === "exec") return { kind: "exec", exitCode: 0, output: "", truncated: false };
    throw new Error(`unexpected ${command.kind} command`);
  };
  const streams: [PylonId, readonly string[]][] = [];
  /** What the node's probe opens a pipe to. Tests replace it. */
  let pipe = async (argv: readonly string[]): Promise<ByteStream> => { throw new Error(`unexpected stream ${argv[0]}`); };
  let health = async (): Promise<NodeHealth> => { throw new Error("unexpected node health read"); };
  /** What a project's remote answers a setup read with. Tests replace it. */
  let read: ProjectMirror["setupInputs"] = () => Promise.reject(new Error("this test has no remote"));
  const reads: Parameters<ProjectMirror["setupInputs"]>[1][] = [];
  const wake = (n: NodeName) => { woken.push(n); };
  const mirror: ProjectMirror = { setupInputs(p, ref) { reads.push(ref); return read(p, ref); } };
  /** Each pylon's own secret values the node's probe was handed, in order. */
  const pylonSecrets: [PylonId, string, string][] = [];
  /** Each bundle a start put on the node's probe, in order. Tests replace the put. */
  const bundles: { manifest: BundleManifest; archive: Buffer }[] = [];
  let putBundle = async (manifest: BundleManifest, archive: Buffer) => { bundles.push({ manifest, archive }); };
  /** Each pylon whose values the node's probe was told to forget, in order. Tests replace the drop. */
  const droppedSecrets: PylonId[] = [];
  let dropPylonSecrets = async (pylonId: PylonId) => { droppedSecrets.push(pylonId); };
  /** What else the node's probe does with each value it is handed, such as hold it as a real probe does. Tests replace it. */
  let heldPylonSecret = async (_pylonId: PylonId, _name: string, _value: string) => {};
  const probes = new Map([[node, {
    putPylonSecret: async (pylonId: PylonId, name: string, value: string) => { pylonSecrets.push([pylonId, name, value]); await heldPylonSecret(pylonId, name, value); },
    putBundle: (manifest: BundleManifest, archive: Buffer) => putBundle(manifest, archive),
    dropPylonSecrets: (pylonId: PylonId) => dropPylonSecrets(pylonId),
    command: (pylonId: PylonId, command: PylonCommand) => { commands.push([pylonId, command]); return answer(command); },
    stream: (pylonId: PylonId, argv: readonly string[]) => { streams.push([pylonId, argv]); return pipe(argv); },
    health: () => health(),
  }]]);
  const log = (message: string) => { logged.push(message); };
  /**
   * Each person's logins, in a directory of this API's own. On a shared install every person is signed in to Claude and
   * GitHub, so their starts boot, unless the test brings its own store.
   */
  const logins = apiOptions.logins ?? loginStore(join(dir, randomUUID()));
  if (apiOptions.people?.shared === true && apiOptions.logins === undefined) {
    for (const person of apiOptions.people.roles.keys()) {
      await logins.set(person, { kind: "claude", token: `sk-ant-oat01-${person}-made-up` });
      await logins.set(person, { kind: "github", token: `ghp_${person}MadeUp`, identity: { name: person, email: person } });
    }
  }
  const setups = apiOptions.setups ?? setupStore(join(dir, randomUUID()));
  const {
    registry: _r, people: _p, logins: _l, setups: _s, harness: _h, workers: _w2, startThread: _st, wake: _w, gate, nexusAgentOff, probes: apiProbes,
    host, port: _port, hostnames, https, streamStallMs, streamTimers, attachTiming, closeWaitMs, callerTtlMs,
    whois, allowed, joins, chatgpt, antigravity, codex, githubLogins, githubIdentity,
    previewPorts, health: healthOverride, loop, woken: wokenOverride,
    prWatchEnabled, config,
  } = apiOptions;
  const composed = await composeControlPlane({
    registry,
    probes,
    workerProbes: apiProbes ?? probes,
    people,
    policy,
    logins,
    setups,
    harness,
    wake,
    mirror,
    log,
    ...gate === undefined ? {} : { gate },
    dotfiles: dots === null ? undefined : dots ?? (people.shared ? sharedDotfiles : dotfiles),
    gitIdentity,
    guide,
    models: operatorModels,
    nexusAgentOff,
    queue: queued === true || piped === true,
    planning: planned === true,
  });
  const owners = composed.owners ?? undefined;
  const { startThread, queue, pipeline, planning: plans } = composed.threads.api;
  const pins = await releasePins();
  /** The options of an API on `port`, so a restart serves the same registry and services. */
  const optionsAt = (port: number): ComposedApiOptions => ({
    listen: {
      host: host ?? "127.0.0.1",
      port,
      hostnames: hostnames ?? new Set(["127.0.0.1"]),
      ...https === undefined ? {} : { https },
      ...streamStallMs === undefined ? {} : { streamStallMs },
      ...streamTimers === undefined ? {} : { streamTimers },
      ...attachTiming === undefined ? {} : { attachTiming },
      ...closeWaitMs === undefined ? {} : { closeWaitMs },
      ...callerClock === undefined ? {} : { clock: callerClock },
      // callAs switches who calls on a connection already open, which no real machine can, so whois is asked for every
      // request unless a test keeps its answers, and `requests` counts each.
      callerTtlMs: callerTtlMs ?? 0,
    },
    auth: {
      // Every loopback caller is whoever the test says. Tests never ask tailscaled.
      whois: whois ?? (async () => {
        requests++;
        asked();
        await admitted;
        return caller === null ? null : callerOf(caller);
      }),
      // infra-testbench is allowed as a node in control.json's callers would be, so a test can show the API still tells it from a person.
      allowed: allowed ?? new Set([laptop, phone, alice, bob, "nFIREBAT" as TailnetNodeId, "nTESTBENCH" as TailnetNodeId]),
      joins: joins ?? { configured: new Set(["nFIREBAT", "nBENCH"] as TailnetNodeId[]), whois: async () => caller === null ? null : { ...callerOf(caller), host: hosts.get(caller) ?? "unnamed.tail.ts.net" }, joined: (n) => { joined.push(n); } },
      // The control plane runs on rj-firebat and deploys nothing unless a test says so.
      ...(deployment === null ? {} : { deployment: deployment ?? { self: "nFIREBAT" as TailnetNodeId, deployers: new Set(), keys: {} } }),
      // GitHub's account for a token, as GET /user names it, without asking GitHub.
      githubIdentity: githubIdentity ?? (async (token) => ({ name: `Owner of ${token.slice(0, 8)}`, email: `${token.length}+${token.slice(0, 8).toLowerCase()}@users.noreply.github.com` })),
      ...chatgpt === undefined ? {} : { chatgpt },
      ...antigravity === undefined ? {} : { antigravity },
      ...codex === undefined ? {} : { codex },
      ...githubLogins === undefined ? {} : { githubLogins },
    },
    services: {
      health: healthOverride ?? (() => null),
      loop: loop ?? (() => ({ overMs: 0, p99Ms: 0, maxMs: 0, busy: 0 })),
      previewPorts: previewPorts ?? { first: 10200, last: 10299 },
      ...wokenOverride === undefined ? {} : { woken: wokenOverride },
      ...apiProbes === undefined ? {} : { probes: apiProbes },
    },
    features: {
      reviews, cleanup, doctor, images: images ?? null, usageBackfill: backfill ?? null,
      ...prWatchEnabled === undefined ? {} : { prWatchEnabled },
      config: config ?? { pins: { release: pins, overrides: {} }, harnessModel: "gpt-6-astra" },
    },
  });
  let api = await composed.startApi(optionsAt(0));
  t.after(async () => {
    await api.close();
    await composed.close();
    await images?.close();
    await backfill?.close();
    registry.close();
  });
  /** Sends JSON as the dashboard and CLI do. `headers` overrides any header, so tests can pose as a browser page. */
  function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
    return callJson({ host: "127.0.0.1", port: api.port, method, path, body, headers });
  }
  /** A GET whose body is kept as bytes, as sent, with the reply's headers. */
  function raw(path: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: import("node:http").IncomingHttpHeaders; body: Buffer }> {
    return new Promise((resolve, reject) => {
      request({ host: "127.0.0.1", port: api.port, method: "GET", path, agent: false, headers: { host: `127.0.0.1:${api.port}`, ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      }).on("error", reject).end();
    });
  }
  return {
    registry, images, queue, pipeline, plans, call, raw, woken, logged, pylonSecrets, bundles, putBundle(put: typeof putBundle) { putBundle = put; }, db, droppedSecrets, dropPylonSecrets(drop: typeof dropPylonSecrets) { dropPylonSecrets = drop; }, holdPylonSecrets(hold: typeof heldPylonSecret) { heldPylonSecret = hold; }, logins, setups, owners, joined, hosts, calls, commands, streams, reads, fake, startThread,
    get api() { return api; }, get port() { return api.port; }, get httpsPort() { return api.httpsPort; }, close: () => api.close(),
    /** How many times the API asked whois: for every request, unless the test set a `callerTtlMs`. */
    requests: () => requests,
    callAs(id: TailnetNodeId | null) { caller = id; },
    nodeHealth(next: typeof health) { health = next; },
    /** Holds each whois from now on until `release`. `asked` settles once one is held. */
    holdWhois() {
      const held = Promise.withResolvers<void>();
      const waiting = Promise.withResolvers<void>();
      admitted = held.promise;
      asked = waiting.resolve;
      return {
        asked: waiting.promise,
        release() {
          admitted = Promise.resolve();
          asked = () => {};
          held.resolve();
        },
      };
    },
    probeAnswers(next: typeof answer) { answer = next; },
    probePipes(next: typeof pipe) { pipe = next; },
    remoteReads(next: typeof read) { read = next; },
    events: (path: string, headers?: Record<string, string>) => readEvents(api.port, path, headers),
    /** Stops the control plane, which drops every connection, and returns a function that starts it again on its port. */
    async stop() {
      const { port } = api;
      await api.close();
      return async () => { api = await composed.startApi(optionsAt(port)); };
    },
  };
}

/** A shared install of alice and bob whose whois names whoever `as` was last given, alice at first. */
export async function sharedApi(t: Parameters<typeof testApi>[0], options: TestApiOptions = {}) {
  let caller = callerOfAnswer(tailnet.alice);
  const s = await testApi(t, { people: twoPeople, allowed: new Set(), whois: async () => caller, ...options });
  return { ...s, as(a: WhoisAnswer | TailnetCaller) { caller = "Node" in a ? callerOfAnswer(a) : a; } };
}

/** Adds the project and the kit's image, and makes that image the current one. */
export async function seedApi(s: Pick<Awaited<ReturnType<typeof testApi>>, "call" | "registry">, added: unknown = project): Promise<void> {
  assert.equal((await s.call("POST", "/v1/projects", added)).status, 201);
  assert.equal((await s.call("POST", "/v1/images", image)).status, 201);
  s.registry.images.setCurrentImage(image.id as ImageId);
}

export async function withThread(t: import("node:test").TestContext, options: { gitIdentity?: { name: string; email: string }; deployment?: DeploymentOptions; reviews?: ReviewLoop; project?: typeof project; dotfiles?: typeof dotfiles | null; streamStallMs?: number; attachTiming?: AttachTiming; closeWaitMs?: number; clock?: () => number; harnesses?: BootInputs["harnesses"] } = {}) {
  const s = await testApi(t, options);
  await seedApi(s, options.project ?? project);
  const started = await s.call("POST", "/v1/threads", { project: "acme", title: "Fix checkout" });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  return { ...s, thread: started.body as Thread };
}

/** Puts a node online with this capacity and grants, holding the current image unless told otherwise. */
export function observeNode(s: Awaited<ReturnType<typeof testApi>>, name: string, memory: { total: number; committed: number }, over: Partial<NodeObservation> = {}) {
  const at = name as NodeName;
  s.registry.nodes.upsertNode({ name: at, tailnetHost: `${name}.tail.ts.net`, tailnetNodeId: `n${name.toUpperCase()}` as TailnetNodeId });
  const capacity = testCapacity({ committedCpus: 4, memoryGiB: memory.total, committedMemoryGiB: memory.committed, diskFreeGiB: 200, committedDiskGiB: 60 });
  s.registry.threads.apply({ record: "node", node: at, state: "online", capacity });
  s.registry.threads.ingested(testObservation(at, {
    observedAt: "2027-01-01T00:01:00Z", capacity, artifacts: [image.id], grants: { secrets: ["STRIPE_KEY", "NEXUS_CHATGPT_TOKEN", "NEXUS_CHATGPT_CODEX_TOKEN"], gitSsh: true }, ...over,
  }), []);
}

export async function withImage(t: import("node:test").TestContext) {
  const s = await testApi(t);
  await seedApi(s);
  return s;
}

/** Reports the node online with the thread's pylon running these services and listening on these ports. */
export function observeRunning(s: Awaited<ReturnType<typeof withThread>>, facts: { services?: ServiceFact[]; listening?: { port: number }[] | null }) {
  s.registry.threads.apply({ record: "node", node, state: "online", capacity: testCapacity() });
  const running = runningPylon(s.thread.pylonId, {
    liveHash: s.registry.threads.pylon(s.thread.pylonId)!.liveHash, bootedFrom: { image: image.id, checkpoint: null },
    services: facts.services ?? [], listening: facts.listening === undefined ? [] : facts.listening,
  });
  s.registry.threads.ingested(testObservation(node, { pylons: [running] }), []);
}

export const git = promisify(execFile);

/** A checkout on this machine whose first commit is refs/nexus/base, which the probe's pipes read in place of the pylon's. */
export async function localCheckout(t: import("node:test").TestContext, s: { probePipes(next: (argv: readonly string[]) => Promise<ByteStream>): void }) {
  const repo = await tempDir("nexus-api-checkout-", t);
  const run = (...args: string[]) => git("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  await mkdir(join(repo, "src"));
  await writeFile(join(repo, "src", "app.ts"), "export const a = 1;\n");
  await run("init", "-q");
  await run("add", "-A");
  await run("commit", "-q", "-m", "first");
  await run("update-ref", "refs/nexus/base", "HEAD");
  const base = (await run("rev-parse", "HEAD")).stdout.trim();
  s.probePipes(async (argv) => processStream(argv[0]!, argv.slice(1).map((arg) => arg === checkoutDir ? repo : arg), () => {}));
  return { repo, run, base };
}

export const pngBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("IHDR pixels")]);

/**
 * Asks for a terminal as the CLI does, with no Origin unless `headers` gives one. Resolves with the open socket and
 * what it receives, or with the HTTP refusal.
 */
export function attachTo(port: number, path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any } | ReturnType<typeof attached>> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers, perMessageDeflate: false });
    ws.on("unexpected-response", (_req, res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { text += chunk; });
      res.on("end", () => {
        resolve({ status: res.statusCode!, body: JSON.parse(text) });
        ws.terminate();
      });
    });
    ws.on("error", () => undefined);
    ws.once("open", () => resolve(attached(ws)));
    ws.once("error", reject);
  });
}

export function attached(ws: WebSocket) {
  const received: unknown[] = [];
  ws.on("message", (data, binary) => { received.push(binary ? Buffer.from(data as Buffer).toString() : JSON.parse(data.toString())); });
  return { ws, received, closed: once(ws, "close").then(([code]) => code as number) };
}

export const attachPathOf = (thread: string, query = "cols=100&rows=30") => `/v1/threads/${thread}/attach?${query}`;

/**
 * Opens `count` streams at `path` as each of `callers` in turn, each caller's share by default, since no caller holds
 * more. Each caller's are open before the next caller's are asked for, and the laptop calls after.
 */
export async function streamsAs(s: { callAs(id: TailnetNodeId): void; events(path: string): EventReader }, callers: readonly TailnetNodeId[], path: string, count = maxStreamsPerCaller): Promise<EventReader[]> {
  const opened: EventReader[] = [];
  for (const caller of callers) {
    s.callAs(caller);
    const batch = Array.from({ length: count }, () => s.events(path));
    for (const stream of batch) assert.equal((await stream.response).statusCode, 200, `${caller}'s streams open`);
    opened.push(...batch);
  }
  s.callAs(laptop);
  return opened;
}

export const deployCommit = "a".repeat(40);
export const deployToken = "test-root-token";
export const deployment: DeploymentOptions = {
  self: "nFIREBAT" as TailnetNodeId,
  deployers: new Set([laptop, "nFIREBAT" as TailnetNodeId]),
  keys: { nFIREBAT: tokenDigest(deployToken) },
  resolveMain: async () => deployCommit,
};
export const reporterHeaders = { authorization: `Bearer ${deployToken}` };

/**
 * A Claude worker thread whose launch opened the fixture's session, with its pylon running. The probe runs each pipe
 * here, against a folder in place of the pylon's ~/.claude/projects, where `transcript` is the session's file.
 */
export async function withClaude(t: import("node:test").TestContext) {
  const s = await withThread(t);
  const started = await s.call("POST", "/v1/threads", { project: "acme", title: "Claude worker", claude: "fix it" });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const thread = started.body as Thread;
  workerAt(s.registry, thread.id, "started", { session: claudeSession });
  const projects = await tempDir("nexus-claude-projects-", t);
  await mkdir(join(projects, "-home-user-workspace-repo"));
  // The asks the pylon's hook reports waiting, which a test sets.
  const pylon = { asks: [] as unknown[] };
  s.probePipes(async (argv) => argv[0] === claudeHook
    ? processStream("sh", ["-c", 'printf "%s\n" "$0"', JSON.stringify(pylon.asks)], () => {})
    : processStream(argv[0]!, argv.slice(1).map((arg) => arg === claudeProjects ? projects : arg), () => {}));
  const c = { ...s, thread };
  observeRunning(c, {});
  return { ...c, pylon, transcript: join(projects, "-home-user-workspace-repo", `${claudeSession}.jsonl`) };
}

export const sent = (outcome: "sent" | "queued", resumed = false): CommandResult => ({ kind: "send-worker", outcome, terminal: "t1", resumed });

export interface ContractDiscovery {
  api: ApiRoute[];
  routeTables: Map<string, Record<string, ApiRoute>>;
  regexExports: Map<string, RegExp>;
}

/** Discovers every ApiRoute table and *Route RegExp exported from src/contract/*.ts. */
export async function discoverContractRoutes(): Promise<ContractDiscovery> {
  const files = readdirSync(new URL("../contract/", import.meta.url)).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).sort();
  const api: ApiRoute[] = [];
  const routeTables = new Map<string, Record<string, ApiRoute>>();
  const regexExports = new Map<string, RegExp>();
  for (const file of files) {
    const mod = await import(new URL(`../contract/${file}`, import.meta.url).href) as Record<string, unknown>;
    for (const [exp, val] of Object.entries(mod)) {
      if (val instanceof RegExp && /Route$/.test(exp)) {
        regexExports.set(exp, val);
      } else if (val !== null && typeof val === "object" && !Array.isArray(val) && /Routes$/.test(exp)) {
        const table: Record<string, ApiRoute> = {};
        for (const [k, entry] of Object.entries(val)) {
          if (entry !== null && typeof entry === "object" && "method" in entry && "path" in entry) {
            table[k] = entry as ApiRoute;
            api.push(entry as ApiRoute);
          }
        }
        if (Object.keys(table).length > 0) routeTables.set(exp, table);
      }
    }
  }
  api.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  return { api, routeTables, regexExports };
}

export async function withQueue(t: import("node:test").TestContext) {
  const s = await testApi(t, { queue: true });
  await seedApi(s);
  const first = await s.call("POST", "/v1/threads", { project: "acme", title: "First" });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  return { ...s, first: first.body as Thread };
}
