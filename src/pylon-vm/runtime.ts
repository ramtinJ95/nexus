import { execFileSync } from "node:child_process";
import { accessSync, constants, createWriteStream, existsSync } from "node:fs";
import { access, readFile, rename } from "node:fs/promises";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, join, posix } from "node:path";
import { loadAssetManifest, VM, type VMOptions, VmCheckpoint, type VmCheckpointData } from "@earendil-works/gondolin";
import { z } from "zod";
import { setupExited, type Action, type BootSpec, type SandboxRecord } from "./contracts.ts";
import {
	checked,
	directAsUser,
	directChecked,
	freeReservedSlots,
	notAnswering,
	readGuestFile,
	serviceRoot,
	stagingRoot,
	vmGuest,
	writeFiles,
} from "./guest.ts";
import { mutableNetworkOptions, type MutableNetwork, type NetworkBundle } from "./network.ts";
import { openTerminal } from "./portals.ts";
import { commandsRoot, GuestProcesses } from "./processes.ts";
import { startRelay } from "./relay.ts";
import { GuestServices } from "./services.ts";
import { shellQuote as q } from "../foundation/shell.ts";
import { saveJson } from "../node-base/json-file.ts";
import { existsError } from "./storage.ts";
import { instanceFiles } from "./instance-layout.ts";
import { qcow2VirtualSizeBytes } from "./disk-file.ts";
import { checkoutDir, nexusKvm, servicesFile as contractServicesFile, workspaceDir } from "../../images/pylon/nexus-contract.ts";
import { hookFailsBoot, secretsProfile, type GuestStep } from "../guest-contract.ts";

/**
 * Logs a resume's output and then one `resume:` line with its outcome, however long it runs. A failed resume
 * does not fail the boot, so that an agent can still fix the script. Waits at most `waitMs`, and true means
 * the resume is still running and is followed to its end in the background.
 */
export async function reportResume(
	processes: Pick<GuestProcesses, "status">,
	pid: string,
	waitMs: number,
	log: (line: string) => void,
): Promise<boolean> {
	const follow = async (timeoutMs: number) => {
		const result = await processes.status(pid, timeoutMs);
		if (result.output) log(result.output);
		if (result.running) return true;
		const code = result.exitCode!;
		// The process supervisor reports a death by signal N as 128 + N.
		log(`resume: exited ${code}${code > 128 ? ` (signal ${code - 128})` : ""}`);
		return false;
	};
	if (!(await follow(waitMs))) return false;
	log(`resume: continues in the background as ${pid}`);
	void (async () => {
		while (await follow(60000));
	})().catch((error: unknown) =>
		log(`resume: no outcome, because ${error instanceof Error ? error.message : String(error)}`),
	);
	return true;
}

/**
 * Runs one or more resume steps in order, preserving each structured step's `user` and `cwd`. Stops on the first
 * non-zero exit (matching `&&`), logs output and a final `resume: exited ...` line, and shares `waitMs` across
 * steps before letting the active step and any remaining steps continue in the background. Returns the running
 * step's PID if resume is still running after `waitMs`, or undefined if it finished within `waitMs`.
 */
export async function runResumeSteps(
	processes: Pick<GuestProcesses, "launch" | "status">,
	steps: readonly GuestStep[],
	workspace: string,
	waitMs: number,
	log: (line: string) => void,
	onPid?: (pid: string) => void,
): Promise<string | undefined> {
	const deadline = Date.now() + waitMs;
	const logExit = (code: number) => log(`resume: exited ${code}${code > 128 ? ` (signal ${code - 128})` : ""}`);
	for (let i = 0; i < steps.length; i++) {
		const pid = await processes.launch(steps[i]!, workspace);
		const remaining = Math.max(0, deadline - Date.now());
		const first = await processes.status(pid, remaining);
		if (first.output) log(first.output);
		if (!first.running) {
			const code = first.exitCode!;
			if (code !== 0 || i === steps.length - 1) {
				logExit(code);
				return undefined;
			}
			continue;
		}
		log(`resume: continues in the background as ${pid}`);
		onPid?.(pid);
		void (async () => {
			const finish = async (activePid: string): Promise<number> => {
				for (;;) {
					const result = await processes.status(activePid, 60000);
					if (result.output) log(result.output);
					if (!result.running) return result.exitCode!;
				}
			};
			let code = await finish(pid);
			for (let j = i + 1; code === 0 && j < steps.length; j++) {
				const nextPid = await processes.launch(steps[j]!, workspace);
				onPid?.(nextPid);
				code = await finish(nextPid);
			}
			logExit(code);
		})().catch((error: unknown) =>
			log(`resume: no outcome, because ${error instanceof Error ? error.message : String(error)}`),
		);
		return pid;
	}
	return undefined;
}

/**
 * How long past its guest deadline the controller waits for a command's end. The guest's worker kills the command at
 * the deadline and writes its end, so only a worker that never writes it, or a guest that stops answering, outlasts it.
 */
export const commandEndGraceMs = 30_000;
/** The guest kills a boot hook after this. */
const hookSeconds = 120;
/** And setup after this. */
const setupSeconds = 1200;

/**
 * Launches the command, logs its output to its end and returns its exit code and the last line it printed. `what` fails
 * after `limitMs` from before its launch whether or not the guest answers, which fails the boot, so its controller closes
 * the VM and frees its room.
 */
async function runToEnd(
	processes: Pick<GuestProcesses, "status">,
	launch: () => Promise<string>,
	limitMs: number,
	what: string,
	budgetMs = limitMs,
): Promise<{ exitCode: number | undefined; lastLine: string }> {
	const follow = (async () => {
		const pid = await launch();
		let lastLine = "";
		const shown = (output: string) => {
			console.log(output);
			lastLine = output.trimEnd().split("\n").at(-1) || lastLine;
		};
		let result = await processes.status(pid, 60000);
		while (result.running) {
			shown(result.output);
			result = await processes.status(pid, 60000);
		}
		shown(result.output);
		return { exitCode: result.exitCode, lastLine };
	})();
	// The boot's failure aborts the guest actions, which ends the follow once the race is lost.
	follow.catch(() => {});
	let timer: NodeJS.Timeout | undefined;
	const expired = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`${what} did not finish within ${budgetMs / 1000} s, so the boot failed. Its output so far is above`)), limitMs);
	});
	try {
		return await Promise.race([follow, expired]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Each boot hook in `hooks` in order, from / (or its own cwd). One that exits hookFailsBoot fails the boot with its
 * last line. Any other non-zero exit is logged and does not.
 */
export async function runHooks(processes: GuestProcesses, hooks: readonly GuestStep[], limitMs = hookSeconds * 1000 + commandEndGraceMs, offset = 0, total = offset + hooks.length): Promise<void> {
	for (let i = 0; i < hooks.length; i++) {
		const hook = hooks[i]!;
		const number = offset + i + 1;
		const { exitCode, lastLine } = await runToEnd(processes, () => processes.launch(hook, "/", true, hookSeconds), limitMs, `Boot hook ${number} of ${total}`);
		if (exitCode === hookFailsBoot) throw new Error(lastLine || `Boot hook ${number} of ${total} failed the boot`);
		if (exitCode !== 0) console.error(`Boot hook exited ${exitCode}`);
	}
}

/**
 * Runs `beforeSetupHooks`, then `besideSetupHooks` and `setup`. With `beside`, `setup` starts once `beforeSetupHooks`
 * finishes and runs concurrently with `besideSetupHooks`. Otherwise every hook finishes before `setup` begins.
 * A hook that fails the boot rejects at once, without waiting for `setup`, whose follow the boot's stop ends.
 */
export async function hooksThenSetup(
	processes: GuestProcesses,
	beforeSetupHooks: readonly GuestStep[],
	besideSetupHooks: readonly GuestStep[],
	setup: () => Promise<void>,
	beside: boolean,
	limitMs?: number,
): Promise<void> {
	const total = beforeSetupHooks.length + besideSetupHooks.length;
	await runHooks(processes, beforeSetupHooks, limitMs, 0, total);
	if (!beside || besideSetupHooks.length === 0) {
		await runHooks(processes, besideSetupHooks, limitMs, beforeSetupHooks.length, total);
		await setup();
		return;
	}
	const running = setup();
	running.catch(() => {});
	await runHooks(processes, besideSetupHooks, limitMs, beforeSetupHooks.length, total);
	await running;
}

/**
 * The image's boot step for a pylon that asks for nested virtualization (images/pylon/nexus-kvm). A guest left
 * without /dev/kvm fails the boot with the step's reason, before setup or anything that would need the device.
 */
export async function loadKvm(vm: VM, resources: BootSpec["resources"]): Promise<void> {
	if (!resources.nestedVirtualization) return;
	try {
		await checked(vm, nexusKvm, 60000);
	} catch (error) {
		throw new Error(`This pylon asked for nested virtualization, and its guest has no /dev/kvm. ${error instanceof Error ? error.message : String(error)}`);
	}
}

export type VmmBackend = "krun" | "qemu";

export interface VmmSelectionInput {
	nestedVirtualization: boolean;
	image?: string | undefined;
	checkpoint?: Pick<VmCheckpointData, "compatibleVmm" | "createdWithVmm"> | undefined;
	envVmm?: string | undefined;
	platform?: NodeJS.Platform | undefined;
	arch?: string | undefined;
	hasKvm?: (() => boolean) | undefined;
	hasKrunRunner?: (() => boolean) | undefined;
	imageHasKrun?: ((imageDir: string) => boolean) | undefined;
}

function defaultHasLinuxKvm(): boolean {
	try {
		accessSync("/dev/kvm", constants.R_OK | constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

let cachedKrunRunnerProbe: boolean | undefined;

function probeExecutable(bin: string): boolean {
	try {
		execFileSync(bin, ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

function defaultHasKrunRunner(platform: NodeJS.Platform = process.platform, arch: string = process.arch): boolean {
	const envPath = process.env.GONDOLIN_KRUN_RUNNER?.trim();
	if (envPath) return probeExecutable(envPath);
	if (platform === process.platform && arch === process.arch && cachedKrunRunnerProbe !== undefined) {
		return cachedKrunRunnerProbe;
	}
	let ok = false;
	if ((platform === "linux" || platform === "darwin") && (arch === "x64" || arch === "arm64")) {
		try {
			const selfRequire = createRequire(import.meta.url);
			const gondolinRequire = createRequire(selfRequire.resolve("@earendil-works/gondolin/package.json"));
			const pkgPath = gondolinRequire.resolve(`@earendil-works/gondolin-krun-runner-${platform}-${arch}/package.json`);
			const bin = join(dirname(pkgPath), "bin", "gondolin-krun-runner");
			ok = probeExecutable(bin);
		} catch {
			ok = false;
		}
	}
	if (platform === process.platform && arch === process.arch) cachedKrunRunnerProbe = ok;
	return ok;
}

function defaultImageHasKrun(imageDir: string): boolean {
	const manifest = loadAssetManifest(imageDir);
	const kernel = manifest?.assets?.krunKernel;
	if (!kernel) return false;
	if (!existsSync(join(imageDir, kernel))) return false;
	const initrd = manifest?.assets?.krunInitrd;
	if (initrd && !existsSync(join(imageDir, initrd))) return false;
	return true;
}

function checkpointSupportsKrun(data: Pick<VmCheckpointData, "compatibleVmm" | "createdWithVmm">): boolean {
	if (Array.isArray(data.compatibleVmm) && data.compatibleVmm.length > 0) {
		return data.compatibleVmm.some((v) => v.trim().toLowerCase() === "krun");
	}
	return data.createdWithVmm?.trim().toLowerCase() === "krun";
}

/**
 * Defaults to QEMU (`qemu`), which runs every Debian pylon image (whose networking relies on Gondolin's initramfs)
 * and nested-virtualization verify pylons without CPU-instruction issues. Setting `NEXUS_VMM=krun` or
 * `GONDOLIN_VMM=krun` opts into libkrun (`krun`) when the pylon does not need nested virtualization, the checkpoint
 * and image provide krun boot assets, and the host's `gondolin-krun-runner` passes `--version` with KVM/HVF.
 */
export function selectVmm(input: VmmSelectionInput): VmmBackend {
	if (input.nestedVirtualization) return "qemu";
	const override = input.envVmm?.trim().toLowerCase();
	if (override !== "krun") return "qemu";
	if (input.checkpoint && !checkpointSupportsKrun(input.checkpoint)) return "qemu";
	const manifestDir = input.image ?? process.env.GONDOLIN_GUEST_DIR;
	if (manifestDir && !(input.imageHasKrun ?? defaultImageHasKrun)(manifestDir)) return "qemu";
	const platform = input.platform ?? process.platform;
	const arch = input.arch ?? process.arch;
	if (platform === "linux" && !(input.hasKvm ?? defaultHasLinuxKvm)()) return "qemu";
	if (platform !== "linux" && platform !== "darwin") return "qemu";
	if (!(input.hasKrunRunner ?? (() => defaultHasKrunRunner(platform, arch)))()) return "qemu";
	return "krun";
}

/**
 * Omits `rootfs.size` when resuming a checkpoint whose qcow2 virtual size already meets `diskGiB`, avoiding
 * Gondolin's host `qemu-img resize` check and guest `resize2fs /dev/vda` (~500 ms on every template boot and wake).
 */
export function rootfsOptionsFor(
	diskGiB: number,
	resumedDiskPath?: string,
	readVirtualSize: (path: string) => bigint | null = qcow2VirtualSizeBytes,
): NonNullable<VMOptions["rootfs"]> {
	if (resumedDiskPath !== undefined) {
		const sizeBytes = readVirtualSize(resumedDiskPath);
		const targetBytes = BigInt(diskGiB) * (1n << 30n);
		if (sizeBytes !== null && sizeBytes >= targetBytes) return { mode: "cow" };
	}
	return { mode: "cow", size: `${diskGiB}G` };
}

/**
 * A 2 GiB pylon gets 2047 MiB, because a guest of exactly 2048 MiB can hang at boot. QEMU's microvm machine leaves no
 * room for the ACPI tables when it places the initramfs at the top of RAM. Its boot ROM moves the initramfs 64 KiB
 * lower, except when the initramfs ends on the page of the kernel's load limit, 0x7fffffff, which happens only at
 * 2048 MiB. There the initramfs stays on the last page, where SeaBIOS puts the ACPI tables, and an initramfs whose
 * size mod 4096 is above 3072 overwrites the DSDT, so the kernel hangs after "ACPI: Core revision".
 */
export function vmMemory(memoryGiB: number): string {
	return memoryGiB === 2 ? "2047M" : `${memoryGiB}G`;
}

export function sandboxOptionsFor(
	vmm: VmmBackend,
	image: string | undefined,
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): NonNullable<VMOptions["sandbox"]> {
	if (vmm === "krun") {
		// krun rejects QEMU-only options (accel, machineType, cpu) and defaults console to "none",
		// because libkrun returns EINVAL when console="stdio" is paired with an ignored stdin.
		return {
			vmm: "krun",
			...(image ? { imagePath: image } : {}),
			debug: ["protocol"],
		};
	}
	const consoleDevice = arch === "arm64" ? "ttyAMA0" : "ttyS0";
	const accel = platform === "darwin" ? "hvf" : "kvm";
	// Expedited RCU, KVM timer/TSC flags, and blacklisting rtc_cmos (QEMU microvm has no CMOS RTC, so cmos_init
	// otherwise spins ~1.3-1.9 s timing out with "broken or not accessible"; kvm-clock provides wall-clock time).
	// quiet loglevel=3 keeps serial.log for kernel errors, /init, and sandboxd without ~500 ms of ISA UART dmesg spam.
	const tuning = arch === "arm64"
		? "rcupdate.rcu_expedited=1"
		: accel === "kvm"
			? "rcupdate.rcu_expedited=1 no_timer_check tsc=reliable initcall_blacklist=cmos_init"
			: "rcupdate.rcu_expedited=1";
	return {
		vmm: "qemu",
		accel,
		append: `console=${consoleDevice} quiet loglevel=3 ${tuning} initramfs_async=1`,
		...(image ? { imagePath: image } : {}),
		debug: ["protocol"],
	};
}

/**
 * Gondolin hands the guest's serial console, QEMU's stdout, only to its protocol debug log, as `qemu` lines that start
 * `stdout: `, beside QEMU's own stderr lines. Those go to `write`, and the rest of that log, every guest command's
 * messages, is dropped.
 */
export const serialConsole = (write: (line: string) => void): NonNullable<VMOptions["debugLog"]> => (component, message) => {
	if (component === "qemu") write(`${message.startsWith("stdout: ") ? message.slice("stdout: ".length) : message}\n`);
};

/** One script that runs each command in a login shell, and stops at the first that fails with its exit code. */
const chained = (commands: readonly string[]) => commands.map((cmd) => `/bin/sh -lc ${q(cmd)} || exit $?`).join("\n");

/** The guest user that services and streams run as. */
const guestUser = "user";
const repoSubdir = posix.relative(workspaceDir, checkoutDir);
const servicesSubpath = posix.relative(checkoutDir, contractServicesFile);
/**
 * Nexus clones the repo into `repo` under the workspace (pylon-vm-backend.ts), and the repo declares its
 * services in .nexus/services.yaml, whose `cwd` values are relative to the repo root.
 */
const repoRoot = (workspace: string) => workspace === workspaceDir ? checkoutDir : posix.join(workspace, repoSubdir);
const servicesFile = (workspace: string) => workspace === workspaceDir ? contractServicesFile : posix.join(repoRoot(workspace), servicesSubpath);
/**
 * Whether the repo holds .nexus/resume, which is all a boot's resume commands run (src/backends/pylon-boot.ts), over
 * the file RPC, which starts no guest process. One that cannot be read counts as there, so its resume runs and reports.
 */
export async function holdsResume(vm: VM, workspace: string, signal: AbortSignal): Promise<boolean> {
	try {
		return (await readGuestFile(vm, posix.join(repoRoot(workspace), ".nexus/resume"), signal)) !== null;
	} catch {
		return true;
	}
}
/**
 * Gondolin's root disk. A running VM writes to a temporary overlay that no boot ever reuses, since a boot resumes the
 * last checkpoint, so a guest flush keeps nothing safer until a stop, and each one waits on an fdatasync on the node.
 * A guest told its disk has no volatile cache sends none, and a stop turns the cache back on so its sync flushes.
 */
const writeCache = "/sys/block/vda/queue/write_cache";
/** The profile that exports each secret's placeholder to the guest's login shells. */
const secretsProfileFile = (placeholders: Record<string, string>) => ({
	path: secretsProfile,
	owner: "root" as const,
	mode: 0o644,
	content: Object.entries(placeholders)
		.map(([name, placeholder]) => `export ${name}=${q(placeholder)}\n`)
		.join(""),
});

/** An SSH forwarder on the host's loopback that logs in to the guest as `user` with `identityFile`. */
type SshAccess = { user: string; port: number; identityFile: string };

/**
 * A guest action that reached a controller between boots, such as a probe snapshot's read that raced a
 * stop. The caller retries once the instance runs, so it is a deferral, not a failure of the controller.
 */
export class NotRunning extends Error {
	constructor(state: string, action: string) {
		super(`Sandbox is ${state}, so ${action} waits until it runs again`);
	}
}

export class SandboxRuntime {
	private vm: VM | undefined;
	private processes: GuestProcesses | undefined;
	private managed: GuestServices | undefined;
	private failures: { kind: "setup" | "services"; message: string }[] = [];
	private setupRecorded = false;
	private get startupError(): string | undefined {
		return this.failures.length ? this.failures.map((f) => f.message).join("\n") : undefined;
	}
	private get setupError(): string | undefined {
		return this.failures.find((f) => f.kind === "setup")?.message;
	}
	private resumePid: string | undefined;
	/**
	 * Guest actions let in while the VM ran, by action name. They run beside the lifecycle queue (daemon.ts), so every
	 * path that closes the VM starts with leaveRunning. Gondolin never answers a file operation that reaches a VM as
	 * it closes, so an action closed under could hang until its client gave up.
	 */
	private admitted = new Map<Promise<unknown>, string>();
	/** Aborted by leaveRunning. It ends the actions' waits and file operations. */
	private stopping = new AbortController();
	/** How long a stop waits for guest actions to settle before it closes the VM under them. */
	private settleMs = 5000;
	private bootedAt: string | undefined;
	private recovery: string | undefined;
	private terminal:
		| { user: string; access: SshAccess; close(): Promise<void> }
		| undefined;
	private state:
		| "starting"
		| "standby"
		| "running"
		| "stopping"
		| "stopped"
		| "prepared"
		| "interrupted"
		| "failed" = "starting";
	private dir: string;
	private serialFile: ReturnType<typeof createWriteStream> | undefined;
	private get serial() {
		if (this.serialFile === undefined) {
			this.serialFile = createWriteStream(instanceFiles(this.dir).serial, { flags: "a", mode: 0o600 });
			// A full disk or an unwritable log costs the console's lines, never the VM.
			this.serialFile.once("error", (error) => console.error(`serial.log is not written: ${error.message}`));
		}
		return this.serialFile;
	}
	private record: SandboxRecord;
	private spec: BootSpec;
	private network: NetworkBundle | undefined;
	private mutableNetwork: MutableNetwork | undefined;
	/** `running` adopts a VM that already runs, its services and its network, instead of booting one, so a test can drive it. */
	constructor(dir: string, record: SandboxRecord, spec: BootSpec, running?: { vm: VM; settleMs: number; services?: GuestServices; network?: NetworkBundle }) {
		this.dir = dir;
		this.record = record;
		this.spec = spec;
		if (running) {
			this.vm = running.vm;
			this.processes = new GuestProcesses(running.vm, this.stopping.signal);
			this.settleMs = running.settleMs;
			this.managed = running.services;
			this.network = running.network;
			this.state = "running";
		}
	}
	private inspection() {
		return {
			name: this.record.name,
			createdAt: this.record.createdAt,
			labels: this.record.labels,
			workspace: this.record.config.workspace,
			configPath: servicesFile(this.record.config.workspace),
			status: this.status(),
			connected: true,
			services: this.managed?.names() ?? [],
		};
	}
	async boot(prepare: boolean, standby = false): Promise<void> {
		const config = this.record.config;
		const { resources } = this.spec;
		const mutable = mutableNetworkOptions(this.spec, this.record.name);
		this.mutableNetwork = mutable;
		this.network = mutable;
		const { placeholders, secretManager: _, swap: __, ...network } = mutable;
		const instanceDisk = instanceFiles(this.dir).disk;
		let disk = instanceDisk;
		let checkpoint: VmCheckpoint | undefined;
		try {
			await access(disk);
			checkpoint = VmCheckpoint.load(disk);
		} catch (error) {
			if (!existsError(error, "ENOENT")) throw error;
			if (this.record.baseDisk !== undefined) {
				disk = this.record.baseDisk;
				await access(disk);
				checkpoint = VmCheckpoint.load(disk);
			}
		}
		const resume = checkpoint !== undefined;
		const vmm = selectVmm({
			nestedVirtualization: resources.nestedVirtualization === true,
			image: config.image,
			checkpoint: checkpoint?.toJSON(),
			envVmm: process.env.NEXUS_VMM ?? process.env.GONDOLIN_VMM,
		});
		const options: VMOptions = {
			cpus: resources.cpus,
			memory: vmMemory(resources.memoryGiB),
			tmpfs: {},
			rootfs: rootfsOptionsFor(config.diskGiB, resume ? disk : undefined),
			sessionLabel: `pi-sandbox:${this.record.name}`,
			sandbox: sandboxOptionsFor(vmm, config.image),
			// The daemon rotates it as it does the controller's log.
			debugLog: serialConsole((line) => this.serial.write(line)),
			...network,
			env: {
				HOME: "/root",
				PATH: "/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
			},
		};
		const vm: VM = checkpoint
			? await checkpoint.resume(options)
			: await VM.create(options);
		this.vm = vm;
		await vm.start();
		this.bootedAt = new Date().toISOString();
		this.processes = new GuestProcesses(vm, this.stopping.signal);
		// Disabling scratch tmpfs preserves HOME on disk. OCI images still need
		// normal Unix temporary-directory permissions for unprivileged tools.
		// A checkpoint restores filesystem files, not processes, so old service pid
		// files are cleared and the boot's command/staging dirs are reset in one direct exec.
		await directChecked(
			vm,
			["/bin/sh", "-c", `mkdir -p /tmp /var/tmp ${q(config.workspace)} && chmod 1777 /tmp /var/tmp && echo 'write through' > ${writeCache} && rm -f ${serviceRoot}/*.pid && rm -rf ${commandsRoot} ${stagingRoot} && mkdir -p -m 700 ${commandsRoot}`],
			30000,
		);
		await loadKvm(vm, resources);
		// Before the services, whose routes all point at the relay. Overlaps with writing the boot overlay files.
		const guest = vmGuest(vm);
		const sshConf = {
			path: "/etc/ssh/ssh_config.d/nexus.conf",
			owner: "root" as const,
			mode: 0o644,
			content: guestSshConfig,
		};
		if (standby) {
			await Promise.all([
				startRelay(guest),
				writeFiles(vm, [sshConf], this.stopping.signal),
				this.processes.preload(),
			]);
			this.state = "standby";
			await this.persistStatus();
			return;
		}
		// Placeholders are new on every boot, and login shells, which every guest command runs through, read profile.d.
		// Preload worker.py and read the setup marker in parallel with startRelay and writeFiles.
		const [, , , markerBytes] = await Promise.all([
			startRelay(guest),
			writeFiles(vm, [
				secretsProfileFile(placeholders),
				sshConf,
				...this.spec.files,
			], this.stopping.signal),
			this.processes.preload(),
			resume ? readGuestFile(vm, setupMarker, this.stopping.signal) : Promise.resolve(null),
		]);
		await this.specialize(vm, guest, resume, prepare, markerBytes);
	}
	/**
	 * Specializes a pre-booted air-gapped standby VM for a newly claimed pylon: atomically swaps in the thread's
	 * real HTTP allowlist, secrets, and host bridge, writes `/etc/profile.d/nexus-secrets.sh` and overlay files,
	 * then runs hooks, template setup, resume, and service startup.
	 */
	async claim(newDir: string, newRecord: SandboxRecord, newSpec: BootSpec) {
		if (this.state !== "standby") throw new NotRunning(this.state, "claim");
		const vm = this.requireVm();
		const mutable = this.mutableNetwork;
		if (mutable === undefined) throw new Error("Standby VM is missing mutable network hooks");
		this.dir = newDir;
		this.record = newRecord;
		this.spec = newSpec;
		this.state = "starting";
		this.bootedAt = new Date().toISOString();
		this.written = undefined;
		await this.persistStatus();
		const placeholders = mutable.swap(newSpec, newRecord.name);
		const [, markerBytes] = await Promise.all([
			writeFiles(vm, [
				secretsProfileFile(placeholders),
				...newSpec.files,
			], this.stopping.signal),
			readGuestFile(vm, setupMarker, this.stopping.signal),
		]);
		await this.specialize(vm, vmGuest(vm), true, false, markerBytes);
		return this.inspection();
	}
	private async specialize(vm: VM, guest: ReturnType<typeof vmGuest>, resume: boolean, prepare: boolean, markerBytes: Buffer | null): Promise<void> {
		const config = this.record.config;
		const processes = this.processes!;
		const marker = markerBytes?.toString("utf8") ?? null;
		const done = setupOnDisk(marker, this.record);
		this.setupRecorded = done !== null;
		this.failures = done?.setupError ? [{ kind: "setup", message: done.setupError }] : [];
		const setup = done === null ? config.setup : [];
		const runSetup = async () => {
			if (!setup.length) return;
			const deadline = Date.now() + setupSeconds * 1000;
			let exitCode: number | undefined = 0;
			if (setup.every((step): step is string => typeof step === "string") && setup.length > 1) {
				exitCode = (await runToEnd(processes, () => processes.launch(chained(setup), config.workspace, true, setupSeconds), setupSeconds * 1000 + commandEndGraceMs, "Setup")).exitCode;
			} else {
				for (const step of setup) {
					const leftMs = deadline - Date.now();
					const fullBudgetMs = setupSeconds * 1000 + commandEndGraceMs;
					if (leftMs <= 0) throw new Error(`Setup did not finish within ${fullBudgetMs / 1000} s, so the boot failed. Its output so far is above`);
					const leftSeconds = Math.max(1, Math.ceil(leftMs / 1000));
					const stepResult = await runToEnd(processes, () => processes.launch(step, config.workspace, true, leftSeconds), leftMs + commandEndGraceMs, "Setup", fullBudgetMs);
					exitCode = stepResult.exitCode;
					if (exitCode !== 0) break;
				}
			}
			if (exitCode !== 0) {
				this.failures.push({ kind: "setup", message: setupExited(exitCode) });
				if (prepare) throw new Error(this.setupError);
			}
		};
		// A setup safe to rerun is a template boot's checkout, which fetches over the host's git proxy and reads nothing
		// besideSetupHooks write: the owner's setup, the agents' logins, the git identity and the core's start
		// (src/backends/pylon-boot.ts). Any other setup may read what every hook wrote.
		await hooksThenSetup(processes, this.spec.beforeSetupHooks, this.spec.besideSetupHooks, runSetup, setup.length > 0 && config.retrySetup);
		if (done === null && (this.setupError === undefined || !config.retrySetup)) await this.recordSetup(vm);
		if (prepare) {
			await this.stop(true);
			return;
		}
		// Every boot from a disk runs resume, a template's first boot after its setup too. A boot from no disk ran
		// the whole setup, which leaves its processes running as resume would start them, so it skips resume. A repo
		// without .nexus/resume has nothing to resume, so no guest command starts for it. It is read after the hooks and
		// setup, either of which may make it, as a dotfiles install that a symlinked resume points into.
		const resumeSteps = resume ? config.resume : [];
		if (resumeSteps.length && !(await holdsResume(vm, config.workspace, this.stopping.signal))) {
			console.log("resume: none, as the repo has no .nexus/resume");
		} else if (resumeSteps.length) {
			const pid = await runResumeSteps(this.processes!, resumeSteps, config.workspace, 10000, console.log, (activePid) => {
				this.resumePid = activePid;
			});
			if (pid !== undefined) this.resumePid = pid;
		}
		this.managed = new GuestServices(
			guest,
			this.dir,
			servicesFile(config.workspace),
			repoRoot(config.workspace),
			guestUser,
			this.spec.publicUrls,
		);
		await this.managed.initialize();
		this.state = "running";
		await this.persistStatus();
		// As with resume, a service that fails is logged and reported, and does not fail the boot.
		try {
			await this.managed.operate("ensure");
		} catch (error) {
			this.failures.push({
				kind: "services",
				message: error instanceof Error ? error.message : "Service readiness failed. Read service logs",
			});
			console.error(error);
		}
		await this.persistStatus();
	}
	private requireVm(): VM {
		if (!this.vm) throw new Error("Sandbox is not running. Use start first");
		return this.vm;
	}
	private status() {
		const guest = this.vm && this.state === "running" ? notAnswering(this.vm) : undefined;
		return {
			name: this.record.name,
			state: this.state,
			resources: this.spec.resources,
			diskGiB: this.record.config.diskGiB,
			previews: this.managed?.urls() ?? {},
			persistence: "disk-only",
			...(this.bootedAt ? { bootedAt: this.bootedAt } : {}),
			...(this.failures.length ? { startupError: this.startupError, startupFailures: this.failures } : {}),
			setupRecorded: this.setupRecorded,
			...(this.resumePid ? { resumePid: this.resumePid } : {}),
			...(this.recovery ? { recovery: this.recovery } : {}),
			...(guest ? { notAnswering: guest } : {}),
		};
	}
	/** The status this controller last wrote. While it runs, nothing else writes status.json, so an equal one is not written again. */
	private written: string | undefined;
	private async persistStatus(): Promise<void> {
		const status = this.status();
		const json = JSON.stringify(status);
		if (json === this.written) return;
		await saveJson(instanceFiles(this.dir).status, status);
		this.written = json;
	}
	private async persisting<T>(operation: Promise<T>): Promise<T> {
		try {
			return await operation;
		} finally {
			await this.persistStatus();
		}
	}
	beginShutdown(): void {
		if (this.state === "running") this.state = "stopping";
	}
	async stop(prepare = false): Promise<unknown> {
		if (this.state === "stopped" || this.state === "prepared")
			return this.status();
		const vm = this.requireVm();
		const unsettled = await this.leaveRunning("stopping");
		const next = instanceFiles(this.dir).nextDisk;
		// leaveRunning never throws, and every later step is inside the try: a failure before the checkpoint must not
		// leave the controller in stopping.
		try {
			// The VM's close waits on the access it serves, such as a preview's open WebSocket, so access closes first.
			try {
				await this.persistStatus();
			} finally {
				await this.closeAccess();
			}
			// One may hold Gondolin's file slot, which every later guest command waits for, or be half done, such as a
			// write-files half installed, which a checkpoint would keep.
			if (unsettled.length > 0)
				throw new Error(`Guest actions were still in flight ${this.settleMs} ms into the stop (${unsettled.join(", ")}), so the VM is not checkpointed`);
			await this.managed?.stopAll();
			await checked(vm, `echo 'write back' > ${writeCache}`);
			await checked(vm, "sync");
			await vm.checkpoint(next);
			this.vm = undefined;
			await rename(next, instanceFiles(this.dir).disk);
		} catch (error) {
			console.error(error);
			await vm.close();
			this.vm = undefined;
			this.state = "interrupted";
			this.recovery =
				"Stop failed before its checkpoint completed, and the VM is shut down. Start restores only the last completed checkpoint, or a fresh disk if none exists. Changes since that checkpoint were not saved";
			try {
				await this.persistStatus();
			} catch (statusError) {
				console.error(statusError);
			}
			throw new Error(this.recovery);
		}
		this.state = prepare ? "prepared" : "stopped";
		await this.persistStatus();
		return this.status();
	}
	/**
	 * The first step of every path that closes the VM: it refuses new guest actions and settles the admitted ones. It
	 * never throws, and waits at most settleMs, since an action stuck in a guest call that ignores the abort, such as a
	 * file write awaiting the guest's answer, must not keep the VM from closing. It returns the actions still in
	 * flight then, which the VM closes under.
	 */
	private async leaveRunning(state: "stopping" | "failed"): Promise<string[]> {
		this.state = state;
		this.stopping.abort(new NotRunning(state, "the action"));
		if (this.vm) freeReservedSlots(this.vm);
		const inFlight = [...this.admitted.values()].join(", ") || "none";
		console.error(`Sandbox is ${state} since ${new Date().toISOString()}, so it settles the guest actions in flight: ${inFlight}`);
		const settled = Promise.allSettled(this.admitted.keys()).then(() => true);
		if (await Promise.race([settled, delay(this.settleMs, false, { ref: false })])) return [];
		const left = [...this.admitted.values()];
		console.error(`Closing the VM under guest actions still in flight after ${this.settleMs} ms: ${left.join(", ")}`);
		return left;
	}
	get retired(): boolean {
		return this.state === "interrupted";
	}
	async handle(action: Action): Promise<unknown> {
		if (action.action === "inspect") return this.inspection();
		if (action.action === "update-secret") return this.updateSecret(action.secret, action.value);
		if (action.action === "stop") return this.stop();
		if (action.action === "destroy") {
			if (action.confirm !== this.record.name)
				throw new Error("confirm must match name");
			await this.leaveRunning("stopping");
			await this.closeAccess();
			await this.vm?.close();
			this.vm = undefined;
			return { name: this.record.name, state: "destroyed" };
		}
		if (this.state !== "running") throw new NotRunning(this.state, action.action);
		const work = this.guestAction(this.requireVm(), action);
		this.admitted.set(work, action.action);
		try {
			return await work;
		} finally {
			this.admitted.delete(work);
		}
	}
	private async guestAction(vm: VM, action: Action): Promise<unknown> {
		switch (action.action) {
			case "shell": {
				if (this.terminal && this.terminal.user !== action.user)
					throw new Error(
						`Guest terminal is already configured for ${this.terminal.user}. Stop and start the instance to choose another user`,
					);
				if (!this.terminal) {
					const ssh = await vm.enableSsh({
						user: action.user,
						listenHost: "127.0.0.1",
						listenPort: 0,
					});
					const terminal = await openTerminal(ssh.port);
					this.terminal = {
						user: action.user,
						access: { user: action.user, port: terminal.port, identityFile: ssh.identityFile },
						close: async () => {
							await terminal.close();
							await ssh.close();
						},
					};
				}
				return { name: this.record.name, access: this.terminal.access };
			}
			case "exec":
				return this.processes!.status(
					await this.processes!.launch(
						action.user === undefined
							? action.cmd
							: { user: action.user, script: action.cmd, cwd: posix.resolve(this.record.config.workspace, action.cwd ?? ".") },
						posix.resolve(this.record.config.workspace, action.cwd ?? "."),
					),
					action.timeoutMs,
				);
			case "direct-exec":
				return directAsUser(vm, action.argv, action.timeoutMs);
			case "exec-status":
				return this.processes!.status(action.pid, action.timeoutMs);
			case "exec-kill":
				return this.processes!.kill(action.pid);
			case "write-files":
				await writeFiles(vm, action.files, this.stopping.signal);
				return { paths: action.files.map((file) => file.path) };
			// The status file carries each preview's origin, which the probe reads without asking the controller.
			case "services":
				return this.persisting(this.managed!.operate(action.op, action.service));
			case "public-urls":
				return this.persisting(
					this.managed!.setPublicUrls(action.urls).then(() => ({ urls: action.urls })),
				);
			case "service-start": {
				const {
					action: _action,
					name: _name,
					service,
					title,
					description,
					...definition
				} = action;
				if (definition.preview && (title || description))
					definition.preview = {
						...(typeof definition.preview === "boolean"
							? { url: "/" }
							: definition.preview),
						...(title ? { title } : {}),
						...(description ? { description } : {}),
					};
				return this.persisting(this.managed!.adHoc(service, definition));
			}
			case "preview":
				return this.persisting(
					this.managed!.attach(action.port).then((service) => ({ service })),
				);
			case "unpreview":
				return this.persisting(this.managed!.detach(action.port).then((refused) => ({ refused })));
			case "logs":
				if (!this.managed || !action.service) throw new Error("Choose a started service for guest logs");
				return this.managed.logs(action.service, action.lines);
			default:
				throw new Error("Action unavailable on a running instance");
		}
	}
	/** Only the host's hooks change, so the guest is not involved. A secret this boot did not grant is not held, which is no error. */
	private updateSecret(name: string, value: string): { held: boolean } {
		const secrets = this.network?.secretManager;
		if (secrets === undefined || !secrets.listSecrets().some((secret) => secret.name === name)) return { held: false };
		secrets.updateSecret(name, { value });
		return { held: true };
	}
	private async recordSetup(vm: VM): Promise<void> {
		const content = setupMarkerOf(this.record, this.setupError);
		try {
			await vm.fs.writeFile(setupMarker, content);
		} catch {
			await checked(vm, `mkdir -p ${q(posix.dirname(setupMarker))}`);
			await vm.fs.writeFile(setupMarker, content);
		}
	}
	async fail(error: unknown): Promise<void> {
		console.error(error);
		await this.leaveRunning("failed");
		try {
			await this.persistStatus();
		} finally {
			await this.closeAccess();
			await this.vm?.close();
		}
	}
	private async closeAccess(): Promise<void> {
		await this.terminal?.close();
		this.terminal = undefined;
		await this.managed?.close();
	}
}

/** Every SSH connection from the guest ends at Gondolin's proxy, which shows its own host key and checks the real one against the host's known_hosts. */
const guestSshConfig = `Host *
	StrictHostKeyChecking no
	UserKnownHostsFile /dev/null
	LogLevel ERROR
`;

/**
 * Whether setup ran on a disk is written on the disk, so it holds exactly when the disk holds setup's work: a
 * controller that died before its first checkpoint boots the older disk and runs setup again, and one that died
 * just after it does not. The marker names the instance, because a template's disk carries its build's marker,
 * and a pylon booted from it still runs its own setup.
 */
const setupMarker = "/var/lib/pi-sandbox/setup.json";
export function setupMarkerOf(record: SandboxRecord, setupError: string | undefined): string {
	return JSON.stringify({ instance: record.name, createdAt: record.createdAt, ...(setupError ? { setupError } : {}) });
}
export type SetupRun = { setupError?: string };
/** null when this instance's setup has not run on the disk. */
export function setupOnDisk(marker: string | null, record: SandboxRecord): SetupRun | null {
	if (marker === null) return null;
	const ran = JSON.parse(marker) as { instance: string; createdAt: string; setupError?: string };
	if (ran.instance !== record.name || ran.createdAt !== record.createdAt) return null;
	return ran.setupError === undefined ? {} : { setupError: ran.setupError };
}
export async function readIntent(dir: string): Promise<{ prepare: boolean; standby?: true | undefined }> {
	return z.strictObject({ prepare: z.boolean(), standby: z.literal(true).optional() }).parse(JSON.parse(await readFile(instanceFiles(dir).intent, "utf8")));
}
