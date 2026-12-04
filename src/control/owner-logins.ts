/**
 * On a shared install every pylon boots with its owner's own Claude and GitHub logins, and never with a value a node or a
 * project shares, and with the hosts and secrets its owner added. A start reads the owner's store once, is refused when
 * a login is missing, and hands what it read to the probe of the pylon's node for that one pylon before the pylon
 * exists. The probe holds them in memory only, and a value handed while its pylon boots may come too late for that
 * boot, so snapshots hand a pylon's values again until one shows them in use, and again after the probe restarts.
 * Values are read from the store at each handoff and never kept here. A handoff after the start hands the owner grants
 * the pylon booted with and no other, so a pylon keeps its start's names and hosts for life, while a value its owner
 * changed reaches it at the next handoff.
 *
 * A ChatGPT login is optional, and its access token rotates. Every pylon carries its owner's chatgpt grant, and holds
 * their access token, or `chatgptSignedOut` while they have none or it is broken. The control plane refreshes each
 * person's token with ten minutes left, and a token that changed, or a login that ended, is handed again to every pylon
 * of that owner, running or stopped, until a snapshot shows it in use.
 *
 * A pylon's values go to its probe side by side, a node's pylons are handed up to `handLimit` at a time, and each
 * owner's store is read once for all of their pylons in a pass unless their login changes meanwhile.
 */
import type { CredentialStore } from "@earendil-works/pi-ai";
import { ModelsError } from "@earendil-works/pi-ai/models";
import type { NodeName, Person, PylonId } from "../ids.ts";
import type { ProbeClient } from "../protocol/client.ts";
import { ProbeHttpError } from "../protocol/http.ts";
import type { NodeObservation } from "../protocol/observations.ts";
import { ownerGrants } from "../protocol/secret-grants.ts";
import { ownerBoot, type GitIdentity } from "../protocol/spawn.ts";
import { loginNames, type LoginKind } from "../contract/logins.ts";
import { singleFlight, type SingleFlight } from "../single-flight.ts";
import type { Log } from "./log-once.ts";
import { refusedForGood, type LoginStore, type Owned } from "./logins.ts";
import type { GithubOAuthCredential } from "./github-app.ts";
import { chatgptToken, harnessModels } from "./harness/credentials.ts";
import { bundleDelivery, type BundleDelivery, type FrozenSetup, type SetupStore } from "./setups.ts";
import type { OwnerReach } from "./project.ts";
import { Refusal } from "./refusal.ts";
import type { Registry } from "./registry.ts";
import type { StoredPylon } from "./thread-store.ts";

type OwnerRegistry = { threads: Pick<Registry["threads"], "pylonsWithThreadsOn" | "pylonsWithStatusOn"> };

/** How many of a node's pylons a pass hands at once, and how many people's logins a refresh refreshes at once. */
const handLimit = 8;
const refreshLimit = 8;

/**
 * Settles once every one of `puts` has, rejecting with the first failure, so no put of a failed batch lands after its
 * caller moved on, as to a forget or to a later handoff of newer values.
 */
async function allSettled(puts: readonly Promise<void>[]): Promise<void> {
  const failed = (await Promise.allSettled(puts)).find((outcome) => outcome.status === "rejected");
  if (failed !== undefined) throw failed.reason;
}

/** Runs `work` on each of `items`, at most `limit` at a time. A failure settles no other item and goes to the caller once all settled. */
async function eachBounded<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const failures: unknown[] = [];
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++]!;
      try {
        await work(item);
      } catch (err) {
        failures.push(err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failures.length > 0) throw failures[0];
}

const kinds = Object.keys(ownerGrants) as LoginKind[];
/**
 * What a pylon holds for its owner's ChatGPT token while they have no login that works, which OpenAI refuses as a key.
 * So a ChatGPT login is never missing, and a person without one starts Claude threads as before.
 */
export const chatgptSignedOut = "nexus-chatgpt-not-signed-in";
/** What a pylon holds for its owner's GitHub token after their GitHub login breaks or they log out, which GitHub refuses. */
export const githubSignedOut = "nexus-github-not-signed-in";
/** What a removed owner's pylon holds in place of each of their values, which no service takes as a token. */
export const ownerLeftValue = "nexus-owner-left-people";

function loginValue(owned: Owned, kind: LoginKind, fallbackGithubSignedOut: boolean): string | undefined {
  if (kind === "claude") return owned.claude;
  if (kind === "github") return owned.github?.token ?? (fallbackGithubSignedOut ? githubSignedOut : undefined);
  return owned.chatgpt ?? chatgptSignedOut;
}

const ownerGrantNames = (pylon: Pick<StoredPylon, "boot">) => pylon.boot.network.secrets.flatMap((grant) => grant.owner === true ? [grant.name] : []);
const kindOf = (name: string) => kinds.find((kind) => ownerGrants[kind].name === name);
/** The owner's value of the owner grant `name`: a login's token, or their own secret of that name. */
function valueOf(owned: Owned, name: string, clearGithub = false): string | undefined {
  const kind = kindOf(name);
  if (kind === undefined) return owned.secrets.find((secret) => secret.name === name)?.value;
  return loginValue(owned, kind, owned.githubBroken === true || clearGithub);
}
const labelOf = (name: string) => {
  const kind = kindOf(name);
  return kind === undefined ? `secret ${name}` : `${loginNames[kind]} login`;
};

/**
 * What a start boots with: the owner's store as read once, what it adds to the pylon, the git identity of their GitHub
 * login, and the config files they synced, which the pylon keeps for life.
 */
interface StartLogins { owned: Owned; identity: GitIdentity; reach: OwnerReach; setup: FrozenSetup }

export interface OwnerLogins extends BundleDelivery {
  /** Refused, naming each login, when the owner lacks one. */
  forStart(owner: Person): Promise<StartLogins>;
  /** Hands `owned`'s logins and own secrets to `pylonId` on `node`'s probe. A failure is logged, and a snapshot hands them again. */
  hand(node: NodeName, pylonId: PylonId, owner: Person, owned: Owned): Promise<void>;
  /** Asks `node`'s probe to forget what a start handed `pylonId` before the start failed and its pylon was never saved. Never rejects. */
  forget(node: NodeName, pylonId: PylonId): Promise<void>;
  observed(node: NodeName, observation: Pick<NodeObservation, "probeBootId" | "pylons">): void;
  /** The owner's ChatGPT login changed, so each of their pylons is handed it again, running or stopped, until a snapshot shows it in use. */
  chatgptChanged(owner: Person): void;
  /** The owner's GitHub login changed, so each of their pylons is handed it again, running or stopped, until a snapshot shows it in use. */
  githubChanged(owner: Person): void;
  /** Refreshes the ChatGPT login of each of `people` that has one with ten minutes left, and hands a token that changed. */
  refreshChatgpt(people: readonly Person[]): Promise<void>;
  /** Refreshes the GitHub App login of each of `people` that has one within ten minutes of expiry, and hands a token that changed. */
  refreshGithub(people: readonly Person[]): Promise<void>;
  refreshAll(people: readonly Person[]): Promise<void>;
  close(): Promise<void>;
}

/** The access token of a person's ChatGPT login, refreshed with ten minutes left as the harness's is. A refresh sends no device ID. */
const chatgptAccess = (store: CredentialStore) => {
  const credentials = { store, deviceId: "" };
  return chatgptToken(harnessModels(credentials), credentials);
};

export function ownerLogins(options: {
  registry: OwnerRegistry;
  logins: Pick<LoginStore, "owned" | "chatgpt" | "refreshGithubApp">;
  setups: Pick<SetupStore, "frozen" | "bundleArchive">;
  probes: ReadonlyMap<NodeName, Pick<ProbeClient, "putPylonSecret" | "dropPylonSecrets" | "putBundle">>;
  log: Log;
  access?: (store: CredentialStore) => Promise<string | undefined>;
  githubRefresh?: (refreshToken: string) => Promise<GithubOAuthCredential>;
  now?: () => number;
}): OwnerLogins {
  const { registry, logins, setups, probes, log, access = chatgptAccess, githubRefresh, now: clock = Date.now } = options;
  const bundles = bundleDelivery({ setups, probes });
  /** Each node's latest snapshot, numbered in the order they arrive, so a handoff is judged only by one that came after it. */
  const latest = new Map<NodeName, { seq: number; observation: Pick<NodeObservation, "probeBootId" | "pylons"> }>();
  let seq = 0;
  /**
   * Per node and probe boot: the pylons whose values are known to be in use, and those handed and waiting on a later
   * snapshot, with the boot the pylon was running on when the handoff began, if it ran.
   */
  const state = new Map<NodeName, { bootId: string; settled: Set<PylonId>; handed: Map<PylonId, { afterSeq: number; runningBoot: string | null }>; missing: Map<PylonId, string> }>();
  const flights = new Map<NodeName, SingleFlight>();
  /** How often each owner's ChatGPT or GitHub login changed, so a handoff that read it before a change never counts as in use. */
  const changes = new Map<Person, number>();
  /** Owners whose GitHub login was explicitly changed/removed, so a missing GitHub token overwrites running pylons with `githubSignedOut`. */
  const githubCleared = new Set<Person>();
  /**
   * Pylons a pass never hands anything: a deleted thread's, or one that boots with no owner grant, whose owner has not
   * left people. A boot is fixed for life, a delete is final and who left is fixed while the control plane runs.
   */
  const inert = new Set<PylonId>();

  /**
   * Whether the value of each owner grant `names` gives reached the probe, and none was missing. Each one the owner has
   * since removed is left out and logged by name, unless `quiet`.
   */
  async function hand(node: NodeName, pylonId: PylonId, owner: Person, owned: Owned, names: readonly string[], quiet = false): Promise<"complete" | "missing" | "failed"> {
    const probe = probes.get(node);
    if (probe === undefined) return "failed";
    const clearGithub = githubCleared.has(owner);
    const missing = names.filter((name) => valueOf(owned, name, clearGithub) === undefined);
    try {
      await allSettled(names.flatMap((name) => {
        const value = valueOf(owned, name, clearGithub);
        return value === undefined ? [] : [probe.putPylonSecret(pylonId, name, value)];
      }));
    } catch (err) {
      log(`handing ${owner}'s logins to ${pylonId} on ${node} failed: ${(err as Error).message}`);
      return "failed";
    }
    if (missing.length === 0) return "complete";
    if (!quiet) log(`${pylonId} on ${node} has no ${missing.map(labelOf).join(" or ")} of ${owner}'s, which they removed`);
    return "missing";
  }

  /**
   * Whether `node`'s probe holds none of `owner`'s values for `pylonId`, once they left people. Each of the pylon's
   * owner grants `names` is first overwritten with `ownerLeftValue`, which the probe swaps into a pylon still running,
   * so its requests carry no token of theirs, and then the probe forgets them. A probe too old to forget holds only
   * the overwrites.
   */
  async function drop(node: NodeName, pylonId: PylonId, owner: Person, names: readonly string[]): Promise<boolean> {
    const probe = probes.get(node);
    if (probe === undefined) return false;
    try {
      await allSettled(names.map((name) => probe.putPylonSecret(pylonId, name, ownerLeftValue)));
      await probe.dropPylonSecrets(pylonId);
    } catch (err) {
      if (!(err instanceof ProbeHttpError && err.status === 404)) {
        log(`${node}'s probe could not forget ${owner}'s values for ${pylonId}, and is asked again at its next snapshot: ${(err as Error).message}`);
        return false;
      }
      log(`${node}'s probe cannot forget values, so it needs this release of Nexus on its probe. It holds no value of ${owner}'s for ${pylonId}, each overwritten with ${ownerLeftValue}`);
      return true;
    }
    log(`${node}'s probe forgot ${owner}'s values for ${pylonId}, as ${owner} left people`);
    return true;
  }

  /**
   * A handoff is in use once a snapshot that came after it shows the pylon stopped, whose next boot reads the values,
   * or running on the boot it ran on before the handoff began, which the probe swapped them into. Anything else, such
   * as a boot that may have read the stand-in, is handed again.
   */
  async function handNode(node: NodeName) {
    const at = latest.get(node);
    if (at === undefined) return;
    const { seq: now, observation } = at;
    if (state.get(node)?.bootId !== observation.probeBootId) state.set(node, { bootId: observation.probeBootId, settled: new Set(), handed: new Map(), missing: new Map() });
    const { settled, handed, missing } = state.get(node)!;
    // Read without the threads' sessions first: a node whose every pylon is settled or inert has nothing to hand.
    if (registry.threads.pylonsWithStatusOn(node).every(({ pylon }) => settled.has(pylon.pylonId) || inert.has(pylon.pylonId))) return;
    const seen = new Map(observation.pylons.map((p) => [p.pylonId, p]));
    // Each owner's store as read at the count of their login changes the read began at, shared by their pylons.
    const reads = new Map<Person, { change: number; owned: Promise<Owned> }>();
    const ownedOf = (owner: Person, change: number) => {
      let read = reads.get(owner);
      if (read === undefined || read.change !== change) {
        read = { change, owned: logins.owned(owner) };
        read.owned.catch(() => {});
        reads.set(owner, read);
      }
      return read.owned;
    };
    await eachBounded(registry.threads.pylonsWithThreadsOn(node), handLimit, async ({ pylon, thread }) => {
      const { pylonId } = pylon;
      if (thread.ownerLeft === true) {
        if (!settled.has(pylonId) && await drop(node, pylonId, thread.owner, ownerGrantNames(pylon))) settled.add(pylonId);
        return;
      }
      if (thread.status === "deleted" || !ownerBoot(pylon.boot)) {
        inert.add(pylonId);
        return;
      }
      if (settled.has(pylonId)) return;
      const observed = seen.get(pylonId);
      const runningBoot = observed?.phase === "running" ? observed.bootedAt : null;
      const pending = handed.get(pylonId);
      if (pending !== undefined && pending.afterSeq >= now) return;
      if (pending !== undefined && (observed?.phase === "stopped" || (runningBoot !== null && runningBoot === pending.runningBoot))) {
        settled.add(pylonId);
        return;
      }
      const change = changes.get(thread.owner) ?? 0;
      let owned: Owned;
      try {
        owned = await ownedOf(thread.owner, change);
      } catch (err) {
        log(`${thread.owner}'s logins for ${pylonId} could not be read: ${(err as Error).message}`);
        return;
      }
      // A change while the read ran asked for another run, and what was read before it, such as a GitHub login since
      // logged out, must neither be handed nor undo githubChanged.
      if ((changes.get(thread.owner) ?? 0) !== change) return;
      if (owned.github !== undefined) githubCleared.delete(thread.owner);
      const names = ownerGrantNames(pylon);
      // A handoff that lacked a login is handed again once the owner stores one, so it still reaches the pylon.
      const clearGithub = githubCleared.has(thread.owner);
      const lacking = names.filter((name) => valueOf(owned, name, clearGithub) === undefined).join();
      if (missing.get(pylonId) === lacking) return;
      const handoff = await hand(node, pylonId, thread.owner, owned, names, missing.has(pylonId));
      // A change while this handoff ran asked for another run, which hands the value now stored, so neither outcome counts.
      if ((changes.get(thread.owner) ?? 0) !== change) return;
      if (handoff === "missing") missing.set(pylonId, lacking);
      if (handoff === "complete") handed.set(pylonId, { afterSeq: seq, runningBoot });
    });
  }

  function loginChanged(owner: Person, grantName: string) {
    changes.set(owner, (changes.get(owner) ?? 0) + 1);
    for (const [node, { settled, handed, missing }] of state) {
      for (const { pylon, thread } of registry.threads.pylonsWithThreadsOn(node)) {
        if (thread.owner !== owner || !ownerGrantNames(pylon).includes(grantName)) continue;
        settled.delete(pylon.pylonId);
        handed.delete(pylon.pylonId);
        missing.delete(pylon.pylonId);
      }
      flight(node).catch((err: unknown) => log(`handing owners' logins on ${node} failed: ${(err as Error).message}`));
    }
  }
  const chatgptChanged = (owner: Person) => loginChanged(owner, ownerGrants.chatgpt.name);
  const githubChanged = (owner: Person) => {
    githubCleared.add(owner);
    loginChanged(owner, ownerGrants.github.name);
  };

  const flight = (node: NodeName) => {
    let f = flights.get(node);
    if (f === undefined) flights.set(node, f = singleFlight(() => handNode(node)));
    return f.rerun();
  };

  async function refreshChatgpt(people: readonly Person[]) {
    await eachBounded(people, refreshLimit, async (person) => {
      let before: string | undefined;
      let after: string | undefined;
      try {
        before = (await logins.owned(person)).chatgpt;
        after = await access(logins.chatgpt(person));
      } catch (err) {
        // pi-ai's message can carry the token endpoint's answer, so only its code is logged.
        const why = refusedForGood(err);
        if (why === null) {
          log(`refreshing ${person}'s ChatGPT login failed with ${err instanceof ModelsError ? err.code : "an error"}, and is tried again at the next pass`);
          return;
        }
        log(`${person}'s ChatGPT login is broken, as ${why}. Their Codex sessions are refused until they run nexus login chatgpt`);
        chatgptChanged(person);
        return;
      }
      if (after === before) return;
      log(`refreshed ${person}'s ChatGPT login, and hands the new token to their pylons`);
      chatgptChanged(person);
    });
  }

  async function refreshGithub(people: readonly Person[]) {
    if (githubRefresh === undefined) return;
    await eachBounded(people, refreshLimit, async (person) => {
      let outcome;
      try {
        outcome = await logins.refreshGithubApp(person, githubRefresh, clock());
      } catch (err) {
        log(`refreshing ${person}'s GitHub login failed (${(err as Error).message}), and is tried again at the next pass`);
        return;
      }
      if (outcome.kind === "unchanged") return;
      if (outcome.kind === "broken") {
        log(`${person}'s GitHub login is broken, as ${outcome.why}. Their pylons hold no GitHub token until they run nexus login github`);
        githubChanged(person);
        return;
      }
      log(`refreshed ${person}'s GitHub login, and hands the new token to their pylons`);
      githubChanged(person);
    });
  }

  return {
    ...bundles,
    async forStart(owner) {
      // Read beside the logins, while a refusal for a missing login still comes first.
      const setup = setups.frozen(owner);
      setup.catch(() => {});
      const owned = await logins.owned(owner);
      const missing = kinds.filter((kind) => loginValue(owned, kind, false) === undefined);
      if (missing.length > 0) {
        throw new Refusal("conflict", `${owner} has no ${missing.map((kind) => loginNames[kind]).join(" or ")} login, and on a shared install a pylon boots with its owner's own logins and never a shared one. Run ${missing.map((kind) => `nexus login ${kind}`).join(" and ")} first`, "no-login");
      }
      const reach = { hosts: owned.hosts, secrets: owned.secrets.map(({ name, hosts }) => ({ name, hosts, owner: true as const })) };
      return { owned, identity: owned.github!.identity, reach, setup: await setup };
    },
    async hand(node, pylonId, owner, owned) {
      await hand(node, pylonId, owner, owned, [...kinds.map((kind) => ownerGrants[kind].name), ...owned.secrets.map((secret) => secret.name)]);
    },
    async forget(node, pylonId) {
      try {
        await probes.get(node)?.dropPylonSecrets(pylonId);
      } catch (err) {
        log(`${node}'s probe could not forget the values handed to ${pylonId}, whose start failed: ${(err as Error).message}`);
      }
    },
    observed(node, observation) {
      latest.set(node, { seq: ++seq, observation });
      flight(node).catch((err: unknown) => log(`handing owners' logins on ${node} failed: ${(err as Error).message}`));
    },
    chatgptChanged,
    githubChanged,
    refreshChatgpt,
    refreshGithub,
    async refreshAll(people) {
      await Promise.all([refreshChatgpt(people), refreshGithub(people)]);
    },
    close: () => Promise.all([...flights.values()].map((f) => f.settled())).then(() => undefined),
  };
}
