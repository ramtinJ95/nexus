import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { VM } from "@earendil-works/gondolin";
import { fakeVm } from "../test-support/fake-vm.ts";
import { tempDir } from "../test-support/kit.ts";
import { direct, execute } from "./guest.ts";

const sleeping = (cmd: string) => cmd.startsWith("sleep");
const holdAll = (vm: Parameters<typeof direct>[0], timeoutMs: number) =>
	Array.from({ length: 48 }, () => direct(vm, ["sleep", "600"], timeoutMs));

const hang = () => performance.now() + 60_000;
const settle = (until = hang()) => {
	assert.ok(performance.now() < until, "60 s of real time only ends a hang");
	return new Promise((resolve) => setImmediate(resolve));
};

test("a command that waits for a command slot past its budget fails as one that never got a slot, and never reaches the guest", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const fake = fakeVm(undefined, undefined, sleeping);
	const held = holdAll(fake.vm, 60000);
	for (const command of held) void command.catch(() => {});
	const refused = assert.rejects(direct(fake.vm, ["true"], 0), (error: Error) => {
		assert.match(error.message, /^Guest command was not started: no command slot freed within 10000 ms/);
		assert.doesNotMatch(error.message, /no answer/);
		return true;
	});
	while (fake.commands.length < held.length) await settle();
	t.mock.timers.tick(9999);
	await settle();
	t.mock.timers.tick(1);
	await refused;
	assert.equal(fake.commands.filter((cmd) => cmd === "true").length, 0);
	fake.answer();
	await Promise.allSettled(held);
});

for (const delayedAnswer of [false, true])
	test(`a command that got no answer has its guest processes killed, so its slot frees and a later command runs${delayedAnswer ? " even when its answer arrives later" : ""}`, async (t) => {
		const lines: string[] = [];
		t.mock.method(console, "error", (line: unknown) => void lines.push(String(line)));
		const fake = fakeVm(undefined, undefined, sleeping);
		const answer = Promise.withResolvers<void>();
		t.after(() => answer.resolve());
		if (delayedAnswer) {
			const exec = fake.vm.exec.bind(fake.vm);
			let first = true;
			t.mock.method(fake.vm, "exec", async (...args: Parameters<typeof exec>) => {
				const delay = first;
				first = false;
				const result = await exec(...args);
				if (delay) await answer.promise;
				return result;
			});
		}
		t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
		const stuck = holdAll(fake.vm, 0);
		const later = direct(fake.vm, ["true"], 30000);
		while (fake.commands.length < stuck.length) await settle();
		t.mock.timers.tick(10000);
		const outcomes = await Promise.allSettled(stuck);
		for (const outcome of outcomes) assert.match(String((outcome as PromiseRejectedResult).reason), /got no answer within 10000 ms/);
		assert.equal((await later).exitCode, 0, "the later command got a slot the killed ones gave back");
		assert.deepEqual(fake.refused, []);
		const named = /\((g\d+) in the controller log\)/.exec(String((outcomes[0] as PromiseRejectedResult).reason))?.[1];
		assert.ok(named !== undefined, "the error names its command's ID");
		assert.ok(lines.some((line) => line.startsWith(`guest command ${named} got no answer within 10000 ms`)), `the log has its timeout:\n${lines.join("\n")}`);
		if (delayedAnswer) {
			assert.ok(!lines.some((line) => line.startsWith(`guest command ${named} answered and released its slot`)));
			setImmediate(() => answer.resolve());
		}
		// A later command needs any free slot, not necessarily this command's slot.
		const logged = () => lines.some((line) => line.startsWith(`guest command ${named} answered and released its slot`))
			&& lines.some((line) => new RegExp(`^guest command g\\d+ killed \\d+ guest processes of .*\\b${named}\\b`).test(line));
		for (const until = hang(); !logged();) await settle(until).catch(() => assert.fail(`the log has neither its release nor the kill:\n${lines.join("\n")}`));
	});

test("a command that gets a slot late has only what is left of its deadline, and its error says it may still have run", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const fake = fakeVm(undefined, undefined, sleeping);
	const held = holdAll(fake.vm, 60000);
	for (const command of held) void command.catch(() => {});
	const late = direct(fake.vm, ["sleep", "1"], 0);
	let failure: unknown;
	void late.catch((error: unknown) => { failure = error; });
	const hang = performance.now() + 60_000;
	const settle = () => {
		assert.ok(performance.now() < hang, "60 s of real time only ends a hang");
		return new Promise((resolve) => setImmediate(resolve));
	};
	while (fake.commands.length < held.length) await settle();
	t.mock.timers.tick(5000);
	fake.answer();
	while (!fake.commands.includes("sleep 1")) await settle();
	t.mock.timers.tick(4999);
	await settle();
	assert.equal(failure, undefined, "it still waits for its answer just before the deadline");
	t.mock.timers.tick(1);
	await settle();
	assert.match(String(failure), /got no answer within 10000 ms .*may still have run or may run later, so check what it does before retrying it/, "the wait for a slot and for the answer share one deadline");
	await Promise.allSettled(held);
	fake.answer();
});

test("execute fails with exitCode 127 and does not run the command when the requested guest user does not exist", async (t) => {
	const dir = await tempDir("nexus-guest-unknown-user-", t);
	const marker = join(dir, "ran");
	const { vm } = fakeVm();
	vm.exec = (async (argv: string[], opts?: { cwd?: string; env?: Record<string, string>; stdout?: NodeJS.WritableStream }) =>
		await new Promise((resolve, reject) => {
			execFile(argv[0]!, argv.slice(1), { cwd: opts?.cwd, env: { ...process.env, ...opts?.env } }, (err, stdout, stderr) => {
				opts?.stdout?.write(stdout);
				opts?.stdout?.end();
				const code = err === null ? 0 : typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === "number" ? (err as unknown as { code: number }).code : null;
				if (code === null) return reject(err);
				resolve({ exitCode: code, stdout, stderr });
			});
		})) as unknown as VM["exec"];
	const result = await execute(vm, { user: "no-such-nexus-user-999", script: `touch ${marker}`, cwd: dir }, dir, 5000);
	assert.equal(result.exitCode, 127);
	assert.match(result.output, /Unknown user: no-such-nexus-user-999/);
	assert.equal(existsSync(marker), false, "command must not execute when requested user cannot be resolved");
});
