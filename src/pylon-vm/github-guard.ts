/**
 * The GitHub guard of a shared install's pylon: an allow-list at the network edge, so an agent holding its owner's token
 * can push a branch, open and update a pull request, comment and read, and cannot merge, approve, or land a change by
 * another route. It decides by host and request alone, never by which credential a request carries, so a token the
 * owner grants GitHub's hosts under any name meets the same rules. Gondolin runs it before it swaps a placeholder for
 * its value, so the guard never sees a secret.
 *
 * What it cannot read it refuses: an undecodable path or body, a body with a duplicate key, a GraphQL document that
 * does not parse, a receive-pack command list it cannot walk. The prototype in interrogate/guard-github/ at f68a8d34 showed why a
 * list of forbidden operations is not enough: GitHub has more ways to land a change than such a list holds.
 */
import { brotliDecompressSync, createBrotliDecompress, createGunzip, createInflate, gunzipSync, inflateSync } from "node:zlib";
import type { Transform } from "node:stream";
import type { ArgumentNode, DocumentNode, SelectionSetNode, ValueNode } from "graphql";
import type { HttpHooks } from "@earendil-works/gondolin";
import type { BootSpec } from "./contracts.ts";

/** Named in every refusal's body and log line, so a 403 from the guard is never mistaken for GitHub's own. */
export const guardName = "nexus-github-guard";

/**
 * Everything that passes. A REST row is a method and a route under /repos/<owner>/<repo>, except `GET *` and `HEAD *`,
 * which take any path on api.github.com. A GraphQL row is `query`, or a mutation by its root field. A git row is a smart
 * HTTP route under /<owner>/<repo>[.git] on github.com. A download row is a read under /<owner>/<repo> on github.com,
 * where `:tag` and `:name` are one path segment and `:path` is one or more. `check` adds a rule about the body:
 * - `review`: the review's event, if any, is COMMENT or REQUEST_CHANGES. No event leaves a review pending.
 * - `submit`: the event is COMMENT or REQUEST_CHANGES.
 * - `service`: the query names git-upload-pack or git-receive-pack.
 * - `push`: no ref the push updates is the project's default branch, and the push deletes no ref.
 */
const allowList: readonly Allowed[] = [
	{ rest: "GET *", why: "every read: gh pr view, gh pr checks, gh api, and the agent's own curl" },
	{ rest: "HEAD *", why: "the same reads without a body" },
	{ rest: "POST /pulls", why: "open a pull request over REST" },
	{ rest: "PATCH /pulls/:n", why: "edit a pull request's title, body or base, or close and reopen it" },
	{ rest: "POST /issues", why: "file an issue for follow-up work. Not probed by the prototype" },
	{ rest: "POST /issues/:n/comments", why: "comment on a pull request or an issue" },
	{ rest: "PATCH /issues/comments/:n", why: "edit the agent's comment" },
	{ rest: "DELETE /issues/comments/:n", why: "delete the agent's comment" },
	{ rest: "POST /issues/:n/labels", why: "put existing labels on a pull request or an issue. Not probed by the prototype" },
	{ rest: "DELETE /issues/:n/labels/:name", why: "take a label off. Not probed by the prototype" },
	{ rest: "POST /pulls/:n/comments", why: "a review comment on a line" },
	{ rest: "POST /pulls/:n/comments/:n/replies", why: "reply in a review thread" },
	{ rest: "POST /pulls/:n/reviews", check: "review", why: "a review that comments or requests changes, or a pending one" },
	{ rest: "POST /pulls/:n/reviews/:n/events", check: "submit", why: "submit a pending review as a comment or a change request" },
	{ rest: "PUT /pulls/:n/reviews/:n", why: "edit a review's body" },
	{ rest: "DELETE /pulls/:n/reviews/:n", why: "delete a pending review" },
	{ rest: "POST /pulls/:n/requested_reviewers", why: "ask a teammate to review" },
	{ rest: "DELETE /pulls/:n/requested_reviewers", why: "withdraw a review request" },
	{ graphql: "query", why: "every GraphQL read gh makes" },
	{ graphql: "createPullRequest", why: "gh pr create" },
	{ graphql: "updatePullRequest", why: "gh pr edit, for a title, body or base" },
	{ graphql: "closePullRequest", why: "gh pr close, for a pull request the agent replaces. Not probed by the prototype" },
	{ graphql: "reopenPullRequest", why: "gh pr reopen. Not probed by the prototype" },
	{ graphql: "markPullRequestReadyForReview", why: "gh pr ready" },
	{ graphql: "convertPullRequestToDraft", why: "gh pr ready --undo" },
	{ graphql: "createIssue", why: "gh issue create, for follow-up work. Not probed by the prototype" },
	{ graphql: "addLabelsToLabelable", why: "gh pr edit --add-label, with existing labels. Not probed by the prototype" },
	{ graphql: "removeLabelsFromLabelable", why: "gh pr edit --remove-label. Not probed by the prototype" },
	{ graphql: "addComment", why: "gh pr comment" },
	{ graphql: "updateIssueComment", why: "gh pr comment --edit-last" },
	{ graphql: "deleteIssueComment", why: "delete the agent's comment" },
	{ graphql: "addPullRequestReview", check: "review", why: "gh pr review --comment and --request-changes" },
	{ graphql: "submitPullRequestReview", check: "submit", why: "submit a pending review as a comment or a change request" },
	{ graphql: "deletePullRequestReview", why: "delete a pending review" },
	{ graphql: "addPullRequestReviewComment", why: "a review comment on a line" },
	{ graphql: "addPullRequestReviewThread", why: "start a review thread" },
	{ graphql: "addPullRequestReviewThreadReply", why: "reply in a review thread" },
	{ graphql: "requestReviews", why: "gh pr create --reviewer and gh pr edit --add-reviewer" },
	{ graphql: "addReaction", why: "react to a comment" },
	{ graphql: "removeReaction", why: "take a reaction back" },
	{ git: "GET /info/refs", check: "service", why: "the ref list before every clone, fetch and push" },
	{ git: "POST /git-upload-pack", why: "clone and fetch" },
	{ git: "POST /git-receive-pack", check: "push", why: "push a branch other than the default branch. A push that deletes a ref is refused, as the REST delete of a ref is, since deleting another engineer's branch closes their pull request" },
	{ download: "GET /releases/download/:tag/:name", why: "a release asset by its tag, as install scripts and image builds fetch tools. GitHub redirects to release-assets.githubusercontent.com" },
	{ download: "HEAD /releases/download/:tag/:name", why: "the same without a body, as curl -I sends" },
	{ download: "GET /releases/latest/download/:name", why: "the latest release's asset. GitHub redirects to the asset by its tag" },
	{ download: "HEAD /releases/latest/download/:name", why: "the same without a body" },
	{ download: "GET /archive/:path", why: "a source archive of a branch, tag or commit. GitHub redirects to codeload.github.com" },
	{ download: "HEAD /archive/:path", why: "the same without a body" },
	{ download: "GET /raw/:path", why: "one file at a branch, tag or commit, as an install script is fetched. GitHub redirects to raw.githubusercontent.com" },
	{ download: "HEAD /raw/:path", why: "the same without a body" },
];

type Check = "review" | "submit" | "service" | "push";
type Allowed = ({ rest: string } | { graphql: string } | { git: string } | { download: string }) & { check?: Check; why: string };

/**
 * What the guard is given at boot. A null branch, from a pylon stored before boots carried it, refuses every push.
 * `readOnly`, a template build's, narrows the allow-list to reads: GET, HEAD, a clone or fetch, a Git LFS download and a
 * GraphQL document with no mutation.
 */
export type GithubGuard = NonNullable<BootSpec["githubGuard"]>;

/** `body` reads the request's body, which only a decision that depends on it does. */
export interface GuardRequest { method: string; url: URL; headers: Headers; body(): Promise<Buffer> }

/** Why the guard refuses the request, or null when it passes. Only for a host `guarded` names. */
export async function refusal(request: GuardRequest, guard: GithubGuard): Promise<string | null> {
	const method = request.method.toUpperCase();
	if (overrideHeaders.some((name) => request.headers.has(name))) return "a method override header";
	const path = normalPath(request.url.pathname);
	if (path === null) return "the path does not decode";
	const host = request.url.hostname.toLowerCase().replace(/\.$/, "");
	if (host === "github.com") return githubRefusal(method, path, request, guard);
	if (host !== "api.github.com") return method === "GET" || method === "HEAD" ? null : `only reads reach ${host}`;
	if (path === "/graphql" && method !== "POST") return `GraphQL over ${method}`;
	if (method === "GET" || method === "HEAD") return null;
	if (guard.readOnly === true && path !== "/graphql") return `${method} ${path}, and a template build only reads GitHub`;
	if ([...request.url.searchParams.keys()].length > 0) return "a write with query parameters";
	const body = await readJsonBody(request, true);
	if (typeof body === "string") return body;
	if (path === "/graphql") return await graphqlRefusal(body, guard.readOnly === true ? noMutations : mutations);
	const row = rest.find((r) => r.method === method && r.route.test(path));
	if (row === undefined) return `${method} ${path} is not on the allow-list`;
	return eventRefusal(row.check, body?.["event"], `the review event ${String(body?.["event"])}`);
}

/** The hosts the guard decides for. Every other host falls through to the allowlist as before. */
const guarded = (host: string) => /(?:^|\.)github\.com\.?$/.test(host);

/**
 * The request hook. A refused request gets a 403 that names the guard and the reason, and one line in the pylon's
 * controller log. A passed one whose body the decision never read, such as a read or a fetch's pack request, goes on
 * as it came. One whose body was read is rebuilt from it, and so is one with `Expect`, which is dropped, since
 * Gondolin 0.13.0 answers 502 to `Expect: 100-continue` and curl adds it to a body over 1 MiB.
 */
export function githubGuardHook(guard: GithubGuard, log: (line: string) => void = console.error): NonNullable<HttpHooks["onRequest"]> {
	return async (request) => {
		const url = new URL(request.url);
		if (!guarded(url.hostname.toLowerCase())) return undefined;
		let read: Promise<Buffer> | undefined;
		const body = () => (read ??= request.arrayBuffer().then((bytes) => Buffer.from(bytes)));
		const reason = await refusal({ method: request.method, url, headers: request.headers, body }, guard);
		if (reason !== null) {
			log(`${guardName} refused ${request.method} ${url.hostname}${url.pathname}: ${reason}`);
			return new Response(JSON.stringify({ message: `${guardName} refused this request: ${reason}`, guard: guardName, reason }), {
				status: 403,
				headers: { "content-type": "application/json" },
			});
		}
		if (read === undefined && !request.headers.has("expect")) return undefined;
		const bytes = await body();
		const headers = new Headers(request.headers);
		headers.delete("expect");
		return new Request(request.url, { method: request.method, headers, ...bytes.length > 0 && !["GET", "HEAD"].includes(request.method.toUpperCase()) ? { body: bytes } : {} });
	};
}

const utf8 = new TextDecoder("utf-8", { fatal: true });
const overrideHeaders = ["x-http-method-override", "x-http-method", "x-method-override"];
const reviewEvents = new Set(["COMMENT", "REQUEST_CHANGES"]);

const restPart: Record<string, string> = { ":n": "\\d+", ":name": "[^/]+", ":tag": "[^/]+", ":path": ".+" };
const routeRegExp = (prefix: string, route: string) =>
	new RegExp(`^${prefix}${route.split("/").map((part) => restPart[part] ?? part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("/")}$`);
const rest = allowList.flatMap((row) => {
	if (!("rest" in row)) return [];
	const [method, route] = row.rest.split(" ") as [string, string];
	return route === "*" ? [] : [{ method, route: routeRegExp("/repos/[^/]+/[^/]+", route), check: row.check }];
});
const gitRepoPrefix = "/[^/]+/[^/]+?(?:\\.git)?";
const github = allowList.flatMap((row) => {
	if (!("git" in row) && !("download" in row)) return [];
	const [method, route] = ("git" in row ? row.git : row.download).split(" ") as [string, string];
	return [{ method, route: routeRegExp("git" in row ? gitRepoPrefix : "/[^/]+/[^/]+", route), check: row.check }];
});
const gitLfs = new RegExp(`^${gitRepoPrefix}/info/lfs(?:/|$)`);
const gitLfsBatch = new RegExp(`^${gitRepoPrefix}/info/lfs/objects/batch$`);
const noMutations: ReadonlyMap<string, Check | undefined> = new Map();
const mutations: ReadonlyMap<string, Check | undefined> = new Map(allowList.flatMap((row) => ("graphql" in row && row.graphql !== "query" ? [[row.graphql, row.check] as const] : [])));

/**
 * Percent-decoded, slashes collapsed, no trailing slash, lower case, and `/repositories/<id>` as `/repos/~/~`, the
 * spellings GitHub treats as one route. A `.` or `..` segment could mean another route to GitHub, so it does not decode.
 */
function normalPath(pathname: string): string | null {
	let path: string;
	try {
		path = decodeURIComponent(pathname);
	} catch {
		return null;
	}
	path = path.replace(/\/+/g, "/").replace(/(.)\/$/, "$1").toLowerCase();
	if (path.split("/").some((part) => part === "." || part === "..")) return null;
	return path.replace(/^\/repositories\/\d+(?=\/|$)/, "/repos/~/~");
}

/** Caps synchronous decompression so a crafted compressed body cannot OOM the host controller. */
const maxDecodedBodyBytes = 64 * 1024 * 1024;
const bodyDecoders = new Map<string, (b: Buffer) => Buffer>([
	["identity", (b) => b],
	["", (b) => b],
	["gzip", (b) => gunzipSync(b, { maxOutputLength: maxDecodedBodyBytes })],
	["x-gzip", (b) => gunzipSync(b, { maxOutputLength: maxDecodedBodyBytes })],
	["deflate", (b) => inflateSync(b, { maxOutputLength: maxDecodedBodyBytes })],
	["br", (b) => brotliDecompressSync(b, { maxOutputLength: maxDecodedBodyBytes })],
]);

const encodingOf = (request: GuardRequest) => (request.headers.get("content-encoding") ?? "identity").trim().toLowerCase();

async function decodedBody(request: GuardRequest): Promise<Buffer | null> {
	const decode = bodyDecoders.get(encodingOf(request));
	if (decode === undefined) return null;
	const body = await request.body();
	try {
		return body.length === 0 ? body : decode(body);
	} catch {
		return null;
	}
}

/** The body as a JSON object, or why it is not one the guard can read. */
function jsonObject(text: string): Record<string, unknown> | string {
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		return "the body is not JSON";
	}
	if (body === null || typeof body !== "object" || Array.isArray(body)) return "the body is not a JSON object";
	const duplicate = duplicateKey(text);
	return duplicate === null ? (body as Record<string, unknown>) : `the body has the key ${duplicate} twice, and which one GitHub reads is unknown`;
}

/** The first key an object of valid JSON `text` holds twice, compared after unescaping, or null. */
function duplicateKey(text: string): string | null {
	const objects: (Set<string> | null)[] = [];
	const colonAfter = /\s*:/y;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === "{") objects.push(new Set());
		else if (c === "[") objects.push(null);
		else if (c === "}" || c === "]") objects.pop();
		else if (c === '"') {
			let end = i + 1;
			while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
			const keys = objects.at(-1);
			colonAfter.lastIndex = end + 1;
			if (keys != null && colonAfter.test(text)) {
				const key = JSON.parse(text.slice(i, end + 1)) as string;
				if (keys.has(key)) return key;
				keys.add(key);
			}
			i = end;
		}
	}
	return null;
}

function eventRefusal(check: Check | undefined, event: unknown, what: string): string | null {
	if (check === "review" && event === undefined) return null;
	if (check === "review" || check === "submit") return typeof event === "string" && reviewEvents.has(event) ? null : `${what} is not COMMENT or REQUEST_CHANGES`;
	return null;
}

/**
 * GraphQL's parser, loaded by the first GraphQL request rather than by every pylon's controller as it starts. Its AST
 * kinds are compared as the strings they are, such as "Field", since `Kind` would load the module too.
 */
let graphqlLoad: Promise<typeof import("graphql/language")> | undefined;
const graphqlLanguage = () => (graphqlLoad ??= import("graphql/language"));

/**
 * Every operation in the document, not only the one `operationName` picks, with fragments expanded and each argument
 * resolved against the variables and their defaults. A query passes. A mutation passes when every root field is a row.
 */
async function graphqlRefusal(body: Record<string, unknown> | undefined, allowed: ReadonlyMap<string, Check | undefined>): Promise<string | null> {
	if (typeof body?.["query"] !== "string") return "a GraphQL body without a query string";
	const variables = body["variables"] ?? {};
	if (typeof variables !== "object" || Array.isArray(variables)) return "GraphQL variables that are not an object";
	const { parse } = await graphqlLanguage();
	let doc: DocumentNode;
	try {
		doc = parse(body["query"]);
	} catch (error) {
		return `the GraphQL document does not parse: ${(error as Error).message}`;
	}
	const names = doc.definitions.flatMap((d) => (d.kind === "FragmentDefinition" ? [`fragment ${d.name.value}`] : d.kind === "OperationDefinition" && d.name !== undefined ? [`operation ${d.name.value}`] : []));
	const twice = names.find((name, i) => names.indexOf(name) !== i);
	if (twice !== undefined) return `the GraphQL document defines the ${twice} twice`;
	const fragments = new Map(doc.definitions.flatMap((d) => (d.kind === "FragmentDefinition" ? [[d.name.value, d.selectionSet] as const] : [])));
	try {
		return mutationRefusal(doc, fragments, variables as Record<string, unknown>, allowed);
	} catch (error) {
		return `the GraphQL document ${(error as Error).message}`;
	}
}

function mutationRefusal(doc: DocumentNode, fragments: ReadonlyMap<string, SelectionSetNode>, variables: Record<string, unknown>, allowed: ReadonlyMap<string, Check | undefined>): string | null {
	for (const op of doc.definitions) {
		if (op.kind !== "OperationDefinition" || op.operation === "query") continue;
		if (op.operation !== "mutation") return `a GraphQL ${op.operation}`;
		// No prototype, so a variable named constructor or toString is only ever what the request gave or its default.
		const vars: Record<string, unknown> = Object.assign(Object.create(null), variables);
		const varDefs = op.variableDefinitions ?? [];
		const dupVar = varDefs.find((v, i) => varDefs.findIndex((w) => w.variable.name.value === v.variable.name.value) !== i);
		if (dupVar !== undefined) return `the GraphQL document defines the variable ${dupVar.variable.name.value} twice`;
		for (const v of varDefs) {
			if (!Object.hasOwn(vars, v.variable.name.value) && v.defaultValue !== undefined) vars[v.variable.name.value] = valueOf(v.defaultValue, Object.create(null));
		}
		for (const field of rootFields(op.selectionSet, fragments, new Set())) {
			if (field.name === "__typename") continue;
			if (!allowed.has(field.name)) return `the mutation ${field.name} is not on the allow-list`;
			const args = argumentsOf(field.arguments, vars);
			const input = args["input"];
			const event = typeof input === "object" && input !== null && Object.hasOwn(input, "event") ? (input as Record<string, unknown>)["event"] : args["event"];
			const reason = eventRefusal(allowed.get(field.name), event, `${field.name}'s event ${String(event)}`);
			if (reason !== null) return reason;
		}
	}
	return null;
}

function rootFields(set: SelectionSetNode, fragments: ReadonlyMap<string, SelectionSetNode>, seen: Set<string>): { name: string; arguments: readonly ArgumentNode[] }[] {
	return set.selections.flatMap((s) => {
		if (s.kind === "Field") return [{ name: s.name.value, arguments: s.arguments ?? [] }];
		if (s.kind === "InlineFragment") return rootFields(s.selectionSet, fragments, seen);
		const spread = fragments.get(s.name.value);
		if (spread === undefined || seen.has(s.name.value)) return [];
		seen.add(s.name.value);
		return rootFields(spread, fragments, seen);
	});
}

/** Throws on a name given twice, whose value GitHub may read from either. */
function argumentsOf(args: readonly { name: { value: string }; value: ValueNode }[], vars: Record<string, unknown>): Record<string, unknown> {
	const twice = args.find((a, i) => args.findIndex((b) => b.name.value === a.name.value) !== i);
	if (twice !== undefined) throw new Error(`names ${twice.name.value} twice`);
	return Object.fromEntries(args.map((a) => [a.name.value, valueOf(a.value, vars)]));
}

function valueOf(node: ValueNode, vars: Record<string, unknown>): unknown {
	switch (node.kind) {
		case "Variable":
			return Object.hasOwn(vars, node.name.value) ? vars[node.name.value] : undefined;
		case "ObjectValue":
			return argumentsOf(node.fields, vars);
		case "ListValue":
			return node.values.map((v) => valueOf(v, vars));
		case "NullValue":
			return null;
		case "IntValue":
		case "FloatValue":
			return Number(node.value);
		default:
			return node.value;
	}
}

async function githubRefusal(method: string, path: string, request: GuardRequest, guard: GithubGuard): Promise<string | null> {
	if (gitLfs.test(path)) return guard.readOnly === true ? await lfsDownloadRefusal(method, path, request) : "Git LFS, which the guard does not pass, so a repository's LFS objects neither download nor upload";
	const row = github.find((r) => r.method === method && r.route.test(path));
	if (row === undefined) return `${method} ${path} on github.com is not git over HTTPS or a download on the allow-list`;
	if (row.check === "push" && guard.readOnly === true) return "a push, and a template build only reads GitHub";
	if (row.check === "service") return /^git-(upload|receive)-pack$/.test(request.url.searchParams.get("service") ?? "") ? null : "a ref list for no git service";
	if (row.check !== "push") return null;
	if (guard.defaultBranch === null) return "this pylon booted before Nexus told the guard its project's default branch, so it cannot tell a push to it from another. Start a new thread";
	const commands = await pushCommands(request);
	if (commands === null) return "the push's command list cannot be read";
	const same = (ref: string) => ref.normalize("NFC").toLowerCase();
	const branch = same(`refs/heads/${guard.defaultBranch}`);
	if (commands.some(({ ref }) => same(ref) === branch)) return `a push to the default branch ${guard.defaultBranch}`;
	const deleted = commands.find((c) => c.deletes);
	return deleted === undefined ? null : `a push that deletes ${deleted.ref}`;
}

function readJsonBody(request: GuardRequest, allowEmpty: true): Promise<Record<string, unknown> | undefined | string>;
function readJsonBody(request: GuardRequest, allowEmpty: false): Promise<Record<string, unknown> | string>;
async function readJsonBody(request: GuardRequest, allowEmpty: boolean): Promise<Record<string, unknown> | undefined | string> {
	const bytes = await decodedBody(request);
	if (bytes === null) return "the body's encoding cannot be read";
	// Every charset the header names, inside a quoted parameter too, so no reading of it can find another one.
	const charset = [...(request.headers.get("content-type") ?? "").matchAll(/charset\s*=\s*"?([^";\s]*)/gi)].map((m) => m[1]!.toLowerCase()).find((c) => c !== "utf-8" && c !== "utf8");
	if (charset !== undefined) return `a body in the charset ${charset}`;
	let text: string;
	try {
		text = utf8.decode(bytes);
	} catch {
		return "the body is not UTF-8";
	}
	return allowEmpty && bytes.length === 0 ? undefined : jsonObject(text);
}

/** A template build's Git LFS: only the batch request of a download, which names the objects a checkout fetches. */
async function lfsDownloadRefusal(method: string, path: string, request: GuardRequest): Promise<string | null> {
	if (method !== "POST" || !gitLfsBatch.test(path)) return `Git LFS ${method} ${path}, and a template build passes only the batch request of a download`;
	const body = await readJsonBody(request, false);
	if (typeof body === "string") return body;
	return body["operation"] === "download" ? null : `a Git LFS ${String(body["operation"])}, and a template build only downloads`;
}

type Pushed = { ref: string; deletes: boolean };

/**
 * The refs a git-receive-pack request updates: its pkt-line commands, `<old> <new> <ref>`, the first one followed by
 * NUL and the capabilities, up to the flush packet before the pack. Shallow lines may come first. A ref name is UTF-8,
 * as git writes it. Null for anything else, a signed push's certificate and a name that is not UTF-8 included.
 */
export function pushedRefs(body: Buffer): Pushed[] | null {
	return commandReader()(body) ?? null;
}

/**
 * Reads a push's commands as their bytes arrive: the refs once the flush packet has come, null for anything
 * `pushedRefs` refuses, and undefined while it needs more. Only a line not yet whole is kept between calls.
 */
function commandReader(): (bytes: Buffer) => Pushed[] | null | undefined {
	const refs: Pushed[] = [];
	let pending: Buffer = Buffer.alloc(0);
	return (bytes) => {
		const body = pending.length === 0 ? bytes : Buffer.concat([pending, bytes]);
		let i = 0;
		while (i + 4 <= body.length) {
			const head = body.subarray(i, i + 4).toString("latin1");
			if (!/^[0-9a-f]{4}$/i.test(head)) return null;
			const length = parseInt(head, 16);
			if (length === 0) return refs;
			if (length < 5) return null;
			if (i + length > body.length) break;
			let line: string;
			try {
				line = utf8.decode(body.subarray(i + 4, i + length)).split("\0")[0]!.replace(/\n$/, "");
			} catch {
				return null;
			}
			i += length;
			if (/^shallow [0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(line)) continue;
			const command = /^([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) (refs\/\S+)$/.exec(line);
			if (command === null) return null;
			refs.push({ ref: command[3]!, deletes: /^0+$/.test(command[2]!) });
		}
		pending = body.subarray(i);
		return undefined;
	};
}

/**
 * The most of a compressed push the guard inflates looking for the flush packet. The commands come before the pack,
 * and one per ref is about a hundred bytes, so this is tens of thousands of refs. A push whose commands run past it is
 * refused, as one past `maxDecodedBodyBytes` always was.
 */
const maxPushCommandBytes = 4 * 1024 * 1024;
const pushInflaters = new Map<string, () => Transform>([
	["gzip", createGunzip],
	["x-gzip", createGunzip],
	["deflate", createInflate],
	["br", createBrotliDecompress],
]);

/**
 * The refs a push updates, as `pushedRefs` reads them, from a body in any encoding the guard reads. A compressed one
 * is inflated only until its flush packet, so the pack after it, which can be many MiB, is never inflated.
 */
async function pushCommands(request: GuardRequest): Promise<Pushed[] | null> {
	const encoding = encodingOf(request);
	if (encoding === "identity" || encoding === "") return pushedRefs(await request.body());
	const inflater = pushInflaters.get(encoding)?.();
	if (inflater === undefined) return null;
	const body = await request.body();
	const read = commandReader();
	let inflated = 0;
	let settled = false;
	return await new Promise((resolve) => {
		const settle = (refs: Pushed[] | null) => {
			if (settled) return;
			settled = true;
			inflater.destroy();
			resolve(refs);
		};
		inflater.on("data", (chunk: Buffer) => {
			inflated += chunk.length;
			const refs = read(chunk);
			if (refs !== undefined) settle(refs);
			else if (inflated > maxPushCommandBytes) settle(null);
		});
		inflater.on("error", () => settle(null));
		// The body ended before its flush packet.
		inflater.on("end", () => settle(null));
		inflater.end(body);
	});
}
