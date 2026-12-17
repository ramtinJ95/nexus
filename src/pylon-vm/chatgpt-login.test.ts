import { test } from "node:test";
import assert from "node:assert/strict";
import type { BootSpec } from "./contracts.ts";
import { accountOf, chatgptAccountName, noAccount, tokenPlaceholder } from "./chatgpt-login.ts";
import { networkOptions } from "./network.ts";
import { chatgptAuthClaim, chatgptTokenGrant } from "../protocol/secret-grants.ts";

/** A ChatGPT access token as OpenAI issues it: base64url segments, its payload naming the account. Not a real one. */
const jwt = (account: string) => [
	Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url"),
	Buffer.from(JSON.stringify({ exp: 1_800_000_000, [chatgptAuthClaim]: { chatgpt_account_id: account } })).toString("base64url"),
	"c2lnbmF0dXJl",
].join(".");
const realToken = jwt("acct-real-1");

const spec: BootSpec = {
	resources: { cpus: 2, memoryGiB: 4 },
	allowedHosts: ["api.openai.com", "chatgpt.com", "github.com"],
	secrets: { [chatgptTokenGrant.name]: { hosts: [...chatgptTokenGrant.hosts], value: realToken } },
	ssh: null,
	files: [],
	beforeSetupHooks: [],
	besideSetupHooks: [],
	publicUrls: {},
	hostBridge: null,
};

test("the token's placeholder is a JWT that pi-ai's atob and the Codex provider's Buffer both read the account from, expiring in 2100", () => {
	const placeholder = tokenPlaceholder("nexus-chatgpt-account-abc");
	const parts = placeholder.split(".");
	assert.equal(parts.length, 3);
	for (const part of parts) assert.match(part, /^[A-Za-z0-9]{8,}$/, "no base64url - or _, which atob refuses, and no + / or =");
	const viaAtob = JSON.parse(atob(parts[1]!));
	const viaBuffer = JSON.parse(Buffer.from(parts[1]!, "base64").toString("utf8"));
	assert.deepEqual(viaAtob, viaBuffer);
	assert.equal(viaAtob[chatgptAuthClaim].chatgpt_account_id, "nexus-chatgpt-account-abc");
	assert.equal(viaAtob.exp, 4_102_444_800);
	assert.equal(accountOf(placeholder), "nexus-chatgpt-account-abc");
	assert.notEqual(tokenPlaceholder("nexus-chatgpt-account-abc"), placeholder, "the signature is random");
});

test("the account is read from a token's payload, and a value that is no JWT or names no account names none", () => {
	assert.equal(accountOf(realToken), "acct-real-1");
	assert.equal(accountOf("nexus-held-secret-not-handed-over-yet"), null);
	assert.equal(accountOf("a.b.c"), null);
	assert.equal(accountOf(`x.${Buffer.from("{}").toString("base64url")}.y`), null);
});

async function sent(network: ReturnType<typeof networkOptions>, url: string, headers: Record<string, string>): Promise<Request | Response> {
	const answer = await network.httpHooks!.onRequest!(new Request(url, { headers }));
	assert.ok(answer instanceof Request || answer instanceof Response);
	return answer;
}

test("the guest sees placeholders only, and the host swaps in the token and its account on the Codex routes of chatgpt.com and on api.openai.com", async () => {
	const network = networkOptions(spec, "pylon-t1");
	const token = network.placeholders[chatgptTokenGrant.name]!;
	const account = accountOf(token)!;
	assert.equal(network.placeholders[chatgptAccountName], account);
	assert.ok(!Object.values(network.placeholders).some((value) => value.includes("acct-real-1") || value === realToken));
	const headers = { authorization: `Bearer ${token}`, "chatgpt-account-id": account };

	for (const url of ["https://chatgpt.com/backend-api/codex/responses", "https://chatgpt.com/backend-api/codex/alpha/search", "https://chatgpt.com/backend-api/codex/models?client_version=0.162.0", "https://chatgpt.com/backend-api/wham/usage", "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits", "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume"]) {
		const request = await sent(network, url, headers);
		assert.ok(request instanceof Request, url);
		assert.equal(request.headers.get("authorization"), `Bearer ${realToken}`);
		assert.equal(request.headers.get("chatgpt-account-id"), "acct-real-1");
	}
	const api = await sent(network, "https://api.openai.com/v1/responses", { authorization: `Bearer ${token}` });
	assert.ok(api instanceof Request);
	assert.equal(api.headers.get("authorization"), `Bearer ${realToken}`);
	await assert.rejects(sent(network, "https://github.com/acme/web", headers), { status: 403, message: /NEXUS_CHATGPT_TOKEN not allowed for host: github.com/ });
});

test("the guard refuses the login on chatgpt.com outside the Codex routes, before any swap, and lets a request without it through", async () => {
	const lines: string[] = [];
	const original = console.error;
	console.error = (line: string) => lines.push(line);
	try {
		const network = networkOptions(spec, "pylon-t1");
		const token = network.placeholders[chatgptTokenGrant.name]!;
		const account = network.placeholders[chatgptAccountName]!;
		for (const [url, headers] of [
			["https://chatgpt.com/backend-api/me", { authorization: `Bearer ${token}` }],
			["https://chatgpt.com/backend-api/conversation", { "chatgpt-account-id": account }],
			// The rest of wham/ is Codex cloud's task API.
			["https://chatgpt.com/backend-api/wham/tasks", { authorization: `Bearer ${token}` }],
			["https://chatgpt.com/backend-api/wham/environments", { authorization: `Bearer ${token}` }],
			["https://chatgpt.com/backend-api/wham/usage/../tasks", { authorization: `Bearer ${token}` }],
			["https://chatgpt.com/backend-api/codex/../me", { authorization: `Bearer ${token}` }],
			["https://chatgpt.com/backend-api/codex/%2e%2e%2fme", { authorization: `Bearer ${token}` }],
			// Gondolin decodes a Basic credential to swap a placeholder inside it.
			["https://chatgpt.com/backend-api/me", { authorization: `Basic ${Buffer.from(`user:${token}`).toString("base64")}` }],
			["https://chatgpt.com/backend-api/me", { "proxy-authorization": `Basic ${Buffer.from(`${account}:x`).toString("base64")}` }],
			// Gondolin follows a same-origin redirect with the headers it already swapped, and runs the guard on that hop too.
			["https://chatgpt.com/backend-api/me", { authorization: `Bearer ${realToken}`, "chatgpt-account-id": "acct-real-1" }],
			["https://chatgpt.com/backend-api/me", { "x-anything": realToken }],
		] as const) {
			const answer = await sent(network, url, headers);
			assert.ok(answer instanceof Response, url);
			assert.equal(answer.status, 403);
			const body = await answer.text();
			assert.match(body, /nexus-chatgpt-guard refused this request/);
			assert.ok(!body.includes(token) && !body.includes("acct-real-1"));
		}
		assert.equal(lines.length, 11);
		const plain = await sent(network, "https://chatgpt.com/backend-api/me", { authorization: "Bearer guest-own" });
		assert.ok(plain instanceof Request);
		assert.equal(plain.headers.get("authorization"), "Bearer guest-own");
	} finally {
		console.error = original;
	}
});

test("a new token on the running VM moves the account with it, and a value that names none sends an account chatgpt.com refuses", async () => {
	const network = networkOptions({ ...spec, secrets: { [chatgptTokenGrant.name]: { hosts: [...chatgptTokenGrant.hosts], value: "nexus-held-secret-not-handed-over-yet" } } }, "pylon-t1");
	const token = network.placeholders[chatgptTokenGrant.name]!;
	const headers = { authorization: `Bearer ${token}`, "chatgpt-account-id": accountOf(token)! };
	const url = "https://chatgpt.com/backend-api/codex/responses";
	const before = await sent(network, url, headers);
	assert.ok(before instanceof Request);
	assert.equal(before.headers.get("chatgpt-account-id"), noAccount);

	network.secretManager.updateSecret(chatgptTokenGrant.name, { value: jwt("acct-later-2") });
	const after = await sent(network, url, headers);
	assert.ok(after instanceof Request);
	assert.equal(after.headers.get("authorization"), `Bearer ${jwt("acct-later-2")}`);
	assert.equal(after.headers.get("chatgpt-account-id"), "acct-later-2");
	const redirected = await sent(network, "https://chatgpt.com/backend-api/me", { authorization: `Bearer ${jwt("acct-later-2")}` });
	assert.ok(redirected instanceof Response && redirected.status === 403, "the guard knows the new token, as a redirect hop carries it");
	const stale = await sent(network, "https://chatgpt.com/backend-api/me", { "chatgpt-account-id": noAccount });
	assert.ok(stale instanceof Response && stale.status === 403, "and every value before it");
});

test("deleting the token deletes the account derived from it", () => {
	const network = networkOptions(spec, "pylon-t1");
	network.secretManager.deleteSecret(chatgptTokenGrant.name);
	assert.deepEqual(network.secretManager.listSecrets().map((s) => [s.name, s.deleted]), [[chatgptTokenGrant.name, true], [chatgptAccountName, true]]);
});

test("a boot without the ChatGPT token gets no derived account and no guard", async () => {
	const network = networkOptions({ ...spec, secrets: { STRIPE_KEY: { hosts: ["api.stripe.com"], value: "sk_live_real" } } }, "pylon-t1");
	assert.deepEqual(Object.keys(network.placeholders), ["STRIPE_KEY"]);
	const plain = await sent(network, "https://chatgpt.com/backend-api/me", {});
	assert.ok(plain instanceof Request);
});
