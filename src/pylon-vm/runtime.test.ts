import { test } from "node:test";
import assert from "node:assert/strict";
import { bootSchema, type Action, type BootSpec, type SandboxRecord } from "./contracts.ts";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { fakeVm, type WritePhase } from "../test-support/fake-vm.ts";
import { execute } from "./guest.ts";
import { mutableNetworkOptions, networkOptions } from "./network.ts";
import { hookFailsBoot } from "../guest-contract.ts";
import { holdsResume, hooksThenSetup, loadKvm, readIntent, rootfsOptionsFor, runHooks, runResumeSteps, sandboxOptionsFor, SandboxRuntime, selectVmm, serialConsole, setupMarkerOf, setupOnDisk, vmMemory } from "./runtime.ts";
import { qcow2VirtualSizeBytes } from "./disk-file.ts";
import { GuestProcesses } from "./processes.ts";
import { tempDir } from "../test-support/kit.ts";

type Status = Awaited<ReturnType<Parameters<typeof runResumeSteps>[0]["status"]>>;

/** A process supervisor whose status calls return `steps` in order, and the log lines runResumeSteps wrote. */
function resume(steps: readonly (Status | Error)[]) {
	const lines: string[] = [];
	let settle!: () => void;
	const settled = new Promise<void>((accept) => (settle = accept));
	const processes = {
		async launch() {
			return "p1";
		},
		async status(): Promise<Status> {
			const step = steps[0]!;
			steps = steps.slice(1);
			if (step instanceof Error) throw step;
			return step;
		},
	};
	const log = (line: string) => {
		lines.push(line);
		if (/^resume: (exited|no outcome)/.test(line)) settle();
	};
	return { run: () => runResumeSteps(processes, ["resume"], "/", 10, log), lines, settled };
}
const running = (output: string): Status => ({ pid: "p1", running: true, output });
const exited = (exitCode: number, output = ""): Status => ({ pid: "p1", running: false, output, exitCode, truncated: false });

test("a resume that ends within the wait logs its output and exit code", async () => {
	const { run, lines } = resume([exited(3, "npm ERR! missing script\n")]);
	assert.equal(await run(), undefined);
	assert.deepEqual(lines, ["npm ERR! missing script\n", "resume: exited 3"]);
});

test("a resume that outlives the wait is followed to its end, killed by a signal here", async () => {
	const { run, lines, settled } = resume([running("starting\n"), running(""), exited(137, "done\n")]);
	assert.equal(await run(), "p1", "the boot goes on");
	await settled;
	assert.deepEqual(lines, ["starting\n", "resume: continues in the background as p1", "done\n", "resume: exited 137 (signal 9)"]);
});

test("a resume whose outcome is lost says so", async () => {
	const { run, lines, settled } = resume([running(""), new Error("Sandbox is not running")]);
	assert.equal(await run(), "p1");
	await settled;
	assert.deepEqual(lines, ["resume: continues in the background as p1", "resume: no outcome, because Sandbox is not running"]);
});

test("multi-step resume preserves each structured step's user and cwd, stops on failure, and supports mixed legacy/structured steps", async () => {
	const launched: { cmd: unknown; cwd: string }[] = [];
	const statuses: Record<string, Status[]> = {
		p1: [{ pid: "p1", running: false, output: "step1\n", exitCode: 0, truncated: false }],
		p2: [{ pid: "p2", running: false, output: "step2\n", exitCode: 0, truncated: false }],
		p3: [{ pid: "p3", running: false, output: "fail\n", exitCode: 2, truncated: false }],
	};
	let n = 0;
	const processes = {
		async launch(cmd: unknown, cwd: string) {
			launched.push({ cmd, cwd });
			return `p${++n}`;
		},
		async status(pid: string) {
			return statuses[pid]!.shift()!;
		},
	};
	const lines: string[] = [];
	const steps = [
		{ user: "user", script: "echo one", cwd: "/home/user/a" },
		{ user: "alice", script: "echo two", cwd: "/home/alice/b" },
	];
	const bg = await runResumeSteps(processes, steps, "/workspace", 1000, (line) => lines.push(line));
	assert.equal(bg, undefined);
	assert.deepEqual(launched, [
		{ cmd: steps[0], cwd: "/workspace" },
		{ cmd: steps[1], cwd: "/workspace" },
	]);
	assert.deepEqual(lines, ["step1\n", "step2\n", "resume: exited 0"]);

	// Mixed legacy string + structured step where step 1 fails: step 2 never runs.
	launched.length = 0;
	lines.length = 0;
	const mixed = ["echo root-step", { user: "user", script: "echo skipped", cwd: "/home/user/repo" }];
	const bg2 = await runResumeSteps(processes, mixed, "/workspace", 1000, (line) => lines.push(line));
	assert.equal(bg2, undefined);
	assert.deepEqual(launched, [{ cmd: "echo root-step", cwd: "/workspace" }]);
	assert.deepEqual(lines, ["fail\n", "resume: exited 2"]);
});

test("multi-step resume that outlives the foreground wait runs later structured steps in the background", async () => {
	const launched: { cmd: unknown; cwd: string }[] = [];
	const seenPids: string[] = [];
	const lines: string[] = [];
	let settle!: () => void;
	const settled = new Promise<void>((resolve) => { settle = resolve; });
	const statuses: Record<string, Status[]> = {
		p1: [
			{ pid: "p1", running: true, output: "slow1\n" },
			{ pid: "p1", running: false, output: "done1\n", exitCode: 0, truncated: false },
		],
		p2: [
			{ pid: "p2", running: false, output: "done2\n", exitCode: 0, truncated: false },
		],
	};
	let n = 0;
	const processes = {
		async launch(cmd: unknown, cwd: string) {
			launched.push({ cmd, cwd });
			return `p${++n}`;
		},
		async status(pid: string) {
			return statuses[pid]!.shift()!;
		},
	};
	const steps = [
		"echo legacy-first",
		{ user: "user", script: "echo structured-second", cwd: "/home/user/repo" },
	];
	const pid = await runResumeSteps(
		processes,
		steps,
		"/workspace",
		10,
		(line) => {
			lines.push(line);
			if (/^resume: (exited|no outcome)/.test(line)) settle();
		},
		(active) => seenPids.push(active),
	);
	assert.equal(pid, "p1");
	await settled;
	assert.deepEqual(seenPids, ["p1", "p2"]);
	assert.deepEqual(launched, [
		{ cmd: "echo legacy-first", cwd: "/workspace" },
		{ cmd: steps[1], cwd: "/workspace" },
	]);
	assert.deepEqual(lines, ["slow1\n", "resume: continues in the background as p1", "done1\n", "done2\n", "resume: exited 0"]);
});

test("setup reruns unless the disk holds this instance's own finished setup", () => {
	const record = { name: "pylon-a", createdAt: "2027-01-01T00:00:00.000Z" } as SandboxRecord;
	const build = { name: "tpl-0123456789ab", createdAt: "2026-12-31T00:00:00.000Z" } as SandboxRecord;
	// A controller killed after its first checkpoint and before anything else: the disk alone says setup ran.
	assert.deepEqual(setupOnDisk(setupMarkerOf(record, undefined), record), {});
	assert.deepEqual(setupOnDisk(setupMarkerOf(record, "Setup exited 3"), record), { setupError: "Setup exited 3" });
	// Killed before it: the disk is the one setup ran on, a template's or none.
	assert.equal(setupOnDisk(setupMarkerOf(build, undefined), record), null, "a template's disk carries its build's setup, not the pylon's");
	assert.equal(setupOnDisk(null, record), null);
	assert.equal(setupOnDisk(setupMarkerOf({ ...record, createdAt: "2027-02-01T00:00:00.000Z" }, undefined), record), null, "an instance of the same name created again");
});

test("an intent reads back as the client wrote it, and any other shape is refused", async (t) => {
	const dir = await tempDir("nexus-intent-", t);
	const intentOf = async (intent: object) => {
		await writeFile(join(dir, "intent.json"), JSON.stringify(intent));
		return readIntent(dir);
	};
	assert.deepEqual(await intentOf({ prepare: false }), { prepare: false });
	assert.deepEqual(await intentOf({ prepare: true }), { prepare: true });
	await assert.rejects(intentOf({}));
	await assert.rejects(intentOf({ prepare: "yes" }));
	await assert.rejects(intentOf({ prepare: false, templates: true }));
});

test("an intent written before setup was recorded on the disk is refused", async (t) => {
	const dir = await tempDir("nexus-intent-", t);
	for (const intent of [{ prepare: false, fresh: false }, { prepare: false, fresh: false, setupError: "Setup exited 1" }, { prepare: false, fresh: true }]) {
		await writeFile(join(dir, "intent.json"), JSON.stringify(intent));
		await assert.rejects(readIntent(dir), `${JSON.stringify(intent)} was accepted`);
	}
});

test("only a boot that asks for nested virtualization runs the image's KVM step, and a guest it leaves without /dev/kvm fails the boot", async () => {
	const step = "/usr/local/libexec/nexus/nexus-kvm";
	const ordinary = fakeVm();
	await loadKvm(ordinary.vm, { cpus: 2, memoryGiB: 4 });
	assert.deepEqual(ordinary.commands, [], "an ordinary pylon keeps the guest without KVM modules");

	const verify = fakeVm();
	await loadKvm(verify.vm, { cpus: 2, memoryGiB: 4, nestedVirtualization: true });
	assert.deepEqual(verify.commands, [step]);

	const without = fakeVm(undefined, (cmd) => cmd === step);
	await assert.rejects(loadKvm(without.vm, { cpus: 2, memoryGiB: 4, nestedVirtualization: true }), /^Error: This pylon asked for nested virtualization, and its guest has no \/dev\/kvm\. Guest command exited 1/);

	const spec = { allowedHosts: [], secrets: {}, ssh: null, files: [], beforeSetupHooks: [], besideSetupHooks: [], publicUrls: {}, hostBridge: null };
	assert.equal(bootSchema.parse({ ...spec, resources: { cpus: 2, memoryGiB: 4, nestedVirtualization: true } }).resources.nestedVirtualization, true);
	assert.equal(bootSchema.parse({ ...spec, resources: { cpus: 2, memoryGiB: 4 } }).resources.nestedVirtualization, undefined);
	assert.throws(() => bootSchema.parse({ ...spec, resources: { cpus: 2, memoryGiB: 4, nestedVirtualization: false } }), "a pylon asks by setting it, so there is one way not to");
});

test("a boot hook whose end the guest never reports fails the boot at its deadline, with the hook named", async (t) => {
	const stopping = new AbortController();
	t.after(() => stopping.abort());
	const fake = fakeVm();
	const processes = new GuestProcesses(fake.vm, stopping.signal);
	await assert.rejects(runHooks(processes, ["echo 'herdr-core: running'"], 200), /^Error: Boot hook 1 of 1 did not finish within 0\.2 s, so the boot failed/);
	assert.ok(fake.commands.some((cmd) => cmd.includes("herdr-core: running")), "the hook was launched in the guest");
});

test("a boot hook whose launch the guest never answers fails the boot at the same deadline", async (t) => {
	const stopping = new AbortController();
	t.after(() => stopping.abort());
	const fake = fakeVm((path) => (path.endsWith("/worker.py") ? "answering" : undefined));
	const processes = new GuestProcesses(fake.vm, stopping.signal);
	await assert.rejects(runHooks(processes, ["true"], 200), /^Error: Boot hook 1 of 1 did not finish within 0\.2 s, so the boot failed/);
});

test("a boot hook that exits hookFailsBoot fails the boot with its last line, and any other exit does not", async () => {
	const exits = new Map([["1", 1], ["2", hookFailsBoot], ["3", 0]]);
	const launched: string[] = [];
	const processes = {
		launch: async (hook: string) => { launched.push(hook); return String(launched.length); },
		status: async (pid: string) => ({ pid, running: false, output: `hook ${pid} ran\nhook ${pid} says why\n`, exitCode: exits.get(pid) }),
	} as unknown as GuestProcesses;
	await assert.rejects(runHooks(processes, ["a", "b", "c"]), (error: Error) => error.message === "hook 2 says why");
	assert.deepEqual(launched, ["a", "b"], "the hooks after it do not run");
});

/**
 * Hooks that each run until the test ends them with an exit code, and the order the hooks and setup started and ended
 * in. The last line a hook prints is its name.
 */
function heldHooks() {
	const events: string[] = [];
	const ends = new Map<string, (exitCode: number) => void>();
	const processes = {
		launch: async (hook: string) => { events.push(`start ${hook}`); return hook; },
		status: (pid: string) => new Promise((resolve) => ends.set(pid, (exitCode) => { events.push(`end ${pid}`); resolve({ pid, running: false, output: `${pid}\n`, exitCode }); })),
	} as unknown as GuestProcesses;
	const launched = async (hook: string) => { while (!ends.has(hook)) await delay(1); };
	/** Ends the hook once it started, and lets the boot go on. */
	const end = async (hook: string, exitCode = 0) => {
		while (!ends.has(hook)) await delay(1);
		ends.get(hook)!(exitCode);
		await delay(1);
	};
	let finish!: () => void;
	const setup = () => {
		events.push("start setup");
		return new Promise<void>((resolve) => (finish = () => { events.push("end setup"); resolve(); }));
	};
	return { processes, events, end, launched, setup, finishSetup: () => finish() };
}

test("a template boot's checkout starts once beforeSetupHooks end, and runs beside besideSetupHooks", async () => {
	const h = heldHooks();
	const boot = hooksThenSetup(h.processes, ["keep", "dotfiles"], ["after"], h.setup, true);
	await h.end("keep");
	await h.end("dotfiles");
	await h.launched("after");
	assert.deepEqual(h.events.slice(0, 4), ["start keep", "end keep", "start dotfiles", "end dotfiles"]);
	assert.deepEqual(h.events.slice(4).sort(), ["start after", "start setup"], "the checkout starts with besideSetupHooks, not after them");
	await h.end("after");
	h.finishSetup();
	await boot;
	assert.deepEqual(h.events.slice(-2), ["end after", "end setup"]);
});

test("any other setup starts once every boot hook ends, and a hook that fails the boot fails it without waiting on a checkout beside it", async () => {
	const sequential = heldHooks();
	const boot = hooksThenSetup(sequential.processes, ["dotfiles"], ["after"], sequential.setup, false);
	await sequential.end("dotfiles");
	await sequential.end("after");
	sequential.finishSetup();
	await boot;
	assert.deepEqual(sequential.events, ["start dotfiles", "end dotfiles", "start after", "end after", "start setup", "end setup"]);

	const failing = heldHooks();
	const failed = hooksThenSetup(failing.processes, ["dotfiles"], ["after"], failing.setup, true);
	const rejected = assert.rejects(failed, (error: Error) => error.message === "after", "the boot fails with the hook's last line while the checkout still runs");
	await failing.end("dotfiles");
	await failing.end("after", hookFailsBoot);
	await rejected;
	assert.equal(failing.events.at(-1), "end after");
});

test("a boot hook's number counts every hook of the boot, also in a later run of the rest", async (t) => {
	const stopping = new AbortController();
	t.after(() => stopping.abort());
	const processes = new GuestProcesses(fakeVm().vm, stopping.signal);
	await assert.rejects(runHooks(processes, ["true"], 200, 2, 3), /^Error: Boot hook 3 of 3 did not finish within 0\.2 s/);
});

test("a repo holds a resume when .nexus/resume reads, holds none when the guest finds no such file, and one that cannot be read counts as held", async () => {
	const vm = (read: (path: string) => Promise<Buffer>) => ({ fs: { readFile: read } }) as unknown as Parameters<typeof holdsResume>[0];
	const signal = new AbortController().signal;
	const asked: string[] = [];
	assert.equal(await holdsResume(vm(async (path) => { asked.push(path); return Buffer.from("#!/bin/sh\n"); }), "/workspace", signal), true);
	assert.deepEqual(asked, ["/workspace/repo/.nexus/resume"]);
	assert.equal(await holdsResume(vm(async (path) => { throw new Error(`failed to read guest file '${path}': file_read_failed: FileNotFound`); }), "/workspace", signal), false);
	assert.equal(await holdsResume(vm(async () => { throw new Error("file_read_failed: IsDir"); }), "/workspace", signal), true);
});

test("the serial console keeps the guest's console and QEMU's own lines, and drops every other debug line", () => {
	const lines: string[] = [];
	const log = serialConsole((line) => lines.push(line));
	log("qemu", "stdout: [init] starting sandboxd");
	log("protocol", "exec_output stream=stdout bytes=12");
	log("qemu", "qemu-system-x86_64: terminating on signal 15");
	log("exec", "spawned 42");
	assert.deepEqual(lines, ["[init] starting sandboxd\n", "qemu-system-x86_64: terminating on signal 15\n"]);
});

/** A running instance on a fake VM whose file writes to paths `holds` names hold in `phase`. */
async function runningOnAFakeVm(t: { after(fn: () => Promise<void>): void }, holds: RegExp, phase: WritePhase, fails?: (cmd: string) => boolean, hangs?: (cmd: string) => boolean) {
	const dir = await tempDir("runtime-stop-", t);
	const fake = fakeVm((path) => (holds.test(path) ? phase : undefined), fails, hangs);
	const record = { name: "pylon-a", createdAt: "2027-01-01T00:00:00.000Z", config: { diskGiB: 8, workspace: "/workspace" } } as SandboxRecord;
	const spec = { resources: { cpus: 2, memoryGiB: 4 } } as BootSpec;
	return { dir, fake, runtime: new SandboxRuntime(dir, record, spec, { vm: fake.vm, settleMs: 300 }) };
}
const staged = /^\/var\/lib\/pi-sandbox\/staging\//;
const file = { path: "/home/user/notes.md", owner: "user", mode: 0o644, content: "notes\n" };
const writeFiles = { action: "write-files", name: "pylon-a", files: [file] } as Action;
const settles = (work: Promise<unknown>, ms: number) =>
	Promise.race([work.then(() => "settled", () => "settled"), delay(ms, "still waiting")]);

test("a stop refuses a file write still waiting for its turn, and then checkpoints", async (t) => {
	const { dir, fake, runtime } = await runningOnAFakeVm(t, staged, "queued");
	const writing = runtime.handle(writeFiles);
	void writing.catch(() => {});
	await fake.holding("/0");
	assert.equal(((await runtime.stop()) as { state: string }).state, "stopped");
	await assert.rejects(writing, /operation aborted/, "the write-files was refused, so none of its files were installed");
	assert.equal(fake.checkpoints.length, 1);
	await access(join(dir, "disk.qcow2"));
});

test("a stop turns the guest's disk cache back on and syncs it right before its checkpoint", async (t) => {
	const { fake, runtime } = await runningOnAFakeVm(t, /^$/, "queued");
	assert.equal(((await runtime.stop()) as { state: string }).state, "stopped");
	assert.equal(fake.checkpoints.length, 1);
	assert.deepEqual(fake.commands.slice(-2), ["echo 'write back' > /sys/block/vda/queue/write_cache", "sync"], "the sync reaches the node's disk, not only the guest's");
});

test("a stop that cannot turn the guest's disk cache back on never checkpoints, since its sync would not reach the node's disk", async (t) => {
	const { dir, fake, runtime } = await runningOnAFakeVm(t, /^$/, "queued", (cmd) => cmd.includes("write_cache"));
	await assert.rejects(runtime.stop(), /Stop failed before its checkpoint completed/);
	assert.equal(fake.checkpoints.length, 0);
	assert.equal(fake.commands.at(-1), "echo 'write back' > /sys/block/vda/queue/write_cache");
	await assert.rejects(access(join(dir, "disk.qcow2")));
});

test("a stop refuses a file write still sending its data, and then checkpoints", async (t) => {
	const { fake, runtime } = await runningOnAFakeVm(t, staged, "sending");
	const writing = runtime.handle(writeFiles);
	void writing.catch(() => {});
	await fake.holding("/0");
	assert.equal(((await runtime.stop()) as { state: string }).state, "stopped");
	await assert.rejects(writing, /operation aborted/);
	assert.equal(fake.checkpoints.length, 1);
});

test("a stop whose file write is answered within the wait checkpoints with the write installed", async (t) => {
	const { fake, runtime } = await runningOnAFakeVm(t, staged, "answering");
	const writing = runtime.handle(writeFiles);
	void writing.catch(() => {});
	await fake.holding("/0");
	const stop = runtime.stop();
	fake.answer();
	assert.equal(((await stop) as { state: string }).state, "stopped");
	assert.deepEqual(await writing, { paths: ["/home/user/notes.md"] });
	assert.equal(fake.checkpoints.length, 1);
});

test("a stop never checkpoints under a file write that still awaits the guest's answer, and closes the VM", async (t) => {
	const { fake, runtime } = await runningOnAFakeVm(t, staged, "answering");
	const writing = runtime.handle(writeFiles);
	void writing.catch(() => {});
	await fake.holding("/0");
	await assert.rejects(runtime.stop(), /Stop failed before its checkpoint completed/);
	assert.deepEqual(fake.checkpoints, [], "a checkpoint would keep a half-installed write");
	assert.deepEqual(fake.closed, ["vm"]);
	await assert.rejects(writing, /sandbox closed/, "the close ended the write, so its request does not hang");
});

test("a stop under a command's kill write that holds the file slot closes the VM at its deadline, not behind the write", async (t) => {
	const { fake, runtime } = await runningOnAFakeVm(t, /\/kill$/, "answering");
	const { pid } = (await runtime.handle({ action: "exec", name: "pylon-a", cmd: "sleep 600", timeoutMs: 0 } as Action)) as { pid: string };
	const killing = runtime.handle({ action: "exec-kill", name: "pylon-a", pid } as Action);
	void killing.catch(() => {});
	await fake.holding("/kill");
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const stop = runtime.stop();
	let settled = false;
	void stop.then(() => { settled = true; }, () => { settled = true; });
	t.mock.timers.tick(300);
	for (const deadline = performance.now() + 60_000; !settled && performance.now() < deadline;) await new Promise((resolve) => setImmediate(resolve));
	assert.ok(settled, "the stop settled once its 300 ms settle wait ended, not behind the write for its guest commands' 40 s each, and the 60 s of real time only ends a hang");
	assert.deepEqual(fake.closed, ["vm"]);
	await assert.rejects(stop, /Stop failed before its checkpoint completed/);
	assert.deepEqual(fake.checkpoints, []);
	await assert.rejects(killing, /sandbox closed/);
});

/** `count` guest commands that each read a file, as a probe's reads do. */
const reading = (vm: Parameters<typeof execute>[0], count: number, timeoutMs = 10000) =>
	Array.from({ length: count }, (_, i) => execute(vm, `head -c 65537 /tmp/${i}`, "/", timeoutMs));

/** Waits, in real time, until `count` reads have reached the guest, so each one's deadline is set before a mocked clock moves. */
async function reached(fake: { commands: string[] }, count: number) {
	for (const hang = performance.now() + 60_000; fake.commands.filter((cmd) => cmd.startsWith("head -c")).length < count;) {
		assert.ok(performance.now() < hang, "60 s of real time only ends a hang");
		await new Promise((resolve) => setImmediate(resolve));
	}
}

test("reads queued behind a file write take at most 48 of the guest's 64 command slots, and the rest wait for one", async (t) => {
	const { fake, runtime } = await runningOnAFakeVm(t, staged, "answering");
	const writing = runtime.handle(writeFiles);
	await fake.holding("/0");
	const reads = reading(fake.vm, 65);
	assert.ok((await Promise.all(reads.map((read) => settles(read, 200)))).every((outcome) => outcome === "still waiting"), `no read failed behind the write, but the guest refused ${fake.refused.length} as full`);
	fake.answer();
	await writing;
	assert.equal((await Promise.allSettled(reads)).filter((read) => read.status === "fulfilled").length, 65);
	assert.deepEqual(fake.refused, []);
	assert.equal(fake.peak, 48);
});

test("reads against a guest that stopped answering take at most 48 of its 64 command slots, and the rest wait for one", async (t) => {
	const { fake, runtime } = await runningOnAFakeVm(t, /^$/, "queued", undefined, (cmd) => cmd.startsWith("head -c"));
	const reads = reading(fake.vm, 70);
	assert.ok((await Promise.all(reads.map((read) => settles(read, 200)))).every((outcome) => outcome === "still waiting"), `no read failed while the guest held them, but the guest refused ${fake.refused.length} as full`);
	assert.equal(fake.peak, 48);
	fake.answer();
	await delay(50);
	fake.answer();
	assert.equal((await Promise.allSettled(reads)).filter((read) => read.status === "fulfilled").length, 70, "each waiting read ran once a slot freed");
	assert.deepEqual(fake.refused, [], "the guest never refused a command as full");
	assert.equal(fake.peak, 48);
	assert.equal(((await runtime.stop()) as { state: string }).state, "stopped");
});

test("a stop refuses the reads still waiting for a command slot, so they never take the slots its own commands need", async (t) => {
	const { fake, runtime } = await runningOnAFakeVm(t, /^$/, "queued", undefined, (cmd) => cmd.startsWith("head -c"));
	const reads = reading(fake.vm, 70);
	for (const read of reads) void read.catch(() => {});
	await delay(50);
	const stop = runtime.stop();
	fake.answer();
	assert.equal(((await stop) as { state: string }).state, "stopped");
	const outcomes = await Promise.allSettled(reads);
	assert.equal(outcomes.filter((read) => read.status === "fulfilled").length, 48, "the reads the guest ran were answered within the stop's wait");
	for (const read of outcomes.slice(48)) assert.match(String((read as PromiseRejectedResult).reason), /the VM stopped running while it waited for a command slot/);
	assert.deepEqual(fake.refused, []);
	assert.equal(fake.peak, 48);
	assert.equal(fake.checkpoints.length, 1);
});

test("a stop checkpoints although reads whose waits ran out still hold command slots the guest never answered", async (t) => {
	const { dir, fake, runtime } = await runningOnAFakeVm(t, /^$/, "queued", undefined, (cmd) => cmd.startsWith("head -c"));
	// Each read's wait ends 10 s after its 0 s timeout.
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const waiting = reading(fake.vm, 64, 0);
	await reached(fake, 48);
	t.mock.timers.tick(10000);
	const reads = await Promise.allSettled(waiting);
	t.mock.timers.reset();
	assert.ok(reads.every((read) => read.status === "rejected"), "the guest answered none of them");
	assert.equal(((await runtime.stop()) as { state: string }).state, "stopped");
	assert.deepEqual(fake.refused, [], "the stop's own commands found room");
	assert.equal(fake.checkpoints.length, 1);
	await access(join(dir, "disk.qcow2"));
});

test("a guest whose commands got no answer three times in a row reports it is not answering, until a command is answered", async (t) => {
	const { fake, runtime } = await runningOnAFakeVm(t, /^$/, "queued", undefined, (cmd) => cmd.startsWith("head -c") || cmd.includes("/environ"));
	const inspect = async () => ((await runtime.handle({ action: "inspect", name: "pylon-a" } as Action)) as { status: { notAnswering?: { since: string; timeouts: number } } }).status;
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
	const started = Date.now();
	const two = reading(fake.vm, 2, 0);
	await reached(fake, 2);
	t.mock.timers.tick(10000);
	for (const read of await Promise.allSettled(two)) assert.equal(read.status, "rejected");
	assert.equal((await inspect()).notAnswering, undefined, "two timeouts are not yet a guest that does not answer");
	const third = assert.rejects(reading(fake.vm, 1, 0)[0]!, /got no answer/);
	await reached(fake, 3);
	t.mock.timers.tick(10000);
	await third;
	const { notAnswering } = await inspect();
	assert.ok(notAnswering !== undefined && notAnswering.timeouts === 3, `the status says the guest is not answering: ${JSON.stringify(notAnswering)}`);
	assert.ok(Math.abs(Date.parse(notAnswering.since) - started) < 1000, "since the first of them started");
	t.mock.timers.reset();
	fake.answer();
	await delay(50);
	assert.deepEqual((await inspect()).notAnswering, notAnswering, "late answers and the kill's own answer do not clear it");
	assert.equal((await execute(fake.vm, "true", "/", 1000)).exitCode, 0);
	assert.equal((await inspect()).notAnswering, undefined, "an answered command clears it");
	fake.answer();
});

/** Opens the guest terminal, a real listener on the host, and closes it after the test even when the code under test does not. */
async function openTerminal(runtime: SandboxRuntime, t: { after(fn: () => Promise<void>): void }) {
	const reply = await runtime.handle({ action: "shell", name: "pylon-a", user: "user" } as Action);
	t.after(async () => void (await runtime.handle({ action: "destroy", name: "pylon-a", confirm: "pylon-a" } as Action)));
	return reply;
}

test("the shell reply is the guest terminal's SSH access and nothing else", async (t) => {
	const { runtime } = await runningOnAFakeVm(t, /^$/, "queued");
	const reply = (await openTerminal(runtime, t)) as { name: string; access: { user: string; port: number; identityFile: string } };
	assert.deepEqual(Object.keys(reply), ["name", "access"]);
	assert.deepEqual({ ...reply.access, port: 0 }, { user: "user", port: 0, identityFile: "/nonexistent/key" });
	assert.equal(reply.name, "pylon-a");
});

test("a stop that closes the VM at its deadline first closes the guest terminal, which the VM's close would wait on", async (t) => {
	const { fake, runtime } = await runningOnAFakeVm(t, staged, "answering");
	await openTerminal(runtime, t);
	const writing = runtime.handle(writeFiles);
	void writing.catch(() => {});
	await fake.holding("/0");
	await assert.rejects(runtime.stop(), /Stop failed before its checkpoint completed/);
	assert.deepEqual(fake.closed, ["ssh", "vm"]);
});

test("a stop whose status cannot be saved still closes the guest terminal before the VM", async (t) => {
	const { dir, fake, runtime } = await runningOnAFakeVm(t, staged, "answering");
	await openTerminal(runtime, t);
	// Renaming the saved status onto a directory fails, as a full disk would.
	await mkdir(join(dir, "status.json"));
	await assert.rejects(runtime.stop(), /Stop failed before its checkpoint completed/);
	assert.deepEqual(fake.closed, ["ssh", "vm"]);
});

test("a failed controller whose status cannot be saved still closes the guest terminal and the VM", async (t) => {
	const { dir, fake, runtime } = await runningOnAFakeVm(t, staged, "answering");
	await openTerminal(runtime, t);
	await mkdir(join(dir, "status.json"));
	await assert.rejects(runtime.fail(new Error("the guest stopped answering")));
	assert.deepEqual(fake.closed, ["ssh", "vm"]);
});

test("a claim that fails while it specializes the standby fails the controller and closes the VM, rather than leaving it starting", async (t) => {
	const dir = await tempDir("runtime-claim-", t);
	const fake = fakeVm(undefined, (cmd) => cmd.startsWith("mkdir -p -m 700 "));
	const spec = {
		resources: { cpus: 2, memoryGiB: 4 },
		allowedHosts: [], secrets: {}, ssh: null, files: [], beforeSetupHooks: [], besideSetupHooks: [], publicUrls: {}, hostBridge: null,
	} satisfies BootSpec;
	const standby = { name: "standby-a", createdAt: "2027-01-01T00:00:00.000Z", config: { diskGiB: 8, workspace: "/workspace" } } as SandboxRecord;
	const runtime = new SandboxRuntime(dir, standby, spec, { vm: fake.vm, settleMs: 300, state: "standby", mutableNetwork: mutableNetworkOptions(spec, standby.name) });
	const close = fake.vm.close.bind(fake.vm);
	let closing: (() => void) | undefined;
	fake.vm.close = () => new Promise<void>((accept) => (closing = accept)).then(close);
	const claiming = runtime.claim(dir, { ...standby, name: "pylon-a" }, spec);
	let ended = false;
	void claiming.catch(() => {}).finally(() => (ended = true));
	while (closing === undefined && !ended) await delay(5);
	assert.equal(runtime.retired, false, "an action refused while the VM closes does not retire the controller yet");
	closing?.();
	await assert.rejects(claiming, /Guest command exited 1/);
	assert.equal(JSON.parse(await readFile(join(dir, "status.json"), "utf8")).state, "failed");
	assert.deepEqual(fake.closed, ["vm"]);
	assert.equal(runtime.retired, true, "the controller retires, as one whose boot failed does");
});

test("a stop queued behind a destroy does nothing, since the VM is already gone", async (t) => {
	const { fake, runtime } = await runningOnAFakeVm(t, /^$/, "queued");
	await runtime.handle({ action: "destroy", name: "pylon-a", confirm: "pylon-a" } as Action);
	await runtime.stop();
	assert.deepEqual(fake.closed, ["vm"]);
	assert.equal(fake.checkpoints.length, 0);
	assert.equal(runtime.retired, false);
});

test("update-secret swaps a granted secret's new value into the running VM's requests, still only toward its own hosts", async () => {
	const spec = {
		resources: { cpus: 2, memoryGiB: 4 },
		allowedHosts: ["api.openai.com", "github.com"],
		secrets: { NEXUS_CHATGPT_TOKEN: { hosts: ["api.openai.com"], value: "first-token" } },
		ssh: null, files: [], beforeSetupHooks: [], besideSetupHooks: [], publicUrls: {}, hostBridge: null,
	} satisfies BootSpec;
	const record = { name: "pylon-a", createdAt: "2027-01-01T00:00:00.000Z", config: { diskGiB: 8, workspace: "/workspace" } } as SandboxRecord;
	const network = networkOptions(spec, record.name);
	const runtime = new SandboxRuntime("/nonexistent", record, spec, { vm: fakeVm().vm, settleMs: 300, network });
	const placeholder = network.placeholders.NEXUS_CHATGPT_TOKEN!;
	const sent = async (host: string) => {
		const request = await network.httpHooks!.onRequest!(new Request(`https://${host}/v1/responses`, { method: "POST", headers: { authorization: `Bearer ${placeholder}` } }));
		assert.ok(request instanceof Request);
		return request.headers.get("authorization");
	};
	const update = (secret: string, value: string) => runtime.handle({ action: "update-secret", name: "pylon-a", secret, value });

	assert.equal(await sent("api.openai.com"), "Bearer first-token");
	assert.deepEqual(await update("NEXUS_CHATGPT_TOKEN", "second-token"), { held: true });
	assert.equal(await sent("api.openai.com"), "Bearer second-token");
	await assert.rejects(sent("github.com"), { status: 403 }, "another host gets neither value");

	assert.deepEqual(await update("STRIPE_KEY", "sk_live_new"), { held: false }, "a secret the boot did not grant is not held, and not an error");
	assert.equal(await sent("api.openai.com"), "Bearer second-token");
});

test("selectVmm defaults to qemu and honors opt-in krun only when compatible", () => {
	const capable = {
		nestedVirtualization: false,
		image: "/images/pylon",
		platform: "linux" as const,
		arch: "x64",
		hasKvm: () => true,
		hasKrunRunner: () => true,
		imageHasKrun: () => true,
	};
	assert.equal(selectVmm(capable), "qemu", "defaults to qemu without explicit opt-in");
	assert.equal(selectVmm({ ...capable, envVmm: "krun" }), "krun", "explicit opt-in uses krun when host and image support it");
	assert.equal(selectVmm({ ...capable, envVmm: "qemu" }), "qemu", "operator override forces qemu");
	assert.equal(selectVmm({ ...capable, nestedVirtualization: true, envVmm: "krun" }), "qemu", "nested virtualization requires qemu");
	assert.equal(selectVmm({ ...capable, envVmm: "krun", checkpoint: { compatibleVmm: ["qemu", "krun"] } }), "krun");
	assert.equal(selectVmm({ ...capable, envVmm: "krun", checkpoint: { compatibleVmm: ["qemu"] } }), "qemu", "qemu-only checkpoint stays on qemu");
	assert.equal(selectVmm({ ...capable, envVmm: "krun", checkpoint: {} }), "qemu", "legacy checkpoint without compatibleVmm stays on qemu");
	assert.equal(selectVmm({ ...capable, envVmm: "krun", imageHasKrun: () => false }), "qemu", "image without krunKernel falls back to qemu");
	assert.equal(selectVmm({ ...capable, envVmm: "krun", hasKvm: () => false }), "qemu", "Linux host without /dev/kvm falls back to qemu");
	assert.equal(selectVmm({ ...capable, envVmm: "krun", hasKrunRunner: () => false }), "qemu", "missing or unusable krun runner falls back to qemu");
	assert.equal(selectVmm({ ...capable, envVmm: "krun", platform: "darwin", arch: "arm64", hasKvm: () => false }), "krun", "macOS uses HVF instead of /dev/kvm");
});

test("sandboxOptionsFor omits QEMU-only flags for krun and enables quiet fast boot for qemu", () => {
	assert.deepEqual(sandboxOptionsFor("krun", "/images/pylon", "linux", "x64"), {
		vmm: "krun",
		imagePath: "/images/pylon",
		debug: ["protocol"],
	});
	assert.deepEqual(sandboxOptionsFor("qemu", "/images/pylon", "linux", "x64"), {
		vmm: "qemu",
		accel: "kvm",
		append: "console=ttyS0 quiet loglevel=3 rcupdate.rcu_expedited=1 no_timer_check tsc=reliable initcall_blacklist=cmos_init initramfs_async=1",
		imagePath: "/images/pylon",
		debug: ["protocol"],
	});
	assert.deepEqual(sandboxOptionsFor("qemu", undefined, "darwin", "arm64"), {
		vmm: "qemu",
		accel: "hvf",
		append: "console=ttyAMA0 quiet loglevel=3 rcupdate.rcu_expedited=1 initramfs_async=1",
		debug: ["protocol"],
	});
});

test("vmMemory never hands QEMU exactly 2048 MiB, and gives every other size in whole GiB", () => {
	assert.equal(vmMemory(2), "2047M");
	assert.equal(vmMemory(1), "1G");
	assert.equal(vmMemory(3), "3G");
	assert.equal(vmMemory(16), "16G");
});

test("qcow2VirtualSizeBytes and rootfsOptionsFor skip redundant resize when resumed disk already meets diskGiB", async (t) => {
	const dir = await tempDir("qcow2-size-", t);
	const disk = join(dir, "disk.qcow2");
	const header = Buffer.alloc(64);
	header.write("QFI\xfb", 0, "latin1");
	header.writeBigUInt64BE(10n * (1n << 30n), 24);
	await writeFile(disk, header);
	assert.equal(qcow2VirtualSizeBytes(disk), 10n * (1n << 30n));
	assert.deepEqual(rootfsOptionsFor(10, disk), { mode: "cow" }, "already 10 GiB skips resize");
	assert.deepEqual(rootfsOptionsFor(8, disk), { mode: "cow" }, "larger disk skips resize");
	assert.deepEqual(rootfsOptionsFor(12, disk), { mode: "cow", size: "12G" }, "growing disk keeps size");
	assert.deepEqual(rootfsOptionsFor(10, undefined), { mode: "cow", size: "10G" }, "fresh boot keeps size");

	const bad = join(dir, "not-qcow2");
	await writeFile(bad, Buffer.alloc(64));
	assert.equal(qcow2VirtualSizeBytes(bad), null);
	assert.deepEqual(rootfsOptionsFor(10, bad), { mode: "cow", size: "10G" }, "unreadable header falls back safely");
});

test("direct-exec runs as user via timeout+setpriv with bounded 64 KiB output and timeout detection", async () => {
	const { directAsUser } = await import("./guest.ts");
	const calls: { argv: string[]; env: Record<string, string> | undefined }[] = [];
	let mode: "ok" | "big" | "timeout" = "ok";
	const vm = {
		async exec(argv: string[], opts?: { env?: Record<string, string>; stdout?: NodeJS.WritableStream; stderr?: NodeJS.WritableStream }) {
			calls.push({ argv, env: opts?.env });
			if (mode === "timeout") return { exitCode: 124, stdout: "", stderr: "" };
			if (mode === "big") {
				opts?.stdout?.write(Buffer.alloc(70_000, 0x61));
				opts?.stderr?.write(Buffer.from("err"));
			} else {
				opts?.stdout?.write(Buffer.from("hello\n"));
				opts?.stderr?.write(Buffer.from("warn\n"));
			}
			opts?.stdout?.end();
			opts?.stderr?.end();
			return { exitCode: 0, stdout: "", stderr: "" };
		},
	} as unknown as import("@earendil-works/gondolin").VM;

	const ok = await directAsUser(vm, ["cat", "/proc/net/tcp"], 3000);
	assert.deepEqual(ok, { exitCode: 0, output: "hello\nwarn\n", truncated: false });
	assert.deepEqual(calls[0]!.argv, ["timeout", "-k", "1", "3", "setpriv", "--reuid=user", "--regid=user", "--init-groups", "--", "cat", "/proc/net/tcp"]);
	assert.equal(calls[0]!.env?.HOME, "/home/user");
	assert.equal(calls[0]!.env?.USER, "user");

	mode = "big";
	const big = await directAsUser(vm, ["cat", "/dev/zero"], 1500);
	assert.equal(big.truncated, true);
	assert.equal(big.output.length, 65536);

	mode = "timeout";
	assert.deepEqual(await directAsUser(vm, ["sleep", "10"], 1000), { exitCode: null, output: "", truncated: false });
});
