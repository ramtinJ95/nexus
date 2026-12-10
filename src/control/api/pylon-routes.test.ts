import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { join } from "node:path";
import { ModelsError } from "@earendil-works/pi-ai/models";
import { aliceLogin as alice, callerOfAnswer, dir, image, node, observeRunning, project, sharedProject, testApi, withThread, seedApi, laptop, git, localCheckout, pngBytes } from "../../test-support/api-kit.ts";
import { runningPylon, testObservation, defaultBootedAt, stoppedPylon, tempDir, testCapacity } from "../../test-support/kit.ts";
import { tailnet } from "../../test-support/people.ts";
import { peopleOf } from "../people.ts";
import { loginStore } from "../logins.ts";
import { chatgptTokenGrant } from "../../protocol/secret-grants.ts";
import type { HarnessDefinition } from "../../protocol/harnesses.ts";
import { mkdir, writeFile } from "node:fs/promises";
import type { ThreadDetail } from "../../contract/threads.ts";
import { ingest } from "../reconcile.ts";
import { processStream } from "../../backends/process-stream.ts";
import { repoInitCommand } from "../../backends/pylon-boot.ts";
import type { TailnetNodeId } from "../../foundation/ids.ts";
import type { PausedSession, ServiceFact } from "../../protocol/observations.ts";
import { checkoutDir } from "../../../images/pylon/nexus-contract.ts";

const people = peopleOf({ [alice]: "admin" });

/** alice's running pylon on a shared install, where she has her Claude and GitHub logins and no ChatGPT one. */
async function alicesPylon(t: Parameters<typeof testApi>[0]) {
  const logins = loginStore(join(dir, randomUUID()));
  const s = await testApi(t, { people, allowed: new Set(), whois: async () => callerOfAnswer(tailnet.alice), logins });
  await logins.set(alice, { kind: "claude", token: "sk-ant-oat01-alice-made-up" });
  await logins.set(alice, { kind: "github", token: "ghp_aliceMadeUp", identity: { name: "Alice", email: "alice@example.com" } });
  await seedApi(s, sharedProject);
  const started = await s.call("POST", "/v1/threads", { project: "acme", title: "alice's work", claude: "fix it" });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const { pylonId } = started.body;
  s.registry.threads.ingested(testObservation(node, { pylons: [runningPylon(pylonId, { liveHash: s.registry.threads.pylon(pylonId)!.liveHash, bootedFrom: { image: image.id, checkpoint: null } })] }), []);
  const open = (harness: string) => s.call("POST", `/v1/threads/${started.body.id}/sessions`, { harness });
  return { ...s, logins, open };
}

test("on a shared install a Codex session runs only on its owner's ChatGPT login, which the refusal names, and pi is off", async (t) => {
  const s = await alicesPylon(t);
  const codex = await s.open("codex");
  assert.equal(codex.status, 409);
  assert.equal(codex.body.code, "no-login");
  assert.match(codex.body.error, /runs on your own ChatGPT login, and you have none\. Run nexus login chatgpt first/);
  const pi = await s.open("pi");
  assert.equal(pi.status, 403);
  assert.match(pi.body.error, /^pi is off on a shared install, so no pi session opens there\. Open a Claude Code or Codex session instead$/);
  assert.equal((await s.open("claude-code")).status, 201, "a person without a ChatGPT login opens Claude as before");
  assert.equal(s.commands.filter(([, c]) => c.kind === "open-session" && c.harness !== "claude-code").length, 0, "no refused session reached the probe");

  await s.logins.signedIn(alice, async () => ({ type: "oauth", access: "made-up-access", refresh: "made-up-refresh", expires: Date.now() + 3_600_000, clientId: "app_madeUp", scopes: [] }));
  assert.equal((await s.open("codex")).status, 201, "once she signs in, Codex opens");

  const refused = new ModelsError("oauth", "OAuth refresh failed for openai", { cause: new Error("OpenAI OAuth token request failed (400): made-up") });
  await assert.rejects(s.logins.chatgpt(alice).modify("openai", async () => { throw refused; }));
  const broken = await s.open("codex");
  assert.equal(broken.status, 409);
  assert.match(broken.body.error, /runs on your own ChatGPT login, which broke at \S+, as OpenAI refused to refresh it with 400\. Run nexus login chatgpt to sign in again/);
});

test("a one-person install opens Codex on the install's ChatGPT login, which the project's chatgpt login grants, and pi as always", async (t) => {
  const granted = await withThread(t);
  observeRunning(granted, {});
  for (const harness of ["pi", "codex"]) {
    assert.equal((await granted.call("POST", `/v1/threads/${granted.thread.id}/sessions`, { harness })).status, 201, harness);
  }
  const bare = await withThread(t, { project: { ...project, logins: [] } });
  observeRunning(bare, {});
  const codex = await bare.call("POST", `/v1/threads/${bare.thread.id}/sessions`, { harness: "codex" });
  assert.equal(codex.status, 409);
  assert.equal(codex.body.code, "no-login");
  assert.match(codex.body.error, /project acme lacks the chatgpt login\. Add the login to the project, then start a new thread/);
  assert.equal((await bare.call("POST", `/v1/threads/${bare.thread.id}/sessions`, { harness: "pi" })).status, 201, "pi opens as it always did");
});

test("any shared harness whose signIn uses the chatgpt login enforces the same ChatGPT login checks as Codex", async (t) => {
  const custom: HarnessDefinition = {
    label: "Partner", menu: { text: "New Partner", place: 9 }, activity: "herdr",
    signIn: { grants: [chatgptTokenGrant], held: true, login: "chatgpt" },
    session: { command: "partner", flags: [], oneTerminal: false, prompt: false },
    setup: { files: [] }, shared: true, install: { kind: "none" },
  };
  const bare = await withThread(t, { project: { ...project, logins: [] }, harnesses: { partner: custom } });
  observeRunning(bare, {});
  const soloRefused = await bare.call("POST", `/v1/threads/${bare.thread.id}/sessions`, { harness: "partner" });
  assert.equal(soloRefused.status, 409);
  assert.equal(soloRefused.body.code, "no-login");
  assert.match(soloRefused.body.error, /^a Partner session runs on the install's ChatGPT login/);

  const logins = loginStore(join(dir, randomUUID()));
  const shared = await testApi(t, { people, allowed: new Set(), whois: async () => callerOfAnswer(tailnet.alice), logins, harnesses: { partner: custom } });
  await logins.set(alice, { kind: "claude", token: "sk-ant-oat01-alice-made-up" });
  await logins.set(alice, { kind: "github", token: "ghp_aliceMadeUp", identity: { name: "Alice", email: "alice@example.com" } });
  await seedApi(shared, sharedProject);
  const started = await shared.call("POST", "/v1/threads", { project: "acme", title: "alice's work", claude: "fix it" });
  assert.equal(started.status, 201);
  const { pylonId } = started.body;
  shared.registry.threads.ingested(testObservation(node, { pylons: [runningPylon(pylonId, { liveHash: shared.registry.threads.pylon(pylonId)!.liveHash, bootedFrom: { image: image.id, checkpoint: null } })] }), []);
  const sharedRefused = await shared.call("POST", `/v1/threads/${started.body.id}/sessions`, { harness: "partner" });
  assert.equal(sharedRefused.status, 409);
  assert.equal(sharedRefused.body.code, "no-login");
  assert.match(sharedRefused.body.error, /^a Partner session runs on your own ChatGPT login, and you have none/);
});

test("thread detail lists the pylon's listening ports with the service and preview of each", async (t) => {
  const s = await withThread(t);
  const ports = async () => ((await s.call("GET", `/v1/threads/${s.thread.id}`)).body as ThreadDetail).ports;
  const web: ServiceFact = { name: "web", state: "ready", port: 5173, declared: true, wantsPreview: true };
  const api: ServiceFact = { name: "api", state: "ready", port: 8080, declared: true, wantsPreview: false };
  observeRunning(s, { services: [web, api], listening: [{ port: 3000 }, { port: 5173 }, { port: 8080 }] });
  s.registry.threads.allocatePreviews(s.thread.pylonId, ["web"], { first: 10200, last: 10299 });
  assert.deepEqual(await ports(), [
    { port: 3000, service: null, preview: null },
    { port: 5173, service: "web", preview: { pylon: s.thread.pylonId, service: "web", httpsPort: 10200, ready: false, failed: null, url: "https://rj-firebat.tail.ts.net:10200/", title: null, description: null } },
    { port: 8080, service: "api", preview: null },
  ]);
  observeRunning(s, { listening: null });
  assert.equal(await ports(), null, "ports the node could not read are unknown, not none");
  s.registry.threads.ingested({ ...s.registry.nodes.node(node)!.observation!, pylons: [stoppedPylon(s.thread.pylonId, { sessions: null })] }, []);
  assert.deepEqual(await ports(), [], "nothing listens in a stopped pylon");
});

test("linking a port goes through the node's probe, gives it an https port at once, and counts as human activity", async (t) => {
  const s = await withThread(t);
  s.registry.threads.recordActivity(s.thread.id, { human: 1 });
  s.woken.length = 0;
  const linked = await s.call("POST", `/v1/threads/${s.thread.id}/previews`, { port: 3000 });
  const preview = { pylon: s.thread.pylonId, service: "port-3000", httpsPort: 10200, ready: false, failed: null, url: "https://rj-firebat.tail.ts.net:10200/", title: null, description: null };
  assert.deepEqual(linked, { status: 200, body: preview });
  assert.deepEqual(s.commands, [[s.thread.pylonId, { kind: "link-port", port: 3000 }]]);
  assert.ok(s.registry.threads.thread(s.thread.id)!.lastHumanActivityAt > 1);
  assert.ok(s.woken.includes(node), "the loop publishes the new port at its next pass");
  assert.deepEqual(await s.call("POST", `/v1/threads/${s.thread.id}/previews`, { port: 3000 }), { status: 200, body: preview }, "linking again answers the same preview");
  observeRunning(s, { services: [], listening: [{ port: 3000 }] });
  assert.deepEqual(((await s.call("GET", `/v1/threads/${s.thread.id}`)).body as ThreadDetail).ports, [{ port: 3000, service: "port-3000", preview }], "the port has its preview before the node lists its service");
  observeRunning(s, { services: [{ name: "port-3000", state: "ready", port: 3000, declared: false, wantsPreview: true }], listening: [{ port: 3000 }] });
  assert.deepEqual(((await s.call("GET", `/v1/threads/${s.thread.id}`)).body as ThreadDetail).ports, [{ port: 3000, service: "port-3000", preview }]);

  // A port a declared service owns is previewed under that service.
  s.probeAnswers(async () => ({ kind: "link-port", service: "web" }));
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/previews`, { port: 5173 })).body.service, "web");
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/previews`, { port: 70000 })).status, 400);
  const commands = s.commands.length;
  const reserved = await s.call("POST", `/v1/threads/${s.thread.id}/previews`, { port: 22 });
  assert.equal(reserved.status, 400);
  assert.match(reserved.body.error, /is Nexus's own/);
  assert.equal(s.commands.length, commands, "a reserved port never reaches the probe");
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/previews`, { port: 3000, title: "App" })).status, 400, "a preview has no title");
});

test("a preview that finds no free port answers 503, and any other allocation fault 500", async (t) => {
  const s = await withThread(t);
  const allocate = s.registry.threads.allocatePreviews;
  s.registry.threads.allocatePreviews = (pylon, services) => allocate(pylon, services, { first: 10200, last: 10199 });
  const full = await s.call("POST", `/v1/threads/${s.thread.id}/previews`, { port: 3000 });
  assert.equal(full.status, 503);
  assert.match(full.body.error, /no https port is free for the preview of port-3000/);
  s.registry.threads.allocatePreviews = () => { throw new Error("database is locked"); };
  assert.deepEqual(await s.call("POST", `/v1/threads/${s.thread.id}/previews`, { port: 3000 }), { status: 500, body: { error: "database is locked", code: null, retryable: false } });
});

test("a node's probe that refuses the control plane answers 502", async (t) => {
  const s = await withThread(t);
  s.probeAnswers(async () => { throw Object.assign(new Error("rj-firebat refused this caller"), { code: "forbidden" }); });
  assert.deepEqual(await s.call("POST", `/v1/threads/${s.thread.id}/previews`, { port: 3000 }), { status: 502, body: { error: "rj-firebat refused this caller", code: "probe-forbidden", retryable: false } });
});

test("linking a port of a pylon that is not running, or of an archived or deleted thread, is refused with 409", async (t) => {
  const s = await withThread(t);
  s.probeAnswers(async () => { throw Object.assign(new Error("rj-firebat: pylon-x is stopped, not running"), { code: "not-running" }); });
  const paused = await s.call("POST", `/v1/threads/${s.thread.id}/previews`, { port: 3000 });
  assert.equal(paused.status, 409);
  assert.match(paused.body.error, /is not running yet. This request wakes it/);
  s.probeAnswers(async () => { throw Object.assign(new Error("rj-firebat: connect ECONNREFUSED"), { code: "unreachable" }); });
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/previews`, { port: 3000 })).status, 503);
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/archive`)).status, 200);
  s.commands.length = 0;
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/previews`, { port: 3000 })).status, 409);
  assert.equal((await s.call("DELETE", `/v1/threads/${s.thread.id}`)).status, 200);
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/previews`, { port: 3000 })).status, 409);
  assert.deepEqual(s.commands, [], "an archived or deleted thread's probe is never asked");
  assert.deepEqual(s.registry.threads.previews(s.thread.pylonId), []);
});

test("a command for a pylon its node lists running on the boot a settle sealed is refused with 409 and never reaches the probe, until another boot runs", async (t) => {
  const s = await withThread(t);
  observeRunning(s, {});
  s.registry.threads.sealBoot(s.thread.pylonId, defaultBootedAt);
  s.commands.length = 0;
  const sealed = await s.call("POST", `/v1/threads/${s.thread.id}/previews`, { port: 3000 });
  assert.equal(sealed.status, 409);
  assert.match(sealed.body.error, /is not running yet. This request wakes it/);
  assert.deepEqual(s.commands, [], "the sealed boot's probe is never asked");
  s.registry.threads.ingested(testObservation(node, { pylons: [runningPylon(s.thread.pylonId, { bootedAt: "2027-01-01T00:05:00Z", liveHash: s.registry.threads.pylon(s.thread.pylonId)!.liveHash })] }), []);
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/previews`, { port: 3000 })).status, 200);
  assert.equal(s.commands.length, 1);
});

test("unpublishing a linked port goes through the node's probe, drops its preview at once, counts as human activity, and is safe to repeat", async (t) => {
  const s = await withThread(t);
  const detail = async () => (await s.call("GET", `/v1/threads/${s.thread.id}`)).body as ThreadDetail;
  const linked = (await s.call("POST", `/v1/threads/${s.thread.id}/previews`, { port: 3000 })).body;
  // The node's last read still lists the port's service, as it does until its next read.
  observeRunning(s, { services: [{ name: "port-3000", state: "ready", port: 3000, declared: false, wantsPreview: true }], listening: [{ port: 3000 }] });
  s.registry.threads.recordActivity(s.thread.id, { human: 1 });
  s.woken.length = 0;
  s.commands.length = 0;
  assert.deepEqual(await s.call("DELETE", `/v1/threads/${s.thread.id}/previews/3000`, {}), { status: 204, body: null });
  assert.deepEqual(s.commands, [[s.thread.pylonId, { kind: "unlink-port", port: 3000 }]]);
  assert.deepEqual((await detail()).previews, []);
  assert.deepEqual((await detail()).ports, [{ port: 3000, service: "port-3000", preview: null }], "the port is listed again, without a preview");
  assert.ok(s.registry.threads.thread(s.thread.id)!.lastHumanActivityAt > 1);
  assert.ok(s.woken.includes(node), "the loop publishes the previews without it at its next pass");
  assert.deepEqual(await s.call("DELETE", `/v1/threads/${s.thread.id}/previews/3000`, {}), { status: 204, body: null }, "unpublishing again succeeds");
  assert.equal(s.commands.length, 2, "and asks the pylon again, which knows whether the port is linked");
  assert.deepEqual((await s.call("POST", `/v1/threads/${s.thread.id}/previews`, { port: 3000 })).body, linked, "the port can be published again, on the port it freed");

  // The pylon refuses a port a service's preview owns, and its reason, which names the service, is the whole error.
  s.registry.threads.allocatePreviews(s.thread.pylonId, ["web"], { first: 10200, last: 10299 });
  const reason = "Port 5173 is the preview of service web, not a linked port. Remove the preview from /home/user/workspace/repo/.nexus/services.yaml to unpublish it";
  s.probeAnswers(async () => ({ kind: "unlink-port", refused: reason }));
  assert.deepEqual(await s.call("DELETE", `/v1/threads/${s.thread.id}/previews/5173`, {}), { status: 422, body: { error: reason, code: null, retryable: false } });
  assert.deepEqual((await detail()).previews.map((p) => p.service), ["port-3000", "web"], "a refused unlink keeps every preview");

  s.commands.length = 0;
  for (const port of ["abc", "0", "70000", "22"]) assert.equal((await s.call("DELETE", `/v1/threads/${s.thread.id}/previews/${port}`, {})).status, 400, port);
  assert.deepEqual(s.commands, [], "a bad or reserved port never reaches the probe");
});

test("unpublishing a port of a pylon that is not running, or of an archived or deleted thread, is refused with 409", async (t) => {
  const s = await withThread(t);
  await s.call("POST", `/v1/threads/${s.thread.id}/previews`, { port: 3000 });
  s.probeAnswers(async () => { throw Object.assign(new Error("rj-firebat: pylon-x is stopped, not running"), { code: "not-running" }); });
  s.woken.length = 0;
  const paused = await s.call("DELETE", `/v1/threads/${s.thread.id}/previews/3000`, {});
  assert.equal(paused.status, 409);
  assert.match(paused.body.error, /is not running yet. This request wakes it/);
  assert.ok(s.woken.includes(node), "the request wakes the pylon");
  assert.deepEqual(s.registry.threads.previews(s.thread.pylonId).map((p) => p.service), ["port-3000"], "the preview stays until the pylon unlinks the port");
  s.probeAnswers(async () => { throw Object.assign(new Error("rj-firebat: connect ECONNREFUSED"), { code: "unreachable" }); });
  assert.equal((await s.call("DELETE", `/v1/threads/${s.thread.id}/previews/3000`, {})).status, 503);
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/archive`)).status, 200);
  s.commands.length = 0;
  assert.equal((await s.call("DELETE", `/v1/threads/${s.thread.id}/previews/3000`, {})).status, 409);
  assert.equal((await s.call("DELETE", `/v1/threads/${s.thread.id}`)).status, 200);
  assert.equal((await s.call("DELETE", `/v1/threads/${s.thread.id}/previews/3000`, {})).status, 409);
  assert.deepEqual(s.commands, [], "an archived or deleted thread's probe is never asked");
});

test("opening a session goes through the node's probe, defaults to Claude Code titled by its harness, and counts as human activity", async (t) => {
  const s = await withThread(t);
  s.registry.threads.recordActivity(s.thread.id, { human: 1 });
  s.woken.length = 0;
  assert.deepEqual(await s.call("POST", `/v1/threads/${s.thread.id}/sessions`, {}), { status: 201, body: { terminal: "t1", harness: "claude-code", title: "claude-code" } });
  assert.deepEqual(await s.call("POST", `/v1/threads/${s.thread.id}/sessions`, { harness: "pi", title: " plan " }), { status: 201, body: { terminal: "t1", harness: "pi", title: "plan" } });
  assert.deepEqual(s.commands, [
    [s.thread.pylonId, { kind: "open-session", harness: "claude-code", title: "claude-code" }],
    [s.thread.pylonId, { kind: "open-session", harness: "pi", title: "plan" }],
  ]);
  assert.ok(s.registry.threads.thread(s.thread.id)!.lastHumanActivityAt > 1);
  assert.ok(s.woken.includes(node));

  s.commands.length = 0;
  for (const body of [{ harness: "nosuchagent" }, { title: "" }, { title: "x".repeat(81) }, { resume: "bd2c2d6b" }]) {
    assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/sessions`, body)).status, 400, JSON.stringify(body));
  }
  assert.deepEqual(s.commands, [], "a bad request never reaches the probe");
  assert.deepEqual(await s.call("POST", `/v1/threads/${s.thread.id}/sessions`, { harness: "nope" }), { status: 400, body: { error: 'no harness is named "nope". The harnesses are claude-code, pi, codex, antigravity, shell', code: null, retryable: false } });
});

test("a session opens with a harness control.json added only in a pylon whose boot carried it", async (t) => {
  const nodeRepl: HarnessDefinition = { label: "Node REPL", menu: { text: "New Node REPL", place: 9 }, activity: "herdr", signIn: null, session: { command: "node", flags: [], oneTerminal: false, prompt: false }, setup: { files: [] }, shared: false, install: { kind: "none" } };
  const s = await withThread(t, { harnesses: { "node-repl": nodeRepl } });
  assert.deepEqual(s.registry.threads.pylon(s.thread.pylonId)!.boot.harnesses, { "node-repl": nodeRepl }, "the start's boot carries control.json's definitions");
  assert.deepEqual(await s.call("POST", `/v1/threads/${s.thread.id}/sessions`, { harness: "node-repl" }), { status: 201, body: { terminal: "t1", harness: "node-repl", title: "node-repl" } });
  assert.deepEqual(s.commands, [[s.thread.pylonId, { kind: "open-session", harness: "node-repl", title: "node-repl" }]]);
  assert.deepEqual((await s.call("POST", `/v1/threads/${s.thread.id}/sessions`, { harness: "nope" })).body, { error: 'no harness is named "nope". The harnesses are claude-code, pi, codex, antigravity, shell, node-repl', code: null, retryable: false });

  const before = await withThread(t);
  assert.equal(before.registry.threads.pylon(before.thread.pylonId)!.boot.harnesses, undefined, "with no harnesses in control.json the boot is as before");
  assert.deepEqual((await before.call("POST", `/v1/threads/${before.thread.id}/sessions`, { harness: "node-repl" })).body, { error: 'no harness is named "node-repl". The harnesses are claude-code, pi, codex, antigravity, shell', code: null, retryable: false });
  assert.deepEqual(before.commands, [], "a pylon without the definition is never asked");
});

test("a thread's files and changes are read from its checkout through its node's probe, and reading counts as human activity", async (t) => {
  const s = await withThread(t);
  const { repo, base } = await localCheckout(t, s);
  await writeFile(join(repo, "src", "app.ts"), "export const a = 2;\n");
  await writeFile(join(repo, "shot.png"), Buffer.from([0x89, 0x50, 0, 255]));
  s.registry.threads.recordActivity(s.thread.id, { human: 1 });
  s.woken.length = 0;
  const id = s.thread.id;

  const root = await s.call("GET", `/v1/threads/${id}/files`);
  assert.equal(root.status, 200);
  assert.deepEqual(root.body.entries.filter((e: { name: string }) => e.name !== ".git"), [{ name: "shot.png", kind: "file", size: 4 }, { name: "src", kind: "dir", size: null }]);
  assert.deepEqual((await s.call("GET", `/v1/threads/${id}/files?path=src`)).body, { path: "src", entries: [{ name: "app.ts", kind: "file", size: 20 }], truncated: false });

  const shot = await s.raw(`/v1/threads/${id}/files/content?path=shot.png`);
  assert.equal(shot.status, 200);
  assert.deepEqual(shot.body, Buffer.from([0x89, 0x50, 0, 255]));
  assert.equal(shot.headers["content-type"], "image/png");
  assert.equal(shot.headers["x-content-type-options"], "nosniff");
  assert.equal(shot.headers["content-security-policy"], "default-src 'none'; sandbox");
  assert.equal((await s.raw(`/v1/threads/${id}/files/content?path=src%2Fapp.ts`)).body.toString(), "export const a = 2;\n");

  assert.deepEqual(await s.call("GET", `/v1/threads/${id}/changes`), {
    status: 200,
    body: {
      base: { kind: "start", commit: base },
      files: [
        { path: "shot.png", oldPath: null, status: "added", additions: null, deletions: null },
        { path: "src/app.ts", oldPath: null, status: "modified", additions: 1, deletions: 1 },
      ],
      truncated: false,
    },
  });
  const diff = await s.call("GET", `/v1/threads/${id}/diff?base=head&path=src%2Fapp.ts`);
  assert.equal(diff.status, 200);
  assert.equal(diff.body.base.kind, "head");
  assert.match(diff.body.diff, /^diff --git a\/src\/app.ts b\/src\/app.ts\n[^]*-export const a = 1;\n\+export const a = 2;\n$/);

  assert.ok(s.streams.every(([pylon, argv]) => pylon === s.thread.pylonId && argv[0] === "python3"));
  assert.ok(s.registry.threads.thread(id)!.lastHumanActivityAt > 1);
  assert.ok(s.woken.includes(node));
});
const gifBytes = Buffer.from("GIF89a pixels");

test("a thread's checkout images are served while its pylon runs, sniffed, and the file at a base too", async (t) => {
  const s = await withThread(t);
  const { repo, run } = await localCheckout(t, s);
  observeRunning(s, {});
  await writeFile(join(repo, "shot.png"), pngBytes);
  await run("add", "shot.png");
  await run("commit", "-q", "-m", "shot");
  await writeFile(join(repo, "shot.png"), gifBytes);
  const active = s.registry.threads.thread(s.thread.id)!.lastHumanActivityAt;
  s.woken.length = 0;
  const image = (query: string) => s.raw(`/v1/threads/${s.thread.id}/image?${query}`);

  const now = await image("source=file&path=shot.png");
  assert.equal(now.status, 200);
  assert.deepEqual(now.body, gifBytes);
  assert.equal(now.headers["content-type"], "image/gif", "the bytes say what it is, not its name");
  assert.equal(now.headers["x-content-type-options"], "nosniff");
  assert.equal(now.headers["content-security-policy"], "default-src 'none'; sandbox");
  assert.equal(now.headers["cache-control"], "no-cache");
  const before = await image("source=file&path=shot.png&base=head");
  assert.deepEqual([before.status, before.headers["content-type"]], [200, "image/png"]);
  assert.deepEqual(before.body, pngBytes);
  assert.equal((await image("source=file&path=shot.png&base=start")).status, 404, "the file was added after the start");

  await writeFile(join(repo, "logo.svg"), "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
  await writeFile(join(repo, "fake.png"), "not a png");
  for (const path of ["logo.svg", "fake.png", "src/app.ts"]) assert.equal((await image(`source=file&path=${encodeURIComponent(path)}`)).status, 415, path);
  await writeFile(join(repo, "huge.png"), Buffer.concat([pngBytes, Buffer.alloc(10 << 20)]));
  assert.equal((await image("source=file&path=huge.png")).status, 413);
  assert.equal((await image("source=file&path=..%2Fsecret.png")).status, 400);
  for (const query of ["source=file", "source=disk&path=shot.png", "source=file&path=shot.png&base=yesterday", "source=harness&entry=1&message=0&part=0&sha256=x"]) {
    assert.equal((await image(query)).status, 400, query);
  }
  assert.equal(s.registry.threads.thread(s.thread.id)!.lastHumanActivityAt, active, "an image's load is not the person's activity");
  assert.deepEqual(s.woken, []);
});

test("an image is refused with a 409 while the pylon does not run, without waking it, and a caller who may not read files may not read images", async (t) => {
  const s = await withThread(t);
  await localCheckout(t, s);
  const active = s.registry.threads.thread(s.thread.id)!.lastHumanActivityAt;
  s.woken.length = 0;
  const route = `/v1/threads/${s.thread.id}/image?source=file&path=src%2Fapp.ts`;
  const paused = await s.call("GET", route);
  assert.equal(paused.status, 409);
  assert.match(paused.body.error, /is not running, and this request does not wake it/);
  assert.deepEqual(s.streams, [], "the probe is never asked");
  assert.deepEqual(s.woken, []);
  assert.equal(s.registry.threads.thread(s.thread.id)!.lastHumanActivityAt, active);

  s.callAs("nSTRANGER" as TailnetNodeId);
  assert.equal((await s.call("GET", `/v1/threads/${s.thread.id}/files/content?path=src%2Fapp.ts`)).status, 403);
  assert.equal((await s.call("GET", route)).status, 403);
  s.callAs(laptop);
  assert.equal((await s.call("GET", "/v1/threads/th-nope/files/content?path=src%2Fapp.ts")).status, 404);
  assert.equal((await s.call("GET", "/v1/threads/th-nope/image?source=file&path=src%2Fapp.ts")).status, 404);
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/archive`)).status, 200);
  s.woken.length = 0;
  assert.equal((await s.call("GET", route)).status, 409);
  assert.deepEqual(s.woken, []);
});

test("a harness conversation's image part is served by its hash, and a part that changed is gone", async (t) => {
  const s = await withThread(t);
  const data = pngBytes.toString("base64");
  const transcript = s.fake.transcript(s.thread.id);
  transcript.messages.push({ role: "toolResult", toolCallId: "c1", toolName: "screenshot", content: [{ type: "text", text: "taken" }, { type: "image", data, mimeType: "image/png" }], isError: false, timestamp: 0 });
  s.fake.commit(s.thread.id);
  const entry = transcript.messages.length;
  const sha256 = createHash("sha256").update(data).digest("hex");
  s.woken.length = 0;
  const shot = await s.raw(`/v1/threads/${s.thread.id}/image?source=harness&entry=${entry}&message=0&part=1&sha256=${sha256}`);
  assert.equal(shot.status, 200);
  assert.deepEqual(shot.body, pngBytes);
  assert.equal(shot.headers["content-type"], "image/png");
  assert.equal(shot.headers["cache-control"], "private, max-age=31536000, immutable");
  assert.equal(shot.headers["x-content-type-options"], "nosniff");
  assert.equal((await s.raw(`/v1/threads/${s.thread.id}/image?source=harness&entry=${entry}&message=0&part=1&sha256=${"0".repeat(64)}`)).status, 404);
  assert.equal((await s.raw(`/v1/threads/${s.thread.id}/image?source=harness&entry=${entry}&message=0&part=0&sha256=${sha256}`)).status, 404, "a text part is no image");

  const big = Buffer.concat([pngBytes, Buffer.alloc(10 << 20)]).toString("base64");
  transcript.messages.push({ role: "user", content: [{ type: "image", data: big, mimeType: "image/png" }], timestamp: 0 });
  s.fake.commit(s.thread.id);
  const bigSha = createHash("sha256").update(big).digest("hex");
  assert.equal((await s.raw(`/v1/threads/${s.thread.id}/image?source=harness&entry=${transcript.messages.length}&message=0&part=0&sha256=${bigSha}`)).status, 413);
  transcript.messages.push({ role: "user", content: [{ type: "image", data: Buffer.from("<svg/>").toString("base64"), mimeType: "image/svg+xml" }], timestamp: 0 });
  s.fake.commit(s.thread.id);
  const svgSha = createHash("sha256").update(Buffer.from("<svg/>").toString("base64")).digest("hex");
  assert.equal((await s.raw(`/v1/threads/${s.thread.id}/image?source=harness&entry=${transcript.messages.length}&message=0&part=0&sha256=${svgSha}`)).status, 415);
  assert.deepEqual(s.woken, [], "a harness image needs no pylon");
});

test("a scratch thread's changes and diff are against the empty tree, before its first commit and after", async (t) => {
  const s = await withThread(t);
  const scratch = await tempDir("nexus-api-scratch-", t);
  const repo = join(scratch, "repo");
  await git("sh", ["-c", repoInitCommand({ kind: "empty", branch: "main" }, repo)]);
  const run = (...args: string[]) => git("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  s.probePipes(async (argv) => processStream(argv[0]!, argv.slice(1).map((arg) => arg === checkoutDir ? repo : arg), () => {}));
  const id = s.thread.id;
  const added = (path: string, additions: number) => ({ path, oldPath: null, status: "added", additions, deletions: 0 });
  await mkdir(join(repo, "src"));
  await writeFile(join(repo, "README.md"), "# sketch\n");
  await writeFile(join(repo, "src", "main.go"), "package main\n");

  for (const kind of ["start", "head"]) {
    assert.deepEqual(await s.call("GET", `/v1/threads/${id}/changes?base=${kind}`), {
      status: 200,
      body: { base: { kind, commit: null }, files: [added("README.md", 1), added("src/main.go", 1)], truncated: false },
    }, kind);
  }
  const diff = await s.call("GET", `/v1/threads/${id}/diff?path=README.md`);
  assert.equal(diff.status, 200);
  assert.deepEqual(diff.body.base, { kind: "start", commit: null });
  assert.match(diff.body.diff, /^diff --git a\/README.md b\/README.md\nnew file mode 100644\n[^]*--- \/dev\/null\n\+\+\+ b\/README.md\n@@ -0,0 \+1 @@\n\+# sketch\n$/);

  await run("add", "-A");
  await run("commit", "-q", "-m", "first");
  const head = (await run("rev-parse", "HEAD")).stdout.trim();
  await writeFile(join(repo, "README.md"), "# sketch\nmore\n");
  await writeFile(join(repo, "notes.txt"), "later\n");
  assert.deepEqual(await s.call("GET", `/v1/threads/${id}/changes`), {
    status: 200,
    body: { base: { kind: "start", commit: null }, files: [added("README.md", 2), added("notes.txt", 1), added("src/main.go", 1)], truncated: false },
  }, "the agent's commit is a change since the start too");
  assert.deepEqual(await s.call("GET", `/v1/threads/${id}/changes?base=head`), {
    status: 200,
    body: { base: { kind: "head", commit: head }, files: [{ path: "README.md", oldPath: null, status: "modified", additions: 1, deletions: 0 }, added("notes.txt", 1)], truncated: false },
  });
});

test("a checkout read the pylon refuses answers its status, and a bad request never reaches the probe", async (t) => {
  const s = await withThread(t);
  const { run } = await localCheckout(t, s);
  const id = s.thread.id;
  const refusal = async (path: string, status: number, message: RegExp) => {
    const reply = await s.call("GET", path);
    assert.equal(reply.status, status, path);
    assert.match(reply.body.error, message, path);
  };
  await refusal(`/v1/threads/${id}/files?path=nope`, 404, /nope does not exist/);
  await refusal(`/v1/threads/${id}/files/content?path=src`, 400, /src is not a file/);
  await refusal(`/v1/threads/${id}/files?path=..%2F..`, 400, /outside the checkout/);
  await run("update-ref", "-d", "refs/nexus/base");
  await refusal(`/v1/threads/${id}/changes`, 422, /no refs\/nexus\/base/);
  assert.equal((await s.call("GET", `/v1/threads/${id}/changes?base=head`)).status, 200);

  s.streams.length = 0;
  for (const path of [`/v1/threads/${id}/changes?base=main`, `/v1/threads/${id}/diff?base=tip`, `/v1/threads/${id}/files/content`, `/v1/threads/${id}/files/content?path=`, `/v1/threads/${id}/files?path=a%00b`, `/v1/threads/${id}/diff?${Array(100).fill(`path=${"p".repeat(154)}`).join("&")}`, `/v1/threads/${id}/files?path=${"%C3%A9".repeat(2000)}`]) {
    assert.equal((await s.call("GET", path)).status, 400, path);
  }
  assert.deepEqual(s.streams, [], "a bad request never reaches the probe");
});

test("reading the checkout of a pylon that is not running wakes it and is refused with 409, and an archived thread's probe is never asked", async (t) => {
  const s = await withThread(t);
  s.probePipes(async () => { throw Object.assign(new Error("rj-firebat: pylon-x is stopped, not running"), { code: "not-running" }); });
  s.woken.length = 0;
  const paused = await s.call("GET", `/v1/threads/${s.thread.id}/changes`);
  assert.equal(paused.status, 409);
  assert.match(paused.body.error, /is not running yet. This request wakes it/);
  assert.ok(s.woken.includes(node));
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/archive`)).status, 200);
  s.streams.length = 0;
  assert.equal((await s.call("GET", `/v1/threads/${s.thread.id}/files`)).status, 409);
  assert.deepEqual(s.streams, []);
});

test("a checkout read whose thread is deleted while it runs answers the delete, not the node's failure", async (t) => {
  const s = await withThread(t);
  s.probePipes(async () => {
    assert.equal((await s.call("DELETE", `/v1/threads/${s.thread.id}`)).status, 200);
    throw new Error(`rj-firebat: ${s.thread.pylonId} is not running`);
  });
  const read = await s.call("GET", `/v1/threads/${s.thread.id}/changes`);
  assert.equal(read.status, 409);
  assert.match(read.body.error, /is deleted/);
});

test("closing a session goes through the node's probe, and a terminal that is not live, such as one from before a wake, is a 404", async (t) => {
  const s = await withThread(t);
  assert.deepEqual(await s.call("DELETE", `/v1/threads/${s.thread.id}/sessions/${encodeURIComponent("t1")}`, {}), { status: 204, body: null });
  assert.deepEqual(s.commands, [[s.thread.pylonId, { kind: "close-session", terminal: "t1" }]]);
  s.probeAnswers(async () => ({ kind: "close-session", outcome: "not-open" }));
  const stale = await s.call("DELETE", `/v1/threads/${s.thread.id}/sessions/${encodeURIComponent("t1")}`, {});
  assert.equal(stale.status, 404);
  assert.match(stale.body.error, /no session is open in terminal t1 .* A wake may have moved it/);
});

test("a session has no focus route: the terminal tab attaches to one session at a time", async (t) => {
  const s = await withThread(t);
  const focus = await s.call("POST", `/v1/threads/${s.thread.id}/sessions/t3/focus`, {});
  assert.equal(focus.status, 404);
  assert.deepEqual(s.commands, [], "nothing reached the probe");
});

test("closing a listed session names it, and a terminal that runs another session now is a 404 that leaves it open", async (t) => {
  const s = await withThread(t);
  s.registry.threads.apply({ record: "sessions", pylonId: s.thread.pylonId, sessions: [
    { id: "t1", state: "running", terminal: "t1", harness: "claude-code", harnessSessionId: "s1", title: "review", status: "idle", message: null },
  ] });
  s.probeAnswers(async () => ({ kind: "close-session", outcome: "moved" }));
  const moved = await s.call("DELETE", `/v1/threads/${s.thread.id}/sessions/${encodeURIComponent("t1")}`, {});
  assert.deepEqual(s.commands, [[s.thread.pylonId, { kind: "close-session", terminal: "t1", session: { harness: "claude-code", harnessSessionId: "s1", title: "review" } }]]);
  assert.equal(moved.status, 404);
  assert.match(moved.body.error, /terminal t1 of pylon \S+ runs another session now, so it was left open. A wake moved session t1 to another terminal/);
});

/** Records the thread's pylon stopped with these sessions, as the loop would from the node's observation. */
function observeStopped(s: Awaited<ReturnType<typeof withThread>>, sessions: readonly PausedSession[]) {
  s.registry.threads.apply({ record: "node", node, state: "online", capacity: testCapacity() });
  const stopped = stoppedPylon(s.thread.pylonId, { sessions });
  s.registry.threads.ingested(testObservation(node, { pylons: [stopped] }),
    ingest({ type: "pylon", pylon: stopped }, node, new Map([[s.thread.pylonId, "absent"]]), Date.now()));
}

const pausedReview: PausedSession = { id: "t1", terminal: "t1", harness: "claude-code", harnessSessionId: "s1", title: "review" };

test("an idle-paused or archived thread lists the sessions its wake brings back, as paused", async (t) => {
  const s = await withThread(t);
  s.registry.threads.apply({ record: "sessions", pylonId: s.thread.pylonId, sessions: [{ ...pausedReview, terminal: "t1", state: "running", status: "working", message: null }] });
  observeStopped(s, [pausedReview]);
  const sessions = async () => ((await s.call("GET", `/v1/threads/${s.thread.id}`)).body as ThreadDetail).sessions;
  const paused = [{ pylon: s.thread.pylonId, ...pausedReview, state: "paused", status: "working", message: null }];
  assert.deepEqual(await sessions(), paused);
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/archive`)).status, 200);
  assert.deepEqual(await sessions(), paused);
});

test("closing a paused session is refused with 409 without asking the probe or waking the pylon", async (t) => {
  const s = await withThread(t);
  observeStopped(s, [pausedReview]);
  // Timestamps only move forward, so this is the thread's start.
  const human = s.registry.threads.thread(s.thread.id)!.lastHumanActivityAt;
  s.woken.length = 0;
  const idle = await s.call("DELETE", `/v1/threads/${s.thread.id}/sessions/${encodeURIComponent("t1")}`, {});
  assert.equal(idle.status, 409);
  assert.match(idle.body.error, /session t1 is paused with its pylon and resumes when its pylon wakes. Close it once it runs/);
  assert.deepEqual(s.woken, []);
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/archive`)).status, 200);
  s.woken.length = 0;
  const archived = await s.call("DELETE", `/v1/threads/${s.thread.id}/sessions/${encodeURIComponent("t1")}`, {});
  assert.equal(archived.status, 409);
  assert.match(archived.body.error, /resumes when `nexus unarchive .*` wakes its pylon/);
  assert.deepEqual(s.commands, []);
  assert.deepEqual(s.woken, []);
  assert.equal(s.registry.threads.thread(s.thread.id)!.lastHumanActivityAt, human, "a refused close is not activity");
});

test("closing a failed session in no terminal drops it from the pylon, by its ID", async (t) => {
  const s = await withThread(t);
  const id = "failed-0123456789ab";
  s.registry.threads.apply({ record: "sessions", pylonId: s.thread.pylonId, sessions: [
    { id, state: "failed", terminal: null, harness: "pi", harnessSessionId: null, title: "plan", status: null, message: "pi exited 1" },
  ] });
  assert.deepEqual(await s.call("DELETE", `/v1/threads/${s.thread.id}/sessions/${id}`, {}), { status: 204, body: null });
  assert.deepEqual(s.commands, [[s.thread.pylonId, { kind: "drop-failed-session", id }]]);
  s.probeAnswers(async () => ({ kind: "drop-failed-session", dropped: false }));
  assert.equal((await s.call("DELETE", `/v1/threads/${s.thread.id}/sessions/${id}`, {})).status, 404);
});

test("a session of a pylon that is not running, or of an archived or deleted thread, is refused with 409", async (t) => {
  const s = await withThread(t);
  s.probeAnswers(async () => { throw Object.assign(new Error("rj-firebat: pylon-x is stopped, not running"), { code: "not-running" }); });
  s.woken.length = 0;
  const paused = await s.call("POST", `/v1/threads/${s.thread.id}/sessions`, { harness: "claude-code" });
  assert.equal(paused.status, 409);
  assert.match(paused.body.error, /is not running yet. This request wakes it/);
  assert.ok(s.woken.includes(node), "the request wakes the pylon");
  assert.equal((await s.call("DELETE", `/v1/threads/${s.thread.id}/sessions/t1`, {})).status, 409);
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/archive`)).status, 200);
  s.commands.length = 0;
  const archived = await s.call("POST", `/v1/threads/${s.thread.id}/sessions`, {});
  assert.equal(archived.status, 409);
  assert.match(archived.body.error, /is archived, so its pylon stays paused/);
  assert.equal((await s.call("DELETE", `/v1/threads/${s.thread.id}/sessions/t1`, {})).status, 409);
  assert.equal((await s.call("DELETE", `/v1/threads/${s.thread.id}`)).status, 200);
  assert.equal((await s.call("POST", `/v1/threads/${s.thread.id}/sessions`, {})).status, 409);
  assert.deepEqual(s.commands, [], "an archived or deleted thread's probe is never asked");
});
