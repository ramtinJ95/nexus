import { test } from "node:test";
import assert from "node:assert/strict";
import { tokenHandoff } from "./chatgpt-token.ts";
import { chatgptCodexTokenGrant, chatgptTokenGrant } from "../protocol/secret-grants.ts";
import type { NodeName } from "../foundation/ids.ts";

const token = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJoYXJuZXNzIn0.c2ln";

/** Probes that record each value put to them, and fail while their node is in `down`. */
function probes(...nodes: string[]) {
  const put: [string, string, string][] = [];
  const down = new Set<string>();
  return {
    put, down,
    clients: nodes.map((node) => ({
      node: node as NodeName,
      async putSecret(name: string, value: string) {
        if (down.has(node)) throw new Error(`${node}: connect ECONNREFUSED 100.64.0.2:7480`);
        put.push([node, name, value]);
      },
    })),
  };
}

test("every poll puts the current token to every probe, so a probe that missed one gets the next", async () => {
  const p = probes("rj-firebat", "infra-testbench");
  let current = token;
  const handoff = tokenHandoff({ grant: chatgptTokenGrant, probes: () => p.clients, token: async () => current, log: () => {} });
  await handoff.poll();
  current = `${token}-refreshed`;
  await handoff.poll();
  assert.deepEqual(p.put, [
    ["rj-firebat", "NEXUS_CHATGPT_TOKEN", token], ["infra-testbench", "NEXUS_CHATGPT_TOKEN", token],
    ["rj-firebat", "NEXUS_CHATGPT_TOKEN", `${token}-refreshed`], ["infra-testbench", "NEXUS_CHATGPT_TOKEN", `${token}-refreshed`],
  ]);
});

test("a node that joins after the handoff starts gets the token at the next poll", async () => {
  const p = probes("rj-firebat", "infra-2");
  const following = p.clients.slice(0, 1);
  const handoff = tokenHandoff({ grant: chatgptTokenGrant, probes: () => following, token: async () => token, log: () => {} });
  await handoff.poll();
  following.push(p.clients[1]!);
  await handoff.poll();
  assert.deepEqual(p.put.map(([node]) => node), ["rj-firebat", "rj-firebat", "infra-2"]);
});

test("without a ChatGPT login the handoff puts nothing", async () => {
  const p = probes("rj-firebat");
  const logged: string[] = [];
  await tokenHandoff({ grant: chatgptTokenGrant, probes: () => p.clients, token: async () => undefined, log: (line) => logged.push(line) }).poll();
  assert.deepEqual(p.put, []);
  assert.deepEqual(logged, []);
});

test("a probe that fails is logged by node and the others still get the token, and no log line carries it", async () => {
  const p = probes("rj-firebat", "infra-testbench");
  p.down.add("rj-firebat");
  const logged: string[] = [];
  const handoff = tokenHandoff({ grant: chatgptTokenGrant, probes: () => p.clients, token: async () => token, log: (line) => logged.push(line) });
  await handoff.poll();
  assert.deepEqual(p.put, [["infra-testbench", "NEXUS_CHATGPT_TOKEN", token]]);
  assert.deepEqual(logged, ["handing NEXUS_CHATGPT_TOKEN to rj-firebat failed: rj-firebat: connect ECONNREFUSED 100.64.0.2:7480"]);

  await tokenHandoff({ grant: chatgptTokenGrant, probes: () => p.clients, token: () => Promise.reject(new Error("OAuth refresh failed for openai")), log: (line) => logged.push(line) }).poll();
  assert.equal(logged.at(-1), "the token of NEXUS_CHATGPT_TOKEN could not be read: OAuth refresh failed for openai");
  assert.ok(logged.every((line) => !line.includes(token)));
});

test("a poll while one runs joins it instead of reading the token twice", async () => {
  const p = probes("rj-firebat");
  let reads = 0;
  const gate = Promise.withResolvers<void>();
  const handoff = tokenHandoff({ grant: chatgptTokenGrant, probes: () => p.clients, token: async () => { reads++; await gate.promise; return token; }, log: () => {} });
  const first = handoff.poll();
  const second = handoff.poll();
  gate.resolve();
  await Promise.all([first, second, handoff.close()]);
  assert.equal(reads, 1);
  assert.deepEqual(p.put, [["rj-firebat", "NEXUS_CHATGPT_TOKEN", token]]);
});

test("a probe that takes the token and has not got it, as one that just started, gets it at once", async () => {
  const p = probes("rj-firebat", "infra-testbench");
  const handoff = tokenHandoff({ grant: chatgptTokenGrant, probes: () => p.clients, token: async () => token, log: () => {} });
  const seen = (node: string, holds: readonly string[], takes: readonly string[] = []) => ({ node: node as NodeName, grants: { secrets: holds, gitSsh: false }, heldSecrets: takes });
  handoff.observed(seen("rj-firebat", ["GH_TOKEN", "NEXUS_CHATGPT_TOKEN"], ["NEXUS_CHATGPT_TOKEN"]));
  handoff.observed(seen("rj-firebat", [], []));
  handoff.observed(seen("rj-firebat", []));
  await handoff.close();
  assert.deepEqual(p.put, [], "a probe that has it, or takes none, sets nothing off");

  handoff.observed(seen("infra-testbench", ["GH_TOKEN"], ["NEXUS_CHATGPT_TOKEN"]));
  await handoff.close();
  assert.deepEqual(p.put, [["rj-firebat", "NEXUS_CHATGPT_TOKEN", token], ["infra-testbench", "NEXUS_CHATGPT_TOKEN", token]]);
});

test("a probe that shows up without the token while a poll runs gets it from one more poll", async () => {
  const p = probes("rj-firebat", "infra-testbench");
  p.down.add("rj-firebat");
  const slow = Promise.withResolvers<void>();
  const putting = Promise.withResolvers<void>();
  const clients = p.clients.map((c) => c.node === "infra-testbench" ? { ...c, putSecret: async (name: string, value: string) => { putting.resolve(); await slow.promise; return c.putSecret(name, value); } } : c);
  const handoff = tokenHandoff({ grant: chatgptTokenGrant, probes: () => clients, token: async () => token, log: () => {} });
  const first = handoff.poll();
  await putting.promise;
  p.down.delete("rj-firebat");
  handoff.observed({ grants: { secrets: [], gitSsh: false }, heldSecrets: ["NEXUS_CHATGPT_TOKEN"] });
  slow.resolve();
  await first;
  await handoff.close();
  assert.ok(p.put.some(([node]) => node === "rj-firebat"), "the restarted probe got the token without waiting for the timer");
});

/** A token source whose reads each wait for the test to release them, until it frees them all. */
function heldReads() {
  const reads: { began: PromiseWithResolvers<void>; released: PromiseWithResolvers<void> }[] = [];
  const nth = (i: number) => reads[i] ??= { began: Promise.withResolvers(), released: Promise.withResolvers() };
  let count = 0;
  let free = false;
  return {
    get count() { return count; },
    async token() { const read = nth(count++); read.began.resolve(); if (!free) await read.released.promise; return token; },
    began: (i: number) => nth(i).began.promise,
    release: (i: number) => nth(i).released.resolve(),
    free() { free = true; for (const read of reads) read.released.resolve(); },
  };
}

const missing = { grants: { secrets: [], gitSsh: false }, heldSecrets: ["NEXUS_CHATGPT_TOKEN"] };

test("probes that show up without the token during one poll cause one more poll, not one each", async () => {
  const p = probes("rj-firebat");
  const reads = heldReads();
  const handoff = tokenHandoff({ grant: chatgptTokenGrant, probes: () => p.clients, token: () => reads.token(), log: () => {} });
  void handoff.poll();
  await reads.began(0);
  handoff.observed(missing);
  handoff.observed(missing);
  handoff.observed(missing);
  reads.free();
  await handoff.close();
  assert.equal(reads.count, 2);
});

test("a poll while one more poll is due resolves only after that one", async () => {
  const p = probes("rj-firebat");
  const reads = heldReads();
  const handoff = tokenHandoff({ grant: chatgptTokenGrant, probes: () => p.clients, token: () => reads.token(), log: () => {} });
  void handoff.poll();
  await reads.began(0);
  handoff.observed(missing);
  let settled = false;
  const joined = handoff.poll().then(() => { settled = true; });
  reads.release(0);
  await reads.began(1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "the poll waits for the token read that began after it");
  reads.release(1);
  await joined;
  assert.equal(reads.count, 2);
  assert.deepEqual(p.put, [["rj-firebat", "NEXUS_CHATGPT_TOKEN", token], ["rj-firebat", "NEXUS_CHATGPT_TOKEN", token]]);
});

test("a login change during a poll runs one more after it, so the probes end with what the login is now", async () => {
  let value = "token-before";
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let reads = 0;
  const put: string[] = [];
  const handoff = tokenHandoff({
    grant: chatgptCodexTokenGrant,
    probes: () => [{ node: "n1" as NodeName, putSecret: async (_name, v) => { put.push(v); } }],
    token: async () => {
      const read = value;
      if (reads++ === 0) { reading.resolve(); await release.promise; }
      return read;
    },
    log: () => {},
  });
  const first = handoff.poll();
  await reading.promise;
  value = "stand-in-after-logout";
  const after = handoff.changed();
  release.resolve();
  await Promise.all([first, after]);
  assert.deepEqual(put, ["token-before", "stand-in-after-logout"]);
});
