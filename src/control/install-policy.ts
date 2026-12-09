/**
 * Solo-vs-shared install policy, built once at composition time from `People`. Each solo and shared rule lives here so
 * control-plane modules ask the policy rather than branching on `people.shared` inline.
 */
import { operator, type Person } from "../foundation/ids.ts";
import { defaultRoles, type Roles } from "../protocol/roles.ts";
import { ownerLeft, pylonCapOf, solo, type People, type PylonCap } from "./people.ts";

export interface InstallPolicy {
  readonly people: People;
  /** Whether the install is shared across named people (vs solo operator). */
  readonly shared: boolean;
  /** Whether starts and wakes share node memory through the fair-share line and per-person caps. */
  readonly fairShare: boolean;
  /** Whether each pylon boots with its owner's own logins, git identity, and setup rather than the install's. */
  readonly personScopedLogins: boolean;
  /** Whether the control plane's own harness runs failure judgments alone (refusing person threads, planning, and nexus-agent starts). */
  readonly harnessJudgmentsOnly: boolean;
  /** Whether the control plane may update and merge pull requests on GitHub. */
  readonly landingEnabled: boolean;
  /** Whether template builds and reuse are restricted to the project's default branch head. */
  readonly defaultBranchTemplatesOnly: boolean;
  /** Whether preview hits keep a pylon awake only when made by the thread's owner. */
  readonly previewHitsOwnerOnly: boolean;
  /** Whether an install's people list can drop a thread's owner (leaving their threads archived). */
  readonly ownersCanLeave: boolean;
  /** Default role seats for this install mode. */
  readonly defaultRoles: Roles;
  /** Whether a worker harness definition is permitted on this install. */
  workerAllowed(definition: { shared: boolean }): boolean;
  /** Whether a template record is eligible for reuse on this install. */
  templateReusable(template: { state: string; defaultHead?: true }): boolean;
  /** The wake queue policy for a pylon owned by `owner`, or null when wakes do not queue or cap. */
  wakeQueue(owner: Person): { cap: PylonCap | null } | null;
  /** Every person whose current setup bundle cleanup must keep on nodes. */
  bundleOwners(): Iterable<Person>;
  /** Named people whose owner logins are refreshed periodically (empty on a solo install). */
  loginOwners(): Person[];
  /** Whether `owner` is scoped to a named person on a shared install rather than the solo operator. */
  personScoped(owner: Person): boolean;
  /** Whether `owner` left this install's configured people. */
  ownerLeft(owner: Person): boolean;
}

export function installPolicy(people: People): InstallPolicy {
  if (!people.shared) {
    return {
      people,
      shared: false,
      fairShare: false,
      personScopedLogins: false,
      harnessJudgmentsOnly: false,
      landingEnabled: true,
      defaultBranchTemplatesOnly: false,
      previewHitsOwnerOnly: false,
      ownersCanLeave: false,
      defaultRoles: defaultRoles(false),
      workerAllowed: () => true,
      templateReusable: () => true,
      wakeQueue: () => null,
      bundleOwners: () => [operator],
      loginOwners: () => [],
      personScoped: () => false,
      ownerLeft: () => false,
    };
  }
  return {
    people,
    shared: true,
    fairShare: true,
    personScopedLogins: true,
    harnessJudgmentsOnly: true,
    landingEnabled: false,
    defaultBranchTemplatesOnly: true,
    previewHitsOwnerOnly: true,
    ownersCanLeave: true,
    defaultRoles: defaultRoles(true),
    workerAllowed: (definition) => definition.shared,
    templateReusable: (template) => template.state === "failed" || template.defaultHead === true,
    wakeQueue: (owner) => ({ cap: pylonCapOf(people, owner) }),
    bundleOwners: () => people.roles.keys(),
    loginOwners: () => [...people.roles.keys()],
    personScoped: (owner) => owner !== operator,
    ownerLeft: (owner) => ownerLeft(people, owner),
  };
}

export const soloPolicy: InstallPolicy = installPolicy(solo);

/** Accepts either an already-built `InstallPolicy` or a `People` value and returns its `InstallPolicy`. */
export const installPolicyOf = (policyOrPeople: InstallPolicy | People): InstallPolicy =>
  "fairShare" in policyOrPeople ? policyOrPeople : installPolicy(policyOrPeople);
