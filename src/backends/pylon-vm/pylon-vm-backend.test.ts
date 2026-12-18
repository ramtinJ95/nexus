/**
 * What the pylon VM backend decides before it boots anything, and how it pauses an instance whose controller
 * died. No VM runs here: a boot that reached Gondolin would fail, so every test stops short of one. The real
 * boot path is checked by the slice test on a node (NEXUS_SLICE_BACKEND=pylon-vm).
 */
import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { once } from "node:events";
import { until } from "../../test-support/kit.ts";
import { spawn, spawnSync } from "node:child_process";
import fs, { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:http";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { z } from "zod";
import type { BackendPylon } from "../backend.ts";
import { bootSsh, createPylonVmBackend, githubGuardOf, hostNestsKvm, templateGithub, type PylonVmBackendOptions } from "./pylon-vm-backend.ts";
import { mutableNetworkOptions, networkOptions } from "../../pylon-vm/network.ts";
import { NotRunning, SandboxRuntime } from "../../pylon-vm/runtime.ts";
import { fakeVm, fileNotFound } from "../../test-support/fake-vm.ts";
import type { VM } from "@earendil-works/gondolin";
import { asUserIn, bootHooks, commitMissing } from "../pylon-boot.ts";
import { bundlePartsMissing } from "../owner-setup.ts";
import { configSchema, settled, setupExited, type BootSpec, type Inspection, type SandboxConfig, type SandboxRecord } from "../../pylon-vm/contracts.ts";
import { checkoutDir, workspaceDir } from "../../../images/pylon/nexus-contract.ts";
import { groupMembers, identityOf } from "../../pylon-vm/identity.ts";
import { pylonGuest, type Sandbox } from "./pylon-guest.ts";
import { saveJson } from "../../node-base/json-file.ts";
import { retryStopDeadlines, scratchSweepAgeMs } from "../../pylon-vm/client.ts";
import { stateFiles } from "../../pylon-vm/instance-layout.ts";
import { rotateLog } from "../../pylon-vm/log-rotation.ts";
import { chatgptCodexTokenGrant, chatgptTokenGrant } from "../../protocol/secret-grants.ts";
import { harnessLoginCommand, type HarnessDefinition } from "../../protocol/harnesses.ts";
import { tokenPlaceholder } from "../../pylon-vm/chatgpt-login.ts";
import type { BootInputs } from "../../protocol/spawn.ts";
import type { ImageId, NodeName, ProjectId, PylonId, TailnetNodeId, TemplateId } from "../../foundation/ids.ts";
import type { BrokenCause, ProbeEvent } from "../../protocol/observations.ts";
import { connectProbe } from "../../protocol/client.ts";
import { startProbe } from "../../probe/server.ts";
import { nodeSecrets } from "../../probe/config.ts";
import { probePauseSessions, runJob, type ProbeDeps } from "../../probe/run.ts";
import { createWorkerSessionLocks } from "../../probe/guest/session-wake.ts";
import { coreOk } from "../../test-support/fake-guest.ts";
import { noInitialLaunches, noPauseSessions } from "../../test-support/session-hooks.ts";
import { coreCall, noCoreExit } from "../../probe/guest/core.ts";
import type { TemplateBuildInputs, TemplateManifest } from "../../protocol/images.ts";

// Under /tmp, not os.tmpdir(): macOS's per-user temp dir is too long for the controllers' Unix sockets.
const scratch = await mkdtemp("/tmp/nexus-pvb-");
after(() => rm(scratch, { recursive: true, force: true }));

const image: ImageId = "img-test00000000";
const artifacts = join(scratch, "artifacts");
const assets = join(artifacts, image);
await mkdir(assets, { recursive: true });
await writeFile(join(assets, "manifest.json"), "{}");
await writeFile(join(assets, "image.json"), "{}");
const live = { previews: [], overlay: [] };

let roots = 0;
async function backendWith(extra: Partial<PylonVmBackendOptions> = {}) {
  const stateRoot = join(scratch, `state-${roots++}`);
  await mkdir(join(stateRoot, "instances"), { recursive: true, mode: 0o700 });
  const backend = createPylonVmBackend({ stateRoot, artifacts, secrets: { value: () => undefined, names: () => [] }, ...extra });
  return { backend, stateRoot, instances: join(stateRoot, "instances") };
}

const key = { project: "proj" as ProjectId, image, setupHash: "h".repeat(64) };
const buildInputs: TemplateBuildInputs = {
  key,
  repo: { url: "https://github.com/octocat/Hello-World.git", branch: "master", commit: "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d" },
  preSetup: null,
  allowedHosts: ["github.com"],
  resources: { cpus: 2, memoryGiB: 4, diskGiB: 8 },
};

/** A template in the artifact store, as a published build leaves it. */
async function publishedTemplate(id: TemplateId, over: ImageId) {
  const dir = join(artifacts, id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "disk.qcow2"), "template disk");
  const manifest: TemplateManifest = { id, key: { ...key, image: over }, commit: "c0ffee", builtAt: "2027-01-01T00:00:00.000Z", sha256: "0".repeat(64) };
  await writeFile(join(dir, "template.json"), JSON.stringify(manifest));
}

/** What the fork's prepare leaves in <stateRoot>/templates once its controller has exited. */
async function leftBuild(stateRoot: string, id: TemplateId, status: Record<string, unknown>, log: string) {
  const dir = join(stateRoot, "templates", id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const config = { version: 1, diskGiB: 8, image: assets, workspace: "/home/user/workspace", setup: [], resume: [], services: {} };
  await writeFile(join(dir, "record.json"), JSON.stringify({ version: 1, name: id, config, createdAt: "2026-10-22T00:00:00Z", labels: { "nexus.image": image } }));
  await writeFile(join(dir, "status.json"), JSON.stringify({ name: id, ...status }));
  await writeFile(join(dir, "controller.log"), log);
  return dir;
}

function bootOf(pylonId: string, changes: Partial<BootInputs> = {}): BootInputs {
  return {
    pylonId: pylonId as PylonId,
    image,
    source: { kind: "fresh", preSetup: null },
    resources: { cpus: 2, memoryGiB: 4, diskGiB: 8 },
    network: { allowedHosts: ["github.com"], secrets: [] },
    repo: { kind: "clone", url: "https://github.com/octocat/Hello-World.git", checkout: { branch: "master", commit: "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d" } },
    dotfiles: { repo: "https://github.com/octocat/Spoon-Knife.git", ref: "main" },
    ...changes,
  };
}

/** What a pi-sandbox-format instance looks like on disk after its controller died or stopped. */
async function leftInstance(instances: string, pylonId: string, state: "stopped" | "running" | "starting" | "stopping" | "failed", diskGiB = 8, retrySetup = false) {
  const dir = join(instances, pylonId);
  await mkdir(dir, { mode: 0o700 });
  const config = { version: 1, diskGiB, image: assets, workspace: "/home/user/workspace", setup: [], retrySetup, resume: [], services: {} };
  await writeFile(join(dir, "record.json"), JSON.stringify({ version: 1, name: pylonId, config, createdAt: "2026-10-22T00:00:00Z", labels: { "nexus.image": image } }));
  await writeFile(join(dir, "status.json"), JSON.stringify({ name: pylonId, state }));
  return dir;
}

const signal = () => AbortSignal.timeout(60_000);
/** A field only some of the VM states carry, or undefined when this pylon's state does not. */
const field = (p: BackendPylon | undefined, key: "cause" | "logTail" | "sessions") => p !== undefined && key in p ? (p as unknown as Record<string, unknown>)[key] : undefined;

/**
 * A controller on the instance's control socket, as daemon.ts listens, answering each action from `answer`.
 * It always answers inspect with the instance in `state.current`, booted at `state.bootedAt`, with `state.notAnswering` when set,
 * and counts the inspects, which `actions` leaves out.
 */
async function fakeController(dir: string, pylonId: string, answer: (action: Record<string, unknown>) => unknown = () => assert.fail("unexpected action")) {
  const state: { current: string; bootedAt?: string; notAnswering?: { since: string; timeouts: number } } = { current: "running", bootedAt: "2026-10-22T00:00:00Z" };
  const actions: Record<string, unknown>[] = [];
  let inspects = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const action = JSON.parse(body) as Record<string, unknown>;
    if (action.action === "inspect") inspects++;
    try {
      const result = action.action === "inspect"
        ? { name: pylonId, labels: { "nexus.image": image }, status: { name: pylonId, state: state.current, resources: { cpus: 2, memoryGiB: 4 }, ...state.bootedAt === undefined ? {} : { bootedAt: state.bootedAt }, ...state.notAnswering === undefined ? {} : { notAnswering: state.notAnswering } } }
        : (actions.push(action), await answer(action));
      res.end(JSON.stringify({ ok: true, result }));
    } catch (err) {
      res.end(JSON.stringify({ ok: false, error: (err as Error).message }));
    }
  });
  await new Promise<void>((resolve) => server.listen(join(dir, "control.sock"), resolve));
  let closed: Promise<void> | undefined;
  const close = () => closed ??= new Promise<void>((resolve) => server.close(() => resolve()));
  after(close);
  return { state, actions, inspects: () => inspects, close };
}

/** The reply to an exec that finished, as the fork's process supervisor gives it. */
const finished = (exitCode: number, output = "") => ({ pid: "00000000-0000-4000-8000-000000000000", running: false, output, exitCode, truncated: false });
/** Core's terminal.list reply with one shell at t1, titled `title`. */
const oneShell = (title: string) => finished(0, coreOk({
  terminals: [{
    address: "t1", name: null, state: "live", labels: { "nexus.title": title, "nexus.harness": "shell" }, argv: ["bash", "-l"], cwd: checkoutDir, parent: null,
    foreground: { argv: ["bash", "-l"], cwd: checkoutDir, name: "bash" }, status: null,
  }],
}).output);

test("a state root too long for a pylon's control socket is refused when the backend is created", () => {
  const stateRoot = `/var/lib/${"n".repeat(40)}`;
  assert.throws(() => createPylonVmBackend({ stateRoot, artifacts, secrets: { value: () => undefined, names: () => [] } }), /a pylon's control socket would be 113 bytes, and a Unix socket path must stay under 104/);
  createPylonVmBackend({ stateRoot: "/var/lib/nexus/pylons", artifacts, secrets: { value: () => undefined, names: () => [] } });
});

test("an SSH repo on a node without a git SSH key fails as secret-missing and creates nothing", async () => {
  const { backend, instances } = await backendWith();
  const boot = bootOf("pylon-ssh", { repo: { kind: "clone", url: "git@github.com:acme/web.git", checkout: { branch: "main", commit: "c0ffee" } } });
  await assert.rejects(backend.ensureRunning(boot, live, signal()), { code: "secret-missing", message: /github\.com:acme\/web\.git over SSH, and this node has no git SSH key/ });
  assert.equal(existsSync(join(instances, "pylon-ssh")), false);
});

test("a person's pylon on a shared install boots with no SSH key and no SSH remote, though the node has a key", async () => {
  const keyFile = join(scratch, "id_shared");
  await writeFile(keyFile, "-----BEGIN OPENSSH PRIVATE KEY-----\nthe node's one key\n");
  const { backend, instances } = await backendWith({ gitSsh: { privateKeyFile: keyFile, knownHostsFile: keyFile }, secrets: { value: () => "owner-token", names: () => [] } });
  const owned = { allowedHosts: ["api.github.com", "github.com"], secrets: [{ name: "GH_TOKEN", hosts: ["api.github.com", "github.com"], owner: true as const }] };
  const sshRepo = { kind: "clone" as const, url: "git@github.com:acme/mono.git", checkout: { branch: "main", commit: "c0ffee" } };
  for (const owner of ["alice", "bob"]) {
    await assert.rejects(backend.ensureRunning(bootOf(`pylon-${owner}-ssh`, { network: owned, repo: sshRepo }), live, signal()),
      { code: "invalid", message: `pylon-${owner}-ssh: git on a shared install goes over HTTPS only, and the project's repoUrl git@github.com:acme/mono.git is SSH, so an admin adds the project again with its https:// URL` });
    assert.equal(existsSync(join(instances, `pylon-${owner}-ssh`)), false);
  }
  await assert.rejects(backend.ensureRunning(bootOf("pylon-alice-dots", { network: owned, dotfiles: { repo: "git@github.com:acme/dotfiles.git", ref: "main" } }), live, signal()),
    { code: "invalid", message: /the dotfiles repo git@github\.com:acme\/dotfiles\.git is SSH, so an admin sets an https:\/\/ one in control\.json/ });
  const gitSsh = { privateKeyFile: keyFile, knownHostsFile: keyFile };
  const ownedSsh = await bootSsh(bootOf("pylon-alice-https", { network: owned }), gitSsh);
  assert.equal(ownedSsh, null, "an owner's HTTPS boot carries no key and no remote");
  const spec: BootSpec = { resources: { cpus: 2, memoryGiB: 4 }, allowedHosts: owned.allowedHosts, secrets: {}, ssh: ownedSsh, files: [], beforeSetupHooks: [], besideSetupHooks: [], publicUrls: {}, hostBridge: null };
  assert.equal(networkOptions(spec, "pylon-alice-https").ssh, undefined, "so Gondolin opens no SSH egress for it");
  const solo = await bootSsh(bootOf("pylon-solo-ssh", { repo: sshRepo }), gitSsh);
  assert.deepEqual(solo, { privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nthe node's one key\n", knownHostsFile: keyFile, remotes: [{ host: "github.com", port: 22, username: "git", repo: "acme/mono.git" }] }, "a solo install's boot keeps the node's key");
  assert.equal(networkOptions({ ...spec, ssh: solo }, "pylon-solo-ssh").ssh?.credentials?.["github.com"]?.privateKey, solo!.privateKey);
});

test("only a boot with its owner's logins gets the GitHub guard, with its project's default branch", () => {
  const owned = { allowedHosts: ["api.github.com", "github.com"], secrets: [{ name: "GH_TOKEN", hosts: ["api.github.com", "github.com"], owner: true as const }] };
  assert.deepEqual(githubGuardOf({ network: { ...owned, defaultBranch: "trunk" } }), { githubGuard: { defaultBranch: "trunk" } });
  assert.deepEqual(githubGuardOf({ network: owned }), { githubGuard: { defaultBranch: null } }, "a pylon stored before boots carried the branch refuses every push");
  assert.deepEqual(githubGuardOf({ network: { allowedHosts: owned.allowedHosts, secrets: [{ name: "GH_TOKEN", hosts: ["api.github.com", "github.com"] }], defaultBranch: "main" } }), {}, "a solo install's boot has no guard");
});

test("the backend tells the probe whether it has a git SSH key, journals events in its state root, and answers NEXUS_API on a socket there", async (t) => {
  const keyed = await backendWith({ gitSsh: { privateKeyFile: join(scratch, "id_ed25519"), knownHostsFile: join(scratch, "known_hosts") } });
  const plain = await backendWith();
  assert.deepEqual([keyed.backend.gitSsh, plain.backend.gitSsh], [true, false]);
  assert.equal(plain.backend.eventJournal, `${plain.stateRoot}/events.sqlite`);
  const bridge = await plain.backend.hostBridge!(async () => ({ status: 200, body: "{}" }));
  t.after(() => bridge.close());
  assert.ok((await stat(join(plain.stateRoot, "host-bridge.sock"))).isSocket());
});

test("an SSH dotfiles repo needs the key too, and a missing known_hosts file is named", async () => {
  const keyFile = join(scratch, "id_ed25519");
  await writeFile(keyFile, "not a real key\n");
  const { backend } = await backendWith({ gitSsh: { privateKeyFile: keyFile, knownHostsFile: join(scratch, "absent_known_hosts") } });
  const boot = bootOf("pylon-dots", { dotfiles: { repo: "ssh://git@git.example.com:2222/me/dotfiles.git", ref: "main" } });
  await assert.rejects(backend.ensureRunning(boot, live, signal()), { code: "secret-missing", message: /git\.example\.com:\/me\/dotfiles\.git over SSH, and this node's known_hosts file .*absent_known_hosts is missing/ });
});

test("SSH remotes Gondolin cannot serve are refused before any boot", async () => {
  const keyFile = join(scratch, "id_ed25519");
  await writeFile(keyFile, "not a real key\n");
  const { backend } = await backendWith({ gitSsh: { privateKeyFile: keyFile, knownHostsFile: keyFile } });
  const checkout = { branch: "main", commit: "c0ffee" };
  await assert.rejects(backend.ensureRunning(bootOf("pylon-flat", { repo: { kind: "clone", url: "git@git.example.com:web.git", checkout } }), live, signal()), { code: "invalid", message: /has no owner in its path/ });
  const twoUsers = bootOf("pylon-users", { repo: { kind: "clone", url: "alice@git.example.com:acme/web.git", checkout }, dotfiles: { repo: "bob@git.example.com:bob/dotfiles.git", ref: "main" } });
  await assert.rejects(backend.ensureRunning(twoUsers, live, signal()), { code: "invalid", message: /used as alice and as bob/ });
});

test("the git SSH key and secret values reach the controller but never the instance directory", async () => {
  const key = "-----BEGIN OPENSSH PRIVATE KEY-----\nnexus-test-key-body-0123456789\n-----END OPENSSH PRIVATE KEY-----\n";
  const keyFile = join(scratch, "id_test");
  await writeFile(keyFile, key);
  const { backend, instances } = await backendWith({
    gitSsh: { privateKeyFile: keyFile, knownHostsFile: keyFile },
    secrets: { value: () => "nexus-test-secret-value", names: () => [] },
  });
  const boot = bootOf("pylon-key", {
    resources: { cpus: 3, memoryGiB: 5, diskGiB: 8 },
    network: { allowedHosts: ["api.stripe.com"], secrets: [{ name: "STRIPE_KEY", hosts: ["api.stripe.com"] }] },
    repo: { kind: "clone", url: "git@github.com:acme/web.git", checkout: { branch: "main", commit: "c0ffee" } },
  });
  // The assets are a bare manifest, so the controller fails once it reaches Gondolin.
  await assert.rejects(backend.ensureRunning(boot, live, AbortSignal.timeout(60_000)));
  const dir = join(instances, "pylon-key");
  const status = JSON.parse(await readFile(join(dir, "status.json"), "utf8"));
  assert.deepEqual([status.state, status.resources], ["failed", { cpus: 3, memoryGiB: 5 }], "the controller booted with the spec from its stdin");
  for (const name of await readdir(dir)) {
    const text = await readFile(join(dir, name), "utf8").catch(() => "");
    assert.ok(!text.includes("nexus-test-key-body") && !text.includes("nexus-test-secret-value"), `${name} holds a secret`);
  }
});

test("a secret grant whose value this node lacks fails as secret-missing", async () => {
  const { backend, instances } = await backendWith({ secrets: { value: (name) => name === "PRESENT" ? "v" : undefined, names: () => ["PRESENT"] } });
  const boot = bootOf("pylon-sec", { network: { allowedHosts: ["api.stripe.com"], secrets: [{ name: "PRESENT", hosts: ["api.stripe.com"] }, { name: "STRIPE_KEY", hosts: ["api.stripe.com"] }] } });
  await assert.rejects(backend.ensureRunning(boot, live, signal()), { code: "secret-missing", message: /STRIPE_KEY/ });
  assert.equal(existsSync(join(instances, "pylon-sec")), false);
});

test("a boot reads its pylon's own value before the node's, and keeps it out of the instance directory", async () => {
  const secrets = { value: (_name: string, pylonId?: PylonId) => pylonId === "pylon-alice" ? "nexus-alice-own-value" : undefined, names: () => [] };
  const { backend, instances } = await backendWith({ secrets });
  const grant = { network: { allowedHosts: ["api.stripe.com"], secrets: [{ name: "GH_TOKEN", hosts: ["api.stripe.com"] }] } };
  // The assets are a bare manifest, so a boot that passes the secret check fails once it reaches Gondolin.
  await assert.rejects(backend.ensureRunning(bootOf("pylon-alice", grant), live, AbortSignal.timeout(60_000)), (err: { code?: string }) => err.code !== "secret-missing");
  for (const name of await readdir(join(instances, "pylon-alice"))) {
    assert.ok(!(await readFile(join(instances, "pylon-alice", name), "utf8").catch(() => "")).includes("nexus-alice-own-value"), `${name} holds alice's value`);
  }
  await assert.rejects(backend.ensureRunning(bootOf("pylon-bob", grant), live, signal()), { code: "secret-missing", message: /GH_TOKEN/ }, "alice's value is not bob's");
});

test("a boot granted the ChatGPT token signs pi and then Codex in after the dotfiles pull, as user, and only such a boot", () => {
  const gitIdentity = { name: "Example Person", email: "person@example.com" };
  const granted = bootHooks(bootOf("pylon-pi", { gitIdentity, network: { allowedHosts: ["api.openai.com", "chatgpt.com"], secrets: [chatgptTokenGrant, chatgptCodexTokenGrant] } }));
  // The steps after the pull are one hook, which runs them in this order.
  const after = (hooks: readonly string[]) => hooks[1]!.slice("'runuser' '-l' 'user' '-c' '".length, -1).replaceAll("'\\''", "'");
  const order = (hooks: readonly string[], parts: readonly string[]) => parts.map((part) => after(hooks).indexOf(part));
  assert.equal(granted.length, 2);
  assert.match(granted[0]!, /dotfiles: pulled/);
  const [signIn, codex, git, core] = order(granted, [harnessLoginCommand("pi")!, harnessLoginCommand("codex")!, "git config --global user.name", "herdr-core serve"]);
  assert.ok(signIn! > -1, "pi signs in after the pull, whose install may replace ~/.pi/agent files");
  assert.ok(codex! > signIn!, "then Codex, whose ~/.codex/config.toml the pull may replace too");
  assert.ok(git! > codex! && core! > git!, "the core starts last");
  const ungranted = bootHooks(bootOf("pylon-pi", { gitIdentity }));
  assert.equal(ungranted.length, 2, "a boot without the grant runs the hooks it always ran");
  assert.match(ungranted[0]!, /dotfiles: pulled/);
  assert.deepEqual(order(ungranted, [harnessLoginCommand("pi")!, harnessLoginCommand("codex")!]), [-1, -1]);
  assert.ok(order(ungranted, ["herdr-core serve"])[0]! > order(ungranted, ["git config --global user.name"])[0]!);
});

test("pi's boot login writes openai from the ChatGPT login and openai-codex from the Codex login, keeping every other provider, and leaves a file it cannot read alone", async () => {
  const home = await mkdtemp(join(scratch, "home-"));
  const file = join(home, ".pi", "agent", "auth.json");
  const signIn = (env: Record<string, string>) => spawnSync("sh", ["-c", harnessLoginCommand("pi")!], { env: { PATH: process.env.PATH!, HOME: home, ...env }, encoding: "utf8" });
  const apiToken = "GONDOLIN_SECRET_placeholder";
  const placeholder = tokenPlaceholder("nexus-chatgpt-account-0123");
  const both = { NEXUS_CHATGPT_TOKEN: apiToken, NEXUS_CHATGPT_CODEX_TOKEN: placeholder };
  const openai = { type: "oauth", access: apiToken, refresh: "", expires: 4102444800000 };
  const codex = { type: "oauth", access: placeholder, refresh: "", expires: 4102444800000, accountId: "nexus-chatgpt-account-0123" };

  let run = signIn(both);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { openai, "openai-codex": codex }, "a home without pi's directory gets one");
  assert.equal((await stat(join(home, ".pi", "agent"))).mode & 0o777, 0o700);

  const anthropic = { type: "oauth", access: "a", refresh: "r", expires: 1 };
  await writeFile(file, JSON.stringify({ anthropic, openai: { type: "api_key", key: "sk-own" } }), { mode: 0o644 });
  run = signIn(both);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "pi: signed in to ChatGPT as its openai provider\npi: signed in to ChatGPT as its openai-codex provider, on the install's Codex login\npi: trusts the checkout\n");
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { anthropic, openai, "openai-codex": codex });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(join(home, ".pi", "agent"))).sort(), ["auth.json", "trust.json"]);

  // While the install has no Codex login, its placeholder names no account: the entry an earlier boot wrote goes, and the step says how to sign in.
  run = signIn({ ...both, NEXUS_CHATGPT_CODEX_TOKEN: tokenPlaceholder(null) });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "pi: signed in to ChatGPT as its openai provider\npi: openai-codex is not signed in, as the install has no Codex login. Its owner signs it in with nexus login chatgpt-codex, which reaches this pylon at its next boot\npi: trusts the checkout\n");
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { anthropic, openai });

  // An openai-codex login of the person's own, made in the pylon, stays.
  const own = { type: "oauth", access: "own-access", refresh: "own-refresh", expires: 1_900_000_000_000, accountId: "acct-own" };
  await writeFile(file, JSON.stringify({ anthropic, "openai-codex": own }));
  run = signIn({ NEXUS_CHATGPT_TOKEN: apiToken });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /pi: NEXUS_CHATGPT_CODEX_TOKEN is not set, as this thread started without the Codex login's grant, so openai-codex is not signed in\n/);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { anthropic, openai, "openai-codex": own });

  await writeFile(file, "{ not json");
  assert.equal(signIn(both).status, 1);
  assert.equal(signIn({ NEXUS_CHATGPT_CODEX_TOKEN: placeholder }).status, 1, "a login shell without the ChatGPT placeholder");
  assert.equal(await readFile(file, "utf8"), "{ not json");
});

test("a repo URL that is neither SSH nor HTTPS is invalid", async () => {
  const { backend } = await backendWith();
  const boot = bootOf("pylon-url", { repo: { kind: "clone", url: "file:///srv/repo.git", checkout: { branch: "main", commit: "c0ffee" } } });
  await assert.rejects(backend.ensureRunning(boot, live, signal()), { code: "invalid", message: /neither an SSH nor an HTTPS git URL/ });
});

test("a boot that asks for nested virtualization hands the controller that flag, and an ordinary boot does not", async () => {
  const { backend, instances } = await backendWith();
  for (const [pylonId, nested] of [["pylon-nested", true], ["pylon-plain", false]] as const) {
    const resources = { cpus: 2, memoryGiB: 8, diskGiB: 8, ...nested ? { nestedVirtualization: true as const } : {} };
    await assert.rejects(backend.ensureRunning(bootOf(pylonId, { resources }), live, AbortSignal.timeout(60_000)));
    const status = JSON.parse(await readFile(join(instances, pylonId, "status.json"), "utf8"));
    assert.deepEqual(status.resources, { cpus: 2, memoryGiB: 8, ...nested ? { nestedVirtualization: true } : {} });
  }
});

test("a host nests KVM when its AMD or Intel module's nested parameter is Y or 1", () => {
  const host = (values: Record<string, string>) => (path: string) => values[path] ?? null;
  assert.equal(hostNestsKvm(host({ "/sys/module/kvm_amd/parameters/nested": "1\n" })), true);
  assert.equal(hostNestsKvm(host({ "/sys/module/kvm_intel/parameters/nested": "Y\n" })), true);
  assert.equal(hostNestsKvm(host({ "/sys/module/kvm_intel/parameters/nested": "N\n" })), false);
  assert.equal(hostNestsKvm(host({ "/sys/module/kvm_amd/parameters/nested": "0\n" })), false);
  assert.equal(hostNestsKvm(host({})), false, "a host without KVM loaded");
});

test("a stopped pylon keeps its disk size and its image", async () => {
  const { backend, instances } = await backendWith();
  const dir = await leftInstance(instances, "pylon-fixed", "stopped", 8);
  await assert.rejects(backend.ensureRunning(bootOf("pylon-fixed", { resources: { cpus: 2, memoryGiB: 4, diskGiB: 16 } }), live, signal()), { code: "invalid", message: /has a 8 GiB disk and cannot boot with 16 GiB/ });
  await assert.rejects(backend.ensureRunning(bootOf("pylon-fixed", { image: "img-other0000000" }), live, signal()), { code: "invalid", message: /was created from img-test00000000 and cannot boot img-other0000000/ });
  assert.equal(JSON.parse(await readFile(join(dir, "status.json"), "utf8")).state, "stopped", "neither refusal started the instance");
});

test("pausing a pylon whose controller died settles it on its last disk without booting it", async () => {
  const { backend, instances } = await backendWith();
  await leftInstance(instances, "pylon-dead", "running");
  assert.deepEqual((await backend.list()).map((p) => [p.pylonId, p.vm, field(p, "cause")]), [["pylon-dead", "broken", "controller"]]);
  await backend.ensurePaused("pylon-dead" as PylonId, "ckpt-dead-1", signal(), false, noPauseSessions);
  const [pylon] = await backend.list();
  assert.equal(pylon?.vm, "stopped");
  assert.equal(pylon.checkpoint, "ckpt-dead-1");
  assert.equal(existsSync(join(instances, "pylon-dead", "controller.pid")), false, "no controller was launched");
});

test("a pylon whose controller failed carries its controller log's last 60 lines, at most 8 KiB, and a stopped one no log", async () => {
  const { backend, instances } = await backendWith();
  const dir = await leftInstance(instances, "pylon-failed", "failed");
  const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`);
  await writeFile(join(dir, "controller.log"), [...lines, "Error: Guest command got no answer within 13000 ms", ""].join("\n"));
  await writeFile(join(await leftInstance(instances, "pylon-stopped", "stopped"), "controller.log"), "stopped cleanly\n");
  const listed = new Map((await backend.list()).map((p) => [p.pylonId, p]));
  const failed = listed.get("pylon-failed" as PylonId)!;
  assert.deepEqual([failed.vm, field(failed, "cause")], ["broken", "controller"]);
  assert.equal(field(failed, "logTail"), `${[...lines.slice(42), "Error: Guest command got no answer within 13000 ms"].join("\n")}\n`);
  assert.equal(field(listed.get("pylon-stopped" as PylonId), "logTail"), undefined);
  await writeFile(join(dir, "controller.log"), `${"x".repeat(200)}\n`.repeat(60));
  assert.equal((field((await backend.list()).find((p) => p.pylonId === "pylon-failed"), "logTail") as string).length, 8192);
  await rm(join(dir, "controller.log"));
  assert.equal(field((await backend.list()).find((p) => p.pylonId === "pylon-failed"), "logTail"), "", "a controller that left no log");
});

test("a pylon's state is its own controller's answer, stopped from what its last stop left, and absent with no instance", async () => {
  const { backend, instances } = await backendWith();
  const up = await fakeController(await leftInstance(instances, "pylon-up", "running"), "pylon-up");
  await leftInstance(instances, "pylon-down", "stopped");
  assert.equal(await backend.state("pylon-up" as PylonId), "running");
  assert.equal(await backend.state("pylon-down" as PylonId), "stopped");
  assert.equal(await backend.state("pylon-none" as PylonId), "absent");
  up.state.current = "stopping";
  assert.equal(await backend.state("pylon-up" as PylonId), "stopping");
});

test("a pylon whose controller takes the request and never answers gets the state a list reports, within seconds", async () => {
  const { backend, instances } = await backendWith();
  const dir = await leftInstance(instances, "pylon-wedged", "running");
  const server = createServer(() => {});
  await new Promise<void>((resolve) => server.listen(join(dir, "control.sock"), resolve));
  after(() => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); });
  const started = Date.now();
  const state = await backend.state("pylon-wedged" as PylonId);
  assert.ok(Date.now() - started < 60_000, "only ends a hang: the reads are bounded at 1.5 s each, and unbounded they wait out the client's 180 s");
  assert.equal(state, (await backend.list()).find((p) => p.pylonId === "pylon-wedged")?.vm);
});

test("a pylon's process is its controller while it lives, and node health reads disk free where the instances are", async () => {
  const { backend, instances, stateRoot } = await backendWith();
  await writeFile(join(await leftInstance(instances, "pylon-up", "running"), "controller.pid"), JSON.stringify(await identityOf(process.pid)));
  await writeFile(join(await leftInstance(instances, "pylon-dead", "running"), "controller.pid"), JSON.stringify({ ...(await identityOf(process.pid))!, start: "1" }));
  await leftInstance(instances, "pylon-paused", "stopped");
  assert.deepEqual(await backend.processes!(), [{ pylonId: "pylon-up", pid: process.pid }], "a PID handed out again is no controller");
  assert.equal(backend.storage, stateRoot);
});

test("a controller whose /proc files refuse, as one that exits mid-read does, is left out of the pylons' processes", async (t) => {
  const { backend, instances } = await backendWith();
  await writeFile(join(await leftInstance(instances, "pylon-up", "running"), "controller.pid"), JSON.stringify(await identityOf(process.pid)));
  await writeFile(join(await leftInstance(instances, "pylon-exiting", "running"), "controller.pid"), JSON.stringify(await identityOf(process.ppid)));
  const exiting = `/proc/${process.ppid}/stat`;
  const original = fs.readFile;
  t.mock.method(fs, "readFile", (path: unknown, ...rest: unknown[]) => path === exiting
    ? Promise.reject(Object.assign(new Error(`ESRCH: no such process, read '${exiting}'`), { code: "ESRCH", syscall: "read", path }))
    : (original as (...args: unknown[]) => Promise<unknown>)(path, ...rest));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.deepEqual(await backend.processes!(), [{ pylonId: "pylon-up", pid: process.pid }]);
});

test("a pylon whose controller has yet to publish its PID is booting while its launcher lives, and broken after", async () => {
  const { backend, instances } = await backendWith();
  const dir = await leftInstance(instances, "pylon-launching", "starting");
  await mkdir(join(dir, "launch.lock"));
  await writeFile(join(dir, "launch.lock", "owner"), JSON.stringify(await identityOf(process.pid)));
  assert.deepEqual((await backend.list()).map((p) => p.vm), ["booting"]);
  await rm(join(dir, "launch.lock"), { recursive: true });
  assert.deepEqual((await backend.list()).map((p) => p.vm), ["broken"]);
});

test("a controller that reports running with no boot time is one broken pylon, and the probe's snapshot still reports the others", async (t) => {
  const { backend, instances } = await backendWith();
  await fakeController(await leftInstance(instances, "pylon-healthy", "running"), "pylon-healthy");
  delete (await fakeController(await leftInstance(instances, "pylon-unbooted", "running"), "pylon-unbooted")).state.bootedAt;
  assert.deepEqual((await backend.list()).map((p) => [p.pylonId, p.vm, field(p, "cause")]), [["pylon-healthy", "running", undefined], ["pylon-unbooted", "broken", "controller"]]);

  const controlPlane = "nCONTROL" as TailnetNodeId;
  const probe = await startProbe({
    node: "unbooted-node" as NodeName, host: "127.0.0.1", port: 0, auth: { controlPlane, peers: [] }, whois: async () => controlPlane,
    backend, secrets: nodeSecrets({ value: () => undefined, names: () => [] }), log: () => {},
  });
  t.after(() => probe.close());
  const client = connectProbe("unbooted-node" as NodeName, "127.0.0.1", "nPROBE" as TailnetNodeId, { port: probe.port, whois: async () => "nPROBE" as TailnetNodeId });
  const reads = new AbortController();
  t.after(() => reads.abort());
  const event: ProbeEvent | undefined = (await client.observe(reads.signal)[Symbol.asyncIterator]().next()).value;
  assert.ok(event?.type === "snapshot");
  assert.deepEqual(event.observation.pylons.map((p) => [p.pylonId, p.phase]), [["pylon-healthy", "running"], ["pylon-unbooted", "broken"]]);
});

test("a controller whose guest gives no answer to its commands is a running pylon that is not answering, in the backend's list and the probe's snapshot", async (t) => {
  const { backend, instances } = await backendWith();
  const notAnswering = { since: "2026-10-22T00:05:00.000Z", timeouts: 4 };
  (await fakeController(await leftInstance(instances, "pylon-mute", "running"), "pylon-mute")).state.notAnswering = notAnswering;
  await fakeController(await leftInstance(instances, "pylon-talks", "running"), "pylon-talks");
  const answering = (p: object) => "notAnswering" in p ? p.notAnswering : undefined;
  assert.deepEqual((await backend.list()).map((p) => [p.pylonId, p.vm, answering(p)]), [["pylon-mute", "running", notAnswering], ["pylon-talks", "running", undefined]]);

  const controlPlane = "nCONTROL" as TailnetNodeId;
  const probe = await startProbe({
    node: "mute-node" as NodeName, host: "127.0.0.1", port: 0, auth: { controlPlane, peers: [] }, whois: async () => controlPlane,
    backend, secrets: nodeSecrets({ value: () => undefined, names: () => [] }), log: () => {},
  });
  t.after(() => probe.close());
  const client = connectProbe("mute-node" as NodeName, "127.0.0.1", "nPROBE" as TailnetNodeId, { port: probe.port, whois: async () => "nPROBE" as TailnetNodeId });
  const reads = new AbortController();
  t.after(() => reads.abort());
  const event: ProbeEvent | undefined = (await client.observe(reads.signal)[Symbol.asyncIterator]().next()).value;
  assert.ok(event?.type === "snapshot");
  assert.deepEqual(event.observation.pylons.map((p) => [p.pylonId, p.phase, answering(p)]), [["pylon-mute", "running", notAnswering], ["pylon-talks", "running", undefined]]);
});

test("a pylon holds its CPUs and memory while its VM is up, from launch on, and its disk until it is deleted", async () => {
  const { backend, instances } = await backendWith();
  const dir = await leftInstance(instances, "pylon-up", "running", 16);
  await fakeController(dir, "pylon-up");
  await leftInstance(instances, "pylon-paused", "stopped", 30);
  const launching = await leftInstance(instances, "pylon-launching", "starting", 8);
  // What the launching client writes before its controller listens.
  await writeFile(join(launching, "status.json"), JSON.stringify({ name: "pylon-launching", state: "starting", resources: { cpus: 2, memoryGiB: 4 } }));
  await mkdir(join(launching, "launch.lock"));
  await writeFile(join(launching, "launch.lock", "owner"), JSON.stringify(await identityOf(process.pid)));
  // As a controller leaves it whose boot hook passed its deadline: the VM closed and the controller gone.
  const failed = await leftInstance(instances, "pylon-bootfailed", "failed", 8);
  await writeFile(join(failed, "status.json"), JSON.stringify({ name: "pylon-bootfailed", state: "failed", resources: { cpus: 2, memoryGiB: 4 } }));
  assert.deepEqual(Object.fromEntries((await backend.list()).map((p) => [p.pylonId, [p.vm, p.holds]])), {
    "pylon-up": ["running", { cpus: 2, memoryGiB: 4, diskGiB: 16 }],
    "pylon-paused": ["stopped", { cpus: 0, memoryGiB: 0, diskGiB: 30 }],
    "pylon-launching": ["booting", { cpus: 2, memoryGiB: 4, diskGiB: 8 }],
    "pylon-bootfailed": ["broken", { cpus: 0, memoryGiB: 0, diskGiB: 8 }],
  });
});

test("a PID handed out again, or one from an earlier boot of the host, is a dead controller and a dead launcher", async () => {
  const { backend, instances } = await backendWith();
  const live = (await identityOf(process.pid))!;
  const reused = [{ ...live, start: "an earlier process" }, { ...live, boot: "an earlier host boot" }];
  const running = await leftInstance(instances, "pylon-reused", "running");
  await writeFile(join(running, "controller.pid"), JSON.stringify(live));
  assert.deepEqual((await backend.list()).map((p) => p.vm), ["booting"], "the live identity is a controller still coming up");
  for (const identity of reused) {
    await writeFile(join(running, "controller.pid"), JSON.stringify(identity));
    assert.deepEqual((await backend.list()).map((p) => p.vm), ["broken"]);
  }
  await rm(running, { recursive: true });
  const starting = await leftInstance(instances, "pylon-relaunched", "starting");
  await mkdir(join(starting, "launch.lock"));
  for (const identity of reused) {
    await writeFile(join(starting, "launch.lock", "owner"), JSON.stringify(identity));
    assert.deepEqual((await backend.list()).map((p) => p.vm), ["broken"]);
  }
});

test("a secret update reaches every running pylon's controller, and reports by pylon the ones that fail, not the ones that do not hold it", async () => {
  const { backend, instances } = await backendWith({ secrets: { value: () => "eyJ.second", names: () => [] } });
  const holder = await fakeController(await leftInstance(instances, "pylon-holds", "running"), "pylon-holds", () => ({ held: true }));
  const other = await fakeController(await leftInstance(instances, "pylon-other", "running"), "pylon-other", () => ({ held: false }));
  await fakeController(await leftInstance(instances, "pylon-failing", "running"), "pylon-failing", () => { throw new Error("Sandbox is stopping, so update-secret waits until it runs again"); });
  const paused = await fakeController(await leftInstance(instances, "pylon-paused", "stopped"), "pylon-paused");
  paused.state.current = "stopped";
  const failures = await backend.updateSecret("NEXUS_CHATGPT_TOKEN", null, signal());
  const update = { action: "update-secret", secret: "NEXUS_CHATGPT_TOKEN", value: "eyJ.second" };
  assert.deepEqual(holder.actions, [{ ...update, name: "pylon-holds" }]);
  assert.deepEqual(other.actions, [{ ...update, name: "pylon-other" }]);
  assert.deepEqual(paused.actions, [], "a paused pylon gets the value when it next boots");
  assert.deepEqual(failures, [{ pylonId: "pylon-failing", reason: "Sandbox is stopping, so update-secret waits until it runs again" }]);
});

test("a secret update sends each running pylon its own value, and an update for one pylon reaches that pylon alone", async () => {
  const own: Record<string, string> = { "pylon-alice": "ghp_alice" };
  const secrets = { value: (_name: string, pylonId?: PylonId) => (pylonId === undefined ? undefined : own[pylonId]) ?? "ghp_node", names: () => ["GH_TOKEN"] };
  const { backend, instances } = await backendWith({ secrets });
  const alice = await fakeController(await leftInstance(instances, "pylon-alice", "running"), "pylon-alice", () => ({ held: true }));
  const bob = await fakeController(await leftInstance(instances, "pylon-bob", "running"), "pylon-bob", () => ({ held: true }));
  const update = { action: "update-secret", secret: "GH_TOKEN" };
  assert.deepEqual(await backend.updateSecret("GH_TOKEN", null, signal()), []);
  assert.deepEqual([alice.actions, bob.actions], [[{ ...update, name: "pylon-alice", value: "ghp_alice" }], [{ ...update, name: "pylon-bob", value: "ghp_node" }]], "the node's new value leaves alice's own in place");
  own["pylon-alice"] = "ghp_alice2";
  assert.deepEqual(await backend.updateSecret("GH_TOKEN", "pylon-alice" as PylonId, signal()), []);
  assert.deepEqual(alice.actions.at(-1), { ...update, name: "pylon-alice", value: "ghp_alice2" });
  assert.equal(bob.actions.length, 1, "bob's pylon is not touched");
});

test("an update for one pylon reads that instance alone, with its owner's value, and one absent or with no controller costs no inspect", async () => {
  const asked: [string | undefined, boolean | undefined][] = [];
  const secrets = { value: (_name: string, pylonId?: string, owned?: boolean) => (asked.push([pylonId, owned]), "ghp_new"), names: () => ["GH_TOKEN"] };
  const { backend, instances } = await backendWith({ secrets });
  const others = await Promise.all(["pylon-other1", "pylon-other2"].map(async (p) => fakeController(await leftInstance(instances, p, "running"), p, () => ({ held: true }))));
  await leftInstance(instances, "pylon-paused", "stopped");
  const alice = await fakeController(await leftInstance(instances, "pylon-alice", "running"), "pylon-alice", () => ({ held: true }));
  for (const pylonId of ["pylon-new", "pylon-paused", "../pylon-alice"]) assert.deepEqual(await backend.updateSecret("GH_TOKEN", pylonId as PylonId, signal()), [], pylonId);
  assert.deepEqual(asked, [], "no value is read for a pylon with no controller");
  assert.deepEqual(await backend.updateSecret("GH_TOKEN", "pylon-alice" as PylonId, signal()), []);
  assert.deepEqual(alice.actions, [{ action: "update-secret", name: "pylon-alice", secret: "GH_TOKEN", value: "ghp_new" }]);
  assert.deepEqual(asked, [["pylon-alice", true]], "a grant whose value is the owner's never gets the node's");
  assert.deepEqual(others.map((o) => [o.inspects(), o.actions.length]), [[0, 0], [0, 0]], "no other instance is read or updated");
  asked.length = 0;
  await backend.updateSecret("GH_TOKEN", null, signal());
  assert.deepEqual(asked.sort(), [["pylon-alice", false], ["pylon-other1", false], ["pylon-other2", false]], "a node-wide update reads every running pylon's value as the node's");
});

test("an update for one pylon reads its value only once its controller answers running, and one whose update fails is reported", async () => {
  // Read after the inspect, an update that waited on it never sends a value a later update already replaced.
  const inspectsAtRead: number[] = [];
  let stopping: Awaited<ReturnType<typeof fakeController>> | undefined;
  const { backend, instances } = await backendWith({ secrets: { value: () => (inspectsAtRead.push(stopping?.inspects() ?? -1), "ghp_new"), names: () => ["GH_TOKEN"] } });
  stopping = await fakeController(await leftInstance(instances, "pylon-stopping", "stopping"), "pylon-stopping", () => ({ held: true }));
  stopping.state.current = "stopping";
  await fakeController(await leftInstance(instances, "pylon-failing", "running"), "pylon-failing", () => { throw new Error("Sandbox is stopping, so update-secret waits until it runs again"); });
  assert.deepEqual(await backend.updateSecret("GH_TOKEN", "pylon-stopping" as PylonId, signal()), []);
  assert.deepEqual([stopping.inspects(), stopping.actions, inspectsAtRead], [1, [], []], "a stopping pylon is inspected, and neither read nor sent a value");
  stopping.state.current = "running";
  await backend.updateSecret("GH_TOKEN", "pylon-stopping" as PylonId, signal());
  assert.deepEqual(inspectsAtRead, [2], "the value is read after the controller answered");
  assert.deepEqual(await backend.updateSecret("GH_TOKEN", "pylon-failing" as PylonId, signal()), [{ pylonId: "pylon-failing", reason: "Sandbox is stopping, so update-secret waits until it runs again" }]);
});

test("an update for one pylon whose caller gives up while its controller does not answer reports it at once", async () => {
  const { backend, instances } = await backendWith({ secrets: { value: () => "ghp_new", names: () => ["GH_TOKEN"] } });
  const dir = await leftInstance(instances, "pylon-silent", "running");
  const connected = Promise.withResolvers<void>();
  const silent = createServer(() => connected.resolve());
  await new Promise<void>((resolve) => silent.listen(join(dir, "control.sock"), resolve));
  after(() => new Promise<void>((resolve) => {
    silent.closeAllConnections();
    silent.close(() => resolve());
  }));
  const ac = new AbortController();
  const updating = backend.updateSecret("GH_TOKEN", "pylon-silent" as PylonId, ac.signal);
  await connected.promise;
  ac.abort(new Error("caller gave up"));
  const failures = await updating;
  assert.deepEqual(failures.map((f) => f.pylonId), ["pylon-silent"]);
  assert.match(failures[0]!.reason, /abort|gave up/i);
});

test("a spawn with previews on a node without a preview host fails as invalid and creates nothing", async () => {
  const { backend, instances } = await backendWith();
  await assert.rejects(backend.ensureRunning(bootOf("pylon-nohost"), { previews: [{ service: "web", httpsPort: 10100 }], overlay: [] }, signal()), { code: "invalid", message: /no previewHost/ });
  assert.equal(existsSync(join(instances, "pylon-nohost")), false);
});

test("a preview origin is the loopback portal the controller reports, and a paused or absent pylon has none", async () => {
  const { backend, instances } = await backendWith();
  const dir = await leftInstance(instances, "pylon-origin", "running");
  const status = (state: string, previews: Record<string, string> = { web: "http://127.0.0.1:40001", "port-6006": "http://127.0.0.1:40002" }) =>
    saveJson(join(dir, "status.json"), { name: "pylon-origin", state, previews });
  await status("running");
  const guest = backend.guest("pylon-origin" as PylonId);
  assert.equal(guest.previewOrigin("web"), "http://127.0.0.1:40001");
  assert.equal(guest.previewOrigin("port-6006"), "http://127.0.0.1:40002");
  assert.deepEqual(guest.previewOrigin("api"), { unavailable: "pylon-origin has no preview of api" });
  await status("stopped");
  assert.deepEqual(guest.previewOrigin("web"), { unavailable: "pylon-origin is stopped" }, "a status replaced by rename is read on the next call");
  await status("running", { web: "http://127.0.0.1:40003" });
  assert.equal(backend.guest("pylon-origin" as PylonId).previewOrigin("web"), "http://127.0.0.1:40003");
  assert.deepEqual(backend.guest("pylon-absent" as PylonId).previewOrigin("web"), { unavailable: "pylon-absent is not on this node" });
});

test("a status file that is not JSON, or names an origin that is not a loopback port, is a fault and throws", async () => {
  const { backend, instances } = await backendWith();
  const dir = await leftInstance(instances, "pylon-fault", "running");
  const guest = backend.guest("pylon-fault" as PylonId);
  await writeFile(join(dir, "status.json"), "{ not json");
  assert.throws(() => guest.previewOrigin("web"), SyntaxError);
  await saveJson(join(dir, "status.json"), { name: "pylon-fault", state: "running", previews: { web: "http://10.0.0.5:3000" } });
  assert.throws(() => guest.previewOrigin("web"), /reports http:\/\/10\.0\.0\.5:3000 as the preview origin of web, which is not a loopback port/);
});

test("a raw stream runs its argv unchanged over SSH to the forwarder the controller hands out, stdout only", async (t) => {
  const { backend, instances } = await backendWith();
  const dir = await leftInstance(instances, "pylon-ssh-stream", "running");
  const { actions } = await fakeController(dir, "pylon-ssh-stream", (action) => {
    assert.equal(action.action, "shell");
    return { name: "pylon-ssh-stream", access: { user: "user", port: 40022, identityFile: "/run/keys/id" }, command: "ssh ...", handoff: "" };
  });
  // Stands in for OpenSSH: records its arguments, then runs the remote command through a shell, as sshd does.
  const bin = join(scratch, "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "ssh"), `#!/bin/sh\nprintf '%s\\n' "$@" > ${join(scratch, "ssh-args")}\nwhile [ "$1" != -- ]; do shift; done\nexec sh -c "$2"\n`);
  await chmod(join(bin, "ssh"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => { process.env.PATH = path; });

  const logs: string[] = [];
  const guest = backend.guest("pylon-ssh-stream" as PylonId);
  const stream = await guest.stream(["sh", "-c", 'printf "%s|" "$@"; printf err >&2; exit 3', "sh", "a b", "it's", "$HOME", "*"], (text) => logs.push(text));
  await stream.close();
  let out = "";
  for await (const chunk of stream) out += Buffer.from(chunk).toString();
  assert.equal(out, "a b|it's|$HOME|*|");
  assert.deepEqual(await stream.done, { kind: "exited", code: 3 });
  assert.equal(logs.join(""), "err");
  const args = (await readFile(join(scratch, "ssh-args"), "utf8")).split("\n");
  assert.deepEqual([args[args.indexOf("-p") + 1], args[args.indexOf("-i") + 1], args[args.indexOf("--") - 1]], ["40022", "/run/keys/id", "user@127.0.0.1"]);
  assert.deepEqual(actions.map((a) => [a.action, a.user]), [["shell", "user"]]);
});

test("a raw stream has the image's env, as sandboxd's execs do, though sshd runs it in no login shell", async (t) => {
  const envFile = join(scratch, "gondolin-image-env.sh");
  const expectedCa = "/etc/ssl/certs/test-gondolin-ca.pem";
  await writeFile(envFile, `export NODE_EXTRA_CA_CERTS='${expectedCa}'\n`);
  const { backend, instances } = await backendWith({ imageEnv: envFile });
  const dir = await leftInstance(instances, "pylon-ssh-env", "running");
  await fakeController(dir, "pylon-ssh-env", () => ({ name: "pylon-ssh-env", access: { user: "user", port: 40022, identityFile: "/run/keys/id" }, command: "ssh ...", handoff: "" }));
  const bin = join(scratch, "bin-env");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "ssh"), `#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nexec env -u NODE_EXTRA_CA_CERTS sh -c "$2"\n`);
  await chmod(join(bin, "ssh"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => { process.env.PATH = path; });

  const stream = await backend.guest("pylon-ssh-env" as PylonId).stream(["sh", "-c", 'printf %s "$NODE_EXTRA_CA_CERTS"'], () => {});
  await stream.close();
  let out = "";
  for await (const chunk of stream) out += Buffer.from(chunk).toString();
  assert.equal(out, expectedCa, "the CA npm needs to trust Gondolin's TLS proxy");
  assert.deepEqual(await stream.done, { kind: "exited", code: 0 });
});

test("service facts come from the controller's supervisor, a list starts nothing, and logs name one service", async () => {
  const { backend, instances } = await backendWith();
  const dir = await leftInstance(instances, "pylon-svc", "running");
  const web = { name: "web", state: "ready", port: 8000, declared: true, wantsPreview: true };
  const { actions } = await fakeController(dir, "pylon-svc", (action) => {
    if (action.action === "services" || action.action === "service-start") return [web];
    if (action.action === "logs") return { exitCode: 0, output: "listening on 8000\n", truncated: false };
    if (action.action === "preview") return { service: `port-${action.port}` };
    return assert.fail(`unexpected ${action.action}`);
  });
  const guest = backend.guest("pylon-svc" as PylonId);
  assert.deepEqual(await guest.services("ensure"), { services: [web] });
  assert.deepEqual(await guest.services("list"), { services: [web] });
  assert.deepEqual(await guest.services("logs", "web", 50), { services: [web], logs: "listening on 8000\n" });
  assert.equal(await guest.linkPort(6006), "port-6006");
  assert.equal(await guest.linkPort(6007, "Storybook"), "port-6007");
  assert.deepEqual(await guest.startService("web", { command: "npm run dev", port: 8000, preview: true }), [web]);
  assert.deepEqual(actions.map(({ name: _, ...a }) => a), [
    { action: "services", op: "ensure" },
    { action: "services", op: "status" },
    { action: "logs", service: "web", lines: 50 },
    { action: "services", op: "status", service: "web" },
    { action: "preview", port: 6006 },
    { action: "preview", port: 6007, title: "Storybook" },
    { action: "service-start", service: "web", command: "npm run dev", cwd: ".", port: 8000, env: {}, preview: true, previews: [], timeoutMs: 30000 },
  ]);
});

test("pylonGuest falls back to untitled preview against a previous-release controller, and does not swallow other errors", async () => {
  const prevPreviewSchema = z.strictObject({
    action: z.literal("preview"),
    name: z.string(),
    port: z.number().int().min(1).max(65535),
  });
  const seen: Record<string, unknown>[] = [];
  const run: Sandbox = (async (action: Record<string, unknown>) => {
    seen.push(action);
    if (action.action !== "preview") return assert.fail(`unexpected action ${String(action.action)}`);
    const parsed = prevPreviewSchema.safeParse(action);
    if (!parsed.success) throw new Error(`action: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
    if (parsed.data.port === 22) throw new Error("Port 22 is Nexus's own, so it cannot be previewed");
    return { service: `port-${parsed.data.port}` };
  }) as Sandbox;

  const guest = pylonGuest("pylon-old-preview" as PylonId, scratch, run, new Map(), new Map());
  assert.equal(await guest.linkPort(6006, "Storybook"), "port-6006");
  assert.deepEqual(seen.map(({ name: _, ...a }) => a), [
    { action: "preview", port: 6006, title: "Storybook" },
    { action: "preview", port: 6006 },
  ]);
  // A subsequent titled link on the same guest skips `title` directly.
  assert.equal(await guest.linkPort(6007, "Docs"), "port-6007");
  assert.deepEqual(seen.at(-1), { action: "preview", name: "pylon-old-preview", port: 6007 });

  // Errors other than the strict schema's refusal of `title` are not swallowed.
  const otherErrGuest = pylonGuest("pylon-other-err" as PylonId, scratch, (async (action: Record<string, unknown>) => {
    if (action.action === "preview") throw new Error("Port 22 is Nexus's own, so it cannot be previewed");
    return assert.fail("unexpected");
  }) as Sandbox, new Map(), new Map());
  await assert.rejects(otherErrGuest.linkPort(22, "SSH"), /Port 22 is Nexus's own/);
});

test("pylonGuest falls back to legacy quoted exec and timeout handling against a previous-release controller", async () => {
  const prevExecSchema = z.strictObject({
    action: z.literal("exec"),
    name: z.string(),
    cmd: z.string().min(1),
    cwd: z.string().optional(),
    timeoutMs: z.number().int().min(0).max(60000),
  });
  const seen: Record<string, unknown>[] = [];
  let rejectDirect = true;
  const run: Sandbox = (async (action: Record<string, unknown>) => {
    seen.push(action);
    if (action.action === "direct-exec") {
      if (rejectDirect) throw new Error('Invalid option: expected one of "exec"|"exec-status"');
      throw new Error("Guest command timed out after 5000 ms. Its process group was stopped.");
    }
    if (action.action === "exec") {
      const parsed = prevExecSchema.safeParse(action);
      if (!parsed.success) throw new Error(parsed.error.issues.map((i) => i.message).join("; "));
      return { pid: "p1", running: false, output: "ok\n", exitCode: 0, truncated: false };
    }
    return assert.fail(`unexpected action ${String(action.action)}`);
  }) as Sandbox;

  const guest = pylonGuest("pylon-old" as PylonId, scratch, run, new Map(), new Map());
  // directExec rejects -> falls back to execAsUser -> rejects `user` -> falls back to legacy asUserIn with cwd "/".
  const first = await guest.directExec!(["echo", "hi"], { timeoutMs: 5000 });
  assert.deepEqual(first, { exitCode: 0, output: "ok\n", truncated: false });
  assert.equal(seen.length, 3);
  assert.equal(seen[0]!.action, "direct-exec");
  assert.equal(seen[1]!.action, "exec");
  assert.equal(seen[1]!.user, "user");
  assert.equal(seen[2]!.action, "exec");
  assert.equal("user" in seen[2]!, false);
  assert.equal(seen[2]!.cwd, "/");
  assert.equal(seen[2]!.cmd, asUserIn("'echo' 'hi'", "/"));

  // Subsequent exec skips the unsupported `user` field directly.
  const second = await guest.exec(["pwd"], { cwd: "/home/user/workspace", timeoutMs: 5000 });
  assert.deepEqual(second, { exitCode: 0, output: "ok\n", truncated: false });
  assert.equal(seen.length, 4);
  assert.equal("user" in seen[3]!, false);
  assert.equal(seen[3]!.cwd, "/");
  assert.match(String(seen[3]!.cmd), /\/home\/user\/workspace/);

  // An older controller that supports direct-exec but still throws on timeout yields exitCode: null.
  rejectDirect = false;
  const guest2 = pylonGuest("pylon-old2" as PylonId, scratch, run, new Map(), new Map());
  assert.deepEqual(await guest2.directExec!(["sleep", "10"], { timeoutMs: 5000 }), { exitCode: null, output: "", truncated: false });
});

test("streams that start while the pylon's shell action waits share it, and one whose caller gave up stops waiting at once", async () => {
  let asked = 0;
  let answer!: (reply: unknown) => void;
  const guest = pylonGuest("pylon-slow" as PylonId, scratch, (async (action: Record<string, unknown>): Promise<unknown> => {
    assert.equal(action.action, "shell");
    asked++;
    return new Promise((resolve) => { answer = resolve; });
  }) as Sandbox, new Map(), new Map());
  const callers = [new AbortController(), new AbortController(), new AbortController()];
  const starts = callers.map((c) => guest.stream(["herdr"], () => undefined, c.signal));
  for (const c of callers) c.abort(new Error("the caller left"));
  for (const start of starts) await assert.rejects(start, /the caller left/);
  await assert.rejects(guest.stream(["herdr"], () => undefined, AbortSignal.abort(new Error("gone before"))), /gone before/);
  assert.equal(asked, 1, "one shell action for every start while it waits, and none for a caller already gone");
  answer({ access: { user: "user", port: 1, identityFile: "/nonexistent" } });
  await new Promise((resolve) => setImmediate(resolve));
  const later = new AbortController();
  const next = guest.stream(["herdr"], () => undefined, later.signal);
  later.abort(new Error("left again"));
  await assert.rejects(next, /left again/);
  assert.equal(asked, 2, "a start after the action settled asks again, since a reply holds for one boot");
  let listening = 0;
  const kept = new AbortController();
  const add = kept.signal.addEventListener.bind(kept.signal);
  const remove = kept.signal.removeEventListener.bind(kept.signal);
  kept.signal.addEventListener = ((...args: Parameters<typeof add>) => { listening++; add(...args); }) as typeof add;
  kept.signal.removeEventListener = ((...args: Parameters<typeof remove>) => { listening--; remove(...args); }) as typeof remove;
  const settled = guest.stream(["herdr"], () => undefined, kept.signal);
  answer(null);
  await assert.rejects(settled);
  assert.equal(listening, 0, "a start that settles leaves no listener on its caller's signal");
});

test("ensure, restart and service-start answer once each service they were answered about is ready or failed, from status reads, and a list does not wait", async () => {
  const fact = (name: string, state: string) => ({ name, state, port: name === "api" ? 8001 : 8000, declared: true, wantsPreview: true });
  const actions: Record<string, unknown>[] = [];
  let reads: [string, string][] = [];
  const guest = pylonGuest("pylon-wait" as PylonId, scratch, (async ({ name: _, ...action }: Record<string, unknown>) => {
    actions.push(action);
    // Every status lists every service and a linked port, which a wait leaves out.
    if (action.op === "status") return [...reads.shift()!.map((state, i) => fact(["api", "web"][i]!, state)), fact("port-6006", "ready")];
    // An ensure or restart of web answers about the api it references too.
    return action.action === "service-start" ? [fact("web", "starting")] : [fact("api", "starting"), fact("web", "starting")];
  }) as Sandbox, new Map());
  reads = [["starting", "starting"], ["failed", "ready"]];
  assert.deepEqual(await guest.services("ensure"), { services: [fact("api", "failed"), fact("web", "ready")] });
  reads = [["starting", "ready"], ["ready", "ready"]];
  assert.deepEqual(await guest.services("restart", "web"), { services: [fact("api", "ready"), fact("web", "ready")] }, "the dependency is waited for after web is ready");
  reads = [["ready", "failed"]];
  assert.deepEqual(await guest.startService("web", { command: "serve", port: 8000, preview: true }), [fact("web", "failed")]);
  reads = [["starting", "starting"]];
  assert.equal((await guest.services("list")).services[0]!.state, "starting");
  assert.deepEqual(actions.map((a) => [a.action, a.op ?? null, a.service ?? null]), [
    ["services", "ensure", null], ["services", "status", null], ["services", "status", null],
    ["services", "restart", "web"], ["services", "status", null], ["services", "status", null],
    ["service-start", null, "web"], ["services", "status", null],
    ["services", "status", null],
  ]);
});

test("a pause records the sessions while the guest runs, before it stops the VM, and logs the outcome", async () => {
  const { backend, instances } = await backendWith();
  const dir = await leftInstance(instances, "pylon-rec", "running");
  await writeFile(join(dir, "controller.log"), "");
  const controller = await fakeController(dir, "pylon-rec", (action) => {
    if (action.action === "direct-exec" || action.action === "exec") return finished(noCoreExit);
    if (action.action === "stop") {
      controller.state.current = "stopped";
      return { name: "pylon-rec", state: "stopped" };
    }
    return assert.fail(`unexpected ${action.action}`);
  });
  await backend.ensurePaused("pylon-rec" as PylonId, "ckpt-rec-1", signal(), false, probePauseSessions);
  assert.deepEqual(controller.actions.map((a) => a.action), ["direct-exec", "stop"]);
  const listing = ["sh", "-c", coreCall, "core", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "terminal.list", params: {} })];
  assert.deepEqual((controller.actions[0]!.argv as string[]).slice(0, listing.length), listing, "the pause lists Core's terminals via direct-exec");
  assert.match(await readFile(join(dir, "controller.log"), "utf8"), /^\d{4}-\d\d-\d\dT[\d:.]+Z sessions: no Herdr Core runs, so the last record stands\n$/);
  assert.deepEqual((await backend.list()).map((p) => [p.vm, p.checkpoint]), [["stopped", "ckpt-rec-1"]]);
});

test("a pause keeps what it recorded beside the checkpoint, which the stopped pylon reports", async () => {
  const { backend, instances } = await backendWith();
  const dir = await leftInstance(instances, "pylon-kept", "running");
  await writeFile(join(dir, "controller.log"), "");
  const controller = await fakeController(dir, "pylon-kept", (action) => {
    if (action.action === "exec") return String(action.cmd).includes("terminal.list") ? oneShell("sh") : finished(3); // no sessions file yet
    if (action.action === "direct-exec") return JSON.stringify(action.argv).includes("terminal.list") ? { ...oneShell("sh"), truncated: false } : { exitCode: 3, output: "", truncated: false };
    if (action.action === "write-files") return {};
    if (action.action === "stop") {
      controller.state.current = "stopped";
      return { name: "pylon-kept", state: "stopped" };
    }
    return assert.fail(`unexpected ${action.action}`);
  });
  assert.equal(field((await backend.list())[0], "sessions"), undefined, "a running pylon's sessions come from its guest");
  await backend.ensurePaused("pylon-kept" as PylonId, "ckpt-kept-1", signal(), false, probePauseSessions);
  const recorded = [{ id: "t1", terminal: "t1", harness: "shell", harnessSessionId: null, title: "sh" }];
  assert.deepEqual(JSON.parse(await readFile(join(dir, "nexus-checkpoint.json"), "utf8")), { checkpoint: "ckpt-kept-1", sessions: recorded });
  assert.deepEqual((await backend.list()).map((p) => [p.vm, p.checkpoint, field(p, "sessions")]), [["stopped", "ckpt-kept-1", recorded]]);
});

test("a stopped pylon whose pause recorded nothing reports null", async () => {
  const { backend, instances } = await backendWith();
  const dir = await leftInstance(instances, "pylon-none", "stopped");
  await writeFile(join(dir, "nexus-checkpoint.json"), JSON.stringify({ checkpoint: "ckpt-none-1" }));
  assert.deepEqual((await backend.list()).map((p) => [p.vm, field(p, "sessions")]), [["stopped", null]]);
});

test("the settle helper reads until the state leaves the ones it waits out, or nothing is left to read", async () => {
  const states: Inspection["status"]["state"][] = ["starting", "stopping", "stopping", "stopped"];
  let reads = 0;
  const read = async (): Promise<Inspection | null> => ({ name: "pylon-settle", labels: {}, status: { name: "pylon-settle", state: states[reads++]! } });
  assert.equal((await settled(read, ["starting", "unavailable", "stopping"], signal()))?.status.state, "stopped");
  assert.equal(reads, 4);
  assert.equal(await settled(async () => null, ["starting"], signal()), null);
  await assert.rejects(settled(async () => ({ name: "pylon-settle", labels: {}, status: { name: "pylon-settle", state: "starting" } }), ["starting"], AbortSignal.timeout(50)), /aborted/, "the deadline ends the wait");
});

test("the artifacts list holds images and templates and no checkpoints, and has answers for one artifact", async (t) => {
  const { backend, instances } = await backendWith();
  await writeFile(join(await leftInstance(instances, "pylon-held", "stopped"), "nexus-checkpoint.json"), JSON.stringify({ checkpoint: "ckpt-held-1" }));
  await publishedTemplate("tpl-held00000000", image);
  t.after(() => rm(join(artifacts, "tpl-held00000000"), { recursive: true }));
  const listed = await backend.artifacts.list();
  assert.ok(listed.includes(image) && listed.includes("tpl-held00000000"));
  assert.ok(!listed.some((id) => id.startsWith("ckpt-")), "the probe adds the stopped pylons' checkpoints");
  assert.equal(await backend.artifacts.has(image), true);
  assert.equal(await backend.artifacts.has("tpl-held00000000"), true);
  assert.equal(await backend.artifacts.has("tpl-absent000000"), false);
  assert.equal(await backend.artifacts.has("img-absent000000"), false);
});

test("a spawn of a running pylon applies the preview URLs, and finishes a relaunch a wake left pending, once", async () => {
  const { backend, instances } = await backendWith({ previewHost: "node.example.ts.net" });
  const dir = await leftInstance(instances, "pylon-wake", "running");
  const paused = [{ id: "t1", terminal: "t1", harness: "shell", harnessSessionId: null, title: "sh" }];
  await writeFile(join(dir, "nexus-checkpoint.json"), JSON.stringify({ checkpoint: "ckpt-wake-1", relaunch: true, sessions: paused }));
  const { actions } = await fakeController(dir, "pylon-wake", (action) => {
    if (action.action === "write-files" || action.action === "public-urls") return {};
    // The sessions file is missing: this pylon was paused with nothing open.
    if (action.action === "direct-exec") return { exitCode: 3, output: "", truncated: false };
    return assert.fail(`unexpected ${action.action}`);
  });
  const previews = { previews: [{ service: "web", httpsPort: 10100 }], overlay: [] };
  const deps: ProbeDeps = {
    node: "n" as NodeName, backend, secrets: { value: () => undefined, names: () => [] },
    serve: { converge: async () => undefined, withdraw: async () => undefined },
    ports: { link: () => assert.fail("unused"), unlink: () => assert.fail("unused") },
    initialLaunches: noInitialLaunches,
    sessionLocks: createWorkerSessionLocks(),
    fetchPeer: () => assert.fail("unused"),
    hold: () => assert.fail("unused"),
  };
  await runJob({ kind: "spawn", pylonId: "pylon-wake" as PylonId, boot: bootOf("pylon-wake"), live: previews, liveHash: "h" as never }, deps, signal());
  assert.deepEqual(actions.map((a) => a.action), ["write-files", "public-urls", "direct-exec"]);
  assert.deepEqual(actions[1]!.urls, { web: "https://node.example.ts.net:10100" });
  assert.match(String((actions[2]!.argv as string[]).join(" ")), /\.nexus\/sessions\.json/);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "nexus-checkpoint.json"), "utf8")), { checkpoint: "ckpt-wake-1" }, "the relaunch drops the paused list too");

  await runJob({ kind: "spawn", pylonId: "pylon-wake" as PylonId, boot: bootOf("pylon-wake"), live: previews, liveHash: "h" as never }, deps, signal());
  assert.deepEqual(actions.map((a) => a.action), ["write-files", "public-urls", "direct-exec", "write-files", "public-urls"], "the relaunch ran once");
});

test("a spawn keeps the harness definitions its boot carries beside the sidecar, where a probe that restarts reads them", async () => {
  const { backend, stateRoot, instances } = await backendWith();
  const dir = await leftInstance(instances, "pylon-defs", "running");
  await fakeController(dir, "pylon-defs", (action) => action.action === "write-files" || action.action === "public-urls" ? {} : assert.fail(`unexpected ${action.action}`));
  const nodeRepl: HarnessDefinition = { label: "Node REPL", menu: { text: "New Node REPL", place: 9 }, activity: "herdr", signIn: null, session: { command: "node", flags: [], oneTerminal: false, prompt: false }, setup: { files: [] }, shared: false, install: { kind: "none" } };
  assert.deepEqual(await backend.guest("pylon-defs" as PylonId).harnesses!(), {}, "a pylon whose boot carried none has none");
  await backend.ensureRunning(bootOf("pylon-defs", { harnesses: { "node-repl": nodeRepl } }), { previews: [], overlay: [] }, signal());
  const restarted = createPylonVmBackend({ stateRoot, artifacts, secrets: { value: () => undefined, names: () => [] } });
  assert.deepEqual(await restarted.guest("pylon-defs" as PylonId).harnesses!(), { "node-repl": nodeRepl });
});

test("a spawn for reading leaves the relaunch a wake left pending, with the paused list, and the next spawn finishes it", async () => {
  const { backend, instances } = await backendWith();
  const dir = await leftInstance(instances, "pylon-read", "running");
  const paused = [{ id: "t1", terminal: "t1", harness: "shell", harnessSessionId: null, title: "sh" }];
  await writeFile(join(dir, "nexus-checkpoint.json"), JSON.stringify({ checkpoint: "ckpt-read-1", relaunch: true, sessions: paused }));
  const { actions } = await fakeController(dir, "pylon-read", (action) => {
    if (action.action === "write-files" || action.action === "public-urls") return {};
    if (action.action === "direct-exec") return { exitCode: 3, output: "", truncated: false };
    return assert.fail(`unexpected ${action.action}`);
  });
  const deps: ProbeDeps = {
    node: "n" as NodeName, backend, secrets: { value: () => undefined, names: () => [] },
    serve: { converge: async () => undefined, withdraw: async () => undefined },
    ports: { link: () => assert.fail("unused"), unlink: () => assert.fail("unused") },
    initialLaunches: noInitialLaunches,
    sessionLocks: createWorkerSessionLocks(),
    fetchPeer: () => assert.fail("unused"),
    hold: () => assert.fail("unused"),
  };
  await runJob({ kind: "spawn", pylonId: "pylon-read" as PylonId, boot: bootOf("pylon-read"), live, liveHash: "h" as never, relaunch: false }, deps, signal());
  assert.deepEqual(actions.map((a) => a.action), ["write-files", "public-urls"]);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "nexus-checkpoint.json"), "utf8")), { checkpoint: "ckpt-read-1", relaunch: true, sessions: paused });

  await runJob({ kind: "spawn", pylonId: "pylon-read" as PylonId, boot: bootOf("pylon-read"), live, liveHash: "h" as never }, deps, signal());
  assert.deepEqual(actions.map((a) => a.action), ["write-files", "public-urls", "write-files", "public-urls", "direct-exec"]);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "nexus-checkpoint.json"), "utf8")), { checkpoint: "ckpt-read-1" });
});

test("a pause of a pylon whose sessions never came back records nothing, also when its stop is tried again, and keeps the list it had", async () => {
  const { backend, instances } = await backendWith();
  const dir = await leftInstance(instances, "pylon-unread", "running");
  await writeFile(join(dir, "controller.log"), "");
  const paused = [{ id: "t1", terminal: "t1", harness: "shell", harnessSessionId: null, title: "sh" }];
  await writeFile(join(dir, "nexus-checkpoint.json"), JSON.stringify({ checkpoint: "ckpt-unread-1", relaunch: true, sessions: paused }));
  let stops = 0;
  const controller = await fakeController(dir, "pylon-unread", (action) => {
    if (action.action !== "stop") return assert.fail(`unexpected ${action.action}`);
    if (++stops === 1) throw new Error("the disk is busy");
    controller.state.current = "stopped";
    return { name: "pylon-unread", state: "stopped" };
  });
  await assert.rejects(backend.ensurePaused("pylon-unread" as PylonId, "ckpt-unread-2", signal(), false, probePauseSessions), { code: "checkpoint-failed" });
  await backend.ensurePaused("pylon-unread" as PylonId, "ckpt-unread-2", signal(), false, probePauseSessions);
  assert.deepEqual(controller.actions.map((a) => a.action), ["stop", "stop"]);
  assert.equal(await readFile(join(dir, "controller.log"), "utf8"), "");
  assert.deepEqual(JSON.parse(await readFile(join(dir, "nexus-checkpoint.json"), "utf8")), { checkpoint: "ckpt-unread-2", sessions: paused });
  assert.deepEqual((await backend.list()).map((p) => [p.vm, p.checkpoint, field(p, "sessions")]), [["stopped", "ckpt-unread-2", paused]]);
});

test("sessions a probe of contract 1 kept beside the checkpoint under herdrPane are listed under terminal, and the next pause keeps them so", async () => {
  const { backend, instances } = await backendWith();
  const dir = await leftInstance(instances, "pylon-renamed", "running");
  await writeFile(join(dir, "controller.log"), "");
  const kept = [{ id: "t1", herdrPane: "t1", harness: "shell", harnessSessionId: null, title: "sh" }, { id: "t9", herdrPane: null, harness: "pi", harnessSessionId: "/s.jsonl", title: "plan" }];
  const paused = [{ id: "t1", terminal: "t1", harness: "shell", harnessSessionId: null, title: "sh" }, { id: "t9", terminal: null, harness: "pi", harnessSessionId: "/s.jsonl", title: "plan" }];
  await writeFile(join(dir, "nexus-checkpoint.json"), JSON.stringify({ checkpoint: "ckpt-renamed-1", relaunch: true, sessions: kept }));
  const controller = await fakeController(dir, "pylon-renamed", (action) => {
    if (action.action !== "stop") return assert.fail(`unexpected ${action.action}`);
    controller.state.current = "stopped";
    return { name: "pylon-renamed", state: "stopped" };
  });
  await backend.ensurePaused("pylon-renamed" as PylonId, "ckpt-renamed-2", signal(), false, probePauseSessions);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "nexus-checkpoint.json"), "utf8")), { checkpoint: "ckpt-renamed-2", sessions: paused });
  assert.deepEqual((await backend.list()).map((p) => [p.vm, field(p, "sessions")]), [["stopped", paused]]);
});

test("sessions beside a checkpoint list as they are when one names a harness this build has no definition of, and the node's list does not fail", async () => {
  const { backend, instances } = await backendWith();
  const dir = await leftInstance(instances, "pylon-unknown", "stopped");
  const paused = [{ id: "t1", terminal: "t1", harness: "shell", harnessSessionId: null, title: "sh" }, { id: "t2", terminal: "t2", harness: "node-repl", harnessSessionId: null, title: "repl" }];
  await writeFile(join(dir, "nexus-checkpoint.json"), JSON.stringify({ checkpoint: "ckpt-unknown-1", sessions: paused }));
  assert.deepEqual((await backend.list()).map((p) => [p.pylonId, p.vm, field(p, "sessions")]), [["pylon-unknown", "stopped", paused]]);
});

test("a pylon boots only from a template on this node that is a disk over its own image", async () => {
  const { backend, instances } = await backendWith();
  const missing = bootOf("pylon-tpl", { source: { kind: "template", template: "tpl-absent000000" } });
  await assert.rejects(backend.ensureRunning(missing, live, signal()), { code: "artifact-missing", message: /template tpl-absent000000 is not on this node/ });
  await publishedTemplate("tpl-otherimage00", "img-other0000000");
  const other = bootOf("pylon-tpl", { source: { kind: "template", template: "tpl-otherimage00" } });
  await assert.rejects(backend.ensureRunning(other, live, signal()), { code: "invalid", message: /is a disk over img-other0000000, and the pylon boots img-test00000000/ });
  assert.equal(existsSync(join(instances, "pylon-tpl")), false);
});

test("a template boot copies the template's disk in and sets up only the pylon's own checkout", async () => {
  const { backend, instances } = await backendWith();
  await publishedTemplate("tpl-bootable0000", image);
  const boot = bootOf("pylon-from-tpl", { source: { kind: "template", template: "tpl-bootable0000" } });
  // The assets are a bare manifest, so the controller fails once it reaches Gondolin.
  await assert.rejects(backend.ensureRunning(boot, live, AbortSignal.timeout(60_000)));
  const dir = join(instances, "pylon-from-tpl");
  assert.equal(await readFile(join(dir, "disk.qcow2"), "utf8"), "template disk");
  assert.equal(await readFile(join(artifacts, "tpl-bootable0000", "disk.qcow2"), "utf8"), "template disk", "the template is untouched");
  const record = JSON.parse(await readFile(join(dir, "record.json"), "utf8"));
  assert.equal(record.config.image, assets);
  assert.equal(record.config.setup.length, 1);
  assert.equal(record.config.retrySetup, true, "a failed checkout is not kept on the disk");
  // Persisted record.json stays string-only for rollback compatibility with the previous release's configSchema.
  assert.ok(record.config.setup.every((s: unknown) => typeof s === "string"), "setup entries stay strings on disk");
  assert.ok(record.config.resume.every((s: unknown) => typeof s === "string"), "resume entries stay strings on disk");
  assert.match(record.config.setup[0], /git -C .*repo.* remote set-url origin .*Hello-World\.git.* && \{ test ".*" = .*7fd1a60b.* \|\| \{ git -C .*repo.* fetch --quiet origin .*master.* \|\| .*\}; \} && .* && git -C .*repo.* checkout --quiet -B .*master.* .*7fd1a60b.* && git -C .*\/home\/user\/workspace\/repo.* update-ref refs\/nexus\/base HEAD/);
  assert.doesNotMatch(record.config.setup[0], / git update-ref/, "update-ref is git's own subcommand");
  assert.deepEqual(JSON.parse(await readFile(join(dir, "intent.json"), "utf8")), { prepare: false });
});

test("a fresh boot clones the pylon's commit and records it as the base its changes are diffed against", async () => {
  const { backend, instances } = await backendWith();
  // The assets are a bare manifest, so the controller fails once it reaches Gondolin.
  await assert.rejects(backend.ensureRunning(bootOf("pylon-fresh"), live, AbortSignal.timeout(60_000)));
  const record = JSON.parse(await readFile(join(instances, "pylon-fresh", "record.json"), "utf8"));
  assert.ok((record.config.setup as unknown[]).every((s) => typeof s === "string"), "setup entries stay strings on disk for rollback compatibility");
  assert.ok((record.config.resume as unknown[]).every((s) => typeof s === "string"), "resume entries stay strings on disk for rollback compatibility");
  const clone = (record.config.setup as string[]).find((command) => command.includes("git init"));
  assert.match(clone!, /git init --quiet .*repo.* && git -C .*repo.* remote add origin .*Hello-World\.git.* && \{ git -C .*repo.* fetch --quiet origin .*master.* \|\| .*\} && .* && git -C .*repo.* checkout --quiet -B .*master.* .*7fd1a60b.* && git -C .*\/home\/user\/workspace\/repo.* update-ref refs\/nexus\/base HEAD/);
  assert.doesNotMatch(clone!, / git update-ref/, "update-ref is git's own subcommand");
});

test("a scratch pylon's setup initializes an empty repository on its branch and fetches nothing", async () => {
  const { backend, instances } = await backendWith();
  const boot = bootOf("pylon-scratch", { source: { kind: "fresh", preSetup: "echo pre-setup" }, repo: { kind: "empty", branch: "trunk" } });
  // No git SSH key on this node, and the HTTPS dotfiles need none, so the boot reaches the controller, which fails at Gondolin.
  await assert.rejects(backend.ensureRunning(boot, live, AbortSignal.timeout(60_000)));
  const { config } = JSON.parse(await readFile(join(instances, "pylon-scratch", "record.json"), "utf8"));
  assert.equal(config.setup.length, 4);
  assert.match(config.setup[0], /^chown user:user /);
  assert.match(config.setup[1], /git init --quiet --initial-branch=.*trunk.* .*\/home\/user\/workspace\/repo/);
  assert.match(config.setup[2], /echo pre-setup/);
  assert.match(config.setup[3], /\.nexus\/setup/);
  assert.ok(config.setup.every((command: string) => !/clone|fetch/.test(command)), "nothing is fetched");
});

test("newly generated setup and resume steps reach GuestProcesses with structured user and cwd while persisted record.json stays string-only for rollback compatibility", async (t) => {
  // Exact previous-release (origin/main) configSchema where setup and resume accept strings only.
  const prevConfigSchema = z.strictObject({
    version: z.literal(1),
    diskGiB: z.number().int().min(2),
    image: z.string().min(1).optional(),
    workspace: z.string().startsWith("/"),
    setup: z.array(z.string().min(1)),
    retrySetup: z.boolean(),
    resume: z.array(z.string().min(1)),
    services: z.record(z.string(), z.unknown()),
  });

  const captured: { action: string; name: string; config?: SandboxConfig; boot?: BootSpec; labels?: Record<string, string> }[] = [];
  const { backend } = await backendWith({
    sandbox: (async (action: Record<string, unknown>) => {
      captured.push(action as (typeof captured)[number]);
      if (action.action === "finish-retry-stop") return undefined;
      if (action.action === "create") {
        return {
          name: action.name,
          labels: action.labels ?? {},
          status: { name: action.name, state: "running", resources: (action.boot as BootSpec).resources, diskGiB: 8 },
        };
      }
      return assert.fail(`unexpected sandbox action ${String(action.action)}`);
    }) as Sandbox,
  });

  // 1. Fresh boot with preSetup
  const freshBoot = bootOf("pylon-e2e-fresh", { source: { kind: "fresh", preSetup: "echo pre" } });
  await backend.ensureRunning(freshBoot, live, signal());
  const freshCreate = captured.find((a) => a.action === "create" && a.name === "pylon-e2e-fresh")!;
  assert.ok(freshCreate.config && freshCreate.boot);
  // Persisted record.json config remains readable by the previous release's string-only schema.
  assert.doesNotThrow(() => prevConfigSchema.parse(freshCreate.config));
  assert.doesNotThrow(() => configSchema.parse(freshCreate.config));

  // Drive SandboxRuntime directly with the backend's persisted config + live BootSpec on a fake VM.
  const runRuntime = async (name: string, config: SandboxConfig, boot: BootSpec) => {
    const dir = await mkdtemp(join(scratch, `rt-${name}-`));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const launches: { cmd: string; cwd: string; user: string }[] = [];
    const { vm } = fakeVm();
    vm.exec = (async (argv: string[]) => {
      if (argv[0] === "/bin/sh" && argv[5]?.endsWith("/worker.py")) {
        launches.push({ cmd: argv[6]!, cwd: argv[7]!, user: argv[11]! });
        return { exitCode: 0, stdout: "42\n", stderr: "" };
      }
      if (argv[0] === "stat") return { exitCode: 1, stdout: "", stderr: "No such file" };
      return { exitCode: 0, stdout: "", stderr: "" };
    }) as unknown as VM["exec"];
    vm.fs.readFile = (async (path: string) => {
      if (path.endsWith("/pid")) return Buffer.from("42");
      if (path.endsWith("/done")) return Buffer.from('{"exitCode":0,"truncated":false}');
      if (path.endsWith("/output")) return Buffer.from("");
      if (path.endsWith("/.nexus/resume")) return Buffer.from("#!/bin/sh\n");
      throw fileNotFound(path);
    }) as unknown as VM["fs"]["readFile"];
    vm.fs.writeFile = (async () => {}) as unknown as VM["fs"]["writeFile"];
    vm.fs.deleteFile = (async () => {}) as unknown as VM["fs"]["deleteFile"];
    vm.setIngressRoutes = (() => {}) as unknown as VM["setIngressRoutes"];
    vm.enableIngress = (async () => ({ url: "http://127.0.0.1:1", close: async () => {} })) as unknown as VM["enableIngress"];
    const record: SandboxRecord = { version: 1, name, config, createdAt: "2026-12-09T00:00:00.000Z", labels: { "nexus.image": image } };
    const mutable = mutableNetworkOptions(boot, name);
    const runtime = new SandboxRuntime(dir, record, boot, { vm, settleMs: 1000, state: "standby", mutableNetwork: mutable });
    await runtime.claim(dir, record, boot);
    return launches;
  };

  const freshLaunches = await runRuntime("pylon-e2e-fresh", freshCreate.config, freshCreate.boot);
  const chownStep = freshLaunches.find((l) => l.cmd.startsWith("chown user:user"));
  const cloneStep = freshLaunches.find((l) => l.cmd.includes("remote add origin"));
  const preStep = freshLaunches.find((l) => l.cmd.includes("echo pre"));
  const setupStep = freshLaunches.find((l) => l.cmd.includes("./.nexus/setup"));
  const resumeStep = freshLaunches.find((l) => l.cmd.includes("./.nexus/resume"));
  assert.deepEqual({ user: chownStep?.user, cwd: chownStep?.cwd }, { user: "", cwd: workspaceDir });
  assert.deepEqual({ user: cloneStep?.user, cwd: cloneStep?.cwd }, { user: "user", cwd: workspaceDir });
  assert.deepEqual({ user: preStep?.user, cwd: preStep?.cwd }, { user: "user", cwd: checkoutDir });
  assert.deepEqual({ user: setupStep?.user, cwd: setupStep?.cwd }, { user: "user", cwd: checkoutDir });
  assert.deepEqual({ user: resumeStep?.user, cwd: resumeStep?.cwd }, { user: "user", cwd: checkoutDir });
  for (const launch of freshLaunches) {
    assert.doesNotMatch(launch.cmd, /runuser\s+-l/, `runtime command must not wrap in runuser: ${launch.cmd}`);
  }

  // 2. Template boot
  await publishedTemplate("tpl-e2e000000000", image);
  const tplBoot = bootOf("pylon-e2e-tpl", { source: { kind: "template", template: "tpl-e2e000000000" } });
  await backend.ensureRunning(tplBoot, live, signal());
  const tplCreate = captured.find((a) => a.action === "create" && a.name === "pylon-e2e-tpl")!;
  assert.ok(tplCreate.config && tplCreate.boot);
  assert.doesNotThrow(() => prevConfigSchema.parse(tplCreate.config));
  const tplLaunches = await runRuntime("pylon-e2e-tpl", tplCreate.config, tplCreate.boot);
  const checkoutStep = tplLaunches.find((l) => l.cmd.includes("remote set-url origin"));
  const tplResumeStep = tplLaunches.find((l) => l.cmd.includes("./.nexus/resume"));
  assert.deepEqual({ user: checkoutStep?.user, cwd: checkoutStep?.cwd }, { user: "user", cwd: checkoutDir });
  assert.deepEqual({ user: tplResumeStep?.user, cwd: tplResumeStep?.cwd }, { user: "user", cwd: checkoutDir });
  for (const launch of tplLaunches) {
    assert.doesNotMatch(launch.cmd, /runuser\s+-l/, `template runtime command must not wrap in runuser: ${launch.cmd}`);
  }
});

test("a scratch pylon's only SSH remote is its dotfiles repository", async () => {
  const { backend } = await backendWith();
  const boot = bootOf("pylon-scratch-ssh", { repo: { kind: "empty", branch: "main" }, dotfiles: { repo: "git@git.example.com:me/dotfiles.git", ref: "main" } });
  await assert.rejects(backend.ensureRunning(boot, live, signal()), { code: "secret-missing", message: "pylon-scratch-ssh uses git.example.com:me/dotfiles.git over SSH, and this node has no git SSH key" });
});

test("a template boot of a scratch pylon is invalid and creates nothing", async () => {
  const { backend, instances } = await backendWith();
  await publishedTemplate("tpl-scratch00000", image);
  const boot = bootOf("pylon-scratch-tpl", { source: { kind: "template", template: "tpl-scratch00000" }, repo: { kind: "empty", branch: "main" } });
  await assert.rejects(backend.ensureRunning(boot, live, signal()), { code: "invalid", message: /pylon-scratch-tpl boots from template tpl-scratch00000, but its project is scratch/ });
  assert.equal(existsSync(join(instances, "pylon-scratch-tpl")), false);
});

test("a first boot whose owner's bundle is not in this node's artifact store is artifact-missing, naming the bundle and the owner, and creates nothing", async () => {
  const { backend, instances } = await backendWith();
  const owned = bootOf("pylon-bundle", { ownerSetup: { person: "alice@example.com", files: [], bundle: { id: "bnd-00000000abce", sha256: "0".repeat(64) } } });
  await assert.rejects(backend.ensureRunning(owned, live, signal()), { code: "artifact-missing", message: `bundle bnd-00000000abce of alice@example.com is not in this node's artifact store ${artifacts}` });
  assert.equal(existsSync(join(instances, "pylon-bundle")), false);
});

test("a wake from a disk that recorded its own setup reads none of the owner's bundle, any other wake hands its parts over again, and so does a retry of a wake whose disk lost its copy", async (t) => {
  const { backend, instances } = await backendWith();
  const bundle = { id: "bnd-00000000abcf" as const, sha256: "0".repeat(64) };
  const archive = join(artifacts, bundle.id, "bundle.json.gz");
  await mkdir(join(artifacts, bundle.id), { recursive: true });
  await writeFile(archive, "a gzipped bundle");
  let reads = 0;
  const original = fs.readFile;
  t.mock.method(fs, "readFile", (path: unknown, ...rest: unknown[]) => {
    if (path === archive) reads++;
    return (original as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  });
  // Stands in for the boot, whose hook runs only in a booted guest: `duringBoot` writes the log once the wake has marked
  // it, which it does last by reading its rotated copy, so what it writes is this boot's.
  const hookLine = `own setup: bundle ${bundle.id} of alice@example.com could not be applied: ${bundlePartsMissing}\n`;
  let duringBoot: { copy: string; write: (log: string) => Promise<void> } | null = null;
  const originalStat = fs.stat;
  t.mock.method(fs, "stat", async (path: unknown, ...rest: unknown[]) => {
    const stats = (originalStat as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
    await stats.catch(() => {});
    if (duringBoot !== null && path === duringBoot.copy) {
      const { write } = duringBoot;
      duringBoot = null;
      await write((path as string).slice(0, -".1".length));
    }
    return stats;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const woken: [string, number][] = [];
  for (const [pylonId, setupRecorded] of [["pylon-recorded", true], ["pylon-first-wake", false], ["pylon-settled", undefined]] as const) {
    const dir = await leftInstance(instances, pylonId, "stopped");
    await writeFile(join(dir, "status.json"), JSON.stringify({ name: pylonId, state: "stopped", ...setupRecorded === undefined ? {} : { setupRecorded } }));
    const before = reads;
    // The assets are a bare manifest, so the boot fails once it reaches Gondolin, after the spec is built.
    await assert.rejects(backend.ensureRunning(bootOf(pylonId, { ownerSetup: { person: "alice@example.com", files: [], bundle } }), live, AbortSignal.timeout(60_000)));
    woken.push([pylonId, reads - before]);
  }
  assert.deepEqual(woken, [["pylon-recorded", 0], ["pylon-first-wake", 1], ["pylon-settled", 1]]);
  // A disk whose unpacked copy something inside the pylon removed fails the boot as the hook says, and the same wake
  // boots once more with the parts. The hook's line from an earlier boot is no reason to, in the log or its rotated copy.
  // A rotation during the boot copies the log, so its lines are in the copy past the mark and then in the emptied log,
  // which may grow past the mark again. Here every boot fails at Gondolin.
  const retried = /wake: the disk holds no unpacked copy of bundle bnd-00000000abcf, so the boot is tried again with its parts/;
  const rotate = (log: string) => rotateLog(log, { maxBytes: 0, kept: 2 }).then(() => {});
  const cases = {
    "pylon-earlier-line": null,
    "pylon-hook-line": (log: string) => appendFile(log, hookLine),
    "pylon-rotated-regrown": async (log: string) => {
      await rotate(log);
      await appendFile(log, hookLine + "a later line\n".repeat(400));
    },
    "pylon-hook-rotated": async (log: string) => {
      await appendFile(log, hookLine);
      await rotate(log);
      await appendFile(log, "a later line\n");
    },
  };
  const outcomes: [string, number, boolean][] = [];
  for (const [pylonId, write] of Object.entries(cases)) {
    const dir = await leftInstance(instances, pylonId, "stopped");
    await writeFile(join(dir, "status.json"), JSON.stringify({ name: pylonId, state: "stopped", setupRecorded: true }));
    await writeFile(join(dir, "controller.log"), "an earlier boot's line\n".repeat(20) + (write === null ? hookLine : ""));
    await writeFile(join(dir, "controller.log.1"), hookLine);
    if (write !== null) duringBoot = { copy: join(dir, "controller.log.1"), write };
    const before = reads;
    await assert.rejects(backend.ensureRunning(bootOf(pylonId, { ownerSetup: { person: "alice@example.com", files: [], bundle } }), live, AbortSignal.timeout(60_000)));
    outcomes.push([pylonId, reads - before, retried.test(await readFile(join(dir, "controller.log"), "utf8"))]);
  }
  // A retry's second boot alone reads the parts, and no third boot follows.
  assert.deepEqual(outcomes, [["pylon-earlier-line", 0, false], ["pylon-hook-line", 1, true], ["pylon-rotated-regrown", 1, true], ["pylon-hook-rotated", 1, true]]);
});

test("the backend removes an old scratch directory no controller owns as it is created, before any action, and a failed sweep stops none", async () => {
  const stateRoot = join(scratch, `state-${roots++}`);
  const left = join(stateFiles(stateRoot).scratch, "0123456789ab");
  await mkdir(left, { recursive: true, mode: 0o700 });
  const longAgo = new Date(Date.now() - 2 * scratchSweepAgeMs);
  await utimes(left, longAgo, longAgo);
  createPylonVmBackend({ stateRoot, artifacts, secrets: { value: () => undefined, names: () => [] } });
  await until("the sweep removes the directory", () => !existsSync(left));
  // A scratch path that is a file fails the sweep's read of it.
  const broken = join(scratch, `state-${roots++}`);
  await mkdir(broken, { recursive: true, mode: 0o700 });
  await writeFile(stateFiles(broken).scratch, "not a directory");
  const backend = createPylonVmBackend({ stateRoot: broken, artifacts, secrets: { value: () => undefined, names: () => [] } });
  assert.deepEqual(await backend.list(), []);
});

test("a template build on an image this node lacks is artifact-missing", async () => {
  const { backend, stateRoot } = await backendWith();
  await assert.rejects(backend.buildTemplate("tpl-noimage00000", { ...buildInputs, key: { ...key, image: "img-absent000000" } }, signal()), { code: "artifact-missing", message: /img-absent000000 is not in this node's artifact store/ });
  assert.equal(existsSync(join(stateRoot, "templates")), false, "no build started");
});

test("a build whose setup failed is setup-failed with its log, publishes nothing and is removed", async () => {
  const { backend, stateRoot } = await backendWith();
  const dir = await leftBuild(stateRoot, "tpl-broken000000", { state: "failed", startupError: "Setup exited 3. Read controller logs. No prepared template was published", startupFailures: [{ kind: "setup", message: "Setup exited 3. Read controller logs. No prepared template was published" }] }, "cloning\nnexus-setup: broken on purpose\n");
  await assert.rejects(backend.buildTemplate("tpl-broken000000", buildInputs, signal()), (err: Error & { code?: string; logTail?: string }) =>
    err.code === "setup-failed" && /Setup exited 3/.test(err.message) && err.logTail?.includes("nexus-setup: broken on purpose") === true);
  assert.equal(existsSync(dir), false);
  assert.equal(existsSync(join(artifacts, "tpl-broken000000")), false);
  assert.ok(!(await backend.artifacts.list()).includes("tpl-broken000000"));
});

test("a prepared build that a crash left unpublished is published without booting, and its copy removed", async () => {
  const { backend, stateRoot } = await backendWith();
  const dir = await leftBuild(stateRoot, "tpl-prepared0000", { state: "prepared" }, "");
  await writeFile(join(dir, "disk.qcow2"), "prepared disk");
  await backend.buildTemplate("tpl-prepared0000", buildInputs, signal());
  assert.equal(existsSync(dir), false);
  assert.equal(await readFile(join(artifacts, "tpl-prepared0000", "disk.qcow2"), "utf8"), "prepared disk");
  const manifest = JSON.parse(await readFile(join(artifacts, "tpl-prepared0000", "template.json"), "utf8"));
  assert.deepEqual([manifest.key, manifest.commit], [key, buildInputs.repo.commit]);
  assert.ok((await backend.artifacts.list()).includes("tpl-prepared0000"));
  await backend.buildTemplate("tpl-prepared0000", buildInputs, signal());
});

test("a template build warms a standby for an HTTPS repository's pylons, so the first start claims one, and not for an SSH repository's", async () => {
  const sshInputs = { ...buildInputs, repo: { ...buildInputs.repo, url: "git@github.com:octocat/Hello-World.git" } };
  for (const [template, inputs, warmed] of [["tpl-warmhttps000", buildInputs, true], ["tpl-warmssh00000", sshInputs, false]] as const) {
    const keyFile = join(scratch, "id_warm");
    await writeFile(keyFile, "key");
    let launches = 0;
    const warmStarted = Promise.withResolvers<void>();
    const { backend, stateRoot } = await backendWith({
      standbyVms: 1,
      gitSsh: { privateKeyFile: keyFile, knownHostsFile: keyFile },
      standby: {
        availableMemoryBytes: () => null,
        async launch() {
          launches++;
          warmStarted.resolve();
          return null;
        },
      },
    });
    after(() => backend.close!());
    // Published already, so the build only sweeps what it left and boots nothing.
    await publishedTemplate(template, image);
    await backend.buildTemplate(template, inputs, signal());
    if (warmed) {
      await warmStarted.promise;
      assert.equal(launches, 1, template);
      assert.equal(existsSync(stateFiles(stateRoot).standby), true, template);
    } else {
      await backend.close!();
      assert.equal(launches, 0, template);
      assert.equal(existsSync(stateFiles(stateRoot).standby), false, template);
    }
    await backend.close!();
  }
});

test("a template build whose disk would leave the pylons' filesystem short fails as capacity, naming it, and boots nothing", async () => {
  const { backend, stateRoot } = await backendWith();
  const huge = 2 ** 40;
  await assert.rejects(backend.buildTemplate("tpl-short0000000", { ...buildInputs, resources: { cpus: 2, memoryGiB: 4, diskGiB: huge } }, signal()), (err: Error & { code?: string }) =>
    err.code === "capacity" && new RegExp(`^this node has [\\d.]+ of [\\d.]+ GiB free on the filesystem of ${stateRoot}, and a ${huge} GiB pylon disk would leave less than`).test(err.message));
  assert.equal(existsSync(join(stateRoot, "templates", "tpl-short0000000")), false);
});

test("a replay of a template build that published or prepared is never refused for disk, since it boots nothing", async () => {
  const { backend, stateRoot } = await backendWith();
  const short = { ...buildInputs, resources: { cpus: 2, memoryGiB: 4, diskGiB: 2 ** 40 } };
  await publishedTemplate("tpl-published000", image);
  const swept = await leftBuild(stateRoot, "tpl-published000", { state: "prepared" }, "");
  await backend.buildTemplate("tpl-published000", short, signal());
  assert.equal(existsSync(swept), false, "the prepared copy a build that died after publishing left is swept");
  const prepared = await leftBuild(stateRoot, "tpl-prepared0001", { state: "prepared" }, "");
  await writeFile(join(prepared, "disk.qcow2"), "prepared disk");
  await backend.buildTemplate("tpl-prepared0001", short, signal());
  assert.ok((await backend.artifacts.list()).includes("tpl-prepared0001"), "a prepared build is published");
});

test("an image a pylon or a template still needs is not dropped, and a template always is", async () => {
  const { backend, instances } = await backendWith();
  await leftInstance(instances, "pylon-needs", "stopped");
  await publishedTemplate("tpl-dropme000000", image);
  await assert.rejects(backend.artifacts.drop(image), { code: "invalid", message: /img-test00000000 is still needed by pylon pylon-needs, .*template tpl-dropme000000/ });
  assert.ok((await backend.artifacts.list()).includes(image));
  await backend.artifacts.drop("tpl-dropme000000");
  assert.ok(!(await backend.artifacts.list()).includes("tpl-dropme000000"));
});

test("an image is not dropped while a template over it is copied in, and a template over an absent image is not copied", async () => {
  const { backend } = await backendWith();
  const manifest: TemplateManifest = { id: "tpl-arriving0000", key, commit: "c0ffee", builtAt: "2027-01-01T00:00:00.000Z", sha256: "0".repeat(64) };
  const stream = new PassThrough();
  const copying = backend.artifacts.import(manifest, stream, signal());
  await assert.rejects(backend.artifacts.drop(image), { code: "invalid", message: /img-test00000000 is still needed by a pylon or template that is being created or copied in/ });
  stream.destroy(new Error("the peer went away"));
  await assert.rejects(copying, /the peer went away/);
  assert.ok((await backend.artifacts.list()).includes(image));
  await assert.rejects(backend.artifacts.import({ ...manifest, key: { ...key, image: "img-absent000000" } }, Readable.from([]), signal()), { code: "artifact-missing", message: /img-absent000000 is not in this node's artifact store/ });
  assert.ok(!(await backend.artifacts.list()).includes("tpl-arriving0000"));
});

type StartupFailure = { kind: "setup" | "services"; message: string };

/** A controller that answers on the instance's socket that its VM runs with these startup failures. Returns every action but inspect. */
async function failedController(t: import("node:test").TestContext, dir: string, failures: StartupFailure[], setupRecorded: boolean | undefined) {
  const status = { state: "running", startupError: failures.map((f) => f.message).join("\n"), startupFailures: failures, ...(setupRecorded === undefined ? {} : { setupRecorded }) };
  const actions: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
    req.on("end", () => {
      const action = JSON.parse(body) as { action: string; name: string };
      if (action.action !== "inspect") actions.push(action);
      const result = action.action === "inspect"
        ? { name: action.name, labels: { "nexus.image": image }, status: { name: action.name, ...status } }
        : { name: action.name, state: "destroyed" };
      res.end(JSON.stringify(action.action === "inspect" || action.action === "destroy" ? { ok: true, result } : { ok: false, error: `the fake has no ${action.action}` }));
    });
  });
  await new Promise<void>((resolve) => server.listen(join(dir, "control.sock"), resolve));
  t.after(() => server.close());
  return actions;
}

const checkoutFailed: StartupFailure = { kind: "setup", message: "Setup exited 128. Read controller logs. No prepared template was published" };
const serviceFailed: StartupFailure = { kind: "services", message: "Service web was not ready within 30 s. Read service logs" };
const fromTemplate = (pylonId: string) => bootOf(pylonId, { source: { kind: "template", template: "tpl-bootable0000" } });

test("a template pylon whose checkout failed on a disk that never finished setup is removed for a retry", async (t) => {
  const { backend, instances } = await backendWith();
  // A controller that died before its first checkpoint was started again, and the checkout it reran could not fetch.
  const dir = await leftInstance(instances, "pylon-recheck", "running", 8, true);
  await writeFile(join(dir, "controller.log"), "fatal: unable to access 'https://github.com/octocat/Hello-World.git/'\n");
  await failedController(t, dir, [checkoutFailed], false);
  await assert.rejects(backend.ensureRunning(fromTemplate("pylon-recheck"), live, signal()), (err: Error & { code?: string; logTail?: string }) =>
    err.code === "backend" && /could not check out its commit on its template's disk, so it was removed/.test(err.message) && err.logTail?.includes("unable to access") === true);
  assert.equal(existsSync(dir), false, "the next spawn boots from the template again");
});

test("a template pylon whose checkout found its commit missing from the remote is removed, and the failure stays final", async (t) => {
  const { backend, instances } = await backendWith();
  const dir = await leftInstance(instances, "pylon-gone", "running", 8, true);
  await writeFile(join(dir, "controller.log"), `${"1".repeat(40)} is not on https://github.com/octocat/Hello-World.git\n`);
  await failedController(t, dir, [{ ...checkoutFailed, message: setupExited(commitMissing) }], false);
  await assert.rejects(backend.ensureRunning(fromTemplate("pylon-gone"), live, signal()), (err: Error & { code?: string }) =>
    err.code === "setup-failed" && /Its commit is not on its remote/.test(err.message));
  assert.equal(existsSync(dir), false);
});

test("a fresh pylon whose setup failed before its first checkpoint is removed, and the failure stays final", async (t) => {
  const { backend, instances } = await backendWith();
  const dir = await leftInstance(instances, "pylon-nosetup", "running");
  await writeFile(join(dir, "controller.log"), "fatal: repository 'https://github.com/ramtinJ95/missing.git/' not found\n");
  await failedController(t, dir, [checkoutFailed], false);
  assert.deepEqual((await backend.list()).map((p) => [p.vm, field(p, "cause")]), [["broken", "setup"]]);
  await assert.rejects(backend.ensureRunning(bootOf("pylon-nosetup"), live, signal()), (err: Error & { code?: string; logTail?: string }) =>
    err.code === "setup-failed" && /Setup exited 128.*had no checkpoint, so it was removed, and a retry boots the pylon fresh/.test(err.message) && err.logTail?.includes("repository 'https://github.com/ramtinJ95/missing.git/' not found") === true);
  assert.equal(existsSync(dir), false, "a retry finds the pylon absent and boots it fresh, running setup again");
});

test("every other startup failure is final, carries the controller log's tail, and keeps the pylon, the user's work on it included", async (t) => {
  const { backend, instances } = await backendWith();
  const kept: [string, boolean, StartupFailure[], boolean | undefined, RegExp, BrokenCause][] = [
    ["a project's failed setup recorded on a disk that has a checkpoint", false, [checkoutFailed], true, /Setup exited 128/, "saved-setup"],
    ["a service that failed on a fresh pylon's first boot", false, [serviceFailed], false, /Service web was not ready/, "services"],
    ["a service that failed on a template pylon woken from its checkpoint", true, [serviceFailed], true, /Service web was not ready/, "services"],
    ["a setup failure on a template pylon whose disk finished setup once", true, [checkoutFailed], true, /Setup exited 128/, "saved-setup"],
    ["a service that failed after the checkout of a template boot", true, [serviceFailed], false, /Service web was not ready/, "services"],
    ["a template pylon whose controller does not report setupRecorded", true, [checkoutFailed], undefined, /Setup exited 128/, "setup"],
    ["a setup failure on a disk that has a checkpoint but did not hold the failure when it booted", false, [checkoutFailed], false, /Setup exited 128/, "saved-setup"],
  ];
  for (const [i, [what, retrySetup, failures, setupRecorded, message, cause]] of kept.entries()) {
    const pylonId = `pylon-kept-${i}`;
    const dir = await leftInstance(instances, pylonId, "running", 8, retrySetup);
    if (i === 0 || i === 6) await writeFile(join(dir, "disk.qcow2"), "a completed stop's disk");
    await writeFile(join(dir, "controller.log"), "npm ERR! 404 left-pad\n");
    await failedController(t, dir, failures, setupRecorded);
    await assert.rejects(backend.ensureRunning(retrySetup ? fromTemplate(pylonId) : bootOf(pylonId), live, signal()), { code: "setup-failed", message, logTail: /npm ERR! 404 left-pad/ }, what);
    assert.equal(existsSync(dir), true, what);
    const listed = (await backend.list()).find((p) => p.pylonId === pylonId);
    assert.deepEqual([listed?.vm, field(listed, "cause")], ["broken", cause], what);
  }
});

test("pausing a VM whose setup failed before its first checkpoint removes it, so its next boot runs setup again", async (t) => {
  const { backend, instances } = await backendWith();
  const dir = await leftInstance(instances, "pylon-pausefresh", "running");
  const actions = await failedController(t, dir, [checkoutFailed], false);
  await backend.ensurePaused("pylon-pausefresh" as PylonId, "ckpt-pausefresh-1", signal(), false, noPauseSessions);
  assert.deepEqual(actions.map((a) => a.action), ["destroy"], "the guest records no sessions and the disk is not saved");
  assert.equal(existsSync(dir), false);
  assert.deepEqual(await backend.list(), [], "the pylon reads absent, and the planner spawns it fresh");
});

test("a VM whose setup failed on a disk that has a checkpoint is not paused, so the failure is never saved", async (t) => {
  const { backend, instances } = await backendWith();
  const dir = await leftInstance(instances, "pylon-pausesaved", "running");
  await writeFile(join(dir, "disk.qcow2"), "the last completed disk");
  await writeFile(join(dir, "nexus-checkpoint.json"), JSON.stringify({ checkpoint: "ckpt-pausesaved-1" }));
  const actions = await failedController(t, dir, [checkoutFailed], true);
  assert.deepEqual((await backend.list()).map((p) => [p.vm, field(p, "cause")]), [["broken", "saved-setup"]], "the planner refuses it, and never asks for this pause");
  await assert.rejects(backend.ensurePaused("pylon-pausesaved" as PylonId, "ckpt-pausesaved-2", signal(), false, noPauseSessions), { code: "setup-failed", message: /A pause would save the failed setup onto its disk, so it is not paused\. Start again from the project/ });
  assert.deepEqual(actions, [], "nothing was stopped, recorded or removed");
  assert.equal(await readFile(join(dir, "disk.qcow2"), "utf8"), "the last completed disk");
  assert.deepEqual(JSON.parse(await readFile(join(dir, "nexus-checkpoint.json"), "utf8")), { checkpoint: "ckpt-pausesaved-1" });
});

test("a VM whose controller predates startupFailures is broken for an unknown reason and is not paused", async (t) => {
  const { backend, instances } = await backendWith();
  const dir = await leftInstance(instances, "pylon-legacy", "running");
  // Such a controller reports only the startupError, which may be a setup that failed partway.
  const status = { state: "running", startupError: "Setup exited 128. Read controller logs" };
  const actions: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
    req.on("end", () => {
      const action = JSON.parse(body) as { action: string; name: string };
      if (action.action !== "inspect") actions.push(action);
      res.end(JSON.stringify(action.action === "inspect"
        ? { ok: true, result: { name: action.name, labels: { "nexus.image": image }, status: { name: action.name, ...status } } }
        : { ok: false, error: `the fake has no ${action.action}` }));
    });
  });
  await new Promise<void>((resolve) => server.listen(join(dir, "control.sock"), resolve));
  t.after(() => server.close());
  assert.deepEqual((await backend.list()).map((p) => [p.vm, field(p, "cause")]), [["broken", "unknown"]], "the planner refuses it, and never asks for this pause");
  await assert.rejects(backend.ensurePaused("pylon-legacy" as PylonId, "ckpt-legacy-1", signal(), false, noPauseSessions), { code: "setup-failed", message: /does not say whether setup failed.*so it is not paused\. Start again from the project/ });
  assert.deepEqual(actions, [], "nothing was stopped, recorded or removed");
  assert.equal(existsSync(join(dir, "disk.qcow2")), false);
  assert.equal(existsSync(join(dir, "nexus-checkpoint.json")), false);
});

test("a retry bounds session recording on a stuck guest, converges, and launches a new controller", async () => {
  const execSeen = Promise.withResolvers<void>();
  let readsBounded = 0;
  const retrySessions = () => {
    readsBounded++;
    const expired = new AbortController();
    void execSeen.promise.then(() => expired.abort(new Error("the session read's own deadline")));
    return expired.signal;
  };
  const { backend, instances } = await backendWith({ retrySessions });
  const id = "pylon-retry" as PylonId;
  const dir = await leftInstance(instances, id, "running");
  const saved = [{ id: "t1", terminal: "t1", harness: "shell", harnessSessionId: null, title: "saved shell" }];
  await writeFile(join(dir, "nexus-checkpoint.json"), JSON.stringify({ checkpoint: "ckpt-retry-0", sessions: saved }));
  const controller = await fakeController(dir, id, (action) => {
    if (action.action === "direct-exec" || action.action === "exec") { execSeen.resolve(); return new Promise(() => {}); }
    assert.equal(action.action, "stop", "a timed-out recording must not continue guest operations");
    controller.state.current = "stopped";
    return { name: id, state: "stopped" };
  });
  await backend.ensurePaused(id, "ckpt-retry-1", signal(), true, probePauseSessions);
  assert.equal(readsBounded, 1, "the stuck session read ended on its own short deadline, not the normal command deadline");
  await backend.ensurePaused(id, "ckpt-retry-1", signal(), true, probePauseSessions);
  assert.deepEqual(controller.actions.map((a) => a.action), ["direct-exec", "stop"]);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "nexus-checkpoint.json"), "utf8")), { checkpoint: "ckpt-retry-1", sessions: saved });
  assert.match(await readFile(join(dir, "controller.log"), "utf8"), /sessions: recording failed, so the wake relaunches what the last record holds/);
  assert.match(await readFile(join(dir, "controller.log"), "utf8"), /retry: stopped old controller \(booted at 2026-10-22T00:00:00Z\)/);
  assert.deepEqual((await backend.list()).map((p) => [p.vm, p.checkpoint]), [["stopped", "ckpt-retry-1"]]);
  await writeFile(join(dir, "status.json"), JSON.stringify({ name: id, state: "stopped" }));
  await controller.close();
  // The real replacement daemon starts, but this fixture has no bootable image or QEMU guest.
  await assert.rejects(backend.ensureRunning(bootOf(id), live, signal()), /Sandbox (controller exited|start failed)/);
  const log = await readFile(join(dir, "controller.log"), "utf8");
  assert.match(log, /controller \d+ started for pylon-retry/);
  assert.ok(log.indexOf("stopped old controller") < log.indexOf("started for pylon-retry"));
});

test("an ordinary resume reuses a healthy controller and its boot time", async () => {
  const { backend, instances } = await backendWith();
  const id = "pylon-healthy" as PylonId;
  const dir = await leftInstance(instances, id, "running");
  const controller = await fakeController(dir, id, (action) => {
    assert.ok(action.action === "write-files" || action.action === "public-urls");
    return {};
  });
  await backend.ensureRunning(bootOf(id), live, signal());
  await backend.ensureRunning(bootOf(id), live, signal());
  assert.deepEqual(controller.actions.map((a) => a.action), ["write-files", "public-urls", "write-files", "public-urls"]);
  const [pylon] = await backend.list();
  assert.equal(pylon?.vm, "running");
  if (pylon?.vm === "running") assert.equal(pylon.bootedAt, controller.state.bootedAt);
});


/**
 * A stuck controller ignores SIGTERM, so waiting out the 10 s grace changes nothing a test can observe, and neither does
 * the 30 s stop deadline for one that never answers stop. An expired stop deadline can abort before the request connects, so
 * such a controller may never see the stop, and a test of it cannot assert stop-seen. One whose stop answers an error keeps
 * the deadline, so its error arrives.
 */
const noGrace = { retryStop: { ...retryStopDeadlines, termGraceMs: 0 } };
const noWait = { retryStop: { stop: () => AbortSignal.abort(), termGraceMs: 0 } };
/** A stop deadline that expires once the stand-in has recorded the stop, so that stop was delivered and never answered. */
function expiresOnceSeen(file: string): AbortSignal {
  const expired = new AbortController();
  void until("the controller saw stop", () => existsSync(file)).then(() => expired.abort(), (error: unknown) => expired.abort(error));
  return expired.signal;
}

/**
 * A detached controller and a child in its group. Neither cooperates with SIGTERM or shutdown, and a hung one answers no
 * inspect either. With `exec`, it answers an exec of Core's terminal.list and any other exec with those, and write-files.
 */
async function stuckController(t: TestContext, dir: string, id: PylonId, stop: "silent" | "error", inspect: "answer" | "hang" | "unbound" = "answer", exec?: { list: unknown; other: unknown }) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { spawn } from "node:child_process";
    import { once } from "node:events";
    import { createServer } from "node:http";
    import { writeFile, appendFile } from "node:fs/promises";
    import { join } from "node:path";
    import { publishIdentity } from ${JSON.stringify(new URL("../../pylon-vm/identity.ts", import.meta.url).href)};
    const dir = ${JSON.stringify(dir)}, id = ${JSON.stringify(id)};
    process.on("SIGTERM", () => {});
    const qemu = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); console.log("ready")'], { stdio: ["ignore", "pipe", "inherit"] });
    await once(qemu.stdout, "data");
    await writeFile(join(dir, "qemu.pid"), String(qemu.pid));
    await publishIdentity(join(dir, "controller.pid"));
    await appendFile(join(dir, "controller.log"), "controller " + process.pid + " started for " + id + "\\n");
    let state = "running";
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const action = JSON.parse(body);
      if (action.action === "inspect") {
        if (${JSON.stringify(inspect)} === "hang") return;
        res.end(JSON.stringify({ ok: true, result: { name: id, labels: { "nexus.image": ${JSON.stringify(image)} }, status: { name: id, state, bootedAt: "2026-10-22T00:00:00Z" } } }));
      } else if (${JSON.stringify(exec !== undefined)} && action.action === "exec") {
        const exec = ${JSON.stringify(exec ?? null)};
        res.end(JSON.stringify({ ok: true, result: String(action.cmd).replace(/['\\\\]/g, "").includes("terminal.list") ? exec.list : exec.other }));
      } else if (${JSON.stringify(exec !== undefined)} && action.action === "direct-exec") {
        const exec = ${JSON.stringify(exec ?? null)};
        const reply = JSON.stringify(action.argv).includes("terminal.list") ? exec.list : exec.other;
        res.end(JSON.stringify({ ok: true, result: { exitCode: reply.exitCode, output: reply.output, truncated: false } }));
      } else if (${JSON.stringify(exec !== undefined)} && action.action === "write-files") {
        res.end(JSON.stringify({ ok: true, result: {} }));
      } else if (action.action === "stop") {
        state = "stopping";
        await writeFile(join(dir, "status.json"), JSON.stringify({ name: id, state }));
        await writeFile(join(dir, "stop-seen"), "yes");
        if (${JSON.stringify(stop)} === "error") res.end(JSON.stringify({ ok: false, error: "checkpoint is blocked" }));
      } else {
        res.end(JSON.stringify({ ok: false, error: "unexpected " + action.action }));
      }
    });
    if (${JSON.stringify(inspect)} !== "unbound") {
      server.listen(join(dir, "control.sock"));
      await once(server, "listening");
    }
    console.log("ready");
  `], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(child, "exit");
  let errors = "";
  child.stderr.on("data", (chunk) => { errors += chunk; });
  t.after(async () => {
    try { process.kill(-child.pid!, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    await exited;
  });
  await Promise.race([once(child.stdout, "data"), exited.then(() => assert.fail(errors))]);
  return { pid: child.pid!, exited };
}

for (const stop of ["silent", "error"] as const) test(`retry kills the controller group when stop is ${stop}, preserves the completed disk and starts another controller`, async (t) => {
  let stopsAsked = 0;
  const silentStop = { retryStop: { stop: () => (stopsAsked++, expiresOnceSeen(join(dir, "stop-seen"))), termGraceMs: 0 } };
  const { backend, instances } = await backendWith(stop === "silent" ? silentStop : noGrace);
  const id = `pylon-${stop}` as PylonId;
  const dir = await leftInstance(instances, id, "running");
  await writeFile(join(dir, "disk.qcow2"), "last completed disk");
  await writeFile(join(dir, "disk.next.qcow2"), "unfinished checkpoint");
  const controller = await stuckController(t, dir, id, stop);
  const qemu = Number(await readFile(join(dir, "qemu.pid"), "utf8"));
  assert.deepEqual((await groupMembers(controller.pid)).sort((a, b) => a - b), [controller.pid, qemu].sort((a, b) => a - b));
  await backend.ensurePaused(id, "ckpt-forced-1", AbortSignal.timeout(60_000), true, noPauseSessions);
  if (stop === "silent") {
    assert.equal(stopsAsked, 1, "the retry's stop waited on the deadline the backend was given");
    assert.ok(existsSync(join(dir, "stop-seen")), "the stop reached the controller, which never answered it");
  }
  await controller.exited;
  assert.deepEqual(await groupMembers(controller.pid), [], "neither controller nor QEMU stand-in can still run");
  assert.equal(await readFile(join(dir, "disk.qcow2"), "utf8"), "last completed disk");
  assert.equal(existsSync(join(dir, "retry-stop.json")), false);
  assert.match(await readFile(join(dir, "controller.log"), "utf8"), new RegExp(`stopped old controller ${controller.pid} .* and its process group`));
  if (stop === "error") assert.match(await readFile(join(dir, "controller.log"), "utf8"), /stop failed or timed out for controller \d+: checkpoint is blocked/, "the controller's error arrived before any deadline");
  await backend.ensurePaused(id, "ckpt-forced-1", signal(), true, noPauseSessions);
  assert.equal(await backend.state(id), "stopped");
  await assert.rejects(backend.ensureRunning(bootOf(id), live, signal()), /Sandbox (controller exited|start failed)/);
  const log = await readFile(join(dir, "controller.log"), "utf8");
  const pids = [...log.matchAll(/controller (\d+) started for/g)].map((m) => Number(m[1]));
  assert.equal(pids.length, 2);
  assert.notEqual(pids[0], pids[1]);
});

test("a retry whose controller answers no inspect pauses on what the instance's files say, and ends its process group", async (t) => {
  const { backend, instances } = await backendWith(noWait);
  const id = "pylon-hung" as PylonId;
  const dir = await leftInstance(instances, id, "running");
  const controller = await stuckController(t, dir, id, "silent", "hang");
  assert.equal(await backend.state(id), "booting", "a live controller that does not answer reads as unavailable");
  await backend.ensurePaused(id, "ckpt-hung-1", AbortSignal.timeout(60_000), true, noPauseSessions);
  await controller.exited;
  assert.deepEqual(await groupMembers(controller.pid), []);
  assert.equal(existsSync(join(dir, "retry-stop.json")), false);
  assert.deepEqual((await backend.list()).map((p) => [p.vm, p.checkpoint]), [["stopped", "ckpt-hung-1"]]);
});

test("a delete of a pylon whose boot never ends stops its controller and removes the instance, without waiting for the boot, and keeps its logs", async (t) => {
  const { backend, instances, stateRoot } = await backendWith(noGrace);
  const id = "pylon-neverbooted" as PylonId;
  const dir = await leftInstance(instances, id, "starting");
  const controller = await stuckController(t, dir, id, "silent", "unbound");
  assert.equal(await backend.state(id), "booting", "a live controller with no control socket is still booting");
  await writeFile(join(dir, "serial.log"), "[init] starting sandboxd\n");
  await backend.ensureDeleted(id, AbortSignal.timeout(60_000));
  await controller.exited;
  assert.deepEqual(await groupMembers(controller.pid), [], "neither controller nor QEMU stand-in can still run");
  assert.equal(existsSync(dir), false);
  assert.deepEqual(await backend.list(), [], "nothing of the pylon is held");
  const [kept, ...more] = await readdir(join(stateRoot, "kept-logs"));
  assert.ok(kept?.startsWith(`${id}-`) && more.length === 0, "the stuck boot's logs outlive its instance");
  assert.match(await readFile(join(stateRoot, "kept-logs", kept!, "controller.log"), "utf8"), /controller \d+ started for pylon-neverbooted[\s\S]*delete: stopping the controller, which is unavailable/);
  assert.equal(await readFile(join(stateRoot, "kept-logs", kept!, "serial.log"), "utf8"), "[init] starting sandboxd\n");
  assert.equal(await readFile(join(stateRoot, "kept-logs", kept!, "why.txt"), "utf8"), "deleted while its controller was unavailable\n");
});

test("a delete of a pylon whose controller answers no inspect stops it, though it last recorded running, and removes the instance", async (t) => {
  const { backend, instances } = await backendWith(noWait);
  const id = "pylon-hungdelete" as PylonId;
  const dir = await leftInstance(instances, id, "running");
  const controller = await stuckController(t, dir, id, "silent", "hang");
  await backend.ensureDeleted(id, AbortSignal.timeout(60_000));
  await controller.exited;
  assert.deepEqual(await groupMembers(controller.pid), []);
  assert.equal(existsSync(dir), false);
});

test("a backend in use prunes kept boot logs past their 14 days hourly, with no new keep and no restart", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { backend, stateRoot } = await backendWith();
  await backend.list();
  const stale = join(stateRoot, "kept-logs", "pylon-old-2026-11-01");
  await mkdir(stale, { recursive: true });
  const old = new Date(Date.now() - 15 * 24 * 60 * 60_000);
  await utimes(stale, old, old);
  await backend.list();
  assert.equal(existsSync(stale), true, "within the hour nothing prunes again");
  t.mock.timers.tick(60 * 60_000);
  await backend.list();
  await until("the expired keep is dropped", () => !existsSync(stale));
});

test("a delete of a pylon whose controller is stuck stopping ends its process group and removes the instance", async (t) => {
  const { backend, instances } = await backendWith(noWait);
  const id = "pylon-stuckstop" as PylonId;
  const dir = await leftInstance(instances, id, "stopping");
  const controller = await stuckController(t, dir, id, "silent", "hang");
  await backend.ensureDeleted(id, AbortSignal.timeout(60_000));
  await controller.exited;
  assert.deepEqual(await groupMembers(controller.pid), []);
  assert.equal(existsSync(dir), false);
});

test("a retry refuses to pause a controller that answers no inspect when its recorded setup failed on a disk with a checkpoint", async (t) => {
  const { backend, instances } = await backendWith();
  const id = "pylon-hungsetup" as PylonId;
  const dir = await leftInstance(instances, id, "running");
  await writeFile(join(dir, "disk.qcow2"), "last completed disk");
  const controller = await stuckController(t, dir, id, "silent", "hang");
  await writeFile(join(dir, "status.json"), JSON.stringify({ name: id, state: "running", startupError: "Setup exited 1", startupFailures: [{ kind: "setup", message: "Setup exited 1" }] }));
  await assert.rejects(backend.ensurePaused(id, "ckpt-hungsetup-1", signal(), true, noPauseSessions), (err: Error & { code?: string }) => err.code === "setup-failed");
  assert.equal((await groupMembers(controller.pid)).length, 2, "the controller was not stopped");
  assert.equal(existsSync(join(dir, "stop-seen")), false);
});

test("a retry stops a controller that answers no inspect and recorded stopping, whatever its recorded setup failure", async (t) => {
  const { backend, instances } = await backendWith(noGrace);
  const id = "pylon-hungstop" as PylonId;
  const dir = await leftInstance(instances, id, "running");
  await writeFile(join(dir, "disk.qcow2"), "last completed disk");
  const controller = await stuckController(t, dir, id, "error", "hang");
  await writeFile(join(dir, "status.json"), JSON.stringify({ name: id, state: "stopping", startupError: "Setup exited 1", startupFailures: [{ kind: "setup", message: "Setup exited 1" }] }));
  await backend.ensurePaused(id, "ckpt-hungstop-1", AbortSignal.timeout(60_000), true, noPauseSessions);
  await controller.exited;
  assert.deepEqual(await groupMembers(controller.pid), []);
  assert.equal(await readFile(join(dir, "disk.qcow2"), "utf8"), "last completed disk");
});

test("a retry records the sessions of a guest whose controller answers everything but inspect", async (t) => {
  const { backend, instances } = await backendWith(noGrace);
  const id = "pylon-slowinspect" as PylonId;
  const dir = await leftInstance(instances, id, "running");
  await writeFile(join(dir, "nexus-checkpoint.json"), JSON.stringify({ checkpoint: "ckpt-slowinspect-1", sessions: [] }));
  const controller = await stuckController(t, dir, id, "error", "hang", { list: oneShell("new shell"), other: finished(3) });
  await backend.ensurePaused(id, "ckpt-slowinspect-2", AbortSignal.timeout(60_000), true, probePauseSessions);
  await controller.exited;
  const recorded = [{ id: "t1", terminal: "t1", harness: "shell", harnessSessionId: null, title: "new shell" }];
  assert.deepEqual(JSON.parse(await readFile(join(dir, "nexus-checkpoint.json"), "utf8")), { checkpoint: "ckpt-slowinspect-2", sessions: recorded });
});

test("a retry pause fails when the journal a crash left cannot be finished, and signals nothing", async (t) => {
  const { backend, instances } = await backendWith();
  const id = "pylon-unfinished" as PylonId;
  const dir = await leftInstance(instances, id, "stopped");
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  const exited = once(other, "exit");
  t.after(async () => { other.kill("SIGKILL"); await exited; });
  await once(other, "spawn");
  const stale = { ...(await identityOf(other.pid!))!, start: "another-start" };
  await writeFile(join(dir, "retry-stop.json"), JSON.stringify({ controller: stale, members: [stale] }));
  await assert.rejects(backend.ensurePaused(id, "ckpt-unfinished-1", signal(), true, noPauseSessions), /Cannot verify controller \d+'s remaining process group/);
  assert.equal(existsSync(join(dir, "retry-stop.json")), true);
  assert.equal(other.exitCode, null, "the process that took the journaled controller's group was not signalled");
  assert.equal(JSON.parse(await readFile(join(dir, "nexus-checkpoint.json"), "utf8").catch(() => "null")), null, "no checkpoint was recorded");
});

test("a cancelled retry pause leaves the journal a crash left", async () => {
  const { backend, instances } = await backendWith();
  const id = "pylon-cancelled" as PylonId;
  const dir = await leftInstance(instances, id, "stopped");
  const gone = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await once(gone, "spawn");
  const identity = (await identityOf(gone.pid!))!;
  gone.kill("SIGKILL");
  await once(gone, "exit");
  await writeFile(join(dir, "retry-stop.json"), JSON.stringify({ controller: identity, members: [identity] }));
  await assert.rejects(backend.ensurePaused(id, "ckpt-cancelled-1", AbortSignal.abort(new Error("the job was cancelled")), true, noPauseSessions), /the job was cancelled/);
  assert.equal(existsSync(join(dir, "retry-stop.json")), true);
});

test("a replayed retry pause finishes the journal a crash left after its instance settled as stopped", async () => {
  const { backend, instances } = await backendWith();
  const id = "pylon-journaled" as PylonId;
  const dir = await leftInstance(instances, id, "stopped");
  const gone = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await once(gone, "spawn");
  const identity = (await identityOf(gone.pid!))!;
  gone.kill("SIGKILL");
  await once(gone, "exit");
  await writeFile(join(dir, "retry-stop.json"), JSON.stringify({ controller: identity, members: [identity] }));
  await backend.ensurePaused(id, "ckpt-journaled-1", signal(), true, noPauseSessions);
  assert.equal(existsSync(join(dir, "retry-stop.json")), false);
  assert.deepEqual((await backend.list()).map((p) => [p.vm, p.checkpoint]), [["stopped", "ckpt-journaled-1"]]);
});

for (const controllerDied of [false, true]) test(`a retry whose probe died while stop hung recovers its journal and launch lock (controller died: ${controllerDied})`, async (t) => {
  const { backend, instances, stateRoot } = await backendWith(noWait);
  const id = "pylon-stopcrash" as PylonId;
  const dir = await leftInstance(instances, id, "running");
  const controller = await stuckController(t, dir, id, "silent");
  const probe = spawn(process.execPath, ["--input-type=module", "-e", `
    import { createPylonVmBackend } from ${JSON.stringify(new URL("./pylon-vm-backend.ts", import.meta.url).href)};
    const backend = createPylonVmBackend({ stateRoot: ${JSON.stringify(stateRoot)}, artifacts: ${JSON.stringify(artifacts)}, secrets: { value: () => undefined, names: () => [] } });
    await backend.ensurePaused(${JSON.stringify(id)}, "ckpt-stopcrash-1", AbortSignal.timeout(60_000), true, { record: async () => null, fromStoppedFile: () => [] });
  `], { stdio: "ignore" });
  const exited = once(probe, "exit");
  t.after(async () => { probe.kill("SIGKILL"); await exited; });
  await until("the retry is journaled and stop reached the controller", () => existsSync(join(dir, "stop-seen")));
  probe.kill("SIGKILL");
  await exited;
  assert.equal(existsSync(join(dir, "retry-stop.json")), true);
  if (controllerDied) {
    process.kill(controller.pid, "SIGKILL");
    await controller.exited;
    assert.ok((await groupMembers(controller.pid)).length > 0, "its QEMU stand-in outlives the controller");
  }
  // Even a spawn after lost job history must finish the interrupted stop before it can reuse this controller.
  await assert.rejects(backend.ensureRunning(bootOf(id), live, AbortSignal.timeout(60_000)), /Sandbox (controller exited|start failed)/);
  await controller.exited;
  assert.deepEqual(await groupMembers(controller.pid), []);
  assert.equal(existsSync(join(dir, "retry-stop.json")), false);
});


test("retry refuses a live process group whose controller identity does not match", async (t) => {
  const { backend, instances } = await backendWith();
  const id = "pylon-wrongpid" as PylonId;
  const dir = await leftInstance(instances, id, "running");
  const controller = await stuckController(t, dir, id, "silent");
  await writeFile(join(dir, "controller.pid"), JSON.stringify({ ...(await identityOf(controller.pid))!, start: "wrong-start" }));
  await assert.rejects(backend.ensurePaused(id, "ckpt-wrongpid-1", signal(), true, noPauseSessions), /Cannot verify the retry controller's process group/);
  assert.equal((await groupMembers(controller.pid)).length, 2);
  assert.equal(existsSync(join(dir, "stop-seen")), false, "no request or signal reached an unverified controller");
});

test("retry records a responsive guest's sessions opened since its last pause", async () => {
  const { backend, instances } = await backendWith();
  const id = "pylon-retryrec" as PylonId;
  const dir = await leftInstance(instances, id, "running");
  await writeFile(join(dir, "nexus-checkpoint.json"), JSON.stringify({ checkpoint: "ckpt-retryrec-1", sessions: [] }));
  const controller = await fakeController(dir, id, (action) => {
    if (action.action === "exec") return String(action.cmd).includes("terminal.list") ? oneShell("new shell") : finished(3);
    if (action.action === "direct-exec") return JSON.stringify(action.argv).includes("terminal.list") ? { ...oneShell("new shell"), truncated: false } : { exitCode: 3, output: "", truncated: false };
    if (action.action === "write-files") return {};
    if (action.action === "stop") {
      controller.state.current = "stopped";
      return { name: id, state: "stopped" };
    }
    return assert.fail(`unexpected ${action.action}`);
  });
  await backend.ensurePaused(id, "ckpt-retryrec-2", signal(), true, probePauseSessions);
  const recorded = [{ id: "t1", terminal: "t1", harness: "shell", harnessSessionId: null, title: "new shell" }];
  assert.deepEqual(JSON.parse(await readFile(join(dir, "nexus-checkpoint.json"), "utf8")), { checkpoint: "ckpt-retryrec-2", sessions: recorded });
  assert.deepEqual((await backend.list()).map((p) => [p.vm, field(p, "sessions")]), [["stopped", recorded]]);
  const actions = controller.actions.map((a) => a.action);
  assert.ok(actions.includes("write-files") && actions.indexOf("write-files") < actions.indexOf("stop"), "the checkpoint holds the new session record");
  assert.match(await readFile(join(dir, "controller.log"), "utf8"), /sessions: recorded 1 for the wake/);
});

test("a shared install's build gets the template's held GH_TOKEN or the node's fallback behind a guard that only reads, and any other build gets no secret", () => {
  const github = { hosts: ["api.github.com", "github.com"], defaultBranch: "trunk" };
  const nodeOnly = { value: (name: string) => name === "GH_TOKEN" ? "ghp_node_read_only" : "other", names: () => ["GH_TOKEN", "ANTHROPIC_API_KEY"] };
  assert.deepEqual(templateGithub("tpl-private00000", { github }, nodeOnly), {
    secrets: { GH_TOKEN: { hosts: ["api.github.com", "github.com"], value: "ghp_node_read_only" } },
    githubGuard: { defaultBranch: "trunk", readOnly: true },
  });
  const withAppToken = {
    value: (name: string, id?: PylonId | TemplateId) => name === "GH_TOKEN" && id === "tpl-app000000000" ? "ghs_app_readonly" : name === "GH_TOKEN" ? "ghp_node_read_only" : undefined,
    names: () => ["GH_TOKEN"],
  };
  assert.deepEqual(templateGithub("tpl-app000000000", { github }, withAppToken), {
    secrets: { GH_TOKEN: { hosts: ["api.github.com", "github.com"], value: "ghs_app_readonly" } },
    githubGuard: { defaultBranch: "trunk", readOnly: true },
  });
  assert.deepEqual(templateGithub("tpl-public000000", {}, nodeOnly), { secrets: {} });
});

test("a build with GH_TOKEN on a node without its value is secret-missing, naming the secret, and boots nothing", async () => {
  const { backend, stateRoot } = await backendWith();
  const github = { hosts: ["api.github.com", "github.com"], defaultBranch: "main" };
  await assert.rejects(backend.buildTemplate("tpl-nosecret0000", { ...buildInputs, github }, signal()), { code: "secret-missing", message: "secret GH_TOKEN is not in this node's secret file, and template tpl-nosecret0000 clones its project's private repository with it" });
  assert.equal(existsSync(join(stateRoot, "templates")), false, "no build started");
});

test("directExec falls back transparently to exec when talking to an older controller without direct-exec", async () => {
  const { backend, instances } = await backendWith();
  const id = "pylon-legacy-direct" as PylonId;
  const dir = await leftInstance(instances, id, "running");
  const seen: string[] = [];
  await fakeController(dir, id, (action) => {
    seen.push(String(action.action));
    if (action.action === "direct-exec") throw new Error('Invalid option: expected one of "exec"|"stop"');
    if (action.action === "exec") return finished(0, "legacy-ok\n");
    return assert.fail(`unexpected ${action.action}`);
  });
  const guest = backend.guest(id);
  const first = await guest.directExec!(["cat", "/proc/net/tcp"], { timeoutMs: 2000 });
  const second = await guest.directExec!(["cat", "/proc/net/tcp"], { timeoutMs: 2000 });
  assert.deepEqual(first, { exitCode: 0, output: "legacy-ok\n", truncated: false });
  assert.deepEqual(second, { exitCode: 0, output: "legacy-ok\n", truncated: false });
  assert.deepEqual(seen, ["direct-exec", "exec", "exec"], "remembers unsupported direct-exec after first fallback");
});

test("directExec does not disable itself on NotRunning errors and still falls back on Zod discriminator refusal", async () => {
  const seen: string[] = [];
  let running = false;
  const run: Sandbox = (async (action: Record<string, unknown>) => {
    seen.push(String(action.action));
    if (action.action === "direct-exec") {
      if (!running) throw new NotRunning("stopped", "direct-exec");
      return { exitCode: 0, output: "direct-ok\n", truncated: false };
    }
    if (action.action === "exec") return { pid: "p1", running: false, output: "exec-ok\n", exitCode: 0, truncated: false };
    return assert.fail(`unexpected action ${String(action.action)}`);
  }) as Sandbox;

  const guest = pylonGuest("pylon-paused-direct" as PylonId, scratch, run, new Map(), new Map());
  await assert.rejects(
    guest.directExec!(["cat", "/proc/net/tcp"], { timeoutMs: 2000 }),
    { message: "Sandbox is stopped, so direct-exec waits until it runs again" },
  );
  assert.deepEqual(seen, ["direct-exec"], "NotRunning does not fall back to exec");

  running = true;
  assert.deepEqual(await guest.directExec!(["cat", "/proc/net/tcp"], { timeoutMs: 2000 }), { exitCode: 0, output: "direct-ok\n", truncated: false });
  assert.deepEqual(seen, ["direct-exec", "direct-exec"], "direct-exec stays enabled after NotRunning");

  const legacySeen: string[] = [];
  const legacyRun: Sandbox = (async (action: Record<string, unknown>) => {
    legacySeen.push(String(action.action));
    if (action.action === "direct-exec") throw new Error("action.action: Invalid discriminator value. Expected 'exec' | 'stop'");
    if (action.action === "exec") return { pid: "p1", running: false, output: "legacy-ok\n", exitCode: 0, truncated: false };
    return assert.fail(`unexpected action ${String(action.action)}`);
  }) as Sandbox;
  const legacyGuest = pylonGuest("pylon-disc-direct" as PylonId, scratch, legacyRun, new Map(), new Map());
  assert.deepEqual(await legacyGuest.directExec!(["cat", "/proc/net/tcp"], { timeoutMs: 2000 }), { exitCode: 0, output: "legacy-ok\n", truncated: false });
  assert.deepEqual(await legacyGuest.directExec!(["cat", "/proc/net/tcp"], { timeoutMs: 2000 }), { exitCode: 0, output: "legacy-ok\n", truncated: false });
  assert.deepEqual(legacySeen, ["direct-exec", "exec", "exec"], "Zod discriminated-union refusal triggers and remembers the fallback");
});
