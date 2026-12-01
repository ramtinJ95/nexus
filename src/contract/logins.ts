/** It imports only route.ts at run time, so a browser can bundle it. */
import { route } from "./route.ts";

/** What a person signs in to once, and the control plane keeps for their own pylons. */
export const loginKinds = ["claude", "github", "chatgpt"] as const;
export type LoginKind = (typeof loginKinds)[number];
/** The kinds a person stores as a token from stdin. ChatGPT is signed in to in a browser instead. */
export const tokenKinds = ["claude", "github"] as const satisfies readonly LoginKind[];
export type TokenKind = (typeof tokenKinds)[number];

/** Why a login that is set no longer works, and since when. Only a sign-in again ends it. */
export interface BrokenLogin { at: string; why: string }

/** Which kinds the person has set, and which of those are broken. A route never answers a stored value. */
export interface Logins { person: string; set: Record<LoginKind, boolean>; broken: Partial<Record<LoginKind, BrokenLogin>> }

/** A ChatGPT sign-in the control plane started for the caller: the URL they approve in a browser, and when it ends. */
export interface ChatgptSignIn { url: string; endsAt: string }

/** A GitHub App device sign-in the control plane started for the caller: the URL and one-time code to approve. */
export interface GithubSignIn { userCode: string; verificationUri: string; expiresAt: string; intervalSeconds: number }

/** One poll of a pending GitHub App device sign-in: either still waiting, or complete with the updated login state. */
export type GithubSignInPoll = { status: "pending"; intervalSeconds: number } | { status: "complete"; logins: Logins };

export const loginRoutes = {
  list: route<Logins>()("GET", "/v1/logins"),
  set: route<Logins, { token: string }>()("PUT", "/v1/logins/{kind}"),
  remove: route<Logins>()("DELETE", "/v1/logins/{kind}"),
  startChatgpt: route<ChatgptSignIn>()("POST", "/v1/logins/chatgpt/sign-in"),
  finishChatgpt: route<Logins, { url: string }>()("PUT", "/v1/logins/chatgpt/sign-in"),
  startGithub: route<GithubSignIn>()("POST", "/v1/logins/github/sign-in"),
  pollGithub: route<GithubSignInPoll>()("PUT", "/v1/logins/github/sign-in"),
} as const;
