import { test } from "node:test";
import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { dir, testApi } from "../../test-support/api-kit.ts";
import { tailnet, type WhoisAnswer } from "../../test-support/people.ts";
import { parseWhois } from "../../node-base/tailscaled.ts";
import { peopleOf } from "../people.ts";
import { setupStore } from "../setups.ts";
import type { Person, TailnetNodeId } from "../../ids.ts";

const alice = tailnet.alice.UserProfile!.LoginName as Person;
const bob = tailnet.bob.UserProfile!.LoginName as Person;
const people = peopleOf({ [alice]: "admin", [bob]: "engineer" });
const line = "alice-wrote-this-0001";
/** The control plane's own node, as whois would name it were it owned by alice. */
const controlAsAlice: WhoisAnswer = { ...tailnet.alice, Node: { ...tailnet.alice.Node, StableID: "nFIREBAT" as TailnetNodeId } };
const sync = {
  files: [{ path: ".claude/CLAUDE.md", content: `${line}\n` }, { path: ".claude/settings.json", content: '{"model": "sonnet"}\n' }],
  leftOut: [{ path: ".claude/settings.json", key: "hooks", why: "the scripts its hooks run are not synced" }],
};

async function shared(t: Parameters<typeof testApi>[0], options: { people?: typeof people } = { people }) {
  const store = join(dir, randomUUID());
  let caller: WhoisAnswer = tailnet.alice;
  const s = await testApi(t, { ...options, ...options.people === undefined ? {} : { allowed: new Set() }, setups: setupStore(store), whois: async () => ({ id: caller.Node.StableID, ...parseWhois(caller).identity }) });
  const bodies: string[] = [];
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await s.call(method, path, body);
    bodies.push(JSON.stringify(r.body));
    return r;
  };
  return { ...s, store, call, bodies, as(who: WhoisAnswer) { caller = who; } };
}

test("a person syncs and reads only their own setup, an admin lists anyone's, and no answer holds a file's content", async (t) => {
  const s = await shared(t);
  const synced = await s.call("PUT", "/v1/own/setup", sync);
  assert.equal(synced.status, 200, JSON.stringify(synced.body));
  assert.deepEqual(synced.body.files.map((f: { path: string; bytes: number }) => [f.path, f.bytes]), [[".claude/CLAUDE.md", 22], [".claude/settings.json", 20]]);
  assert.ok(synced.body.files.every((f: { changedAt: number }) => typeof f.changedAt === "number"));
  assert.deepEqual(synced.body.leftOut, sync.leftOut);
  assert.equal((await stat(join(s.store, `${encodeURIComponent(alice)}.json`))).mode & 0o777, 0o600);

  s.as(tailnet.bob);
  assert.deepEqual((await s.call("GET", "/v1/own/setup")).body, { person: bob, files: [], leftOut: [] }, "bob sees none of alice's as his");
  const listing = await s.call("GET", `/v1/people/${encodeURIComponent(alice)}/setup`);
  assert.equal(listing.status, 403, "an engineer may not read another person's");
  assert.equal((await s.call("PUT", "/v1/own/setup", { files: [], leftOut: [] })).status, 200);
  s.as(tailnet.alice);
  assert.equal((await s.call("GET", "/v1/own/setup")).body.files.length, 2, "bob's sync reached only his own");
  const admin = await s.call("GET", `/v1/people/${encodeURIComponent(alice)}/setup`);
  assert.equal(admin.status, 200);
  assert.equal(admin.body.person, alice);
  assert.equal((await s.call("GET", "/v1/people/carol%40example.com/setup")).status, 404);
  for (const body of s.bodies) assert.ok(!body.includes(line) && !body.includes("sonnet"), `${body.slice(0, 200)} holds no content`);
});

test("an upload the capture would not send is refused by name, and stores nothing", async (t) => {
  const s = await shared(t);
  const refused = async (files: unknown, why: RegExp) => {
    const r = await s.call("PUT", "/v1/own/setup", { files, leftOut: [] });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.match(r.body.error, why);
  };
  await refused([{ path: ".claude/settings.json", content: "[1]" }], /~\/\.claude\/settings\.json is not a JSON object/);
  await refused([{ path: ".claude/settings.json", content: '{"apiKeyHelper": "~/bin/key"}' }], /holds apiKeyHelper, which a pylon never takes/);
  await refused([{ path: ".claude/.credentials.json", content: "{}" }], /\.claude\/\.credentials\.json is not on the list/);
  await refused([{ path: ".claude/CLAUDE.md", content: "a" }, { path: ".claude/CLAUDE.md", content: "b" }], /\.claude\/CLAUDE\.md is given twice/);
  assert.equal((await s.call("PUT", "/v1/own/setup", { files: [], leftOut: [], extra: 1 })).status, 400);
  const over = await s.call("PUT", "/v1/own/setup", { files: [{ path: ".codex/AGENTS.md", content: "x".repeat(1 << 20) }], leftOut: [] });
  assert.equal(over.status, 413, "a sync is one request, which the control plane reads up to 1 MiB");
  assert.deepEqual((await s.call("GET", "/v1/own/setup")).body.files, []);
});

test("no node, pylon or the control plane reaches a setup, and a solo install refuses every route with solo-install", async (t) => {
  const s = await shared(t);
  await s.call("PUT", "/v1/own/setup", sync);
  const routes = [["GET", "/v1/own/setup"], ["PUT", "/v1/own/setup"], ["GET", `/v1/people/${encodeURIComponent(alice)}/setup`]] as const;
  // A pylon calls as the node it runs on, so the node's refusal is the pylon's.
  for (const device of [tailnet.node, controlAsAlice]) {
    s.as(device);
    for (const [method, path] of routes) assert.equal((await s.call(method, path, method === "PUT" ? { files: [], leftOut: [] } : undefined)).status, 403, `${device.Node.StableID} ${method} ${path}`);
  }
  s.as(tailnet.alice);
  assert.equal((await s.call("GET", "/v1/own/setup")).body.files.length, 2, "no device changed alice's");

  const solo = await shared(t, {});
  for (const [method, path] of routes) {
    const r = await solo.call(method, path, method === "PUT" ? sync : undefined);
    assert.equal(r.status, 409, `${method} ${path}`);
    assert.equal(r.body.code, "solo-install");
  }
});
