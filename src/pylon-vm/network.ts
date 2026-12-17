import {
	createHttpHooks,
	getInfoFromSshExecRequest,
	type HttpHooks,
	type SecretManager,
	type SshExecPolicy,
	type VMOptions,
} from "@earendil-works/gondolin";
import type { BootSpec } from "./contracts.ts";
import { chatgptLogin } from "./chatgpt-login.ts";
import { githubGuardHook } from "./github-guard.ts";
import { hostBridgeHook } from "./host-bridge.ts";

type Remote = NonNullable<BootSpec["ssh"]>["remotes"][number];

export type NetworkBundle = Pick<VMOptions, "httpHooks" | "ssh"> & {
	placeholders: Record<string, string>;
	secretManager: SecretManager;
};

export interface MutableNetwork extends NetworkBundle {
	/**
	 * Atomically replaces the active HTTP allowlist, secret substitution map, secretManager, and hostBridge hook
	 * for a claimed standby VM. Returns the newly generated placeholders for `/etc/profile.d/nexus-secrets.sh`.
	 */
	swap(spec: BootSpec, instance: string): Record<string, string>;
}

/**
 * Wraps `networkOptions` in a dynamic `HttpHooks` delegate so a warm-standby VM can boot completely air-gapped
 * (`allowedHosts: []`, zero secrets) and atomically switch to a claimed thread's real network policy and secrets
 * without restarting QEMU. `onResponse` is intentionally omitted so Gondolin keeps zero-buffering streaming.
 */
export function mutableNetworkOptions(spec: BootSpec, instance: string): MutableNetwork {
	let active = networkOptions(spec, instance);
	const httpHooks: HttpHooks = {
		isRequestAllowed: (request) => active.httpHooks?.isRequestAllowed?.(request) ?? false,
		isIpAllowed: (info) => active.httpHooks?.isIpAllowed?.(info) ?? false,
		onRequest: (request) => active.httpHooks?.onRequest?.(request),
	};
	return {
		httpHooks,
		...(active.ssh === undefined ? {} : { ssh: active.ssh }),
		get placeholders() {
			return active.placeholders;
		},
		get secretManager() {
			return active.secretManager;
		},
		swap(nextSpec: BootSpec, nextInstance: string): Record<string, string> {
			active = networkOptions(nextSpec, nextInstance);
			return active.placeholders;
		},
	};
}

/**
 * Gondolin's network options for one boot, the secret placeholders the guest sees in place of values, and the
 * manager that changes a value on the running VM. The host substitutes a value only in requests to its own hosts,
 * so no value is ever provisioned into the guest. A granted host that reflects a request header in its response
 * still hands the value to the guest, so a secret should be granted only to hosts that never echo credentials back.
 */
export function networkOptions(
	spec: BootSpec,
	instance: string,
): Pick<VMOptions, "httpHooks" | "ssh"> & { placeholders: Record<string, string>; secretManager: SecretManager } {
	const login = chatgptLogin(spec.secrets);
	const hooks = [
		...(spec.hostBridge === null ? [] : [hostBridgeHook(spec.hostBridge, instance)]),
		...(spec.githubGuard === undefined ? [] : [githubGuardHook(spec.githubGuard)]),
		...(login.guard === null ? [] : [login.guard]),
	];
	const { httpHooks, env, secretManager: manager } = createHttpHooks({
		allowedHosts: spec.allowedHosts,
		secrets: login.secrets,
		...(hooks.length === 0 ? {} : { onRequest: hooks.length === 1 ? hooks[0] : firstAnswer(hooks) }),
	});
	const secretManager = login.managed(manager);
	if (spec.ssh === null) return { httpHooks, placeholders: env, secretManager };
	const { privateKey, knownHostsFile, remotes } = spec.ssh;
	return {
		httpHooks,
		placeholders: env,
		secretManager,
		ssh: {
			allowedHosts: [...new Set(remotes.map(target))],
			credentials: Object.fromEntries(
				remotes.map((r) => [target(r), { username: r.username, privateKey }]),
			),
			knownHostsFile,
			execPolicy: gitOnly(remotes),
		},
	};
}

/** Each hook in turn, until one answers or rewrites the request. Each hook leaves other hosts' requests alone. */
const firstAnswer = (hooks: readonly OnRequest[]): OnRequest => async (request) => {
	for (const hook of hooks) {
		const answer = await hook(request);
		if (answer !== undefined) return answer;
	}
	return undefined;
};
type OnRequest = NonNullable<HttpHooks["onRequest"]>;

const target = (r: Remote) => (r.port === 22 ? r.host : `${r.host}:${r.port}`);

/**
 * The two commands git sends for a remote, the program name and then the path exactly as the remote's URL
 * spells it, in single quotes. Gondolin forwards the command upstream unchanged, so nothing is normalized: a
 * program path or another spelling of the path could mean something else to the server. Gondolin's own
 * parser runs first and fails closed on anything a shell would expand, so git's quotes are the only quoting.
 */
const gitCommands = (r: Remote) =>
	["git-upload-pack", "git-receive-pack"].map((program) => `${program} '${r.repo}'`);

function gitOnly(remotes: readonly Remote[]): SshExecPolicy {
	const allowed = remotes.map((r) => `${target(r)}:${r.repo}`);
	return (request) => {
		const ok =
			getInfoFromSshExecRequest(request) !== null &&
			remotes.some(
				(r) =>
					r.host === request.hostname.toLowerCase() &&
					r.port === request.port &&
					gitCommands(r).includes(request.command),
			);
		return ok
			? { allow: true }
			: {
					allow: false,
					message: `SSH from this VM may only fetch from and push to ${allowed.join(", ")}`,
				};
	};
}
