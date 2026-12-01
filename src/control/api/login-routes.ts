import type { AuthInteraction, Credential, CredentialStore } from "@earendil-works/pi-ai";
import { HttpError } from "../http-error.ts";
import { NoGithubIdentity, tokenFault, type Login, type LoginStore } from "../logins.ts";
import type { GitHubDeviceFlow } from "../github-app.ts";
import { harnessModels, loginChatGpt } from "../harness/credentials.ts";
import type { GitIdentity } from "../../protocol/spawn.ts";
import { loginKinds, loginRoutes as routes, tokenKinds, type ChatgptSignIn, type GithubSignIn, type GithubSignInPoll, type LoginKind, type TokenKind } from "../../contract/logins.ts";
import { ok, on, type ApiKit, type RouteEntry } from "./kit.ts";
import { Refusal } from "../refusal.ts";
import type { Person } from "../../ids.ts";
import type { Caller, Policy } from "./access.ts";

/**
 * A person reads, sets and removes only their own logins, so no route names a person. No node, pylon or the control
 * plane passes the person role.
 */
const own = (action: string) => ({ role: "person", action }) satisfies Policy;

/** The token of a body that is `{"token": string}` and nothing else. A schema's refusal would quote a key, which may be the token. */
function tokenOf(body: unknown): string {
  const keys = typeof body === "object" && body !== null && !Array.isArray(body) ? Object.keys(body) : [];
  const token = (body as { token?: unknown } | null)?.token;
  if (keys.length !== 1 || typeof token !== "string") throw new HttpError(400, 'the body must be {"token": string} and nothing else');
  return token.trim();
}

function kindOf(kind: string): LoginKind {
  if ((loginKinds as readonly string[]).includes(kind)) return kind as LoginKind;
  throw new HttpError(404, `no login ${kind}: the logins are ${loginKinds.join(", ")}`);
}

/** A GitHub token is stored with the identity GitHub reads for it, so a token GitHub refuses or cannot be asked about is not stored. */
async function loginOf(kind: TokenKind, token: string, githubIdentity: (token: string) => Promise<GitIdentity>): Promise<Login> {
  if (kind === "claude") return { kind, token };
  try {
    return { kind, token, identity: await githubIdentity(token) };
  } catch (err) {
    if (!(err instanceof NoGithubIdentity)) throw err;
    throw new HttpError(err.refused ? 400 : 502, `the github token was not stored: ${err.message}. Its git identity comes from GitHub${err.refused ? "" : ", so try again"}`);
  }
}

/** How long a ChatGPT sign-in waits for its redirect URL. */
export const chatgptSignInMs = 10 * 60_000;
/** Where OpenAI sends the browser once the person approves, which pi-ai's Sign in with ChatGPT names. */
export const chatgptRedirect = "http://127.0.0.1:1455/auth/callback";

/**
 * pi-ai's Sign in with ChatGPT for one person, with their device ID: it notifies the URL to approve, then prompts for
 * the redirect URL and exchanges its code. Tests stand in for it.
 */
export type ChatgptSignInFlow = (deviceId: string, interaction: AuthInteraction) => Promise<Credential>;

/** pi-ai's flow, run against a store of its own, so the person's file is written only in their turn. */
export const piChatgptSignIn: ChatgptSignInFlow = async (deviceId, interaction) => {
  let signedIn: Credential | undefined;
  const scratch: CredentialStore = {
    read: async () => signedIn,
    list: async () => [],
    modify: async (_id, fn) => signedIn = await fn(signedIn) ?? signedIn,
    delete: async () => { signedIn = undefined; },
  };
  const credentials = { store: scratch, deviceId };
  await loginChatGpt(harnessModels(credentials), credentials, interaction);
  if (signedIn === undefined) throw new Error("the sign-in stored no credential");
  return signedIn;
};

/**
 * The ChatGPT sign-ins of a shared install. One is pending at a time, because OpenAI returns the browser to one port of
 * the control plane, which pi-ai opens for it. It ends at its deadline, once a redirect URL is taken, or when its person
 * starts another. A paste must come from the person who started it, carry its state and a code, and come before its
 * deadline. A wrong state or a missing code is refused and leaves it pending. An error OpenAI put in the URL, with the
 * sign-in's state, ends it.
 */
export interface ChatgptLogins {
  start(person: Person): Promise<ChatgptSignIn>;
  finish(person: Person, url: string): Promise<void>;
  /** The person's ChatGPT login changed outside a sign-in, as at a logout, so their pylons are handed what is left. */
  changed(person: Person): void;
  close(): Promise<void>;
}

interface Pending { person: Person; state: string; endsAt: number; taken: boolean; stop: AbortController; paste(url: string): void; credential: Promise<Credential>; ended: Promise<void> }

const noSignIn = () => new Refusal("conflict", `you have no ChatGPT sign-in pending. One ends ${chatgptSignInMs / 60_000} minutes after nexus login chatgpt starts it, and once its redirect URL is taken. Run nexus login chatgpt again`);
/** What failed in an exchange, in words that never quote OpenAI's answer, which pi-ai's message holds. */
const exchangeFault = (err: unknown) => {
  const status = /\((\d{3})\)/.exec((err as Error).message)?.[1];
  return status === undefined ? "the exchange of its code failed" : `OpenAI answered the exchange of its code with ${status}`;
};

export function chatgptLogins(options: { logins: Pick<LoginStore, "chatgptDevice" | "signedIn">; flow?: ChatgptSignInFlow; changed(person: Person): void; now?: () => number }): ChatgptLogins {
  const { logins, flow = piChatgptSignIn, changed, now = Date.now } = options;
  let pending: Pending | null = null;
  /** Starts run one at a time, so a start awaiting its device ID or its URL is the pending one before another is judged. */
  let starting: Promise<unknown> = Promise.resolve();

  async function end(p: Pending) {
    p.stop.abort();
    await p.ended;
  }

  async function start(person: Person): Promise<ChatgptSignIn> {
    if (pending !== null && pending.person !== person && !pending.taken && now() < pending.endsAt) {
      throw new Refusal("conflict", `another person's ChatGPT sign-in is pending on this install until ${new Date(pending.endsAt).toISOString()}. One runs at a time, because OpenAI returns each to the same port of the control plane. Run nexus login chatgpt again then`);
    }
    if (pending !== null && pending.taken) throw new Refusal("conflict", "a ChatGPT sign-in on this install is exchanging its code with OpenAI. Run nexus login chatgpt again in a moment");
    if (pending !== null) await end(pending);
    const deviceId = await logins.chatgptDevice(person);
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), chatgptSignInMs);
    let paste!: (url: string) => void;
    const pasted = new Promise<string>((resolve) => { paste = resolve; });
    let shown!: (url: string) => void;
    const url = new Promise<string>((resolve) => { shown = resolve; });
    const credential = flow(deviceId, {
      signal: stop.signal,
      notify: (event) => { if (event.type === "auth_url") shown(event.url); },
      prompt: (prompt) => prompt.type === "manual_code"
        ? Promise.race([pasted, new Promise<never>((_, reject) => stop.signal.addEventListener("abort", () => reject(new Error("the sign-in ended")), { once: true }))])
        : Promise.reject(new Error(`Nexus answers no ${prompt.type} prompt`)),
    });
    const p: Pending = { person, state: "", endsAt: now() + chatgptSignInMs, taken: false, stop, paste, credential, ended: credential.then(() => {}, () => {}).finally(() => {
      clearTimeout(timer);
      if (pending === p) pending = null;
    }) };
    pending = p;
    const approve = await Promise.race([url, credential.then(() => null)]).catch((err: unknown) => {
      throw new Refusal("unavailable", `the ChatGPT sign-in could not start: ${(err as Error).message}`);
    });
    if (approve === null) throw new Refusal("unavailable", "the ChatGPT sign-in ended before it gave a URL");
    p.state = new URL(approve).searchParams.get("state") ?? "";
    return { url: approve, endsAt: new Date(p.endsAt).toISOString() };
  }

  return {
    start(person) {
      const started = starting.then(() => start(person));
      starting = started.catch(() => {});
      return started;
    },
    async finish(person, pastedUrl) {
      const p = pending;
      if (p === null || p.person !== person || p.taken || now() >= p.endsAt) throw noSignIn();
      let url: URL;
      try {
        url = new URL(pastedUrl.trim());
      } catch {
        throw new HttpError(400, `paste the whole address your browser shows once you approve, which starts with ${chatgptRedirect}`);
      }
      if (`${url.origin}${url.pathname}` !== chatgptRedirect) throw new HttpError(400, `the address must start with ${chatgptRedirect}, where OpenAI sends the browser once you approve`);
      if (url.searchParams.get("state") !== p.state) throw new HttpError(400, "that address belongs to another sign-in, as its state differs from this one's. Paste the address from the browser that opened the URL nexus login chatgpt printed last. This sign-in is still pending");
      const error = url.searchParams.get("error");
      if (error !== null) {
        await end(p);
        throw new HttpError(400, `ChatGPT turned the sign-in down${/^[a-z_]{1,64}$/.test(error) ? ` with ${error}` : ""}, so it ended. Run nexus login chatgpt again`);
      }
      if (!url.searchParams.get("code")) throw new HttpError(400, "that address holds no code. Paste the address your browser shows once you approve. This sign-in is still pending");
      p.taken = true;
      try {
        await logins.signedIn(person, () => {
          p.paste(url.href);
          return p.credential;
        });
      } catch (err) {
        await end(p);
        throw new HttpError(502, `the ChatGPT sign-in was not stored: ${exchangeFault(err)}. Run nexus login chatgpt again`);
      }
      changed(person);
    },
    changed,
    async close() {
      if (pending !== null) await end(pending);
    },
  };
}

function signIns(chatgpt: ChatgptLogins | undefined): ChatgptLogins {
  if (chatgpt !== undefined) return chatgpt;
  throw new Refusal("conflict", "this install signs no person in to ChatGPT, as it is a one-person install, whose harness has its own login. Sign it in with src/control/login.ts", "solo-install");
}

/**
 * Per-person GitHub App OAuth Device Flow sign-ins. Unlike ChatGPT, each person may have a pending device flow of
 * their own at the same time (no shared loopback port). Starting a new sign-in replaces that person's earlier one.
 */
export interface GithubLogins {
  start(person: Person): Promise<GithubSignIn>;
  poll(person: Person): Promise<{ status: "pending"; intervalSeconds: number } | { status: "complete" }>;
  /** The person's GitHub login changed outside a sign-in (such as at logout), so their pylons are handed what is left. */
  changed(person: Person): void;
  close(): Promise<void>;
}

interface PendingGithub { deviceCode: string; expiresAtMs: number; intervalSeconds: number; polling: boolean }

const noGithubSignIn = () => new Refusal("conflict", "you have no GitHub sign-in pending. Run nexus login github again");

export function githubLogins(options: {
  logins: Pick<LoginStore, "setGithubApp">;
  flow: Pick<GitHubDeviceFlow, "start" | "poll">;
  githubIdentity: (token: string) => Promise<GitIdentity>;
  changed(person: Person): void;
  now?: () => number;
}): GithubLogins {
  const { logins, flow, githubIdentity, changed, now = Date.now } = options;
  const pending = new Map<Person, PendingGithub>();

  return {
    async start(person) {
      let started;
      try {
        started = await flow.start();
      } catch (err) {
        throw new Refusal("unavailable", `the GitHub sign-in could not start: ${(err as Error).message}`);
      }
      pending.set(person, { deviceCode: started.deviceCode, expiresAtMs: started.expiresAtMs, intervalSeconds: started.intervalSeconds, polling: false });
      return {
        userCode: started.userCode,
        verificationUri: started.verificationUri,
        expiresAt: new Date(started.expiresAtMs).toISOString(),
        intervalSeconds: started.intervalSeconds,
      };
    },

    async poll(person) {
      const p = pending.get(person);
      if (p === undefined) throw noGithubSignIn();
      if (now() >= p.expiresAtMs) {
        pending.delete(person);
        throw new Refusal("conflict", "the GitHub sign-in code expired. Run nexus login github again");
      }
      if (p.polling) return { status: "pending", intervalSeconds: p.intervalSeconds };
      p.polling = true;
      try {
        let answer;
        try {
          answer = await flow.poll(p.deviceCode);
        } catch (err) {
          // 503 signals a transient poll hiccup while `pending` stays intact; terminal post-exchange identity errors use 502.
          throw new HttpError(503, `polling GitHub for the sign-in failed: ${(err as Error).message}`);
        }
        if (pending.get(person) !== p) throw noGithubSignIn();
        if (answer.kind === "pending") return { status: "pending", intervalSeconds: p.intervalSeconds };
        if (answer.kind === "slow_down") {
          p.intervalSeconds = answer.intervalSeconds ?? (p.intervalSeconds + 5);
          return { status: "pending", intervalSeconds: p.intervalSeconds };
        }
        if (answer.kind === "failed") {
          pending.delete(person);
          throw new HttpError(400, `${answer.why}. Run nexus login github again`);
        }
        let identity: GitIdentity;
        try {
          identity = await githubIdentity(answer.credential.accessToken);
        } catch (err) {
          pending.delete(person);
          if (!(err instanceof NoGithubIdentity)) throw err;
          throw new HttpError(err.refused ? 400 : 502, `the github login was not stored: ${err.message}. Its git identity comes from GitHub${err.refused ? "" : ", so try again"}`);
        }
        if (pending.get(person) !== p) throw noGithubSignIn();
        pending.delete(person);
        await logins.setGithubApp(person, answer.credential, identity);
        changed(person);
        return { status: "complete" };
      } finally {
        p.polling = false;
      }
    },

    changed(person) {
      pending.delete(person);
      changed(person);
    },

    async close() {
      pending.clear();
    },
  };
}

function githubSignIns(github: GithubLogins | undefined): GithubLogins {
  if (github !== undefined) return github;
  throw new Refusal("conflict", "this install has no GitHub App configured. Pipe a fine-grained token instead: pbpaste | nexus login github", "no-github-app");
}

export function loginRoutes(
  kit: Pick<ApiKit, "personAs">,
  store: LoginStore,
  githubIdentity: (token: string) => Promise<GitIdentity>,
  chatgpt?: ChatgptLogins,
  github?: GithubLogins,
): readonly RouteEntry[] {
  const view = async (person: Person) => ok({ person, set: await store.kinds(person), broken: await store.broken(person) });
  function personFor(r: Caller, action: string): Person {
    const person = kit.personAs(r);
    if (person === null) throw new Refusal("forbidden", `only a person in control.json's people may ${action}`);
    return person;
  }

  return [
    on(routes.list, own("read their logins"), (_, r) => view(personFor(r, "read their logins"))),
    on(routes.set, own("set a login"), async (params, r) => {
      const kind = kindOf(params.kind);
      const person = personFor(r, "set a login");
      if (!(tokenKinds as readonly string[]).includes(kind)) throw new HttpError(400, `a ${kind} login takes no token. Sign in with nexus login ${kind}, which prints a URL to approve`);
      if (kind === "github" && github !== undefined) throw new HttpError(400, "this install uses a GitHub App, so a github login takes no token. Run nexus login github in a terminal to sign in");
      const token = tokenOf(await r.body());
      const fault = tokenFault(kind as TokenKind, token);
      if (fault !== undefined) throw new HttpError(400, `the ${kind} token was not stored: ${fault}`);
      await store.set(person, await loginOf(kind as TokenKind, token, githubIdentity));
      return view(person);
    }),
    on(routes.remove, own("remove a login"), async (params, r) => {
      const kind = kindOf(params.kind);
      const person = personFor(r, "remove a login");
      await store.remove(person, kind);
      if (kind === "chatgpt") chatgpt?.changed(person);
      if (kind === "github") github?.changed(person);
      return view(person);
    }),
    on(routes.startChatgpt, own("sign in to ChatGPT"), async (_, r) => ok(await signIns(chatgpt).start(personFor(r, "sign in to ChatGPT")))),
    on(routes.finishChatgpt, own("finish a ChatGPT sign-in"), async (_, r) => {
      const person = personFor(r, "finish a ChatGPT sign-in");
      const body = await r.body();
      const url = (body as { url?: unknown } | null)?.url;
      if (typeof url !== "string" || Object.keys(body as object).length !== 1) throw new HttpError(400, 'the body must be {"url": string} and nothing else');
      await signIns(chatgpt).finish(person, url);
      return view(person);
    }),
    on(routes.startGithub, own("sign in to GitHub"), async (_, r) => ok(await githubSignIns(github).start(personFor(r, "sign in to GitHub")))),
    on(routes.pollGithub, own("finish a GitHub sign-in"), async (_, r) => {
      const person = personFor(r, "finish a GitHub sign-in");
      const polled = await githubSignIns(github).poll(person);
      if (polled.status === "pending") return ok(polled satisfies GithubSignInPoll);
      return ok({ status: "complete", logins: { person, set: await store.kinds(person), broken: await store.broken(person) } } satisfies GithubSignInPoll);
    }),
  ];
}
