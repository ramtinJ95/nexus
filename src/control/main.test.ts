import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { scriptedModel, scriptedModels } from "./harness/test-fixture.ts";
import { parseProbeConfig } from "../probe/config.ts";
import type { NodeName, Person, TailnetNodeId } from "../foundation/ids.ts";
import { operator, peopleOf, pylonCapOf } from "./people.ts";
import type { NodeHealth, ProbeClient } from "../protocol/client.ts";
import { tokenDigest } from "../protocol/deploy.ts";
import { joinControlPlane } from "../deploy/setup.ts";
import { call as callJson, tempDir, testObservation, until } from "../test-support/kit.ts";
import { mintJoinToken } from "./join.ts";
import { parseConfig, startControlPlane, startSignedIn } from "./main.ts";
import { imageIdOf } from "../protocol/images.ts";
import { loadImageRecipe, pylonRecipeDir, recipePaths } from "../image/recipe.ts";
import { formatAgentSetup, parseAgentSetup } from "../../images/pylon/agent-setup/manifest.ts";
import { defaultHarnessModel } from "../protocol/models.ts";
import { openRegistry } from "./registry.ts";
import { rewindTo, versionBefore } from "../test-support/schema-kit.ts";
import { addThread, seedRegistry, testRegistry } from "../test-support/registry-kit.ts";
import type { Thread } from "./thread-store.ts";

const example = await readFile(new URL("../../deploy/control.example.json", import.meta.url), "utf8");
const probeExample = await readFile(new URL("../../deploy/probe.example.json", import.meta.url), "utf8");

test("the shipped example config parses", () => {
  const config = parseConfig(example);
  assert.deepEqual(config.harness.model, { provider: "openai", modelId: "gpt-6-astra" });
  assert.deepEqual(config.harness.model, defaultHarnessModel, "the example names the harness model a new control.json does");
  assert.deepEqual(config.dotfiles, { repo: "https://github.com/example/dotfiles.git", ref: "main" });
});

test("a config without dotfiles parses, for pylons that keep the image's baked layer, and one with dotfiles parses as before", () => {
  const { dotfiles, ...rest } = JSON.parse(example);
  assert.equal(parseConfig(JSON.stringify(rest)).dotfiles, undefined);
  assert.deepEqual(parseConfig(JSON.stringify({ ...rest, dotfiles })).dotfiles, dotfiles);
  assert.throws(() => parseConfig(JSON.stringify({ ...rest, dotfiles: { repo: dotfiles.repo } })), /dotfiles/, "a dotfiles without its ref is still refused");
});

test("a config's roles seat the install's reviewers, and a seat the review loop cannot run fails to load", () => {
  const rest = JSON.parse(example);
  assert.equal(parseConfig(example).roles, undefined, "the example sets no roles");
  const roles = { reviewer: { agent: "claude-code" }, secondReviewer: null };
  assert.deepEqual(parseConfig(JSON.stringify({ ...rest, roles })).roles, roles);
  assert.throws(() => parseConfig(JSON.stringify({ ...rest, roles: { reviewer: { agent: "nexus", model: "gpt-6-astra" } } })), /roles/);
  assert.throws(() => parseConfig(JSON.stringify({ ...rest, roles: { secondReviewer: { agent: "nexus" } } })), /roles/);
  assert.deepEqual(parseConfig(JSON.stringify({ ...rest, roles: { builder: { agent: "claude-code", effort: "max" } } })).roles, { builder: { agent: "claude-code", effort: "max" } }, "the builder seat is control.json's");
  assert.throws(() => parseConfig(JSON.stringify({ ...rest, roles: { builder: { agent: "nosuch" } } })), /roles.builder: no harness is named "nosuch"/);
  assert.deepEqual(parseConfig(JSON.stringify({ ...rest, roles: { reviewer: { agent: "pi", model: "openai/gpt-6.1-sol" } } })).roles, { reviewer: { agent: "pi", model: "openai/gpt-6.1-sol" } }, "pi is a worker, so a reviewer seat can name it");
  assert.throws(() => parseConfig(JSON.stringify({ ...rest, roles: { reviewer: { agent: "shell", model: "x" } } })), /roles.reviewer: a shell session cannot be a worker/);
  const { callers: _, deployers: __, ...shared } = { ...rest, people: { "alice@example.com": "admin" } };
  assert.deepEqual(parseConfig(JSON.stringify({ ...shared, roles })).roles, roles);
  assert.throws(() => parseConfig(JSON.stringify({ ...shared, roles: { secondReviewer: { agent: "claude-code" } } })), /a shared install runs one reviewer/);
});

test("a shared install's config accepts any worker reviewer seat and refuses nexus or other-family", () => {
  const { callers: _, deployers: __, ...shared } = { ...JSON.parse(example), people: { "alice@example.com": "admin" } };
  for (const reviewer of [{ agent: "claude-code", model: "claude-sonnet-5-5" }, { agent: "pi", model: "openai/gpt-6.1-sol" }] as const) {
    const roles = { reviewer };
    assert.deepEqual(parseConfig(JSON.stringify({ ...shared, roles })).roles, roles);
  }
  for (const reviewer of [{ agent: "nexus" }, { rule: "other-family" }]) {
    assert.throws(() => parseConfig(JSON.stringify({ ...shared, roles: { reviewer } })), /a shared install's Nexus agent runs no person's work, so roles.reviewer must be a worker seat/, JSON.stringify(reviewer));
  }
});

test("a config without the harness, or with a relative harness path, is refused", () => {
  const { harness, ...rest } = JSON.parse(example);
  assert.throws(() => parseConfig(JSON.stringify(rest)), /harness/);
  assert.throws(() => parseConfig(JSON.stringify({ ...rest, harness: { ...harness, storage: "harness.sqlite" } })), /absolute path/);
});

test("people makes the install shared, admits by tailnet login alone, and a config with it and callers or deployers fails to load", () => {
  const { callers, deployers, ...rest } = JSON.parse(example);
  const people = { "alice@example.com": "admin", "bob@example.com": "engineer" };
  assert.deepEqual(parseConfig(JSON.stringify({ ...rest, people })).people, people);
  assert.throws(() => parseConfig(JSON.stringify({ ...rest, people, callers })), /people admits callers by tailnet login, so callers must be absent/);
  assert.throws(() => parseConfig(JSON.stringify({ ...rest, people, callers: [], deployers })), /so callers and deployers must be absent/);
  assert.throws(() => parseConfig(JSON.stringify(rest)), /callers is required without people/, "a solo install still names its callers");
  assert.throws(() => parseConfig(JSON.stringify({ ...rest, people: { operator: "admin" } })), /must be a tailnet login/, "no person can be the operator");
  assert.throws(() => parseConfig(JSON.stringify({ ...rest, people: { "bob@example.com": "engineer" } })), /at least one admin/);
  assert.equal(parseConfig(JSON.stringify({ ...rest, callers, deployers })).people, undefined, "without people the config parses as before");
});

test("a person in people may carry a cap on the pylons they run at once, and everyone else runs the default of two", () => {
  const { callers, deployers, ...rest } = JSON.parse(example);
  const people = peopleOf(parseConfig(JSON.stringify({ ...rest, people: { "alice@example.com": "admin", "bob@example.com": { role: "engineer", pylonCap: 4 } } })).people);
  assert.deepEqual([pylonCapOf(people, "alice@example.com" as Person), pylonCapOf(people, "bob@example.com" as Person)],
    [{ person: "alice@example.com", pylons: 2 }, { person: "bob@example.com", pylons: 4 }]);
  assert.deepEqual(people.shared && [...people.roles], [["alice@example.com", "admin"], ["bob@example.com", "engineer"]], "a person with a cap keeps their role");
  assert.equal(pylonCapOf(people, operator), null, "the operator's threads from before people have no cap");
  assert.equal(pylonCapOf(peopleOf(parseConfig(JSON.stringify({ ...rest, callers, deployers })).people), operator), null, "a solo install has no cap");
  assert.throws(() => parseConfig(JSON.stringify({ ...rest, people: { "alice@example.com": { role: "admin", pylonCap: 0 } } })), /Too small[^\n]*\n[^\n]*people\["alice@example\.com"\]\.pylonCap/);
  assert.throws(() => parseConfig(JSON.stringify({ ...rest, people: { "alice@example.com": { role: "admin", pylons: 3 } } })), /"pylonCap": the number of pylons they may run at once/, "a misspelt field is refused");
  assert.throws(() => parseConfig(JSON.stringify({ ...rest, people: { "bob@example.com": { role: "engineer", pylonCap: 3 } } })), /at least one admin/);
});

test("no node may be named auto, which start --node auto asks for", () => {
  const config = JSON.parse(example);
  assert.throws(() => parseConfig(JSON.stringify({ ...config, nodes: [{ ...config.nodes[0], name: "auto" }] })), /no node may be named it/);
});

test("a probe takes a node name exactly when the control plane does", () => {
  const config = JSON.parse(example);
  const probe = JSON.parse(probeExample);
  const parses = (parse: () => unknown) => { try { parse(); return true; } catch { return false; } };
  const plane = (name: string) => parses(() => parseConfig(JSON.stringify({ ...config, nodes: [{ ...config.nodes[0], name }] })));
  const node = (name: string) => parses(() => parseProbeConfig(JSON.stringify({ ...probe, node: name })));
  const names = ["infra-testbench", "a".repeat(63), "a".repeat(64), "auto", "-lead", "Upper"];
  for (const name of names) assert.equal(node(name), plane(name), name);
  assert.deepEqual(names.filter(plane), ["infra-testbench", "a".repeat(63)]);
});

test("preview ports default to 10200 to 10999, and a range that ends before it starts is refused", () => {
  const { previewPorts, ...rest } = JSON.parse(example);
  assert.deepEqual(previewPorts, { first: 10200, last: 10999 });
  assert.deepEqual(parseConfig(JSON.stringify(rest)).previewPorts, { first: 10200, last: 10999 });
  assert.throws(() => parseConfig(JSON.stringify({ ...rest, previewPorts: { first: 10300, last: 10200 } })), /first must not be above last/);
});

test("GitHub watching is opt-in and accepts only a token file path, never a token in config", () => {
  const config = JSON.parse(example);
  assert.equal(parseConfig(example).github, undefined);
  assert.deepEqual(parseConfig(JSON.stringify({ ...config, github: { tokenFile: "/etc/nexus/github-token" } })).github, { tokenFile: "/etc/nexus/github-token" });
  assert.throws(() => parseConfig(JSON.stringify({ ...config, github: { tokenFile: "relative" } })), /absolute path/);
  assert.throws(() => parseConfig(JSON.stringify({ ...config, github: { token: "secret" } })), /invalid control plane config/);
});


test("HTTPS uses an allowed MagicDNS hostname and reserves 7443 from previews", () => {
  const config = JSON.parse(example);
  assert.throws(() => parseConfig(JSON.stringify({ ...config, https: { hostname: "other.example.ts.net" } })), /listen.hostnames/);
  assert.throws(() => parseConfig(JSON.stringify({ ...config, https: { hostname: "localhost" } })), /invalid/);
  assert.throws(() => parseConfig(JSON.stringify({ ...config, previewPorts: { first: 7440, last: 7450 } })), /7443/);
});

test("git identity is optional and contains only a name and email", () => {
  const { gitIdentity, ...config } = JSON.parse(example);
  assert.deepEqual(parseConfig(example).gitIdentity, { name: "Example Person", email: "person@example.com" });
  assert.equal(parseConfig(JSON.stringify(config)).gitIdentity, undefined);
  for (const identity of [{ name: "", email: "person@example.com" }, { name: "Person", email: "not-email" }, { ...gitIdentity, token: "not-allowed" }, { name: "Person\nOther", email: "person@example.com" }]) {
    assert.throws(() => parseConfig(JSON.stringify({ ...config, gitIdentity: identity })), /invalid control plane config/);
  }
});

test("continuing after a usage limit is off unless the config turns it on", () => {
  const config = JSON.parse(example);
  assert.equal(parseConfig(example).resumeAfterUsageLimit, false);
  assert.equal(parseConfig(JSON.stringify({ ...config, resumeAfterUsageLimit: true })).resumeAfterUsageLimit, true);
  assert.throws(() => parseConfig(JSON.stringify({ ...config, resumeAfterUsageLimit: "yes" })), /invalid control plane config/);
});

test("the image build node defaults to the node self names, and one given must be a configured node", () => {
  const config = JSON.parse(example);
  const [control, peer] = config.nodes;
  const parsed = parseConfig(JSON.stringify({ ...config, nodes: [peer, control] }));
  assert.equal(parsed.imageBuildNode, "rj-firebat");
  assert.deepEqual(parseConfig(JSON.stringify(parsed)), parsed, "a parsed config reads back as itself");
  assert.equal(parseConfig(JSON.stringify({ ...config, imageBuildNode: "infra-testbench" })).imageBuildNode, "infra-testbench");
  assert.throws(() => parseConfig(JSON.stringify({ ...config, imageBuildNode: "elsewhere" })), /imageBuildNode elsewhere is not one of the nodes/);
  assert.throws(() => parseConfig(JSON.stringify({ ...config, nodes: [peer] })), /imageBuildNode is required when self is not one of the nodes/);
  assert.equal(parseConfig(JSON.stringify({ ...config, nodes: [peer], imageBuildNode: "infra-testbench" })).imageBuildNode, "infra-testbench");
});

/** A control plane as `main` starts it, on loopback, with a fake tailscaled and a fake probe for each node it follows. */
/** `login` starts it as `main` does, on the model login in harness.credentials, which holds `login`'s text or is absent with null. */
async function controlPlaneOf(t: import("node:test").TestContext, config: Record<string, unknown>, options: { before?: (db: string) => void; health?: ProbeClient["health"]; login?: string | null } = {}) {
  const dir = await tempDir("nexus-main-", t);
  let caller: string | null = null;
  const hosts = new Map<string, string>();
  const socket = join(dir, "tailscaled.sock");
  const tailscaled = createServer((_req, res) => {
    if (caller === null) return res.writeHead(404).end();
    res.end(JSON.stringify({ Node: { StableID: caller, Name: `${hosts.get(caller) ?? "unnamed.example.ts.net"}.` } }));
  });
  await new Promise<void>((resolve) => tailscaled.listen(socket, resolve));
  t.after(() => new Promise<void>((resolve) => tailscaled.close(() => resolve())));
  const db = join(dir, "registry.db");
  options.before?.(db);
  const guideFile = join(dir, "pylon-guide.md");
  await writeFile(guideFile, "## Review before a pull request\n\nHave the operator's reviewer check your diff.\n");

  const followed: [string, string, string][] = [];
  const peers = new Map<string, readonly string[]>();
  /** Each node whose deployer the control plane woke. */
  const wakes: string[] = [];
  /** Each pylon whose git the control plane asked its probe to read again. */
  const gitReads: string[] = [];
  const probe = (node: { name: NodeName; tailnetHost: string; tailnetNodeId: TailnetNodeId }): ProbeClient => {
    followed.push([node.name, node.tailnetHost, node.tailnetNodeId]);
    const unused = () => Promise.reject(new Error("unused"));
    return {
      node: node.name, submit: unused, job: unused, command: unused, stream: unused, manifest: unused, putSecret: unused, putPylonSecret: unused, dropPylonSecrets: unused, putBundle: unused, health: options.health ?? unused,
      // The probe has nothing to clean up.
      artifactUsage: async () => ({ artifacts: [] }), dropArtifacts: unused,
      async wakeDeployer() { wakes.push(node.name); },
      // Older than any snapshot the fake sends, so the read waits for none.
      async readGit(pylonId) { gitReads.push(pylonId); return "2000-01-01T00:00:00.000Z"; },
      async putPeers(list) {
        peers.set(node.name, list);
      },
      async *observe(signal) {
        yield { type: "snapshot", observation: testObservation(node.name, { probeBootId: node.name }) };
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      },
    };
  };
  const credentials = join(dir, "harness-credentials.json");
  if (typeof options.login === "string") await writeFile(credentials, options.login, { mode: 0o600 });
  const parsed = parseConfig(JSON.stringify({
    ...config, db, tailscaledSocket: socket, guideFile,
    listen: { host: "127.0.0.1", port: 0, hostnames: ["127.0.0.1"] },
    harness: { storage: join(dir, "harness.sqlite"), credentials, model: options.login === undefined ? scriptedModel : defaultHarnessModel },
  }));
  const plane = options.login === undefined ? await startControlPlane(parsed, scriptedModels(), { probe }) : await startSignedIn(parsed, { probe });
  t.after(() => plane.close());
  function call(as: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
    caller = as;
    return callJson({ host: "127.0.0.1", port: plane.port, method, path, body, headers });
  }
  return { db, followed, peers, hosts, wakes, gitReads, call, port: plane.port, registry: plane.registry, as(id: string) { caller = id; } };
}

/** The person's control.json as install.sh wrote it before join tokens: two nodes, the Mac as caller and deployer, and both deploy keys. */
const today = {
  ...JSON.parse(example),
  deployers: ["nLaptopCNTRL"],
  deployKeys: { nControlPlaneCNTRL: tokenDigest("firebat-token"), nPeerProbeCNTRL: tokenDigest("bench-token") },
};
delete today.https;

/** The real login path, where an OPENAI_API_KEY in the test's environment would count as a login. */
function withoutOpenAiKey(t: import("node:test").TestContext) {
  const key = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  t.after(() => { if (key !== undefined) process.env.OPENAI_API_KEY = key; });
}

test("with a model login the control plane starts with the Nexus agent on, as before", async (t) => {
  withoutOpenAiKey(t);
  const plane = await controlPlaneOf(t, today, { login: JSON.stringify({ deviceId: "0f6d7c1e-2b3a-4c5d-8e9f-a0b1c2d3e4f5", credentials: { openai: { type: "api_key", key: "sk-proj-made-up" } } }) });
  assert.equal((await plane.call("nLaptopCNTRL", "GET", "/v1/health")).body.nexusAgentOff, null);
  const start = await plane.call("nLaptopCNTRL", "POST", "/v1/threads", { project: "acme", message: "Say hello" });
  assert.deepEqual([start.status, start.body.error], [404, "no project acme"], "a Nexus agent start is refused by nothing but its project");
});

test("with no credentials file the control plane starts with the Nexus agent off, says why on health, and refuses each start on it with the reason", async (t) => {
  withoutOpenAiKey(t);
  const plane = await controlPlaneOf(t, today, { login: null });
  const why = /The control plane has no openai login, so the Nexus agent is off and pylons get no ChatGPT token\. Stop the control plane, sign it in with node src\/control\/login\.ts as nexus-control, and start it again$/;
  assert.match((await plane.call("nLaptopCNTRL", "GET", "/v1/health")).body.nexusAgentOff, why);
  for (const [what, body, first] of [
    ["no agent named", { project: "acme", title: "plain" }, "A start must name a pylon agent, and a message brief is the Nexus agent's first message. "],
    ["a message brief", { project: "acme", message: "Say hello" }, "A start must name a pylon agent, and a message brief is the Nexus agent's first message. "],
    ["the default agent, which the builder seat makes the Nexus agent", { project: "acme", agent: "default", message: "Say hello" }, "A start must name a pylon agent, and a message brief is the Nexus agent's first message. "],
    ["a planning thread", { project: "acme", message: "Plan it", planning: true }, "A planning thread runs on the Nexus agent, so it cannot start. "],
  ] as const) {
    const refused = await plane.call("nLaptopCNTRL", "POST", "/v1/threads", body);
    assert.deepEqual([refused.status, refused.body.code], [409, "no-login"], `${what}: ${JSON.stringify(refused.body)}`);
    assert.ok(refused.body.error.startsWith(first), `${what}: ${refused.body.error}`);
    assert.match(refused.body.error, why, what);
  }
  const worker = await plane.call("nLaptopCNTRL", "POST", "/v1/threads", { project: "acme", claude: "Say hello" });
  assert.deepEqual([worker.status, worker.body.error], [404, "no project acme"], "a Claude worker start is not refused for the login");
});

test("with no model login and Claude Code in the builder seat, a start of the default agent goes to a Claude worker, not to a refusal", async (t) => {
  withoutOpenAiKey(t);
  const roles = { builder: { agent: "claude-code" }, reviewer: { agent: "claude-code" }, secondReviewer: null };
  const plane = await controlPlaneOf(t, { ...today, roles }, { login: null });
  const start = await plane.call("nLaptopCNTRL", "POST", "/v1/threads", { project: "acme", agent: "default", message: "Say hello" });
  assert.deepEqual([start.status, start.body.error], [404, "no project acme"]);
});

test("a registry and control.json from before join tokens come up with the same nodes, callers, deployers and probe peers", async (t) => {
  const plane = await controlPlaneOf(t, today, { before: (db) => {
    const registry = openRegistry(db);
    registry.nodes.upsertNode({ name: "rj-firebat" as NodeName, tailnetHost: "rj-firebat.example.ts.net", tailnetNodeId: "nControlPlaneCNTRL" as TailnetNodeId });
    registry.nodes.upsertNode({ name: "infra-testbench" as NodeName, tailnetHost: "infra-testbench.example.ts.net", tailnetNodeId: "nPeerProbeCNTRL" as TailnetNodeId });
    registry.close();
    rewindTo(db, versionBefore(/CREATE TABLE IF NOT EXISTS join_tokens\b/));
  } });
  assert.deepEqual(plane.followed, [
    ["rj-firebat", "rj-firebat.example.ts.net", "nControlPlaneCNTRL"],
    ["infra-testbench", "infra-testbench.example.ts.net", "nPeerProbeCNTRL"],
  ]);
  await until("both probes have their peers", () => plane.peers.size === 2);
  assert.deepEqual(Object.fromEntries(plane.peers), { "rj-firebat": ["nPeerProbeCNTRL"], "infra-testbench": ["nControlPlaneCNTRL"] }, "what --add-node and --node wrote to each probe.json's auth.peers");

  const whoami = [];
  for (const id of ["nLaptopCNTRL", "nControlPlaneCNTRL", "nPeerProbeCNTRL", "nStrangerCNTRL"]) whoami.push((await plane.call(id, "GET", "/v1/whoami")).body);
  assert.deepEqual(whoami, [
    { node: "nLaptopCNTRL", allowed: true, person: true, deployer: true, login: null },
    { node: "nControlPlaneCNTRL", allowed: true, person: false, deployer: false, login: null },
    { node: "nPeerProbeCNTRL", allowed: false, person: false, deployer: false, login: null },
    { node: "nStrangerCNTRL", allowed: false, person: false, deployer: false, login: null },
  ]);
  assert.deepEqual((await plane.call("nLaptopCNTRL", "GET", "/v1/nodes")).body.map((n: { name: string }) => n.name), ["infra-testbench", "rj-firebat"]);
  const report = { role: "probe", commit: null, target: null, state: "pending", reason: null };
  assert.equal((await plane.call("nPeerProbeCNTRL", "POST", "/v1/deployer/report", report, { authorization: "Bearer bench-token" })).status, 200, "control.json's deploy key");
  assert.equal((await plane.call("nPeerProbeCNTRL", "POST", "/v1/deployer/report", report, { authorization: "Bearer firebat-token" })).status, 403);
  const registry = testRegistry(t, plane.db);
  assert.deepEqual(registry.nodes.joinedNodes(), []);
});

test("a new desired release wakes every node's deployer within seconds, and so does the control role healthy at it", async (t) => {
  const plane = await controlPlaneOf(t, today);
  const commit = "c".repeat(40);
  assert.equal((await plane.call("nLaptopCNTRL", "PUT", "/v1/release", { commit })).status, 200);
  assert.deepEqual(plane.wakes.toSorted(), ["infra-testbench", "rj-firebat"], "woken by the time the release is answered, so by no timer tick");

  const report = (role: string, state: string, token: string, node = "nPeerProbeCNTRL") => plane.call(node, "POST", "/v1/deployer/report", { role, commit, target: commit, state, reason: null }, { authorization: `Bearer ${token}` });
  assert.equal((await report("probe", "waiting-for-control", "bench-token")).status, 200);
  assert.equal((await report("control", "installing", "firebat-token", "nControlPlaneCNTRL")).status, 200);
  assert.equal(plane.wakes.length, 2, "a report that unblocks no deployer wakes none");
  assert.equal((await report("control", "healthy", "firebat-token", "nControlPlaneCNTRL")).status, 200);
  assert.deepEqual(plane.wakes.slice(2).toSorted(), ["infra-testbench", "rj-firebat"], "woken again by the time the healthy report is answered");
});

test("a builder's turn end, from its Claude session or from the harness, has its pylon's git read again for the PR watch", async (t) => {
  const tokenFile = join(await tempDir("nexus-main-token-", t), "github-token");
  await writeFile(tokenFile, "ghp_unused\n");
  const threads: Thread[] = [];
  const plane = await controlPlaneOf(t, { ...today, github: { tokenFile } }, { before: (db) => {
    const registry = seedRegistry(openRegistry(db));
    // No pushed branch, so the watch's passes ask GitHub nothing.
    threads.push(addThread(registry, { thread: { title: "claude" } }), addThread(registry, { thread: { title: "harness" } }));
    registry.close();
  } });
  plane.registry.threads.appendEvent("session.turn-ended", threads[0]!.id, { at: Date.now() });
  plane.registry.threads.appendEvent("thread.turn-ended", threads[1]!.id, {});
  await until("both pylons' git is read again", () => plane.gitReads.length === 2, 10_000);
  assert.deepEqual(plane.gitReads.sort(), threads.map((th) => th.pylonId).sort());
});

test("the control plane keeps the newest 10,000 events from its start", async (t) => {
  const plane = await controlPlaneOf(t, today, { before: (db) => {
    const registry = openRegistry(db);
    for (let i = 0; i < 10_002; i++) registry.threads.appendEvent("release.changed", null, {});
    registry.close();
  } });
  await until("retention trims the log", () => plane.registry.threads.events("0", { kinds: ["release.changed"] }).length === 10_000, 10_000);
  assert.throws(() => plane.registry.threads.events("1"), /expired/);
});

test("each read of a node's health is recorded, and its history read back", async (t) => {
  const health = { node: "rj-firebat", readAt: "2027-01-01T00:00:00.000Z", cpus: 16, load: null, memory: null, disk: { path: "/var/lib/nexus", totalGiB: 457, freeGiB: 180.5 }, temperatures: null, pylons: null } as NodeHealth;
  const plane = await controlPlaneOf(t, today, { health: async () => health });
  const from = Date.now() - 60_000;
  assert.equal((await plane.call("nLaptopCNTRL", "GET", "/v1/nodes/rj-firebat/health")).status, 200);
  const { status, body } = await plane.call("nLaptopCNTRL", "GET", `/v1/nodes/rj-firebat/metrics?from=${from}`);
  assert.equal(status, 200);
  assert.deepEqual(body.series.map((s: { key: string; avg: number[] }) => [s.key, s.avg]), [["cpus", [16]], ["diskFree", [180.5]], ["diskTotal", [457]]]);
});

test("a machine that joins is followed without a restart, and every probe learns it as a peer", async (t) => {
  const plane = await controlPlaneOf(t, today);
  await until("rj-firebat has its peers", () => plane.peers.has("rj-firebat"));
  const registry = testRegistry(t, plane.db);
  const { token } = mintJoinToken(registry);
  plane.hosts.set("nJoinerCNTRL", "infra-2.example.ts.net");
  const joined = await plane.call("nJoinerCNTRL", "POST", "/v1/join", { token, deployKey: tokenDigest("joiner-token"), name: "rj-firebat" });
  assert.deepEqual(joined, { status: 200, body: { node: "infra-2", tailnetNodeId: "nJoinerCNTRL" } });
  assert.deepEqual(plane.followed.at(-1), ["infra-2", "infra-2.example.ts.net", "nJoinerCNTRL"]);
  await until("every probe has the new peer", () => plane.peers.has("infra-2") && plane.peers.get("infra-testbench")?.includes("nJoinerCNTRL") === true);
  assert.deepEqual(Object.fromEntries(plane.peers), {
    "rj-firebat": ["nPeerProbeCNTRL", "nJoinerCNTRL"],
    "infra-testbench": ["nControlPlaneCNTRL", "nJoinerCNTRL"],
    "infra-2": ["nControlPlaneCNTRL", "nPeerProbeCNTRL"],
  });
  await until("the new node is online", () => registry.nodes.node("infra-2" as NodeName)?.state === "online");
  assert.equal(registry.nodes.node("infra-testbench" as NodeName)?.state, "online");
  const report = { role: "probe", commit: null, target: null, state: "pending", reason: null };
  assert.equal((await plane.call("nJoinerCNTRL", "POST", "/v1/deployer/report", report, { authorization: "Bearer joiner-token" })).status, 200);
});

test("a node that joined is followed again after a restart, beside control.json's", async (t) => {
  const plane = await controlPlaneOf(t, today, { before: (db) => {
    const registry = openRegistry(db);
    const { token } = mintJoinToken(registry);
    registry.nodes.joinNode(tokenDigest(token), { name: "infra-2" as NodeName, tailnetHost: "infra-2.example.ts.net", tailnetNodeId: "nJoinerCNTRL" as TailnetNodeId, deployKey: tokenDigest("joiner-token") }, Date.now());
    registry.close();
  } });
  assert.deepEqual(plane.followed.map(([name]) => name), ["rj-firebat", "infra-testbench", "infra-2"]);
  await until("every probe has its peers", () => plane.peers.size === 3);
  assert.deepEqual(plane.peers.get("infra-testbench"), ["nControlPlaneCNTRL", "nJoinerCNTRL"]);
});

test("the installer's join reaches only the control plane deployer.json names, and says why one is refused", async (t) => {
  const plane = await controlPlaneOf(t, today);
  const registry = testRegistry(t, plane.db);
  const { token } = mintJoinToken(registry);
  plane.hosts.set("nJoinerCNTRL", "infra-2.example.ts.net");
  plane.as("nJoinerCNTRL");
  const deployer = { controlUrl: `http://127.0.0.1:${plane.port}/`, controlNodeId: "nControlPlaneCNTRL", token: "joiner-token" };
  await assert.rejects(joinControlPlane(deployer, token, async () => "nImpostorCNTRL" as TailnetNodeId), /did not take the join: deployment endpoint has the wrong tailnet identity/);
  assert.deepEqual(registry.nodes.joinedNodes(), [], "the impostor got nothing");
  assert.equal(await joinControlPlane(deployer, token, async () => "nControlPlaneCNTRL" as TailnetNodeId), "infra-2");
  assert.equal(registry.nodes.joinedNodes()[0]?.deployKey, tokenDigest("joiner-token"));
  await assert.rejects(joinControlPlane(deployer, token, async () => "nControlPlaneCNTRL" as TailnetNodeId), new RegExp(`^Error: the control plane at http://127\\.0\\.0\\.1:${plane.port}/ did not take the join: this join token was used at `));
});

test("the host command mints a join token only as root", { skip: process.getuid?.() === 0 && "this test runs as root" }, async () => {
  const run = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("./join-token.ts", import.meta.url)), "/etc/nexus/control.json"], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stderr }));
  });
  assert.equal(run.code, 77);
  assert.match(run.stderr, /run this as root on the control plane's machine\. A join token adds a node, so only root may mint one/);
});

test("a node that joined and was then added to control.json never joins again, and the token it sends stays unused", async (t) => {
  const infra2 = { name: "infra-2", tailnetHost: "infra-2.example.ts.net", tailnetNodeId: "nJoinerCNTRL" };
  const plane = await controlPlaneOf(t, { ...today, nodes: [...today.nodes, infra2], deployKeys: { ...today.deployKeys, nJoinerCNTRL: tokenDigest("config-token") } }, { before: (db) => {
    const registry = openRegistry(db);
    const { token } = mintJoinToken(registry);
    registry.nodes.joinNode(tokenDigest(token), { ...infra2, name: "infra-2" as NodeName, tailnetNodeId: "nJoinerCNTRL" as TailnetNodeId, deployKey: tokenDigest("joiner-token") }, Date.now());
    registry.close();
  } });
  const registry = testRegistry(t, plane.db);
  const { token } = mintJoinToken(registry);
  plane.hosts.set("nJoinerCNTRL", "infra-2.example.ts.net");
  assert.deepEqual(await plane.call("nJoinerCNTRL", "POST", "/v1/join", { token, deployKey: tokenDigest("another-token") }), { status: 409, body: { error: "infra-2.example.ts.net is a node in control.json, which sets its deploy key", code: null, retryable: false } });
  assert.equal(registry.nodes.joinToken(tokenDigest(token))?.usedAt, null);
  assert.equal(registry.nodes.joinedNodes()[0]?.deployKey, tokenDigest("joiner-token"), "the refused join replaced nothing");
});

test("parseConfig accepts a GitHub App block on a shared install (coercing numeric appId) and rejects solo, mixed, or incomplete github configs", () => {
  const base = JSON.parse(example);
  const { callers: _c, deployers: _d, ...sharedBase } = base;
  const shared = { ...sharedBase, people: { "alice@example.com": "admin" } };
  const parsed = parseConfig(JSON.stringify({
    ...shared,
    github: { appId: 123456, clientId: "Iv23liTest", installationId: 98765, privateKeyFile: "/etc/nexus/github-app.pem" },
  }));
  assert.deepEqual(parsed.github, { appId: "123456", clientId: "Iv23liTest", installationId: 98765, privateKeyFile: "/etc/nexus/github-app.pem" });
  assert.throws(() => parseConfig(JSON.stringify({
    ...base,
    github: { appId: "123456", clientId: "Iv23liTest", installationId: 98765, privateKeyFile: "/etc/nexus/github-app.pem" },
  })), /requires people/);
  assert.throws(() => parseConfig(JSON.stringify({
    ...shared,
    github: { tokenFile: "/etc/nexus/github-token", appId: "123456", clientId: "Iv23liTest", installationId: 98765, privateKeyFile: "/etc/nexus/github-app.pem" },
  })), /invalid control plane config/);
  assert.throws(() => parseConfig(JSON.stringify({
    ...shared,
    github: { appId: "123456", clientId: "Iv23liTest", installationId: 98765, privateKeyFile: "relative.pem" },
  })), /invalid control plane config/);
});

test("control.json probeKeyFile distributes the probe key to joining nodes and refuses world-readable key files", async (t) => {
  const dir = await tempDir("nexus-control-probe-key-");
  const keyPath = join(dir, "control-probe-key");
  const key = "d".repeat(64);
  await writeFile(keyPath, `${key}\n`, { mode: 0o600 });

  const plane = await controlPlaneOf(t, { ...today, probeKeyFile: keyPath });
  const registry = testRegistry(t, plane.db);
  const { token } = mintJoinToken(registry);
  plane.hosts.set("nJoinerCNTRL", "infra-2.example.ts.net");
  plane.as("nJoinerCNTRL");
  const deployer = { controlUrl: `http://127.0.0.1:${plane.port}/`, controlNodeId: "nControlPlaneCNTRL", token: "joiner-token" };
  let received: string | undefined;
  assert.equal(await joinControlPlane(deployer, token, async () => "nControlPlaneCNTRL" as TailnetNodeId, (k) => { received = k; }), "infra-2");
  assert.equal(received, key);

  const leaky = join(dir, "world-readable-key");
  await writeFile(leaky, `${key}\n`, { mode: 0o644 });
  await chmod(leaky, 0o644);
  await assert.rejects(controlPlaneOf(t, { ...today, probeKeyFile: leaky }), /mode 644.*chmod o-rwx/);
});

test("parseConfig accepts an optional absolute agentSetupFile and rejects a relative path", () => {
  const base = JSON.parse(example);
  assert.equal(parseConfig(example).agentSetupFile, undefined);
  assert.equal(
    parseConfig(JSON.stringify({ ...base, agentSetupFile: "/etc/nexus/agent-setup.json" })).agentSetupFile,
    "/etc/nexus/agent-setup.json",
  );
  assert.throws(
    () => parseConfig(JSON.stringify({ ...base, agentSetupFile: "agent-setup.json" })),
    /absolute path/,
  );
});

test("startControlPlane refuses a guideFile that holds no Markdown", async (t) => {
  const guideFile = join(await tempDir("nexus-control-guide-", t), "pylon-guide.md");
  await writeFile(guideFile, " \n\n");
  await assert.rejects(startControlPlane(parseConfig(JSON.stringify({ ...JSON.parse(example), guideFile })), scriptedModels()), /guideFile must hold Markdown/);
});

test("parseConfig accepts an optional absolute claudeManagedSettingsFile and rejects a relative path", () => {
  const base = JSON.parse(example);
  assert.equal(parseConfig(example).claudeManagedSettingsFile, undefined);
  assert.equal(parseConfig(JSON.stringify({ ...base, claudeManagedSettingsFile: "/etc/nexus/claude-managed-settings.json" })).claudeManagedSettingsFile, "/etc/nexus/claude-managed-settings.json");
  assert.throws(() => parseConfig(JSON.stringify({ ...base, claudeManagedSettingsFile: "claude-managed-settings.json" })), /absolute path/);
});

test("without claudeManagedSettingsFile, startControlPlane refuses no start's model, because the repository's managed settings are {}", async (t) => {
  const plane = await controlPlaneOf(t, today);
  for (const model of ["fable", "claude-fable-5-2", "Fable[1m]"]) {
    const taken = await plane.call("nLaptopCNTRL", "POST", "/v1/threads", { project: "acme", claude: "fix it", model });
    assert.deepEqual([taken.status, taken.body.error], [404, "no project acme"], model);
  }
});

test("startControlPlane refuses a start's model by control.json's claudeManagedSettingsFile and builds it into the image, and refuses to start without the file", async (t) => {
  const dir = await tempDir("nexus-control-managed-settings-", t);
  const file = join(dir, "claude-managed-settings.json");
  await assert.rejects(controlPlaneOf(t, { ...today, claudeManagedSettingsFile: file }), (err: Error) => err.message.includes(file));
  const content = '{"availableModels": ["opus", "sonnet", "haiku"], "deniedModels": ["fable"], "enforceAvailableModels": true}\n';
  await writeFile(file, content);
  const plane = await controlPlaneOf(t, { ...today, claudeManagedSettingsFile: file });
  for (const model of ["fable", "claude-fable-5-2", "Fable[1m]"]) {
    const refused = await plane.call("nLaptopCNTRL", "POST", "/v1/threads", { project: "acme", claude: "fix it", model });
    assert.equal(refused.status, 400, model);
    assert.ok(refused.body.error.includes(`is denied by fable in the deniedModels of ${file}`), refused.body.error);
  }
  await until("infra-testbench online", async () => (await plane.call("nLaptopCNTRL", "GET", "/v1/nodes")).body.some((n: { name: string; state: string }) => n.name === "infra-testbench" && n.state === "online"));
  const started = await plane.call("nLaptopCNTRL", "POST", "/v1/images/build", {});
  assert.equal(started.status, 202);
  assert.equal(started.body.image, imageIdOf(await loadImageRecipe(undefined, undefined, { claudeManagedSettings: content })));
  assert.notEqual(started.body.image, imageIdOf(await loadImageRecipe()));
});

const nodeRepl = { label: "Node REPL", session: { command: "node" }, install: { kind: "none" } };
const withHarness = (definition: unknown, id = "node-repl") => JSON.stringify({ ...JSON.parse(example), harnesses: { [id]: definition } });

test("harnesses in control.json take a definition of data fields only, which a person on a shared install may not run unless it says so", () => {
  assert.equal(parseConfig(example).harnesses, undefined);
  assert.deepEqual(parseConfig(withHarness(nodeRepl)).harnesses, {
    "node-repl": {
      label: "Node REPL", menu: { text: "New Node REPL", place: Number.MAX_SAFE_INTEGER }, activity: "herdr", signIn: null,
      session: { command: "node", flags: [], oneTerminal: false, prompt: false }, setup: { files: [] }, shared: false, install: { kind: "none" },
    },
  });
  const keyed = { ...nodeRepl, signIn: { grants: [{ name: "REPL_KEY", hosts: ["api.repl.example"] }], held: false }, shared: true };
  assert.deepEqual(parseConfig(withHarness(keyed)).harnesses?.["node-repl"]?.signIn, keyed.signIn);
  const npm = { kind: "npm", package: "@example/repl", version: "1.2.3", sha256: "a".repeat(64) };
  assert.deepEqual(parseConfig(withHarness({ ...nodeRepl, install: npm })).harnesses?.["node-repl"]?.install, npm);
  const worker = { driver: "acp", argv: ["node", "/opt/agent/acp.mjs", "--stdio"] };
  assert.deepEqual(parseConfig(withHarness({ ...nodeRepl, worker })).harnesses?.["node-repl"]?.worker, worker);
});

test("harnesses in control.json refuse what only a built-in has, each by name", () => {
  const refusals: [string, unknown, RegExp][] = [
    ["a terminal driver", { ...nodeRepl, worker: { driver: "terminal" } }, /uses the acp driver, as the terminal driver is Claude Code's own code/],
    ["an acp worker with no command", { ...nodeRepl, worker: { driver: "acp", argv: [] } }, /worker\.argv/],
    ["prompt: true", { ...nodeRepl, session: { ...nodeRepl.session, prompt: true } }, /only a built-in takes a first prompt/],
    ["a recipe install", { ...nodeRepl, install: { kind: "recipe", name: "codex" } }, /A recipe is a step of the repository's Dockerfile/],
    ["a pinned npm install", { ...nodeRepl, install: { kind: "npm", package: "@example/repl", pin: "pi" } }, /only a built-in takes a pin of pins.json/],
    ["an unknown signIn.login", { ...nodeRepl, signIn: { grants: [{ name: "REPL_KEY", hosts: ["api.repl.example"] }], held: false, login: "google" } }, /expected a sign-in flow, claude or chatgpt/],
    ["no session", { ...nodeRepl, session: null }, /one with none would be the built-in shell/],
    ["an npm install with no digest", { ...nodeRepl, install: { kind: "npm", package: "@example/repl", version: "1.2.3" } }, /names its version and its tarball's sha256/],
  ];
  for (const [what, definition, why] of refusals) assert.throws(() => parseConfig(withHarness(definition)), why, what);
  assert.throws(() => parseConfig(withHarness(nodeRepl, "shell")), /shell is a built-in harness, which control.json cannot define again/);
});

test("startControlPlane builds images using control.json agentSetupFile and refuses a missing or invalid file before starting a build", async (t) => {
  const dir = await tempDir("nexus-control-agent-setup-", t);
  const manifestFile = join(dir, "agent-setup.json");
  const plane = await controlPlaneOf(t, { ...today, deployers: ["nLaptopCNTRL"], agentSetupFile: manifestFile });
  await until("infra-testbench online", async () => (await plane.call("nLaptopCNTRL", "GET", "/v1/nodes")).body.some((n: { name: string; state: string }) => n.name === "infra-testbench" && n.state === "online"));

  const missing = await plane.call("nLaptopCNTRL", "POST", "/v1/images/build", {});
  assert.equal(missing.status, 409);
  assert.ok(missing.body.error.includes(manifestFile), `expected missing error to name ${manifestFile}: ${missing.body.error}`);
  assert.equal((await plane.call("nLaptopCNTRL", "GET", "/v1/images")).body.operation, null);

  await writeFile(manifestFile, "{broken");
  const invalid = await plane.call("nLaptopCNTRL", "POST", "/v1/images/build", {});
  assert.equal(invalid.status, 409);
  assert.ok(invalid.body.error.includes(manifestFile), `expected invalid error to name ${manifestFile}: ${invalid.body.error}`);
  assert.equal((await plane.call("nLaptopCNTRL", "GET", "/v1/images")).body.operation, null);

  const custom = formatAgentSetup(parseAgentSetup(JSON.stringify({
    claude: { marketplaces: [], plugins: [] },
    pi: { packages: [{ kind: "npm", name: "@example/pi-tool", version: "0.1.0" }], extensions: [], shepherdrProfiles: [] },
    skills: [],
  })));
  await writeFile(manifestFile, custom);
  const started = await plane.call("nLaptopCNTRL", "POST", "/v1/images/build", {});
  assert.equal(started.status, 202);
  const defaultId = imageIdOf(await loadImageRecipe());
  const expectedId = imageIdOf(await loadImageRecipe(pylonRecipeDir, recipePaths, { agentSetupFile: manifestFile }));
  assert.notEqual(expectedId, defaultId);
  assert.equal(started.body.image, expectedId);
});
