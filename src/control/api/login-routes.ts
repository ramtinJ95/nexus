import { isLoginKind, loginKinds, loginRoutes as routes, tokenKinds, type GithubSignInPoll, type LoginKind, type TokenKind } from "../../contract/logins.ts";
import type { Person } from "../../ids.ts";
import type { GitIdentity } from "../../protocol/spawn.ts";
import type { HarnessDefinition } from "../../protocol/harnesses.ts";
import { githubTokenGrant, ownerOnlyNames, secretValueFault, type SecretGrant } from "../../protocol/secret-grants.ts";
import { HttpError } from "../http-error.ts";
import { githubIdentityHttpError, type ChatgptLogins, type GithubLogins } from "../login-flows.ts";
import { tokenFault, type Login, type LoginStore } from "../logins.ts";
import { Refusal } from "../refusal.ts";
import { ownPolicy } from "./access.ts";
import { isStrictObject, ok, on, type ApiKit, type RouteEntry } from "./kit.ts";

/** Extracts one required string field from a strict single-key JSON object without quoting secret keys or values in errors. */
function singleStringField(body: unknown, key: string): string {
  if (!isStrictObject(body, [key]) || typeof body[key] !== "string") throw new HttpError(400, `the body must be {"${key}": string} and nothing else`);
  return body[key];
}

/**
 * The harnesses a person signs in to with a key, by ID, each with the grant its key fills: every one a shared install
 * runs that names no sign-in flow and no login kind. Its key is the person's own secret of the grant's name and hosts,
 * so it reaches their pylons as every secret they add does, and takes that secret's rules: no name a login gives a
 * pylon, whose value the owner's login would fill, and no GitHub host. A solo install has none, as each secret there is
 * a node's.
 */
function keyLogins(sharedInstall: boolean, definitions: Readonly<Record<string, HarnessDefinition>>): ReadonlyMap<string, SecretGrant> {
  if (!sharedInstall) return new Map();
  return new Map(Object.entries(definitions).flatMap(([id, { signIn, shared }]) =>
    shared && signIn !== null && signIn.login === undefined && !isLoginKind(id) ? signIn.grants.slice(0, 1).filter(ownable).map((grant) => [id, grant] as const) : []));
}

function ownable({ name, hosts }: SecretGrant): boolean {
  return !ownerOnlyNames.includes(name) && !hosts.some((host) => githubTokenGrant.hosts.includes(host));
}

function loginNamed(name: string, keys: ReadonlyMap<string, SecretGrant>): { kind: LoginKind } | { key: SecretGrant } {
  if (isLoginKind(name)) return { kind: name };
  const key = keys.get(name);
  if (key !== undefined) return { key };
  throw new HttpError(404, `no login ${name}: the logins are ${[...loginKinds, ...keys.keys()].join(", ")}`);
}

/** A GitHub token is stored with the identity GitHub reads for it, so a token GitHub refuses or cannot be asked about is not stored. */
async function loginOf(kind: TokenKind, token: string, githubIdentity: (token: string) => Promise<GitIdentity>): Promise<Login> {
  if (kind === "claude") return { kind, token };
  try {
    return { kind, token, identity: await githubIdentity(token) };
  } catch (err) {
    githubIdentityHttpError("the github token", err);
  }
}

function signIns(chatgpt: ChatgptLogins | undefined): ChatgptLogins {
  if (chatgpt !== undefined) return chatgpt;
  throw new Refusal("conflict", "this install signs no person in to ChatGPT, as it is a one-person install, whose harness has its own login. Sign it in with src/control/login.ts", "solo-install");
}

function githubSignIns(github: GithubLogins | undefined): GithubLogins {
  if (github !== undefined) return github;
  throw new Refusal("conflict", "this install has no GitHub App configured. Pipe a fine-grained token instead: pbpaste | nexus login github", "no-github-app");
}

export function loginRoutes(
  kit: Pick<ApiKit, "requirePerson" | "shared">,
  store: LoginStore,
  githubIdentity: (token: string) => Promise<GitIdentity>,
  definitions: Readonly<Record<string, HarnessDefinition>>,
  chatgpt?: ChatgptLogins,
  github?: GithubLogins,
): readonly RouteEntry[] {
  const keys = keyLogins(kit.shared, definitions);
  /** Whether the person holds each key, as a secret of its grant's name that reaches at least its grant's hosts. */
  const keysSet = async (person: Person) => {
    if (keys.size === 0) return {};
    const { secrets } = await store.own(person);
    return Object.fromEntries([...keys].map(([harness, grant]) =>
      [harness, secrets.some((secret) => secret.name === grant.name && grant.hosts.every((host) => secret.hosts.includes(host)))]));
  };
  const loginsOf = async (person: Person) => ({ person, set: { ...await store.kinds(person), ...await keysSet(person) }, broken: await store.broken(person) });
  const view = async (person: Person) => ok(await loginsOf(person));

  return [
    on(routes.list, ownPolicy("read their logins"), (_, r) => view(kit.requirePerson(r, "read their logins"))),
    on(routes.set, ownPolicy("set a login"), async (params, r) => {
      const login = loginNamed(params.kind, keys);
      const person = kit.requirePerson(r, "set a login");
      if ("key" in login) {
        const key = singleStringField(await r.body(), "token").trim();
        const fault = secretValueFault(key);
        if (fault !== null) throw new HttpError(400, `the ${params.kind} key was not stored: ${fault}`);
        await store.setSecret(person, { name: login.key.name, hosts: login.key.hosts, value: key });
        return view(person);
      }
      const { kind } = login;
      if (!(tokenKinds as readonly string[]).includes(kind)) throw new HttpError(400, `a ${kind} login takes no token. Sign in with nexus login ${kind}, which prints a URL to approve`);
      if (kind === "github" && github !== undefined) throw new HttpError(400, "this install uses a GitHub App, so a github login takes no token. Run nexus login github in a terminal to sign in");
      const token = singleStringField(await r.body(), "token").trim();
      const fault = tokenFault(kind as TokenKind, token);
      if (fault !== undefined) throw new HttpError(400, `the ${kind} token was not stored: ${fault}`);
      await store.set(person, await loginOf(kind as TokenKind, token, githubIdentity));
      return view(person);
    }),
    on(routes.remove, ownPolicy("remove a login"), async (params, r) => {
      const login = loginNamed(params.kind, keys);
      const person = kit.requirePerson(r, "remove a login");
      if ("key" in login) {
        await store.removeSecret(person, login.key.name);
        return view(person);
      }
      const { kind } = login;
      await store.remove(person, kind);
      if (kind === "chatgpt") chatgpt?.changed(person);
      if (kind === "github") github?.changed(person);
      return view(person);
    }),
    on(routes.startChatgpt, ownPolicy("sign in to ChatGPT"), async (_, r) => ok(await signIns(chatgpt).start(kit.requirePerson(r, "sign in to ChatGPT")))),
    on(routes.finishChatgpt, ownPolicy("finish a ChatGPT sign-in"), async (_, r) => {
      const person = kit.requirePerson(r, "finish a ChatGPT sign-in");
      const url = singleStringField(await r.body(), "url");
      await signIns(chatgpt).finish(person, url);
      return view(person);
    }),
    on(routes.startGithub, ownPolicy("sign in to GitHub"), async (_, r) => ok(await githubSignIns(github).start(kit.requirePerson(r, "sign in to GitHub")))),
    on(routes.pollGithub, ownPolicy("finish a GitHub sign-in"), async (_, r) => {
      const person = kit.requirePerson(r, "finish a GitHub sign-in");
      const polled = await githubSignIns(github).poll(person);
      if (polled.status === "pending") return ok(polled satisfies GithubSignInPoll);
      return ok({ status: "complete", logins: await loginsOf(person) } satisfies GithubSignInPoll);
    }),
  ];
}
