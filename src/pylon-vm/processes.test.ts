import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import type { VM } from "@earendil-works/gondolin";
import { fakeVm, fileNotFound } from "../test-support/fake-vm.ts";
import { tempDir } from "../test-support/kit.ts";
import { GuestProcesses, SupervisorDied } from "./processes.ts";

/** The work's error, or "answered". The deadline only ends a hang: a loaded suite can take seconds over what takes milliseconds alone. */
const outcome = (work: Promise<unknown>) =>
	Promise.race([work.then(() => "answered", (err: unknown) => err), delay(60_000, "still waiting", { ref: false })]);

test("a status wait on a running command ends as soon as the controller stops, so the stop can settle it", async () => {
	const stopping = new AbortController();
	const fake = fakeVm();
	const processes = new GuestProcesses(fake.vm, stopping.signal);
	const pid = await processes.launch("sleep 600", "/");
	const waiting = processes.status(pid, 60_000);
	while (!fake.reads.some((path) => path.endsWith("/done"))) await delay(10);
	const reason = new Error("the controller is stopping");
	stopping.abort(reason);
	assert.equal(await outcome(waiting), reason, "the wait went on after the stop, so the stop would close the VM under it or wait out its 60 s");
});

test("a file read that the closing VM never answers ends as soon as the controller stops", async () => {
	const stopping = new AbortController();
	const { vm } = fakeVm();
	let reading = false;
	// Gondolin's file read ends when its signal aborts, and one that reaches a VM as it closes is never answered.
	vm.fs.readFile = (async (path: string, options?: { signal?: AbortSignal }) => {
		if (path.endsWith("/pid")) return Buffer.from("42");
		if (path.endsWith("/done")) throw fileNotFound(path);
		reading = true;
		const signal = options?.signal;
		return await new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
	}) as VM["fs"]["readFile"];
	const processes = new GuestProcesses(vm, stopping.signal);
	const pid = await processes.launch("sleep 600", "/");
	// A status that does not wait goes straight to reading the command's output.
	const waiting = processes.status(pid, 0);
	while (!reading) await delay(10);
	const reason = new Error("the controller is stopping");
	stopping.abort(reason);
	assert.equal(await outcome(waiting), reason, "the read went on after the stop, so the stop would close the VM under it");
});

test("a file write waiting for its turn ends as soon as the controller stops, so it never reaches a closing VM", async () => {
	const stopping = new AbortController();
	const fake = fakeVm((path) => (path.endsWith("/kill") ? "queued" : undefined));
	const processes = new GuestProcesses(fake.vm, stopping.signal);
	const killing = processes.kill(await processes.launch("sleep 600", "/"));
	await fake.holding("/kill");
	stopping.abort(new Error("the controller is stopping"));
	const settled = await outcome(killing);
	assert.ok(settled instanceof Error && settled.message === "operation aborted", `the write went on waiting: ${String(settled)}`);
});

/**
 * A guest whose command files are `files`, keyed by name, and missing otherwise. `onRead` runs on each read of a file
 * before it answers. It counts the guest commands it runs and the writes of the worker.
 */
function guest(files: Map<string, string>, onRead: (name: string) => void = () => {}) {
	const { vm } = fakeVm();
	const counts = { execs: 0, workerWrites: 0 };
	vm.exec = (async () => {
		counts.execs++;
		return { exitCode: 0, stdout: "", stderr: "" };
	}) as unknown as VM["exec"];
	vm.fs.readFile = (async (path: string) => {
		const name = path.slice(path.lastIndexOf("/") + 1);
		onRead(name);
		const content = files.get(name);
		if (content === undefined) throw fileNotFound(path);
		return Buffer.from(content);
	}) as unknown as VM["fs"]["readFile"];
	vm.fs.writeFile = (async (path: string) => {
		if (path.endsWith("/worker.py")) counts.workerWrites++;
	}) as unknown as VM["fs"]["writeFile"];
	return Object.assign(vm, { counts });
}
const exited = (exitCode: number) => JSON.stringify({ exitCode, truncated: false });

test("a status that rereads done after its supervisor exited is not cut short by another status consuming the end", async () => {
	const files = new Map([["pid", "1576"], ["output", "fetched\n"]]);
	let exitedAt: "running" | "exited" | "reread" = "running";
	let rereading: () => void = () => {};
	const reread = new Promise<void>((started) => { rereading = started; });
	let release: () => void = () => {};
	const released = new Promise<void>((go) => { release = go; });
	const vm = guest(files);
	vm.fs.readFile = (async (path: string) => {
		const name = path.slice(path.lastIndexOf("/") + 1);
		// The reread after the supervisor was found gone waits until the other status has had its chance.
		if (name === "done" && exitedAt === "exited") { exitedAt = "reread"; rereading(); await released; }
		const content = files.get(name);
		if (content === undefined) throw fileNotFound(path);
		return Buffer.from(content);
	}) as unknown as VM["fs"]["readFile"];
	vm.fs.deleteFile = (async () => { files.clear(); }) as unknown as VM["fs"]["deleteFile"];
	vm.exec = (async (argv: string[]) => {
		if (argv[0] === "/bin/sh") return { exitCode: 0, stdout: "1577\n", stderr: "" };
		// It wrote done and exited between the wait's last read and this check.
		if (argv[0] === "grep") { files.set("done", exited(0)); exitedAt = "exited"; return { exitCode: 1, stdout: "", stderr: "" }; }
		return { exitCode: 0, stdout: "", stderr: "" };
	}) as unknown as VM["exec"];
	const processes = new GuestProcesses(vm, new AbortController().signal);
	const pid = await processes.launch("git fetch --quiet origin main", "/home/user/workspace");
	const first = processes.status(pid, 0);
	await reread;
	const second = processes.status(pid, 0);
	await delay(50);
	release();
	assert.deepEqual(await outcome(first), "answered", "the reread saw done, which no other status consumed under it");
	assert.equal((await second).exitCode, 0);
});

test("a command whose supervisor died before it wrote done, as on a full disk, ends as failed and names the disk, and one whose supervisor runs is still running", async () => {
	const files = new Map([["pid", "1576"], ["output", ""]]);
	const vm = guest(files);
	let supervisorRuns = true;
	vm.exec = (async (argv: string[]) => {
		if (argv[0] === "/bin/sh") return { exitCode: 0, stdout: "1577\n", stderr: "" };
		if (argv[0] === "grep") return { exitCode: supervisorRuns && argv.at(-1) === "/proc/1577/cmdline" ? 0 : 1, stdout: "", stderr: "" };
		if (argv[0] === "df") return { exitCode: 0, stdout: "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda 10255636 10255636 0 100% /\n", stderr: "" };
		return { exitCode: 0, stdout: "", stderr: "" };
	}) as unknown as VM["exec"];
	const processes = new GuestProcesses(vm, new AbortController().signal);
	const pid = await processes.launch("git fetch --quiet origin", "/home/user/workspace");
	assert.equal((await processes.status(pid, 0)).running, true, "a supervisor that runs is waited on");
	supervisorRuns = false;
	await assert.rejects(processes.status(pid, 0), (err: unknown) => err instanceof SupervisorDied
		&& err.message === "The guest's command supervisor exited before it recorded how the command ended, so the command is taken as failed: its disk has 0.0 of 9.8 GiB free. A full disk ends it so");
});

test("a launch and a status of the finished command run one guest command, the launcher, and the worker is written once for two launches", async () => {
	const files = new Map([["pid", "42"], ["output", "hello\n"], ["done", exited(0)]]);
	const vm = guest(files);
	const processes = new GuestProcesses(vm, new AbortController().signal);
	const status = await processes.status(await processes.launch("echo hello", "/"), 0);
	assert.deepEqual(status, { pid: status.pid, running: false, output: "hello\n", exitCode: 0, truncated: false });
	assert.equal(vm.counts.execs, 1, "only the launcher started a guest process");
	await processes.launch("echo again", "/");
	assert.equal(vm.counts.workerWrites, 1);
	assert.equal(vm.counts.execs, 2);
});

test("a command without its done file is still running, with the output so far", async () => {
	const files = new Map([["pid", "42"], ["output", "partial"]]);
	const processes = new GuestProcesses(guest(files), new AbortController().signal);
	const pid = await processes.launch("sleep 600", "/");
	assert.deepEqual(await processes.status(pid, 0), { pid, running: true, output: "partial", truncated: false });
});

test("a read of a command's file that fails for another reason than a missing file fails the status", async () => {
	const files = new Map([["pid", "42"]]);
	const vm = guest(files, (name) => {
		if (name === "output") throw new Error("failed to read guest file: file_read_failed: AccessDenied");
	});
	const processes = new GuestProcesses(vm, new AbortController().signal);
	const pid = await processes.launch("sleep 600", "/");
	await assert.rejects(processes.status(pid, 0), /AccessDenied/);
});

test("a worker whose write failed is written again by the next launch", async () => {
	const vm = guest(new Map([["pid", "42"]]));
	let fail = true;
	vm.fs.writeFile = (async () => {
		vm.counts.workerWrites++;
		if (fail) throw new Error("operation aborted");
	}) as unknown as VM["fs"]["writeFile"];
	const processes = new GuestProcesses(vm, new AbortController().signal);
	await assert.rejects(processes.launch("true", "/"), /operation aborted/);
	fail = false;
	await processes.launch("true", "/");
	assert.equal(vm.counts.workerWrites, 2);
});

test("a command that finishes silently between the launcher's checks for its pid and its end launches and reports its exit", async () => {
	const files = new Map<string, string>();
	const vm = guest(files, (name) => {
		if (name !== "pid" || files.size) return;
		files.set("pid", "42").set("output", "").set("done", exited(0));
	});
	const processes = new GuestProcesses(vm, new AbortController().signal);
	const pid = await processes.launch("herdr pane run", "/");
	const status = await processes.status(pid, 0);
	assert.equal(status.running, false);
	assert.equal(status.exitCode, 0);
});

test("a command the guest could not spawn fails its launch with the exit code and the reason", async () => {
	const files = new Map([
		["done", exited(127)],
		["output", "No such file or directory: 'x'"],
	]);
	const processes = new GuestProcesses(guest(files), new AbortController().signal);
	await assert.rejects(processes.launch("x", "/missing"), /could not start.*127.*No such file or directory: 'x'/s);
});

test("a finished command's status is answered although forgetting older handles fails on another one's read", async (t) => {
	t.mock.method(console, "error", () => {});
	const done = new Set<string>();
	const { vm } = fakeVm();
	vm.fs.readFile = (async (path: string) => {
		if (path.endsWith("/pid")) return Buffer.from("42");
		if (path.endsWith("/output")) return Buffer.from("out");
		if (path.endsWith("/done") && done.has(path)) return Buffer.from(exited(0));
		if (path.endsWith("/done") && done.size > 0) throw new Error("failed to read guest file: file_read_failed: InputOutput");
		throw fileNotFound(path);
	}) as unknown as VM["fs"]["readFile"];
	const processes = new GuestProcesses(vm, new AbortController().signal);
	const pids = [];
	for (let i = 0; i < 129; i++) pids.push(await processes.launch("sleep 600", "/"));
	const last = pids.at(-1)!;
	done.add(`/var/lib/pi-sandbox/commands/${last}/done`);
	assert.deepEqual(await processes.status(last, 0), { pid: last, running: false, output: "out", exitCode: 0, truncated: false });
});

test("worker.py compiles under python3 -S and receives structured user, script and cwd without parsing runuser", async () => {
	let workerSource = "";
	const launched: string[][] = [];
	const files = new Map([["pid", "42"], ["done", exited(0)], ["output", ""]]);
	const vm = guest(files);
	const origExec = vm.exec.bind(vm);
	vm.exec = (async (argv: string[], opts: unknown) => {
		launched.push(argv);
		return origExec(argv, opts as Parameters<VM["exec"]>[1]);
	}) as unknown as VM["exec"];
	vm.fs.writeFile = (async (path: string, data: string | Buffer) => {
		if (path.endsWith("/worker.py")) workerSource = data.toString("utf8");
	}) as unknown as VM["fs"]["writeFile"];
	const processes = new GuestProcesses(vm, new AbortController().signal);
	await processes.launch({ user: "user", script: "echo 'hello world' && printf '%s' \"it's\"", cwd: "/home/user/app" }, "/");
	assert.ok(!workerSource.includes("parse_runuser_login"), "worker.py no longer parses runuser strings");
	const call = launched.at(-1)!;
	assert.equal(call.at(-6), "echo 'hello world' && printf '%s' \"it's\"");
	assert.equal(call.at(-5), "/home/user/app");
	assert.equal(call.at(-1), "user");
	execFileSync("python3", ["-S", "-c", "import ast, sys; ast.parse(sys.argv[1])", workerSource], { encoding: "utf8" });
});

test("worker.py fails with exitCode 127 and does not run the command when the requested user does not exist", async (t) => {
	const dir = await tempDir("nexus-worker-unknown-user-", t);
	let workerSource = "";
	const files = new Map([["pid", "42"], ["done", exited(0)], ["output", ""]]);
	const vm = guest(files);
	vm.fs.writeFile = (async (path: string, data: string | Buffer) => {
		if (path.endsWith("/worker.py")) workerSource = data.toString("utf8");
	}) as unknown as VM["fs"]["writeFile"];
	const processes = new GuestProcesses(vm, new AbortController().signal);
	await processes.launch({ user: "user", script: "true", cwd: dir }, dir);
	const workerFile = join(dir, "worker.py");
	writeFileSync(workerFile, workerSource, "utf8");
	const marker = join(dir, "ran");
	execFileSync("python3", ["-S", workerFile, `touch ${marker}`, dir, dir, "false", "5", "no-such-nexus-user-999"], { encoding: "utf8" });
	assert.deepEqual(JSON.parse(readFileSync(join(dir, "done"), "utf8")), { exitCode: 127, truncated: false });
	assert.match(readFileSync(join(dir, "output"), "utf8"), /Unknown user: no-such-nexus-user-999/);
	assert.equal(existsSync(marker), false, "command must not execute when requested user cannot be resolved");
});

const fileRpcLatencyMs = 10;

async function pruneWhileReading() {
	const files = new Map<string, string>();
	const writes: string[] = [];
	let probing: () => void = () => {};
	const probed = new Promise<void>((started) => { probing = started; });
	let release: () => void = () => {};
	const released = new Promise<void>((go) => { release = go; });
	let pruneRead: () => void = () => {};
	const pruneReadAll = new Promise<void>((read) => { pruneRead = read; });
	const { vm } = fakeVm();
	let oldest = "";
	let held = false;
	let readsSinceHeld = 0;
	vm.exec = (async () => ({ exitCode: 0, stdout: "", stderr: "" })) as unknown as VM["exec"];
	vm.fs.readFile = (async (path: string) => {
		if (path.endsWith("/pid")) return Buffer.from("42");
		if (path.endsWith("/done")) {
			if (oldest !== "" && path.includes(oldest) && !held) { held = true; probing(); await released; }
			else if (held && ++readsSinceHeld === 129) pruneRead();
			return Buffer.from(exited(0));
		}
		const content = files.get(path);
		if (content === undefined) throw fileNotFound(path);
		return Buffer.from(content);
	}) as unknown as VM["fs"]["readFile"];
	vm.fs.writeFile = (async (path: string) => { writes.push(path); }) as unknown as VM["fs"]["writeFile"];
	vm.fs.deleteFile = (async (path: string) => {
		for (const file of files.keys()) if (file.startsWith(`${path}/`)) files.delete(file);
		await delay(fileRpcLatencyMs);
	}) as unknown as VM["fs"]["deleteFile"];
	const processes = new GuestProcesses(vm, new AbortController().signal);
	const pids = [];
	for (let i = 0; i < 128; i++) pids.push(await processes.launch("true", "/"));
	oldest = pids[0]!;
	files.set(`/var/lib/pi-sandbox/commands/${oldest}/output`, "the oldest command's output");
	const status = processes.status(oldest, 0);
	status.catch(() => {});
	await probed;
	const launching = processes.launch("true", "/");
	await pruneReadAll;
	await new Promise(setImmediate);
	return { processes, oldest, status, writes, prune: async () => { release(); await launching; } };
}
const expiredHandle = (error: unknown) => error instanceof Error && /expired/.test(error.message);

test("a status of a command that a launch prunes while the status reads fails as expired, never as finished without its output", async () => {
	const { status, prune } = await pruneWhileReading();
	await prune();
	await assert.rejects(status, expiredHandle);
});

test("a kill of a command that a launch prunes fails as expired, and writes nothing into its removed directory", async () => {
	const { processes, oldest, writes, prune } = await pruneWhileReading();
	const kill = processes.kill(oldest);
	await prune();
	await assert.rejects(kill, expiredHandle);
	assert.deepEqual(writes.filter((path) => path.endsWith("/kill")), []);
});
