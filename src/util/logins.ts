/**
 * Single source of truth for Nexus's sign-in taxonomy, browser-safe so both `src/contract/` and `src/protocol/`
 * derive their types and lists from one table:
 * - `PersonLoginKind`: logins a person stores for their own pylons (`claude`, `github`, `chatgpt`)
 * - `TokenKind`: person logins stored as a token from stdin (`claude`, `github`)
 * - `SignInFlow`: sign-in flows runnable via `nexus login <flow>` (`claude`, `chatgpt`, `chatgpt-codex`, `antigravity`)
 */
export const loginTable = {
  claude: {
    label: "Claude",
    person: true,
    signInFlow: true,
    tokenCheck: (value: string) => /^[\x21-\x7e]+$/.test(value) ? undefined : "a token is one line of printable characters with no spaces",
  },
  github: {
    label: "GitHub",
    person: true,
    signInFlow: false,
    tokenCheck: (value: string) => /^[A-Za-z0-9_]+$/.test(value) ? undefined : "a GitHub token is letters, digits and underscores",
  },
  chatgpt: {
    label: "ChatGPT",
    person: true,
    signInFlow: true,
    tokenCheck: null,
  },
  "chatgpt-codex": {
    label: "ChatGPT for Codex",
    person: false,
    signInFlow: true,
    tokenCheck: null,
  },
  antigravity: {
    label: "Antigravity",
    person: false,
    signInFlow: true,
    tokenCheck: null,
  },
} as const;

export type LoginEntryId = keyof typeof loginTable;

type KeysWhere<K extends keyof (typeof loginTable)[LoginEntryId], V> = {
  [Id in LoginEntryId]: (typeof loginTable)[Id][K] extends V ? Id : never;
}[LoginEntryId];

/** What a person signs in to once, and the control plane keeps for their own pylons. */
export type PersonLoginKind = KeysWhere<"person", true>;
export const personLoginKinds = (Object.keys(loginTable) as LoginEntryId[]).filter(
  (id): id is PersonLoginKind => loginTable[id].person,
) as readonly PersonLoginKind[];

/** The kinds a person stores as a token from stdin. ChatGPT is signed in to in a browser instead. */
export type TokenKind = {
  [Id in PersonLoginKind]: (typeof loginTable)[Id]["tokenCheck"] extends (...args: never[]) => unknown ? Id : never;
}[PersonLoginKind];
export const tokenKinds = personLoginKinds.filter(
  (id): id is TokenKind => loginTable[id].tokenCheck !== null,
) as readonly TokenKind[];

/**
 * The sign-ins that are code, by the ID a harness's `signIn.login` names. Each is the login flow
 * `nexus login <flow>` runs. A harness that names none signs in with a key, which `nexus login <harness>` stores.
 */
export type SignInFlow = KeysWhere<"signInFlow", true>;
export const signInFlows = (Object.keys(loginTable) as LoginEntryId[]).filter(
  (id): id is SignInFlow => loginTable[id].signInFlow,
) as unknown as readonly [SignInFlow, ...SignInFlow[]];

export const loginNames: Readonly<Record<PersonLoginKind, string>> = Object.fromEntries(
  personLoginKinds.map((id) => [id, loginTable[id].label]),
) as Record<PersonLoginKind, string>;

export const isPersonLoginKind = (value: string): value is PersonLoginKind =>
  (personLoginKinds as readonly string[]).includes(value);
