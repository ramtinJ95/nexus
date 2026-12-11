import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { VM } from "@earendil-works/gondolin";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createTcpServer } from "node:net";
import type { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { actionSchema, configSchema, type BootSpec, type SandboxRecord } from "./contracts.ts";
import { fileNotFound, watched } from "../test-support/fake-vm.ts";
import { SandboxRuntime } from "./runtime.ts";
import { serialQueue } from "../util/single-flight.ts";
import { vmGuest } from "./guest.ts";
import { answersScript, GuestServices } from "./services.ts";
import { tempDir } from "../test-support/kit.ts";

/**
 * A VM whose ingress is never dialled here, the prefixes of the routes set on it and the port each points at, and the
 * relay maps written to its guest, with `events` recording both in order. Its guest has the services
 * file `file` holds, none while undefined, and runs a service from its launch until its stop, unless `exits` holds,
 * as for a service whose cwd is missing. Every port listens while `listening` holds, every new port asked for is the
 * next from 41000, and every other command succeeds. Its relay applies each map as it is written, unless `relay.held`
 * holds, until `relay.apply()`, fails the write of a map while `relay.refuses` holds, cannot listen on the relay
 * ports `relay.unbindable` names, and counts each read of its status in `relay.reads`. `guest.reads` counts the reads of the services file, whose stamp changes with its content,
 * and `checks` each check of a service's process.
 */
function fakeVm() {
	const routes: string[][] = [];
	const targets: Record<string, number>[] = [];
	const relayMaps: Record<string, number>[] = [];
	const events: string[] = [];
	const relay = {
		held: false,
		refuses: false,
		unbindable: new Map<number, string>(),
		map: { generation: 0, relays: {} as Record<string, number> },
		status: undefined as string | undefined,
		reads: 0,
		apply() {
			const relays = Object.entries(relay.map.relays);
			relay.status = JSON.stringify({
				generation: relay.map.generation,
				bound: Object.fromEntries(relays.filter(([listen]) => !relay.unbindable.has(Number(listen)))),
				failed: Object.fromEntries(relays.flatMap(([listen]) => relay.unbindable.has(Number(listen)) ? [[listen, relay.unbindable.get(Number(listen))!]] : [])),
			});
		},
	};
	const running = new Set<string>();
	const launches: string[] = [];
	const scripts = new Map<string, string>();
	const guest = { file: undefined as string | undefined, listening: true, exits: false, reads: 0 };
	const checks = new Map<string, number>();
	let nextPort = 41000;
	const service = (command: string) => /services\/([a-z0-9-]+)\.pid/.exec(command)![1]!;
	const vm = {
		async enableIngress() {
			return { url: "http://127.0.0.1:9/" };
		},
		setIngressRoutes(set: { prefix: string; port: number }[]) {
			routes.push(set.map((route) => route.prefix));
			targets.push(Object.fromEntries(set.map((route) => [route.prefix, route.port])));
			events.push(`route ${JSON.stringify(targets.at(-1))}`);
		},
		async exec(argv: string[], options: { stdout: Writable }) {
			const command = watched(argv);
			if (command === undefined) {
				assert.equal(argv[0], "stat", `only the services file is checked directly: ${argv.join(" ")}`);
				if (guest.file === undefined) return { exitCode: 1, stdout: "", stderr: `stat: cannot statx '${argv.at(-1)}': No such file or directory\n` };
				return { exitCode: 0, stdout: `${Buffer.byteLength(guest.file)} 1 ${createHash("sha256").update(guest.file).digest("hex")}\n`, stderr: "" };
			}
			let exitCode = 0;
			const relayMap = /relays\.json\.new' && mv /.test(command) ? /printf '%s' '([^']*)'/.exec(command) : null;
			if (relayMap && relay.refuses) exitCode = 1;
			else if (relayMap) {
				relay.map = JSON.parse(relayMap[1]!);
				relayMaps.push(relay.map.relays);
				events.push(`map ${JSON.stringify(relay.map.relays)}`);
				if (!relay.held) relay.apply();
			}
			if (command.startsWith("cat ") && command.includes("relay-status.json")) {
				relay.reads++;
				options.stdout.write(relay.status ?? "");
			}
			else if (command.includes("connect_ex")) options.stdout.write(guest.listening ? "True\n" : "False\n");
			else if (command.includes("getsockname")) options.stdout.write(`${nextPort++}\n`);
			else if (command.startsWith("test -f")) {
				checks.set(service(command), (checks.get(service(command)) ?? 0) + 1);
				exitCode = running.has(service(command)) ? 0 : 1;
			}
			else if (command.startsWith("if test -f")) running.delete(service(command));
			else if (command.startsWith("setsid")) {
				if (!guest.exits) running.add(service(command));
				launches.push(service(command));
			}
			return { exitCode: 0, stderr: JSON.stringify({ state: "exited", exitCode }) };
		},
		fs: {
			async readFile(path: string) {
				if (path.endsWith("/relay-status.json")) {
					relay.reads++;
					if (relay.status === undefined) throw fileNotFound(path);
					return Buffer.from(relay.status);
				}
				guest.reads++;
				if (guest.file === undefined) throw fileNotFound(path);
				return Buffer.from(guest.file);
			},
			async writeFile(path: string, content: string) {
				scripts.set(/([a-z0-9-]+)\.sh$/.exec(path)![1]!, content);
			},
		},
	};
	return { vm: vm as unknown as VM, routes, targets, relayMaps, events, relay, running, launches, scripts, guest, checks };
}

test("every route points at a relay port of Nexus's own, which the relay map carries to the routed port, a port keeps its relay port while it stays routed, and a freed one is taken again first", async (t) => {
	const dir = await tempDir("nexus-services-", t);
	const fake = fakeVm();
	const services = new GuestServices(vmGuest(fake.vm), dir, "/workspace/repo/.nexus/services.yaml", "/workspace/repo", "agent", {});
	t.after(() => services.close());
	await services.attach(3000);
	await services.attach(3001);
	assert.deepEqual(fake.targets.at(-1), { "/port-3000/": 700, "/port-3001/": 701 });
	assert.deepEqual(fake.relayMaps.at(-1), { 700: 3000, 701: 3001 });
	await services.detach(3000);
	assert.deepEqual(fake.targets.at(-1), { "/port-3001/": 701 }, "3001 keeps its relay port");
	assert.deepEqual(fake.relayMaps.at(-1), { 701: 3001 });
	const written = fake.relayMaps.length;
	await services.attach(3001);
	assert.equal(fake.relayMaps.length, written, "an unchanged map is not written again");
	await services.attach(3002);
	assert.deepEqual(fake.relayMaps.at(-1), { 700: 3002, 701: 3001 }, "the lowest free relay port, since its route waits for the relay to confirm it");
	assert.deepEqual(fake.targets.at(-1), { "/port-3001/": 701, "/port-3002/": 700 });
	await assert.rejects(services.attach(700), { message: /^Port 700 is Nexus's own/ }, "a relay port is never previewed itself");
});

test("a relay map whose write fails is written again by the next change, so a map back at the last one written confirms at once", async (t) => {
	const dir = await tempDir("nexus-services-", t);
	const fake = fakeVm();
	const services = new GuestServices(vmGuest(fake.vm), dir, "/workspace/repo/.nexus/services.yaml", "/workspace/repo", "agent", {});
	t.after(() => services.close());
	await services.attach(3000);
	fake.relay.refuses = true;
	await assert.rejects(services.attach(3001));
	fake.relay.refuses = false;
	const began = Date.now();
	await services.detach(3001);
	assert.ok(Date.now() - began < 1000, "the detach did not wait on the relay for a map it never got");
	await services.attach(3002);
	assert.deepEqual(fake.targets.at(-1), { "/port-3000/": 700, "/port-3002/": 701 }, "the relay confirms the next map, so its route is set");
});

test("a route is set only once the relay confirms its relay port carries to its port, and a dropped route goes before the relay hears its relay port is free", async (t) => {
	const dir = await tempDir("nexus-services-", t);
	const fake = fakeVm();
	const services = new GuestServices(vmGuest(fake.vm), dir, configPath, "/workspace/repo", "agent", {});
	t.after(() => services.close());
	fake.relay.held = true;
	const attaching = services.attach(3000);
	while (fake.relayMaps.length === 0) await delay(10);
	const reads = fake.relay.reads;
	while (fake.relay.reads === reads) await delay(10);
	assert.deepEqual(fake.events, ["route {}", 'map {"700":3000}'], "nothing is routed while the relay has not applied the map");
	fake.relay.apply();
	await attaching;
	assert.deepEqual(fake.events.at(-1), 'route {"/port-3000/":700}');

	fake.relay.held = false;
	fake.events.length = 0;
	await services.detach(3000);
	await services.attach(3001);
	assert.deepEqual(fake.events, ["route {}", "map {}", 'map {"700":3001}', 'route {"/port-3001/":700}'], "700 leaves the ingress before the relay drops it, and is routed again only once the relay carries it to 3001");
});

test("a status asked while the relay has not confirmed a preview waits for it, and reports the preview unrouted only once the wait gives up", async (t) => {
	const dir = await tempDir("nexus-services-", t);
	const fake = fakeVm();
	const services = new GuestServices(vmGuest(fake.vm), dir, configPath, "/workspace/repo", "agent", {});
	t.after(() => services.close());
	const fact = { name: "port-3000", state: "ready", port: 3000, declared: false, wantsPreview: true };
	fake.relay.held = true;
	const attaching = services.attach(3000);
	while (fake.relayMaps.length === 0) await delay(10);
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
	const began = Date.now();
	let status: unknown;
	void services.operate("status").then((facts) => { status = facts; });
	for (const hang = performance.now() + 60_000; status === undefined;) {
		assert.ok(performance.now() < hang, "60 s of real time only ends a hang");
		t.mock.timers.tick(100);
		await new Promise((resolve) => setImmediate(resolve));
	}
	assert.deepEqual(status, [{
		...fact,
		unrouted: "the relay did not confirm its relay port 127.0.0.1:700 within 5 s. Read /var/lib/pi-sandbox/relay.log in the pylon",
	}], "never an unrouted preview while the relay may still confirm it");
	assert.ok(Date.now() - began >= 4500, "the status waited out the relay");
	t.mock.timers.reset();
	await attaching;
	fake.relay.apply();
	assert.deepEqual(await services.operate("status"), [fact], "a late confirmation routes it");
	assert.deepEqual(fake.targets.at(-1), { "/port-3000/": 700 });
});

test("a relay port the relay cannot listen on is never routed, and its preview says why until the relay can", async (t) => {
	const dir = await tempDir("nexus-services-", t);
	const fake = fakeVm();
	const services = new GuestServices(vmGuest(fake.vm), dir, configPath, "/workspace/repo", "agent", {});
	t.after(() => services.close());
	fake.relay.unbindable.set(700, "[Errno 98] Address already in use");
	await services.attach(3000);
	assert.deepEqual(fake.targets.at(-1), {}, "something else holds 700, so the ingress must not reach it");
	assert.deepEqual(await services.operate("status"), [{
		name: "port-3000", state: "ready", port: 3000, declared: false, wantsPreview: true,
		unrouted: "the relay cannot listen on its relay port 127.0.0.1:700: [Errno 98] Address already in use",
	}]);
	fake.relay.unbindable.clear();
	fake.relay.apply();
	assert.deepEqual(await services.operate("status"), [{ name: "port-3000", state: "ready", port: 3000, declared: false, wantsPreview: true }], "a status reads the relay's again");
	assert.deepEqual(fake.targets.at(-1), { "/port-3000/": 700 });
});

test("a declaration that fixes one of Nexus's ports is refused, and a service without a preview takes no route", async (t) => {
	const root = await tempDir("nexus-services-", t);
	const fake = fakeVm();
	fake.guest.file = declared("  web:\n    command: serve\n    port: 700\n    preview: true\n");
	const services = new GuestServices(vmGuest(fake.vm), root, configPath, "/workspace/repo", "agent", {});
	t.after(() => services.close());
	await services.initialize();
	await assert.rejects(services.operate("ensure"), /is Nexus's own: sshd's 22, or the preview relay's 700 to 799/);
	assert.deepEqual(fake.launches, []);
	assert.throws(() => configSchema.parse({ services: { api: { command: "serve", port: 22 } } }), /is Nexus's own/, "nor can an ad hoc service, whose start the same schema parses");
	fake.guest.file = declared("  web:\n    command: serve\n    port: 3000\n    preview: true\n  worker:\n    command: work\n    port: 3001\n");
	await services.operate("ensure");
	assert.deepEqual(fake.targets.at(-1), { "/web/": 700 }, "worker has no preview, so it needs no relay port");
});

test("a wake drops restored ports that are Nexus's own and routes the rest, rather than failing", async (t) => {
	const root = await tempDir("nexus-services-", t);
	const logged = t.mock.method(console, "log", () => {});
	await writeFile(join(root, "linked.json"), JSON.stringify([700, 3000]));
	await writeFile(join(root, "adhoc.json"), JSON.stringify({ api: { command: "serve", port: 22 }, jobs: { command: "work" } }));
	await writeFile(join(root, "services.json"), JSON.stringify({ old: { port: 750 } }));
	const fake = fakeVm();
	const services = new GuestServices(vmGuest(fake.vm), root, configPath, "/workspace/repo", "agent", {});
	t.after(() => services.close());
	await services.initialize();
	assert.deepEqual(fake.targets.at(-1), { "/port-3000/": 700 });
	assert.deepEqual(logged.mock.calls.map((call) => call.arguments[0]), [
		"services: old's saved port 750 is Nexus's own: sshd's 22, or the preview relay's 700 to 799, so it gets another",
		"services: ad hoc service api is not restored: adhoc.json.api.port: is Nexus's own: sshd's 22, or the preview relay's 700 to 799",
		"services: linked port 700 is Nexus's own: sshd's 22, or the preview relay's 700 to 799, so it is not routed",
	]);
});

test("a first boot, with no saved services, ad hoc services or linked ports, wakes as one that saved none, and a saved file that is not JSON fails the wake", async (t) => {
	const wake = async (saved: Record<string, string>) => {
		const root = await tempDir("nexus-services-", t);
		for (const [file, text] of Object.entries(saved)) await writeFile(join(root, file), text);
		const fake = fakeVm();
		const services = new GuestServices(vmGuest(fake.vm), root, configPath, "/workspace/repo", "agent", {});
		t.after(() => services.close());
		await services.initialize();
		return { routes: fake.targets.at(-1), status: await services.operate("status") };
	};
	const none = { "services.json": "{}", "adhoc.json": "{}", "linked.json": "[]" };
	assert.deepEqual(await wake({}), await wake(none));
	assert.deepEqual(await wake({}), { routes: {}, status: [] });
	for (const file of Object.keys(none)) {
		await assert.rejects(wake({ ...none, [file]: "{\"web\":" }), SyntaxError, `${file} that is not JSON`);
	}
});

test("a port past the relay's 100 is refused before anything is saved, and a wake that restores more than 100 routes 100 and still runs", async (t) => {
	const root = await tempDir("nexus-services-", t);
	const logged = t.mock.method(console, "log", () => {});
	const fake = fakeVm();
	const services = new GuestServices(vmGuest(fake.vm), root, configPath, "/workspace/repo", "agent", {});
	t.after(() => services.close());
	for (let port = 3000; port < 3100; port++) await services.attach(port);
	const full = /because every relay port from 700 to 799 serves another preview\. Unpublish one first/;
	await assert.rejects(services.attach(3100), { message: new RegExp(`^Port 3100 cannot be previewed, ${full.source}`) });
	assert.equal(JSON.parse(await readFile(join(root, "linked.json"), "utf8")).length, 100, "3100 was not saved");
	assert.equal(Object.keys(fake.targets.at(-1)!).length, 100);
	fake.guest.file = declared("  web:\n    command: serve\n    port: 3200\n    preview: true\n");
	await assert.rejects(services.operate("ensure"), { message: new RegExp(`^Port 3200 cannot be previewed, ${full.source}`) });
	assert.equal(JSON.parse(await readFile(join(root, "services.json"), "utf8").catch(() => "{}")).web, undefined, "web was not saved");
	await services.close();

	await writeFile(join(root, "linked.json"), JSON.stringify(Array.from({ length: 101 }, (_, i) => 3000 + i)));
	const woken = fakeVm();
	const again = new GuestServices(vmGuest(woken.vm), root, configPath, "/workspace/repo", "agent", {});
	t.after(() => again.close());
	await again.initialize();
	assert.equal(Object.keys(woken.targets.at(-1)!).length, 100);
	assert.equal(woken.targets.at(-1)!["/port-3100/"], undefined);
	assert.ok(logged.mock.calls.some((call) => call.arguments[0] === "services: port 3100 is not routed, because every relay port from 700 to 799 serves another preview"));
	assert.equal(
		(await again.operate("status")).find((fact) => fact.port === 3100)?.unrouted,
		"the preview has no relay port, because every relay port from 700 to 799 serves another preview. Unpublish another preview to free one",
		"its URL would answer 404, so it is not ready",
	);
	await again.detach(3000);
	assert.equal(woken.targets.at(-1)!["/port-3100/"], 700, "it takes the next relay port freed");
	assert.equal((await again.operate("status")).find((fact) => fact.port === 3100)?.unrouted, undefined);
});

test("a reserved port is refused, and a linked port is saved before it is acknowledged, so a retry after a failed save saves it, and a fresh boot routes it again", async (t) => {
	const root = await tempDir("nexus-services-", t);
	const dir = join(root, "instance");
	const services = (vm: VM) => new GuestServices(vmGuest(vm), dir, "/workspace/repo/.nexus/services.yaml", "/workspace/repo", "agent", {});
	const first = services(fakeVm().vm);
	await assert.rejects(first.attach(22), /Port 22 is Nexus's own/, "the in-pylon preview refuses it too");
	await assert.rejects(first.attach(3000), { code: "ENOENT" }, "the state directory is missing, so the save fails");
	await mkdir(dir);
	assert.equal(await first.attach(3000), "port-3000");
	assert.deepEqual(JSON.parse(await readFile(join(dir, "linked.json"), "utf8")), [3000]);
	await first.close();

	const woken = fakeVm();
	const second = services(woken.vm);
	await second.initialize();
	assert.deepEqual(woken.routes.at(-1), ["/port-3000/"]);
	await second.close();
});

test("a titled linked port reports its title, replaces it when re-linked with one, keeps it when re-linked without one, keeps linked.json rollback-compatible, and survives a fresh boot", async (t) => {
	const root = await tempDir("nexus-services-title-", t);
	const dir = join(root, "instance");
	await mkdir(dir);
	const prevLinkedSchema = z.array(z.number().int().min(1).max(65535));
	const services = (vm: VM) => new GuestServices(vmGuest(vm), dir, "/workspace/repo/.nexus/services.yaml", "/workspace/repo", "agent", {});
	const first = services(fakeVm().vm);
	assert.equal(await first.attach(6006, "Storybook"), "port-6006");
	assert.deepEqual(prevLinkedSchema.parse(JSON.parse(await readFile(join(dir, "linked.json"), "utf8"))), [6006], "linked.json stays a plain port array for older releases");
	assert.deepEqual(JSON.parse(await readFile(join(dir, "linked-titles.json"), "utf8")), { "6006": "Storybook" });
	assert.equal((await first.operate("status")).find((f) => f.name === "port-6006")?.title, "Storybook");

	// Re-linking without a title keeps the existing title.
	assert.equal(await first.attach(6006), "port-6006");
	assert.equal((await first.operate("status")).find((f) => f.name === "port-6006")?.title, "Storybook");
	assert.deepEqual(JSON.parse(await readFile(join(dir, "linked-titles.json"), "utf8")), { "6006": "Storybook" });

	// Re-linking with a new title replaces it and persists the change.
	assert.equal(await first.attach(6006, "Components"), "port-6006");
	assert.equal((await first.operate("status")).find((f) => f.name === "port-6006")?.title, "Components");
	assert.deepEqual(prevLinkedSchema.parse(JSON.parse(await readFile(join(dir, "linked.json"), "utf8"))), [6006]);
	assert.deepEqual(JSON.parse(await readFile(join(dir, "linked-titles.json"), "utf8")), { "6006": "Components" });
	await first.close();

	// A fresh boot (pause/wake or controller restart) restores the titled link.
	const woken = fakeVm();
	const second = services(woken.vm);
	await second.initialize();
	assert.deepEqual(woken.routes.at(-1), ["/port-6006/"]);
	assert.equal((await second.operate("status")).find((f) => f.name === "port-6006")?.title, "Components");

	// Detaching removes the port from both linked.json and linked-titles.json.
	assert.equal(await second.detach(6006), null);
	assert.deepEqual(JSON.parse(await readFile(join(dir, "linked.json"), "utf8")), []);
	assert.deepEqual(JSON.parse(await readFile(join(dir, "linked-titles.json"), "utf8")), {});
	await second.close();

	// The controller's preview action schema refuses control characters in title.
	assert.equal(actionSchema.safeParse({ action: "preview", name: "pylon-a", port: 6006, title: "ok\x1b]52;c;YQ==\x07" }).success, false);
	assert.equal(actionSchema.safeParse({ action: "preview", name: "pylon-a", port: 6006, title: "line1\nline2" }).success, false);
	assert.equal(actionSchema.safeParse({ action: "preview", name: "pylon-a", port: 6006, title: "c1\x9b31m" }).success, false);
});

test("declared and ad hoc services report preview title and description from their declarations, and omit them when absent", async (t) => {
	const root = await tempDir("nexus-services-decl-title-", t);
	const yaml = [
		"services:",
		"  web:",
		"    command: serve web",
		"    port: 3000",
		"    health: process",
		"    preview:",
		"      title: Web App",
		"      description: Frontend dev server",
		"  plain:",
		"    command: serve plain",
		"    port: 3001",
		"    health: process",
		"    preview: true",
	].join("\n");
	const { vm, guest } = fakeVm();
	guest.file = yaml;
	const services = new GuestServices(vmGuest(vm), root, "/workspace/repo/.nexus/services.yaml", "/workspace/repo", "agent", {
		web: "https://node.ts.net:8443",
		plain: "https://node.ts.net:8444",
	});
	t.after(() => services.close());
	const facts = await services.operate("ensure");
	const web = facts.find((f) => f.name === "web");
	const plain = facts.find((f) => f.name === "plain");
	assert.equal(web?.title, "Web App");
	assert.equal(web?.description, "Frontend dev server");
	assert.equal("title" in plain!, false);
	assert.equal("description" in plain!, false);

	const { storybook } = configSchema.parse({
		services: { storybook: { command: "storybook", port: 6006, health: "process", preview: { title: "Storybook", description: "UI catalog" } } },
	}).services;
	const [adHoc] = await services.adHoc("storybook", storybook!);
	assert.equal(adHoc?.title, "Storybook");
	assert.equal(adHoc?.description, "UI catalog");
});

test("an unlinked port is saved before it stops counting as linked, unlinking again changes nothing, and a fresh boot leaves it out", async (t) => {
	const root = await tempDir("nexus-services-", t);
	const dir = join(root, "instance");
	await mkdir(dir);
	const services = (vm: VM) => new GuestServices(vmGuest(vm), dir, "/workspace/repo/.nexus/services.yaml", "/workspace/repo", "agent", {});
	const first = fakeVm();
	const running = services(first.vm);
	await running.attach(3000);
	await running.attach(4000);
	await rm(dir, { recursive: true });
	await assert.rejects(running.detach(3000), { code: "ENOENT" }, "the state directory is missing, so the save fails");
	assert.deepEqual(Object.keys(running.urls()), ["port-3000", "port-4000"], "a failed save leaves the port linked");
	await mkdir(dir);
	await running.detach(3000);
	assert.deepEqual(JSON.parse(await readFile(join(dir, "linked.json"), "utf8")), [4000]);
	assert.deepEqual(first.routes.at(-1), ["/port-4000/"]);
	assert.deepEqual(Object.keys(running.urls()), ["port-4000"]);
	assert.deepEqual((await running.operate("status")).map((f) => f.name), ["port-4000"]);
	await running.detach(3000);
	await running.detach(5000);
	assert.deepEqual(JSON.parse(await readFile(join(dir, "linked.json"), "utf8")), [4000], "a port that is not linked is left as it is");
	await running.close();

	const woken = fakeVm();
	const second = services(woken.vm);
	await second.initialize();
	assert.deepEqual(woken.routes.at(-1), ["/port-4000/"]);
	await second.attach(3000);
	assert.deepEqual(woken.routes.at(-1), ["/port-4000/", "/port-3000/"], "the port can be linked again");
	await second.close();
});

test("a port a service's preview owns is refused, naming the service, and stays previewed", async (t) => {
	const root = await tempDir("nexus-services-", t);
	const { vm, routes } = fakeVm();
	const services = new GuestServices(vmGuest(vm), root, "/workspace/repo/.nexus/services.yaml", "/workspace/repo", "agent", {});
	t.after(() => services.close());
	const { web, worker } = configSchema.parse({
		services: { web: { command: "serve", port: 3000, preview: true }, worker: { command: "work", port: 3001 } },
	}).services;
	await services.adHoc("web", web!);
	await services.adHoc("worker", worker!);
	assert.equal(await services.detach(3000), "Port 3000 is the preview of service web, not a linked port. An ad hoc service keeps its preview");
	assert.deepEqual(Object.keys(services.urls()), ["web"]);
	assert.equal(await services.detach(3001), null);
	assert.deepEqual(routes.at(-1), ["/web/"], "a service's port without a preview has nothing to unlink, nor a route");
});

test("a port whose linked name a service holds is refused, so its caller leaves that service's preview alone", async (t) => {
	const root = await tempDir("nexus-services-", t);
	const { vm, routes } = fakeVm();
	const services = new GuestServices(vmGuest(vm), root, "/workspace/repo/.nexus/services.yaml", "/workspace/repo", "agent", {});
	t.after(() => services.close());
	const { "port-6006": named } = configSchema.parse({ services: { "port-6006": { command: "serve", port: 3000, preview: true } } }).services;
	await services.adHoc("port-6006", named!);
	assert.equal(await services.detach(6006), "Service port-6006 is not a linked port, so port 6006 has no linked preview to unpublish. Rename the service");
	assert.deepEqual([Object.keys(services.urls()), routes.at(-1)], [["port-6006"], ["/port-6006/"]]);
});

const configPath = "/workspace/repo/.nexus/services.yaml";
const declared = (services: string) => `services:\n${services}`;
/** Waits for the service's reported state, as the probe's reads would see it change. The deadline only ends a hang: a loaded suite can take seconds over what takes milliseconds alone. It reads performance.now, since tests freeze Date. */
async function until(services: GuestServices, name: string, state: string) {
	const deadline = performance.now() + 60_000;
	for (;;) {
		const fact = (await services.operate("status", name))[0];
		if (fact?.state === state) return;
		if (performance.now() > deadline) assert.fail(`${name} is ${fact?.state}, not ${state}`);
		await delay(50);
	}
}

test("a service declared with a preview while the pylon runs is reported with its port, route and portal, and starts once its URL is assigned, unless stopped", async (t) => {
	const root = await tempDir("nexus-services-", t);
	const guest = fakeVm();
	const services = new GuestServices(vmGuest(guest.vm), root, configPath, "/workspace/repo", "agent", {});
	t.after(() => services.close());
	await services.initialize();
	guest.guest.file = declared("  web:\n    command: serve\n    preview: true\n  finder:\n    command: open .\n    preview: true\n    platforms: [darwin]\n");
	const web = { name: "web", state: "stopped", port: 41000, declared: true, wantsPreview: true };
	assert.deepEqual(await services.operate("status"), [web], "a service the Linux guest excludes is not reported");
	assert.deepEqual([guest.routes.at(-1), Object.keys(services.urls())], [["/web/"], ["web"]]);
	assert.deepEqual(await services.operate("status"), [web], "the port sticks");
	assert.deepEqual(JSON.parse(await readFile(join(root, "services.json"), "utf8")).web.port, 41000);
	assert.deepEqual(guest.launches, [], "it waits for its preview's URL");

	await services.setPublicUrls({ web: "https://node.example:10100" });
	assert.deepEqual(guest.launches, ["web"]);
	assert.match(guest.scripts.get("web")!, /^export PUBLIC_URL='https:\/\/node\.example:10100'$/m);
	await until(services, "web", "ready");

	await services.operate("stop", "web");
	await services.setPublicUrls({ web: "https://node.example:10101" });
	assert.deepEqual(guest.launches, ["web"], "a service stopped on purpose stays stopped");
	assert.deepEqual(await services.operate("status"), [web]);
	await services.operate("ensure");
	assert.deepEqual(guest.launches, ["web", "web"], "ensure starts it again");
});

test("a service declared without a preview while the pylon runs starts when a status first reports it, and only then", async (t) => {
	const root = await tempDir("nexus-services-", t);
	const guest = fakeVm();
	const services = new GuestServices(vmGuest(guest.vm), root, configPath, "/workspace/repo", "agent", {});
	t.after(() => services.close());
	await services.initialize();
	await services.operate("ensure");
	guest.guest.file = declared("  worker:\n    command: work\n    health: process\n");
	await services.operate("status");
	assert.deepEqual(guest.launches, ["worker"]);
	await until(services, "worker", "ready");
	await services.operate("stop", "worker");
	await services.operate("status");
	await services.setPublicUrls({});
	assert.deepEqual(guest.launches, ["worker"], "a status or new URLs do not start it again once stopped");
});

test("a start does not wait for health: ensure and new URLs return at once, the service is starting, and it fails after its timeout", { timeout: 60_000 }, async (t) => {
	const root = await tempDir("nexus-services-", t);
	const logged = t.mock.method(console, "log", () => {});
	const guest = fakeVm();
	guest.guest.listening = false;
	guest.guest.file = declared("  web:\n    command: sleep infinity\n    port: 3000\n    preview: true\n    timeoutMs: 1000\n");
	const services = new GuestServices(vmGuest(guest.vm), root, configPath, "/workspace/repo", "agent", {});
	t.after(() => services.close());
	await services.initialize();
	// The clock moves only on a tick, so a call that waited for the service's timeout would never return.
	t.mock.timers.enable({ apis: ["Date"] });
	assert.deepEqual((await services.operate("ensure")).map((f) => f.state), ["starting"]);
	await services.setPublicUrls({ web: "https://node.example:10100" });
	assert.deepEqual(guest.launches, ["web", "web"], "the new URL restarted it");
	assert.equal(
		await services.detach(3000),
		"Port 3000 is the preview of service web, not a linked port. Remove the preview from /workspace/repo/.nexus/services.yaml to unpublish it",
	);
	assert.equal((await services.operate("status"))[0]!.state, "starting");
	t.mock.timers.tick(1_000);
	await until(services, "web", "failed");
	assert.deepEqual(logged.mock.calls.map((call) => call.arguments[0]), [
		"services: web failed: Service web started but is not responding. Read logs, then restart or stop it",
	], "the restart's start replaced the first's watch, so it fails once");
});

test("a start whose process exits at once is starting until its timeout fails it, not stopped", async (t) => {
	const root = await tempDir("nexus-services-", t);
	t.mock.method(console, "log", () => {});
	const guest = fakeVm();
	guest.guest.listening = false;
	guest.guest.exits = true;
	guest.guest.file = declared("  web:\n    command: serve\n    cwd: missing\n    port: 3000\n    timeoutMs: 500\n");
	const services = new GuestServices(vmGuest(guest.vm), root, configPath, "/workspace/repo", "agent", {});
	t.after(() => services.close());
	await services.initialize();
	t.mock.timers.enable({ apis: ["Date"] });
	assert.deepEqual((await services.operate("ensure")).map((f) => f.state), ["starting"]);
	assert.equal((await services.operate("status"))[0]!.state, "starting");
	t.mock.timers.tick(500);
	await until(services, "web", "failed");
	await services.operate("stop", "web");
	assert.equal((await services.operate("status"))[0]!.state, "stopped");
});

test("an unpreview sent to the controller during an ensure of a service that never answers is answered at once", { timeout: 60_000 }, async (t) => {
	const root = await tempDir("nexus-services-", t);
	t.mock.method(console, "log", () => {});
	const guest = fakeVm();
	guest.guest.listening = false;
	guest.guest.file = declared("  web:\n    command: sleep infinity\n    port: 3000\n    preview: true\n");
	const services = new GuestServices(vmGuest(guest.vm), root, configPath, "/workspace/repo", "agent", {});
	t.after(() => services.close());
	await services.initialize();
	const record = { name: "pylon-q", createdAt: "2027-01-01T00:00:00.000Z", labels: {}, config: { diskGiB: 8, workspace: "/workspace" } } as unknown as SandboxRecord;
	const spec = { resources: { cpus: 1, memoryGiB: 1 } } as BootSpec;
	const runtime = new SandboxRuntime(root, record, spec, { vm: guest.vm, settleMs: 0, services });
	const queue = serialQueue();
	// The clock moves only on a tick, so a call that waited for the service's timeout would never return.
	t.mock.timers.enable({ apis: ["Date"] });
	const ensure = queue.run(() => runtime.handle({ action: "services", name: "pylon-q", op: "ensure" }));
	const unpreview = queue.run(() => runtime.handle({ action: "unpreview", name: "pylon-q", port: 3000 }));
	assert.deepEqual(((await ensure) as { state: string }[]).map((f) => f.state), ["starting"]);
	assert.deepEqual(await unpreview, { refused: "Port 3000 is the preview of service web, not a linked port. Remove the preview from /workspace/repo/.nexus/services.yaml to unpublish it" });
});

test("a status of a service whose health is its process checks the process once", async (t) => {
	const root = await tempDir("nexus-services-", t);
	const guest = fakeVm();
	guest.guest.file = declared("  worker:\n    command: work\n    health: process\n");
	const services = new GuestServices(vmGuest(guest.vm), root, configPath, "/workspace/repo", "agent", {});
	t.after(() => services.close());
	await services.initialize();
	await services.operate("ensure");
	await until(services, "worker", "ready");
	guest.checks.clear();
	assert.deepEqual((await services.operate("status")).map((f) => f.state), ["ready"]);
	assert.equal(guest.checks.get("worker"), 1);
});

test("statuses read the services file again only once its stamp changed", async (t) => {
	const root = await tempDir("nexus-services-", t);
	const guest = fakeVm();
	guest.guest.file = declared("  web:\n    command: serve\n    port: 3000\n    preview: true\n");
	const services = new GuestServices(vmGuest(guest.vm), root, configPath, "/workspace/repo", "agent", {});
	t.after(() => services.close());
	await services.initialize();
	assert.deepEqual((await services.operate("status")).map((f) => f.name), ["web"]);
	assert.deepEqual((await services.operate("status")).map((f) => f.name), ["web"]);
	assert.equal(guest.guest.reads, 1, "an unchanged file is not read again");
	guest.guest.file = declared("  web:\n    command: serve\n    port: 3000\n    preview: true\n  api:\n    command: serve\n    port: 3001\n    preview: true\n");
	assert.deepEqual((await services.operate("status")).map((f) => f.name), ["web", "api"]);
	assert.equal(guest.guest.reads, 2);
	guest.guest.file = undefined;
	assert.deepEqual((await services.operate("status")).map((f) => f.name), ["web", "api"], "a removed file declares nothing, and a status leaves running services to the next ensure");
	assert.equal(guest.guest.reads, 2, "a missing file is never read");
});

test("a services status that changes nothing leaves status.json as it was, and one that configures a newly declared preview rewrites it", async (t) => {
	const root = await tempDir("nexus-services-", t);
	t.mock.method(console, "log", () => {});
	const guest = fakeVm();
	guest.guest.file = declared("  web:\n    command: serve\n    port: 3000\n    preview: true\n");
	const services = new GuestServices(vmGuest(guest.vm), root, configPath, "/workspace/repo", "agent", {});
	t.after(() => services.close());
	await services.initialize();
	const record = { name: "pylon-q", createdAt: "2027-01-01T00:00:00.000Z", labels: {}, config: { diskGiB: 8, workspace: "/workspace" } } as unknown as SandboxRecord;
	const runtime = new SandboxRuntime(root, record, { resources: { cpus: 1, memoryGiB: 1 } } as BootSpec, { vm: guest.vm, settleMs: 0, services });
	const status = join(root, "status.json");
	await runtime.handle({ action: "services", name: "pylon-q", op: "ensure" });
	const written = await stat(status);
	await runtime.handle({ action: "services", name: "pylon-q", op: "status" });
	assert.equal((await stat(status)).ino, written.ino, "the status file was written again, although nothing in it changed");
	guest.guest.file = declared("  web:\n    command: serve\n    port: 3000\n    preview: true\n  api:\n    command: serve\n    port: 3001\n    preview: true\n");
	await runtime.handle({ action: "services", name: "pylon-q", op: "status" });
	assert.notEqual((await stat(status)).ino, written.ino);
	assert.deepEqual(Object.keys(JSON.parse(await readFile(status, "utf8")).previews), ["web", "api"], "the probe's preview gateway reads the new preview's origin from it");
});

/** What the guest's health check prints for the port, and the path if given. A check still running after 60 s is killed, which only ends a hang. */
function answers(port: number, path?: string): Promise<{ answer: string }> {
	return new Promise((accept, reject) =>
		execFile("python3", ["-c", answersScript, String(port), ...(path === undefined ? [] : [path])], { timeout: 60_000 }, (error, stdout) =>
			error ? reject(error) : accept({ answer: stdout.trim() })),
	);
}
/** Answers 200, 302 or 503 by path, and 421 to a Host that is not its own address, as Vite's host check would. */
async function healthServer(host: string): Promise<Server & { port: number; hosts: string[] }> {
	const hosts: string[] = [];
	const server = createHttpServer((req, res) => {
		hosts.push(req.headers.host ?? "");
		const own = host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
		res.statusCode = req.headers.host !== own ? 421 : req.url === "/ok" ? 200 : req.url === "/moved" ? 302 : 503;
		res.end();
	});
	await new Promise<void>((accept, reject) => server.once("error", reject).listen(0, host, accept));
	const port = (server.address() as { port: number }).port;
	return Object.assign(server, { port, hosts });
}

test("the health check asks the port itself on 127.0.0.1 or else ::1, as its own Host, wants a 2xx or 3xx, and gives up after 2 s in all", async (t) => {
	const v6 = await healthServer("::1");
	const v4 = await healthServer("127.0.0.1");
	// Sends its status line a byte at a time, each well within a socket timeout, and never finishes.
	const trickle = createTcpServer((socket) => {
		const bytes = Buffer.from("HTTP/1.1 200 OK\r\nX-Slow: " + "y".repeat(100));
		let sent = 0;
		const timer = setInterval(() => socket.write(sent < bytes.length ? bytes.subarray(sent, ++sent) : "y"), 300);
		socket.on("close", () => clearInterval(timer)).on("error", () => {});
	});
	await new Promise<void>((accept) => trickle.listen(0, "127.0.0.1", accept));
	t.after(() => {
		v6.close();
		v4.close();
		trickle.close();
	});
	const slow = (trickle.address() as { port: number }).port;

	assert.equal((await answers(v6.port)).answer, "True", "a port on ::1 alone listens");
	assert.equal((await answers(v6.port, "/ok")).answer, "True");
	assert.equal((await answers(v6.port, "/moved")).answer, "True", "a redirect is not followed, and counts as healthy");
	assert.equal((await answers(v6.port, "/down")).answer, "False");
	assert.deepEqual(new Set(v6.hosts), new Set([`[::1]:${v6.port}`]), "it asked ::1 as its own Host");
	assert.equal((await answers(v4.port, "/ok")).answer, "True");
	assert.deepEqual(new Set(v4.hosts), new Set([`127.0.0.1:${v4.port}`]));
	assert.equal((await answers(slow, "/")).answer, "False", "a response that trickles in forever is not healthy, so the check gave up after 2 s in all, not each socket read's");
	v6.close();
	assert.equal((await answers(v6.port)).answer, "False", "a port nothing listens on does not");
});
