import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { request, type IncomingMessage } from "node:http";
import { aliceLogin as alice, bobLogin as bob, callerOfAnswer as answer, dir, phone, sharedApi, testApi } from "../../test-support/api-kit.ts";
import { tailnet } from "../../test-support/people.ts";
import { githubIdentity, loginStore, NoGithubIdentity } from "../logins.ts";
import { chatgptRedirect } from "../../contract/logins.ts";
import type { Credential } from "@earendil-works/pi-ai";
import { chatgptLogins, chatgptSignInMs, codexPasted, githubLogins, type ChatgptSignInFlow } from "../login-flows.ts";
import type { CodexLogin } from "../harness/credentials.ts";
import { codexSignedOut } from "../../protocol/secret-grants.ts";
import type { AntigravityLogins } from "../antigravity-login.ts";
import type { GitHubDeviceFlow } from "../github-app.ts";
import type { GitIdentity } from "../../protocol/spawn.ts";
import { harnesses, type HarnessDefinition } from "../../protocol/harnesses.ts";
import type { Person, TailnetNodeId } from "../../foundation/ids.ts";

/** The control plane's own node, as whois would name it were it owned by alice. */
const controlAsAlice = answer({ ...tailnet.alice, Node: { ...tailnet.alice.Node, StableID: "nFIREBAT" as TailnetNodeId } });

const aliceToken = "sk-ant-oat01-alice-made-up-0000";
const bobToken = "ghp_bobMadeUp0000";
const none = { claude: false, github: false, chatgpt: false };

async function shared(t: Parameters<typeof testApi>[0], options: Partial<Parameters<typeof testApi>[1]> = {}) {
  const store = join(dir, randomUUID());
  const s = await sharedApi(t, { logins: loginStore(store), ...options });
  const bodies: string[] = [];
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await s.call(method, path, body);
    bodies.push(JSON.stringify(r.body));
    return r;
  };
  return { ...s, store, call, bodies };
}

test("a person sets and removes only their own logins, and each sees only their own", async (t) => {
  const s = await shared(t);
  assert.deepEqual((await s.call("PUT", "/v1/logins/claude", { token: aliceToken })).body, { person: alice, set: { claude: true, github: false, chatgpt: false }, broken: {} });
  s.as(tailnet.bob);
  assert.deepEqual((await s.call("GET", "/v1/logins")).body, { person: bob, set: none, broken: {} }, "bob does not see alice's login as his");
  assert.deepEqual((await s.call("PUT", "/v1/logins/github", { token: bobToken })).body, { person: bob, set: { claude: false, github: true, chatgpt: false }, broken: {} });
  assert.deepEqual((await s.call("DELETE", "/v1/logins/claude")).body, { person: bob, set: { claude: false, github: true, chatgpt: false }, broken: {} }, "bob's remove reaches only his own store");
  s.as(tailnet.alice);
  assert.deepEqual((await s.call("GET", "/v1/logins")).body, { person: alice, set: { claude: true, github: false, chatgpt: false }, broken: {} }, "alice's Claude login outlived bob's remove");
  assert.deepEqual((await s.call("DELETE", "/v1/logins/claude")).body, { person: alice, set: none, broken: {} });
  assert.deepEqual((await s.call("DELETE", "/v1/logins/claude")).body, { person: alice, set: none, broken: {} }, "removing a login that is not set changes nothing");
  s.as(tailnet.bob);
  assert.deepEqual((await s.call("GET", "/v1/logins")).body, { person: bob, set: { claude: false, github: true, chatgpt: false }, broken: {} });
  for (const body of s.bodies) assert.ok(!body.includes(aliceToken) && !body.includes(bobToken), `${body} holds no token`);
});

test("each person's store is one file only its owner reads, which holds their token", async (t) => {
  const s = await shared(t);
  await s.call("PUT", "/v1/logins/claude", { token: ` ${aliceToken}\n` });
  s.as(tailnet.bob);
  await s.call("PUT", "/v1/logins/github", { token: bobToken });
  assert.deepEqual((await readdir(s.store)).sort(), ["alice%40example.com.json", "bob%40example.com.json"]);
  assert.equal((await stat(s.store)).mode & 0o777, 0o700);
  for (const file of await readdir(s.store)) assert.equal((await stat(join(s.store, file))).mode & 0o777, 0o600, `${file} is mode 0600`);
  assert.deepEqual(JSON.parse(await readFile(join(s.store, "alice%40example.com.json"), "utf8")), { claude: aliceToken }, "a pasted token is stored trimmed");
  await s.call("DELETE", "/v1/logins/github");
  assert.deepEqual(await readdir(s.store), ["alice%40example.com.json"], "a person with no login left has no file");
});

test("no node, pylon, tagged device or the control plane reaches the login routes", async (t) => {
  const s = await shared(t);
  // A pylon calls as the node it runs on, so the node's refusal is the pylon's.
  for (const device of [answer(tailnet.node), controlAsAlice]) {
    s.as(device);
    for (const [method, path, body] of [["GET", "/v1/logins"], ["PUT", "/v1/logins/claude", { token: aliceToken }], ["DELETE", "/v1/logins/claude"]] as const) {
      const r = await s.call(method, path, body);
      assert.equal(r.status, 403, `${device.id} ${method} ${path}`);
    }
  }
  s.as(tailnet.alice);
  assert.deepEqual((await s.call("GET", "/v1/logins")).body.set, none, "no device stored a login as alice");
});

test("a refused token is not stored and its refusal never repeats it", async (t) => {
  const s = await shared(t);
  const refusals: [string, string, unknown, number][] = [
    ["PUT", "/v1/logins/github", { token: "ghp-has a space and dashes" }, 400],
    ["PUT", "/v1/logins/claude", { token: "has a space" }, 400],
    ["PUT", "/v1/logins/claude", { token: "x".repeat(4097) }, 400],
    ["PUT", "/v1/logins/claude", { token: 42, extra: "a-secret-value" }, 400],
    ["PUT", "/v1/logins/claude", { "sk-ant-pasted-as-a-key": true }, 400],
    ["PUT", "/v1/logins/codex", { token: aliceToken }, 404],
  ];
  for (const [method, path, body, status] of refusals) {
    const r = await s.call(method, path, body);
    assert.equal(r.status, status, `${path} ${JSON.stringify(body).slice(0, 40)}`);
  }
  const malformed = await s.call("PUT", "/v1/logins/claude", undefined);
  assert.equal(malformed.status, 400);
  for (const body of s.bodies) assert.ok(!/has a space|xxxx|a-secret-value|alice-made-up|sk-ant/.test(body), `${body} repeats no value`);
  assert.deepEqual((await s.call("GET", "/v1/logins")).body.set, none);
});

test("a body that is not JSON is refused without quoting it", async (t) => {
  const s = await shared(t);
  const r = await new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: s.port, method: "PUT", path: "/v1/logins/claude", headers: { host: `127.0.0.1:${s.port}`, "content-type": "application/json" } }, (res: IncomingMessage) => {
      let text = "";
      res.on("data", (c: Buffer) => { text += c; });
      res.on("end", () => resolve({ status: res.statusCode!, text }));
    });
    req.on("error", reject);
    req.end(`{"token": ${aliceToken}}`);
  });
  assert.equal(r.status, 400);
  assert.ok(!r.text.includes("sk-ant"), r.text);
});

test("on a solo install the operator sets their own logins from any person's device", async (t) => {
  const s = await testApi(t);
  s.callAs(phone);
  assert.deepEqual((await s.call("PUT", "/v1/logins/claude", { token: aliceToken })).body, { person: "operator", set: { claude: true, github: false, chatgpt: false }, broken: {} });
  assert.deepEqual((await s.call("GET", "/v1/logins")).body, { person: "operator", set: { claude: true, github: false, chatgpt: false }, broken: {} });
  s.callAs("nFIREBAT" as TailnetNodeId);
  assert.equal((await s.call("GET", "/v1/logins")).status, 403, "the control plane's own node is no person");
});

test("a GitHub token is stored with the identity GitHub gives for it, and one GitHub refuses or cannot be asked about is not stored", async (t) => {
  let github: (token: string) => Promise<GitIdentity> = async () => ({ name: "Bob Builder", email: "2+bob@users.noreply.github.com" });
  const s = await shared(t, { githubIdentity: (token) => github(token) });
  s.as(tailnet.bob);
  assert.equal((await s.call("PUT", "/v1/logins/github", { token: bobToken })).status, 200);
  assert.deepEqual(JSON.parse(await readFile(join(s.store, "bob%40example.com.json"), "utf8")), { github: bobToken, gitIdentity: { name: "Bob Builder", email: "2+bob@users.noreply.github.com" } });
  await s.call("DELETE", "/v1/logins/github");
  for (const [fault, status] of [[new NoGithubIdentity("GitHub refused the token with 401", true), 400], [new NoGithubIdentity("GitHub could not be reached to read whose token it is (TimeoutError)", false), 502]] as const) {
    github = () => Promise.reject(fault);
    const r = await s.call("PUT", "/v1/logins/github", { token: bobToken });
    assert.equal(r.status, status);
    assert.match(r.body.error, /the github token was not stored/);
    assert.deepEqual((await s.call("GET", "/v1/logins")).body.set, none, `${fault.message}: nothing is stored`);
  }
  for (const body of s.bodies) assert.ok(!body.includes(bobToken), `${body} holds no token`);
});

test("GitHub's GET /user gives the account's name and public address, or its login and no-reply address, and never the token in a fault", async () => {
  const answering = (status: number, body: unknown): typeof fetch => async (_url, init) => {
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${bobToken}`);
    return new Response(JSON.stringify(body), { status });
  };
  assert.deepEqual(await githubIdentity(bobToken, answering(200, { id: 2, login: "bob", name: "Bob Builder", email: "bob@example.com" })), { name: "Bob Builder", email: "bob@example.com" });
  assert.deepEqual(await githubIdentity(bobToken, answering(200, { id: 2, login: "bob", name: null, email: null })), { name: "bob", email: "2+bob@users.noreply.github.com" });
  await assert.rejects(githubIdentity(bobToken, answering(401, { message: "Bad credentials" })), (err: unknown) => err instanceof NoGithubIdentity && err.refused && !err.message.includes(bobToken));
  await assert.rejects(githubIdentity(bobToken, answering(500, {})), (err: unknown) => err instanceof NoGithubIdentity && !err.refused);
  await assert.rejects(githubIdentity(bobToken, async () => { throw new TypeError(`fetch failed for ${bobToken}`); }), (err: unknown) => err instanceof NoGithubIdentity && !err.refused && !err.message.includes(bobToken));
});

/** A harness that signs in with a key, as an admin's definition would, and one a shared install does not run. */
const repl: HarnessDefinition = {
  label: "REPL", menu: { text: "New REPL", place: 4 }, activity: "herdr",
  signIn: { grants: [{ name: "REPL_API_KEY", hosts: ["api.repl.example"] }], held: false },
  session: null, setup: { files: [] }, shared: true, install: { kind: "none" },
};
const definitions = {
  ...harnesses, repl, "solo-repl": { ...repl, shared: false },
  "gh-repl": { ...repl, signIn: { grants: [{ name: "GH_TOKEN", hosts: ["api.repl.example"] }], held: false } },
  "hub-repl": { ...repl, signIn: { grants: [{ name: "REPL_API_KEY", hosts: ["github.com"] }], held: false } },
  "odd-repl": { ...repl, signIn: { grants: [{ name: "lower case", hosts: ["NOT A HOST"] }], held: false } },
};
const replKey = "repl-made-up-key-0000";

test("a harness that signs in with a key is a login: a person stores and removes their key, which their pylons get as their own secret, and no answer repeats it", async (t) => {
  const s = await shared(t, { harnesses: definitions });
  assert.deepEqual((await s.call("GET", "/v1/logins")).body.set, { ...none, repl: false }, "a harness with a sign-in flow or none, one a shared install does not run, or one whose key names a login's grant or goes to GitHub, is no key login");
  assert.deepEqual((await s.call("PUT", "/v1/logins/repl", { token: ` ${replKey}\n` })).body, { person: alice, set: { ...none, repl: true }, broken: {} });
  assert.deepEqual((await s.call("GET", "/v1/own")).body.secrets, [{ name: "REPL_API_KEY", hosts: ["api.repl.example"] }], "the key is alice's own secret of the grant's name and hosts");
  assert.deepEqual(JSON.parse(await readFile(join(s.store, "alice%40example.com.json"), "utf8")).secrets, { REPL_API_KEY: { hosts: ["api.repl.example"], value: replKey } }, "a pasted key is stored trimmed");
  s.as(tailnet.bob);
  assert.deepEqual((await s.call("GET", "/v1/logins")).body.set, { ...none, repl: false }, "bob does not see alice's key as his");
  assert.equal((await s.call("PUT", "/v1/own/secrets/REPL_API_KEY", { value: replKey, hosts: ["elsewhere.example"] })).status, 200);
  assert.deepEqual((await s.call("GET", "/v1/logins")).body.set, { ...none, repl: false }, "a secret of the key's name that misses the grant's hosts is no login");
  for (const [path, body, status] of [
    ["/v1/logins/repl", { token: "has a space" }, 400],
    ["/v1/logins/repl", { "repl-pasted-as-a-key": true }, 400],
    ["/v1/logins/solo-repl", { token: replKey }, 404],
    ["/v1/logins/gh-repl", { token: replKey }, 404],
    ["/v1/logins/hub-repl", { token: replKey }, 404],
    ["/v1/logins/odd-repl", { token: replKey }, 404],
    ["/v1/logins/claude-code", { token: replKey }, 404],
  ] as const) assert.equal((await s.call("PUT", path, body)).status, status, path);
  assert.match((await s.call("PUT", "/v1/logins/nope", { token: replKey })).body.error, /no login nope: the logins are claude, github, chatgpt, repl$/);
  s.as(tailnet.alice);
  assert.deepEqual((await s.call("DELETE", "/v1/logins/repl")).body, { person: alice, set: { ...none, repl: false }, broken: {} });
  assert.deepEqual((await s.call("GET", "/v1/own")).body.secrets, []);
  for (const body of s.bodies) assert.ok(!/repl-made-up|has a space|repl-pasted/.test(body), `${body} repeats no key`);
});

test("a key login takes the place of no secret of its name but its own, and its logout removes only its own", async (t) => {
  const other: HarnessDefinition = { ...repl, signIn: { grants: [{ name: "REPL_API_KEY", hosts: ["api.other.example"] }], held: false } };
  const s = await shared(t, { harnesses: { repl, other } });
  await s.call("PUT", "/v1/own/secrets/REPL_API_KEY", { value: "alice-own-made-up", hosts: ["mcp.alice.example"] });
  const refused = await s.call("PUT", "/v1/logins/repl", { token: replKey });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /you hold your own secret REPL_API_KEY for mcp\.alice\.example.*nexus secret remove REPL_API_KEY/);
  assert.deepEqual((await s.call("DELETE", "/v1/logins/repl")).body.set, { ...none, repl: false, other: false });
  assert.deepEqual((await s.call("GET", "/v1/own")).body.secrets, [{ name: "REPL_API_KEY", hosts: ["mcp.alice.example"] }], "neither the refused login nor the logout touched her own secret");
  await s.call("DELETE", "/v1/own/secrets/REPL_API_KEY");
  assert.deepEqual((await s.call("PUT", "/v1/logins/repl", { token: replKey })).body.set, { ...none, repl: true, other: false });
  assert.equal((await s.call("PUT", "/v1/logins/other", { token: replKey })).status, 409, "a second harness whose key has the same name does not take the first's place");
  assert.deepEqual((await s.call("DELETE", "/v1/logins/other")).body.set, { ...none, repl: true, other: false }, "and its logout leaves the first's key");
  for (const body of s.bodies) assert.ok(!/made-up/.test(body), `${body} repeats no value`);
});

test("a solo install has no key login, as each secret there is its node's", async (t) => {
  const s = await testApi(t, { harnesses: definitions });
  s.callAs(phone);
  assert.deepEqual((await s.call("GET", "/v1/logins")).body.set, none);
  assert.equal((await s.call("PUT", "/v1/logins/repl", { token: replKey })).status, 404);
});

/**
 * A stand-in for pi-ai's Sign in with ChatGPT, which OpenAI's pages and token endpoint would answer: each run shows a
 * URL with a state of its own, waits for the paste, and makes a credential from the pasted code.
 */
function standInFlow(exchange: Promise<void> = Promise.resolve()) {
  const runs: { deviceId: string; state: string; pasted: string | null; ended: boolean }[] = [];
  const flow: ChatgptSignInFlow = async (deviceId, interaction) => {
    const run = { deviceId, state: `made-up-state-${runs.length + 1}`, pasted: null as string | null, ended: false };
    runs.push(run);
    interaction.signal?.addEventListener("abort", () => { run.ended = true; }, { once: true });
    interaction.notify({ type: "auth_url", url: `https://auth.openai.com/api/accounts/authorize?state=${run.state}` });
    run.pasted = await interaction.prompt({ type: "manual_code", message: "paste" });
    await exchange;
    const code = new URL(run.pasted).searchParams.get("code");
    return { type: "oauth", access: `made-up-access-${code}`, refresh: `made-up-refresh-${code}`, expires: Date.now() + 3_600_000, clientId: "app_madeUp", scopes: ["chatgpt.tokens.use.direct"] };
  };
  return { flow, runs };
}
const redirect = (query: Record<string, string>) => `${chatgptRedirect}?${new URLSearchParams(query)}`;

/** A shared API whose ChatGPT sign-ins run `flow`, and the people whose login changed, in order. */
async function signingIn(t: Parameters<typeof testApi>[0], flow: ChatgptSignInFlow) {
  const logins = loginStore(join(dir, randomUUID()));
  const changed: Person[] = [];
  const chatgpt = chatgptLogins({ logins, flow, changed: (person) => { changed.push(person); } });
  t.after(() => chatgpt.close());
  return { ...await shared(t, { logins, chatgpt }), changed };
}

test("one ChatGPT sign-in is pending on the install at a time: another person's start is refused and told when it ends, and the starter's own start takes its place", async (t) => {
  const { flow, runs } = standInFlow();
  const s = await signingIn(t, flow);
  const first = await s.call("POST", "/v1/logins/chatgpt/sign-in", {});
  assert.equal(first.status, 200);
  assert.equal(new URL(first.body.url).searchParams.get("state"), runs[0]!.state);
  assert.ok(Date.parse(first.body.endsAt) - Date.now() > 9 * 60_000 && Date.parse(first.body.endsAt) - Date.now() <= 10 * 60_000, "it ends ten minutes after it starts");
  s.as(tailnet.bob);
  const refused = await s.call("POST", "/v1/logins/chatgpt/sign-in", {});
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, new RegExp(`another person's ChatGPT sign-in is pending on this install until ${first.body.endsAt.replaceAll(".", "\\.")}`));
  assert.ok(!refused.body.error.includes(alice), "the refusal does not say whose it is");
  s.as(tailnet.alice);
  const again = await s.call("POST", "/v1/logins/chatgpt/sign-in", {});
  assert.equal(again.status, 200);
  assert.equal(runs[0]!.ended, true, "the first one ended, which closes the port it held");
  assert.equal(new URL(again.body.url).searchParams.get("state"), runs[1]!.state);
});

test("a pasted redirect URL must come from the person who started the sign-in, carry its state and a code, and is taken once", async (t) => {
  const { flow, runs } = standInFlow();
  const s = await signingIn(t, flow);
  await s.call("POST", "/v1/logins/chatgpt/sign-in", {});
  const good = redirect({ code: "made-up-code", state: runs[0]!.state, client_id: "app_madeUp" });
  s.as(tailnet.bob);
  const bobs = await s.call("PUT", "/v1/logins/chatgpt/sign-in", { url: good });
  assert.equal(bobs.status, 409);
  assert.match(bobs.body.error, /^you have no ChatGPT sign-in pending/);
  s.as(tailnet.alice);
  for (const [url, why] of [
    ["not a url", /paste the whole address/],
    [`https://example.com/auth/callback?code=c&state=${runs[0]!.state}`, /must start with http:\/\/127\.0\.0\.1:1455\/auth\/callback/],
    [redirect({ code: "made-up-code", state: "made-up-other-state" }), /belongs to another sign-in.*still pending/],
    [redirect({ state: runs[0]!.state }), /holds no code.*still pending/],
  ] as const) {
    const r = await s.call("PUT", "/v1/logins/chatgpt/sign-in", { url });
    assert.equal(r.status, 400, url);
    assert.match(r.body.error, why);
  }
  assert.equal(runs[0]!.pasted, null, "no refused paste reached the exchange");
  const taken = await s.call("PUT", "/v1/logins/chatgpt/sign-in", { url: good });
  assert.equal(taken.status, 200);
  assert.deepEqual(taken.body, { person: alice, set: { ...none, chatgpt: true }, broken: {} });
  assert.equal(runs[0]!.pasted, good);
  assert.deepEqual(s.changed, [alice], "her pylons are handed the new token");
  const second = await s.call("PUT", "/v1/logins/chatgpt/sign-in", { url: good });
  assert.equal(second.status, 409, "a second paste is refused");
  s.as(tailnet.bob);
  assert.equal((await s.call("POST", "/v1/logins/chatgpt/sign-in", {})).status, 200, "the install is free for the next sign-in");
  assert.ok(s.bodies.every((body) => !body.includes("made-up-access") && !body.includes("made-up-refresh")), "no answer carries a token");
});

test("an error OpenAI put in the redirect URL ends the sign-in, and only with its state", async (t) => {
  const { flow, runs } = standInFlow();
  const s = await signingIn(t, flow);
  await s.call("POST", "/v1/logins/chatgpt/sign-in", {});
  const old = await s.call("PUT", "/v1/logins/chatgpt/sign-in", { url: redirect({ error: "access_denied", state: "made-up-older-state" }) });
  assert.equal(old.status, 400);
  assert.match(old.body.error, /belongs to another sign-in.*still pending/, "an error from an older sign-in ends nothing");
  assert.equal(runs[0]!.ended, false);
  const r = await s.call("PUT", "/v1/logins/chatgpt/sign-in", { url: redirect({ error: "access_denied", state: runs[0]!.state }) });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /ChatGPT turned the sign-in down with access_denied, so it ended/);
  assert.equal(runs[0]!.ended, true);
  assert.equal((await s.call("PUT", "/v1/logins/chatgpt/sign-in", { url: redirect({ code: "c", state: runs[0]!.state }) })).status, 409);
});

test("a pending sign-in ends at its deadline, and a paste after it is refused", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { flow, runs } = standInFlow();
  const logins = loginStore(join(dir, randomUUID()));
  let now = Date.parse("2027-01-01T00:00:00Z");
  const chatgpt = chatgptLogins({ logins, flow, changed() {}, now: () => now });
  const { endsAt } = await chatgpt.start(alice);
  assert.equal(endsAt, "2027-01-01T00:10:00.000Z");
  t.mock.timers.tick(chatgptSignInMs);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runs[0]!.ended, true, "the deadline ends the flow, which closes its port");
  now += chatgptSignInMs;
  await assert.rejects(chatgpt.finish(alice, redirect({ code: "c", state: runs[0]!.state })), /you have no ChatGPT sign-in pending/);
  assert.equal(runs[0]!.pasted, null);
  await chatgpt.start(bob);
  now += chatgptSignInMs;
  await assert.rejects(chatgpt.finish(bob, redirect({ code: "c", state: runs[1]!.state })), /you have no ChatGPT sign-in pending/, "a paste at the deadline is refused, even before its timer fires");
  await chatgpt.start(alice);
  assert.equal(runs[1]!.ended, true, "and the next start ends it at once");
  await chatgpt.close();
});

test("nexus login chatgpt runs pi-ai's Sign in with ChatGPT for the person, with their device ID, and stores what OpenAI's stand-in answers in their own file only", async (t) => {
  const tokenUrl = "https://auth.openai.com/api/accounts/oauth/token";
  const exchanges: Record<string, string>[] = [];
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) !== tokenUrl) return realFetch(input, init);
    exchanges.push(Object.fromEntries(new URLSearchParams(String(init?.body))));
    return Response.json({ access_token: "made-up-access", refresh_token: "made-up-refresh", id_token: "made-up-id", scope: "openid offline_access chatgpt.tokens.use.direct", expires_in: 3600 });
  });
  const store = join(dir, randomUUID());
  const logins = loginStore(store);
  const chatgpt = chatgptLogins({ logins, changed() {} });
  t.after(() => chatgpt.close());
  const s = await shared(t, { logins, chatgpt });
  const started = await s.call("POST", "/v1/logins/chatgpt/sign-in", {});
  assert.equal(started.status, 200);
  const url = new URL(started.body.url);
  assert.equal(`${url.origin}${url.pathname}`, "https://auth.openai.com/api/accounts/authorize");
  assert.equal(url.searchParams.get("redirect_uri"), chatgptRedirect);
  assert.equal(url.searchParams.get("ext_agent_host_id"), `urn:uuid:${await logins.chatgptDevice(alice)}`, "her own device ID");
  assert.equal(url.searchParams.get("agent_name_hint"), "Nexus");
  const state = url.searchParams.get("state")!;
  const done = await s.call("PUT", "/v1/logins/chatgpt/sign-in", { url: redirect({ code: "made-up-code", state, client_id: "app_madeUpIssued" }) });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(exchanges.length, 1);
  const { code_verifier: verifier, ...exchange } = exchanges[0]!;
  assert.match(verifier ?? "", /^[A-Za-z0-9_-]{43,}$/);
  assert.deepEqual(exchange, { grant_type: "authorization_code", client_id: "app_madeUpIssued", code: "made-up-code", redirect_uri: chatgptRedirect, resource: "https://api.openai.com/v1" });
  assert.equal((await logins.owned(alice)).chatgpt, "made-up-access");
  assert.equal((await logins.owned(bob)).chatgpt, undefined);
  const [file] = (await readdir(store)).filter((name) => name.startsWith(encodeURIComponent(alice)));
  assert.equal((await stat(join(store, file!))).mode & 0o777, 0o600);
  assert.ok((await readFile(join(store, file!), "utf8")).includes("made-up-refresh"), "the refresh token stays on the control plane, in her file");
  assert.ok(s.bodies.every((body) => !body.includes("made-up-access") && !body.includes("made-up-refresh")), "no answer carries a token");
});

test("a second paste while the first one's code is being exchanged is refused, and so is a new start", async (t) => {
  let release!: () => void;
  const { flow, runs } = standInFlow(new Promise((resolve) => { release = resolve; }));
  const s = await signingIn(t, flow);
  await s.call("POST", "/v1/logins/chatgpt/sign-in", {});
  const good = redirect({ code: "made-up-code", state: runs[0]!.state });
  const first = s.call("PUT", "/v1/logins/chatgpt/sign-in", { url: good });
  while (runs[0]!.pasted === null) await new Promise((resolve) => setImmediate(resolve));
  const second = await s.call("PUT", "/v1/logins/chatgpt/sign-in", { url: good });
  assert.equal(second.status, 409);
  assert.match(second.body.error, /^you have no ChatGPT sign-in pending/);
  const restart = await s.call("POST", "/v1/logins/chatgpt/sign-in", {});
  assert.equal(restart.status, 409, "a start would end the exchange the first paste began");
  assert.match(restart.body.error, /is exchanging its code with OpenAI/);
  release();
  assert.equal((await first).status, 200);
  assert.equal(runs.length, 1);
});

test("two starts at the same moment make one sign-in, and the other person is told when it ends", async (t) => {
  const { flow, runs } = standInFlow();
  const chatgpt = chatgptLogins({ logins: loginStore(join(dir, randomUUID())), flow, changed() {} });
  t.after(() => chatgpt.close());
  const [first, second] = await Promise.allSettled([chatgpt.start(alice), chatgpt.start(bob)]);
  assert.equal(first.status, "fulfilled");
  assert.equal(second.status, "rejected");
  assert.match((second as PromiseRejectedResult).reason.message, /another person's ChatGPT sign-in is pending on this install until/);
  assert.equal(runs.length, 1, "only one flow holds the port");
  await chatgpt.finish(alice, redirect({ code: "c", state: runs[0]!.state }));
});

test("GitHub App device flow supports concurrent per-person sign-ins, refuses PAT PUT, stores OAuth credential + git identity, and notifies on sign-in and logout", async (t) => {
  const store = join(dir, randomUUID());
  const logins = loginStore(store);
  const changed: Person[] = [];
  let seq = 0;
  const pollState = new Map<string, number>();
  const flow: Pick<GitHubDeviceFlow, "start" | "poll"> = {
    async start() {
      const id = ++seq;
      pollState.set(`dc_${id}`, 0);
      return { deviceCode: `dc_${id}`, userCode: `CODE-000${id}`, verificationUri: "https://github.com/login/device", expiresAtMs: Date.now() + 900_000, intervalSeconds: 5 };
    },
    async poll(deviceCode) {
      const n = (pollState.get(deviceCode) ?? 0) + 1;
      pollState.set(deviceCode, n);
      if (n === 1) return { kind: "pending" };
      if (n === 2) return { kind: "slow_down", intervalSeconds: 10 };
      return { kind: "complete", credential: { accessToken: `ghu_tok_${deviceCode}`, expiresAt: Date.now() + 28800_000, refreshToken: `ghr_ref_${deviceCode}` } };
    },
  };
  const ghLogins = githubLogins({
    logins,
    flow,
    githubIdentity: async (tok) => ({ name: `User ${tok.slice(-1)}`, email: `${tok.slice(-1)}@example.com` }),
    changed: (p) => { changed.push(p); },
  });
  t.after(() => ghLogins.close());

  const s = await shared(t, { logins, githubLogins: ghLogins });
  // PAT PUT is refused when GitHub App is configured.
  s.as(tailnet.alice);
  const refusedPat = await s.call("PUT", "/v1/logins/github", { token: bobToken });
  assert.equal(refusedPat.status, 400);
  assert.match(refusedPat.body.error, /uses a GitHub App/);

  // Alice and Bob can both have pending device sign-ins concurrently.
  const aStart = await s.call("POST", "/v1/logins/github/sign-in", {});
  assert.equal(aStart.status, 200);
  assert.equal(aStart.body.userCode, "CODE-0001");
  s.as(tailnet.bob);
  const bStart = await s.call("POST", "/v1/logins/github/sign-in", {});
  assert.equal(bStart.status, 200);
  assert.equal(bStart.body.userCode, "CODE-0002");

  // Alice polls: pending -> slow_down -> complete.
  s.as(tailnet.alice);
  assert.deepEqual((await s.call("PUT", "/v1/logins/github/sign-in", {})).body, { status: "pending", intervalSeconds: 5 });
  assert.deepEqual((await s.call("PUT", "/v1/logins/github/sign-in", {})).body, { status: "pending", intervalSeconds: 10 });
  const aDone = await s.call("PUT", "/v1/logins/github/sign-in", {});
  assert.equal(aDone.status, 200);
  assert.equal(aDone.body.status, "complete");
  assert.equal(aDone.body.logins.set.github, true);
  assert.deepEqual(aDone.body.logins.broken, {});
  assert.equal((await logins.owned(alice)).github?.token, "ghu_tok_dc_1");
  assert.deepEqual(changed, [alice]);
  assert.ok(s.bodies.every((b) => !b.includes("ghu_tok_") && !b.includes("ghr_ref_") && !b.includes("dc_1")), "no API response leaks device codes or tokens");

  // Logout clears githubApp and notifies changed.
  assert.equal((await s.call("DELETE", "/v1/logins/github")).status, 200);
  assert.equal((await logins.owned(alice)).github, undefined);
  assert.deepEqual(changed, [alice, alice]);
});

test("the Antigravity sign-in is refused on a shared install, which says why, and on a solo install without antigravityClientFile, which names it", async (t) => {
  const solo = await testApi(t);
  solo.callAs(phone);
  const unset = await solo.call("POST", "/v1/logins/antigravity/sign-in");
  assert.equal(unset.status, 409);
  assert.match(JSON.stringify(unset.body), /Set antigravityClientFile in control\.json/);
  const s = await shared(t);
  const refused = await s.call("POST", "/v1/logins/antigravity/sign-in");
  assert.equal(refused.status, 409);
  assert.match(JSON.stringify(refused.body), /it is a shared install/);
  assert.equal((await s.call("PUT", "/v1/logins/antigravity/sign-in", { code: "4/0made-up" })).status, 409);
});

test("on a solo install the Antigravity routes start a sign-in, pass the pasted code on, and answer the login's state", async (t) => {
  const codes: string[] = [];
  const antigravity: AntigravityLogins = {
    start: async () => ({ url: "https://accounts.google.com/o/oauth2/auth?state=made-up", endsAt: "2026-12-05T12:10:00.000Z" }),
    finish: async (code) => { codes.push(code); return { state: "signed-in" }; },
    token: async () => "ya29.made-up-access",
    state: async () => ({ state: "signed-in" }),
  };
  const s = await testApi(t, { antigravity });
  s.callAs(phone);
  assert.deepEqual((await s.call("POST", "/v1/logins/antigravity/sign-in")).body, { url: "https://accounts.google.com/o/oauth2/auth?state=made-up", endsAt: "2026-12-05T12:10:00.000Z" });
  assert.deepEqual((await s.call("PUT", "/v1/logins/antigravity/sign-in", { code: "4/0made-up" })).body, { state: "signed-in" });
  assert.deepEqual(codes, ["4/0made-up"]);
  assert.equal((await s.call("PUT", "/v1/logins/antigravity/sign-in", { code: "4/0made-up", url: "x" })).status, 400, "the body is the code alone");
});

test("on a solo install the Codex routes sign the install in from a person's laptop, list it among the logins, and sign it out", async (t) => {
  let held: Credential | undefined;
  let brokenNow: { at: string; why: string } | undefined;
  const codexLogin: CodexLogin = {
    token: async () => held?.type === "oauth" ? held.access : codexSignedOut,
    signedIn: async () => held !== undefined,
    broken: () => brokenNow,
    store: async (exchange) => { held = await exchange(); },
    remove: async () => { held = undefined; },
  };
  const flow: ChatgptSignInFlow = async (_deviceId, interaction) => {
    interaction.notify({ type: "auth_url", url: "https://auth.openai.com/oauth/authorize?state=codex-state" });
    const pasted = new URL(await interaction.prompt({ type: "manual_code", message: "paste" }));
    return { type: "oauth", access: `codex-${pasted.searchParams.get("code")}`, refresh: "r", expires: Date.now() + 3_600_000 };
  };
  const changed: Person[] = [];
  const signIns = chatgptLogins({ login: codexPasted, logins: { chatgptDevice: async () => "", signedIn: (_, exchange) => codexLogin.store(exchange) }, flow, changed: (person) => { changed.push(person); } });
  t.after(() => signIns.close());
  const s = await testApi(t, { codex: { login: codexLogin, signIns } });
  s.callAs(phone);
  assert.equal(((await s.call("GET", "/v1/logins")).body as { set: Record<string, boolean> }).set["chatgpt-codex"], false);
  assert.equal(((await s.call("POST", "/v1/logins/chatgpt-codex/sign-in")).body as { url: string }).url, "https://auth.openai.com/oauth/authorize?state=codex-state");
  const finished = await s.call("PUT", "/v1/logins/chatgpt-codex/sign-in", { url: "http://localhost:1455/auth/callback?code=made-up&state=codex-state" });
  assert.equal((finished.body as { set: Record<string, boolean> }).set["chatgpt-codex"], true);
  assert.equal(await codexLogin.token(), "codex-made-up");
  assert.ok(!JSON.stringify(finished.body).includes("codex-made-up"), "no route answers the token");
  assert.equal(changed.length, 1);
  const removed = await s.call("DELETE", "/v1/logins/chatgpt-codex");
  assert.equal((removed.body as { set: Record<string, boolean> }).set["chatgpt-codex"], false);
  assert.equal(await codexLogin.token(), codexSignedOut);
  assert.equal(changed.length, 2, "a sign-out hands the probes the stand-in at once");
  brokenNow = { at: "2026-12-17T23:00:00.000Z", why: "its token expired and OpenAI answered its refresh with 400" };
  assert.deepEqual(((await s.call("GET", "/v1/logins")).body as { broken: unknown }).broken, { "chatgpt-codex": brokenNow }, "a login whose refresh failed says so");
});

test("a shared install refuses the Codex routes, as pi is off there, and lists no Codex login", async (t) => {
  const s = await shared(t);
  const refused = await s.call("POST", "/v1/logins/chatgpt-codex/sign-in");
  assert.equal(refused.status, 409);
  assert.match(JSON.stringify(refused.body), /shared install, where pi is off/);
  assert.equal((await s.call("PUT", "/v1/logins/chatgpt-codex/sign-in", { url: "http://localhost:1455/auth/callback?code=c&state=s" })).status, 409);
  assert.equal((await s.call("DELETE", "/v1/logins/chatgpt-codex")).status, 409);
  assert.deepEqual((await s.call("GET", "/v1/logins")).body, { person: alice, set: none, broken: {} });
});
