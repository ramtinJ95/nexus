import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { imageLabel, type BootSpec, type Inspection, type SandboxConfig } from "./contracts.ts";
import { launchInDir, sendToDir } from "./client.ts";
import { shareDisk } from "./disk-file.ts";
import { alive, readIdentity } from "./identity.ts";
import { instanceFiles, scratchDirectory, stagingDirectory, stateFiles } from "./instance-layout.ts";
import { existsError, privateDirectory } from "./storage.ts";
import { saveJson } from "../node-base/json-file.ts";
import { signalGroup } from "../process-group.ts";
import { parseMeminfoKiB } from "../util/meminfo.ts";
import type { WarmDaemonPool } from "./warm-daemons.ts";

export interface StandbyKey {
	template: string;
	image: string;
	cpus: number;
	memoryGiB: number;
	diskGiB: number;
}

export interface StandbyTarget {
	name: string;
	dir: string;
	config: SandboxConfig;
	boot: BootSpec;
	labels: Record<string, string>;
}

export interface StandbyPoolOptions {
	stateRoot: string;
	/** Maximum idle standby VMs kept on this node (default 2; 0 disables). */
	maxSlots: number;
	/** Idle TTL before an unused standby VM is torn down (default 20 min). */
	idleTtlMs?: number;
	/** Minimum MemAvailable (bytes) required before warming a new standby VM (default 2 GiB). */
	minAvailableMemoryBytes?: number;
	/** Optional pool of pre-warmed controller processes (warm-daemons.ts) to speed up standby VM creation too. */
	warmDaemons?: WarmDaemonPool;
	/** Workspace path inside the guest (e.g. /home/user/workspace). */
	workspace: string;
	/** Optional override for host available memory (tests). */
	availableMemoryBytes?: () => number | null;
	/** Optional override for booting a standby controller (tests). */
	launch?: typeof launchInDir;
}

export interface StandbyPool {
	/**
	 * Attempts to atomically claim a ready air-gapped standby VM matching `key` and specialize it for `target`.
	 * Returns the running `Inspection` on hit, or `null` on miss (triggering background boot of a standby VM for `key`).
	 */
	claim(
		key: StandbyKey,
		diskPath: string,
		imageAssets: string,
		target: StandbyTarget,
		signal?: AbortSignal,
	): Promise<Inspection | null>;
	/** Asynchronously boots 1 standby VM for `key` if under budget and not already booting/ready. */
	warm(key: StandbyKey, diskPath: string, imageAssets: string): void;
	/** Evicts any standby VMs referencing `artifactId` (either template or image). */
	evictForArtifact(artifactId: string): Promise<void>;
	/** Evicts all standby VMs cleanly (called on probe shutdown/close). */
	close(): Promise<void>;
	/** Current count of ready and booting standby VM slots. */
	stats(): { ready: number; warming: number };
}

interface ReadySlot {
	name: string;
	dir: string;
	scratchDir: string;
	keyStr: string;
	key: StandbyKey;
	imageAssets: string;
	ttlTimer: ReturnType<typeof setTimeout>;
}

interface WarmingSlot {
	keyStr: string;
	key: StandbyKey;
	abort: AbortController;
	done: Promise<void>;
}

const keyString = (k: StandbyKey): string =>
	`${k.template}|${k.image}|${k.cpus}|${k.memoryGiB}|${k.diskGiB}`;

/** Reads Linux `/proc/meminfo` MemAvailable in bytes, or null on non-Linux/error. */
function defaultAvailableMemoryBytes(): number | null {
	try {
		const kib = parseMeminfoKiB(readFileSync("/proc/meminfo", "utf8")).get("MemAvailable");
		return kib !== undefined ? kib * 1024 : null;
	} catch (err) {
		if (!existsError(err, "ENOENT")) console.error("standby meminfo read failed:", err);
		return null;
	}
}

/** Air-gapped boot spec for a standby VM: zero allowedHosts, zero secrets, zero hostBridge, zero user files/hooks. */
function airgappedBootSpec(key: StandbyKey): BootSpec {
	return {
		resources: { cpus: key.cpus, memoryGiB: key.memoryGiB },
		allowedHosts: [],
		secrets: {},
		ssh: null,
		files: [],
		beforeSetupHooks: [],
		besideSetupHooks: [],
		publicUrls: {},
		hostBridge: null,
	};
}

/**
 * Manages a bounded LRU pool of pre-booted, air-gapped QEMU standby VMs from recently used templates so matching
 * template thread starts skip QEMU/kernel/init/relay boot completely and specialize in ~280-450 ms bare-metal.
 * (Distinct from `warm-daemons.ts`, which keeps pre-warmed idle `daemon.ts` Node processes before any VM boots.)
 */
export function createStandbyPool(options: StandbyPoolOptions): StandbyPool {
	const {
		stateRoot,
		maxSlots,
		idleTtlMs = 20 * 60_000,
		minAvailableMemoryBytes = 2 * 1024 ** 3,
		warmDaemons,
		workspace,
		availableMemoryBytes = defaultAvailableMemoryBytes,
		launch = launchInDir,
	} = options;
	const standbyRoot = stateFiles(stateRoot).standby;
	const ready: ReadySlot[] = [];
	const warming = new Set<WarmingSlot>();
	let closed = false;
	let swept: Promise<void> | undefined;

	const removeQuietly = async (path: string, label: string) => {
		try {
			await rm(path, { recursive: true, force: true });
		} catch (err) {
			if (!existsError(err, "ENOENT")) console.error(`standby rm ${label} (${path}) failed:`, err);
		}
	};

	const stopAndRemoveDir = async (dir: string, name?: string) => {
		try {
			if (name !== undefined && existsSync(instanceFiles(dir).socket)) {
				await sendToDir(dir, { action: "destroy", kind: "instances", name, confirm: name }, AbortSignal.timeout(5_000)).catch((err: unknown) => {
					const expected = existsError(err, "ENOENT")
						|| existsError(err, "ECONNREFUSED")
						|| (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"));
					if (!expected) console.error(`standby destroy ${name} failed:`, err);
				});
			}
			const identity = await readIdentity(instanceFiles(dir).pid).catch((err: unknown) => {
				if (!existsError(err, "ENOENT")) console.error(`standby readIdentity ${dir} failed:`, err);
				return null;
			});
			if (identity !== null && (await alive(identity))) {
				try {
					signalGroup(identity.pid, "SIGTERM");
				} catch (err) {
					if (!existsError(err, "ESRCH")) console.error(`standby signalGroup ${identity.pid} failed:`, err);
				}
			}
		} catch (err) {
			console.error(`standby cleanup ${dir} failed:`, err);
		}
		const scratch = scratchDirectory(stateRoot, dir);
		await removeQuietly(dir, name ?? "dir");
		await removeQuietly(scratch, "scratch");
	};

	/** Removes any stale standby VM directories left behind by a previous probe crash or restart. */
	const ensureSwept = (): Promise<void> =>
		(swept ??= (async () => {
			let entries: string[];
			try {
				entries = await readdir(standbyRoot);
			} catch (err) {
				if (existsError(err, "ENOENT")) return;
				throw err;
			}
			await Promise.all(entries.map((entry) => stopAndRemoveDir(join(standbyRoot, entry), entry)));
		})().catch((err: unknown) => console.error("standby sweep failed:", err)));

	const evictSlot = async (slot: ReadySlot): Promise<void> => {
		clearTimeout(slot.ttlTimer);
		const idx = ready.indexOf(slot);
		if (idx !== -1) ready.splice(idx, 1);
		await stopAndRemoveDir(slot.dir, slot.name);
	};

	const hasCapacityToWarm = (): boolean => {
		const avail = availableMemoryBytes();
		if (avail !== null && avail < minAvailableMemoryBytes) return false;
		return true;
	};

	const warm = (key: StandbyKey, diskPath: string, imageAssets: string): void => {
		if (closed || maxSlots <= 0) return;
		const ks = keyString(key);
		if (ready.some((s) => s.keyStr === ks) || [...warming].some((w) => w.keyStr === ks)) return;
		if (!hasCapacityToWarm()) return;
		if (!existsSync(diskPath) || !existsSync(imageAssets)) return;

		const id = randomBytes(4).toString("hex");
		const name = `standby-${id}`;
		const dir = join(standbyRoot, name);
		const scratchDir = scratchDirectory(stateRoot, dir);
		const abort = new AbortController();

		const entry: WarmingSlot = { keyStr: ks, key, abort, done: Promise.resolve() };
		const done = (async () => {
			await ensureSwept();
			if (closed || abort.signal.aborted) return;
			// Evict oldest ready slot if we are already at the node slot cap.
			while (ready.length + warming.size > maxSlots && ready.length > 0) {
				await evictSlot(ready[0]!);
			}
			if (closed || abort.signal.aborted) return;
			await privateDirectory(standbyRoot);
			await privateDirectory(scratchDir);
			await mkdir(dir, { mode: 0o700 });
			const baseDisk = join(scratchDir, "base.qcow2");
			try {
				await saveJson(instanceFiles(dir).record, {
					version: 1,
					name,
					config: {
						version: 1,
						diskGiB: key.diskGiB,
						image: imageAssets,
						workspace,
						setup: [],
						retrySetup: false,
						resume: [],
						services: {},
					},
					createdAt: new Date().toISOString(),
					labels: { [imageLabel]: key.image, "nexus.standby": key.template },
					scratch: basename(scratchDir),
					baseDisk,
				});
				// Link the template disk inside scratchDir (which never moves when standbyDir is renamed to instanceDir)
				// so `qemu-img rebase` during the claimed pylon's first checkpoint/stop always finds its backing file.
				await shareDisk(diskPath, baseDisk, key.diskGiB, imageAssets);
				await saveJson(instanceFiles(dir).intent, { prepare: false, standby: true });
				await launch(stateRoot, dir, name, airgappedBootSpec(key), abort.signal, warmDaemons);
				if (closed || abort.signal.aborted) {
					await stopAndRemoveDir(dir, name);
					return;
				}
				const ttlTimer = setTimeout(() => {
					void evictSlot(slot);
				}, idleTtlMs);
				ttlTimer.unref();
				const slot: ReadySlot = {
					name,
					dir,
					scratchDir,
					keyStr: ks,
					key,
					imageAssets,
					ttlTimer,
				};
				ready.push(slot);
			} catch (err) {
				if (!abort.signal.aborted && !closed) {
					console.error(`standby warm ${name} for ${key.template} failed:`, err instanceof Error ? err.message : err);
				}
				await stopAndRemoveDir(dir, name);
			} finally {
				warming.delete(entry);
			}
		})();

		entry.done = done;
		warming.add(entry);
		void done.catch(() => {});
	};

	/** Hands a ready slot's controller to `target`, or null when the slot is gone and the caller boots cold. */
	const specialize = async (slot: ReadySlot, target: StandbyTarget, signal: AbortSignal | undefined): Promise<Inspection | null> => {
		if (existsSync(target.dir)) {
			await stopAndRemoveDir(slot.dir, slot.name);
			return null;
		}
		await privateDirectory(stateFiles(stateRoot).kind("instances"));
		const staging = stagingDirectory(stateRoot, "instances", target.name);
		await rm(staging, { recursive: true, force: true });
		try {
			// Move into a hidden `.creating` staging directory first so list() never observes the instance until the
			// controller has rewritten record.json/status.json and atomically renamed it into instances/<pylonId>.
			await rename(slot.dir, staging);
			// Give the claimed instance its own link to the template disk in case it crashes before its first completed stop.
			await shareDisk(join(slot.scratchDir, "base.qcow2"), instanceFiles(staging).disk, slot.key.diskGiB, slot.imageAssets).catch((err: unknown) => {
				if (!existsError(err, "ENOENT")) console.error(`standby shareDisk ${slot.name} failed:`, err);
			});
		} catch (err) {
			await stopAndRemoveDir(slot.dir, slot.name);
			await removeQuietly(staging, "staging");
			if (existsError(err, "ENOENT") || existsError(err, "EEXIST") || existsError(err, "ENOTEMPTY")) return null;
			throw err;
		}
		const inspection = await sendToDir(
			staging,
			{
				action: "claim",
				name: slot.name,
				newName: target.name,
				fromDir: staging,
				dir: target.dir,
				config: target.config,
				boot: target.boot,
				labels: target.labels,
			},
			signal,
		);
		if (inspection === null) {
			// Standby controller died right before claim; remove staging dir and let caller fall back cleanly to cold create.
			await removeQuietly(staging, "staging");
			await removeQuietly(slot.scratchDir, "scratch");
			return null;
		}
		return inspection;
	};

	const claim: StandbyPool["claim"] = async (key, diskPath, imageAssets, target, signal) => {
		if (closed || maxSlots <= 0) return null;
		await ensureSwept();
		const ks = keyString(key);
		const idx = ready.findIndex((s) => s.keyStr === ks);
		if (idx === -1) {
			warm(key, diskPath, imageAssets);
			return null;
		}
		const slot = ready.splice(idx, 1)[0]!;
		clearTimeout(slot.ttlTimer);
		try {
			return await specialize(slot, target, signal);
		} finally {
			// Only once the claim is answered, so booting the next standby does not take CPU and disk from this one's specialization.
			warm(key, diskPath, imageAssets);
		}
	};

	const evictForArtifact = async (artifactId: string): Promise<void> => {
		const matchingReady = ready.filter((s) => s.key.template === artifactId || s.key.image === artifactId);
		const matchingWarming = [...warming].filter((w) => w.key.template === artifactId || w.key.image === artifactId);
		for (const w of matchingWarming) w.abort.abort();
		await Promise.all([
			...matchingReady.map((s) => evictSlot(s)),
			...matchingWarming.map((w) => w.done.catch(() => {})),
		]);
	};

	const close = async (): Promise<void> => {
		closed = true;
		for (const w of [...warming]) w.abort.abort();
		await Promise.all([
			...[...ready].map((s) => evictSlot(s)),
			...[...warming].map((w) => w.done.catch(() => {})),
		]);
	};

	// Sweep any stale standby directories from a previous probe run on startup.
	if (maxSlots > 0) void ensureSwept();

	return {
		claim,
		warm,
		evictForArtifact,
		close,
		stats() {
			return { ready: ready.length, warming: warming.size };
		},
	};
}
