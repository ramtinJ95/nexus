/**
 * The install's Codex login as a pylon's guest sees it. pi's `openai-codex` provider and the Codex tools read the ChatGPT
 * account from the access token, a JWT, and send both to chatgpt.com. The guest never holds the token, so its placeholder is a
 * JWT whose account claim is a second placeholder. The host swaps the token's placeholder for the token and the
 * account's for the account the token names, toward the grant's hosts only, and keeps the account in step as the token
 * changes. On chatgpt.com the guard lets the login through only to the Codex routes.
 */
import { randomBytes } from "node:crypto";
import type { HttpHooks, SecretDefinition, SecretManager } from "@earendil-works/gondolin";
import { chatgptAuthClaim as authClaim, chatgptCodexTokenGrant, chatgptTokenGrant } from "../protocol/secret-grants.ts";
import type { BootSpec } from "./contracts.ts";

const codexTokenName = chatgptCodexTokenGrant.name;
/** The secret the host derives from the token: the ChatGPT account it names, which chatgpt.com takes as a header. */
export const chatgptAccountName = "NEXUS_CHATGPT_ACCOUNT_ID";
/** The account the host sends while the token names none, as while the install has no Codex login. chatgpt.com refuses it. */
export const noAccount = "nexus-chatgpt-account-unknown";
/** Named in every refusal's body and log line, so a 403 from the guard is never mistaken for chatgpt.com's own. */
export const guardName = "nexus-chatgpt-guard";
/**
 * The chatgpt.com routes the login may reach: Codex's responses, search and models, and the three usage and credit
 * routes the Codex packages call. The rest of wham/ is Codex cloud's task API, which the login must not reach.
 */
const codexRoutes = /^\/backend-api\/(?:codex\/[A-Za-z0-9._/-]*|wham\/(?:usage|rate-limit-reset-credits(?:\/consume)?))$/;
/** 2100-01-01, in seconds, so nothing in the guest finds the placeholder expired and tries a refresh. */
const farFuture = 4_102_444_800;

/**
 * `value` as JSON whose base64 has only letters and digits, padded with spaces before its last brace: pi decodes a JWT's
 * payload with atob, which refuses base64url's `-` and `_`, and other readers refuse `+`, `/` or `=`.
 */
function plainBase64(value: object): string {
	const json = JSON.stringify(value);
	for (let pad = 0; pad < 64; pad++) {
		const encoded = Buffer.from(`${json.slice(0, -1)}${" ".repeat(pad)}}`).toString("base64");
		if (/^[A-Za-z0-9]+$/.test(encoded)) return encoded;
	}
	throw new Error("no padding of the placeholder's JSON encodes without + / or =");
}

/**
 * A JWT that expires in 2100 and names `account` as its ChatGPT account, or none when `account` is null, which tells the
 * guest the install has no Codex login. Its signature is random, as nothing in the guest checks one.
 */
export function tokenPlaceholder(account: string | null): string {
	const header = plainBase64({ alg: "none", typ: "JWT" });
	const payload = plainBase64({ exp: farFuture, ...account === null ? {} : { [authClaim]: { chatgpt_account_id: account } } });
	return `${header}.${payload}.${randomBytes(32).toString("hex")}`;
}

/** The ChatGPT account a token names, or null when it is no JWT or names none. Reads only the payload, never the signature. */
export function accountOf(token: string): string | null {
	const parts = token.split(".");
	if (parts.length !== 3) return null;
	try {
		const account = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"))?.[authClaim]?.chatgpt_account_id;
		return typeof account === "string" && account !== "" ? account : null;
	} catch {
		return null;
	}
}

/** What a boot with the Codex login's token adds to its network: the secrets Gondolin takes, the guard, and the manager to update them through. */
export interface ChatgptLogin {
	secrets: Record<string, SecretDefinition>;
	/** null when the boot has no Codex login's token. */
	guard: NonNullable<HttpHooks["onRequest"]> | null;
	/** `manager` with the Codex token's update also moving the account it names and what the guard watches for, and its delete the account's. */
	managed(manager: SecretManager): SecretManager;
}

/**
 * The boot's secrets as Gondolin takes them, the Codex login's token with a JWT placeholder and the account derived
 * beside it. A token that names no account at boot, as the stand-in while the install has no Codex login, gets a
 * placeholder that names none, so the guest leaves `openai-codex` signed out; a sign-in reaches it at its next boot. The guard refuses a request to chatgpt.com outside the Codex routes that carries the login in a header, so no
 * other chatgpt.com page, one that might echo a header back, ever receives the token. It looks for the placeholders,
 * as written or inside a Basic credential, which Gondolin decodes to swap; and for every value the token and account
 * have had, because Gondolin follows a redirect with the headers it already swapped and runs the guard again on it.
 */
export function chatgptLogin(granted: BootSpec["secrets"], log: (line: string) => void = console.error): ChatgptLogin {
	const secrets = narrowChatgpt(granted);
	const token = secrets[codexTokenName];
	if (token === undefined) return { secrets, guard: null, managed: (manager) => manager };
	const account = `nexus-chatgpt-account-${randomBytes(24).toString("hex")}`;
	const signedIn = accountOf(token.value);
	const placeholder = tokenPlaceholder(signedIn === null ? null : account);
	const firstAccount = signedIn ?? noAccount;
	const watched = new Set([placeholder, account, token.value, firstAccount]);
	const carries = (value: string) => [...watched].some((w) => value.includes(w));
	const guard: NonNullable<HttpHooks["onRequest"]> = (request) => {
		const url = new URL(request.url);
		if (url.hostname.toLowerCase() !== "chatgpt.com" || codexRoutes.test(url.pathname)) return undefined;
		if (![...request.headers.values()].some((value) => carries(value) || carries(basicCredential(value)))) return undefined;
		const reason = `the Codex login reaches only ${codexRoutes.source} on chatgpt.com`;
		log(`${guardName} refused ${request.method} ${url.hostname}${url.pathname}: ${reason}`);
		return new Response(JSON.stringify({ message: `${guardName} refused this request: ${reason}`, guard: guardName, reason }), {
			status: 403,
			headers: { "content-type": "application/json" },
		});
	};
	return {
		secrets: {
			...secrets,
			[codexTokenName]: { ...token, placeholder },
			[chatgptAccountName]: { hosts: [...token.hosts], value: firstAccount, placeholder: account },
		},
		guard,
		managed: (manager) => ({
			listSecrets: () => manager.listSecrets(),
			deleteSecret(name) {
				manager.deleteSecret(name);
				if (name === codexTokenName) manager.deleteSecret(chatgptAccountName);
			},
			updateSecret(name, update) {
				manager.updateSecret(name, update);
				if (name !== codexTokenName || update.value === undefined) return;
				const next = accountOf(update.value) ?? noAccount;
				manager.updateSecret(chatgptAccountName, { value: next });
				watched.add(update.value).add(next);
			},
		}),
	};
}

/**
 * The ChatGPT login's token reaches only its grant's hosts now: a thread created while that grant also named chatgpt.com
 * keeps the host in its stored grant, where nothing guards it and chatgpt.com never takes that token anyway.
 */
function narrowChatgpt(secrets: BootSpec["secrets"]): BootSpec["secrets"] {
	const chatgpt = secrets[chatgptTokenGrant.name];
	if (chatgpt === undefined) return { ...secrets };
	return { ...secrets, [chatgptTokenGrant.name]: { ...chatgpt, hosts: chatgpt.hosts.filter((host) => chatgptTokenGrant.hosts.includes(host)) } };
}

/** What a `Basic` credential decodes to, or "" for any other value. */
function basicCredential(value: string): string {
	const match = /^\s*Basic\s+(\S+)\s*$/i.exec(value);
	return match === null ? "" : Buffer.from(match[1]!, "base64").toString("utf8");
}
