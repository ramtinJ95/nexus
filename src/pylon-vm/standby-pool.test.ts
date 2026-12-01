import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { mutableNetworkOptions } from "./network.ts";
import { createStandbyPool } from "./standby-pool.ts";
import { sweepScratch } from "./client.ts";
import { directory, instanceFiles, stateFiles } from "./instance-layout.ts";
import { saveJson } from "../node-base/json-file.ts";
import type { BootSpec } from "./contracts.ts";

const airgappedSpec: BootSpec = {
	resources: { cpus: 2, memoryGiB: 3 },
	allowedHosts: [],
	secrets: {},
	ssh: null,
	files: [],
	hooks: [],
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
	const root = await mkdtemp(join(tmpdir(), "nx-sb-"));
	t.after(() => rm(root, { recursive: true, force: true }));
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
	await delay(100);
	const { existsSync } = await import("node:fs");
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
	const root = await mkdtemp(join(tmpdir(), "nx-sbsw-"));
	t.after(() => rm(root, { recursive: true, force: true }));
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
