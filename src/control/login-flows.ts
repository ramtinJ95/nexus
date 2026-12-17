/**
 * Stateful browser / device-flow sign-in services for a shared install: ChatGPT OAuth (one at a time, bound to OpenAI's
 * fixed loopback redirect) and GitHub App OAuth Device Flow (one per person).
 */
import type { AuthInteraction, Credential, CredentialStore } from "@earendil-works/pi-ai";
import { chatgptRedirect, codexRedirect, type ChatgptSignIn, type GithubSignIn } from "../contract/logins.ts";
import { codexLoginName } from "../protocol/secret-grants.ts";
import type { Person } from "../foundation/ids.ts";
import type { GitIdentity } from "../protocol/spawn.ts";
import { serialQueue } from "../util/single-flight.ts";
import type { GitHubDeviceFlow } from "./github-app.ts";
import { harnessModels, loginChatGpt, loginCodex } from "./harness/credentials.ts";
import { NoGithubIdentity, type LoginStore } from "./logins.ts";
import { parseOAuthErrorCode, pendingOAuthSlot } from "./oauth-flow.ts";
import { Refusal } from "./refusal.ts";

export const chatgptSignInMs = 10 * 60_000;

/**
 * pi-ai's Sign in with ChatGPT for one person, with their device ID: it notifies the URL to approve, then prompts for
 * the redirect URL and exchanges its code. Tests stand in for it.
 */
export type ChatgptSignInFlow = (deviceId: string, interaction: AuthInteraction) => Promise<Credential>;

/** Converts a NoGithubIdentity error to the refusal kind callers expect (invalid when GitHub refused the token, upstream when unreachable). */
export function githubIdentityRefusal(what: string, err: unknown): never {
  if (!(err instanceof NoGithubIdentity)) throw err;
  throw new Refusal(err.refused ? "invalid" : "upstream", `${what} was not stored: ${err.message}. Its git identity comes from GitHub${err.refused ? "" : ", so try again"}`);
}

/** Runs one of pi-ai's flows against a store of its own, so the login's file is written only in its turn. */
async function scratchSignIn(deviceId: string, login: (models: ReturnType<typeof harnessModels>, credentials: { store: CredentialStore; deviceId: string }) => Promise<void>): Promise<Credential> {
  let signedIn: Credential | undefined;
  const scratch: CredentialStore = {
    read: async () => signedIn,
    list: async () => [],
    modify: async (_id, fn) => signedIn = await fn(signedIn) ?? signedIn,
    delete: async () => { signedIn = undefined; },
  };
  const credentials = { store: scratch, deviceId };
  await login(harnessModels(credentials), credentials);
  if (signedIn === undefined) throw new Error("the sign-in stored no credential");
  return signedIn;
}
const piChatgptSignIn: ChatgptSignInFlow = (deviceId, interaction) => scratchSignIn(deviceId, (models, credentials) => loginChatGpt(models, credentials, interaction));
/** pi-ai's Codex sign-in, the install's Codex login. It sends no device ID. */
export const piCodexSignIn: ChatgptSignInFlow = (deviceId, interaction) => scratchSignIn(deviceId, (models) => loginCodex(models, interaction));

/** A login signed in through OpenAI's loopback redirect, which the person pastes back: its name in `nexus login`, its words, and the redirect. */
export interface PastedLogin { readonly name: string; readonly label: string; readonly redirect: string }
const chatgptPasted: PastedLogin = { name: "chatgpt", label: "ChatGPT", redirect: chatgptRedirect };
/** The install's Codex login, on a one-person install. */
export const codexPasted: PastedLogin = { name: codexLoginName, label: "Codex", redirect: codexRedirect };

/**
 * The ChatGPT sign-ins of a shared install, or the Codex sign-in of a one-person install. One is pending at a time,
 * because OpenAI returns the browser to one port of the control plane, which pi-ai opens for it.
 */
export interface ChatgptLogins {
  start(person: Person): Promise<ChatgptSignIn>;
  finish(person: Person, url: string): Promise<void>;
  /** The person's ChatGPT login changed outside a sign-in, as at a logout, so their pylons are handed what is left. */
  changed(person: Person): void;
  close(): Promise<void>;
}

interface PendingChatgpt { person: Person; state: string | null; stop: AbortController; paste(url: string): void; credential: Promise<Credential>; ended: Promise<void> }

const noSignIn = ({ label, name }: PastedLogin) => new Refusal("conflict", `you have no ${label} sign-in pending. One ends ${chatgptSignInMs / 60_000} minutes after nexus login ${name} starts it, and once its redirect URL is taken. Run nexus login ${name} again`);
/** What failed in an exchange, in words that never quote OpenAI's answer, which pi-ai's message holds. */
const exchangeFault = (err: unknown) => {
  const status = /\((\d{3})\)/.exec((err as Error).message)?.[1];
  return status === undefined ? "the exchange of its code failed" : `OpenAI answered the exchange of its code with ${status}`;
};

export function chatgptLogins(options: { logins: Pick<LoginStore, "chatgptDevice" | "signedIn">; flow?: ChatgptSignInFlow; changed(person: Person): void; now?: () => number; login?: PastedLogin }): ChatgptLogins {
  const { logins, flow = piChatgptSignIn, changed, now = Date.now, login = chatgptPasted } = options;
  const { label, name, redirect } = login;
  const slot = pendingOAuthSlot<PendingChatgpt>(now);
  let closed = false;
  const starts = serialQueue();

  async function end(p: PendingChatgpt) {
    p.stop.abort();
    await p.ended;
  }

  async function start(person: Person): Promise<ChatgptSignIn> {
    if (closed) throw new Refusal("unavailable", "the control plane is shutting down");
    const active = slot.active();
    if (active !== null && active.data.person !== person) {
      throw new Refusal("conflict", `another person's ${label} sign-in is pending on this install until ${new Date(active.endsAt).toISOString()}. One runs at a time, because OpenAI returns each to the same port of the control plane. Run nexus login ${name} again then`);
    }
    if (slot.isExchanging()) throw new Refusal("conflict", `a ${label} sign-in on this install is exchanging its code with OpenAI. Run nexus login ${name} again in a moment`);
    const existing = slot.peek();
    if (existing !== null) await end(existing.data);
    const deviceId = await logins.chatgptDevice(person);
    if (closed) throw new Refusal("unavailable", "the control plane is shutting down");
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), chatgptSignInMs).unref();
    let paste!: (url: string) => void;
    const pasted = new Promise<string>((resolve) => { paste = resolve; });
    let shown!: (url: string) => void;
    const url = new Promise<string>((resolve) => { shown = resolve; });
    const credential = flow(deviceId, {
      signal: stop.signal,
      notify: (event) => { if (event.type === "auth_url") shown(event.url); },
      prompt: (prompt) => {
        if (prompt.type !== "manual_code") return Promise.reject(new Error(`Nexus answers no ${prompt.type} prompt`));
        const signal = prompt.signal === undefined ? stop.signal : AbortSignal.any([stop.signal, prompt.signal]);
        if (signal.aborted) return Promise.reject(new Error("the sign-in ended"));
        return Promise.race([pasted, new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("the sign-in ended")), { once: true }))]);
      },
    });
    let entry!: ReturnType<typeof slot.install>;
    const data: PendingChatgpt = { person, state: null, stop, paste, credential, ended: credential.then(() => {}, () => {}).finally(() => {
      clearTimeout(timer);
      slot.clear(entry);
    }) };
    entry = slot.install(data, now() + chatgptSignInMs);
    const approve = await Promise.race([url, credential.then(() => null)]).catch((err: unknown) => {
      throw new Refusal("unavailable", `the ${label} sign-in could not start: ${(err as Error).message}`);
    });
    if (approve === null) throw new Refusal("unavailable", `the ${label} sign-in ended before it gave a URL`);
    try {
      data.state = new URL(approve).searchParams.get("state") ?? "";
    } catch {
      await end(data);
      throw new Refusal("unavailable", `the ${label} sign-in could not start: it gave no URL to approve`);
    }
    return { url: approve, endsAt: new Date(entry.endsAt).toISOString() };
  }

  return {
    start: (person) => starts.run(() => start(person)),
    async finish(person, pastedUrl) {
      const entry = slot.active();
      if (entry === null || entry.data.person !== person || entry.data.state === null || entry.data.stop.signal.aborted) throw noSignIn(login);
      const p = entry.data;
      let url: URL;
      try {
        url = new URL(pastedUrl.trim());
      } catch {
        throw new Refusal("invalid", `paste the whole address your browser shows once you approve, which starts with ${redirect}`);
      }
      if (`${url.origin}${url.pathname}` !== redirect) throw new Refusal("invalid", `the address must start with ${redirect}, where OpenAI sends the browser once you approve`);
      if (url.searchParams.get("state") !== p.state) throw new Refusal("invalid", `that address belongs to another sign-in, as its state differs from this one's. Paste the address from the browser that opened the URL nexus login ${name} printed last. This sign-in is still pending`);
      const error = url.searchParams.get("error");
      if (error !== null) {
        const safe = parseOAuthErrorCode(error);
        await slot.claim(entry, () => end(p));
        throw new Refusal("invalid", `ChatGPT turned the sign-in down${safe === null ? "" : ` with ${safe}`}, so it ended. Run nexus login ${name} again`);
      }
      if (!url.searchParams.get("code")) throw new Refusal("invalid", "that address holds no code. Paste the address your browser shows once you approve. This sign-in is still pending");
      await slot.claim(entry, async () => {
        try {
          await logins.signedIn(person, () => {
            p.paste(url.href);
            return p.credential;
          });
        } catch (err) {
          await end(p);
          throw new Refusal("upstream", `the ${label} sign-in was not stored: ${exchangeFault(err)}. Run nexus login ${name} again`);
        }
      });
      changed(person);
    },
    changed,
    async close() {
      closed = true;
      const existing = slot.peek();
      if (existing !== null) await end(existing.data);
      await starts.run(async () => {
        const current = slot.peek();
        if (current !== null) await end(current.data);
      });
    },
  };
}

/**
 * Per-person GitHub App OAuth Device Flow sign-ins. Unlike ChatGPT, each person may have a pending device flow of
 * their own at the same time (no shared loopback port). Starting a new sign-in replaces that person's earlier one.
 */
export interface GithubLogins {
  start(person: Person): Promise<GithubSignIn>;
  poll(person: Person): Promise<{ status: "pending"; intervalSeconds: number } | { status: "complete" }>;
  /** Ends the person's pending sign-in before removing their GitHub login, so no poll stores one after, then hands their pylons what is left. */
  logout(person: Person): Promise<void>;
  close(): Promise<void>;
}

interface PendingGithub { deviceCode: string; expiresAtMs: number; intervalSeconds: number; polling: boolean }

const noGithubSignIn = () => new Refusal("conflict", "you have no GitHub sign-in pending. Run nexus login github again");

export function githubLogins(options: {
  logins: Pick<LoginStore, "setGithubApp" | "remove">;
  flow: Pick<GitHubDeviceFlow, "start" | "poll">;
  githubIdentity: (token: string) => Promise<GitIdentity>;
  changed(person: Person): void;
  now?: () => number;
}): GithubLogins {
  const { logins, flow, githubIdentity, changed, now = Date.now } = options;
  const pending = new Map<Person, PendingGithub>();
  const generation = new Map<Person, number>();
  let closed = false;
  /** Credentials being stored, which close waits for so none is stored or announced after it. */
  const storing = new Set<Promise<void>>();
  const bump = (person: Person) => {
    const next = (generation.get(person) ?? 0) + 1;
    generation.set(person, next);
    return next;
  };

  return {
    async start(person) {
      if (closed) throw new Refusal("unavailable", "the control plane is shutting down");
      const gen = bump(person);
      pending.delete(person);
      let started;
      try {
        started = await flow.start();
      } catch (err) {
        throw new Refusal("unavailable", `the GitHub sign-in could not start: ${(err as Error).message}`);
      }
      if (closed) throw new Refusal("unavailable", "the control plane is shutting down");
      if (generation.get(person) !== gen) throw noGithubSignIn();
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
      if (p.polling) return { status: "pending", intervalSeconds: p.intervalSeconds };
      if (now() >= p.expiresAtMs) {
        pending.delete(person);
        throw new Refusal("conflict", "the GitHub sign-in code expired. Run nexus login github again");
      }
      p.polling = true;
      try {
        let answer;
        try {
          answer = await flow.poll(p.deviceCode);
        } catch (err) {
          // 503 signals a transient poll hiccup while `pending` stays intact; terminal post-exchange identity errors use 502.
          throw new Refusal("unavailable", `polling GitHub for the sign-in failed: ${(err as Error).message}`);
        }
        if (pending.get(person) !== p) throw noGithubSignIn();
        if (answer.kind === "pending") return { status: "pending", intervalSeconds: p.intervalSeconds };
        if (answer.kind === "slow_down") {
          p.intervalSeconds = answer.intervalSeconds ?? (p.intervalSeconds + 5);
          return { status: "pending", intervalSeconds: p.intervalSeconds };
        }
        if (answer.kind === "failed") {
          pending.delete(person);
          throw new Refusal("invalid", `${answer.why}. Run nexus login github again`);
        }
        let identity: GitIdentity;
        try {
          identity = await githubIdentity(answer.credential.accessToken);
        } catch (err) {
          if (pending.get(person) === p) pending.delete(person);
          githubIdentityRefusal("the github login", err);
        }
        if (pending.get(person) !== p) throw noGithubSignIn();
        pending.delete(person);
        const stored = logins.setGithubApp(person, answer.credential, identity).then(() => changed(person));
        storing.add(stored);
        try {
          await stored;
        } finally {
          storing.delete(stored);
        }
        return { status: "complete" };
      } finally {
        p.polling = false;
      }
    },

    async logout(person) {
      bump(person);
      pending.delete(person);
      await logins.remove(person, "github");
      changed(person);
    },

    async close() {
      closed = true;
      pending.clear();
      await Promise.allSettled(storing);
    },
  };
}
