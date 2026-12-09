import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ModelsError } from "@earendil-works/pi-ai/models";
import { aliceLogin as alice, callerOfAnswer, dir, image, node, observeRunning, project, sharedProject, testApi, withThread, seedApi } from "../../test-support/api-kit.ts";
import { runningPylon, testObservation } from "../../test-support/kit.ts";
import { tailnet } from "../../test-support/people.ts";
import { peopleOf } from "../people.ts";
import { loginStore } from "../logins.ts";
import { chatgptTokenGrant } from "../../protocol/secret-grants.ts";
import type { HarnessDefinition } from "../../protocol/harnesses.ts";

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
  assert.match(pi.body.error, /^pi is off on a shared install/);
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
