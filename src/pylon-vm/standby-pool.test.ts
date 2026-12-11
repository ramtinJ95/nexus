import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mutableNetworkOptions } from "./network.ts";
import { createStandbyPool } from "./standby-pool.ts";
import { sweepScratch } from "./client.ts";
import { directory, instanceFiles, stagingDirectory, stateFiles } from "./instance-layout.ts";
import { qcow2Header, tempDir, until } from "../test-support/kit.ts";
import { saveJson } from "../node-base/json-file.ts";
import type { BootSpec } from "./contracts.ts";

const airgappedSpec: BootSpec = {
	resources: { cpus: 2, memoryGiB: 3 },
	allowedHosts: [],
	secrets: {},
	ssh: null,
	files: [],
	beforeSetupHooks: [],
	besideSetupHooks: [],
	publicUrls: {},
	hostBridge: null,
};

test("mutableNetworkOptions starts air-gapped and atomically swaps in claimed thread hosts and secrets", async () => {
	const net = mutableNetworkOptions(airgappedSpec, "standby-12345678");
	assert.deepEqual(net.placeholders, {});
	assert.equal(net.httpHooks?.onResponse, undefined, "leaves onResponse undefined for zero-buffering streaming");

	const ipInfo = (hostname: string) => ({ hostname, ip: "160.79.104.10", family: 4 as const, port: 443, protocol: "https" as const });

	// Air-gapped standby refuses every host before claim.
	assert.equal(await net.httpHooks!.isIpAllowed!(ipInfo("api.anthropic.com")), false);
	assert.equal(await net.httpHooks!.isIpAllowed!(ipInfo("github.com")), false);

	// Claim swaps in real allowedHosts and secrets atomically.
	const claimedSpec: BootSpec = {
		...airgappedSpec,
		allowedHosts: ["api.anthropic.com"],
		secrets: { CLAUDE_CODE_OAUTH_TOKEN: { hosts: ["api.anthropic.com"], value: "real-secret-value" } },
	};
	const placeholders = net.swap(claimedSpec, "pylon-th-0123456789ab");
	const placeholder = placeholders.CLAUDE_CODE_OAUTH_TOKEN!;
	assert.ok(placeholder && placeholder !== "real-secret-value");

	assert.equal(await net.httpHooks!.isIpAllowed!(ipInfo("api.anthropic.com")), true);
	assert.equal(await net.httpHooks!.isIpAllowed!(ipInfo("github.com")), false);

	const rewritten = await net.httpHooks!.onRequest!(
		new Request("https://api.anthropic.com/v1/messages", {
			method: "POST",
			headers: { authorization: `Bearer ${placeholder}` },
		}),
	);
	assert.ok(rewritten instanceof Request);
	assert.equal(rewritten.headers.get("authorization"), "Bearer real-secret-value");

	// Subsequent updateSecret operates on the swapped secretManager.
	net.secretManager.updateSecret("CLAUDE_CODE_OAUTH_TOKEN", { value: "rotated-secret" });
	const rotated = await net.httpHooks!.onRequest!(
		new Request("https://api.anthropic.com/v1/messages", {
			method: "POST",
			headers: { authorization: `Bearer ${placeholder}` },
		}),
	);
	assert.ok(rotated instanceof Request);
	assert.equal(rotated.headers.get("authorization"), "Bearer rotated-secret");
});

test("standbyPool sweeps stale standby dirs on startup and skips warming when memory is below threshold", async (t) => {
	const root = await tempDir("nx-sb-", t);
	const stale = join(stateFiles(root).standby, "standby-deadbeef");
	await mkdir(stale, { recursive: true });
	await writeFile(join(stale, "junk"), "leftover");

	const pool = createStandbyPool({
		stateRoot: root,
		maxSlots: 2,
		workspace: "/home/user/workspace",
		minAvailableMemoryBytes: 8 * 1024 ** 3,
		availableMemoryBytes: () => 1 * 1024 ** 3, // below 8 GiB threshold
	});
	t.after(() => pool.close());

	// Wait for startup sweep to remove stale standby dir.
	await until("startup sweep removes stale standby dir", () => !existsSync(stale));
	assert.equal(existsSync(stale), false, "startup sweep removes stale standby dir");

	// Low available memory refuses warming new standby VMs and returns null on claim.
	const disk = join(root, "tpl.qcow2");
	const img = join(root, "img");
	await writeFile(disk, "");
	await mkdir(img, { recursive: true });
	const key = { template: "tpl-0123456789ab", image: "img-0123456789ab", cpus: 2, memoryGiB: 3, diskGiB: 10 };
	pool.warm(key, disk, img);
	assert.deepEqual(pool.stats(), { ready: 0, warming: 0 }, "low host memory suppresses warming");
});

test("sweepScratch preserves the original standby scratch dir recorded on a claimed instance", async (t) => {
	const root = await tempDir("nx-sbsw-", t);
	const dir = directory(root, "instances", "pylon-claimed");
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await saveJson(instanceFiles(dir).record, {
		version: 1,
		name: "pylon-claimed",
		config: { version: 1, diskGiB: 10, workspace: "/home/user/workspace", setup: [], retrySetup: false, resume: [], services: {} },
		createdAt: new Date().toISOString(),
		labels: {},
		scratch: "abcdef012345",
	});
	// Publish current process as live controller so sweepScratch must keep its claimed standby scratch dir.
	const { publishIdentity } = await import("./identity.ts");
	await publishIdentity(instanceFiles(dir).pid);
	const claimedScratch = join(stateFiles(root).scratch, "abcdef012345");
	await mkdir(claimedScratch, { recursive: true, mode: 0o700 });
	const orphanScratch = join(stateFiles(root).scratch, "999999999999");
	await mkdir(orphanScratch, { recursive: true, mode: 0o700 });

	const swept = await sweepScratch(root, Date.now() + 2 * 60 * 60_000);
	assert.deepEqual(swept, ["999999999999"], "keeps claimed standby scratch owned by live controller, sweeps unowned orphan");
});

/**
 * A pool whose standby controllers are fake: each launch listens on the standby's control socket, as daemon.ts does,
 * and answers a claim once `answerClaims` lets it. `launched` counts the launches, so a test sees each warm start.
 */
async function fakePool(t: import("node:test").TestContext, templateGiB: number, diskGiB: number) {
	const root = await mkdtemp(join(tmpdir(), "nx-sp-"));
	const servers: http.Server[] = [];
	t.after(async () => {
		await pool.close();
		for (const server of servers) server.close();
		await rm(root, { recursive: true, force: true });
	});
	let launched = 0;
	let claimReceived!: () => void;
	const claimArrived = new Promise<void>((resolve) => (claimReceived = resolve));
	let answerClaims!: () => void;
	const claimsAnswered = new Promise<void>((resolve) => (answerClaims = resolve));
	const pool = createStandbyPool({
		stateRoot: root,
		maxSlots: 2,
		workspace: "/home/user/workspace",
		availableMemoryBytes: () => null,
		async launch(_root, dir, name) {
			launched++;
			const server = http.createServer((req, res) => {
				let body = "";
				req.on("data", (chunk: Buffer) => (body += chunk));
				req.on("end", async () => {
					const action = JSON.parse(body) as { action: string; newName?: string };
					if (action.action === "claim") {
						claimReceived();
						await claimsAnswered;
					}
					const named = action.newName ?? name;
					res.end(JSON.stringify({ ok: true, result: { name: named, labels: {}, status: { name: named, state: "running" } } }));
				});
			});
			servers.push(server);
			await new Promise<void>((resolve) => server.listen(instanceFiles(dir).socket, resolve));
			return null;
		},
	});
	const disk = join(root, "tpl.qcow2");
	const img = join(root, "img");
	await mkdir(img, { recursive: true });
	await qcow2Header(disk, templateGiB, join(img, "rootfs.ext4"));
	const key = { template: "tpl-0123456789ab", image: "img-0123456789ab", cpus: 2, memoryGiB: 3, diskGiB };
	const baseDisks = async () => (await readdir(stateFiles(root).scratch)).map((entry) => join(stateFiles(root).scratch, entry, "base.qcow2")).filter(existsSync);
	return { root, pool, disk, img, key, baseDisks, launches: () => launched, claimArrived, answerClaims };
}

const target = (root: string, diskGiB: number) => ({
	name: "pylon-th-1",
	dir: directory(root, "instances", "pylon-th-1"),
	config: { version: 1 as const, diskGiB, image: "/img", workspace: "/home/user/workspace", setup: [], retrySetup: false, resume: [], services: {} },
	boot: airgappedSpec,
	labels: {},
});

test("a standby links the template disk it boots from, and a claim replenishes the pool only once the claimed standby answers", async (t) => {
	const { root, pool, disk, img, key, baseDisks, launches, claimArrived, answerClaims } = await fakePool(t, 10, 10);
	pool.warm(key, disk, img);
	await until("the standby is ready", () => pool.stats().ready === 1);
	const [base] = await baseDisks();
	assert.equal((await stat(base!)).ino, (await stat(disk)).ino, "the standby's base disk is the template's own file");

	const claiming = pool.claim(key, disk, img, target(root, 10));
	await claimArrived;
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual([pool.stats(), launches()], [{ ready: 0, warming: 0 }, 1], "nothing boots beside the claim while it specializes");
	answerClaims();
	const claimed = await claiming;
	assert.equal(claimed?.name, "pylon-th-1");
	assert.equal((await stat(instanceFiles(stagingOf(root)).disk)).ino, (await stat(disk)).ino, "the claimed instance's own disk is the template's file too");
	await until("the replenishing standby is ready", () => pool.stats().ready === 1);
	assert.equal(launches(), 2);
});

test("a standby whose pylon disk is larger than the template's copies the template disk, so no resize can reach it", async (t) => {
	const { pool, disk, img, key, baseDisks } = await fakePool(t, 10, 20);
	pool.warm(key, disk, img);
	await until("the standby is ready", () => pool.stats().ready === 1);
	const [base] = await baseDisks();
	assert.notEqual((await stat(base!)).ino, (await stat(disk)).ino);
});

/** Where a claim moves the standby while its controller specializes it. The fake never renames it into instances/. */
const stagingOf = (root: string) => stagingDirectory(root, "instances", "pylon-th-1");

test("a warm aborted before it boots frees its slot, so the pool closes empty and an evicted template warms again", async (t) => {
	const { pool, disk, img, key, launches } = await fakePool(t, 10, 10);
	pool.warm(key, disk, img);
	await pool.evictForArtifact(key.template);
	assert.deepEqual(pool.stats(), { ready: 0, warming: 0 }, "the evicted warm still holds a slot");
	pool.warm(key, disk, img);
	await until("the template warms again after its eviction", () => pool.stats().ready === 1);
	assert.equal(launches(), 1);

	pool.warm({ ...key, template: "tpl-ba9876543210" }, disk, img);
	await pool.close();
	assert.deepEqual(pool.stats(), { ready: 0, warming: 0 }, "a warm cut short by close outlives it");
});

test("concurrent warms of more templates than the pool has slots never keep more standbys than its slots", async (t) => {
	const { pool, disk, img, key } = await fakePool(t, 10, 10);
	for (const template of ["tpl-000000000001", "tpl-000000000002", "tpl-000000000003"]) pool.warm({ ...key, template }, disk, img);
	await until("every warm settles", () => pool.stats().warming === 0);
	assert.deepEqual(pool.stats(), { ready: 2, warming: 0 });
});
