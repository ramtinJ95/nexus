import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { BootSpec } from "./contracts.ts";
import { existsError } from "./storage.ts";

/** Payload written to a warm daemon's stdin when it is adopted for an instance launch. */
export interface AdoptPayload {
	dir: string;
	spec: BootSpec;
	env: Record<string, string>;
}

/** Env vars passed through to controller daemons (same allowlist as direct launch in client.ts). */
export const daemonEnvKeys = [
	"PATH",
	"HOME",
	"XDG_CACHE_HOME",
	"GONDOLIN_DEBUG",
	"GONDOLIN_VMM",
	"GONDOLIN_KRUN_RUNNER",
	"NEXUS_VMM",
	"NODE_COMPILE_CACHE",
] as const;

export function baseDaemonEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const env: Record<string, string> = {};
	for (const key of daemonEnvKeys) {
		const value = source[key];
		if (value) env[key] = value;
	}
	return env;
}

export interface WarmDaemonPoolOptions {
	/** Number of idle warm daemons to keep ready (default 1). */
	size: number;
	/** Path to daemon entrypoint (defaults to sibling ./daemon.ts). */
	daemonPath?: string;
	/** Max time to wait for a warm daemon to print READY (default 15_000 ms). */
	readyTimeoutMs?: number;
	/** Idle self-exit timeout passed to warm daemons via env (default 15 min). */
	idleMs?: number;
}

export interface WarmDaemonPool {
	/**
	 * Pops a ready warm daemon, hands it the adoption payload on stdin, triggers async replenishment, and
	 * returns the ChildProcess (which the caller owns from now on). Returns null when no warm daemon is ready.
	 */
	take(payload: AdoptPayload): ChildProcess | null;
	/** Ensures warm daemons are starting up toward the configured pool size. */
	warm(): void;
	/** Closes all un-adopted warm daemons and stops replenishing. */
	close(): void;
	/** Current count of ready and starting warm daemons. */
	stats(): { ready: number; starting: number };
}

interface StartingSlot {
	child: ChildProcess;
	cancel: () => void;
}

interface ReadySlot {
	child: ChildProcess;
	detach: () => void;
}

/**
 * Maintains pre-warmed detached `daemon.ts` Node processes (started with `--standby` before any VM boots) with
 * `@earendil-works/gondolin` already imported, cutting ~220-450 ms of per-pylon controller startup to ~0 ms while
 * keeping 1-process-per-pylon isolation. Any un-adopted warm daemon exits immediately on stdin EOF when the parent
 * exits or closes the pool. (Distinct from `standby-pool.ts`, which holds pre-booted air-gapped QEMU standby VMs.)
 */
export function createWarmDaemonPool(options: WarmDaemonPoolOptions): WarmDaemonPool {
	const targetSize = Math.max(0, Math.floor(options.size));
	const daemonPath = options.daemonPath ?? fileURLToPath(new URL("./daemon.ts", import.meta.url));
	const readyTimeoutMs = options.readyTimeoutMs ?? 15_000;
	const idleMs = options.idleMs ?? 15 * 60_000;

	const starting = new Set<StartingSlot>();
	const ready: ReadySlot[] = [];
	let closed = false;
	let consecutiveFailures = 0;
	let retryTimer: ReturnType<typeof setTimeout> | undefined;

	const scheduleWarm = () => {
		if (closed || targetSize === 0) return;
		if (ready.length + starting.size >= targetSize) return;
		if (consecutiveFailures === 0) {
			warm();
			return;
		}
		if (retryTimer !== undefined) return;
		const backoffMs = Math.min(30_000, 500 * 2 ** Math.min(consecutiveFailures - 1, 6));
		retryTimer = setTimeout(() => {
			retryTimer = undefined;
			warm();
		}, backoffMs);
		retryTimer.unref();
	};

	const terminateUnused = (child: ChildProcess) => {
		try {
			child.stdin?.end();
		} catch (err) {
			if (!existsError(err, "EPIPE") && !existsError(err, "ERR_STREAM_DESTROYED")) {
				console.error("warm daemon stdin end failed:", err);
			}
		}
		if (child.exitCode === null && child.signalCode === null) {
			try {
				child.kill("SIGTERM");
			} catch (err) {
				if (!existsError(err, "ESRCH")) {
					console.error("warm daemon SIGTERM failed:", err);
				}
			}
		}
	};

	const spawnWarmDaemon = () => {
		if (closed || !existsSync(daemonPath)) return;
		const env: Record<string, string> = {
			...baseDaemonEnv(),
			NEXUS_DAEMON_STANDBY_IDLE_MS: String(idleMs),
		};
		// fd 0 = adopt stdin pipe, fd 1/2 = /dev/null (never piped to probe!), fd 3 = one-line READY handshake pipe.
		const child = spawn(process.execPath, [daemonPath, "--standby"], {
			detached: true,
			stdio: ["pipe", "ignore", "ignore", "pipe"],
			env,
		});
		child.unref();
		(child.stdin as { unref?: () => void } | null)?.unref?.();
		const readyPipe = child.stdio[3] as Readable | null;
		(readyPipe as { unref?: () => void } | null)?.unref?.();

		let settled = false;
		let buffer = "";

		const fail = () => {
			if (settled) return;
			settled = true;
			cleanupStart();
			terminateUnused(child);
			consecutiveFailures += 1;
			scheduleWarm();
		};

		const onError = () => fail();
		const onExit = () => fail();
		const timer = setTimeout(fail, readyTimeoutMs);
		timer.unref();

		const onData = (chunk: Buffer | string) => {
			buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
			if (!buffer.includes("READY\n")) return;
			if (settled) return;
			settled = true;
			cleanupStart();
			readyPipe?.destroy();
			if (closed) {
				terminateUnused(child);
				return;
			}
			consecutiveFailures = 0;
			const onReadyExit = () => {
				const idx = ready.indexOf(readySlot);
				if (idx !== -1) ready.splice(idx, 1);
				scheduleWarm();
			};
			const readySlot: ReadySlot = {
				child,
				detach: () => {
					child.off("exit", onReadyExit);
					child.off("error", onReadyExit);
				},
			};
			child.once("exit", onReadyExit);
			child.once("error", onReadyExit);
			ready.push(readySlot);
		};

		const cleanupStart = () => {
			clearTimeout(timer);
			starting.delete(slot);
			child.off("error", onError);
			child.off("exit", onExit);
			readyPipe?.off("data", onData);
			readyPipe?.off("error", onError);
			readyPipe?.off("end", onExit);
		};

		const slot: StartingSlot = {
			child,
			cancel: () => {
				if (settled) return;
				settled = true;
				cleanupStart();
				readyPipe?.destroy();
				terminateUnused(child);
			},
		};
		starting.add(slot);
		child.once("error", onError);
		child.once("exit", onExit);
		if (readyPipe === null) {
			fail();
			return;
		}
		readyPipe.on("data", onData);
		readyPipe.once("error", onError);
		readyPipe.once("end", onExit);
	};

	const warm = () => {
		if (closed || targetSize === 0) return;
		while (ready.length + starting.size < targetSize) {
			spawnWarmDaemon();
			if (!existsSync(daemonPath)) break;
		}
	};

	return {
		warm,
		take(payload) {
			if (closed) return null;
			while (ready.length > 0) {
				const slot = ready.shift()!;
				slot.detach();
				const { child } = slot;
				if (child.exitCode !== null || child.signalCode !== null || child.stdin === null || child.stdin.destroyed || !child.stdin.writable) {
					terminateUnused(child);
					continue;
				}
				child.stdin.end(`${JSON.stringify(payload)}\n`);
				scheduleWarm();
				return child;
			}
			scheduleWarm();
			return null;
		},
		close() {
			closed = true;
			if (retryTimer !== undefined) {
				clearTimeout(retryTimer);
				retryTimer = undefined;
			}
			for (const slot of [...starting]) slot.cancel();
			for (const slot of ready.splice(0)) {
				slot.detach();
				terminateUnused(slot.child);
			}
		},
		stats() {
			return { ready: ready.length, starting: starting.size };
		},
	};
}
