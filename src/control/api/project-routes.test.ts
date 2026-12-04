import { test } from "node:test";
import assert from "node:assert/strict";
import { project, testApi } from "../../test-support/api-kit.ts";
import { tailnet, type WhoisAnswer } from "../../test-support/people.ts";
import { parseWhois, type TailnetCaller } from "../../node-base/tailscaled.ts";
import { peopleOf } from "../people.ts";

const people = peopleOf({ [tailnet.alice.UserProfile!.LoginName]: "admin", [tailnet.bob.UserProfile!.LoginName]: "engineer" });
const answer = (a: WhoisAnswer): TailnetCaller => ({ id: a.Node.StableID, ...parseWhois(a).identity });
const https = { ...project, repoUrl: "https://github.com/acme/mono.git" };

test("on a shared install an engineer reads projects and an admin alone adds, edits and removes them", async (t) => {
  let caller = answer(tailnet.alice);
  const s = await testApi(t, { people, allowed: new Set(), whois: async () => caller });
  assert.equal((await s.call("POST", "/v1/projects", https)).status, 201, "alice, an admin, adds a project");

  caller = answer(tailnet.bob);
  const refused = [
    ["PATCH", "/v1/projects/acme", { defaultBranch: "bob's" }, "edit a project"],
    ["POST", "/v1/projects", { ...https, id: "bobs" }, "add a project"],
    ["DELETE", "/v1/projects/acme", {}, "remove a project"],
  ] as const;
  for (const [method, path, body, action] of refused) {
    const r = await s.call(method, path, body);
    assert.deepEqual([r.status, r.body.error], [403, `caller may not ${action}: only an admin may`], `bob's ${method} ${path}`);
  }
  const listed = await s.call("GET", "/v1/projects");
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.map((p: { id: string; defaultBranch: string; removed?: unknown }) => [p.id, p.defaultBranch, p.removed]), [["acme", "main", undefined]], "bob reads the project his refusals left as it was");

  caller = answer(tailnet.alice);
  const edited = await s.call("PATCH", "/v1/projects/acme", { defaultBranch: "next" });
  assert.deepEqual([edited.status, edited.body.defaultBranch], [200, "next"], "alice's edit succeeds");
  assert.equal((await s.call("DELETE", "/v1/projects/acme", {})).status, 200, "alice's remove succeeds");
});

test("a solo install lets its person add, edit and remove a project as before people", async (t) => {
  const s = await testApi(t);
  assert.equal((await s.call("POST", "/v1/projects", project)).status, 201);
  assert.equal((await s.call("PATCH", "/v1/projects/acme", { defaultBranch: "next" })).status, 200);
  assert.equal((await s.call("DELETE", "/v1/projects/acme", {})).status, 200);
});

test("on a shared install a project with an SSH repoUrl is refused, and a solo install still takes one", async (t) => {
  const caller = answer(tailnet.alice);
  const shared = await testApi(t, { people, allowed: new Set(), whois: async () => caller });
  for (const repoUrl of ["git@github.com:acme/mono.git", "ssh://git@github.com/acme/mono.git"]) {
    const r = await shared.call("POST", "/v1/projects", { ...project, repoUrl });
    assert.deepEqual([r.status, r.body.error], [400, `${repoUrl} is SSH, and git on a shared install goes over HTTPS only, with each person's own GitHub token. Add the project with its https:// URL`]);
  }
  assert.equal((await shared.call("POST", "/v1/projects", https)).status, 201);
  for (const [id, repoUrl] of [["local", "/srv/verify.git"], ["file", "file:///srv/verify.git"]]) {
    assert.equal((await shared.call("POST", "/v1/projects", { ...project, id, repoUrl })).status, 201, `${repoUrl} is no SSH URL, as the verify stack's projects are not`);
  }
  assert.equal((await shared.call("PATCH", "/v1/projects/acme", { repoUrl: "git@github.com:acme/mono.git" })).status, 400, "an edit cannot change a repoUrl at all");
  assert.equal((await shared.call("GET", "/v1/projects")).body[0].repoUrl, "https://github.com/acme/mono.git");

  const solo = await testApi(t);
  assert.equal((await solo.call("POST", "/v1/projects", { ...project, repoUrl: "git@github.com:acme/mono.git" })).status, 201);
});

const ghToken = { name: "GH_TOKEN", hosts: ["api.github.com", "github.com"] };
const npmToken = { name: "NPM_TOKEN", hosts: ["registry.npmjs.org"] };
const ghNote = "Template builds clone with this project's GH_TOKEN, the value each node holds, which should be a read-only token. No engineer's pylon gets it, and each uses its owner's own login from nexus login instead, though api.github.com and github.com still join the allowlist.";

test("on a shared install an edit that names GH_TOKEN is accepted and its answer says what the grant does", async (t) => {
  const caller = answer(tailnet.alice);
  const s = await testApi(t, { people, allowed: new Set(), whois: async () => caller });
  const added = await s.call("POST", "/v1/projects", { ...https, secrets: [npmToken] });
  assert.deepEqual([added.status, added.body.ownerGrantNotes], [201, undefined], "a grant no owner brings carries no note");

  const edited = await s.call("PATCH", "/v1/projects/acme", { secrets: [npmToken, ghToken] });
  assert.equal(edited.status, 200, "the edit stays allowed");
  assert.deepEqual(edited.body.secrets, [npmToken, ghToken], "and the grant is kept as given");
  assert.deepEqual(edited.body.ownerGrantNotes, [ghNote]);
  assert.deepEqual((await s.call("GET", "/v1/projects")).body[0].ownerGrantNotes, [ghNote], "the list nexus project show reads carries it too");

  const claude = await s.call("POST", "/v1/projects", { ...https, id: "beta", secrets: [{ name: "CLAUDE_CODE_OAUTH_TOKEN", hosts: ["api.anthropic.com"] }] });
  assert.deepEqual([claude.status, claude.body.ownerGrantNotes], [201, [
    "No pylon or template build gets this project's CLAUDE_CODE_OAUTH_TOKEN, and each engineer's pylon uses its owner's own login from nexus login instead, though api.anthropic.com still joins the allowlist.",
  ]], "an add answers with it as well");
});

test("an install without people answers a project with GH_TOKEN as it did before", async (t) => {
  const s = await testApi(t);
  const added = await s.call("POST", "/v1/projects", { ...https, secrets: [ghToken] });
  assert.equal(added.status, 201);
  assert.ok(!("ownerGrantNotes" in added.body), "the add carries no note");
  assert.ok(!("ownerGrantNotes" in (await s.call("PATCH", "/v1/projects/acme", { defaultBranch: "next" })).body), "nor the edit");
  assert.ok(!("ownerGrantNotes" in (await s.call("GET", "/v1/projects")).body[0]), "nor the list");
});
