import { isPersonLoginKind, personLoginKinds, loginRoutes as routes, tokenKinds, type GithubSignInPoll, type PersonLoginKind, type TokenKind } from "../../contract/logins.ts";
import type { Person } from "../../foundation/ids.ts";
import type { GitIdentity } from "../../protocol/spawn.ts";
import type { HarnessDefinition } from "../../protocol/harnesses.ts";
import { maxGrantHosts } from "../../contract/own.ts";
import { codexLoginName, githubTokenGrant, ownerOnlyNames, secretHostPattern, secretNamePattern, secretValueFault, type SecretGrant } from "../../protocol/secret-grants.ts";
import type { AntigravityLogins } from "../antigravity-login.ts";
import type { CodexLogin } from "../harness/credentials.ts";
import { githubIdentityRefusal, type ChatgptLogins, type GithubLogins } from "../login-flows.ts";
import { tokenFault, type Login, type LoginStore } from "../logins.ts";
import type { InstallPolicy } from "../install-policy.ts";
import { Refusal } from "../refusal.ts";
import { ownPolicy } from "./access.ts";
import { isStrictObject, ok, on, type ApiKit, type RouteEntry } from "./kit.ts";

/** Extracts one required string field from a strict single-key JSON object without quoting secret keys or values in errors. */
function singleStringField(body: unknown, key: string): string {
  if (!isStrictObject(body, [key]) || typeof body[key] !== "string") throw new Refusal("invalid", `the body must be {"${key}": string} and nothing else`);
  return body[key];
}

/**
 * The harnesses a person signs in to with a key, by ID, each with the grant its key fills: every one a shared install
 * runs that names no sign-in flow and no login kind. Its key is the person's own secret of the grant's name and hosts,
 * so it reaches their pylons as every secret they add does, and takes that secret's rules: an environment variable's
 * name that no login gives a pylon, whose value the owner's login would fill, and 1 to 16 hosts, none of them GitHub's.
 * A solo install has none, as each secret there is a node's.
 */
function keyLogins(policy: Pick<InstallPolicy, "personScopedLogins" | "workerAllowed">, definitions: Readonly<Record<string, HarnessDefinition>>): ReadonlyMap<string, SecretGrant> {
  if (!policy.personScopedLogins) return new Map();
  return new Map(Object.entries(definitions).flatMap(([id, definition]) =>
    policy.workerAllowed(definition) && definition.signIn !== null && definition.signIn.login === undefined && !isPersonLoginKind(id)
      ? definition.signIn.grants.slice(0, 1).filter(ownable).map((grant) => [id, grant] as const) : []));
}

function ownable({ name, hosts }: SecretGrant): boolean {
  return secretNamePattern.test(name) && !ownerOnlyNames.includes(name) && hosts.length >= 1 && hosts.length <= maxGrantHosts
    && hosts.every((host) => host.length <= 253 && secretHostPattern.test(host) && !githubTokenGrant.hosts.includes(host));
}

/**
 * Whether a person's own secret is the key of `grant`: of its name and to its hosts exactly. Any other secret of that
 * name is the person's own, which a key login neither takes the place of nor removes.
 */
const isKey = (secret: { name: string; hosts: readonly string[] }, grant: SecretGrant) =>
  secret.name === grant.name && secret.hosts.length === grant.hosts.length && grant.hosts.every((host) => secret.hosts.includes(host));

function loginNamed(name: string, keys: ReadonlyMap<string, SecretGrant>): { kind: PersonLoginKind } | { key: SecretGrant } {
  if (isPersonLoginKind(name)) return { kind: name };
  const key = keys.get(name);
  if (key !== undefined) return { key };
  throw new Refusal("missing", `no login ${name}: the logins are ${[...personLoginKinds, ...keys.keys()].join(", ")}`);
}

/** A GitHub token is stored with the identity GitHub reads for it, so a token GitHub refuses or cannot be asked about is not stored. */
async function loginOf(kind: TokenKind, token: string, githubIdentity: (token: string) => Promise<GitIdentity>): Promise<Login> {
  if (kind === "claude") return { kind, token };
  try {
    return { kind, token, identity: await githubIdentity(token) };
  } catch (err) {
    githubIdentityRefusal("the github token", err);
  }
}

function signIns(chatgpt: ChatgptLogins | undefined): ChatgptLogins {
  if (chatgpt !== undefined) return chatgpt;
  throw new Refusal("conflict", "this install signs no person in to ChatGPT, as it is a one-person install, whose harness has its own login. Sign it in with src/control/login.ts", "solo-install");
}

function antigravitySignIns(policy: Pick<InstallPolicy, "personScopedLogins">, antigravity: AntigravityLogins | undefined): AntigravityLogins {
  if (policy.personScopedLogins) throw new Refusal("conflict", "this install signs no one in to Google for Antigravity, as it is a shared install. The login is the install's one, which every pylon would use as one account, so only a one-person install has it");
  if (antigravity !== undefined) return antigravity;
  throw new Refusal("conflict", "this install has no Antigravity client. Set antigravityClientFile in control.json to the file deploy/README.md describes, and restart nexus-control");
}

/** The install's Codex login and its sign-in, which only a one-person install has. */
export interface CodexSignIns { login: CodexLogin; signIns: ChatgptLogins }

function codexSignIns(policy: Pick<InstallPolicy, "personScopedLogins">, codex: CodexSignIns | undefined): CodexSignIns {
  if (policy.personScopedLogins) throw new Refusal("conflict", `this install has no ${codexLoginName} login, as it is a shared install, where pi is off. Codex there runs on each person's own nexus login chatgpt`);
  if (codex !== undefined) return codex;
  throw new Refusal("conflict", "this control plane holds no Codex login, as it runs without the harness's credentials");
}

function githubSignIns(github: GithubLogins | undefined): GithubLogins {
  if (github !== undefined) return github;
  throw new Refusal("conflict", "this install has no GitHub App configured. Pipe a fine-grained token instead: pbpaste | nexus login github", "no-github-app");
}

export function loginRoutes(
  kit: Pick<ApiKit, "requirePerson" | "policy" | "registry">,
  store: LoginStore,
  githubIdentity: (token: string) => Promise<GitIdentity>,
  chatgpt?: ChatgptLogins,
  github?: GithubLogins,
  antigravity?: AntigravityLogins,
  codex?: CodexSignIns,
): readonly RouteEntry[] {
  const keys = keyLogins(kit.policy, kit.registry.harnesses);
  const heldOf = async (person: Person, grant: SecretGrant) => (await store.own(person)).secrets.find((secret) => secret.name === grant.name);
  const keysSet = async (person: Person) => {
    if (keys.size === 0) return {};
    const { secrets } = await store.own(person);
    return Object.fromEntries([...keys].map(([harness, grant]) => [harness, secrets.some((secret) => isKey(secret, grant))]));
  };
  const codexSet = async () => codex === undefined ? {} : { [codexLoginName]: await codex.login.signedIn() };
  const codexBroken = () => {
    const broken = codex?.login.broken();
    return broken === undefined ? {} : { [codexLoginName]: broken };
  };
  const loginsOf = async (person: Person) => ({ person, set: { ...await store.kinds(person), ...await keysSet(person), ...await codexSet() }, broken: { ...await store.broken(person), ...codexBroken() } });
  const view = async (person: Person) => ok(await loginsOf(person));

  return [
    on(routes.list, ownPolicy("read their logins"), (_, r) => view(kit.requirePerson(r, "read their logins"))),
    on(routes.set, ownPolicy("set a login"), async (params, r) => {
      const login = loginNamed(params.kind, keys);
      const person = kit.requirePerson(r, "set a login");
      if ("key" in login) {
        const key = singleStringField(await r.body(), "token").trim();
        const fault = secretValueFault(key);
        if (fault !== null) throw new Refusal("invalid", `the ${params.kind} key was not stored: ${fault}`);
        const held = await heldOf(person, login.key);
        if (held !== undefined && !isKey(held, login.key)) {
          throw new Refusal("conflict", `the ${params.kind} key was not stored, as you hold your own secret ${held.name} for ${held.hosts.join(", ")}, which it would take the place of. Remove it with nexus secret remove ${held.name} first`);
        }
        await store.setSecret(person, { name: login.key.name, hosts: login.key.hosts, value: key });
        return view(person);
      }
      const { kind } = login;
      if (!(tokenKinds as readonly string[]).includes(kind)) throw new Refusal("invalid", `a ${kind} login takes no token. Sign in with nexus login ${kind}, which prints a URL to approve`);
      if (kind === "github" && github !== undefined) throw new Refusal("invalid", "this install uses a GitHub App, so a github login takes no token. Run nexus login github in a terminal to sign in");
      const token = singleStringField(await r.body(), "token").trim();
      const fault = tokenFault(kind as TokenKind, token);
      if (fault !== undefined) throw new Refusal("invalid", `the ${kind} token was not stored: ${fault}`);
      await store.set(person, await loginOf(kind as TokenKind, token, githubIdentity));
      return view(person);
    }),
    on(routes.remove, ownPolicy("remove a login"), async (params, r) => {
      const person = kit.requirePerson(r, "remove a login");
      if (params.kind === codexLoginName) {
        const { login, signIns } = codexSignIns(kit.policy, codex);
        await login.remove();
        signIns.changed(person);
        return view(person);
      }
      const login = loginNamed(params.kind, keys);
      if ("key" in login) {
        const held = await heldOf(person, login.key);
        if (held !== undefined && isKey(held, login.key)) await store.removeSecret(person, held.name);
        return view(person);
      }
      const { kind } = login;
      if (kind === "github" && github !== undefined) await github.logout(person);
      else await store.remove(person, kind);
      if (kind === "chatgpt") chatgpt?.changed(person);
      return view(person);
    }),
    on(routes.startChatgpt, ownPolicy("sign in to ChatGPT"), async (_, r) => ok(await signIns(chatgpt).start(kit.requirePerson(r, "sign in to ChatGPT")))),
    on(routes.finishChatgpt, ownPolicy("finish a ChatGPT sign-in"), async (_, r) => {
      const person = kit.requirePerson(r, "finish a ChatGPT sign-in");
      const url = singleStringField(await r.body(), "url");
      await signIns(chatgpt).finish(person, url);
      return view(person);
    }),
    on(routes.startCodex, ownPolicy("sign the install in to Codex"), async (_, r) =>
      ok(await codexSignIns(kit.policy, codex).signIns.start(kit.requirePerson(r, "sign the install in to Codex")))),
    on(routes.finishCodex, ownPolicy("finish a Codex sign-in"), async (_, r) => {
      const person = kit.requirePerson(r, "finish a Codex sign-in");
      const url = singleStringField(await r.body(), "url");
      await codexSignIns(kit.policy, codex).signIns.finish(person, url);
      return view(person);
    }),
    on(routes.startAntigravity, ownPolicy("sign in to Antigravity"), async () => ok(await antigravitySignIns(kit.policy, antigravity).start())),
    on(routes.finishAntigravity, ownPolicy("finish an Antigravity sign-in"), async (_, r) =>
      ok(await antigravitySignIns(kit.policy, antigravity).finish(singleStringField(await r.body(), "code")))),
    on(routes.startGithub, ownPolicy("sign in to GitHub"), async (_, r) => ok(await githubSignIns(github).start(kit.requirePerson(r, "sign in to GitHub")))),
    on(routes.pollGithub, ownPolicy("finish a GitHub sign-in"), async (_, r) => {
      const person = kit.requirePerson(r, "finish a GitHub sign-in");
      const polled = await githubSignIns(github).poll(person);
      if (polled.status === "pending") return ok(polled satisfies GithubSignInPoll);
      return ok({ status: "complete", logins: await loginsOf(person) } satisfies GithubSignInPoll);
    }),
  ];
}
