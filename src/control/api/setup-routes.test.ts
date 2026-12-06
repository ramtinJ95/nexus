import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile, stat } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { dir, testApi } from "../../test-support/api-kit.ts";
import { tailnet, type WhoisAnswer } from "../../test-support/people.ts";
import { parseWhois } from "../../node-base/tailscaled.ts";
import { peopleOf } from "../people.ts";
import { setupStore } from "../setups.ts";
import type { Person, TailnetNodeId } from "../../ids.ts";
import { bundleIdOf } from "../../setup-bundle.ts";

const alice = tailnet.alice.UserProfile!.LoginName as Person;
const bob = tailnet.bob.UserProfile!.LoginName as Person;
const people = peopleOf({ [alice]: "admin", [bob]: "engineer" });
const line = "alice-wrote-this-0001";
/** The control plane's own node, as whois would name it were it owned by alice. */
const controlAsAlice: WhoisAnswer = { ...tailnet.alice, Node: { ...tailnet.alice.Node, StableID: "nFIREBAT" as TailnetNodeId } };
const sync = {
  files: [{ path: ".claude/CLAUDE.md", content: `${line}\n` }, { path: ".claude/settings.json", content: '{"model": "sonnet"}\n' }],
  leftOut: [{ path: ".claude/settings.json", key: "hooks", why: "the scripts its hooks run are not synced" }],
  bundle: null,
};
const bundle = {
  plugins: [{ id: "hello@alice-tools", version: "1.0.0" }],
  skills: { "claude-code": ["teach"] },
  files: [
    { path: "plugins/alice-tools/hello/.claude-plugin/plugin.json", content: '{"name": "hello"}\n' },
    { path: "plugins/alice-tools/hello/bin/run", content: "#!/bin/sh\n", executable: true as const },
    { path: "plugins/alice-tools/hello/hooks/hooks.json", content: '{"hooks": {}}\n' },
    { path: "skills/claude-code/teach/SKILL.md", content: `${line}\n` },
  ],
};
const leftOut = [{ what: "claude plugin hello@alice-tools", path: "docs/shot.jpg", why: "it is not UTF-8 text, and a bundle carries text only" }];
const refOf = (id: string) => ({ id, plugins: [{ id: "hello@alice-tools", version: "1.0.0", hooks: true }], skills: { "claude-code": ["teach"] }, leftOut });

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
  assert.deepEqual((await s.call("GET", "/v1/own/setup?skills=by-harness")).body, { person: bob, files: [], leftOut: [], bundle: null }, "bob sees none of alice's as his");
  const listing = await s.call("GET", `/v1/people/${encodeURIComponent(alice)}/setup?skills=by-harness`);
  assert.equal(listing.status, 403, "an engineer may not read another person's");
  assert.equal((await s.call("PUT", "/v1/own/setup", { files: [], leftOut: [], bundle: null })).status, 200);
  s.as(tailnet.alice);
  assert.equal((await s.call("GET", "/v1/own/setup?skills=by-harness")).body.files.length, 2, "bob's sync reached only his own");
  const admin = await s.call("GET", `/v1/people/${encodeURIComponent(alice)}/setup?skills=by-harness`);
  assert.equal(admin.status, 200);
  assert.equal(admin.body.person, alice);
  assert.equal((await s.call("GET", "/v1/people/carol%40example.com/setup?skills=by-harness")).status, 404);
  for (const body of s.bodies) assert.ok(!body.includes(line) && !body.includes("sonnet"), `${body.slice(0, 200)} holds no content`);
});

test("an upload the capture would not send is refused by name, and stores nothing", async (t) => {
  const s = await shared(t);
  const refused = async (files: unknown, why: RegExp) => {
    const r = await s.call("PUT", "/v1/own/setup", { files, leftOut: [], bundle: null });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.match(r.body.error, why);
  };
  await refused([{ path: ".claude/settings.json", content: "[1]" }], /~\/\.claude\/settings\.json is not a JSON object/);
  await refused([{ path: ".claude/settings.json", content: '{"apiKeyHelper": "~/bin/key"}' }], /holds apiKeyHelper, which a pylon never takes/);
  await refused([{ path: ".claude/.credentials.json", content: "{}" }], /\.claude\/\.credentials\.json is not on the list/);
  await refused([{ path: ".claude/CLAUDE.md", content: "a" }, { path: ".claude/CLAUDE.md", content: "b" }], /\.claude\/CLAUDE\.md is given twice/);
  assert.equal((await s.call("PUT", "/v1/own/setup", { files: [], leftOut: [], bundle: null, extra: 1 })).status, 400);
  assert.equal((await s.call("PUT", "/v1/own/setup", { files: [], leftOut: [] })).status, 400, "a sync says whether it has a bundle");
  const over = await s.call("PUT", "/v1/own/setup", { files: [{ path: ".codex/AGENTS.md", content: "x".repeat(1 << 20) }], leftOut: [], bundle: null });
  assert.equal(over.status, 413, "a sync is one request, which the control plane reads up to 1 MiB");
  assert.deepEqual((await s.call("GET", "/v1/own/setup?skills=by-harness")).body.files, []);
});

test("no node, pylon or the control plane reaches a setup, and a solo install stores its setup under operator", async (t) => {
  const s = await shared(t);
  await s.call("PUT", "/v1/own/setup", sync);
  const routes = [["GET", "/v1/own/setup"], ["PUT", "/v1/own/setup"], ["PUT", "/v1/own/setup/bundle"], ["GET", `/v1/people/${encodeURIComponent(alice)}/setup`]] as const;
  // A pylon calls as the node it runs on, so the node's refusal is the pylon's.
  for (const device of [tailnet.node, controlAsAlice]) {
    s.as(device);
    for (const [method, path] of routes) assert.equal((await s.call(method, path, method === "PUT" ? { files: [], leftOut: [], bundle: null } : undefined)).status, 403, `${device.Node.StableID} ${method} ${path}`);
  }
  s.as(tailnet.alice);
  assert.equal((await s.call("GET", "/v1/own/setup?skills=by-harness")).body.files.length, 2, "no device changed alice's");

  const solo = await shared(t, {});
  assert.deepEqual((await solo.call("GET", "/v1/own/setup?skills=by-harness")).body, { person: "operator", files: [], leftOut: [], bundle: null });
  const put = await solo.call("PUT", "/v1/own/setup/bundle", bundle);
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const synced = await solo.call("PUT", "/v1/own/setup", { ...sync, bundle: refOf(put.body.id), promptPrefix: { "claude-code": "/work-mode" } });
  assert.equal(synced.status, 200, JSON.stringify(synced.body));
  assert.equal(synced.body.person, "operator");
  assert.deepEqual(synced.body.promptPrefix, { "claude-code": "/work-mode" });
  assert.deepEqual(synced.body.bundle, { ...refOf(put.body.id), bytes: put.body.bytes });
  assert.equal((await solo.call("GET", "/v1/people/operator/setup?skills=by-harness")).status, 200);
  const other = await solo.call("GET", `/v1/people/${encodeURIComponent(alice)}/setup?skills=by-harness`);
  assert.equal(other.status, 404);
  assert.match(other.body.error, /this install is solo, whose one person is operator/);
  for (const device of [tailnet.node, controlAsAlice]) {
    solo.as(device);
    for (const [method, path] of routes) assert.equal((await solo.call(method, path, method === "PUT" ? { files: [], leftOut: [], bundle: null } : undefined)).status, 403, `solo ${device.Node.StableID} ${method} ${path}`);
  }
});

test("promptPrefix is validated on sync, preserved when omitted by an older CLI, and cleared only on explicit null", async (t) => {
  const s = await shared(t);
  for (const bad of ["", " /work-mode", "/work-mode ", "/work\nmode", `ghp_${"a".repeat(36)}`]) {
    const r = await s.call("PUT", "/v1/own/setup", { files: [], leftOut: [], bundle: null, promptPrefix: bad });
    assert.equal(r.status, 400, JSON.stringify({ bad, body: r.body }));
  }
  const set = await s.call("PUT", "/v1/own/setup", { files: [], leftOut: [], bundle: null, promptPrefix: { "claude-code": "/work-mode" } });
  assert.equal(set.status, 200);
  assert.deepEqual(set.body.promptPrefix, { "claude-code": "/work-mode" });
  assert.deepEqual((await s.call("GET", "/v1/own/setup?skills=by-harness")).body.promptPrefix, { "claude-code": "/work-mode" });
  // An older CLI omits promptPrefix from the PUT body; the server keeps the stored prefix.
  const olderCli = await s.call("PUT", "/v1/own/setup", sync);
  assert.equal(olderCli.status, 200);
  assert.deepEqual(olderCli.body.promptPrefix, { "claude-code": "/work-mode" });
  assert.deepEqual((await s.call("GET", "/v1/own/setup?skills=by-harness")).body.promptPrefix, { "claude-code": "/work-mode" });
  const cleared = await s.call("PUT", "/v1/own/setup", { files: [], leftOut: [], bundle: null, promptPrefix: null });
  assert.equal(cleared.status, 200);
  assert.equal("promptPrefix" in cleared.body, false);
  assert.equal("promptPrefix" in (await s.call("GET", "/v1/own/setup?skills=by-harness")).body, false);
});

test("a bundle is stored gzipped under its person by its ID, and a sync names it, so the person and an admin see its plugins and skills and never a file", async (t) => {
  const s = await shared(t);
  const put = await s.call("PUT", "/v1/own/setup/bundle", { ...bundle, files: [...bundle.files].reverse() });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.equal(put.body.id, bundleIdOf(bundle), "the control plane names it as the capture does, whatever the order of its files");
  const archive = join(s.store, `${encodeURIComponent(alice)}.bundles`, `${put.body.id}.json.gz`);
  assert.equal((await stat(archive)).mode & 0o777, 0o600);
  assert.equal(put.body.bytes, (await stat(archive)).size);
  assert.deepEqual(JSON.parse(gunzipSync(await readFile(archive)).toString("utf8")).files.map((f: { path: string }) => f.path), bundle.files.map((f) => f.path));

  const synced = await s.call("PUT", "/v1/own/setup", { ...sync, bundle: refOf(put.body.id) });
  assert.equal(synced.status, 200, JSON.stringify(synced.body));
  assert.deepEqual(synced.body.bundle, { ...refOf(put.body.id), bytes: put.body.bytes });
  const admin = await s.call("GET", `/v1/people/${encodeURIComponent(alice)}/setup?skills=by-harness`);
  assert.deepEqual(admin.body.bundle, synced.body.bundle, "an admin sees its ID and lists");

  assert.equal((await s.call("PUT", "/v1/own/setup", { ...sync, bundle: { ...refOf(put.body.id), skills: {} } })).status, 400, "the lists are the held bundle's");
  s.as(tailnet.bob);
  const named = await s.call("PUT", "/v1/own/setup", { ...sync, bundle: refOf(put.body.id) });
  assert.equal(named.status, 409, "bob may not name a bundle only alice holds");
  assert.match(named.body.error, new RegExp(`${bob} holds no bundle ${put.body.id}`));
  assert.equal((await s.call("GET", "/v1/own/setup?skills=by-harness")).body.bundle, null);

  s.as(tailnet.alice);
  const other = { ...bundle, skills: {}, files: bundle.files.filter((f) => !f.path.startsWith("skills/")) };
  const next = await s.call("PUT", "/v1/own/setup/bundle", other);
  assert.equal((await s.call("PUT", "/v1/own/setup", { ...sync, bundle: { ...refOf(next.body.id), skills: {} } })).status, 200);
  assert.deepEqual(await readdir(join(s.store, `${encodeURIComponent(alice)}.bundles`)), [`${next.body.id}.json.gz`], "a sync removes the bundle it no longer names");
  for (const body of s.bodies) assert.ok(!body.includes(line) && !body.includes("#!/bin/sh"), `${body.slice(0, 200)} holds no content`);
});

test("a bundle the capture would not send is refused by name, and stores nothing", async (t) => {
  const s = await shared(t);
  const refused = async (body: unknown, why: RegExp) => {
    const r = await s.call("PUT", "/v1/own/setup/bundle", body);
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.match(r.body.error, why);
  };
  const plugin = "plugins/alice-tools/hello";
  await refused({ ...bundle, plugins: [...bundle.plugins, { id: "nexus@claude-mods", version: "1" }] }, /plugin nexus@claude-mods is left out of every pylon: recursive inside a pylon/);
  await refused({ ...bundle, files: [...bundle.files, { path: "plugins/bob-tools/hi/x.md", content: "x" }] }, /plugins\/bob-tools\/hi\/x\.md is no file of a plugin or skill the bundle lists/);
  await refused({ ...bundle, files: [...bundle.files, { path: `${plugin}/../../../x`, content: "x" }] }, /is no file of a plugin or skill/);
  await refused({ ...bundle, files: [...bundle.files, { path: `${plugin}/a.bin`, content: "a\0b" }] }, /a\.bin is not UTF-8 text/);
  await refused({ ...bundle, files: [...bundle.files, { path: `${plugin}/x.sh`, content: `TOKEN=ghp_${"a".repeat(36)}\n` }] }, /x\.sh: line 1 holds what looks like a token/);
  await refused({ ...bundle, files: [...bundle.files, { path: `${plugin}/.mcp.json`, content: '{"env": {"API_TOKEN": "opaque-private-value-123456"}}' }] }, /\.mcp\.json: env\.API_TOKEN holds what looks like a secret/);
  await refused({ ...bundle, files: bundle.files.filter((f) => f.path !== "skills/claude-code/teach/SKILL.md") }, /skill teach has no SKILL\.md/);
  await refused({ ...bundle, files: [...bundle.files, { path: `${plugin}/.env`, content: "PASSWORD=hunter2\n" }] }, /\.env: line 1 holds what looks like a secret under PASSWORD/);
  await refused({ ...bundle, files: [...bundle.files, { path: `${plugin}/pin.yaml`, content: "pin_secret: 1234\n" }] }, /pin\.yaml: line 1 holds what looks like a secret under pin_secret/);
  await refused({ ...bundle, files: [...bundle.files, { path: `${plugin}/x.sh`, content: "x", executable: false }] }, /the body must be/);
  const large = Array.from({ length: 5 }, (_, i) => ({ path: `${plugin}/big-${i}.md`, content: "x".repeat(3_400_000) }));
  await refused({ ...bundle, files: [...bundle.files, ...large] }, new RegExp(`the bundle is ${17_000_000 + bundle.files.reduce((n, f) => n + f.content.length, 0)} bytes of files, over the 16777216 a bundle carries`));
  assert.equal((await s.call("PUT", "/v1/own/setup", { ...sync, bundle: refOf(bundleIdOf(bundle)) })).status, 409, "nothing was stored to name");
  await assert.rejects(readdir(join(s.store, `${encodeURIComponent(alice)}.bundles`)), /ENOENT/);
});

test("a bundle with Codex skills and custom Claude commands is accepted and validated on upload and sync", async (t) => {
  const s = await shared(t);
  const codexBundle = {
    plugins: [],
    skills: { codex: ["grilling"] },
    files: [{ path: "skills/codex/grilling/SKILL.md", content: "grill\n" }],
  };
  const put = await s.call("PUT", "/v1/own/setup/bundle", codexBundle);
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.equal(put.body.id, bundleIdOf(codexBundle));
  const codexRef = { id: put.body.id, plugins: [], skills: { codex: ["grilling"] }, leftOut: [] };
  const synced = await s.call("PUT", "/v1/own/setup", {
    files: [{ path: ".claude/commands/review.md", content: "review\n" }],
    leftOut: [],
    bundle: codexRef,
  });
  assert.equal(synced.status, 200, JSON.stringify(synced.body));
  assert.deepEqual(synced.body.bundle, { ...codexRef, bytes: put.body.bytes });

  assert.equal((await s.call("PUT", "/v1/own/setup", { files: [], leftOut: [], bundle: { ...codexRef, skills: {} } })).status, 400);
  const noSkillMd = await s.call("PUT", "/v1/own/setup/bundle", { ...codexBundle, files: [] });
  assert.equal(noSkillMd.status, 400);
  assert.match(noSkillMd.body.error, /codex skill grilling has no SKILL\.md/);
  const personal = { plugins: [], skills: { codex: ["anki-cards"] }, files: [{ path: "skills/codex/anki-cards/SKILL.md", content: "x\n" }] };
  const personalPut = await s.call("PUT", "/v1/own/setup/bundle", personal);
  assert.equal(personalPut.status, 200, "a person's own leave-out is theirs to apply, and the control plane cannot see it");
  assert.equal(personalPut.body.id, bundleIdOf(personal));
});

test("a bundle of a CLI before 0.100.0, a sync that names one, or a read of a setup without skills=by-harness is refused with what to run, and one of a harness no pylon takes skills of is refused by name", async (t) => {
  const s = await shared(t);
  const older = /this CLI is older than this control plane's Nexus 0\.100\.0, whose bundle lists each harness's skills under skills\. Run git pull in the nexus checkout, then deploy\/mac\/install/;
  const oldBundles = [
    { plugins: [], skills: ["teach"], files: [{ path: "skills/teach/SKILL.md", content: "x\n" }] },
    { plugins: [], skills: [], codexSkills: ["grilling"], files: [{ path: "codex-skills/grilling/SKILL.md", content: "x\n" }] },
  ];
  for (const old of oldBundles) {
    const r = await s.call("PUT", "/v1/own/setup/bundle", old);
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.match(r.body.error, older);
  }
  const oldRef = { id: bundleIdOf(bundle), plugins: [], skills: [], codexSkills: ["grilling"], leftOut: [] };
  const synced = await s.call("PUT", "/v1/own/setup", { ...sync, bundle: oldRef });
  assert.equal(synced.status, 400, JSON.stringify(synced.body));
  assert.match(synced.body.error, older);

  for (const path of ["/v1/own/setup", `/v1/people/${encodeURIComponent(alice)}/setup`, "/v1/own/setup?skills=list"]) {
    const read = await s.call("GET", path);
    assert.equal(read.status, 400, `${path}: ${JSON.stringify(read.body)}`);
    assert.match(read.body.error, older, `a read without skills=by-harness, as a CLI before 0.100.0 sends, gets what to run: ${path}`);
  }

  const pi = await s.call("PUT", "/v1/own/setup/bundle", { plugins: [], skills: { pi: ["teach"] }, files: [{ path: "skills/pi/teach/SKILL.md", content: "x\n" }] });
  assert.equal(pi.status, 400, JSON.stringify(pi.body));
  assert.match(pi.body.error, /it lists skills of pi, which is no harness whose skills a pylon takes, those of claude-code, codex/);
});
