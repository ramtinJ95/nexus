/**
 * GitHub App credentials for a shared install:
 *
 * 1. Installation tokens for the control plane's own GitHub client and template mirror: signed with the App's RSA
 *    private key as a short-lived RS256 JWT. Each minted installation token requests only read scopes plus
 *    pull-request writes for labels (never `contents: write`), so the control plane's API calls cannot push or merge.
 *    Note that when a single App also serves engineers' user tokens (requiring `contents: write` on the App itself),
 *    the PEM key itself can mint wider tokens; key-level separation would require a second read-only App.
 * 2. OAuth Device Flow for each engineer (`nexus login github`), plus 8-hour user access token renewal using the
 *    rotating refresh token (no client_secret is required for tokens minted through the Device Flow).
 *
 * No error message or log line ever quotes a token, refresh token, device code, or private key.
 */
import { createPrivateKey, createSign } from "node:crypto";
import type { TokenAnswer } from "./github.ts";

export interface GitHubAppConfig {
  appId: string;
  clientId: string;
  installationId: number;
  privateKeyPem: string;
}

/** Expiring user-to-server OAuth credential from GitHub App Device Flow or refresh. */
export interface GithubOAuthCredential {
  accessToken: string;
  /** Epoch ms when `accessToken` expires. */
  expiresAt: number;
  refreshToken: string;
  /** Epoch ms when `refreshToken` expires, when GitHub gave one. */
  refreshExpiresAt?: number;
}

export interface DeviceFlowStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresAtMs: number;
  intervalSeconds: number;
}

export type DeviceFlowPoll =
  | { kind: "pending" }
  | { kind: "slow_down"; intervalSeconds?: number }
  | { kind: "complete"; credential: GithubOAuthCredential }
  | { kind: "failed"; why: string };

/**
 * The maximum permission set the control plane's own installation token ever asks for. `contents` is capped at `read`
 * so the installation token can read files, trees, commits and mirror repositories, watch checks and statuses, and
 * apply pull-request labels — never push code or merge a pull request.
 */
export const installationPermissionCeiling = {
  contents: "read",
  metadata: "read",
  pull_requests: "write",
  checks: "read",
  statuses: "read",
} as const satisfies Record<string, "read" | "write">;

/** How far ahead of expiry an installation token is renewed. GitHub installation tokens live 60 minutes. */
export const installationRefreshLeadMs = 5 * 60_000;

/** Minimum wait before retrying a failed pre-expiry installation token mint while the cached token is still valid. */
export const installationRetryBackoffMs = 30_000;

/** How far ahead of expiry a person's 8-hour GitHub user token is renewed. */
export const githubRefreshLeadMs = 10 * 60_000;

/** Thrown when GitHub refuses a refresh token for good (expired, revoked, or bad grant), so the login is marked broken. */
export class GithubRefreshRefused extends Error {
  readonly why: string;
  constructor(why: string) {
    super(why);
    this.why = why;
  }
}

/** Validates at startup that `pem` is a parseable RSA private key, without quoting its contents on failure. */
export function assertPrivateKeyPem(pem: string): void {
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== "rsa") throw new Error("not an RSA key");
  } catch {
    throw new Error("github.privateKeyFile must hold a valid PEM-encoded RSA private key");
  }
}

const b64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

/** Signs a 9-minute RS256 App JWT (`iat` backdated 60s for clock skew, under GitHub's 10-minute cap). */
export function signAppJwt(appId: string, privateKeyPem: string, nowMs: number = Date.now()): string {
  const nowSec = Math.floor(nowMs / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat: nowSec - 60, exp: nowSec + 9 * 60, iss: appId }));
  const unsigned = `${header}.${payload}`;
  const signer = createSign("RSA-SHA256");
  signer.update(unsigned);
  signer.end();
  const signature = signer.sign(privateKeyPem).toString("base64url");
  return `${unsigned}.${signature}`;
}

/**
 * Intersects an installation's granted permissions with `installationPermissionCeiling` so we only request scopes the
 * installation actually holds, and never escalate above read + pull-request labels (never `contents: write`).
 */
export function scopeInstallationPermissions(granted: Record<string, string> | null): Record<string, "read" | "write"> {
  if (granted === null) return { contents: "read", metadata: "read", pull_requests: "write" };
  const scoped: Record<string, "read" | "write"> = {};
  for (const [perm, ceiling] of Object.entries(installationPermissionCeiling)) {
    const have = granted[perm];
    if (have !== "read" && have !== "write" && have !== "admin") continue;
    scoped[perm] = ceiling === "write" && (have === "write" || have === "admin") ? "write" : "read";
  }
  if (Object.keys(scoped).length === 0) return { contents: "read", metadata: "read", pull_requests: "write" };
  return scoped;
}

export interface InstallationTokenSource {
  /** Current installation access token, minting or refreshing it when within `installationRefreshLeadMs` of expiry. */
  token(): Promise<string>;
  /** Status for `nexus doctor`, refreshing if needed without leaking the token value. */
  status(): Promise<TokenAnswer>;
}

/**
 * Mints and caches scoped installation tokens for the control plane. Concurrent callers share one in-flight mint.
 */
export function installationTokenSource(
  config: Pick<GitHubAppConfig, "appId" | "installationId" | "privateKeyPem">,
  request: typeof fetch = fetch,
  clock: () => number = Date.now,
): InstallationTokenSource {
  let cached: { token: string; expiresAtMs: number } | null = null;
  let inFlight: Promise<{ token: string; expiresAtMs: number }> | null = null;
  let scopedPermissions: Record<string, "read" | "write"> | null = null;
  let retryAfterMs = 0;

  async function resolvePermissions(jwt: string): Promise<Record<string, "read" | "write">> {
    if (scopedPermissions !== null) return scopedPermissions;
    try {
      const res = await request(`https://api.github.com/app/installations/${config.installationId}`, {
        headers: {
          Authorization: `Bearer ${jwt}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: AbortSignal.timeout(15_000),
        redirect: "error",
      });
      if (res.ok) {
        const body = await res.json().catch(() => null) as { permissions?: Record<string, string> } | null;
        if (body?.permissions && typeof body.permissions === "object") {
          scopedPermissions = scopeInstallationPermissions(body.permissions);
          return scopedPermissions;
        }
      } else {
        await res.body?.cancel();
      }
    } catch {
      // Fall through to the minimal safe scope so a transient lookup hiccup or mock still mints a safe token.
    }
    return scopeInstallationPermissions(null);
  }

  async function mint(): Promise<{ token: string; expiresAtMs: number }> {
    const now = clock();
    const jwt = signAppJwt(config.appId, config.privateKeyPem, now);
    const permissions = await resolvePermissions(jwt);
    const res = await request(`https://api.github.com/app/installations/${config.installationId}/access_tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify({ permissions }),
      signal: AbortSignal.timeout(15_000),
      redirect: "error",
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw Object.assign(new Error(`GitHub App installation token request failed: HTTP ${res.status}`), { code: `HTTP-${res.status}`, status: res.status });
    }
    const body = await res.json().catch(() => null) as { token?: unknown; expires_at?: unknown } | null;
    if (typeof body?.token !== "string" || body.token === "") {
      throw new Error("GitHub App installation token answer held no token");
    }
    const parsedExpiry = typeof body.expires_at === "string" ? Date.parse(body.expires_at) : NaN;
    const expiresAtMs = Number.isFinite(parsedExpiry) ? parsedExpiry : now + 60 * 60_000;
    cached = { token: body.token, expiresAtMs };
    return cached;
  }

  async function current(): Promise<{ token: string; expiresAtMs: number }> {
    const now = clock();
    if (cached !== null && cached.expiresAtMs - now > installationRefreshLeadMs) return cached;
    if (cached !== null && cached.expiresAtMs > now && now < retryAfterMs) return cached;
    if (inFlight === null) {
      inFlight = mint().then((entry) => {
        retryAfterMs = 0;
        return entry;
      }).finally(() => { inFlight = null; });
    }
    try {
      return await inFlight;
    } catch (err) {
      // Inside the pre-expiry lead window, back off briefly and keep serving a still-valid cached token.
      const failedAt = clock();
      if (cached !== null && cached.expiresAtMs > failedAt) {
        retryAfterMs = failedAt + installationRetryBackoffMs;
        return cached;
      }
      throw err;
    }
  }

  return {
    async token() {
      return (await current()).token;
    },
    async status() {
      try {
        await current();
        // Installation tokens live 1 hour and renew automatically from the App key, so report no static expiry to doctor.
        return { kind: "accepted", expiresAt: null, source: "app" };
      } catch (err) {
        const status = (err as { status?: unknown }).status;
        if (status === 401 || status === 403 || status === 404) return { kind: "refused", source: "app" };
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), { source: "app" as const });
      }
    },
  };
}

/** Safe OAuth error code pattern so no secret or arbitrary response text enters an error message. */
const safeOAuthCode = /^[a-z0-9_]{1,64}$/;
const permanentRefreshErrors = new Set([
  "bad_refresh_token",
  "incorrect_client_credentials",
  "unauthorized_client",
  "invalid_grant",
  "access_denied",
  "expired_token",
  "unsupported_grant_type",
]);

function parseOAuthCredential(body: Record<string, unknown>, nowMs: number): GithubOAuthCredential | null {
  const accessToken = body.access_token;
  const refreshToken = body.refresh_token;
  const expiresIn = body.expires_in;
  if (typeof accessToken !== "string" || accessToken === "") return null;
  if (typeof refreshToken !== "string" || refreshToken === "") return null;
  if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) return null;
  const refreshExpiresIn = typeof body.refresh_token_expires_in === "number" && Number.isFinite(body.refresh_token_expires_in) && body.refresh_token_expires_in > 0
    ? nowMs + body.refresh_token_expires_in * 1000
    : undefined;
  return {
    accessToken,
    expiresAt: nowMs + expiresIn * 1000,
    refreshToken,
    ...refreshExpiresIn === undefined ? {} : { refreshExpiresAt: refreshExpiresIn },
  };
}

export interface GitHubDeviceFlow {
  start(): Promise<DeviceFlowStart>;
  poll(deviceCode: string): Promise<DeviceFlowPoll>;
  refresh(refreshToken: string): Promise<GithubOAuthCredential>;
}

/**
 * GitHub App OAuth Device Flow + 8-hour user token refresh (no `client_secret` required for device-flow tokens).
 */
export function githubDeviceFlow(
  clientId: string,
  request: typeof fetch = fetch,
  clock: () => number = Date.now,
): GitHubDeviceFlow {
  const headers = { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" };

  return {
    async start() {
      const now = clock();
      const body = new URLSearchParams({ client_id: clientId }).toString();
      const res = await request("https://github.com/login/device/code", {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(15_000),
        redirect: "error",
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`GitHub refused the device sign-in start with HTTP ${res.status}`);
      }
      const data = await res.json().catch(() => null) as Record<string, unknown> | null;
      if (
        typeof data?.device_code !== "string" || data.device_code === ""
        || typeof data.user_code !== "string" || data.user_code === ""
        || typeof data.verification_uri !== "string" || data.verification_uri === ""
        || typeof data.expires_in !== "number" || !Number.isFinite(data.expires_in) || data.expires_in <= 0
      ) {
        throw new Error("GitHub's device sign-in start returned an incomplete answer");
      }
      const intervalSeconds = typeof data.interval === "number" && Number.isFinite(data.interval) && data.interval >= 1 ? Math.ceil(data.interval) : 5;
      return {
        deviceCode: data.device_code,
        userCode: data.user_code,
        verificationUri: data.verification_uri,
        expiresAtMs: now + data.expires_in * 1000,
        intervalSeconds,
      };
    },

    async poll(deviceCode) {
      const now = clock();
      const body = new URLSearchParams({
        client_id: clientId,
        device_code: deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }).toString();
      const res = await request("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(15_000),
        redirect: "error",
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`GitHub answered the device sign-in poll with HTTP ${res.status}`);
      }
      const data = await res.json().catch(() => null) as Record<string, unknown> | null;
      if (data === null) throw new Error("GitHub's device sign-in poll returned non-JSON");
      const error = typeof data.error === "string" ? data.error : null;
      if (error === "authorization_pending") return { kind: "pending" };
      if (error === "slow_down") {
        const intervalSeconds = typeof data.interval === "number" && Number.isFinite(data.interval) && data.interval >= 1 ? Math.ceil(data.interval) : undefined;
        return intervalSeconds === undefined ? { kind: "slow_down" } : { kind: "slow_down", intervalSeconds };
      }
      if (error === "expired_token") return { kind: "failed", why: "the GitHub sign-in code expired" };
      if (error === "access_denied") return { kind: "failed", why: "the GitHub sign-in was turned down" };
      if (error !== null) {
        const label = safeOAuthCode.test(error) ? error : "an error";
        return { kind: "failed", why: `GitHub refused the sign-in with ${label}` };
      }
      const credential = parseOAuthCredential(data, now);
      if (credential === null) {
        if (typeof data.access_token === "string" && data.access_token !== "" && typeof data.refresh_token !== "string") {
          return { kind: "failed", why: "GitHub issued a non-expiring token with no refresh token. Enable expiring user tokens on the GitHub App" };
        }
        return { kind: "failed", why: "GitHub returned an incomplete OAuth token" };
      }
      return { kind: "complete", credential };
    },

    async refresh(refreshToken) {
      const now = clock();
      const body = new URLSearchParams({
        client_id: clientId,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }).toString();
      const res = await request("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(15_000),
        redirect: "error",
      });
      // Only 400/401 HTTP statuses (or explicit permanent OAuth error codes below) indicate a permanently dead grant;
      // 403/429 can be transient GitHub secondary rate limits and should retry on the next pass.
      // Note: if a refresh times out after GitHub already rotated the refresh token, the next attempt will receive
      // `bad_refresh_token` and mark the login broken (inherent to single-use rotating refresh tokens).
      if (res.status === 400 || res.status === 401) {
        await res.body?.cancel();
        throw new GithubRefreshRefused(`GitHub refused to refresh it with ${res.status}`);
      }
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`GitHub token refresh failed: HTTP ${res.status}`);
      }
      const data = await res.json().catch(() => null) as Record<string, unknown> | null;
      if (data === null) throw new Error("GitHub token refresh returned non-JSON");
      const error = typeof data.error === "string" ? data.error : null;
      if (error !== null) {
        if (permanentRefreshErrors.has(error)) {
          throw new GithubRefreshRefused(`GitHub refused to refresh it with ${error}`);
        }
        const label = safeOAuthCode.test(error) ? error : "an error";
        throw new Error(`GitHub token refresh returned ${label}`);
      }
      const credential = parseOAuthCredential(data, now);
      if (credential === null) throw new Error("GitHub token refresh returned an incomplete credential");
      return credential;
    },
  };
}
