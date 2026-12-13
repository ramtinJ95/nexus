import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { directory, instanceFiles, isTombstone, scratchDirectory, stagingDirectory, stateFiles, stateRootOf, tombstoneDirectory } from "./instance-layout.ts";

// The names are on disk in every existing pylon, so a change here strands them.
test("every state and instance file keeps the name it had on disk", () => {
	const root = "/state";
	const { kind, ...files } = stateFiles(root);
	assert.deepEqual(files, { scratch: "/state/tmp", standby: "/state/standby", hostBridge: "/state/host-bridge.sock", events: "/state/events.sqlite", keptLogs: "/state/kept-logs" });
	assert.equal(kind("instances"), "/state/instances");
	assert.equal(kind("templates"), "/state/templates");
	assert.equal(directory(root, "instances", "p1"), "/state/instances/p1");
	assert.equal(stagingDirectory(root, "templates", "t1"), "/state/templates/.t1.creating");
	assert.equal(tombstoneDirectory(root, "instances", "p1"), "/state/instances/.p1.deleting");
	assert.ok(isTombstone(".p1.deleting") && !isTombstone("p1.deleting") && !isTombstone(".p1.creating"));
	assert.equal(stateRootOf("/state/instances/p1"), root);
	assert.equal(scratchDirectory(root, "/state/instances/p1"), "/state/tmp/d8cbee5bc82e");
	assert.deepEqual(instanceFiles("/state/instances/p1"), {
		record: "/state/instances/p1/record.json",
		intent: "/state/instances/p1/intent.json",
		status: "/state/instances/p1/status.json",
		disk: "/state/instances/p1/disk.qcow2",
		nextDisk: "/state/instances/p1/disk.next.qcow2",
		log: "/state/instances/p1/controller.log",
		serial: "/state/instances/p1/serial.log",
		pid: "/state/instances/p1/controller.pid",
		socket: "/state/instances/p1/control.sock",
		launchLock: "/state/instances/p1/launch.lock",
		retryStop: "/state/instances/p1/retry-stop.json",
		services: "/state/instances/p1/services.json",
		adHoc: "/state/instances/p1/adhoc.json",
		linked: "/state/instances/p1/linked.json",
		linkedTitles: "/state/instances/p1/linked-titles.json",
		checkpoint: "/state/instances/p1/nexus-checkpoint.json",
	});
});

test("no code outside the layout spells an instance file's name, so every path into an instance is built here", () => {
	const src = resolve(import.meta.dirname, "..");
	const names = Object.values(instanceFiles("")).join("|").replaceAll(".", "\\.");
	const spelled = new RegExp(`["'\`](?:[^"'\`\\n]*/)?(${names})["'\`]`, "g");
	// A file of the same name that no instance holds.
	const elsewhere = [
		// A template's disk in the artifact store, which nodes copy from one another under that name.
		"backends/pylon-vm/pylon-vm-templates.ts disk.qcow2",
		// The backup unit's status.
		"node-base/node-layout.ts status.json",
	];
	// Tests, the on-node checks and their fakes read an instance from outside, as the test above does.
	const found = readdirSync(src, { recursive: true, encoding: "utf8" })
		.filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !/^(checks|test-support)\//.test(file) && file !== "pylon-vm/instance-layout.ts")
		.flatMap((file) => [...readFileSync(join(src, file), "utf8").matchAll(spelled)].map((match) => `${file} ${match[1]}`));
	assert.deepEqual(found.sort(), elsewhere);
});
