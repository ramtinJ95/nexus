import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, request } from "node:http";
import { connect, createServer as createNetServer } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createDockerBackend } from "./docker-backend.ts";
import { createServiceSupervisors } from "./guest-services.ts";
import { dockerHostBridge } from "./docker-host-bridge.ts";
import { dockerServiceGuest } from "./docker-service-guest.ts";
import { GuestServices } from "../pylon-vm/services.ts";
import { checkedIn } from "../pylon-vm/guest.ts";
import type { BundleId, PylonId } from "../foundation/ids.ts";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { coreCall } from "../probe/guest/core.ts";
import { probePauseSessions } from "../probe/run.ts";
import { deadPort, freePort, tempDir } from "../test-support/kit.ts";
import { checkoutDir, home, servicesFile, workspaceDir } from "../../images/pylon/nexus-contract.ts";
import { hookFailsBoot } from "../guest-contract.ts";
import { bootHooks, diskSetup, resumeCommands } from "./pylon-boot.ts";
import type { BootInputs } from "../protocol/spawn.ts";

type Reply = { stdout?: string; stderr?: string; code?: number };
const execFileAsync = promisify(execFile);

/**
 * A `docker` first on PATH that logs each argv and answers from `replies`, keyed by the longest leading run of its
 * arguments joined by spaces. Its `exec` runs the command on this host instead, with the container's checkout and
 * other directories under `root`, so a container's files are the test's. The boot policy's commands call runuser and
 * chown, which only root may, so those are only logged, and one that names nexus-fails exits 3.
 */
async function fakeDocker(t: TestContext, replies: Record<string, Reply> = {}) {
  const bin = await realpath(await mkdtemp(join(tmpdir(), "nexus-fake-docker-")));
  // A docker call can still be running when the call beside it fails the operation, and it writes here until it exits.
  t.after(() => rm(bin, { recursive: true, force: true, maxRetries: 10 }));
  const root = join(bin, "container");
  await mkdir(join(root, "home"), { recursive: true });
  await writeFile(join(bin, "replies.json"), JSON.stringify(replies));
  await writeFile(join(bin, "docker"), `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(join(bin, "calls"))}, JSON.stringify(argv) + "\\n");
if (argv[0] === "exec") {
  let i = 1, cwd = ${JSON.stringify(bin)};
  for (; argv[i].startsWith("--"); i++) if (argv[i] === "--workdir") cwd = remap(argv[++i]); else if (argv[i] === "--env") i++;
  const command = argv.slice(i + 1);
  // A file written from stdin (docker-service-guest.ts, writeFile), such as a service's script, names the container's
  // paths as the arguments do, so its bytes are remapped as they are.
  if (command[2] === 'cat > "$1"') {
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk)).on("end", () => writeFileSync(remap(command[4]), remap(Buffer.concat(chunks).toString("latin1")), "latin1"));
  } else if (command.some((arg) => /^('runuser'|chown )/.test(arg))) {
    if (command.some((arg) => arg.includes("nexus-hook-fails-boot"))) { process.stdout.write("hook preamble\\ndotfiles hook refused boot\\n"); process.exit(${hookFailsBoot}); }
    if (command.some((arg) => arg.includes("nexus-hook-timeout-124"))) process.exit(124);
    if (command.some((arg) => arg.includes("nexus-hook-hangs"))) { setTimeout(() => {}, 60_000); }
    else process.exit(command.some((arg) => arg.includes("nexus-fails")) ? 3 : 0);
  }
  else {
    const [program, ...args] = command.map(remap);
    const child = spawn(program, args, { cwd, stdio: "inherit" });
    process.on("SIGTERM", () => { child.kill("SIGKILL"); process.exit(143); });
    child.on("exit", (code) => process.exit(code ?? 1));
  }
} else {
  const replies = JSON.parse(readFileSync(${JSON.stringify(join(bin, "replies.json"))}, "utf8"));
  let reply = {};
  for (let n = argv.length; n > 0; n--) if (replies[argv.slice(0, n).join(" ")]) { reply = replies[argv.slice(0, n).join(" ")]; break; }
  process.stdout.write(reply.stdout ?? "");
  process.stderr.write(reply.stderr ?? "");
  process.exitCode = reply.code ?? 0;
}
function remap(arg) {
  if (arg === ${JSON.stringify(home)}) return ${JSON.stringify(join(root, "home"))};
  return arg.replaceAll(${JSON.stringify(checkoutDir)}, ${JSON.stringify(join(root, "checkout"))}).replaceAll(${JSON.stringify(workspaceDir)}, ${JSON.stringify(join(root, "workspace"))}).replaceAll("/run/nexus-services", ${JSON.stringify(join(root, "run"))}).replaceAll("/var/lib/pi-sandbox", ${JSON.stringify(join(root, "pi-sandbox"))})
    .replaceAll("/var/lib/nexus", ${JSON.stringify(join(root, "var"))}).replaceAll("/home/user/.nexus", ${JSON.stringify(join(root, "nexus"))})
    .replaceAll("/proc/1/fd/1", ${JSON.stringify(join(root, "container.log"))});
}
`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => { process.env.PATH = path; });
  return {
    root,
    answer: (next: Record<string, Reply>) => writeFile(join(bin, "replies.json"), JSON.stringify(next)),
    async calls(): Promise<string[][]> {
      return (await readFile(join(bin, "calls"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
    },
  };
}

const pylon = "pylon-a" as PylonId;
const images = { "img-test00000000": "nexus-test:latest" } as const;
const running = (id: string, labels: Record<string, string>) => ({
  stdout: JSON.stringify([{ Id: id, State: { Status: "running", StartedAt: "2026-10-27T00:00:00Z", ExitCode: 0 }, Config: { Labels: labels } }]),
});
const hasPair = (argv: readonly string[], a: string, b: string) => argv.some((arg, i) => arg === a && argv[i + 1] === b);

test("every container and checkpoint lookup is scoped by a --filter for each of the backend's labels", async (t) => {
  const docker = await fakeDocker(t);
  const backend = createDockerBackend({ images, labels: { "nexus.test": "pin", "nexus.run": "7" } });
  assert.deepEqual(await backend.list(), []);
  const lookups = (await docker.calls()).filter((argv) => argv[0] === "ps" || argv[0] === "images");
  assert.deepEqual(lookups.map((argv) => argv[0]).sort(), ["images", "ps"]);
  for (const argv of lookups) {
    assert.ok(hasPair(argv, "--filter", "label=nexus.test=pin") && hasPair(argv, "--filter", "label=nexus.run=7"), argv.join(" "));
  }
});

test("a docker failure names the command and Docker's trimmed stderr, or Node's reason when Docker said nothing", async (t) => {
  const docker = await fakeDocker(t, { ps: { stderr: "\n  Cannot connect to the Docker daemon  \n", code: 1 } });
  const backend = createDockerBackend({ images, labels: { "nexus.test": "pin" } });
  await assert.rejects(backend.list(), { message: /^docker ps .*: Cannot connect to the Docker daemon$/ });

  await docker.answer({ ps: { code: 1 } });
  await assert.rejects(backend.list(), { message: /^docker ps .*: Command failed: docker ps / });
});

test("a container removed between its listing and its inspection is left out, and one still there is listed", async (t) => {
  await fakeDocker(t, {
    ps: { stdout: "gone\nkept\n" },
    "container inspect gone": { stderr: "Error response from daemon: No such container: gone\n", code: 1 },
    "container inspect kept": running("kept", { "nexus.pylon": pylon, "nexus.image": "img-test00000000", "nexus.booted-from": "" }),
  });
  const backend = createDockerBackend({ images });
  assert.deepEqual((await backend.list()).map((p) => [p.pylonId, p.vm]), [[pylon, "running"]]);
});

test("a pylon's state reads only its own container, or with none its checkpoints, so a paused pylon is stopped and one with neither absent", async (t) => {
  const docker = await fakeDocker(t, { ps: { stdout: "c1\n" }, "container inspect c1": running("c1", { "nexus.pylon": pylon, "nexus.image": "img-test00000000", "nexus.booted-from": "" }) });
  const backend = createDockerBackend({ images });
  assert.equal(await backend.state(pylon), "running");
  const checkpoint = { Id: "i1", Created: "2026-10-27T00:00:00Z", Config: { Labels: { "nexus.pylon": pylon, "nexus.image": "img-test00000000", "nexus.checkpoint": "ckpt-a-1" } } };
  await docker.answer({ images: { stdout: "i1\n" }, "image inspect i1": { stdout: JSON.stringify([checkpoint]) } });
  assert.equal(await backend.state(pylon), "stopped");
  await docker.answer({});
  assert.equal(await backend.state(pylon), "absent");
  for (const argv of (await docker.calls()).filter((argv) => argv[0] === "ps" || argv[0] === "images")) {
    assert.ok(hasPair(argv, "--filter", `label=nexus.pylon=${pylon}`), argv.join(" "));
  }
});

test("a guest exec answers its exit code with stdout then stderr, a nonzero exit as a result, and a timeout as a null exit code with the output so far", async (t) => {
  const docker = await fakeDocker(t, { ps: { stdout: "c1\n" }, "container inspect c1": running("c1", { "nexus.pylon": pylon }) });
  const guest = createDockerBackend({ images, labels: { "nexus.test": "pin" } }).guest(pylon);
  const cwd = docker.root;

  assert.deepEqual(await guest.exec(["sh", "-c", "printf err >&2; pwd"], { cwd, timeoutMs: 60_000 }), { exitCode: 0, output: `${cwd}\nerr`, truncated: false });
  assert.deepEqual(await guest.exec(["sh", "-c", "printf out; printf err >&2; exit 7"], { cwd, timeoutMs: 60_000 }), { exitCode: 7, output: "outerr", truncated: false });
  assert.deepEqual(await guest.exec(["sh", "-c", "printf partial; exec sleep 30"], { cwd, timeoutMs: 1500 }), { exitCode: null, output: "partial", truncated: false });
  const lookup = (await docker.calls()).find((argv) => argv[0] === "ps")!;
  assert.ok(hasPair(lookup, "--filter", `label=nexus.pylon=${pylon}`) && hasPair(lookup, "--filter", "label=nexus.test=pin"), lookup.join(" "));
});

test("before a spawn reaches a container, its services, links and preview origins are unavailable, naming why", async (t) => {
  await fakeDocker(t);
  const guest = createDockerBackend({ images }).guest(pylon);
  const why = "pylon-a is not running, or no spawn has reached it since the probe started";
  assert.deepEqual(guest.previewOrigin("web"), { unavailable: why });
  await assert.rejects(guest.services("list"), { message: why });
  await assert.rejects(guest.linkPort(8000), { message: why });
});

test("a container's services file is read by its stamp, a missing one declares no services, and one the container cannot read or a failed step fails with the exit code and the output", async (t) => {
  const docker = await fakeDocker(t);
  const dir = await tempDir("nexus-docker-services-", t);
  const guest = dockerServiceGuest(pylon);
  t.after(() => guest.close());
  const services = new GuestServices(guest, dir, servicesFile, checkoutDir, "user", {});
  assert.equal(await guest.stamp(servicesFile), null);
  assert.equal(await guest.readFile(servicesFile), null);
  assert.deepEqual(await services.operate("status"), []);
  await assert.rejects(services.attach(22), { message: "Port 22 is Nexus's own, so it cannot be previewed" });

  await mkdir(join(docker.root, "checkout", ".nexus", "services.yaml"), { recursive: true });
  await assert.rejects(guest.readFile(servicesFile), { message: new RegExp(`^reading ${checkoutDir}/\\.nexus/services\\.yaml in pylon-a exited 1: cat: .*Is a directory$`) });
  await writeFile(join(docker.root, "run"), "");
  await assert.rejects(checkedIn(guest, "mkdir -p /run/nexus-services/x"), { message: /^Guest command exited 1: mkdir: .*/ });
  assert.deepEqual(await guest.execute("echo out; echo err >&2; exit 3", 10_000), { exitCode: 3, output: "out\nerr\n" });
  await guest.writeFile(`${checkoutDir}/written`, "content");
  assert.equal((await guest.readFile(`${checkoutDir}/written`))?.toString(), "content");
});

test("the Docker backend's services manager links a titled port and reports its title in the service fact", async (t) => {
  const docker = await fakeDocker(t);
  const prefix = `nexus-docker-title-${process.pid}-${Date.now()}`;
  const supervisor = createServiceSupervisors(prefix, (id) => dockerServiceGuest(id));
  t.after(() => supervisor.delete(pylon));
  t.after(() => execFileAsync("pkill", ["-f", join(docker.root, "pi-sandbox")]).catch(() => undefined));
  await supervisor.supervise(pylon, {}, true);
  const ops = supervisor.guestOps(pylon);
  assert.equal(await ops.linkPort(6006, "Storybook"), "port-6006");
  const listed = await ops.services("list");
  assert.equal(listed.services.find((f) => f.name === "port-6006")?.title, "Storybook");
});

test("the ingress sends each request to its longest matching route's port, without the prefix and with Gondolin's forwarded headers, and answers 404 without a route and 502 without a listener", async (t) => {
  await fakeDocker(t);
  const app = createServer((req, res) => res.end(JSON.stringify({ url: req.url, host: req.headers.host, forwarded: [req.headers["x-forwarded-host"], req.headers["x-forwarded-proto"], req.headers["x-forwarded-prefix"]] })));
  await new Promise<void>((accept) => app.listen(0, "127.0.0.1", accept));
  t.after(() => app.close());
  const port = (app.address() as { port: number }).port;
  const guest = dockerServiceGuest(pylon);
  t.after(() => guest.close());
  const base = await guest.ingress();
  guest.setIngressRoutes([{ prefix: "/web/", port: 1, stripPrefix: true }, { prefix: "/web/api/", port, stripPrefix: true }, { prefix: "/down/", port: await deadPort(t), stripPrefix: true }]);
  const body = await new Promise<string>((accept, reject) => {
    request(new URL("/web/api/x?y=1", base), { headers: { host: "pylon.example:8443" } }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; }).on("end", () => accept(text));
    }).on("error", reject).end();
  });
  assert.deepEqual(JSON.parse(body), { url: "/x?y=1", host: "pylon.example:8443", forwarded: ["pylon.example:8443", "http", "/web/api"] });
  assert.equal((await fetch(new URL("/web/api", base))).status, 200, "the prefix alone is routed, as /");
  assert.equal((await fetch(new URL("/elsewhere/", base))).status, 404);
  assert.equal((await fetch(new URL("/down/", base))).status, 502);
});

test("the ingress answers a request target that is no URL path with 400, also on an upgrade, and goes on serving", async (t) => {
  await fakeDocker(t);
  const guest = dockerServiceGuest(pylon);
  t.after(() => guest.close());
  const base = await guest.ingress();
  const raw = (head: string) => new Promise<string>((accept, reject) => {
    const socket = connect(Number(base.port), "127.0.0.1", () => socket.end(head));
    let text = "";
    socket.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; }).on("end", () => accept(text)).on("error", reject);
  });
  assert.match(await raw("GET //%/ HTTP/1.1\r\nHost: x\r\n\r\n"), /^HTTP\/1\.1 400 /);
  assert.match(await raw("GET //%/ HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"), /^HTTP\/1\.1 400 /);
  assert.equal((await fetch(new URL("/elsewhere/", base))).status, 404, "the ingress still answers");
});

test("a boot clears the pid files, starts the relay and ensures the services; a later spawn only gives new URLs; a probe restart restarts them; a failed supervisor is retried; an ad hoc service starts", async (t) => {
  // Only the image is there. A reply to every `images` would also list it as a checkpoint, which the delete at the
  // end cannot inspect, so a failure before the container is listed would show as that delete's instead.
  const docker = await fakeDocker(t, { "images -q --filter": { stdout: "nexus-test\n" } });
  // The relay and the service loops run on this host, under the container's directory.
  t.after(() => execFileAsync("pkill", ["-f", join(docker.root, "pi-sandbox")]).catch(() => undefined));
  t.after(() => rm(join(tmpdir(), "nexus-docker-services", pylon), { recursive: true, force: true }));
  await mkdir(join(docker.root, "checkout", ".nexus"), { recursive: true });
  const declare = (yaml: string) => writeFile(join(docker.root, "checkout", ".nexus", "services.yaml"), yaml);
  await declare("services:\n  web:\n    command: sleep 1000\n    health: process\n");
  const boot = {
    pylonId: pylon, image: "img-test00000000" as const, source: { kind: "fresh" as const, preSetup: null }, resources: { cpus: 1, memoryGiB: 1, diskGiB: 1 },
    network: { allowedHosts: [], secrets: [] }, repo: { kind: "empty" as const, branch: "main" }, dotfiles: { repo: "https://example.com/dotfiles.git", ref: "main" },
  };
  const live = { previews: [], overlay: [] };
  const execs = async () => (await docker.calls()).filter((argv) => argv[0] === "exec").map((argv) => argv.join(" "));
  const pidFilesCleared = (lines: string[]) => lines.filter((line) => line.includes("rm -f /var/lib/pi-sandbox/services/*.pid")).length;
  const relayStarts = (lines: string[]) => lines.filter((line) => line.includes("setsid env -u NEXUS_GUEST_COMMAND /bin/sh -c")).length;
  const pid = () => readFile(join(docker.root, "pi-sandbox", "services", "web.pid"), "utf8");
  const web = (state: string) => ({ name: "web", state, declared: true, wantsPreview: false });
  const facts = async (backend: ReturnType<typeof createDockerBackend>) => (await backend.guest(pylon).services("list")).services.map(({ port: _port, ...fact }) => fact);

  // Each backend's supervisor listens on an ingress until a delete closes it, which runs here while fakeDocker's docker is still on PATH.
  const backends: ReturnType<typeof createDockerBackend>[] = [];
  const probe = () => { const b = createDockerBackend({ images }); backends.push(b); return b; };
  try {
    const backend = probe();
    await backend.ensureRunning(boot, live, AbortSignal.timeout(60_000));
    let lines = await execs();
    assert.equal(pidFilesCleared(lines), 1, "the boot cleared the pid files its disk carried");
    assert.equal(relayStarts(lines), 1, "the boot started the relay");
    assert.deepEqual(await facts(backend), [web("ready")], "the boot ensured web");
    const booted = await pid();

    await docker.answer({ ps: { stdout: "c1\n" }, "container inspect c1": running("c1", { "nexus.pylon": pylon }) });
    await backend.ensureRunning(boot, live, AbortSignal.timeout(60_000));
    lines = await execs();
    assert.deepEqual([pidFilesCleared(lines), relayStarts(lines), await pid()], [1, 1, booted], "a later spawn rebuilt nothing and left web running");

    const restarted = probe();
    await restarted.ensureRunning(boot, live, AbortSignal.timeout(60_000));
    lines = await execs();
    assert.deepEqual([pidFilesCleared(lines), relayStarts(lines)], [1, 1], "a probe restart starts no relay and clears no pid file");
    assert.notEqual(await pid(), booted, "a probe restart restarted web");
    assert.deepEqual(await facts(restarted), [web("ready")]);

    await declare("services:\n  web: {}\n");
    const again = probe();
    await assert.rejects(again.ensureRunning(boot, live, AbortSignal.timeout(60_000)), /invalid \.nexus\/services\.yaml/);
    await assert.rejects(again.guest(pylon).services("list"), { message: "pylon-a is not running, or no spawn has reached it since the probe started" }, "the failed supervisor was dropped");
    await declare("services:\n  web:\n    command: sleep 1000\n    health: process\n");
    await again.ensureRunning(boot, live, AbortSignal.timeout(60_000));
    assert.deepEqual(await facts(again), [web("ready")], "the next spawn made the supervisor again");

    const adHoc = (await again.guest(pylon).startService("adhoc", { command: "sleep 1000", health: "process" })).map(({ port: _port, ...fact }) => fact);
    assert.deepEqual(adHoc, [{ name: "adhoc", state: "ready", declared: false, wantsPreview: false }]);
  } finally {
    for (const b of backends) await b.ensureDeleted(pylon, AbortSignal.timeout(60_000));
  }
});

test("a boot runs the boot policy in the container: the hooks on every boot, a new container's setup, and a disk's resume in the background; a failed setup removes the container", async (t) => {
  const docker = await fakeDocker(t, { images: { stdout: "nexus-test\n" } });
  t.after(() => execFileAsync("pkill", ["-f", join(docker.root, "pi-sandbox")]).catch(() => undefined));
  t.after(() => rm(join(tmpdir(), "nexus-docker-services", pylon), { recursive: true, force: true }));
  const boot: BootInputs & { source: { kind: "fresh" } } = {
    pylonId: pylon, image: "img-test00000000", source: { kind: "fresh", preSetup: "make" }, resources: { cpus: 1, memoryGiB: 1, diskGiB: 1 },
    network: { allowedHosts: [], secrets: [] }, repo: { kind: "clone", url: "https://example.com/r.git", checkout: { branch: "main", commit: "c0ffee" } },
    dotfiles: { repo: "https://example.com/dotfiles.git", ref: "main" }, gitIdentity: { name: "Example Person", email: "person@example.com" },
    ownerSetup: { person: "alice@example.com", files: [{ path: ".claude/CLAUDE.md", content: "alice-wrote-this\n" }] },
  };
  const live = { previews: [], overlay: [] };
  /** The boot policy's commands the container ran since `from` calls, with each resume as `resume` and its commands. */
  const policy = async (from: number) => (await docker.calls()).slice(from).filter((argv) => argv[0] === "exec").flatMap((argv) => {
    const resume = argv.findIndex((arg) => arg.includes("resume: exited"));
    if (resume > 0) return [["resume", ...argv.slice(resume + 1)]];
    const lc = argv.indexOf("-lc");
    return lc > 0 && /^('runuser'|chown )/.test(argv[lc + 1]!) ? [[argv[lc + 1]!]] : [];
  });
  const backends: ReturnType<typeof createDockerBackend>[] = [];
  const probe = () => { const b = createDockerBackend({ images }); backends.push(b); return b; };
  try {
    await probe().ensureRunning(boot, live, AbortSignal.timeout(60_000));
    assert.deepEqual(await policy(0), [...bootHooks(boot), ...diskSetup(boot).commands].map((command) => [command]), "a new container runs the hooks, then its setup, and no resume");
    assert.equal(bootHooks(boot).filter((hook) => hook.includes("own setup: applied")).length, 1, "the hooks include the owner's files");

    let from = (await docker.calls()).length;
    const stopped = { stdout: JSON.stringify([{ Id: "c1", State: { Status: "exited", StartedAt: "2026-10-27T00:00:00Z", ExitCode: 0 }, Config: { Labels: { "nexus.pylon": pylon } } }]) };
    await docker.answer({ images: { stdout: "nexus-test\n" }, ps: { stdout: "c1\n" }, "container inspect c1": stopped });
    await probe().ensureRunning(boot, live, AbortSignal.timeout(60_000));
    assert.deepEqual(await policy(from), [...bootHooks(boot).map((command) => [command]), ["resume", ...resumeCommands]], "a boot from the container's disk runs the hooks and the resume, and no setup");

    from = (await docker.calls()).length;
    await docker.answer({ images: { stdout: "nexus-test\n" }, ps: { stdout: "c1\n" }, "container inspect c1": running("c1", { "nexus.pylon": pylon }) });
    await probe().ensureRunning(boot, live, AbortSignal.timeout(60_000));
    assert.deepEqual(await policy(from), [], "a running container runs no boot policy");

    from = (await docker.calls()).length;
    await docker.answer({ images: { stdout: "nexus-test\n" }, "ps -a -q --filter name=^pylon-a$": { stdout: "c9\n" } });
    const failing = { ...boot, source: { kind: "fresh" as const, preSetup: "nexus-fails" } };
    await assert.rejects(probe().ensureRunning(failing, live, AbortSignal.timeout(60_000)), { code: "setup-failed", message: "pylon-a: Setup exited 3. Its instance had no checkpoint, so it was removed, and a retry boots the pylon fresh" });
    const calls = (await docker.calls()).slice(from);
    assert.deepEqual(await policy(from), [...bootHooks(failing), ...diskSetup(failing).commands.slice(0, 3)].map((command) => [command]), "setup stops at the command that failed");
    assert.ok(calls.some((argv) => argv.join(" ") === "rm --force c9"), "the container is removed");
  } finally {
    await docker.answer({});
    for (const b of backends) await b.ensureDeleted(pylon, AbortSignal.timeout(60_000));
  }
});

test("a boot hook that exits hookFailsBoot removes the container this call created so a retry boots fresh", async (t) => {
  const docker = await fakeDocker(t, { images: { stdout: "nexus-test\n" }, "ps -a -q --filter name=^pylon-a$": { stdout: "c10\n" } });
  t.after(() => execFileAsync("pkill", ["-f", join(docker.root, "pi-sandbox")]).catch(() => undefined));
  t.after(() => rm(join(tmpdir(), "nexus-docker-services", pylon), { recursive: true, force: true }));
  const boot: BootInputs & { source: { kind: "fresh" } } = {
    pylonId: pylon, image: "img-test00000000", source: { kind: "fresh", preSetup: null }, resources: { cpus: 1, memoryGiB: 1, diskGiB: 1 },
    network: { allowedHosts: [], secrets: [] }, repo: { kind: "empty", branch: "main" },
    dotfiles: { repo: "https://example.com/nexus-hook-fails-boot.git", ref: "main" },
  };
  const backend = createDockerBackend({ images });
  try {
    await assert.rejects(
      backend.ensureRunning(boot, { previews: [], overlay: [] }, AbortSignal.timeout(60_000)),
      { code: "backend", message: "dotfiles hook refused boot" },
    );
    const calls = await docker.calls();
    assert.ok(calls.some((argv) => argv.join(" ") === "rm --force c10"), "the newly created container is removed when a boot hook fails the boot");
  } finally {
    await docker.answer({});
    await backend.ensureDeleted(pylon, AbortSignal.timeout(60_000));
  }
});

test("a boot hook that times out fails the boot and removes the container this call created", async (t) => {
  const docker = await fakeDocker(t, { images: { stdout: "nexus-test\n" }, "ps -a -q --filter name=^pylon-a$": { stdout: "c11\n" } });
  t.after(() => execFileAsync("pkill", ["-f", join(docker.root, "pi-sandbox")]).catch(() => undefined));
  t.after(() => rm(join(tmpdir(), "nexus-docker-services", pylon), { recursive: true, force: true }));
  const boot: BootInputs & { source: { kind: "fresh" } } = {
    pylonId: pylon, image: "img-test00000000", source: { kind: "fresh", preSetup: null }, resources: { cpus: 1, memoryGiB: 1, diskGiB: 1 },
    network: { allowedHosts: [], secrets: [] }, repo: { kind: "empty", branch: "main" },
    dotfiles: { repo: "https://example.com/nexus-hook-hangs.git", ref: "main" },
  };
  const backend = createDockerBackend({ images, hookTimeoutMs: 200 });
  try {
    await assert.rejects(
      backend.ensureRunning(boot, { previews: [], overlay: [] }, AbortSignal.timeout(60_000)),
      { code: "backend", message: /^Boot hook 1 of 2 did not finish within 0\.2 s, so the boot failed$/ },
    );
    const calls = await docker.calls();
    assert.ok(calls.some((argv) => argv.join(" ") === "rm --force c11"), "the newly created container is removed when a boot hook times out");
  } finally {
    await docker.answer({});
    await backend.ensureDeleted(pylon, AbortSignal.timeout(60_000));
  }
});

test("a container whose boot has not finished lists and reads as booting, as a pylon-vm does, and as running once the boot ends", async (t) => {
  const docker = await fakeDocker(t, { images: { stdout: "nexus-test\n" }, "ps -a -q --filter name=^pylon-a$": { stdout: "c13\n" } });
  t.after(() => execFileAsync("pkill", ["-f", join(docker.root, "pi-sandbox")]).catch(() => undefined));
  t.after(() => rm(join(tmpdir(), "nexus-docker-services", pylon), { recursive: true, force: true }));
  const boot: BootInputs & { source: { kind: "fresh" } } = {
    pylonId: pylon, image: "img-test00000000", source: { kind: "fresh", preSetup: null }, resources: { cpus: 1, memoryGiB: 1, diskGiB: 1 },
    network: { allowedHosts: [], secrets: [] }, repo: { kind: "empty", branch: "main" },
    // Holds the boot in its first hook until the hook times out.
    dotfiles: { repo: "https://example.com/nexus-hook-hangs.git", ref: "main" },
  };
  const backend = createDockerBackend({ images, hookTimeoutMs: 3000 });
  const listed = { stdout: "c13\n" };
  const inspected = running("c13", { "nexus.pylon": pylon, "nexus.image": "img-test00000000", "nexus.booted-from": "" });
  try {
    const boot$ = backend.ensureRunning(boot, { previews: [], overlay: [] }, AbortSignal.timeout(60_000));
    // Handled here too, so an assertion that fails before the rejects below leaves no unhandled rejection.
    boot$.catch(() => undefined);
    // Once the container is made, Docker lists it running.
    while (!(await docker.calls()).some((argv) => argv[0] === "run")) await new Promise((resolve) => setTimeout(resolve, 20));
    await docker.answer({ "ps -a -q --filter name=^pylon-a$": listed, ps: listed, "container inspect c13": inspected });
    assert.deepEqual((await backend.list()).map((p) => [p.pylonId, p.vm]), [[pylon, "booting"]]);
    assert.equal(await backend.state(pylon), "booting");
    await assert.rejects(boot$, { code: "backend" });
    assert.deepEqual((await backend.list()).map((p) => [p.pylonId, p.vm]), [[pylon, "running"]], "the boot ended, so the container is no longer booting");
  } finally {
    await docker.answer({});
    await backend.ensureDeleted(pylon, AbortSignal.timeout(60_000));
  }
});

test("nonzero boot hook exits other than hookFailsBoot (including 124) only log and let the boot continue, matching the VM", async (t) => {
  const docker = await fakeDocker(t, { images: { stdout: "nexus-test\n" }, "ps -a -q --filter name=^pylon-a$": { stdout: "c12\n" } });
  t.after(() => execFileAsync("pkill", ["-f", join(docker.root, "pi-sandbox")]).catch(() => undefined));
  t.after(() => rm(join(tmpdir(), "nexus-docker-services", pylon), { recursive: true, force: true }));
  const makeBoot = (repo: string): BootInputs & { source: { kind: "fresh" } } => ({
    pylonId: pylon, image: "img-test00000000", source: { kind: "fresh", preSetup: null }, resources: { cpus: 1, memoryGiB: 1, diskGiB: 1 },
    network: { allowedHosts: [], secrets: [] }, repo: { kind: "empty", branch: "main" },
    dotfiles: { repo, ref: "main" },
  });
  const backend = createDockerBackend({ images });
  try {
    for (const [marker, code] of [["nexus-fails", 3], ["nexus-hook-timeout-124", 124]] as const) {
      const from = (await docker.calls()).length;
      await backend.ensureRunning(makeBoot(`https://example.com/${marker}.git`), { previews: [], overlay: [] }, AbortSignal.timeout(60_000));
      const calls = (await docker.calls()).slice(from);
      assert.ok(!calls.some((argv) => argv[0] === "rm"), `hook exit ${code} does not remove the container`);
      assert.match(await readFile(join(docker.root, "container.log"), "utf8"), new RegExp(`Boot hook exited ${code}`));
    }
  } finally {
    await docker.answer({});
    await backend.ensureDeleted(pylon, AbortSignal.timeout(60_000));
  }
});

test("a boot that carries harness definitions labels its container with them, which a probe that restarts reads back", async (t) => {
  const docker = await fakeDocker(t, { images: { stdout: "nexus-test\n" } });
  t.after(() => execFileAsync("pkill", ["-f", join(docker.root, "pi-sandbox")]).catch(() => undefined));
  t.after(() => rm(join(tmpdir(), "nexus-docker-services", pylon), { recursive: true, force: true }));
  const harnesses = {
    "node-repl": {
      label: "Node REPL", menu: { text: "New Node REPL", place: 9 }, activity: "herdr", signIn: null,
      session: { command: "node", flags: [], oneTerminal: false, prompt: false }, setup: { files: [] }, shared: false, install: { kind: "none" },
    },
  } as const;
  const boot: BootInputs = {
    pylonId: pylon, image: "img-test00000000", source: { kind: "fresh", preSetup: null }, resources: { cpus: 1, memoryGiB: 1, diskGiB: 1 },
    network: { allowedHosts: [], secrets: [] }, repo: { kind: "clone", url: "https://example.com/r.git", checkout: { branch: "main", commit: "c0ffee" } }, harnesses,
  };
  const booted = createDockerBackend({ images });
  try {
    await booted.ensureRunning(boot, { previews: [], overlay: [] }, AbortSignal.timeout(60_000));
    const label = (await docker.calls()).find((argv) => argv[0] === "run")!.find((arg) => arg.startsWith("nexus.harnesses="))!;
    const [name, value] = [label.slice(0, label.indexOf("=")), label.slice(label.indexOf("=") + 1)];
    await docker.answer({ ps: { stdout: "c1\n" }, "container inspect c1": running("c1", { "nexus.pylon": pylon, [name]: value }) });
    assert.deepEqual(await createDockerBackend({ images }).guest(pylon).harnesses!(), harnesses);
    await docker.answer({ ps: { stdout: "c1\n" }, "container inspect c1": running("c1", { "nexus.pylon": pylon }) });
    assert.deepEqual(await createDockerBackend({ images }).guest(pylon).harnesses!(), {}, "a container booted with no definitions has none");
  } finally {
    await docker.answer({});
    await booted.ensureDeleted(pylon, AbortSignal.timeout(60_000));
  }
});

test("a spawn for reading leaves a checkpoint's relaunch mark, and the pause after it keeps the sessions that checkpoint carried, recording none", async (t) => {
  const paused = Buffer.from(JSON.stringify([{ id: "t1", terminal: "t1", harness: "shell", harnessSessionId: null, title: "sh" }])).toString("base64url");
  const labels = { "nexus.pylon": pylon, "nexus.image": "img-test00000000", "nexus.booted-from": "ckpt-a-1", "nexus.checkpoint": "ckpt-a-1", "nexus.sessions": paused };
  const docker = await fakeDocker(t, { ps: { stdout: "c1\n" }, "container inspect c1": running("c1", labels) });
  const mark = join(docker.root, "var", "relaunch");
  await mkdir(join(mark, ".."), { recursive: true });
  await writeFile(mark, "");
  // The container's relay, which outlived the probe, has applied every map, so the supervisor's routes confirm at once.
  await mkdir(join(docker.root, "pi-sandbox"));
  await writeFile(join(docker.root, "pi-sandbox", "relay-status.json"), JSON.stringify({ generation: 1_000_000, bound: {}, failed: {} }));
  const backend = createDockerBackend({ images });
  const boot = {
    pylonId: pylon, image: "img-test00000000" as const, source: { kind: "resume" as const, checkpoint: "ckpt-a-1" as const }, resources: { cpus: 1, memoryGiB: 1, diskGiB: 1 },
    network: { allowedHosts: [], secrets: [] }, repo: { kind: "empty" as const, branch: "main" }, dotfiles: { repo: "https://example.com/dotfiles.git", ref: "main" },
  };
  await backend.ensureRunning(boot, { previews: [], overlay: [] }, AbortSignal.timeout(60_000));
  assert.equal(await readFile(mark, "utf8"), "", "the mark stays for the spawn that brings the sessions back");

  await backend.ensurePaused(pylon, "ckpt-a-2", AbortSignal.timeout(60_000), false, probePauseSessions);
  const calls = await docker.calls();
  assert.ok(!calls.some((argv) => argv.includes(coreCall) || argv.some((arg) => arg.includes("sessions.json"))), "nothing read or recorded the sessions");
  const commit = calls.find((argv) => argv[0] === "commit")!;
  assert.ok(hasPair(commit, "--change", `LABEL nexus.sessions="${paused}"`) && hasPair(commit, "--change", 'LABEL nexus.checkpoint="ckpt-a-2"'), commit.join(" "));
});

test("a pause whose session record fails keeps the sessions its checkpoint's pause recorded", async (t) => {
  const paused = Buffer.from(JSON.stringify([{ id: "t1", terminal: "t1", harness: "shell", harnessSessionId: null, title: "sh" }])).toString("base64url");
  const labels = { "nexus.pylon": pylon, "nexus.image": "img-test00000000", "nexus.booted-from": "ckpt-a-1", "nexus.checkpoint": "ckpt-a-1", "nexus.sessions": paused };
  const docker = await fakeDocker(t, { ps: { stdout: "c1\n" }, "container inspect c1": running("c1", labels) });
  // A core runs, as its socket listens where its core.lock says, but its API, first on the PATH, fails every call.
  const state = join(docker.root, "state");
  const socket = join(state, "core.sock");
  await mkdir(join(state, "herdr-core", process.env.HC_SESSION || "default"), { recursive: true });
  await writeFile(join(state, "herdr-core", process.env.HC_SESSION || "default", "core.lock"), socket);
  const core = createNetServer();
  await new Promise<void>((resolve) => core.listen(socket, resolve));
  t.after(() => core.close());
  const xdg = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  t.after(() => { if (xdg === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = xdg; });
  await writeFile(join(docker.root, "..", "herdr-core"), "#!/bin/sh\necho 'herdr-core: broken on purpose' >&2\nexit 1\n", { mode: 0o755 });
  await createDockerBackend({ images }).ensurePaused(pylon, "ckpt-a-2", AbortSignal.timeout(60_000), false, probePauseSessions);
  const calls = await docker.calls();
  assert.match(await readFile(join(docker.root, "container.log"), "utf8"), /^sessions: recording failed, so the wake relaunches what the last record holds: .*herdr-core: broken on purpose/);
  const commit = calls.find((argv) => argv[0] === "commit")!;
  assert.ok(hasPair(commit, "--change", `LABEL nexus.sessions="${paused}"`) && hasPair(commit, "--change", 'LABEL nexus.checkpoint="ckpt-a-2"'), commit.join(" "));
});

test("the host bridge names the pylon from the one running container carrying the token, scoped by a --filter for each label", async (t) => {
  const token = "0123456789abcdef0123456789abcdef";
  const docker = await fakeDocker(t, { ps: { stdout: `${pylon}\n` } });
  const port = await freePort();
  const bridge = await dockerHostBridge(port, { "nexus.test": "pin", "nexus.run": "7" })(async (pylonId, body) => ({ status: 200, body: JSON.stringify({ pylonId, body }) }));
  t.after(() => bridge.close());

  const res = await fetch(`http://127.0.0.1:${port}/${token}/v1/request`, { method: "POST", body: "hi" });
  assert.deepEqual(await res.json(), { pylonId: pylon, body: "hi" });
  const [ps] = await docker.calls();
  assert.equal(ps![0], "ps");
  for (const filter of [`label=nexus.bridge-token=${token}`, "label=nexus.test=pin", "label=nexus.run=7"]) assert.ok(hasPair(ps!, "--filter", filter), ps!.join(" "));
  assert.equal((await fetch(`http://127.0.0.1:${port}/not-a-token/v1/request`, { method: "POST" })).status, 404);
  assert.equal((await docker.calls()).length, 1, "a path without a token asks Docker nothing");
});

test("a checkpoint's sessions label is parsed, and one that does not parse is refused", async (t) => {
  const label = (sessions: unknown) => Buffer.from(JSON.stringify(sessions)).toString("base64url");
  const checkpoint = (sessions: string) => ({
    stdout: JSON.stringify([{ Id: "i1", Created: "2026-10-27T00:00:00Z", Config: { Labels: { "nexus.pylon": pylon, "nexus.image": "img-test00000000", "nexus.checkpoint": "ckpt-a-1", "nexus.sessions": sessions } } }]),
  });
  const session = { id: "t1", terminal: "t1", harness: "shell", harnessSessionId: null, title: "sh" };
  const docker = await fakeDocker(t, { images: { stdout: "i1\n" }, "image inspect i1": checkpoint(label([session])) });
  const backend = createDockerBackend({ images });
  assert.deepEqual(await backend.list(), [{ pylonId: pylon, vm: "stopped", checkpoint: "ckpt-a-1", image: "img-test00000000", sessions: [session] }]);

  const { terminal, ...rest } = session;
  await docker.answer({ images: { stdout: "i1\n" }, "image inspect i1": checkpoint(label([{ ...rest, herdrPane: terminal }])) });
  assert.deepEqual(await backend.list(), [{ pylonId: pylon, vm: "stopped", checkpoint: "ckpt-a-1", image: "img-test00000000", sessions: [session] }], "a probe of contract 1 labelled the terminal herdrPane");

  const unknown = { ...session, id: "t2", terminal: "t2", harness: "node-repl" };
  await docker.answer({ images: { stdout: "i1\n" }, "image inspect i1": checkpoint(label([session, unknown])) });
  assert.deepEqual(await backend.list(), [{ pylonId: pylon, vm: "stopped", checkpoint: "ckpt-a-1", image: "img-test00000000", sessions: [session, unknown] }], "a harness this build has no definition of lists as it is");

  await docker.answer({ images: { stdout: "i1\n" }, "image inspect i1": checkpoint(label([{ ...session, harness: "No Body" }])) });
  await assert.rejects(backend.list(), { message: /^label nexus\.sessions\[0\]\.harness: / });
});

test("the artifact store drops a bundle a start put, with no docker rmi, and still refuses an image", async (t) => {
  const docker = await fakeDocker(t);
  const dir = await tempDir("nexus-docker-artifacts-", t);
  const backend = createDockerBackend({ images, labels: { "nexus.test": "drop" }, artifacts: dir });
  const archive = gzipSync(JSON.stringify({ files: [] }));
  const id = "bnd-0123456789ab" as BundleId;
  await backend.artifacts.import({ id, sha256: createHash("sha256").update(archive).digest("hex"), bytes: archive.length, builtAt: "2027-01-01T00:00:00.000Z" }, Readable.from([archive]), AbortSignal.timeout(60_000));
  assert.equal(await backend.artifacts.has(id), true);
  await backend.artifacts.drop(id);
  assert.equal(await backend.artifacts.has(id), false);
  assert.deepEqual((await docker.calls()).filter((argv) => argv[0] === "rmi"), []);
  await assert.rejects(backend.artifacts.drop("img-test00000000"), /configured Docker images/);
});
