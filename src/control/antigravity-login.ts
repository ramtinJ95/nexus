/**
 * The install's Sign in with Google for Antigravity, which the control plane holds so it never enters a pylon. The
 * person signs in once with PKCE through `agy`'s own OAuth client, whose ID and secret ship in its public binary and
 * which control.json's antigravityClientFile names. The control plane keeps the refresh token in a file of its own,
 * refreshes the access token with ten minutes left, and tokenHandoff (chatgpt-token.ts) hands it to every probe as
 * NEXUS_ANTIGRAVITY_TOKEN. A refresh Google refuses with invalid_grant signs the login out until the next sign-in.
 *
 * No message here holds a token, a code, or what Google's token endpoint answered beyond its status and OAuth error code.
 */
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { antigravityRedirect, type AntigravityLogin, type AntigravitySignIn } from "../contract/logins.ts";
import { serialQueue } from "../util/single-flight.ts";
import { HttpError } from "./http-error.ts";
import { parseOAuthErrorCode, pendingOAuthSlot } from "./oauth-flow.ts";
import { writeAtomic } from "./person-files.ts";
import { Refusal } from "./refusal.ts";

export const googleSignInUrl = "https://accounts.google.com/o/oauth2/auth";
export const googleTokenUrl = "https://oauth2.googleapis.com/token";
/** The scopes `agy acp --login` asks for. */
const scopes = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
  "https://www.googleapis.com/auth/aicode",
  "openid",
];
export const antigravitySignInMs = 10 * 60_000;
/** An access token lives 3599 s. Refreshed with this much left, every probe has the new one several handoffs before the old expires. */
const refreshLeftMs = 10 * 60_000;
const tokenCallMs = 30_000;

export const antigravityLoginFile = (harnessCredentials: string) => join(dirname(harnessCredentials), "antigravity-login.json");

const clientSchema = z.strictObject({ clientId: z.string().min(1), clientSecret: z.string().min(1) });
type Client = z.infer<typeof clientSchema>;

const heldSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("signed-in"), refreshToken: z.string().min(1), accessToken: z.string().min(1), expiresAt: z.iso.datetime() }),
  z.strictObject({ state: z.literal("signed-out"), at: z.iso.datetime(), why: z.string().min(1) }),
]);
type Held = z.infer<typeof heldSchema>;

const answerSchema = z.looseObject({ access_token: z.string().min(1), expires_in: z.number().positive(), refresh_token: z.string().min(1).optional() });

/** Google's token endpoint answered with an error: its status, and its OAuth error code when that is one. */
export class TokenRefused extends Error {
  readonly code: string | null;
  constructor(status: number, code: string | null) {
    super(`Google answered ${status}${code === null ? "" : ` ${code}`}`);
    this.code = code;
  }
}

async function readClient(path: string): Promise<Client> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((err: NodeJS.ErrnoException) => {
    throw new Error(`antigravityClientFile ${path} cannot be read, with a ${err.code ?? err.name} error`);
  });
  let text: string;
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error(`antigravityClientFile ${path} is not a regular file`);
    if ((stat.mode & 0o077) !== 0) throw new Error(`antigravityClientFile ${path} has mode ${(stat.mode & 0o777).toString(8)}, so others can read the client secret. Run chmod 600 ${path}`);
    text = await file.readFile("utf8");
  } finally {
    await file.close();
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    throw new Error(`antigravityClientFile ${path} must hold {"clientId": string, "clientSecret": string} and nothing else`);
  }
  const parsed = clientSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`antigravityClientFile ${path} must hold {"clientId": string, "clientSecret": string} and nothing else`);
  return parsed.data;
}

async function callToken(endpoint: string, form: Record<string, string>): Promise<z.infer<typeof answerSchema>> {
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(form),
      signal: AbortSignal.timeout(tokenCallMs),
    });
  } catch (err) {
    throw new Error((err as Error).name === "TimeoutError" ? `Google's token endpoint did not answer in ${tokenCallMs / 1000} s` : "Google's token endpoint could not be reached");
  }
  const body: unknown = await response.json().catch((err: unknown) => {
    if (err instanceof SyntaxError) return null;
    throw err;
  });
  if (!response.ok) {
    throw new TokenRefused(response.status, parseOAuthErrorCode((body as { error?: unknown } | null)?.error));
  }
  const answer = answerSchema.safeParse(body);
  if (!answer.success) throw new Error(`Google answered ${response.status} without an access token and its lifetime`);
  return answer.data;
}

const base64url = (bytes: Buffer) => bytes.toString("base64url");

export interface AntigravityLogins {
  /** Starts a sign-in, which ends at `endsAt`, and gives the link to open. A start replaces a pending one. */
  start(): Promise<AntigravitySignIn>;
  /** Exchanges the code the callback page shows, or the callback's whole address, and stores the login. */
  finish(pasted: string): Promise<AntigravityLogin>;
  /** The access token every probe is handed, refreshed with ten minutes left, or undefined while no one is signed in. */
  token(): Promise<string | undefined>;
  state(): Promise<AntigravityLogin>;
}

const noSignIn = () => new Refusal("conflict", `no Antigravity sign-in is pending. One ends ${antigravitySignInMs / 60_000} minutes after nexus login antigravity starts it, and once its code is taken. Run nexus login antigravity again`);

export function antigravityLogins(options: { file: string; clientFile: string; tokenUrl?: string; now?: () => number; log?: (message: string) => void }): AntigravityLogins {
  const { file, clientFile, tokenUrl = googleTokenUrl, now = Date.now, log = (message: string) => console.error(message) } = options;
  /** One pending sign-in at a time; a start waits for an exchange in flight so it cannot write over the new login. */
  const slot = pendingOAuthSlot<{ verifier: string; state: string }>(now);
  /** Every read and write of the file, so a refresh never writes over a sign-in that finished meanwhile. */
  const turns = serialQueue();

  async function read(): Promise<Held | null> {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      throw new Error(`${file} is not an Antigravity login this release reads`);
    }
    const parsed = heldSchema.safeParse(raw);
    if (!parsed.success) throw new Error(`${file} is not an Antigravity login this release reads`);
    return parsed.data;
  }

  async function write(held: Held): Promise<void> {
    await writeAtomic(file, `${JSON.stringify(held, null, 2)}\n`, { fsync: true, syncDir: true });
  }

  const expiresAt = (seconds: number) => new Date(now() + seconds * 1000).toISOString();
  const stateOf = (held: Held | null): AntigravityLogin =>
    held === null ? { state: "none" } : held.state === "signed-in" ? { state: "signed-in" } : { state: "signed-out", at: held.at, why: held.why };

  async function refresh(held: Extract<Held, { state: "signed-in" }>): Promise<string | undefined> {
    const client = await readClient(clientFile);
    let answer: z.infer<typeof answerSchema>;
    try {
      answer = await callToken(tokenUrl, { client_id: client.clientId, client_secret: client.clientSecret, grant_type: "refresh_token", refresh_token: held.refreshToken });
    } catch (err) {
      if (!(err instanceof TokenRefused && err.code === "invalid_grant")) throw new Error(`refreshing the Antigravity login failed, and the next pass tries again: ${(err as Error).message}`);
      const why = "Google refused its refresh with invalid_grant";
      await write({ state: "signed-out", at: new Date(now()).toISOString(), why });
      log(`the Antigravity login is signed out, as ${why}. Run nexus login antigravity`);
      return undefined;
    }
    await write({ ...held, accessToken: answer.access_token, expiresAt: expiresAt(answer.expires_in), refreshToken: answer.refresh_token ?? held.refreshToken });
    return answer.access_token;
  }

  return {
    async start() {
      let client: Client;
      try {
        client = await readClient(clientFile);
      } catch (err) {
        throw new Refusal("unavailable", `the Antigravity sign-in could not start: ${(err as Error).message}`);
      }
      // After the read, so no exchange can begin between this check and the pending sign-in this start installs.
      if (slot.isExchanging()) throw new Refusal("conflict", "an Antigravity sign-in is exchanging its code with Google. Run nexus login antigravity again in a moment");
      const verifier = base64url(randomBytes(32));
      const p = slot.install({ verifier, state: base64url(randomBytes(16)) }, now() + antigravitySignInMs);
      const url = new URL(googleSignInUrl);
      url.search = new URLSearchParams({
        access_type: "offline",
        client_id: client.clientId,
        code_challenge: base64url(createHash("sha256").update(verifier).digest()),
        code_challenge_method: "S256",
        prompt: "consent",
        redirect_uri: antigravityRedirect,
        response_type: "code",
        scope: scopes.join(" "),
        state: p.data.state,
      }).toString();
      return { url: url.href, endsAt: new Date(p.endsAt).toISOString() };
    },

    async finish(pasted) {
      const p = slot.active();
      if (p === null) throw noSignIn();
      let code = pasted.trim();
      if (code.startsWith(antigravityRedirect)) {
        const url = new URL(code);
        if (url.searchParams.get("state") !== p.data.state) throw new HttpError(400, "that address belongs to another sign-in, as its state differs from this one's. Paste the code from the browser that opened the link nexus login antigravity printed last. This sign-in is still pending");
        code = url.searchParams.get("code") ?? "";
      }
      if (!/^[\x21-\x7e]{1,2048}$/.test(code)) throw new HttpError(400, `paste the code the page at ${antigravityRedirect} shows once you sign in. This sign-in is still pending`);
      return await slot.claim(p, async () => {
        let answer: z.infer<typeof answerSchema>;
        try {
          const client = await readClient(clientFile);
          answer = await callToken(tokenUrl, { client_id: client.clientId, client_secret: client.clientSecret, code, code_verifier: p.data.verifier, grant_type: "authorization_code", redirect_uri: antigravityRedirect });
        } catch (err) {
          throw new HttpError(502, `the Antigravity sign-in was not stored: ${(err as Error).message}. Run nexus login antigravity again`);
        }
        if (answer.refresh_token === undefined) throw new HttpError(502, "the Antigravity sign-in was not stored: Google's answer held no refresh token. Run nexus login antigravity again");
        const held: Held = { state: "signed-in", refreshToken: answer.refresh_token, accessToken: answer.access_token, expiresAt: expiresAt(answer.expires_in) };
        await turns.run(() => write(held));
        return stateOf(held);
      }, { clearOnClaim: true });
    },

    token: () => turns.run(async () => {
      const held = await read();
      if (held?.state !== "signed-in") return undefined;
      return Date.parse(held.expiresAt) - now() > refreshLeftMs ? held.accessToken : refresh(held);
    }),

    state: () => turns.run(async () => stateOf(await read())),
  };
}
