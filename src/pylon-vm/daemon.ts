import { once } from "node:events";
import { closeSync, openSync, writeSync } from "node:fs";
import { chmod, rename, rm } from "node:fs/promises";
import http from "node:http";
import { text } from "node:stream/consumers";
import { z } from "zod";
import { instanceFiles, scratchDirectory, stateRootOf } from "./instance-layout.ts";
import { type Action, actions, actionSchema, type BootSpec, bootSchema, type SandboxRecord } from "./contracts.ts";
import { NotRunning, readIntent, SandboxRuntime } from "./runtime.ts";
import { serialQueue } from "../util/single-flight.ts";
import { publishIdentity, readIdentity } from "./identity.ts";
import { controllerLogLimit, rotateLog } from "./log-rotation.ts";
import { stampLines } from "./controller-log.ts";
import { agentError, existsError, readRecord } from "./storage.ts";
import { parse } from "../foundation/parse.ts";
import { BodyTooLarge, readBody } from "../node-base/request-body.ts";
import { saveJson } from "../node-base/json-file.ts";

const adoptSchema = z.strictObject({
	dir: z.string().min(1),
	spec: bootSchema,
	env: z.record(z.string(), z.string()).default({}),
});

/** Redirects stdout and stderr to append directly to `logPath` (atomic O_APPEND, compatible with rotateLog). */
function redirectOutputToLog(logPath: string): void {
	const logFd = openSync(logPath, "a", 0o600);
	const writeToLog = ((
		chunk: string | Uint8Array,
		encoding?: BufferEncoding | ((error?: Error | null) => void),
		callback?: (error?: Error | null) => void,
	) => {
		const bytes = typeof chunk === "string" ? Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8") : chunk;
		const done = typeof encoding === "function" ? encoding : callback;
		try {
			writeSync(logFd, bytes);
			done?.(null);
		} catch (error) {
			done?.(error as Error);
		}
		return true;
	}) as typeof process.stdout.write;
	process.stdout.write = writeToLog;
	process.stderr.write = writeToLog;
}

async function runInstance(initialDir: string, spec: BootSpec): Promise<void> {
	let currentDir = initialDir;
	let currentRecord: SandboxRecord = await readRecord(currentDir);
	// The log is opened for appending, so it holds every controller this instance had, and this line tells them apart.
	console.error(`controller ${process.pid} started for ${currentRecord.name}`);
	await publishIdentity(instanceFiles(currentDir).pid);
	// Its own scratch directory, made by the launch of `initialDir`, whatever TMPDIR it inherited: this is the directory it removes.
	const scratchDir = scratchDirectory(stateRootOf(initialDir), initialDir);
	process.env.TMPDIR = scratchDir;
	// The scratch directory goes first: once controller.pid is gone, a launch may make both again for its own controller,
	// so this runs once however many paths end the controller.
	let retiring: Promise<void> | undefined;
	const retire = () =>
		(retiring ??= (async () => {
			await rm(scratchDir, { recursive: true, force: true });
			await rm(instanceFiles(currentDir).pid, { force: true });
		})());
	setInterval(() => {
		const { log, serial } = instanceFiles(currentDir);
		for (const file of [log, serial]) void rotateLog(file, controllerLogLimit).catch((error: unknown) => console.error(error));
	}, 60_000).unref();
	const runtime = new SandboxRuntime(currentDir, currentRecord, spec);
	let prepare = false;
	try {
		const intent = await readIntent(currentDir);
		prepare = intent.prepare;
		await runtime.boot(intent.prepare, intent.standby === true);
	} catch (error) {
		process.exitCode = 1;
		try {
			await runtime.fail(error);
		} finally {
			await retire();
		}
		return;
	}
	if (prepare) {
		await retire();
		return;
	}
	const queue = serialQueue();
	const closeServer = async () => {
		server.close();
		await rm(instanceFiles(currentDir).socket, { force: true });
	};
	const refuse = (res: http.ServerResponse, error: unknown) => {
		const failure = agentError(error);
		res.end(
			JSON.stringify({
				ok: false,
				error:
					failure instanceof Error
						? failure.message
						: "Sandbox operation failed. Inspect its state and logs before retrying",
			}),
		);
	};
	const handle = async (action: Action, res: http.ServerResponse) => {
		try {
			if (!("name" in action) || action.name !== currentRecord.name)
				throw new Error("Sandbox name does not match this instance");
			let result: unknown;
			if (action.action === "claim") {
				const nextRecord: SandboxRecord = {
					version: 1,
					name: action.newName,
					config: action.config,
					createdAt: new Date().toISOString(),
					labels: action.labels,
					...(currentRecord.scratch ? { scratch: currentRecord.scratch } : {}),
					...(currentRecord.baseDisk ? { baseDisk: currentRecord.baseDisk } : {}),
				};
				// Prepare record, intent, and starting status in the hidden staging directory BEFORE renaming it into
				// instances/, so no concurrent list()/inspect can ever observe standby metadata or a missing image label.
				// Three files, each written atomically, so they go at once.
				await Promise.all([
					saveJson(instanceFiles(action.fromDir).record, nextRecord),
					saveJson(instanceFiles(action.fromDir).intent, { prepare: false }),
					saveJson(instanceFiles(action.fromDir).status, { name: action.newName, state: "starting", resources: action.boot.resources }),
				]);
				currentDir = action.dir;
				currentRecord = nextRecord;
				await rename(action.fromDir, action.dir);
				console.error(`controller ${process.pid} claimed standby as ${currentRecord.name}`);
				result = await runtime.claim(currentDir, currentRecord, action.boot);
			} else {
				result = await runtime.handle(action);
			}
			res.end(JSON.stringify({ ok: true, result }));
			if (action.action === "stop" || action.action === "destroy") await closeServer();
		} catch (error) {
			if (error instanceof NotRunning) console.error(`deferred: ${error.message}`);
			else console.error(error);
			if (runtime.retired) {
				await closeServer();
				await retire();
			}
			refuse(res, error);
		}
	};
	const server = http.createServer(async (req, res) => {
		let action: Action;
		try {
			action = parse(actionSchema, JSON.parse(await readBody(req, 8 << 20)), "action");
		} catch (error) {
			if (!(error instanceof BodyTooLarge)) console.error(error);
			return refuse(res, error);
		}
		if (actions[action.action].beside) void handle(action, res);
		else void queue.run(() => handle(action, res));
	});
	server.once("close", () => {
		void readIdentity(instanceFiles(currentDir).pid)
			.then(async (identity) => {
				if (identity?.pid === process.pid) await retire();
			})
			.catch((error: unknown) => console.error(error));
	});
	let ending = false;
	const shutdown = () => {
		if (ending) return;
		ending = true;
		runtime.beginShutdown();
		void queue
			.run(async () => {
				await runtime.stop();
				await closeServer();
			})
			.catch(async (error: unknown) => {
				try {
					await runtime.fail(error);
				} finally {
					server.close();
				}
			})
			.catch((error: unknown) => console.error(error));
	};
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
	const initialSocket = instanceFiles(currentDir).socket;
	server.listen(initialSocket);
	await once(server, "listening");
	// A failed accept leaves the server listening, and the VM lives in this process, so an exit would only break the pylon.
	server.on("error", (error) => console.error(error));
	try {
		await chmod(initialSocket, 0o600);
	} catch (error) {
		// Shutdown can remove the socket while startup is still setting its permissions.
		if (!ending || !existsError(error, "ENOENT")) throw error;
	}
}

async function main(): Promise<void> {
	const arg = process.argv[2];
	if (arg === "--standby") {
		const idleMs = Math.max(1_000, Number(process.env.NEXUS_DAEMON_STANDBY_IDLE_MS) || 15 * 60_000);
		const onStandbySignal = () => process.exit(0);
		process.once("SIGTERM", onStandbySignal);
		process.once("SIGINT", onStandbySignal);
		const idleTimer = setTimeout(() => process.exit(0), idleMs);
		// Signal readiness to the pool on fd 3 and sever fd 3 immediately so no extra pipe stays connected to the probe.
		writeSync(3, "READY\n");
		closeSync(3);
		const raw = await text(process.stdin);
		clearTimeout(idleTimer);
		process.off("SIGTERM", onStandbySignal);
		process.off("SIGINT", onStandbySignal);
		// Parent closed stdin without adopting (probe shutdown/restart or pool close): exit quietly.
		if (raw.trim() === "") return;
		const adopted = adoptSchema.parse(JSON.parse(raw));
		for (const [key, value] of Object.entries(adopted.env)) process.env[key] = value;
		redirectOutputToLog(instanceFiles(adopted.dir).log);
		stampLines(process.stdout);
		stampLines(process.stderr);
		await runInstance(adopted.dir, adopted.spec);
		return;
	}
	stampLines(process.stdout);
	stampLines(process.stderr);
	if (!arg) throw new Error("Instance directory required");
	// The launching client writes the boot spec, secrets included, to stdin and closes it.
	const spec = bootSchema.parse(JSON.parse(await text(process.stdin)));
	await runInstance(arg, spec);
}

await main().catch((error: unknown) => {
	console.error(error);
	process.exitCode = 1;
});
