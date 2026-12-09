import { test } from "node:test";
import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import {
  assertPrivateKeyPem,
  githubDeviceFlow,
  GithubRefreshRefused,
  installationRefreshLeadMs,
  installationTokenSource,
  scopeInstallationPermissions,
  signAppJwt,
} from "./github-app.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const privateKeyPem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();

test("signAppJwt signs a verifiable RS256 JWT with iss, backdated iat, and 9-minute exp, and assertPrivateKeyPem rejects non-RSA keys", () => {
  assertPrivateKeyPem(privateKeyPem);
  assert.throws(() => assertPrivateKeyPem("not a key"), /valid PEM-encoded RSA private key/);

  const nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
  const jwt = signAppJwt("123456", privateKeyPem, nowMs);
  const [headerB64, payloadB64, sigB64] = jwt.split(".");
  assert.ok(headerB64 && payloadB64 && sigB64);
  const header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"));
  const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  assert.deepEqual(header, { alg: "RS256", typ: "JWT" });
  const nowSec = Math.floor(nowMs / 1000);
  assert.deepEqual(payload, { iat: nowSec - 60, exp: nowSec + 9 * 60, iss: "123456" });

  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  assert.equal(verifier.verify(publicKeyPem, Buffer.from(sigB64, "base64url")), true);
});

test("scopeInstallationPermissions never requests contents:write or admin scopes and intersects with granted permissions", () => {
  assert.deepEqual(
    scopeInstallationPermissions({ contents: "write", pull_requests: "write", metadata: "read", checks: "read", statuses: "read", administration: "write", workflows: "write" }),
    { contents: "read", metadata: "read", pull_requests: "write", checks: "read", statuses: "read" },
  );
  assert.deepEqual(
    scopeInstallationPermissions({ contents: "write", pull_requests: "write", metadata: "read" }),
    { contents: "read", metadata: "read", pull_requests: "write" },
  );
  assert.deepEqual(
    scopeInstallationPermissions({ contents: "read", pull_requests: "read", metadata: "read" }),
    { contents: "read", metadata: "read", pull_requests: "read" },
  );
  assert.deepEqual(
    scopeInstallationPermissions(null),
    { contents: "read", metadata: "read", pull_requests: "write" },
  );
});

test("installationTokenSource mints scoped tokens, caches until 5 minutes before expiry, single-flights concurrent callers, and reports doctor status without false expiry warnings", async () => {
  let now = Date.UTC(2026, 11, 1, 12, 0, 0);
  let mintCount = 0;
  const requests: { url: string; method: string; body: unknown }[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    requests.push({ url, method, body });
    if (url.endsWith("/app/installations/42")) {
      return new Response(JSON.stringify({ permissions: { contents: "write", pull_requests: "write", metadata: "read", checks: "read", statuses: "read", workflows: "write" } }), { status: 200 });
    }
    if (url.endsWith("/app/installations/42/access_tokens")) {
      mintCount++;
      const exp = new Date(now + 60 * 60_000).toISOString();
      return new Response(JSON.stringify({ token: `ghs_mint_${mintCount}`, expires_at: exp }), { status: 201 });
    }
    throw new Error(`unexpected url: ${url}`);
  };

  const source = installationTokenSource({ appId: "123", installationId: 42, privateKeyPem }, fakeFetch, () => now);
  const [a, b] = await Promise.all([source.token(), source.token()]);
  assert.equal(a, "ghs_mint_1");
  assert.equal(b, "ghs_mint_1");
  assert.equal(mintCount, 1, "concurrent callers share one mint");
  const mintReq = requests.find((r) => r.url.endsWith("/access_tokens"))!;
  assert.deepEqual(mintReq.body, { permissions: { contents: "read", metadata: "read", pull_requests: "write", checks: "read", statuses: "read" } });
  assert.deepEqual(await source.status(), { kind: "accepted", expiresAt: null, source: "app" });

  // Still cached 10 minutes before expiry.
  now += 50 * 60_000;
  assert.equal(await source.token(), "ghs_mint_1");
  assert.equal(mintCount, 1);

  // Refreshes once within 5-minute lead window.
  now += 6 * 60_000;
  assert.equal(installationRefreshLeadMs, 5 * 60_000);
  assert.equal(await source.token(), "ghs_mint_2");
  assert.equal(mintCount, 2);
});

test("installationTokenSource keeps returning a still-valid cached token with backoff if a pre-expiry refresh fails, and fails once expired", async () => {
  let now = Date.UTC(2026, 11, 1, 12, 0, 0);
  let failMint = false;
  let mintAttempts = 0;
  const source = installationTokenSource(
    { appId: "123", installationId: 42, privateKeyPem },
    async (input) => {
      if (String(input).endsWith("/app/installations/42")) {
        return new Response(JSON.stringify({ permissions: { contents: "write", pull_requests: "write", metadata: "read" } }), { status: 200 });
      }
      mintAttempts++;
      if (failMint) return new Response("{}", { status: 503 });
      return new Response(JSON.stringify({ token: "ghs_cached_1", expires_at: new Date(now + 60 * 60_000).toISOString() }), { status: 201 });
    },
    () => now,
  );
  assert.equal(await source.token(), "ghs_cached_1");
  assert.equal(mintAttempts, 1);
  failMint = true;
  // Inside 5-min lead window (4 min left): tries once, backs off 30s, keeps returning cached token.
  now += 56 * 60_000;
  assert.equal(await source.token(), "ghs_cached_1");
  assert.equal(mintAttempts, 2);
  now += 10_000;
  assert.equal(await source.token(), "ghs_cached_1");
  assert.equal(mintAttempts, 2, "does not hammer GitHub during 30s backoff");
  // After 30s backoff, retries once more.
  now += 25_000;
  assert.equal(await source.token(), "ghs_cached_1");
  assert.equal(mintAttempts, 3);
  // Once expired: throws the mint failure with source: 'app' on status().
  now += 5 * 60_000;
  await assert.rejects(source.token(), /HTTP 503/);
  await assert.rejects(source.status(), (err: unknown) => (err as { source?: unknown })?.source === "app");
});

test("installationTokenSource.status reports refused on 401/403/404", async () => {
  const source = installationTokenSource(
    { appId: "123", installationId: 42, privateKeyPem },
    async (input) => new Response("{}", { status: String(input).endsWith("/access_tokens") ? 401 : 404 }),
  );
  assert.deepEqual(await source.status(), { kind: "refused", source: "app" });
});

test("githubDeviceFlow handles start, poll (pending, slow_down, complete, denied, non-expiring), and refresh without client_secret", async () => {
  const now = Date.UTC(2026, 11, 1, 12, 0, 0);
  const sent: { url: string; params: Record<string, string> }[] = [];
  const replies: { status: number; body: unknown }[] = [
    { status: 200, body: { device_code: "dc_secret_1", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 } },
    { status: 200, body: { error: "authorization_pending" } },
    { status: 200, body: { error: "slow_down", interval: 10 } },
    { status: 200, body: { access_token: "ghu_access_1", expires_in: 28800, refresh_token: "ghr_refresh_1", refresh_token_expires_in: 15897600, token_type: "bearer" } },
    { status: 200, body: { access_token: "ghu_access_2", expires_in: 28800, refresh_token: "ghr_refresh_2", refresh_token_expires_in: 15897600, token_type: "bearer" } },
    { status: 200, body: { error: "bad_refresh_token", error_description: "The refresh token passed is incorrect or expired." } },
    { status: 403, body: { message: "You have exceeded a secondary rate limit" } },
    { status: 503, body: {} },
    { status: 200, body: { access_token: "ghu_no_refresh", token_type: "bearer" } },
  ];

  const fakeFetch: typeof fetch = async (input, init) => {
    const params = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")));
    sent.push({ url: String(input), params });
    const next = replies.shift()!;
    return new Response(JSON.stringify(next.body), { status: next.status });
  };

  const flow = githubDeviceFlow("Iv23liTestClient", fakeFetch, () => now);
  const started = await flow.start();
  assert.deepEqual(started, {
    deviceCode: "dc_secret_1",
    userCode: "ABCD-1234",
    verificationUri: "https://github.com/login/device",
    expiresAtMs: now + 900_000,
    intervalSeconds: 5,
  });
  assert.deepEqual(sent[0], { url: "https://github.com/login/device/code", params: { client_id: "Iv23liTestClient" } });

  assert.deepEqual(await flow.poll("dc_secret_1"), { kind: "pending" });
  assert.deepEqual(await flow.poll("dc_secret_1"), { kind: "slow_down", intervalSeconds: 10 });
  const completed = await flow.poll("dc_secret_1");
  assert.equal(completed.kind, "complete");
  assert.deepEqual(completed.credential, {
    accessToken: "ghu_access_1",
    expiresAt: now + 28800_000,
    refreshToken: "ghr_refresh_1",
    refreshExpiresAt: now + 15897600_000,
  });

  // Refresh omits client_secret and returns rotated tokens.
  const refreshed = await flow.refresh("ghr_refresh_1");
  assert.equal(refreshed.accessToken, "ghu_access_2");
  assert.equal(refreshed.refreshToken, "ghr_refresh_2");
  assert.deepEqual(sent[4], {
    url: "https://github.com/login/oauth/access_token",
    params: { client_id: "Iv23liTestClient", grant_type: "refresh_token", refresh_token: "ghr_refresh_1" },
  });
  assert.equal("client_secret" in sent[4]!.params, false);

  // Permanent error throws GithubRefreshRefused without leaking tokens.
  await assert.rejects(
    flow.refresh("ghr_refresh_2"),
    (err: unknown) => err instanceof GithubRefreshRefused && err.why === "GitHub refused to refresh it with bad_refresh_token" && !err.message.includes("ghr_refresh_2"),
  );

  // Secondary rate limit 403 is transient (not GithubRefreshRefused).
  await assert.rejects(
    flow.refresh("ghr_refresh_2"),
    (err: unknown) => err instanceof Error && !(err instanceof GithubRefreshRefused) && /HTTP 403/.test(err.message),
  );

  // Transient 503 throws generic Error (not GithubRefreshRefused).
  await assert.rejects(
    flow.refresh("ghr_refresh_2"),
    (err: unknown) => err instanceof Error && !(err instanceof GithubRefreshRefused) && /HTTP 503/.test(err.message),
  );

  // Non-expiring token without refresh_token fails with clear guidance.
  const noRefresh = await flow.poll("dc_secret_1");
  assert.equal(noRefresh.kind, "failed");
  assert.match(noRefresh.why, /Enable expiring user tokens/);
});

test("githubDeviceFlow treats SyntaxError as non-JSON and surfaces stream read errors", async () => {
  const nonJson = githubDeviceFlow("Iv23liTestClient", async () => new Response("<html>502</html>", { status: 200 }));
  await assert.rejects(nonJson.poll("dc_1"), /returned non-JSON/);

  const streamFailed = githubDeviceFlow("Iv23liTestClient", async () => ({
    ok: true,
    status: 200,
    json: async () => { throw new TypeError("body stream aborted"); },
  } as unknown as Response));
  await assert.rejects(streamFailed.poll("dc_1"), { name: "TypeError", message: "body stream aborted" });
});
