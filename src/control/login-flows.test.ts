import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { rename } from "node:fs/promises";
import type { Person } from "../foundation/ids.ts";
import type { GitHubDeviceFlow } from "./github-app.ts";
import type { Credential } from "@earendil-works/pi-ai";
import { chatgptLogins, codexPasted, githubLogins, piCodexSignIn, type ChatgptSignInFlow } from "./login-flows.ts";
import { loginStore } from "./logins.ts";
import { Refusal } from "./refusal.ts";
import { tempDir } from "../test-support/kit.ts";

const alice = "alice@example.com" as Person;
const bob = "bob@example.com" as Person;
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

test("a ChatGPT sign-in whose URL to approve is no URL is refused and ends, so another person can start", async (t) => {
  const aborted: boolean[] = [];
  const flow: ChatgptSignInFlow = async (_deviceId, interaction) => {
    const run = aborted.push(false) - 1;
    interaction.signal?.addEventListener("abort", () => { aborted[run] = true; }, { once: true });
    interaction.notify({ type: "auth_url", url: run === 0 ? "not a url" : `https://auth.openai.com/authorize?state=s${run}` });
    await interaction.prompt({ type: "manual_code", message: "paste" });
    throw new Error("no paste comes");
  };
  const chatgpt = chatgptLogins({ logins: { chatgptDevice: async () => "device", signedIn: async () => {} }, flow, changed() {} });
  t.after(() => chatgpt.close());
  await assert.rejects(chatgpt.start(alice), (err) => err instanceof Refusal && err.kind === "unavailable");
  assert.equal(aborted[0], true, "the flow that gave no URL ended");
  assert.match((await chatgpt.start(bob)).url, /state=s1/);
});

/** Alice's GitHub sign-in, whose first poll completes and whose identity lookup waits for the test to answer it. */
async function githubSignIn(t: TestContext) {
  // Each write of the store waits, inside the person's turn, until the test lets writes land.
  let writing = 0;
  const writes = Promise.withResolvers<void>();
  const logins = loginStore(await tempDir("nexus-login-flows-", t), { rename: async (from, to) => { writing++; await writes.promise; return rename(from, to); } });
  const flow: Pick<GitHubDeviceFlow, "start" | "poll"> = {
    start: async () => ({ deviceCode: "dc", userCode: "CODE", verificationUri: "https://github.com/login/device", expiresAtMs: Date.now() + 900_000, intervalSeconds: 5 }),
    poll: async () => ({ kind: "complete", credential: { accessToken: "ghu_tok", expiresAt: Date.now() + 28_800_000, refreshToken: "ghr_ref" } }),
  };
  let lookups = 0;
  const identity = Promise.withResolvers<{ name: string; email: string }>();
  const changed: Person[] = [];
  const github = githubLogins({ logins, flow, githubIdentity: () => { lookups++; return identity.promise; }, changed: (person) => { changed.push(person); } });
  t.after(() => github.close());
  await github.start(alice);
  const polled = github.poll(alice);
  polled.catch(() => {});
  while (lookups === 0) await nextTurn();
  const answerIdentity = () => identity.resolve({ name: "Alice", email: "alice@example.com" });
  const untilStoring = async () => { while (writing === 0) await nextTurn(); };
  return { logins, github, polled, changed, answerIdentity, untilStoring, landWrites: () => writes.resolve() };
}

test("a GitHub logout that lands while a poll completes leaves the person signed out", async (t) => {
  await t.test("the identity lookup answers while the logout removes the login", async (t) => {
    const s = await githubSignIn(t);
    const loggedOut = s.github.logout(alice);
    s.answerIdentity();
    s.landWrites();
    await loggedOut;
    await assert.rejects(s.polled, (err) => err instanceof Refusal && err.kind === "conflict");
    assert.equal((await s.logins.owned(alice)).github, undefined);
  });
  await t.test("the poll is storing the credential when the logout starts", async (t) => {
    const s = await githubSignIn(t);
    s.answerIdentity();
    await s.untilStoring();
    const loggedOut = s.github.logout(alice);
    s.landWrites();
    await loggedOut;
    await s.polled;
    assert.equal((await s.logins.owned(alice)).github, undefined);
  });
});

test("closing the GitHub sign-ins waits for a credential being stored, so nothing is announced after close", async (t) => {
  const s = await githubSignIn(t);
  s.answerIdentity();
  await s.untilStoring();
  let closed = false;
  const closing = s.github.close().then(() => { closed = true; });
  await nextTurn();
  assert.equal(closed, false, "close waits while the credential is being stored");
  s.landWrites();
  await closing;
  assert.deepEqual(s.changed, [alice], "the stored credential was announced before close resolved");
  assert.deepEqual(await s.polled, { status: "complete" });
});

test("the install's Codex sign-in runs pi-ai's Codex client in its browser login, takes the pasted localhost address, and stores the exchanged login", async (t) => {
  const account = "acct-codex-1";
  const access = [
    Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url"),
    Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: account } })).toString("base64url"),
    "c2ln",
  ].join(".");
  const fetched: { url: string; body: URLSearchParams }[] = [];
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (input, init) => {
    fetched.push({ url: String(input), body: new URLSearchParams(String(init?.body)) });
    return Response.json({ access_token: access, refresh_token: "codex-refresh", expires_in: 3600 });
  };
  const stored: Credential[] = [];
  const changed: Person[] = [];
  const codex = chatgptLogins({
    login: codexPasted,
    logins: { chatgptDevice: async () => "", signedIn: async (_, exchange) => { stored.push(await exchange()); } },
    flow: piCodexSignIn,
    changed: (person) => { changed.push(person); },
  });
  t.after(() => codex.close());

  const { url } = await codex.start(alice);
  const approve = new URL(url);
  assert.equal(`${approve.origin}${approve.pathname}`, "https://auth.openai.com/oauth/authorize");
  assert.equal(approve.searchParams.get("client_id"), "app_EMoamEEZ73f0CkXaXp7hrann");
  assert.equal(approve.searchParams.get("redirect_uri"), "http://localhost:1455/auth/callback");
  const state = approve.searchParams.get("state")!;

  await assert.rejects(codex.finish(alice, `http://127.0.0.1:1455/auth/callback?code=c&state=${state}`), (err) => err instanceof Refusal && /must start with http:\/\/localhost:1455\/auth\/callback/.test(err.message));
  await assert.rejects(codex.finish(alice, `http://localhost:1455/auth/callback?code=c&state=other`), (err) => err instanceof Refusal && /nexus login chatgpt-codex printed last/.test(err.message));
  await codex.finish(alice, `http://localhost:1455/auth/callback?code=the-code&state=${state}`);

  assert.equal(fetched.length, 1);
  assert.equal(fetched[0]!.url, "https://auth.openai.com/oauth/token");
  assert.equal(fetched[0]!.body.get("grant_type"), "authorization_code");
  assert.equal(fetched[0]!.body.get("code"), "the-code");
  assert.equal(fetched[0]!.body.get("redirect_uri"), "http://localhost:1455/auth/callback");
  assert.equal(stored.length, 1);
  assert.deepEqual({ ...stored[0]!, expires: 0 }, { type: "oauth", access, refresh: "codex-refresh", expires: 0, accountId: account });
  assert.deepEqual(changed, [alice]);
  await assert.rejects(codex.finish(alice, `http://localhost:1455/auth/callback?code=again&state=${state}`), (err) => err instanceof Refusal && /no Codex sign-in pending.*nexus login chatgpt-codex/.test(err.message));
});
