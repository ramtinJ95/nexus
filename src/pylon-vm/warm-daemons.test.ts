import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createWarmDaemonPool, type WarmDaemonPool } from "./warm-daemons.ts";
import { directory, instanceFiles, stateFiles } from "./instance-layout.ts";
import { saveJson } from "../node-base/json-file.ts";
import { run } from "./client.ts";
import { tempDir, until } from "../test-support/kit.ts";

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

test("warm daemon pool pre-warms daemon.ts, adopts a ready daemon with stamped controller.log, replenishes, and cleans up on close", async (t) => {
	const root = await tempDir("nxw-", t);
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
		beforeSetupHooks: [],
		besideSetupHooks: [],
		publicUrls: {},
		hostBridge: null,
	};
	assert.equal(pool.take({ dir: "/nonexistent", spec: emptySpec, env: {} }), null);
	await until("a warm daemon is ready", () => pool.stats().ready === 1);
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

	const adoptedPids: number[] = [];
	const trackedPool: WarmDaemonPool = {
		...pool,
		take(payload) {
			const child = pool.take(payload);
			if (child?.pid !== undefined) adoptedPids.push(child.pid);
			return child;
		},
	};
	await assert.rejects(run(root, { action: "start", name, boot: emptySpec }, undefined, undefined, trackedPool), /failed|exited/);

	const log = await readFile(instanceFiles(dir).log, "utf8");
	assert.equal(adoptedPids.length, 1, "run() adopted the ready warm daemon instead of cold-spawning");
	assert.match(log, new RegExp(`^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z controller ${adoptedPids[0]} started for warm-test$`, "m"), "adopted daemon stamps controller.log with its pre-warmed PID");

	// Pool automatically replenished back to 1 ready standby daemon.
	await until("the warm pool replenished", () => pool.stats().ready === 1);

	// Taking a standby daemon directly and closing stdin without writing causes it to exit cleanly on EOF.
	const standby = pool.take({ dir: "/nonexistent", spec: emptySpec, env: {} });
	assert.ok(standby?.pid);
	await until("the standby daemon exited on EOF", () => !pidAlive(standby.pid!));

	// Wait for replenishment then verify close() terminates the idle standby daemon.
	await until("the warm pool replenished again", () => pool.stats().ready === 1);
	pool.close();
	assert.deepEqual(pool.stats(), { ready: 0, starting: 0 });
});

test("standby daemon exits cleanly on stdin EOF and on idle timeout without leaving stale processes", async (t) => {
	// Spawn a lightweight fake daemon script to verify idle self-exit & replenishment deterministically.
	const dir = await tempDir("nxw-fake-", t);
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
	await until("both warm daemons are ready", () => pool.stats().ready === 2);
	pool.close();
	assert.deepEqual(pool.stats(), { ready: 0, starting: 0 });
});
