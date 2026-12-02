/**
 * Each person's own credentials, one file for each person in a directory only the control plane's user reads. A person
 * sets a kind, removes it, and asks which kinds are set. Only `owned` hands a value back, to the control plane alone,
 * which delivers it to that person's own pylons. A GitHub login keeps the git identity GitHub gave for its token. The
 * same file keeps the hosts and the secrets a person adds for their own pylons, so a secret's name and its value are
 * written and lost together. A ChatGPT login is a pi-ai credential whose refresh token rotates, so every write syncs
 * the file and its directory before it settles, and a power loss cannot bring back a refresh token OpenAI already
 * rotated, as harness/credentials.ts does for the harness's own login.
 */
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";
import { ModelsError } from "@earendil-works/pi-ai/models";
import type { Person } from "../ids.ts";
import { gitIdentitySchema, type GitIdentity } from "../protocol/spawn.ts";
import { loginKinds, type BrokenLogin, type LoginKind, type Logins, type TokenKind } from "../contract/logins.ts";
import type { Own, OwnSecret } from "../contract/own.ts";
import { tokenChecks } from "../protocol/secret-grants.ts";
import { githubRefreshLeadMs, GithubRefreshRefused, type GithubOAuthCredential } from "./github-app.ts";
import { Refusal } from "./refusal.ts";

/**
 * A person's ChatGPT login: the device ID their sign-ins send OpenAI, which outlives a logout, the pi-ai credential of
 * their last sign-in, and why it broke, if a refresh was refused for good.
 */
interface ChatgptStored { deviceId: string; credential?: Credential; broken?: BrokenLogin }
/**
 * A person's GitHub App OAuth login: the expiring 8-hour access token, its rotating refresh token, and why it broke if
 * GitHub refused a refresh for good.
 */
interface GithubAppStored { credential: GithubOAuthCredential; broken?: BrokenLogin }
type Stored = Partial<Record<TokenKind, string>> & { chatgpt?: ChatgptStored; githubApp?: GithubAppStored; gitIdentity?: GitIdentity; hosts?: string[]; secrets?: Record<string, { hosts: string[]; value: string }> };

/** Result of one scheduled refresh check for a person's GitHub App login. */
export type GithubRefreshOutcome = { kind: "unchanged" } | { kind: "refreshed" } | { kind: "broken"; why: string };

/** A login as it is set. A GitHub token comes with the name and address of the account GitHub says it belongs to. */
export type Login = { kind: "claude"; token: string } | { kind: "github"; token: string; identity: GitIdentity };

/** A secret a person added for their own pylons, with its value. */
export interface OwnedSecret extends OwnSecret { value: string }
/**
 * A person's logins as their pylons get them, and the hosts and secrets they added. A GitHub login stored before it kept
 * an identity counts as missing. `chatgpt` is the access token of a ChatGPT login that is not broken.
 */
export interface Owned { claude?: string; github?: { token: string; identity: GitIdentity }; githubBroken?: true; chatgpt?: string; hosts: readonly string[]; secrets: readonly OwnedSecret[] }

/** How many hosts and secrets one person may add for their own pylons. */
export const ownCaps = { hosts: 64, secrets: 32 } as const;

export interface LoginStore {
  set(person: Person, login: Login): Promise<void>;
  /** Removing a kind that is not set leaves the store as it was. A ChatGPT login keeps its device ID. */
  remove(person: Person, kind: LoginKind): Promise<void>;
  kinds(person: Person): Promise<Record<LoginKind, boolean>>;
  /** The person's logins that are set and broken. */
  broken(person: Person): Promise<Logins["broken"]>;
  /** The device ID the person's ChatGPT sign-ins send OpenAI, made at their first. */
  chatgptDevice(person: Person): Promise<string>;
  /**
   * Stores the credential `exchange` gives, which it gets from OpenAI inside the person's turn, so no refresh, logout or
   * other write of theirs runs meanwhile. It ends a broken login. Nothing is stored when it fails.
   */
  signedIn(person: Person, exchange: () => Promise<Credential>): Promise<void>;
  /**
   * The person's ChatGPT login as pi-ai's store of the `openai` provider, whose refresh runs inside the person's turn. A
   * refresh OpenAI refuses for good marks the login broken in the same turn, and a broken login reads as none.
   */
  chatgpt(person: Person): CredentialStore;
  /**
   * Stores a GitHub App OAuth credential and git identity inside the person's turn, clearing any static PAT or broken
   * state. Writes atomically with fsync so a power loss cannot restore a rotated refresh token.
   */
  setGithubApp(person: Person, credential: GithubOAuthCredential, identity: GitIdentity): Promise<void>;
  /**
   * Refreshes the person's GitHub App login inside their turn when within `leadMs` of expiry. Permanent refusals mark
   * the login broken atomically; transient errors leave the stored login untouched and rethrow.
   */
  refreshGithubApp(person: Person, refresh: (refreshToken: string) => Promise<GithubOAuthCredential>, nowMs?: number, leadMs?: number): Promise<GithubRefreshOutcome>;
  /** For the control plane's own use at a thread's start and handoff. No route, log line or refusal carries what it reads. */
  owned(person: Person): Promise<Owned>;
  /** The hosts and the secrets' names and hosts the person added, never a value. */
  own(person: Person): Promise<Omit<Own, "person">>;
  /** Adding a host that is there, or removing one that is not, leaves the store as it was. Past `ownCaps` it is refused. */
  addHost(person: Person, host: string): Promise<void>;
  removeHost(person: Person, host: string): Promise<void>;
  /** Takes the place of the person's secret of that name, if they have one. Past `ownCaps` a new name is refused. */
  setSecret(person: Person, secret: OwnedSecret): Promise<void>;
  removeSecret(person: Person, name: string): Promise<void>;
}

/** What is wrong with `token` as a `kind`, in words that never repeat it, or undefined. */
export const tokenFault = (kind: TokenKind, token: string): string | undefined =>
  token.length > 4096 ? "a token is at most 4096 characters" : tokenChecks[kind](token);

/** Why GitHub gave no identity for a token, in words that never repeat it. `refused`: GitHub answered and turned the token down. */
export class NoGithubIdentity extends Error {
  readonly refused: boolean;
  constructor(message: string, refused: boolean) {
    super(message);
    this.refused = refused;
  }
}

/**
 * The git identity of the account a GitHub token belongs to, read from GET /user: its name, or its login when it has
 * none, and its public address, or else the no-reply address GitHub gives every account, so no address is made up.
 */
export async function githubIdentity(token: string, request: typeof fetch = fetch): Promise<GitIdentity> {
  let response: Response;
  try {
    response = await request("https://api.github.com/user", {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
      signal: AbortSignal.timeout(15_000), redirect: "error",
    });
  } catch (err) {
    throw new NoGithubIdentity(`GitHub could not be reached to read whose token it is (${(err as Error).name})`, false);
  }
  if (response.status === 401 || response.status === 403) throw new NoGithubIdentity(`GitHub refused the token with ${response.status}`, true);
  if (!response.ok) throw new NoGithubIdentity(`GitHub answered GET /user with ${response.status}`, false);
  const user = await response.json().catch(() => null) as { id?: unknown; login?: unknown; name?: unknown; email?: unknown } | null;
  if (typeof user?.id !== "number" || typeof user.login !== "string" || user.login === "") throw new NoGithubIdentity("GitHub's GET /user named no account", false);
  const identity = gitIdentitySchema.safeParse({
    name: typeof user.name === "string" && user.name.trim() !== "" ? user.name : user.login,
    email: typeof user.email === "string" && user.email !== "" ? user.email : `${user.id}+${user.login}@users.noreply.github.com`,
  });
  if (!identity.success) throw new NoGithubIdentity(`GitHub's account ${user.login} has a name or address git cannot take`, false);
  return identity.data;
}

/** `stored` without its empty lists, so a person who has set nothing has no file. */
function tidy({ hosts, secrets, ...rest }: Stored): Stored {
  return { ...rest, ...hosts !== undefined && hosts.length > 0 ? { hosts } : {}, ...secrets !== undefined && Object.keys(secrets).length > 0 ? { secrets } : {} };
}

const byName = (a: { name: string }, b: { name: string }) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
const full = (what: string, cap: number, remove: string) => new Refusal("conflict", `a person adds at most ${cap} ${what}, and you have ${cap}. Remove one first with ${remove}`);

/**
 * Why OpenAI turned a refresh down for good, in words that never quote its answer, or null for a failure a later
 * refresh may get past, such as a timeout or a 5xx. pi-ai names the token endpoint's status in its error, and a 4xx is
 * an answer about the grant itself, such as invalid_grant once OpenAI revoked it.
 */
export function refusedForGood(err: unknown): string | null {
  if (!(err instanceof ModelsError) || err.code !== "oauth") return null;
  const cause = err.cause instanceof Error ? err.cause.message : "";
  if (cause.includes("does not contain an issued client ID")) return "the stored login names no client, so OpenAI cannot refresh it";
  const status = /token request failed \((4\d\d)\)/.exec(cause)?.[1];
  return status === undefined ? null : `OpenAI refused to refresh it with ${status}`;
}

/** The writes a change makes, which a test fails partway or records. `sync` flushes a file or a directory to disk. */
type Writes = { writeFile: typeof writeFile; rename: typeof rename; sync(path: string): Promise<void> };

async function sync(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** The ChatGPT credential pi-ai reads for its `openai` provider, which a broken login does not offer. */
const usable = (chatgpt: ChatgptStored | undefined) => chatgpt?.broken === undefined ? chatgpt?.credential : undefined;
const openai = "openai";

export function loginStore(dir: string, writes: Partial<Writes> = {}): LoginStore {
  const io: Writes = { writeFile, rename, sync, ...writes };
  // A login holds an @ and may hold a slash, so the name is encoded, and no login names a file outside `dir`.
  const fileOf = (person: Person) => join(dir, `${encodeURIComponent(person)}.json`);
  /** Each person's turns, one after another, so two at once do not lose one of them, and a refresh never overlaps a sign-in. */
  const turns = new Map<Person, Promise<unknown>>();

  async function read(person: Person): Promise<Stored> {
    try {
      return JSON.parse(await readFile(fileOf(person), "utf8")) as Stored;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw new Error(`the logins of ${person} cannot be read: ${(err as NodeJS.ErrnoException).code ?? "not JSON"}`);
    }
  }

  async function write(person: Person, stored: Stored): Promise<void> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (Object.keys(stored).length === 0) {
      await rm(fileOf(person), { force: true });
      return io.sync(dir);
    }
    const partial = `${fileOf(person)}.${randomUUID()}.partial`;
    try {
      await io.writeFile(partial, `${JSON.stringify(stored)}\n`, { flag: "wx", mode: 0o600 });
      await io.sync(partial);
      await io.rename(partial, fileOf(person));
    } finally {
      await rm(partial, { force: true });
    }
    await io.sync(dir);
  }

  /** Runs `step` in the person's turn, on what is stored when the turn comes, and writes what it answers unless that is null. */
  function turn<T>(person: Person, step: (stored: Stored) => Promise<{ stored: Stored | null; result: T }>): Promise<T> {
    const next = (turns.get(person) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const { stored, result } = await step(await read(person));
      if (stored !== null) await write(person, tidy(stored));
      return result;
    });
    turns.set(person, next);
    return next;
  }
  const change = (person: Person, edit: (stored: Stored) => Stored) => turn(person, async (stored) => ({ stored: edit(stored), result: undefined }));

  const chatgptOf = (stored: Stored, change: Omit<ChatgptStored, "deviceId">): Stored =>
    ({ ...stored, chatgpt: { deviceId: stored.chatgpt?.deviceId ?? randomUUID(), ...change } });

  return {
    set: (person, login) => change(person, (stored) => {
      if (login.kind === "claude") return { ...stored, claude: login.token };
      const { githubApp: _, ...rest } = stored;
      return { ...rest, github: login.token, gitIdentity: login.identity };
    }),
    remove: (person, kind) => change(person, (stored) => {
      if (kind === "chatgpt") return stored.chatgpt === undefined ? stored : { ...stored, chatgpt: { deviceId: stored.chatgpt.deviceId } };
      const { [kind]: _, ...rest } = stored;
      if (kind === "github") {
        delete rest.gitIdentity;
        delete rest.githubApp;
      }
      return rest;
    }),
    async kinds(person) {
      const stored = await read(person);
      return Object.fromEntries(loginKinds.map((kind) => [
        kind,
        kind === "chatgpt"
          ? stored.chatgpt?.credential !== undefined
          : kind === "github"
            ? stored.githubApp !== undefined || typeof stored.github === "string"
            : typeof stored[kind] === "string",
      ])) as Record<LoginKind, boolean>;
    },
    async broken(person) {
      const { chatgpt, githubApp } = await read(person);
      return {
        ...chatgpt?.credential !== undefined && chatgpt.broken !== undefined ? { chatgpt: chatgpt.broken } : {},
        ...githubApp?.broken !== undefined ? { github: githubApp.broken } : {},
      };
    },
    chatgptDevice: (person) => turn(person, async (stored) => {
      if (stored.chatgpt !== undefined) return { stored: null, result: stored.chatgpt.deviceId };
      const made = chatgptOf(stored, {});
      return { stored: made, result: made.chatgpt!.deviceId };
    }),
    signedIn: (person, exchange) => turn(person, async (stored) => ({ stored: chatgptOf(stored, { credential: await exchange() }), result: undefined })),
    setGithubApp: (person, credential, identity) => change(person, (stored) => {
      const { github: _, ...rest } = stored;
      return { ...rest, githubApp: { credential }, gitIdentity: identity };
    }),
    refreshGithubApp: (person, refresh, nowMs = Date.now(), leadMs = githubRefreshLeadMs) => turn<GithubRefreshOutcome>(person, async (stored) => {
      const current = stored.githubApp;
      if (current === undefined || current.broken !== undefined) return { stored: null, result: { kind: "unchanged" } };
      if (current.credential.expiresAt - nowMs > leadMs) return { stored: null, result: { kind: "unchanged" } };
      try {
        const next = await refresh(current.credential.refreshToken);
        return { stored: { ...stored, githubApp: { credential: next } }, result: { kind: "refreshed" } };
      } catch (err) {
        if (!(err instanceof GithubRefreshRefused)) throw err;
        const broken: BrokenLogin = { at: new Date(nowMs).toISOString(), why: err.why };
        return { stored: { ...stored, githubApp: { credential: current.credential, broken } }, result: { kind: "broken", why: err.why } };
      }
    }),
    chatgpt(person) {
      return {
        read: async () => usable((await read(person)).chatgpt),
        list: async () => usable((await read(person)).chatgpt) === undefined ? [] : [{ providerId: openai, type: "oauth" as const }],
        modify: (providerId, fn) => turn(person, async (stored) => {
          const current = providerId === openai ? usable(stored.chatgpt) : undefined;
          let next: Credential | undefined;
          try {
            next = await fn(current);
          } catch (err) {
            const why = refusedForGood(err);
            if (why === null || current === undefined) throw err;
            await write(person, chatgptOf(stored, { credential: current, broken: { at: new Date().toISOString(), why } }));
            throw err;
          }
          if (next === undefined || providerId !== openai) return { stored: null, result: current };
          return { stored: chatgptOf(stored, { credential: next }), result: next };
        }),
        delete: (providerId) => providerId === openai ? change(person, (stored) => stored.chatgpt === undefined ? stored : { ...stored, chatgpt: { deviceId: stored.chatgpt.deviceId } }) : Promise.resolve(),
      };
    },
    async owned(person) {
      const { claude, github, githubApp, gitIdentity, chatgpt, hosts = [], secrets = {} } = await read(person);
      const access = usable(chatgpt);
      const githubToken = githubApp !== undefined
        ? (githubApp.broken === undefined ? githubApp.credential.accessToken : undefined)
        : typeof github === "string" ? github : undefined;
      return {
        ...typeof claude === "string" ? { claude } : {},
        ...githubToken !== undefined && gitIdentity !== undefined ? { github: { token: githubToken, identity: gitIdentity } } : {},
        ...githubApp?.broken !== undefined ? { githubBroken: true as const } : {},
        ...access?.type === "oauth" ? { chatgpt: access.access } : {},
        hosts, secrets: Object.entries(secrets).map(([name, { hosts, value }]) => ({ name, hosts, value })).sort(byName),
      };
    },
    async own(person) {
      const { hosts = [], secrets = {} } = await read(person);
      return { hosts, secrets: Object.entries(secrets).map(([name, { hosts }]) => ({ name, hosts })).sort(byName) };
    },
    addHost: (person, host) => change(person, (stored) => {
      const hosts = stored.hosts ?? [];
      if (hosts.includes(host)) return stored;
      if (hosts.length >= ownCaps.hosts) throw full("hosts", ownCaps.hosts, "nexus host remove");
      return { ...stored, hosts: [...hosts, host].sort() };
    }),
    removeHost: (person, host) => change(person, (stored) => ({ ...stored, hosts: (stored.hosts ?? []).filter((h) => h !== host) })),
    setSecret: (person, { name, hosts, value }) => change(person, (stored) => {
      const secrets = stored.secrets ?? {};
      if (!Object.hasOwn(secrets, name) && Object.keys(secrets).length >= ownCaps.secrets) throw full("secrets", ownCaps.secrets, "nexus secret remove");
      return { ...stored, secrets: { ...secrets, [name]: { hosts: [...hosts], value } } };
    }),
    removeSecret: (person, name) => change(person, (stored) => {
      const { [name]: _, ...secrets } = stored.secrets ?? {};
      return { ...stored, secrets };
    }),
  };
}
