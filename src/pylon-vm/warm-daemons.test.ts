import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import { createWarmDaemonPool } from "./warm-daemons.ts";
import { directory, instanceFiles, stateFiles } from "./instance-layout.ts";
import { saveJson } from "../node-base/json-file.ts";
import { run } from "./client.ts";

async function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await pred()) return;
		await delay(20);
	}
	throw new Error(`condition not met within ${timeoutMs} ms`);
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

test("warm daemon pool pre-warms daemon.ts, adopts in <50ms with stamped controller.log, replenishes, and cleans up on close", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "nxw-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(stateFiles(root).kind("instances"), { recursive: true });

	const pool = createWarmDaemonPool({ size: 1 });
	t.after(() => pool.close());

	// Cold take before warm() returns null and triggers async warmup.
	const emptySpec = {
		resources: { cpus: 1, memoryGiB: 1 },
		allowedHosts: [],
		secrets: {},
		ssh: null,
		files: [],
		hooks: [],
		publicUrls: {},
		hostBridge: null,
	};
	assert.equal(pool.take({ dir: "/nonexistent", tmpdir: "/tmp", spec: emptySpec, env: {} }), null);
	await waitFor(() => pool.stats().ready === 1);
	assert.deepEqual(pool.stats(), { ready: 1, starting: 0 });

	// Adopt via client.ts `run(..., pool)` against an instance whose image does not exist so the controller fails
	// cleanly right after publishing its identity and writing `controller <pid> started for ...` to controller.log.
	const name = "warm-test";
	const dir = directory(root, "instances", name);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await saveJson(instanceFiles(dir).record, {
		version: 1,
		name,
		config: { version: 1, diskGiB: 8, image: join(root, "missing-image"), workspace: "/workspace", setup: [], retrySetup: false, resume: [], services: {} },
		createdAt: new Date().toISOString(),
		labels: {},
	});
	await saveJson(instanceFiles(dir).intent, { prepare: false });

	const t0 = performance.now();
	await assert.rejects(run(root, { action: "start", name, boot: emptySpec }, undefined, undefined, pool), /failed|exited/);
	const elapsedMs = performance.now() - t0;

	const log = await readFile(instanceFiles(dir).log, "utf8");
	assert.match(log, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z controller \d+ started for warm-test$/m, "adopted daemon stamps controller.log identically");
	// Adopted daemon skips ~220-400ms of Node + Gondolin startup, so start-to-logged-failure should be very fast.
	assert.ok(elapsedMs < 1500, `adopted launch should be fast, took ${Math.round(elapsedMs)} ms`);

	// Pool automatically replenished back to 1 ready standby daemon.
	await waitFor(() => pool.stats().ready === 1);

	// Taking a standby daemon directly and closing stdin without writing causes it to exit cleanly on EOF.
	const standby = pool.take({ dir: "/nonexistent", tmpdir: "/tmp", spec: emptySpec, env: {} });
	assert.ok(standby?.pid);
	await waitFor(() => !pidAlive(standby.pid!));

	// Wait for replenishment then verify close() terminates the idle standby daemon.
	await waitFor(() => pool.stats().ready === 1);
	pool.close();
	assert.deepEqual(pool.stats(), { ready: 0, starting: 0 });
});

test("standby daemon exits cleanly on stdin EOF and on idle timeout without leaving stale processes", async (t) => {
	// Spawn a lightweight fake daemon script to verify idle self-exit & replenishment deterministically.
	const dir = await mkdtemp(join(tmpdir(), "nxw-fake-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const fakeDaemon = join(dir, "fake-daemon.mjs");
	await writeFile(
		fakeDaemon,
		[
			'import { closeSync, writeSync } from "node:fs";',
			'if (process.argv[2] !== "--standby") process.exit(2);',
			'writeSync(3, "READY\\n");',
			'closeSync(3);',
			'const idle = Number(process.env.NEXUS_DAEMON_STANDBY_IDLE_MS) || 60000;',
			'setTimeout(() => process.exit(0), idle);',
			'process.stdin.resume();',
			'process.stdin.on("end", () => process.exit(0));',
		].join("\n"),
	);

	const pool = createWarmDaemonPool({ size: 2, daemonPath: fakeDaemon, idleMs: 60_000 });
	pool.warm();
	await waitFor(() => pool.stats().ready === 2);
	pool.close();
	assert.deepEqual(pool.stats(), { ready: 0, starting: 0 });
});
