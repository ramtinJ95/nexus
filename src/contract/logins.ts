/** It imports only route.ts and src/util/logins.ts at run time, so a browser can bundle it. */
import { route } from "./route.ts";
import {
  isPersonLoginKind, loginNames, personLoginKinds, tokenKinds,
  type PersonLoginKind, type TokenKind,
} from "../util/logins.ts";

export { isPersonLoginKind, loginNames, personLoginKinds, tokenKinds };
export type { PersonLoginKind, TokenKind };
/** Loopback redirect URL prefix OpenAI's Sign in with ChatGPT flow lands on. */
export const chatgptRedirect = "http://127.0.0.1:1455/auth/callback";
/** Loopback redirect URL prefix OpenAI's Codex sign-in, the install's Codex login, lands on. */
export const codexRedirect = "http://localhost:1455/auth/callback";

/** Why a login that is set no longer works, and since when. Only a sign-in again ends it. */
export interface BrokenLogin { at: string; why: string }

/**
 * Which logins the person has set, each kind and each harness that signs in with a key, and which of those are broken.
 * A route never answers a stored value.
 */
export interface Logins { person: string; set: Readonly<Record<string, boolean>>; broken: Partial<Record<string, BrokenLogin>> }

export interface ChatgptSignIn { url: string; endsAt: string }

/** Where Google sends the browser once the person signs in to Antigravity. The page there shows the code to paste. */
export const antigravityRedirect = "https://antigravity.google/oauth-callback";
export interface AntigravitySignIn { url: string; endsAt: string }
/** The install's Sign in with Google for Antigravity, as a route or `nexus doctor` tells it, never its tokens. */
export type AntigravityLogin = { state: "none" } | { state: "signed-in" } | { state: "signed-out"; at: string; why: string };

export interface GithubSignIn { userCode: string; verificationUri: string; expiresAt: string; intervalSeconds: number }

export type GithubSignInPoll = { status: "pending"; intervalSeconds: number } | { status: "complete"; logins: Logins };

export const loginRoutes = {
  list: route<Logins>()("GET", "/v1/logins"),
  set: route<Logins, { token: string }>()("PUT", "/v1/logins/{kind}"),
  remove: route<Logins>()("DELETE", "/v1/logins/{kind}"),
  startChatgpt: route<ChatgptSignIn>()("POST", "/v1/logins/chatgpt/sign-in"),
  finishChatgpt: route<Logins, { url: string }>()("PUT", "/v1/logins/chatgpt/sign-in"),
  startCodex: route<ChatgptSignIn>()("POST", "/v1/logins/chatgpt-codex/sign-in"),
  finishCodex: route<Logins, { url: string }>()("PUT", "/v1/logins/chatgpt-codex/sign-in"),
  startAntigravity: route<AntigravitySignIn>()("POST", "/v1/logins/antigravity/sign-in"),
  finishAntigravity: route<AntigravityLogin, { code: string }>()("PUT", "/v1/logins/antigravity/sign-in"),
  startGithub: route<GithubSignIn>()("POST", "/v1/logins/github/sign-in"),
  pollGithub: route<GithubSignInPoll>()("PUT", "/v1/logins/github/sign-in"),
} as const;
