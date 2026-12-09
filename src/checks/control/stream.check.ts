/**
 * Local validation that an answer streams from pi-durable to `nexus watch --json` and to the thread page as it is
 * written, run by hand on a machine that may listen on loopback:
 *   node src/checks/control/stream.check.ts [seconds, default 4] [--seconds N] [--node NAME] [--tailnet-host HOST] [--repo URL] [--dotfiles-repo URL] [--dotfiles-ref REF]
 *
 * Defaults: --seconds 4, --node check-node, --tailnet-host <node>.tail.ts.net,
 * --repo https://github.com/octocat/Spoon-Knife.git, --dotfiles-repo https://dotfiles.invalid/common.git,
 * --dotfiles-ref main.
 *
 * It opens a real pi-durable harness, without an environment, over the scripted model that writes one word every
 * 20 ms, behind the real API composed with `composeControlPlane`. It sends the thread a message and follows it with
 * the CLI's watch and the dashboard's stream, timing every event. The answer must reach the watch as live events
 * several times a second, each one a longer snapshot, and its entry must come before the live event that drops the
 * partial. It prints the timings and STREAM_CHECK_PASS last.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createRegistry, Harness, type ConversationId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { request, type Api } from "../../cli/client.ts";
import type { Endpoint } from "../../cli/dial.ts";
import { call as httpCall, follow } from "../../cli/http.ts";
import { apiIdleMs } from "../../contract/route.ts";
import { threadRoutes } from "../../contract/threads.ts";
import { composeControlPlane } from "../../control/compose.ts";
import { installPolicy } from "../../control/install-policy.ts";
import { solo } from "../../control/people.ts";
import { scriptedModel, scriptedModels } from "../../control/harness/test-fixture.ts";
import { loginStore } from "../../control/logins.ts";
import { openRegistry } from "../../control/registry.ts";
import { setupStore } from "../../control/setups.ts";
import type { ThreadHarness } from "../../control/thread-agent.ts";
import type { ImageId, NodeName, ProjectId, TailnetNodeId } from "../../foundation/ids.ts";
import { releasePins } from "../../image/recipe.ts";
import { pollUntil } from "../../util/poll-until.ts";
import { checkWatchedStream } from "./stream-check-kit.ts";

const { values: flags, positionals } = parseArgs({
  options: {
    seconds: { type: "string" },
    node: { type: "string" },
    "tailnet-host": { type: "string" },
    repo: { type: "string" },
    "dotfiles-repo": { type: "string" },
    "dotfiles-ref": { type: "string" },
  },
  allowPositionals: true,
  strict: true,
});

const seconds = Number(flags.seconds ?? positionals[0] ?? 4);
const node = (flags.node ?? "check-node") as NodeName;
const tailnetHost = flags["tailnet-host"] ?? `${node}.tail.ts.net`;
const repoUrl = flags.repo ?? "https://github.com/octocat/Spoon-Knife.git";
const dotfilesRepo = flags["dotfiles-repo"] ?? "https://dotfiles.invalid/common.git";
const dotfilesRef = flags["dotfiles-ref"] ?? "main";

const dir = await mkdtemp(join(tmpdir(), "nexus-stream-check-"));
const nodeId = "nCHECK" as TailnetNodeId;
const laptop = "nLAPTOP" as TailnetNodeId;
const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "harness.sqlite")), { models: scriptedModels(), registry: createRegistry() }, context);
const conversations = new Map<string, ConversationId>();
const conversation = async (threadId: string) => (await harness.conversation(conversations.get(threadId)!, context))!;
const threads: ThreadHarness = {
  latestTurn: async () => null,
  async startThread({ threadId }) {
    const created = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: scriptedModel, cwd: "/" } }, context);
    conversations.set(threadId, created.id);
    return created.id;
  },
  async send(threadId, text, requestId, mode) {
    return (await conversation(threadId)).submit({ type: "input", content: text, requestId, whenBusy: mode }, context);
  },
  async abort(threadId) { await (await conversation(threadId)).abort(context); },
  async retry() {},
  async watch(threadId) { return (await conversation(threadId)).watch(context); },
  async deleteThread({ threadId }) { await (await conversation(threadId)).abort(context); },
  activity: { facts: () => assert.fail("the API reads agent facts from the registry"), parked: () => [] },
};
harness.resume();

const registry = openRegistry(join(dir, "registry.db"));
registry.nodes.upsertNode({ name: node, tailnetHost, tailnetNodeId: nodeId });
registry.projects.createProject({
  id: "acme" as ProjectId, repoUrl, defaultBranch: "main", defaultNode: node,
  resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 }, allowedHosts: [], secrets: [], logins: [], preSetup: null,
});
const image = "img-0123456789ab" as ImageId;
registry.images.saveImage({
  id: image,
  gondolinBuildId: "b1",
  builtOn: node,
  builtAt: "2027-01-01T00:00:00Z",
  sha256: "a".repeat(64),
  pins: await releasePins(),
}, null);
registry.images.setCurrentImage(image);

const composed = await composeControlPlane({
  registry,
  probes: new Map(),
  people: solo,
  policy: installPolicy(solo),
  logins: loginStore(join(dir, "people")),
  setups: setupStore(join(dir, "setups")),
  harness: threads,
  wake: () => {},
  mirror: { setupInputs: () => Promise.reject(new Error("the stream check reads no remote")) },
  log: (message) => console.error(message),
  dotfiles: { repo: dotfilesRepo, ref: dotfilesRef },
});
const api = await composed.startApi({
  listen: { host: "127.0.0.1", port: 0, hostnames: new Set(["127.0.0.1"]) },
  auth: {
    whois: async () => ({ id: laptop, user: null, tags: [] }),
    allowed: new Set([laptop]),
    deployment: { self: nodeId, deployers: new Set(), keys: {} },
  },
  services: {
    health: () => null,
    loop: () => ({ overMs: 0, p99Ms: 0, maxMs: 0, busy: 0 }),
    previewPorts: { first: 10200, last: 10299 },
  },
});
const url = `http://127.0.0.1:${api.port}`;
const endpoint: Endpoint = { url: new URL(url), socks: null, idleMs: apiIdleMs };
const client: Api = (method, path, body, idleMs, as) => httpCall(endpoint, method, path, body, idleMs, as);

/** Frame shape served on `/threads/:id/stream` (matches `LiveFrame` in `src/control/dashboard/live-frames.ts`). */
type PageStreamFrame =
  | { convo: string; shows: string }
  | { splice: [drop: number, last: string]; shows: string }
  | { grow: [index: number, inside: string][]; shows: string }
  | { shows: string };

/** Follows a dashboard SSE stream over the CLI HTTP transport and queues parsed frames for sequential reads. */
function openPageStream(path: string) {
  const controller = new AbortController();
  const frames: PageStreamFrame[] = [];
  let failure: unknown = null;
  const done = follow(endpoint, path, (frame) => { frames.push(frame as PageStreamFrame); }, controller.signal).catch((err: unknown) => { failure = err; });
  return {
    async next(): Promise<PageStreamFrame> {
      const frame = await pollUntil(() => {
        if (failure !== null) throw failure;
        return frames.length > 0 ? frames.shift() : undefined;
      }, { timeoutMs: 60_000, intervalMs: 25 });
      assert.ok(frame !== null, `no event on ${path}`);
      return frame;
    },
    async close(): Promise<void> {
      controller.abort();
      await done;
    },
  };
}

let page: ReturnType<typeof openPageStream> | undefined;
try {
  const thread = await request(client, threadRoutes.start, { body: { project: "acme", title: "Stream check" } });
  const stats = await checkWatchedStream({
    url,
    threadId: thread.id,
    api: client,
    seconds,
    requestId: "msg:stream-check",
    expectInitialTypes: ["reset", "state", "live"],
    stderr: "inherit",
    beforeSend: async () => {
      page = openPageStream(`/threads/${thread.id}/stream`);
      assert.ok("convo" in (await page.next()));
    },
  });

  let grows = 0;
  for (;;) {
    const frame = await page!.next();
    if ("grow" in frame) grows++;
    else if ("convo" in frame && !frame.convo.includes("data-grow") && frame.convo.includes(`word${stats.words - 1}`)) break;
  }
  await page!.close();
  page = undefined;

  console.log(`answer of ${stats.words} words over ${seconds} s`);
  console.log(`first live event ${stats.firstMs} ms after the send`);
  console.log(`${stats.liveCount} live events over ${stats.spanSec.toFixed(2)} s, ${stats.rate.toFixed(1)} per second`);
  console.log(`gaps between live events: median ${stats.medianGapMs} ms, max ${stats.maxGapMs} ms`);
  console.log(`entry ${stats.entryAfterLastLiveMs} ms after the last live event`);
  console.log(`${grows} grow frames on the thread page's stream`);
  assert.ok(grows >= seconds * 3, "the thread page's answer grew in place several times a second");
  console.log("STREAM_CHECK_PASS");
} finally {
  await page?.close();
  await api.close();
  await composed.close();
  await harness.close(context);
  registry.close();
  await rm(dir, { recursive: true });
}
