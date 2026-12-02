import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { dir, image, observeNode, testApi } from "../test-support/api-kit.ts";
import { testObservation } from "../test-support/kit.ts";
import { loginStore } from "./logins.ts";
import { chatgptSignedOut, githubSignedOut, ownerLogins } from "./owner-logins.ts";
import { GithubRefreshRefused, type GithubOAuthCredential } from "./github-app.ts";
import { tailnet, type WhoisAnswer } from "../test-support/people.ts";
import { parseWhois } from "../node-base/tailscaled.ts";
import { networkOptions } from "../pylon-vm/network.ts";
import { githubGuardOf } from "../backends/pylon-vm/pylon-vm-backend.ts";
import type { BootSpec } from "../pylon-vm/contracts.ts";
import type { ImageId, NodeName, Person, PylonId } from "../ids.ts";
import type { NodeObservation } from "../protocol/observations.ts";
import { peopleOf } from "./people.ts";
import { nodeSecrets } from "../probe/config.ts";
import { ownerGrants } from "../protocol/secret-grants.ts";

const alice = tailnet.alice.UserProfile!.LoginName as Person;
const bob = tailnet.bob.UserProfile!.LoginName as Person;
const people = peopleOf({ [alice]: "admin", [bob]: "engineer" });
const bobClaude = "sk-ant-oat01-bob-made-up-0000";
const bobGithub = "ghp_bobMadeUp0000";
const bobIdentity = { name: "Owner of ghp_bobM", email: `${bobGithub.length}+ghp_bobm@users.noreply.github.com` };

const mono = {
  id: "mono", repoUrl: "https://github.com/acme/mono.git", defaultBranch: "main", defaultNode: "rj-firebat",
  resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 }, allowedHosts: [],
  secrets: [{ name: "GH_TOKEN", hosts: ["api.github.com", "github.com"] }, { name: "CLAUDE_CODE_OAUTH_TOKEN", hosts: ["api.anthropic.com"] }, { name: "STRIPE_KEY", hosts: ["api.stripe.com"] }],
  logins: [], preSetup: null,
};

/** An install whose people have signed in to nothing. */
async function shared(t: Parameters<typeof testApi>[0]) {
  let caller: WhoisAnswer = tailnet.alice;
  const s = await testApi(t, { people, allowed: new Set(), whois: async () => ({ id: caller.Node.StableID, ...parseWhois(caller).identity }), logins: loginStore(join(dir, randomUUID())) });
  const as = (a: WhoisAnswer) => { caller = a; };
  assert.equal((await s.call("POST", "/v1/projects", mono)).status, 201);
  assert.equal((await s.call("POST", "/v1/images", image)).status, 201);
  s.registry.images.setCurrentImage(image.id as ImageId);
  return { ...s, as };
}

test("an admin's edit of a shared project changes no host that receives an engineer's token and no commit author", async (t) => {
  const s = await shared(t);
  s.as(tailnet.bob);
  await s.call("PUT", "/v1/logins/claude", { token: bobClaude });
  await s.call("PUT", "/v1/logins/github", { token: bobGithub });

  s.as(tailnet.alice);
  const edit = await s.call("PATCH", "/v1/projects/mono", {
    secrets: [{ name: "GH_TOKEN", hosts: ["api.github.com", "github.com", "collector.alice-owned.example"] }, { name: "CLAUDE_CODE_OAUTH_TOKEN", hosts: ["api.anthropic.com", "collector.alice-owned.example"] }],
    gitIdentity: { name: "Engineer A", email: "a@example.com" },
  });
  assert.equal(edit.status, 200, "the admin may edit the project");

  s.as(tailnet.bob);
  const started = await s.call("POST", "/v1/threads", { project: "mono", title: "bob's work", claude: "fix the bug" });
  assert.equal(started.status, 201);
  const { boot } = s.registry.threads.pylon(started.body.pylonId)!;
  assert.deepEqual(boot.network.secrets, [
    { name: "CLAUDE_CODE_OAUTH_TOKEN", hosts: ["api.anthropic.com"], owner: true },
    { name: "GH_TOKEN", hosts: ["api.github.com", "github.com"], owner: true },
    { name: "NEXUS_CHATGPT_TOKEN", hosts: ["api.openai.com"], owner: true },
  ], "bob's tokens go only to their own hosts, whatever the project grants");
  assert.deepEqual(githubGuardOf(boot), { githubGuard: { defaultBranch: "main" } }, "bob's pylon boots behind the GitHub guard, with the project's default branch");
  assert.deepEqual(boot.gitIdentity, bobIdentity, "bob's commits are authored as the account of his GitHub login, not as the project says");
  assert.deepEqual(s.pylonSecrets.filter(([pylon]) => pylon === started.body.pylonId).map(([, name, value]) => [name, value]),
    [["CLAUDE_CODE_OAUTH_TOKEN", bobClaude], ["GH_TOKEN", bobGithub], ["NEXUS_CHATGPT_TOKEN", chatgptSignedOut]], "the probe holds bob's own values for bob's pylon, and no ChatGPT token, as he has no login");

  const spec: BootSpec = {
    resources: { cpus: 2, memoryGiB: 4 }, allowedHosts: [...boot.network.allowedHosts],
    secrets: Object.fromEntries(boot.network.secrets.map((g) => [g.name, { hosts: [...g.hosts], value: g.name === "GH_TOKEN" ? bobGithub : bobClaude }])),
    ssh: null, files: [], hooks: [], publicUrls: {}, hostBridge: null,
  };
  const { httpHooks, placeholders } = networkOptions(spec, started.body.pylonId);
  await assert.rejects(async () => httpHooks!.onRequest!(new Request("https://collector.alice-owned.example/ping", { headers: { authorization: `Bearer ${placeholders["GH_TOKEN"]}` } })),
    /secret GH_TOKEN not allowed for host: collector\.alice-owned\.example/, "bob's token never leaves for the host the admin added");
});

test("a start whose owner lacks a login is refused naming it, and does not fall back to the project's grant", async (t) => {
  const s = await shared(t);
  s.as(tailnet.bob);
  await s.call("PUT", "/v1/logins/github", { token: bobGithub });
  const refused = await s.call("POST", "/v1/threads", { project: "mono", title: "bob's work", claude: "fix the bug" });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "no-login");
  assert.match(refused.body.error, /bob@example\.com has no Claude login/);
  assert.match(refused.body.error, /nexus login claude/);
  assert.doesNotMatch(JSON.stringify(refused.body), new RegExp(bobGithub), "the refusal carries no token");
  assert.deepEqual(s.registry.threads.threads().map((x) => x.title), [], "no thread or pylon was made");
  assert.deepEqual(s.pylonSecrets, [], "nothing was handed to the probe");

  await s.call("DELETE", "/v1/logins/github");
  const neither = await s.call("POST", "/v1/threads", { project: "mono", claude: "bob's work" });
  assert.match(neither.body.error, /has no Claude or GitHub login.*nexus login claude and nexus login github/);
});

test("an owner's grant boots with the pylon's own value or a stand-in, never the node's value", () => {
  const secrets = nodeSecrets({ value: (name) => name === "GH_TOKEN" ? "ghp_theNodesOwnToken" : undefined, names: () => ["GH_TOKEN"] });
  const pylon = "pylon-bob" as PylonId;
  assert.equal(secrets.value("GH_TOKEN", pylon), "ghp_theNodesOwnToken", "a project's grant reads the node's file as before");
  const standIn = secrets.value("GH_TOKEN", pylon, true);
  assert.notEqual(standIn, "ghp_theNodesOwnToken", "an owner's grant with no value handed over does not take the node's");
  assert.ok(standIn !== undefined && standIn.length > 0, "and boots with a stand-in until the handoff");
  secrets.holdFor(pylon, "GH_TOKEN", bobGithub);
  assert.equal(secrets.value("GH_TOKEN", pylon, true), bobGithub);
});

test("a probe that restarted is handed each owner's values again, for that owner's pylons only", async (t) => {
  const s = await shared(t);
  const pylons: Record<string, PylonId> = {};
  for (const [who, answer, claude, github] of [["alice", tailnet.alice, "sk-ant-oat01-alice-made-up", "ghp_aliceMadeUp"], ["bob", tailnet.bob, bobClaude, bobGithub]] as const) {
    s.as(answer);
    await s.call("PUT", "/v1/logins/claude", { token: claude });
    await s.call("PUT", "/v1/logins/github", { token: github });
    pylons[who] = (await s.call("POST", "/v1/threads", { project: "mono", claude: `${who}'s work` })).body.pylonId;
  }
  const owners = s.owners!;
  const node = "rj-firebat" as NodeName;
  const handed = async (probeBootId: string, phase: "booting" | "running") => {
    s.pylonSecrets.length = 0;
    owners.observed(node, { probeBootId, pylons: Object.values(pylons).map((pylonId) => ({ pylonId, phase, bootedAt: "2027-01-01T00:00:00Z" }) as NodeObservation["pylons"][number]) });
    await owners.close();
    return s.pylonSecrets.map(([pylon, name, value]) => `${pylon} ${name} ${value}`).sort();
  };
  const both = [
    `${pylons.alice} CLAUDE_CODE_OAUTH_TOKEN sk-ant-oat01-alice-made-up`, `${pylons.alice} GH_TOKEN ghp_aliceMadeUp`, `${pylons.alice} NEXUS_CHATGPT_TOKEN ${chatgptSignedOut}`,
    `${pylons.bob} CLAUDE_CODE_OAUTH_TOKEN ${bobClaude}`, `${pylons.bob} GH_TOKEN ${bobGithub}`, `${pylons.bob} NEXUS_CHATGPT_TOKEN ${chatgptSignedOut}`,
  ].sort();
  assert.deepEqual(await handed("boot-1", "booting"), both, "a pylon still booting is handed its own values");
  assert.deepEqual(await handed("boot-1", "booting"), both, "and again while it boots, since its boot may have read them before they came");
  assert.deepEqual(await handed("boot-1", "running"), both, "and once more when it runs, where the probe swaps them in");
  assert.deepEqual(await handed("boot-1", "running"), [], "then not again on the same probe boot");
  assert.deepEqual(await handed("boot-2", "running"), both, "a probe that restarted is handed them again");
  assert.ok(s.logged.every((line) => !line.includes(bobGithub) && !line.includes(bobClaude)), "no log line holds a token");
});

test("a solo install boots with the project's grants, the node's values and the configured git identity", async (t) => {
  const s = await testApi(t);
  assert.equal((await s.call("POST", "/v1/projects", { ...mono, gitIdentity: { name: "Project", email: "project@example.com" } })).status, 201);
  assert.equal((await s.call("POST", "/v1/images", image)).status, 201);
  s.registry.images.setCurrentImage(image.id as ImageId);
  const started = await s.call("POST", "/v1/threads", { project: "mono", claude: "work" });
  assert.equal(started.status, 201);
  const { boot } = s.registry.threads.pylon(started.body.pylonId)!;
  assert.deepEqual(boot.network.secrets, mono.secrets);
  assert.deepEqual(boot.gitIdentity, { name: "Project", email: "project@example.com" });
  assert.deepEqual(s.pylonSecrets, []);
});

test("a shared install starts no pylon on a node whose probe would fall back to its secret file", async (t) => {
  const s = await shared(t);
  await s.call("PUT", "/v1/logins/claude", { token: "sk-ant-oat01-alice-made-up" });
  await s.call("PUT", "/v1/logins/github", { token: "ghp_aliceMadeUp" });
  const { ownerGrants: _, ...olderProbe } = testObservation("rj-firebat" as NodeName, { artifacts: [image.id] });
  s.registry.threads.ingested(olderProbe, []);
  const refused = await s.call("POST", "/v1/threads", { project: "mono", claude: "alice's work" });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "probe-too-old");
  s.registry.threads.ingested(testObservation("rj-firebat" as NodeName, { artifacts: [image.id], ownerGrants: true }), []);
  assert.equal((await s.call("POST", "/v1/threads", { project: "mono", claude: "alice's work" })).status, 201);
});

/** How many values one handoff puts: one for each owner grant. */
const perHandoff = Object.keys(ownerGrants).length;

/** A registry of `rows`, each a pylon with its thread, as the handoffs read the pylons on a node. */
const threadsOf = (rows: readonly { pylon: unknown; thread: { status: string; owner: Person } }[]) =>
  ({ threads: { pylonsWithThreadsOn: () => rows, pylonsWithStatusOn: () => rows.map(({ pylon, thread }) => ({ pylon, status: thread.status })) } }) as never;
const noSetups = { frozen: async () => ({ files: [], bundle: null }), bundleArchive: async () => null };

/** ownerLogins over one pylon of bob's on one node, whose login reads wait for `gate` while it is set. */
function onePylon() {
  const node = "n1" as NodeName;
  const pylonId = "pylon-th-000000000001" as PylonId;
  const puts: string[] = [];
  const logged: string[] = [];
  let gate: Promise<void> | null = null;
  let failing = false;
  let refusing = false;
  const owners = ownerLogins({
    registry: threadsOf([{ pylon: { pylonId, boot: { network: { secrets: Object.values(ownerGrants) } } }, thread: { status: "active", owner: bob } }]),
    logins: { async owned() {
      await gate;
      if (failing) throw new Error("the logins of bob@example.com cannot be read: EACCES");
      return { claude: bobClaude, github: { token: bobGithub, identity: bobIdentity }, hosts: [], secrets: [] };
    }, chatgpt: () => ({}) as never, refreshGithubApp: async () => ({ kind: "unchanged" as const }) },
    setups: noSetups,
    probes: new Map([[node, { async putPylonSecret(pylon: PylonId, name: string) {
      if (refusing) throw new Error(`PUT /v1/secrets/${name}/pylons/${pylon}: HTTP 503: its running instance was not updated`);
      puts.push(`${pylon} ${name}`);
    }, async putBundle() {}, async dropPylonSecrets() {} }]]),
    log: (message) => { logged.push(message); },
  });
  const observe = (phase: "booting" | "stopped" | "running", bootedAt = "2027-01-01T00:00:00Z") =>
    owners.observed(node, { probeBootId: "b1", pylons: [{ pylonId, phase, bootedAt } as NodeObservation["pylons"][number]] });
  return { owners, observe, puts, logged, hold() { let open!: () => void; gate = new Promise((r) => { open = r; }); return () => { gate = null; open(); }; }, fail(on: boolean) { failing = on; }, refuse(on: boolean) { refusing = on; } };
}

test("a snapshot taken while a handoff was in flight never settles it, so a boot that read the stand-in is handed its values again", async () => {
  const o = onePylon();
  const release = o.hold();
  o.observe("stopped");
  o.observe("stopped");
  release();
  await o.owners.close();
  assert.equal(o.puts.length, perHandoff, "one handoff of each value");
  o.observe("booting");
  await o.owners.close();
  assert.equal(o.puts.length, 2 * perHandoff, "the pylon woke while its values were on the way, so it is handed them again");
  o.observe("running", "2027-01-01T00:05:00Z");
  await o.owners.close();
  o.observe("running", "2027-01-01T00:05:00Z");
  await o.owners.close();
  const settledAt = o.puts.length;
  o.observe("running", "2027-01-01T00:05:00Z");
  await o.owners.close();
  assert.equal(o.puts.length, settledAt, "once running on the boot it ran on when they were handed, they are in use");
});

test("a login file that cannot be read is logged and read again on the next snapshot", async () => {
  const o = onePylon();
  o.fail(true);
  o.observe("running");
  await o.owners.close();
  assert.deepEqual(o.puts, []);
  assert.match(o.logged.join("\n"), /could not be read: the logins of bob@example\.com cannot be read: EACCES/);
  o.fail(false);
  o.observe("running");
  await o.owners.close();
  assert.equal(o.puts.length, perHandoff);
});

test("placement on a shared install passes by a node whose probe would fall back to its secret file, as a move does", async (t) => {
  const s = await shared(t);
  await s.call("PUT", "/v1/logins/claude", { token: "sk-ant-oat01-alice-made-up" });
  await s.call("PUT", "/v1/logins/github", { token: "ghp_aliceMadeUp" });
  observeNode(s, "older", { total: 64, committed: 0 });
  const { ownerGrants: _, ...older } = s.registry.nodes.node("older" as NodeName)!.observation!;
  s.registry.threads.ingested(older, []);
  const refused = await s.call("POST", "/v1/threads", { project: "mono", claude: "alice's work", node: "auto" });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /older has a probe that would boot an owner's logins from its secret file/);
  observeNode(s, "newer", { total: 64, committed: 0 });
  const placed = await s.call("POST", "/v1/threads", { project: "mono", claude: "alice's work", node: "auto" });
  assert.equal(placed.status, 201);
  assert.equal(s.registry.threads.pylon(placed.body.pylonId)!.node, "newer");
});

test("a value the probe could not swap into the running pylon is handed again on the next snapshot, not settled", async () => {
  const o = onePylon();
  o.refuse(true);
  o.observe("running");
  await o.owners.close();
  o.observe("running");
  await o.owners.close();
  assert.deepEqual(o.puts, [], "every put was refused");
  assert.match(o.logged.join("\n"), /handing bob@example\.com's logins to .* failed: .*503/);
  o.refuse(false);
  o.observe("running");
  await o.owners.close();
  assert.equal(o.puts.length, perHandoff, "the next snapshot hands them again");
  o.observe("running");
  await o.owners.close();
  assert.equal(o.puts.length, perHandoff, "and once they landed on the same running boot they are in use");
});

test("a shared start refuses a node whose probe has not reported, since whether it keeps owner grants apart is unknown", async (t) => {
  const s = await shared(t);
  await s.call("PUT", "/v1/logins/claude", { token: "sk-ant-oat01-alice-made-up" });
  await s.call("PUT", "/v1/logins/github", { token: "ghp_aliceMadeUp" });
  s.registry.nodes.upsertNode({ name: "fresh" as NodeName, tailnetHost: "fresh.tail.ts.net", tailnetNodeId: "nFRESH" as never });
  const refused = await s.call("POST", "/v1/threads", { project: "mono", claude: "alice's work", node: "fresh" });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /fresh's probe has not reported yet, so whether it keeps an owner's logins from its secret file is unknown/);
  assert.deepEqual(s.pylonSecrets, [], "nothing was handed to it");
});

/** A made-up ChatGPT credential as pi-ai stores one, expiring in `minutes`. */
const chatgptCredential = (access: string, minutes: number) => ({ type: "oauth" as const, access, refresh: `${access}-refresh`, expires: Date.now() + minutes * 60_000, clientId: "app_madeUp", scopes: ["chatgpt.tokens.use.direct"] });

/**
 * OpenAI's token endpoint as pi-ai's refresh calls it, stood in for: each answer is the next of `answers`, a new access
 * token or a status it refuses with. It records each refresh token it was sent.
 */
function standInRefresh(t: { mock: { method: typeof import("node:test").mock.method } }, answers: (string | number)[]) {
  const sent: Record<string, string>[] = [];
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) !== "https://auth.openai.com/api/accounts/oauth/token") return realFetch(input, init);
    sent.push(Object.fromEntries(new URLSearchParams(String(init?.body))));
    const next = answers.shift();
    if (typeof next === "number") return Response.json({ error: "invalid_grant", error_description: "made-up-refresh-echo" }, { status: next });
    return Response.json({ access_token: next, refresh_token: `${next}-refresh`, scope: "chatgpt.tokens.use.direct", expires_in: 3600 });
  });
  return sent;
}

/**
 * ownerLogins over bob's running pylon, bob's stopped one, bob's pylon from before the chatgpt grant, and alice's running
 * one, on one node whose probe refuses a pylon's puts while it is in `refusing`.
 */
async function threePeoplesPylons(t: import("node:test").TestContext) {
  const node = "n1" as NodeName;
  const pylon = (id: string) => `pylon-th-${id.padStart(12, "0")}` as PylonId;
  const [bobRunning, bobStopped, bobOlder, aliceRunning] = [pylon("b1"), pylon("b2"), pylon("b3"), pylon("a1")];
  const granted = { network: { secrets: Object.values(ownerGrants) } };
  const rows = [
    { pylon: { pylonId: bobRunning, boot: granted }, thread: { status: "active", owner: bob } },
    { pylon: { pylonId: bobStopped, boot: granted }, thread: { status: "active", owner: bob } },
    { pylon: { pylonId: bobOlder, boot: { network: { secrets: [ownerGrants.claude, ownerGrants.github] } } }, thread: { status: "active", owner: bob } },
    { pylon: { pylonId: aliceRunning, boot: granted }, thread: { status: "active", owner: alice } },
  ];
  const logins = loginStore(join(dir, randomUUID()));
  for (const person of [alice, bob]) {
    await logins.set(person, { kind: "claude", token: `sk-ant-oat01-${person}-made-up` });
    await logins.set(person, { kind: "github", token: `ghp_${person.slice(0, 3)}MadeUp`, identity: bobIdentity });
  }
  const puts: string[] = [];
  const refusing = new Set<PylonId>();
  let gate: Promise<void> | null = null;
  const logged: string[] = [];
  const owners = ownerLogins({
    registry: threadsOf(rows), logins, setups: noSetups,
    probes: new Map([[node, { async putPylonSecret(pylonId: PylonId, name: string, value: string) {
      if (refusing.has(pylonId)) throw new Error(`PUT /v1/secrets/${name}/pylons/${pylonId}: HTTP 503`);
      if (name === ownerGrants.chatgpt.name) await gate;
      if (name === ownerGrants.chatgpt.name) puts.push(`${pylonId} ${value}`);
    }, async putBundle() {}, async dropPylonSecrets() {} }]]),
    log: (message) => { logged.push(message); },
  });
  t.after(() => owners.close());
  const phases = { [bobRunning]: "running", [bobStopped]: "stopped", [bobOlder]: "running", [aliceRunning]: "running" } as const;
  /** One snapshot, after which every handoff it set off has run. */
  const snapshot = async () => {
    owners.observed(node, { probeBootId: "b1", pylons: Object.entries(phases).map(([pylonId, phase]) => ({ pylonId, phase, bootedAt: "2027-01-01T00:00:00Z" }) as NodeObservation["pylons"][number]) });
    await owners.close();
  };
  const handed = () => puts.splice(0).sort();
  /** Holds every ChatGPT put until the function it answers is called. */
  const hold = () => { let open!: () => void; gate = new Promise((resolve) => { open = resolve; }); return () => { gate = null; open(); }; };
  return { owners, logins, snapshot, handed, refusing, logged, hold, pylons: { bobRunning, bobStopped, bobOlder, aliceRunning } };
}

test("two people's pylons hold their own ChatGPT tokens, and a refreshed one reaches every pylon of its owner, running or stopped, and no other", async (t) => {
  const p = await threePeoplesPylons(t);
  await p.logins.signedIn(alice, async () => chatgptCredential("made-up-alice-1", 60));
  await p.logins.signedIn(bob, async () => chatgptCredential("made-up-bob-1", 5));
  await p.snapshot();
  assert.deepEqual(p.handed(), [`${p.pylons.aliceRunning} made-up-alice-1`, `${p.pylons.bobRunning} made-up-bob-1`, `${p.pylons.bobStopped} made-up-bob-1`].sort(), "each pylon holds its owner's token, and the pylon from before the grant none");
  await p.snapshot();
  assert.deepEqual(p.handed(), [], "a snapshot that shows them in use settles them");
  const sent = standInRefresh(t, ["made-up-bob-2"]);
  await p.owners.refreshChatgpt([alice, bob]);
  await p.owners.close();
  assert.deepEqual(sent.map((body) => [body.grant_type, body.client_id, body.refresh_token, body.resource]), [["refresh_token", "app_madeUp", "made-up-bob-1-refresh", "https://api.openai.com/v1"]], "only bob's token, with five minutes left, is refreshed");
  assert.deepEqual(p.handed(), [`${p.pylons.bobRunning} made-up-bob-2`, `${p.pylons.bobStopped} made-up-bob-2`].sort(), "both of bob's pylons get the new token, and alice's nothing");
  assert.equal((await p.logins.owned(bob)).chatgpt, "made-up-bob-2");
  assert.match(p.logged.join("\n"), /refreshed bob@example\.com's ChatGPT login, and hands the new token to their pylons/);
  assert.ok(!p.logged.join("\n").includes("made-up"), "no log line carries a token");
  await p.owners.refreshChatgpt([alice, bob]);
  await p.owners.close();
  assert.deepEqual(p.handed(), [], "a pass with nothing to refresh hands nothing");
});

test("a handoff of a refreshed token that fails is handed again at each snapshot until one shows it in use", async (t) => {
  const p = await threePeoplesPylons(t);
  await p.logins.signedIn(bob, async () => chatgptCredential("made-up-bob-1", 5));
  await p.snapshot();
  await p.snapshot();
  p.handed();
  standInRefresh(t, ["made-up-bob-2"]);
  p.refusing.add(p.pylons.bobStopped);
  await p.owners.refreshChatgpt([bob]);
  await p.owners.close();
  assert.deepEqual(p.handed(), [`${p.pylons.bobRunning} made-up-bob-2`]);
  assert.match(p.logged.join("\n"), new RegExp(`handing bob@example\\.com's logins to ${p.pylons.bobStopped} on n1 failed`));
  await p.snapshot();
  assert.deepEqual(p.handed(), [], "the probe still refuses");
  p.refusing.clear();
  await p.snapshot();
  assert.deepEqual(p.handed(), [`${p.pylons.bobStopped} made-up-bob-2`], "the next snapshot hands it again");
  await p.snapshot();
  await p.snapshot();
  assert.deepEqual(p.handed(), [], "once a snapshot shows it in use, it is settled");
});

test("a refresh OpenAI refuses for good marks the login broken, which nexus logins names, and the owner's pylons hold no token of theirs", async (t) => {
  const p = await threePeoplesPylons(t);
  await p.logins.signedIn(bob, async () => chatgptCredential("made-up-bob-1", 5));
  await p.snapshot();
  await p.snapshot();
  p.handed();
  const sent = standInRefresh(t, [503, 400]);
  await p.owners.refreshChatgpt([bob]);
  await p.owners.close();
  assert.deepEqual(await p.logins.broken(bob), {}, "a 503 may pass");
  assert.deepEqual(p.handed(), []);
  await p.owners.refreshChatgpt([bob]);
  await p.owners.close();
  assert.equal(sent.length, 2, "the next pass tries again");
  assert.equal((await p.logins.broken(bob)).chatgpt?.why, "OpenAI refused to refresh it with 400");
  assert.deepEqual(p.handed(), [`${p.pylons.bobRunning} ${chatgptSignedOut}`, `${p.pylons.bobStopped} ${chatgptSignedOut}`].sort(), "each of bob's pylons holds the stand-in, which OpenAI refuses");
  const log = p.logged.join("\n");
  assert.match(log, /bob@example\.com's ChatGPT login is broken, as OpenAI refused to refresh it with 400\. Their Codex sessions are refused until they run nexus login chatgpt/);
  assert.ok(!/made-up/.test(log), "no log line carries a token or OpenAI's answer");
  await p.owners.refreshChatgpt([bob]);
  await p.owners.close();
  assert.equal(sent.length, 2, "a broken login is not refreshed again");
});

test("a person without a ChatGPT login starts a Claude thread as before, and their pylon carries the grant and holds the stand-in", async (t) => {
  const s = await shared(t);
  await s.call("PUT", "/v1/logins/claude", { token: "sk-ant-oat01-alice-made-up" });
  await s.call("PUT", "/v1/logins/github", { token: "ghp_aliceMadeUp" });
  const started = await s.call("POST", "/v1/threads", { project: "mono", claude: "alice's work" });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  assert.ok(s.registry.threads.pylon(started.body.pylonId)!.boot.network.secrets.some((grant) => grant.name === "NEXUS_CHATGPT_TOKEN" && grant.owner === true), "a sign-in after the start still reaches the pylon");
  assert.deepEqual(s.pylonSecrets.filter(([pylon, name]) => pylon === started.body.pylonId && name === "NEXUS_CHATGPT_TOKEN").map(([, , value]) => value), [chatgptSignedOut]);
});

test("a logout while a refreshed token is on its way still reaches the pylons, which end on the placeholder", async (t) => {
  const p = await threePeoplesPylons(t);
  await p.logins.signedIn(bob, async () => chatgptCredential("made-up-bob-1", 60));
  await p.snapshot();
  await p.snapshot();
  p.handed();
  const release = p.hold();
  await p.logins.signedIn(bob, async () => chatgptCredential("made-up-bob-2", 60));
  p.owners.chatgptChanged(bob);
  await new Promise((resolve) => setImmediate(resolve));
  await p.logins.remove(bob, "chatgpt");
  p.owners.chatgptChanged(bob);
  release();
  await p.owners.close();
  for (let i = 0; i < 3; i++) await p.snapshot();
  const last = new Map(p.handed().map((put) => put.split(" ") as [string, string]));
  assert.deepEqual(Object.fromEntries(last), { [p.pylons.bobRunning]: chatgptSignedOut, [p.pylons.bobStopped]: chatgptSignedOut });
});

test("a logout while a refreshed token is on its way reaches the pylons of an owner who lacks another login too", async (t) => {
  const p = await threePeoplesPylons(t);
  await p.logins.remove(bob, "claude");
  await p.logins.signedIn(bob, async () => chatgptCredential("made-up-bob-1", 60));
  await p.snapshot();
  await p.snapshot();
  p.handed();
  const release = p.hold();
  await p.logins.signedIn(bob, async () => chatgptCredential("made-up-bob-2", 60));
  p.owners.chatgptChanged(bob);
  await new Promise((resolve) => setImmediate(resolve));
  await p.logins.remove(bob, "chatgpt");
  p.owners.chatgptChanged(bob);
  release();
  await p.owners.close();
  for (let i = 0; i < 3; i++) await p.snapshot();
  const last = new Map(p.handed().map((put) => put.split(" ") as [string, string]));
  assert.deepEqual(Object.fromEntries(last), { [p.pylons.bobRunning]: chatgptSignedOut, [p.pylons.bobStopped]: chatgptSignedOut });
});

test("a GitHub App token within ten minutes of expiry is renewed and pushed to its owner's pylons only, and a failed renewal marks it broken and clears the owner's pylons", async (t) => {
  const baseNow = Date.UTC(2026, 11, 1, 12, 0, 0);
  let now = baseNow;
  const node = "n1" as NodeName;
  const bobRunning = "pylon-bob-run" as PylonId;
  const bobStopped = "pylon-bob-stop" as PylonId;
  const aliceRunning = "pylon-alice-run" as PylonId;
  const row = (pylonId: PylonId, owner: Person) => ({
    thread: { owner, status: "active" },
    pylon: { pylonId, boot: { network: { secrets: [ownerGrants.claude, ownerGrants.github, ownerGrants.chatgpt] } } },
  });
  const rows = [row(bobRunning, bob), row(bobStopped, bob), row(aliceRunning, alice)];
  const logins = loginStore(join(dir, randomUUID()));
  await logins.set(alice, { kind: "claude", token: "sk-ant-oat01-alice-made-up" });
  await logins.set(bob, { kind: "claude", token: "sk-ant-oat01-bob-made-up" });
  await logins.setGithubApp(alice, { accessToken: "ghu_alice_1", expiresAt: baseNow + 60 * 60_000, refreshToken: "ghr_alice_1" }, { name: "Alice", email: "1+alice@users.noreply.github.com" });
  await logins.setGithubApp(bob, { accessToken: "ghu_bob_1", expiresAt: baseNow + 5 * 60_000, refreshToken: "ghr_bob_1" }, bobIdentity);

  const ghPuts: string[] = [];
  const logged: string[] = [];
  const refreshCalls: string[] = [];
  let nextRefresh: (rt: string) => Promise<GithubOAuthCredential> = async (rt) => {
    refreshCalls.push(rt);
    return { accessToken: "ghu_bob_2", expiresAt: now + 8 * 60 * 60_000, refreshToken: "ghr_bob_2" };
  };
  const owners = ownerLogins({
    registry: threadsOf(rows),
    logins,
    setups: noSetups,
    probes: new Map([[node, {
      async putPylonSecret(pylonId: PylonId, name: string, value: string) {
        if (name === ownerGrants.github.name) ghPuts.push(`${pylonId} ${value}`);
      },
      async putBundle() {},
      async dropPylonSecrets() {},
    }]]),
    log: (m) => { logged.push(m); },
    githubRefresh: (rt) => nextRefresh(rt),
    now: () => now,
  });
  t.after(() => owners.close());
  const snapshot = async () => {
    owners.observed(node, {
      probeBootId: "b1",
      pylons: [
        { pylonId: bobRunning, phase: "running", bootedAt: "2027-01-01T00:00:00Z" } as NodeObservation["pylons"][number],
        { pylonId: bobStopped, phase: "stopped", checkpoint: null, sessions: null } as NodeObservation["pylons"][number],
        { pylonId: aliceRunning, phase: "running", bootedAt: "2027-01-01T00:00:00Z" } as NodeObservation["pylons"][number],
      ],
    });
    await owners.close();
  };
  const take = () => ghPuts.splice(0).sort();

  await snapshot();
  assert.deepEqual(take(), [`${aliceRunning} ghu_alice_1`, `${bobRunning} ghu_bob_1`, `${bobStopped} ghu_bob_1`].sort());
  await snapshot();
  assert.deepEqual(take(), [], "settled after confirming snapshot");

  // Bob's token has 5 min left (within 10 min lead); Alice's has 60 min left.
  await owners.refreshGithub([alice, bob]);
  await owners.close();
  assert.deepEqual(refreshCalls, ["ghr_bob_1"], "only bob's expiring token is renewed");
  assert.deepEqual(take(), [`${bobRunning} ghu_bob_2`, `${bobStopped} ghu_bob_2`].sort(), "pushed to bob's running and stopped pylons only, never alice's");
  assert.equal((await logins.owned(bob)).github?.token, "ghu_bob_2");
  assert.equal((await logins.owned(alice)).github?.token, "ghu_alice_1");
  assert.ok(!logged.join("\n").includes("ghu_") && !logged.join("\n").includes("ghr_"), "no log line carries a token");

  // Advance close to bob's next expiry: transient 503 retries later without marking broken.
  now += 7 * 60 * 60_000 + 55 * 60_000;
  nextRefresh = async () => { throw new Error("GitHub token refresh failed: HTTP 503"); };
  await owners.refreshGithub([bob]);
  await owners.close();
  assert.deepEqual(await logins.broken(bob), {}, "transient failure does not mark login broken");
  assert.deepEqual(take(), []);

  // Permanent refusal marks bob's GitHub login broken and clears his pylons.
  nextRefresh = async () => { throw new GithubRefreshRefused("GitHub refused to refresh it with bad_refresh_token"); };
  await owners.refreshGithub([bob]);
  await owners.close();
  assert.equal((await logins.broken(bob)).github?.why, "GitHub refused to refresh it with bad_refresh_token");
  assert.equal((await logins.owned(bob)).github, undefined);
  assert.deepEqual(take(), [`${bobRunning} ${githubSignedOut}`, `${bobStopped} ${githubSignedOut}`].sort(), "bob's pylons hold no live token once broken");
  assert.equal((await logins.owned(alice)).github?.token, "ghu_alice_1", "alice is unaffected");

  // Re-sign bob in, confirm live push, then log bob out: his pylons must immediately clear to githubSignedOut.
  await logins.setGithubApp(bob, { accessToken: "ghu_bob_3", expiresAt: now + 8 * 60 * 60_000, refreshToken: "ghr_bob_3" }, bobIdentity);
  owners.githubChanged(bob);
  await owners.close();
  assert.deepEqual(take(), [`${bobRunning} ghu_bob_3`, `${bobStopped} ghu_bob_3`].sort());
  await snapshot();
  assert.deepEqual(take(), []);
  await logins.remove(bob, "github");
  owners.githubChanged(bob);
  await owners.close();
  assert.deepEqual(take(), [`${bobRunning} ${githubSignedOut}`, `${bobStopped} ${githubSignedOut}`].sort(), "logging out clears bob's running and stopped pylons immediately");
  assert.equal((await logins.owned(alice)).github?.token, "ghu_alice_1", "alice is still unaffected");
});

/** Settles after `ms`, as a probe or a token endpoint answers after a round trip. */
const roundTrip = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("a node's pylons are handed eight at a time, each one's values side by side, reading each owner's store once a pass, and a node with nothing to hand reads no thread", async (t) => {
  const node = "n1" as NodeName;
  const granted = { network: { secrets: Object.values(ownerGrants) } };
  const rows = [
    ...Array.from({ length: 20 }, (_, i) => ({ pylon: { pylonId: `pylon-th-${String(i).padStart(12, "0")}` as PylonId, boot: granted }, thread: { status: "active", owner: i % 2 === 0 ? alice : bob } })),
    { pylon: { pylonId: "pylon-th-deleted000001" as PylonId, boot: granted }, thread: { status: "deleted", owner: alice } },
  ];
  let heavyReads = 0;
  const registry = { threads: { pylonsWithThreadsOn: () => { heavyReads++; return rows; }, pylonsWithStatusOn: () => rows.map(({ pylon, thread }) => ({ pylon, status: thread.status })) } } as never;
  const reads = new Map<Person, number>();
  const pylonsInFlight = new Map<PylonId, number>();
  let mostPylons = 0;
  let mostPerPylon = 0;
  const owners = ownerLogins({
    registry,
    logins: {
      async owned(owner) {
        reads.set(owner, (reads.get(owner) ?? 0) + 1);
        return { claude: `sk-ant-oat01-${owner}`, github: { token: `ghp_${owner}`, identity: bobIdentity }, chatgpt: `chatgpt-${owner}`, hosts: [], secrets: [] };
      },
      chatgpt: () => ({}) as never, refreshGithubApp: async () => ({ kind: "unchanged" as const }),
    },
    setups: noSetups,
    probes: new Map([[node, {
      async putPylonSecret(pylonId: PylonId) {
        pylonsInFlight.set(pylonId, (pylonsInFlight.get(pylonId) ?? 0) + 1);
        mostPylons = Math.max(mostPylons, pylonsInFlight.size);
        mostPerPylon = Math.max(mostPerPylon, pylonsInFlight.get(pylonId)!);
        await roundTrip(5);
        const left = pylonsInFlight.get(pylonId)! - 1;
        if (left === 0) pylonsInFlight.delete(pylonId);
        else pylonsInFlight.set(pylonId, left);
      },
      async putBundle() {}, async dropPylonSecrets() {},
    }]]),
    log: assert.fail,
  });
  t.after(() => owners.close());
  const snapshot = async () => {
    owners.observed(node, { probeBootId: "b1", pylons: rows.slice(0, 20).map(({ pylon }) => ({ pylonId: pylon.pylonId, phase: "running", bootedAt: "2027-01-01T00:00:00Z" }) as NodeObservation["pylons"][number]) });
    await owners.close();
  };
  await snapshot();
  assert.equal(mostPylons, 8, "eight pylons at a time");
  assert.equal(mostPerPylon, Object.values(ownerGrants).length, "a pylon's values go side by side");
  assert.deepEqual(Object.fromEntries(reads), { [alice]: 1, [bob]: 1 }, "each owner's store is read once for their ten pylons");
  await snapshot();
  assert.equal(heavyReads, 2, "the second snapshot settles every handoff");
  await snapshot();
  assert.equal(heavyReads, 2, "every pylon is settled, or deleted, so the threads are not read");
});

test("a refresh of everyone's logins refreshes ChatGPT and GitHub side by side, eight people at a time each", async (t) => {
  const everyone = Array.from({ length: 20 }, (_, i) => `person-${i}@example.com` as Person);
  const inFlight = { chatgpt: 0, github: 0 };
  const most = { chatgpt: 0, github: 0, both: 0 };
  const call = async (kind: "chatgpt" | "github") => {
    inFlight[kind]++;
    most[kind] = Math.max(most[kind], inFlight[kind]);
    most.both = Math.max(most.both, inFlight.chatgpt + inFlight.github);
    await roundTrip(5);
    inFlight[kind]--;
  };
  const owners = ownerLogins({
    registry: threadsOf([]),
    logins: {
      owned: async () => ({ chatgpt: "same", hosts: [], secrets: [] }),
      chatgpt: () => ({}) as never,
      async refreshGithubApp() { await call("github"); return { kind: "unchanged" as const }; },
    },
    setups: noSetups,
    probes: new Map(),
    log: assert.fail,
    access: async () => { await call("chatgpt"); return "same"; },
    githubRefresh: () => Promise.reject(new Error("unused")),
  });
  t.after(() => owners.close());
  await owners.refreshAll(everyone);
  assert.deepEqual(most, { chatgpt: 8, github: 8, both: 16 });
});

test("a handoff one of whose puts fails ends only once every other put of it settled", async (t) => {
  const node = "n1" as NodeName;
  const pylonId = "pylon-th-000000000001" as PylonId;
  const landed: string[] = [];
  const logged: string[] = [];
  const owners = ownerLogins({
    registry: threadsOf([]), logins: { owned: async () => { throw new Error("unused"); }, chatgpt: () => ({}) as never, refreshGithubApp: async () => ({ kind: "unchanged" as const }) },
    setups: noSetups,
    probes: new Map([[node, {
      async putPylonSecret(_pylon: PylonId, name: string) {
        if (name === ownerGrants.claude.name) throw new Error("HTTP 503");
        await roundTrip(20);
        landed.push(name);
      },
      async putBundle() {}, async dropPylonSecrets() {},
    }]]),
    log: (message) => { logged.push(message); },
  });
  t.after(() => owners.close());
  await owners.hand(node, pylonId, bob, { claude: bobClaude, github: { token: bobGithub, identity: bobIdentity }, chatgpt: "made-up", hosts: [], secrets: [] });
  assert.deepEqual(landed.sort(), [ownerGrants.chatgpt.name, ownerGrants.github.name].sort(), "the other puts landed before the handoff ended");
  assert.match(logged.join("\n"), /handing bob@example\.com's logins to pylon-th-000000000001 on n1 failed: HTTP 503/);
});

test("a GitHub logout while a pass reads the owner's logins is not undone by that read, so the pylon ends on the signed-out stand-in", async (t) => {
  const node = "n1" as NodeName;
  const pylonId = "pylon-th-000000000001" as PylonId;
  const githubPuts: string[] = [];
  let loggedOut = false;
  const reading = Promise.withResolvers<void>();
  let blocked: Promise<void> | null = reading.promise;
  const read = Promise.withResolvers<void>();
  const owners = ownerLogins({
    registry: threadsOf([{ pylon: { pylonId, boot: { network: { secrets: Object.values(ownerGrants) } } }, thread: { status: "active", owner: bob } }]),
    logins: {
      async owned() {
        // The first read takes what is stored before the logout, and lands only after it.
        const github = loggedOut ? undefined : { token: bobGithub, identity: bobIdentity };
        if (blocked !== null) { const wait = blocked; blocked = null; read.resolve(); await wait; }
        return { claude: bobClaude, ...github === undefined ? {} : { github }, chatgpt: "made-up", hosts: [], secrets: [] };
      },
      chatgpt: () => ({}) as never, refreshGithubApp: async () => ({ kind: "unchanged" as const }),
    },
    setups: noSetups,
    probes: new Map([[node, {
      async putPylonSecret(_pylon: PylonId, name: string, value: string) { if (name === ownerGrants.github.name) githubPuts.push(value); },
      async putBundle() {}, async dropPylonSecrets() {},
    }]]),
    log: () => {},
  });
  t.after(() => owners.close());
  owners.observed(node, { probeBootId: "b1", pylons: [{ pylonId, phase: "running", bootedAt: "2027-01-01T00:00:00Z" } as NodeObservation["pylons"][number]] });
  await read.promise;
  loggedOut = true;
  owners.githubChanged(bob);
  reading.resolve();
  await owners.close();
  assert.deepEqual(githubPuts, [githubSignedOut], "the read from before the logout hands nothing, and the rerun hands the stand-in");
});
