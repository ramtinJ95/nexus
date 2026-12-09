import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { ModelsError } from "@earendil-works/pi-ai/models";
import type { Credential } from "@earendil-works/pi-ai";
import { loginStore, ownCaps } from "./logins.ts";
import { Refusal } from "./refusal.ts";
import type { Person } from "../foundation/ids.ts";

const alice = "alice@example.com" as Person;
const bob = "bob@example.com" as Person;
/** A made-up ChatGPT credential as pi-ai stores one. */
const chatgpt = (access: string): Credential => ({ type: "oauth", access, refresh: `${access}-refresh`, expires: Date.now() + 3_600_000, clientId: "app_madeUp", scopes: ["chatgpt.tokens.use.direct"] });
/** pi-ai's error for a refresh the token endpoint answered with `status`. */
const refreshFailed = (status: number) => new ModelsError("oauth", "OAuth refresh failed for openai", { cause: new Error(`OpenAI OAuth token request failed (${status}): {"error":"invalid_grant","refresh_token":"made-up-echo"}`) });
/** A promise and the function that settles it, for a step a test holds open. */
function held<T = void>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => { release = resolve; });
  return { promise, release };
}
const aliceFile = "alice%40example.com.json";

async function store(t: { after(fn: () => Promise<void>): void }) {
  const dir = join(tmpdir(), `nexus-logins-${randomUUID()}`);
  t.after(() => rm(dir, { recursive: true, force: true }));
  let fail: "none" | "write" | "rename" = "none";
  const logins = loginStore(dir, {
    async writeFile(path, data, options) {
      if (fail !== "write") return writeFile(path, data, options);
      // Half the file, as a full disk leaves it, then the error.
      await writeFile(path, String(data).slice(0, 20), options);
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    },
    async rename(from, to) {
      if (fail === "rename") throw Object.assign(new Error("input/output error"), { code: "EIO" });
      return rename(from, to);
    },
  });
  return { dir, logins, failing(how: typeof fail) { fail = how; } };
}

test("two logins set at once both land", async (t) => {
  const { logins } = await store(t);
  await Promise.all([logins.set(alice, { kind: "claude", token: "made-up-claude" }), logins.set(alice, { kind: "github", token: "madeUpGithub", identity: { name: "Alice", email: "alice@example.com" } })]);
  assert.deepEqual(await logins.kinds(alice), { claude: true, github: true, chatgpt: false });
});

for (const how of ["write", "rename"] as const) {
  test(`a ${how} that fails after the temporary file exists leaves no copy of the token, keeps the stored one, and the next write lands`, async (t) => {
    const { dir, logins, failing } = await store(t);
    await logins.set(alice, { kind: "claude", token: "made-up-old" });
    failing(how);
    await assert.rejects(logins.set(alice, { kind: "claude", token: "made-up-new-token" }));
    assert.deepEqual(await readdir(dir), [aliceFile], "no temporary file is left");
    assert.deepEqual(JSON.parse(await readFile(join(dir, aliceFile), "utf8")), { claude: "made-up-old" }, "the stored token survives");
    failing("none");
    await logins.set(alice, { kind: "claude", token: "made-up-retried" });
    assert.deepEqual(JSON.parse(await readFile(join(dir, aliceFile), "utf8")), { claude: "made-up-retried" }, "a retry for the same person lands");
    assert.deepEqual(await readdir(dir), [aliceFile]);
  });
}

test("the control plane reads back a person's own tokens and the git identity of their GitHub login, which goes with that login", async (t) => {
  const { logins } = await store(t);
  const identity = { name: "Alice", email: "1+alice@users.noreply.github.com" };
  const nothing = { hosts: [], secrets: [] };
  assert.deepEqual(await logins.owned(alice), nothing, "nothing is set");
  await logins.set(alice, { kind: "claude", token: "made-up-claude" });
  await logins.set(alice, { kind: "github", token: "madeUpGithub", identity });
  assert.deepEqual(await logins.owned(alice), { claude: "made-up-claude", github: { token: "madeUpGithub", identity }, ...nothing });
  await logins.remove(alice, "github");
  assert.deepEqual(await logins.owned(alice), { claude: "made-up-claude", ...nothing }, "removing GitHub removes its identity too");
});

test("a person's own hosts and secrets are kept beside their logins, and the file goes once all of it is removed", async (t) => {
  const { dir, logins } = await store(t);
  await logins.addHost(alice, "mcp.alice.example");
  await logins.addHost(alice, "mcp.alice.example");
  await logins.setSecret(alice, { name: "MCP_TOKEN", hosts: ["mcp.alice.example"], value: "made-up-old" });
  await logins.setSecret(alice, { name: "MCP_TOKEN", hosts: ["mcp.alice.example", "tools.alice.example"], value: "made-up-new" });
  assert.deepEqual(await logins.own(alice), { hosts: ["mcp.alice.example"], secrets: [{ name: "MCP_TOKEN", hosts: ["mcp.alice.example", "tools.alice.example"] }] }, "adding a host twice keeps one, and a set takes the place of the secret of its name");
  assert.deepEqual((await logins.owned(alice)).secrets, [{ name: "MCP_TOKEN", hosts: ["mcp.alice.example", "tools.alice.example"], value: "made-up-new" }]);
  await logins.removeHost(alice, "absent.example.com");
  await logins.removeSecret(alice, "ABSENT");
  assert.deepEqual((await logins.own(alice)).hosts, ["mcp.alice.example"], "removing what is absent changes nothing");
  await logins.removeHost(alice, "mcp.alice.example");
  await logins.removeSecret(alice, "MCP_TOKEN");
  assert.deepEqual(await readdir(dir), [], "a person who has nothing left has no file");
});

test("a person's caps hold however many adds come at once", async (t) => {
  const { logins } = await store(t);
  const hosts = Array.from({ length: ownCaps.hosts + 4 }, (_, i) => `h${i}.example.com`);
  const added = await Promise.allSettled(hosts.map((host) => logins.addHost(alice, host)));
  assert.equal(added.filter((r) => r.status === "fulfilled").length, ownCaps.hosts);
  assert.equal((await logins.own(alice)).hosts.length, ownCaps.hosts);
  assert.ok(added.every((r) => r.status === "fulfilled" || (r.reason instanceof Refusal && r.reason.kind === "conflict")), "each add past the cap is refused as a conflict");
  await logins.addHost(alice, "h0.example.com");

  const names = Array.from({ length: ownCaps.secrets + 4 }, (_, i) => `TOKEN_${i}`);
  const set = await Promise.allSettled(names.map((name) => logins.setSecret(alice, { name, hosts: ["api.example.com"], value: "made-up" })));
  assert.equal(set.filter((r) => r.status === "fulfilled").length, ownCaps.secrets);
  assert.equal((await logins.own(alice)).secrets.length, ownCaps.secrets);
  await logins.setSecret(alice, { name: "TOKEN_0", hosts: ["api.example.com"], value: "made-up-again" });
  assert.equal((await logins.owned(alice)).secrets.find((s) => s.name === "TOKEN_0")?.value, "made-up-again", "a person at the cap still replaces a secret they have");
});

test("every write syncs the new file before it replaces the old one, and the directory after, so a crash cannot bring back a rotated refresh token", async (t) => {
  const dir = join(tmpdir(), `nexus-logins-${randomUUID()}`);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const steps: string[] = [];
  const logins = loginStore(dir, {
    async sync(path) { steps.push(path === dir ? "sync directory" : path.endsWith(".partial") ? "sync new file" : `sync ${path}`); },
    async rename(from, to) { steps.push("rename"); return rename(from, to); },
  });
  await logins.signedIn(alice, async () => chatgpt("made-up-access-1"));
  assert.deepEqual(steps, ["sync new file", "rename", "sync directory"], "a sign-in's write is on disk before it resolves");
  steps.length = 0;
  await logins.chatgpt(alice).modify("openai", async () => chatgpt("made-up-access-2"));
  assert.deepEqual(steps, ["sync new file", "rename", "sync directory"], "a refresh's write too");
  assert.equal((await logins.owned(alice)).chatgpt, "made-up-access-2");
});

test("a refresh, a sign-in and a logout of one person's ChatGPT login run one at a time, and another person's do not wait", async (t) => {
  const { logins } = await store(t);
  await logins.signedIn(alice, async () => chatgpt("made-up-first"));
  const order: string[] = [];
  const exchange = held<Credential>();
  const signIn = logins.signedIn(alice, async () => { order.push("sign-in starts"); const c = await exchange.promise; order.push("sign-in ends"); return c; });
  const refreshing = held();
  const refresh = logins.chatgpt(alice).modify("openai", async (current) => {
    order.push(`refresh starts on ${current?.type === "oauth" ? current.access : "nothing"}`);
    await refreshing.promise;
    order.push("refresh ends");
    return chatgpt("made-up-refreshed");
  });
  const second = logins.chatgpt(alice).modify("openai", async (current) => { order.push(`second refresh on ${current?.type === "oauth" ? current.access : "nothing"}`); return undefined; });
  const logout = logins.remove(alice, "chatgpt").then(() => { order.push("logout"); });
  await logins.signedIn(bob, async () => chatgpt("made-up-bob"));
  assert.equal((await logins.owned(bob)).chatgpt, "made-up-bob", "bob's sign-in lands while alice's waits on OpenAI");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ["sign-in starts"], "nothing else of alice's runs while her sign-in waits");
  exchange.release(chatgpt("made-up-signed-in"));
  await signIn;
  while (order.length < 3) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([...order], ["sign-in starts", "sign-in ends", "refresh starts on made-up-signed-in"], "the refresh starts on the sign-in's credential, after it is stored");
  refreshing.release();
  await Promise.all([refresh, second, logout]);
  assert.deepEqual(order.slice(3), ["refresh ends", "second refresh on made-up-refreshed", "logout"]);
  assert.deepEqual(await logins.kinds(alice), { claude: false, github: false, chatgpt: false });
});

test("a refresh OpenAI refuses for good marks the login broken, which serves no token until the next sign-in, and a passing failure does not", async (t) => {
  const { logins, dir } = await store(t);
  await logins.signedIn(alice, async () => chatgpt("made-up-access"));
  const deviceId = await logins.chatgptDevice(alice);
  await assert.rejects(logins.chatgpt(alice).modify("openai", async () => { throw refreshFailed(503); }));
  assert.deepEqual(await logins.broken(alice), {}, "a 503 may pass, so the login is not broken");
  assert.equal((await logins.owned(alice)).chatgpt, "made-up-access");
  await assert.rejects(logins.chatgpt(alice).modify("openai", async () => { throw refreshFailed(400); }));
  const { chatgpt: broken } = await logins.broken(alice);
  assert.equal(broken?.why, "OpenAI refused to refresh it with 400");
  assert.ok(!JSON.stringify(await readFile(join(dir, aliceFile), "utf8")).includes("invalid_grant"), "the reason never quotes OpenAI's answer");
  assert.equal((await logins.owned(alice)).chatgpt, undefined, "a broken login hands no token");
  assert.equal(await logins.chatgpt(alice).read("openai"), undefined, "and pi-ai reads none, so it tries no refresh");
  assert.deepEqual(await logins.kinds(alice), { claude: false, github: false, chatgpt: true }, "it is still set, so nexus logins says it is broken");
  await logins.signedIn(alice, async () => chatgpt("made-up-again"));
  assert.deepEqual(await logins.broken(alice), {}, "a sign-in ends it");
  assert.equal((await logins.owned(alice)).chatgpt, "made-up-again");
  assert.equal(await logins.chatgptDevice(alice), deviceId, "every sign-in of a person sends the same device ID");
});

test("each person's ChatGPT sign-ins send a device ID of their own, which a logout keeps", async (t) => {
  const { logins } = await store(t);
  const [a, b] = [await logins.chatgptDevice(alice), await logins.chatgptDevice(bob)];
  assert.match(a, /^[0-9a-f-]{36}$/);
  assert.notEqual(a, b);
  await logins.signedIn(alice, async () => chatgpt("made-up"));
  await logins.remove(alice, "chatgpt");
  assert.equal(await logins.chatgptDevice(alice), a);
  assert.equal((await logins.owned(alice)).chatgpt, undefined);
});
