import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { maxServiceLogLines } from "../guest-contract.ts";
import { maxPreviewTitleLength, type ServiceFact } from "../protocol/observations.ts";
import { controlChars } from "../util/control-chars.ts";
import { previewText, serviceDecl, serviceName } from "../services-file.ts";
import { pollUntil } from "../util/poll-until.ts";
import { kinds } from "./instance-layout.ts";

const nameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
const guestPath = z
	.string()
	.startsWith("/")
	.refine((s) => !s.includes("\0"));
const cwd = z.string().refine((s) => !s.includes("\0"));
const userName = z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/);
export const guestCommandSchema = z.strictObject({
	user: userName.optional(),
	script: z.string().min(1),
	cwd: cwd.optional(),
});
export const guestStepSchema = z.union([z.string().min(1), guestCommandSchema]);
const serviceSchema = serviceDecl.extend({
	cwd: serviceDecl.shape.cwd.default("."),
	env: serviceDecl.shape.env.default({}),
	preview: serviceDecl.shape.preview.default(false),
	previews: serviceDecl.shape.previews.default([]),
	timeoutMs: serviceDecl.shape.timeoutMs.default(30000),
});
export const configSchema = z
	.strictObject({
		version: z.literal(1).default(1),
		diskGiB: z.number().int().min(2).default(60),
		image: z.string().min(1).optional(),
		workspace: guestPath.default("/workspace"),
		setup: z.array(guestStepSchema).default([]),
		/** A failed setup is not recorded on the disk, so every boot of it runs setup again until one succeeds. For a setup that is safe to rerun. */
		retrySetup: z.boolean().default(false),
		resume: z.array(guestStepSchema).default([]),
		services: z.record(serviceName, serviceSchema).default({}),
	})
	.refine(
		(c) =>
			new Set(
				Object.values(c.services).flatMap((s) => (s.port ? [s.port] : [])),
			).size === Object.values(c.services).filter((s) => s.port).length,
		"Service ports must be unique",
	);
export type SandboxConfig = z.infer<typeof configSchema>;
export type Service = z.infer<typeof serviceSchema>;
const text1MiB = z
	.string()
	.max(1048576)
	.refine((s) => Buffer.byteLength(s) <= 1048576, "Text exceeds 1 MiB");
export const guestFileSchema = z.strictObject({
	path: guestPath,
	owner: userName,
	mode: z.number().int().min(0).max(0o7777),
	content: text1MiB,
});
export type GuestFile = z.infer<typeof guestFileSchema>;
const hostPattern = z.string().min(1);
/**
 * What one boot applies, given to every create, prepare and start. It holds secret values, so it is never
 * stored: the client hands it to the controller on its stdin, and the controller keeps it in memory.
 */
export const bootSchema = z.strictObject({
	resources: z.strictObject({
		cpus: z.number().int().positive(),
		memoryGiB: z.number().positive(),
		/** Loads the KVM modules at boot, so the guest can run VMs of its own. The boot fails when no /dev/kvm results. */
		nestedVirtualization: z.literal(true).optional(),
	}),
	allowedHosts: z.array(hostPattern),
	/** Keyed by the guest env name. */
	secrets: z.record(
		z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
		z.strictObject({ hosts: z.array(hostPattern).min(1), value: z.string().min(1) }),
	),
	/** Git over SSH, terminated on the host. Only fetch and push of these repositories are let through. */
	ssh: z
		.strictObject({
			privateKey: z.string().min(1),
			knownHostsFile: z.string().startsWith("/"),
			remotes: z
				.array(
					z.strictObject({
						host: z.string().regex(/^[a-z0-9.-]+$/),
						port: z.number().int().min(1).max(65535),
						username: userName,
						/** The path as git sends it to the server, which is how the URL spells it. */
						repo: z.string().min(1),
					}),
				)
				.min(1),
		})
		.nullable(),
	/** Written before the hooks, on every boot. */
	files: z.array(guestFileSchema),
	/** Run on every boot, before setup or resume starts. Each waits to completion. A failure is logged, not fatal. */
	beforeSetupHooks: z.array(guestStepSchema),
	/** Run on every boot: beside a retryable setup (template checkout), or after beforeSetupHooks otherwise. */
	besideSetupHooks: z.array(guestStepSchema),
	/** Structured setup steps for this boot, overriding persisted string config.setup while keeping record.json rollback-compatible. */
	setup: z.array(guestStepSchema).optional(),
	/** Structured resume steps for this boot, overriding persisted string config.resume while keeping record.json rollback-compatible. */
	resume: z.array(guestStepSchema).optional(),
	/** Each service's PUBLIC_URL, the https address the probe publishes it at. A service without one has no PUBLIC_URL. */
	publicUrls: z.record(serviceName, z.url({ protocol: /^https$/ })),
	/** The probe's socket, which the guest's requests to http://nexus.pylon are forwarded to (host-bridge.ts). Null for a template build, which no pylon owns. */
	hostBridge: z.string().startsWith("/").nullable(),
	/** A shared install's owner boot, and its template build with `readOnly` (github-guard.ts). A null branch refuses every push. */
	githubGuard: z.strictObject({ defaultBranch: z.string().min(1).nullable(), readOnly: z.literal(true).exactOptional() }).optional(),
});
export type BootSpec = z.infer<typeof bootSchema>;
export const commandOutcomeSchema = z.discriminatedUnion("state", [
	z.strictObject({ state: z.literal("exited"), exitCode: z.number().int() }),
	z.strictObject({ state: z.literal("timed-out") }),
]);
const identity = { name: nameSchema };
const labels = z.record(z.string(), z.string()).default({});
const waitMs = z.number().int().min(0).max(60000).default(10000);
export const actionSchema = z.discriminatedUnion("action", [
	z.strictObject({
		action: z.literal("list"),
		kind: z.enum(kinds).default("instances"),
	}),
	z.strictObject({
		action: z.literal("prepare"),
		...identity,
		config: configSchema,
		boot: bootSchema,
		labels,
	}),
	z.strictObject({
		action: z.literal("create"),
		...identity,
		config: configSchema,
		/** A prepared template's disk, copied in as the instance's disk. Its first boot then runs setup on it, and resume. */
		disk: guestPath.optional(),
		boot: bootSchema,
		labels,
	}),
	z.strictObject({ action: z.literal("start"), ...identity, boot: bootSchema }),
	z.strictObject({ action: z.enum(["stop", "inspect"]), ...identity }),
	/** A failed boot's stop, which may end the controller's process group. The client runs it, never the controller. */
	z.strictObject({ action: z.literal("retry-stop"), ...identity }),
	/** Finishes the retry stop a crash or failure cut short, if one is journaled, so no caller reuses or relaunches its controller. The client runs it. */
	z.strictObject({ action: z.literal("finish-retry-stop"), ...identity }),
	/** The status the instance's controller last recorded, read without asking it. The client answers it, never the controller. */
	z.strictObject({ action: z.literal("recorded"), ...identity }),
	z.strictObject({
		action: z.literal("shell"),
		...identity,
		user: z
			.string()
			.regex(/^[a-z_][a-z0-9_-]{0,31}$/)
			.default("root"),
	}),
	z.strictObject({
		action: z.literal("destroy"),
		...identity,
		kind: z.enum(kinds).default("instances"),
		confirm: nameSchema,
	}),
	z.strictObject({
		action: z.literal("exec"),
		...identity,
		cmd: z.string().min(1),
		user: userName.optional(),
		cwd: cwd.optional(),
		timeoutMs: waitMs,
	}),
	/** Bounded direct sandboxd exec as `user` with timeout watchdog (for fast read-only probe fact reads). */
	z.strictObject({
		action: z.literal("direct-exec"),
		...identity,
		argv: z.array(z.string()).min(1),
		timeoutMs: waitMs,
	}),
	z.strictObject({
		action: z.literal("exec-status"),
		...identity,
		pid: z.string().uuid(),
		timeoutMs: waitMs,
	}),
	z.strictObject({
		action: z.literal("exec-kill"),
		...identity,
		pid: z.string().uuid(),
	}),
	z.strictObject({
		action: z.literal("write-files"),
		...identity,
		files: z.array(guestFileSchema).max(64),
	}),
	z.strictObject({
		action: z.literal("services"),
		...identity,
		op: z.enum(["ensure", "status", "restart", "stop"]),
		service: serviceName.optional(),
	}),
	z.strictObject({
		action: z.literal("service-start"),
		...identity,
		service: serviceName,
		...serviceSchema.shape,
	}),
	z.strictObject({
		action: z.literal("public-urls"),
		...identity,
		urls: bootSchema.shape.publicUrls,
	}),
	z.strictObject({
		action: z.literal("preview"),
		...identity,
		port: z.number().int().min(1).max(65535),
		title: previewText.min(1).max(maxPreviewTitleLength).refine((s) => !controlChars.test(s), "must not contain control characters").optional(),
	}),
	z.strictObject({
		action: z.literal("unpreview"),
		...identity,
		port: z.number().int().min(1).max(65535),
	}),
	z.strictObject({
		action: z.literal("logs"),
		...identity,
		service: serviceName.optional(),
		lines: z.number().int().min(1).max(maxServiceLogLines).default(100),
	}),
	/** A new value for a secret this boot granted, swapped in on the running VM. It is never stored or logged. */
	z.strictObject({
		action: z.literal("update-secret"),
		...identity,
		secret: bootSchema.shape.secrets.keyType,
		value: z.string().min(1),
	}),
	/** Atomically specializes a warm-standby VM for a newly created pylon instance. */
	z.strictObject({
		action: z.literal("claim"),
		...identity,
		newName: nameSchema,
		fromDir: z.string().min(1),
		dir: z.string().min(1),
		config: configSchema,
		boot: bootSchema,
		labels,
	}),
]);
export type Action = z.infer<typeof actionSchema>;
export const recordSchema = z.strictObject({
	version: z.literal(1),
	name: nameSchema,
	config: configSchema,
	createdAt: z.string(),
	labels,
	/** Scratch directory basename under `<stateRoot>/tmp/`, set when claimed from a standby slot so sweepScratch tracks ownership. */
	scratch: z.string().regex(/^[0-9a-f]{12}$/).optional(),
	/** Backing checkpoint disk path inside the standby scratch dir, which never moves across standby->instance rename. */
	baseDisk: z.string().startsWith("/").optional(),
});
export type SandboxRecord = z.infer<typeof recordSchema>;
/**
 * The message of a setup that exited `exitCode`. The status carries the exit status only in it, so a probe rolled back
 * to before it reads the status of a controller that outlived it.
 */
export const setupExited = (exitCode: number | undefined) => `Setup exited ${exitCode}. Read controller logs. No prepared template was published`;
export const setupExitCode = (message: string): number | undefined => {
	const exited = /^Setup exited (\d+)\./.exec(message);
	return exited === null ? undefined : Number(exited[1]);
};
export const statusSchema = z.strictObject({
	name: nameSchema,
	state: z.enum([
		"starting",
		"standby",
		"running",
		"stopping",
		"stopped",
		"prepared",
		"failed",
		"interrupted",
		"unavailable",
	]),
	resources: z.unknown().optional(),
	diskGiB: z.number().optional(),
	previews: z.record(z.string(), z.string()).optional(),
	persistence: z.literal("disk-only").optional(),
	bootedAt: z.string().optional(),
	startupError: z.string().optional(),
	/** What startupError joins, step by step: the setup that ran on this boot or that its disk recorded, then the services. */
	startupFailures: z
		.array(z.strictObject({ kind: z.enum(["setup", "services"]), message: z.string() }))
		.optional(),
	/** Whether the disk held this instance's finished setup when it booted. Absent from controllers that predate it. */
	setupRecorded: z.boolean().optional(),
	resumePid: z
		.union([z.string().uuid(), z.number().int().positive()])
		.optional(),
	recovery: z.string().optional(),
	/** Set while the guest's last guest commands, at least 3 in a row, got no answer. Absent from controllers that predate it. */
	notAnswering: z.strictObject({ since: z.string(), timeouts: z.number().int() }).optional(),
});
export const replySchema = z.discriminatedUnion("ok", [
	z.object({ ok: z.literal(true), result: z.unknown() }),
	z.object({ ok: z.literal(false), error: z.string() }),
]);
/** What inspect answers for one instance or template build, and list for each. The fields Nexus does not read pass through. */
export const inspectionSchema = z.looseObject({ name: z.string(), labels, status: statusSchema });
export type Inspection = z.infer<typeof inspectionSchema>;
const execReply = z.object({
	pid: z.string(),
	running: z.boolean(),
	output: z.string(),
	exitCode: z.number().int().optional(),
	truncated: z.boolean().optional(),
});
const serviceFacts = z.array(z.strictObject({
	name: z.string(),
	state: z.enum(["starting", "ready", "failed", "stopped"]),
	port: z.number().int(),
	declared: z.boolean(),
	wantsPreview: z.boolean(),
	unrouted: z.string().exactOptional(),
	title: z.string().exactOptional(),
	description: z.string().exactOptional(),
})) satisfies z.ZodType<ServiceFact[]>;
const ignored = z.unknown();
/**
 * Each action's reply, which `run` parses, and whether the controller runs it beside its lifecycle queue: one that
 * waits on a process, only reads, or touches only the host, so that it never waits behind the queue. The client answers
 * list, retry-stop, finish-retry-stop and recorded itself and never sends them, so no controller runs them.
 */
export const actions = {
	list: { reply: z.array(inspectionSchema), beside: false },
	prepare: { reply: ignored, beside: false },
	create: { reply: ignored, beside: false },
	start: { reply: ignored, beside: false },
	stop: { reply: ignored, beside: false },
	"retry-stop": { reply: ignored, beside: false },
	"finish-retry-stop": { reply: ignored, beside: false },
	recorded: { reply: z.object({ status: statusSchema }), beside: false },
	inspect: { reply: inspectionSchema, beside: true },
	/** The guest's sshd on a loopback port, and the key it lets in. */
	shell: { reply: z.looseObject({ access: z.strictObject({ user: z.string(), port: z.number().int(), identityFile: z.string() }) }), beside: false },
	destroy: { reply: ignored, beside: false },
	exec: { reply: execReply, beside: true },
	"direct-exec": { reply: z.object({ exitCode: z.number().int().nullable(), output: z.string(), truncated: z.boolean() }), beside: true },
	"exec-status": { reply: execReply, beside: true },
	"exec-kill": { reply: ignored, beside: true },
	"write-files": { reply: ignored, beside: true },
	services: { reply: serviceFacts, beside: false },
	"service-start": { reply: serviceFacts, beside: false },
	"public-urls": { reply: ignored, beside: false },
	preview: { reply: z.object({ service: z.string() }), beside: false },
	unpreview: { reply: z.object({ refused: z.string().nullable() }), beside: false },
	claim: { reply: inspectionSchema, beside: false },
	logs: { reply: z.looseObject({ output: z.string() }), beside: true },
	"update-secret": { reply: ignored, beside: true },
} as const satisfies Record<Action["action"], { reply: z.ZodType; beside: boolean }>;
type Frozen<T> = T extends readonly (infer U)[] ? readonly Frozen<U>[] : T extends object ? { readonly [K in keyof T]: Frozen<T[K]> } : T;
/** An action as `run` takes it, before its defaults. `run` never changes it, so readonly arrays pass. */
export type ActionInput = Frozen<z.input<typeof actionSchema>>;
export type Reply<A extends Action["action"]> = z.infer<(typeof actions)[A]["reply"]>;
/**
 * The shapes of Gondolin's placeholders for a secret, which the guest sees in place of its value (network.ts), in each
 * of its modes: `shared`, its default, a marker the boot's secrets share followed by the secret's name, and `unique`.
 */
export const secretPlaceholderShapes = {
	shared: /\b[0-9a-f]{48}(?=\.[a-z0-9_-]+)/,
	unique: /(GONDOLIN_SECRET_)[0-9a-f]{16,}/,
};
/** The label naming the image an instance or template build was created from. */
export const imageLabel = "nexus.image";
/** The waits between a settle's reads: short at first, as most states leave soon, then every half second. */
const settlePollMs = [25, 50, 100, 200, 500];
/**
 * Reads until there is nothing to read or its state leaves `states`. Never cuts a controller short: the deadline only
 * ends the wait.
 */
export async function settled(
	read: () => Promise<Inspection | null>,
	states: readonly Inspection["status"]["state"][],
	signal: AbortSignal,
	sleep: (ms: number, signal: AbortSignal) => Promise<void> = (ms, signal) => delay(ms, undefined, { signal }),
): Promise<Inspection | null> {
	let poll = 0;
	const result = await pollUntil<{ found: Inspection | null }>(
		async () => {
			const found = await read();
			return found === null || !states.includes(found.status.state) ? { found } : null;
		},
		{
			timeoutMs: Number.POSITIVE_INFINITY,
			intervalMs: settlePollMs.at(-1)!,
			signal,
			sleep: (_ms, sig) => sleep(settlePollMs[Math.min(poll++, settlePollMs.length - 1)]!, sig!),
		},
	);
	return result?.found ?? null;
}
