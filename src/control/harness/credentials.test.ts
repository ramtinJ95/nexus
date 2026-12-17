import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Credential } from "@earendil-works/pi-ai";
import { chatgptToken, codexLogin, harnessModels, nexusAgentOff, openCredentials } from "./credentials.ts";
import { chatgptCodexTokenGrant, codexSignedOut } from "../../protocol/secret-grants.ts";
import { tokenHandoff } from "../chatgpt-token.ts";
import type { NodeName } from "../../foundation/ids.ts";
import { tempDir } from "../../test-support/kit.ts";

async function credentialsPath(t: import("node:test").TestContext): Promise<string> {
  const dir = await tempDir("nexus-credentials-", t);
  return join(dir, "harness-credentials.json");
}

const oauth = (access: string): Credential => ({ type: "oauth", access, refresh: `refresh-${access}`, expires: 1 });

test("a new file gets a device ID that every later open returns", async (t) => {
  const path = await credentialsPath(t);
  const first = await openCredentials(path);
  assert.match(first.deviceId, /^[0-9a-f-]{36}$/);
  assert.equal((await openCredentials(path)).deviceId, first.deviceId);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test("a stored credential survives a reopen, and list shows only provider and type", async (t) => {
  const path = await credentialsPath(t);
  const { store } = await openCredentials(path);
  assert.deepEqual(await store.modify("openai", async () => oauth("a1")), oauth("a1"));
  const reopened = (await openCredentials(path)).store;
  assert.deepEqual(await reopened.read("openai"), oauth("a1"));
  assert.deepEqual(await reopened.list(), [{ providerId: "openai", type: "oauth" }]);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(join(path, ".."))).sort(), ["harness-credentials.json"], "no temporary file is left behind");
});

test("modify runs one at a time per provider, each seeing the previous result", async (t) => {
  const { store } = await openCredentials(await credentialsPath(t));
  const seen: (string | undefined)[] = [];
  await Promise.all(Array.from({ length: 5 }, (_, i) => store.modify("openai", async (current) => {
    seen.push(current?.type === "oauth" ? current.access : undefined);
    await new Promise((r) => setTimeout(r, 5));
    return oauth(`a${i}`);
  })));
  assert.deepEqual(seen, [undefined, "a0", "a1", "a2", "a3"]);
});

test("concurrent writes for two providers both persist", async (t) => {
  const path = await credentialsPath(t);
  const { store } = await openCredentials(path);
  await Promise.all([
    store.modify("openai", async () => { await new Promise((r) => setTimeout(r, 10)); return oauth("o"); }),
    store.modify("anthropic", async () => ({ type: "api_key", key: "k" })),
  ]);
  const reopened = (await openCredentials(path)).store;
  assert.deepEqual(await reopened.read("openai"), oauth("o"));
  assert.deepEqual(await reopened.read("anthropic"), { type: "api_key", key: "k" });
});

test("a modify that returns undefined or throws leaves the credential as it was", async (t) => {
  const path = await credentialsPath(t);
  const { store } = await openCredentials(path);
  await store.modify("openai", async () => oauth("kept"));
  assert.deepEqual(await store.modify("openai", async () => undefined), oauth("kept"));
  await assert.rejects(store.modify("openai", async () => { throw new Error("refresh failed"); }), /refresh failed/);
  assert.deepEqual(await (await openCredentials(path)).store.read("openai"), oauth("kept"));
});

test("delete removes the credential from the file", async (t) => {
  const path = await credentialsPath(t);
  const { store } = await openCredentials(path);
  await store.modify("openai", async () => oauth("gone"));
  await store.delete("openai");
  assert.equal(await (await openCredentials(path)).store.read("openai"), undefined);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")).credentials, {});
});

test("an aborted modify does not run", async (t) => {
  const { store } = await openCredentials(await credentialsPath(t));
  let ran = false;
  await assert.rejects(store.modify("openai", async () => { ran = true; return oauth("x"); }, { signal: AbortSignal.abort() }));
  assert.equal(ran, false);
});

test("a file that does not parse fails the open instead of minting a new device ID", async (t) => {
  const path = await credentialsPath(t);
  await writeFile(path, JSON.stringify({ deviceId: "not-a-uuid", credentials: {} }));
  await assert.rejects(openCredentials(path), /harness-credentials\.json/);
});

const chatGptModels = "gpt-5.6-luna, gpt-5.6-sol, gpt-5.6-terra, gpt-6-astra, gpt-6-luna, gpt-6-sol, gpt-6.1-sol, gpt-6.1-terra, gpt-6.2-astra, gpt-6.2-sol, gpt-6.3-astra";

test("a ChatGPT login offers only the models ChatGPT offers through Codex, and the error lists them", async (t) => {
  const credentials = await openCredentials(await credentialsPath(t));
  await credentials.store.modify("openai", async () => oauth("a"));
  const models = harnessModels(credentials);
  assert.equal(await nexusAgentOff(models, { provider: "openai", modelId: "gpt-6-astra" }), null);
  await assert.rejects(nexusAgentOff(models, { provider: "openai", modelId: "gpt-5.5" }), {
    message: `harness.model gpt-5.5 is not offered to the harness's openai login. It offers ${chatGptModels}`,
  });
});

test("a ChatGPT login reaches GPT-6.3 Astra, so the Nexus agent can run on it", async (t) => {
  const credentials = await openCredentials(await credentialsPath(t));
  await credentials.store.modify("openai", async () => oauth("a"));
  assert.equal(await nexusAgentOff(harnessModels(credentials), { provider: "openai", modelId: "gpt-6.3-astra" }), null);
});

test("an API key offers the API's whole catalog, but no model it lacks", async (t) => {
  const credentials = await openCredentials(await credentialsPath(t));
  await credentials.store.modify("openai", async () => ({ type: "api_key", key: "sk-test" }));
  const models = harnessModels(credentials);
  assert.equal(await nexusAgentOff(models, { provider: "openai", modelId: "gpt-5.5" }), null);
  await assert.rejects(nexusAgentOff(models, { provider: "openai", modelId: "gpt-5.5-typo" }), /gpt-5\.5-typo is not offered .* It offers .*gpt-5\.5, /);
});

test("a harness that is not signed in turns the Nexus agent off and says how to sign it in, and a provider it does not have is a config error", async (t) => {
  const key = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  t.after(() => { if (key !== undefined) process.env.OPENAI_API_KEY = key; });
  const models = harnessModels(await openCredentials(await credentialsPath(t)));
  assert.match((await nexusAgentOff(models, { provider: "openai", modelId: "gpt-6-astra" }))!, /^The control plane has no openai login, so the Nexus agent is off and pylons get no ChatGPT token\. .*node src\/control\/login\.ts/);
  await assert.rejects(nexusAgentOff(models, { provider: "anthropic", modelId: "claude-sonnet-5-5" }), /names provider anthropic, but the harness has only openai, openai-codex/);
});

test("the token probes are handed is the ChatGPT login's access token, refreshed with ten minutes left, and never an API key", async (t) => {
  const credentials = await openCredentials(await credentialsPath(t));
  const models = harnessModels(credentials);
  const login = { type: "oauth", refresh: "refresh-1", clientId: "app_test", scopes: ["chatgpt.tokens.use.direct"] } as const;
  await credentials.store.modify("openai", async () => ({ ...login, access: "access-1", expires: Date.now() + 11 * 60_000 }));
  assert.equal(await chatgptToken(models, credentials), "access-1");

  const fetched: string[] = [];
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (input, init) => {
    fetched.push(`${String(input)} ${String(init?.body)}`);
    return Response.json({ access_token: "access-2", refresh_token: "refresh-2", scope: "chatgpt.tokens.use.direct", expires_in: 3600 });
  };
  await credentials.store.modify("openai", async () => ({ ...login, access: "access-1", expires: Date.now() + 9 * 60_000 }));
  assert.equal(await chatgptToken(models, credentials), "access-2");
  assert.equal(fetched.length, 1);
  assert.match(fetched[0]!, /^https:\/\/auth\.openai\.com\/.* grant_type=refresh_token&client_id=app_test&refresh_token=refresh-1/);
  const stored = await credentials.store.read("openai");
  assert.equal(stored?.type === "oauth" ? stored.refresh : undefined, "refresh-2", "the rotated refresh token is stored");

  await credentials.store.modify("openai", async () => ({ type: "api_key", key: "sk-test" }));
  assert.equal(await chatgptToken(models, credentials), undefined);
});

/** An access token as OpenAI's Codex client issues it, a JWT naming the account. Not a real one. */
const codexJwt = (account: string, n: number) => [
  Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url"),
  Buffer.from(JSON.stringify({ n, "https://api.openai.com/auth": { chatgpt_account_id: account } })).toString("base64url"),
  "c2ln",
].join(".");

test("the Codex login is its own provider beside the ChatGPT login: its token is handed, refreshed through the Codex client with ten minutes left, or the signed-out stand-in", async (t) => {
  const credentials = await openCredentials(await credentialsPath(t));
  const models = harnessModels(credentials);
  const login = codexLogin(models, credentials);
  assert.equal(await login.token(), codexSignedOut);
  assert.equal(await login.signedIn(), false);

  await credentials.store.modify("openai", async () => ({ type: "oauth", access: "chatgpt-access", refresh: "chatgpt-refresh", expires: Date.now() + 3_600_000 }));
  assert.equal(await login.token(), codexSignedOut, "the ChatGPT login is not the Codex one");
  await login.store(async () => ({ type: "oauth", access: codexJwt("acct-1", 1), refresh: "codex-refresh-1", expires: Date.now() + 11 * 60_000, accountId: "acct-1" }));
  assert.equal(await login.signedIn(), true);
  assert.equal(await login.token(), codexJwt("acct-1", 1));

  const fetched: string[] = [];
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (input, init) => {
    fetched.push(`${String(input)} ${String(init?.body)}`);
    return Response.json({ access_token: codexJwt("acct-1", 2), refresh_token: "codex-refresh-2", expires_in: 3600 });
  };
  await credentials.store.modify("openai-codex", async (current) => ({ ...current!, expires: Date.now() + 9 * 60_000 }));
  assert.equal(await login.token(), codexJwt("acct-1", 2));
  assert.deepEqual(fetched, ["https://auth.openai.com/oauth/token grant_type=refresh_token&refresh_token=codex-refresh-1&client_id=app_EMoamEEZ73f0CkXaXp7hrann"]);
  const stored = await credentials.store.read("openai-codex");
  assert.equal(stored?.type === "oauth" ? stored.refresh : undefined, "codex-refresh-2", "the rotated refresh token is stored");
  assert.equal(await chatgptToken(models, credentials), "chatgpt-access", "and the ChatGPT login is left as it was");

  await login.remove();
  assert.equal(await login.token(), codexSignedOut);
  assert.equal(await login.signedIn(), false);
  assert.deepEqual(await credentials.store.list(), [{ providerId: "openai", type: "oauth" }]);
});

test("a Codex logout during a sign-in's exchange lands after it, so the install ends signed out", async (t) => {
  const credentials = await openCredentials(await credentialsPath(t));
  const login = codexLogin(harnessModels(credentials), credentials);
  const exchange = Promise.withResolvers<Credential>();
  const signingIn = login.store(() => exchange.promise);
  await new Promise((resolve) => setImmediate(resolve));
  const loggingOut = login.remove();
  exchange.resolve({ type: "oauth", access: codexJwt("acct-1", 1), refresh: "r", expires: Date.now() + 3_600_000 });
  await Promise.all([signingIn, loggingOut]);
  assert.equal(await login.signedIn(), false);
  assert.equal(await login.token(), codexSignedOut);
});

test("a Codex login whose refresh fails hands its token while it holds, then the signed-out stand-in, so every probe still gets a value, and says it is broken until a sign-in", async (t) => {
  const credentials = await openCredentials(await credentialsPath(t));
  const lines: string[] = [];
  let clock = Date.now();
  const login = codexLogin(harnessModels(credentials), credentials, (line) => lines.push(line), () => clock);
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async () => new Response(JSON.stringify({ error: "invalid_grant", error_description: "refresh_token_reused codex-refresh-1" }), { status: 400 });
  await login.store(async () => ({ type: "oauth", access: codexJwt("acct-1", 1), refresh: "codex-refresh-1", expires: clock + 5 * 60_000, accountId: "acct-1" }));

  assert.equal(await login.token(), codexJwt("acct-1", 1), "the token still holds for five minutes, so it is handed and the refresh tried again");
  assert.equal(login.broken(), undefined);

  clock += 6 * 60_000;
  assert.equal(await login.token(), codexSignedOut, "expired and not refreshed: pylons start signed out instead of waiting");
  assert.deepEqual(login.broken(), { at: new Date(clock).toISOString(), why: "its token expired and OpenAI answered its refresh with 400" });
  assert.equal(await login.signedIn(), true);
  assert.equal(lines.length, 1);
  assert.ok(!lines[0]!.includes("codex-refresh-1") && !JSON.stringify(login.broken()).includes("invalid_grant"), "OpenAI's answer is never quoted");

  const put: [string, string][] = [];
  const handoff = tokenHandoff({ grant: chatgptCodexTokenGrant, probes: () => [{ node: "fresh" as NodeName, putSecret: async (name, value) => { put.push([name, value]); } }], token: login.token, log: () => {} });
  await handoff.poll();
  assert.deepEqual(put, [[chatgptCodexTokenGrant.name, codexSignedOut]], "a probe that restarted gets the stand-in, so its pylons start");

  await login.store(async () => ({ type: "oauth", access: codexJwt("acct-1", 2), refresh: "codex-refresh-2", expires: clock + 3_600_000, accountId: "acct-1" }));
  assert.equal(login.broken(), undefined, "a sign-in mends it");
  assert.equal(await login.token(), codexJwt("acct-1", 2));
});

test("a Codex poll that overlaps a logout hands the stand-in and calls nothing broken", async (t) => {
  const credentials = await openCredentials(await credentialsPath(t));
  const login = codexLogin(harnessModels(credentials), credentials, () => {});
  await login.store(async () => ({ type: "oauth", access: codexJwt("acct-1", 1), refresh: "r", expires: Date.now() + 5 * 60_000, accountId: "acct-1" }));
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const refreshing = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<Response>();
  globalThis.fetch = async () => { refreshing.resolve(); return answer.promise; };
  const polled = login.token();
  await refreshing.promise;
  const loggedOut = login.remove();
  answer.resolve(new Response("{}", { status: 400 }));
  await loggedOut;
  assert.equal(await polled, codexSignedOut, "not the token the logout removed");
  assert.equal(login.broken(), undefined);
});
