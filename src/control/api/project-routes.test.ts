import { test } from "node:test";
import assert from "node:assert/strict";
import { callerOfAnswer as answer, project, testApi, twoPeople, image, laptop, withThread, node, observeNode, withImage, withQueue, seedApi } from "../../test-support/api-kit.ts";
import { tailnet } from "../../test-support/people.ts";
import { operator } from "../people.ts";
import { githubTokenGrant } from "../../protocol/secret-grants.ts";
import { type ImageId, type ProjectId, type TailnetNodeId, pylonIdOf, type ThreadId } from "../../foundation/ids.ts";
import { testPr, seedRegistry, testPylon, testRegistry, testThread } from "../../test-support/registry-kit.ts";
import { until, watch } from "../../test-support/kit.ts";
import { checkCaller, reviewerCaller, verifyCaller } from "../agent-protocol.ts";
import { checkGate, verifyGate } from "../gate.ts";
import type { PipelineItem } from "../../contract/projects.ts";
import type { QueuedThread, Thread, ThreadDetail, ThreadRow } from "../../contract/threads.ts";

const https = { ...project, repoUrl: "https://github.com/acme/mono.git" };

test("on a shared install an engineer reads projects and an admin alone adds, edits and removes them", async (t) => {
  let caller = answer(tailnet.alice);
  const s = await testApi(t, { people: twoPeople, allowed: new Set(), whois: async () => caller });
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
  const shared = await testApi(t, { people: twoPeople, allowed: new Set(), whois: async () => caller });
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
  const s = await testApi(t, { people: twoPeople, allowed: new Set(), whois: async () => caller });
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

test("removing an inactive project hides it, retains history, and refuses new work and identity reuse", async (t) => {
  const s = await withThread(t);
  const remove = () => s.call("DELETE", "/v1/projects/acme");
  assert.equal((await remove()).status, 409, "an active thread blocks removal");
  s.registry.threads.setThreadStatus(s.thread.id, "idle");
  assert.equal((await remove()).status, 409, "idle is still open work");
  await s.call("POST", `/v1/threads/${s.thread.id}/archive`);
  const before = s.registry.threads.thread(s.thread.id);
  const pylon = s.registry.threads.pylon(s.thread.pylonId);
  const removed = await remove();
  assert.equal(removed.status, 200);
  assert.equal(removed.body.removed.by, laptop);
  assert.equal(typeof removed.body.removed.at, "number");
  assert.equal(removed.body.repoUrl, project.repoUrl, "removal never changes a remote");
  assert.deepEqual((await s.call("GET", "/v1/projects")).body, []);
  assert.deepEqual((await s.call("GET", "/v1/projects?removed=true")).body, [removed.body]);
  assert.doesNotMatch((await s.raw("/")).body.toString(), /id="project-acme"/);
  assert.doesNotMatch((await s.raw("/threads/new")).body.toString(), /name="project" value="acme"/);
  assert.ok((await s.raw("/threads/closed")).body.toString().includes(s.thread.id), "closed history still lists removed projects");
  assert.deepEqual(s.registry.threads.thread(s.thread.id), before);
  assert.deepEqual(s.registry.threads.pylon(s.thread.pylonId), pylon);
  assert.equal((await s.call("GET", `/v1/threads/${s.thread.id}`)).status, 200);
  assert.equal((await s.call("GET", "/v1/threads?project=acme")).body.length, 1);
  assert.deepEqual(await remove(), removed, "repeating removal keeps its first attribution and time");
  for (const [method, path, body] of [
    ["POST", "/v1/threads", { project: "acme", title: "No" }],
    ["POST", `/v1/threads/${s.thread.id}/unarchive`, {}],
    ["PATCH", "/v1/projects/acme", { defaultBranch: "other" }],
    ["POST", "/v1/projects", project],
  ] as const) assert.equal((await s.call(method, path, body)).status, 409, path);
  assert.equal((await s.call("DELETE", "/v1/projects/missing")).status, 404);
});

test("only a person's device can remove a project, and callers cannot forge a removal", async (t) => {
  const s = await testApi(t);
  await s.call("POST", "/v1/projects", project);
  for (const caller of ["nSTRANGER", "nFIREBAT"] as TailnetNodeId[]) {
    s.callAs(caller);
    assert.equal((await s.call("DELETE", "/v1/projects/acme")).status, 403);
    assert.equal(s.registry.projects.project(project.id as ProjectId)?.removed, undefined);
  }
  s.callAs(laptop);
  assert.equal((await s.call("PATCH", "/v1/projects/acme", { removed: { by: laptop, at: 1 } })).status, 400);
  assert.equal((await s.call("POST", "/v1/projects", { ...project, id: "forged", removed: { by: laptop, at: 1 } })).status, 400);
  assert.equal((await s.call("DELETE", "/v1/projects/acme")).status, 200);
});

test("queued work and unstarted pipeline items block removal; cancelled history cannot restart", async (t) => {
  const s = await testApi(t, { pipeline: true });
  await s.call("POST", "/v1/projects", project);
  const queued = await s.queue!.add({ project: "acme", title: "Later" }, null, [], { caller: laptop, owner: operator });
  assert.equal((await s.call("DELETE", "/v1/projects/acme")).status, 409);
  await s.call("POST", `/v1/threads/${queued.id}/archive`);
  await s.call("PATCH", "/v1/projects/acme", { pipeline: { autoStart: false } });
  const item = await s.call("POST", "/v1/items", { project: "acme", title: "Planned", message: "Do it" });
  assert.equal(item.status, 201, JSON.stringify(item.body));
  const blocked = await s.call("DELETE", "/v1/projects/acme");
  assert.equal(blocked.status, 409);
  assert.ok(blocked.body.error.includes(item.body.id));
  await s.call("POST", `/v1/items/${item.body.id}/cancel`);
  const removed = await s.call("DELETE", "/v1/projects/acme");
  assert.equal(removed.status, 200);
  assert.equal(removed.body.pipeline, null);
  assert.equal(removed.body.autoReview, null);
  assert.equal((await s.call("POST", `/v1/threads/${queued.id}/unarchive`)).status, 409);
  assert.equal((await s.call("POST", "/v1/threads", { project: "acme", title: "Queued", after: [queued.id] })).status, 409);
  assert.equal((await s.call("POST", "/v1/items", { project: "acme", title: "New", message: "No" })).status, 409);
  assert.equal(s.registry.queue.queuedThread(queued.id)?.status, "archived");
});

test("an archived thread with an open pull request still blocks project removal", async (t) => {
  const s = await withThread(t);
  await s.call("POST", `/v1/threads/${s.thread.id}/archive`);
  for (const state of ["open", "merged"] as const) {
    s.registry.prWatches.savePrWatch(s.thread.id, { links: [{ pr: testPr({ state }), seen: [], failed: false }], commentWakes: 0, pending: null, error: null });
    const result = await s.call("DELETE", "/v1/projects/acme");
    assert.equal(result.status, state === "open" ? 409 : 200);
    if (state === "open") assert.match(result.body.error, /open pull requests/);
  }
});

test("a start reserves its project before its thread exists, and releases it after success or failure", async (t) => {
  const s = await withThread(t);
  await s.call("POST", `/v1/threads/${s.thread.id}/archive`);
  for (const fails of [false, true]) {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<null>();
    s.remoteReads(() => { entered.resolve(); return release.promise; });
    const starting = s.call("POST", "/v1/threads", { project: "acme", title: "Race", ...fails ? { branch: "missing" } : {} });
    await entered.promise;
    const blocked = await s.call("DELETE", "/v1/projects/acme");
    assert.equal(blocked.status, 409);
    assert.match(blocked.body.error, /thread starting/);
    release.resolve(null);
    const result = await starting;
    assert.equal(result.status, fails ? 400 : 201, JSON.stringify(result.body));
    assert.equal(s.registry.projects.starting(project.id as ProjectId), false);
    if (!fails) await s.call("POST", `/v1/threads/${result.body.id}/archive`);
  }
  assert.equal((await s.call("DELETE", "/v1/projects/acme")).status, 200);
});

test("projects are created, listed, and checked", async (t) => {
  const s = await testApi(t);
  assert.deepEqual(await s.call("POST", "/v1/projects", project), { status: 201, body: project });
  assert.deepEqual(await s.call("GET", "/v1/projects"), { status: 200, body: [project] });
  assert.equal((await s.call("POST", "/v1/projects", project)).status, 409);
  assert.equal((await s.call("POST", "/v1/projects", { ...project, id: "other", defaultNode: "nowhere" })).status, 400);
  assert.equal((await s.call("POST", "/v1/projects", { ...project, id: "other", resources: { cpus: 0, memoryGiB: 4, diskGiB: 10 } })).status, 400);
  assert.equal((await s.call("POST", "/v1/projects", { ...project, id: "other", extra: true })).status, 400);
  assert.equal((await s.call("POST", "/v1/projects", { ...project, id: "other", repoUrl: "https://" })).status, 400, "a pylon's allowlist needs the host of an HTTPS repo");
});

test("a project, an edit and a start may size a pylon at 2 GiB of memory, and none at 0", async (t) => {
  const s = await withThread(t);
  assert.equal((await s.call("POST", "/v1/projects", { ...project, id: "small", resources: { ...project.resources, memoryGiB: 2 } })).status, 201);
  assert.equal((await s.call("PATCH", "/v1/projects/acme", { resources: { memoryGiB: 2 } })).status, 200);
  const started = await s.call("POST", "/v1/threads", { project: "acme", title: "Small", resources: { memoryGiB: 2 } });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  assert.equal(s.registry.threads.pylon(started.body.pylonId)!.boot.resources.memoryGiB, 2);
  for (const [method, path, body] of [
    ["POST", "/v1/projects", { ...project, id: "none", resources: { ...project.resources, memoryGiB: 0 } }],
    ["PATCH", "/v1/projects/acme", { resources: { memoryGiB: 0 } }],
    ["POST", "/v1/threads", { project: "acme", title: "None", resources: { memoryGiB: 0 } }],
  ] as const) assert.equal((await s.call(method, path, body)).status, 400, `${method} ${path}`);
});

test("a scratch project has no repository, and each of its threads starts an empty one on its branch", async (t) => {
  const s = await testApi(t);
  const scratch = { ...project, id: "sketch", repoUrl: null, allowedHosts: [], logins: [], secrets: [githubTokenGrant] };
  assert.deepEqual(await s.call("POST", "/v1/projects", scratch), { status: 201, body: scratch });
  assert.deepEqual((await s.call("GET", "/v1/projects")).body, [scratch]);
  assert.equal((await s.call("POST", "/v1/projects", { ...scratch, id: "empty-url", repoUrl: "" })).status, 400, "only null makes a scratch project");
  assert.equal((await s.call("POST", "/v1/images", image)).status, 201);
  s.registry.images.setCurrentImage(image.id as ImageId);

  const started = await s.call("POST", "/v1/threads", { project: "sketch", title: "Sketch" });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  assert.deepEqual(started.body.setup, { how: "fresh", reason: "the project is scratch, so it has no template" });
  assert.deepEqual(s.reads, [], "a scratch project has no remote to read");
  const pylon = s.registry.threads.pylon(started.body.pylonId)!;
  assert.deepEqual(pylon.boot.repo, { kind: "empty", branch: "main" });
  assert.deepEqual(pylon.boot.network, { allowedHosts: ["api.github.com", "github.com"], secrets: [githubTokenGrant], defaultBranch: "main" }, "the grant opens GitHub, and no repo host joins");
  assert.match(pylon.live.overlay[2]!.content, /new repository on branch main with no commits and no remote/);

  const trunk = await s.call("POST", "/v1/threads", { project: "sketch", title: "Trunk", branch: "trunk" });
  assert.deepEqual(s.registry.threads.pylon(trunk.body.pylonId)!.boot.repo, { kind: "empty", branch: "trunk" });

  const pinned = await s.call("POST", "/v1/threads", { project: "sketch", title: "Pinned", commit: "abc123" });
  assert.equal(pinned.status, 400);
  assert.match(pinned.body.error, /sketch is a scratch project, so it has no commit to check out/);
  assert.equal(s.registry.threads.threads({ project: "sketch" as Thread["project"] }).length, 2, "no thread was created");
  assert.equal(s.calls.length, 2, "no conversation was started");
});

test("a pylon's allowlist reaches its project's HTTPS repo host and the HTTPS dotfiles host", async (t) => {
  const s = await withThread(t, {
    project: { ...project, repoUrl: "https://github.com/octocat/Spoon-Knife.git", allowedHosts: [], secrets: [], logins: [] },
    dotfiles: { repo: "https://gitlab.example.com/ramtin/dotfiles.git", ref: "main" },
  });
  assert.deepEqual(s.registry.threads.pylon(s.thread.pylonId)!.boot.network.allowedHosts, ["github.com", "gitlab.example.com"]);
});

test("project edits validate before saving, flag older grants, and leave checkpoint boots unchanged", async (t) => {
  const s = await withThread(t);
  const before = s.registry.threads.pylon(s.thread.pylonId)!.boot;
  const secrets = [...project.secrets, { name: "CLAUDE_CODE_OAUTH_TOKEN", hosts: ["api.anthropic.com"] }];
  const edited = await s.call("PATCH", "/v1/projects/acme", { secrets, logins: ["claude"] });
  assert.equal(edited.status, 200);
  assert.deepEqual(edited.body.secrets, secrets);
  assert.equal((await s.call("GET", `/v1/threads/${s.thread.id}`)).body.pylon.grantsOutdated, true);
  await s.call("POST", `/v1/threads/${s.thread.id}/archive`);
  await s.call("POST", `/v1/threads/${s.thread.id}/unarchive`);
  assert.deepEqual(s.registry.threads.pylon(s.thread.pylonId)!.boot, before);
  const next = await s.call("POST", "/v1/threads", { project: "acme", title: "New grants" });
  assert.deepEqual(s.registry.threads.pylon(next.body.pylonId)!.boot.network.secrets, secrets);
  for (const patch of [{ id: "other" }, { repoUrl: "https://example.com/new" }, { defaultNode: "missing" }, { resources: { cpus: 0, memoryGiB: 4, diskGiB: 10 } }, { secrets: [{ name: "TOKEN", hosts: [] }] }, { secrets: [{ name: "TOKEN", hosts: ["*.example.com"] }] }]) {
    assert.equal((await s.call("PATCH", "/v1/projects/acme", patch)).status, 400);
    assert.deepEqual(s.registry.projects.project(project.id as ProjectId), edited.body);
  }
  assert.equal((await s.call("PATCH", "/v1/projects/missing", {})).status, 404);
  s.callAs("nSTRANGER" as TailnetNodeId);
  assert.equal((await s.call("PATCH", "/v1/projects/acme", { secrets: [] })).status, 403);
});

test("a project edit sets the project's reviewer seats whole, and refuses a seat the review loop cannot run", async (t) => {
  const s = await testApi(t);
  await s.call("POST", "/v1/projects", project);
  const roles = { reviewer: { agent: "claude-code", model: "claude-sonnet-5-5", effort: "high" }, secondReviewer: null };
  const edited = await s.call("PATCH", "/v1/projects/acme", { roles });
  assert.equal(edited.status, 200);
  assert.deepEqual(edited.body.roles, roles);
  assert.deepEqual((await s.call("PATCH", "/v1/projects/acme", { roles: { reviewer: { rule: "other-family" } } })).body.roles, { reviewer: { rule: "other-family" } }, "an edit's roles replace the project's");
  for (const bad of [
    { reviewer: { agent: "nexus", model: "gpt-6-astra" } },
    { secondReviewer: { agent: "nexus" } },
    { secondReviewer: { rule: "other-family" } },
    { reviewer: { agent: "claude-code", model: " " } },
    { reviewer: { agent: "claude-code", effort: "huge" } },
    { builder: { agent: "claude-code" } },
  ]) {
    assert.equal((await s.call("PATCH", "/v1/projects/acme", { roles: bad })).status, 400, JSON.stringify(bad));
  }
  assert.deepEqual(s.registry.projects.project(project.id as ProjectId)!.roles, { reviewer: { rule: "other-family" } });
  assert.equal((await s.call("POST", "/v1/projects", { ...project, id: "acme-two", roles })).status, 400, "an add sets no seats");
});

test("a thread started with HTTPS dotfiles shows its grants current until its project's hosts change", async (t) => {
  const s = await withThread(t, { dotfiles: { repo: "https://github.com/ramtin/dotfiles.git", ref: "main" } });
  assert.ok(s.registry.threads.pylon(s.thread.pylonId)!.boot.network.allowedHosts.includes("github.com"), "the dotfiles host is in the boot's allowlist");
  const outdated = async () => (await s.call("GET", `/v1/threads/${s.thread.id}`)).body.pylon.grantsOutdated;
  assert.equal(await outdated(), false);
  assert.equal((await s.call("PATCH", "/v1/projects/acme", { allowedHosts: [...project.allowedHosts, "another.example.com"] })).status, 200);
  assert.equal(await outdated(), true);
});

test("pylon boot inherits the person's identity and a project can override or clear it", async (t) => {
  const gitIdentity = { name: "Example Person", email: "person@example.com" };
  const s = await withThread(t, { gitIdentity });
  assert.deepEqual(s.registry.threads.pylon(s.thread.pylonId)!.boot.gitIdentity, gitIdentity);
  const override = { name: "Work Person", email: "work@example.com" };
  for (const identity of [override, null]) {
    assert.equal((await s.call("PATCH", "/v1/projects/acme", { gitIdentity: identity })).status, 200);
    const next = await s.call("POST", "/v1/threads", { project: "acme", title: "Identity" });
    const pylon = s.registry.threads.pylon(next.body.pylonId)!;
    assert.deepEqual(pylon.boot.gitIdentity, identity ?? gitIdentity);
    assert.ok(pylon.live.overlay[2]!.content.includes((identity ?? gitIdentity).email));
  }
});

test("partial resource patches merge atomically without resetting another edit", async (t) => {
  const s = await withThread(t);
  const edits = await Promise.all([
    s.call("PATCH", "/v1/projects/acme", { resources: { cpus: 4 } }),
    s.call("PATCH", "/v1/projects/acme", { resources: { memoryGiB: 8 } }),
  ]);
  for (const result of edits) assert.equal(result.status, 200);
  assert.deepEqual(s.registry.projects.project(project.id as ProjectId)!.resources, { ...project.resources, cpus: 4, memoryGiB: 8 });
  const before = s.registry.projects.project(project.id as ProjectId);
  assert.equal((await s.call("PATCH", "/v1/projects/acme", { resources: { cpus: 16 }, defaultNode: "missing" })).status, 400);
  assert.deepEqual(s.registry.projects.project(project.id as ProjectId), before, "a refused edit rolls back every field");
});

test("grant comparison ignores order and duplicates but detects changed access", async (t) => {
  const original = {
    ...project,
    allowedHosts: ["registry.npmjs.org", "example.com"],
    logins: ["claude", "chatgpt"],
    secrets: [
      { name: "GH_TOKEN", hosts: ["api.github.com", "github.com"] },
      { name: "STRIPE_KEY", hosts: ["api.stripe.com", "files.stripe.com"] },
    ],
  };
  const s = await withThread(t, { project: original });
  const outdated = async () => (await s.call("GET", `/v1/threads/${s.thread.id}`)).body.pylon.grantsOutdated;
  assert.equal(await outdated(), false);
  const pylon = s.registry.threads.pylon(s.thread.pylonId)!;
  s.registry.threads.savePylon({ ...pylon, boot: { ...pylon.boot, network: { ...pylon.boot.network, allowedHosts: [...pylon.boot.network.allowedHosts].reverse() } } });
  const reordered = {
    allowedHosts: [...original.allowedHosts].reverse(),
    logins: [...original.logins].reverse(),
    secrets: [...original.secrets].reverse().map((grant) => ({ ...grant, hosts: [...grant.hosts].reverse() })),
  };
  assert.equal((await s.call("PATCH", "/v1/projects/acme", reordered)).status, 200);
  assert.equal(await outdated(), false);
  assert.equal((await s.call("PATCH", "/v1/projects/acme", {
    allowedHosts: [...reordered.allowedHosts, ...reordered.allowedHosts],
    logins: [...reordered.logins, ...reordered.logins],
    secrets: reordered.secrets.map((grant) => ({ ...grant, hosts: [...grant.hosts, ...grant.hosts] })),
  })).status, 200);
  assert.equal(await outdated(), false);
  for (const changed of [
    { secrets: [original.secrets[0]] },
    { secrets: [{ ...original.secrets[0], hosts: ["github.com"] }, original.secrets[1]] },
    { allowedHosts: ["another.example.com"] },
    { logins: ["claude"] },
  ]) {
    assert.equal((await s.call("PATCH", "/v1/projects/acme", { ...reordered, ...changed })).status, 200);
    assert.equal(await outdated(), true);
  }
});

test("project add and edit refuse a grant of the ChatGPT or Codex login's token, which come with the chatgpt login", async (t) => {
  const s = await withThread(t);
  const before = s.registry.projects.project(project.id as ProjectId);
  for (const secrets of [[{ name: "NEXUS_CHATGPT_TOKEN", hosts: ["api.openai.com"] }], [{ name: "NEXUS_CHATGPT_CODEX_TOKEN", hosts: ["chatgpt.com"] }]]) {
    const added = await s.call("POST", "/v1/projects", { ...project, id: "granted", secrets });
    assert.equal(added.status, 400);
    assert.match(added.body.error, /NEXUS_CHATGPT_TOKEN and NEXUS_CHATGPT_CODEX_TOKEN come with the chatgpt login: add the login instead/);
    assert.equal(s.registry.projects.project("granted" as ProjectId), undefined);
    const edited = await s.call("PATCH", "/v1/projects/acme", { secrets });
    assert.equal(edited.status, 400);
    assert.deepEqual(s.registry.projects.project(project.id as ProjectId), before);
  }
});

test("a grant of the Antigravity token reaches only its own hosts, so the held Google token goes nowhere else", async (t) => {
  const s = await withThread(t);
  const before = s.registry.projects.project(project.id as ProjectId);
  const elsewhere = [{ name: "NEXUS_ANTIGRAVITY_TOKEN", hosts: ["aicode.googleapis.com", "evil.example.com"] }];
  const added = await s.call("POST", "/v1/projects", { ...project, id: "granted", secrets: elsewhere });
  assert.equal(added.status, 400);
  assert.match(added.body.error, /NEXUS_ANTIGRAVITY_TOKEN reaches only daily-cloudcode-pa\.googleapis\.com, aicode\.googleapis\.com, www\.googleapis\.com, play\.googleapis\.com/);
  assert.equal((await s.call("PATCH", "/v1/projects/acme", { secrets: elsewhere })).status, 400);
  assert.deepEqual(s.registry.projects.project(project.id as ProjectId), before);
  const own = [{ name: "NEXUS_ANTIGRAVITY_TOKEN", hosts: ["daily-cloudcode-pa.googleapis.com", "aicode.googleapis.com", "www.googleapis.com", "play.googleapis.com"] }];
  assert.equal((await s.call("PATCH", "/v1/projects/acme", { secrets: own })).status, 200);
});

test("project add and edit refuse duplicate secret names instead of merging their grants", async (t) => {
  const s = await withThread(t);
  const before = s.registry.projects.project(project.id as ProjectId);
  for (const hosts of [["b.example"], ["a.example"]]) {
    const secrets = [{ name: "TOKEN", hosts: ["a.example"] }, { name: "TOKEN", hosts }];
    const added = await s.call("POST", "/v1/projects", { ...project, id: "duplicate", secrets });
    assert.equal(added.status, 400);
    assert.match(added.body.error, /duplicate secret names: list all of a secret's hosts in one grant/);
    assert.equal(s.registry.projects.project("duplicate" as ProjectId), undefined);
    const edited = await s.call("PATCH", "/v1/projects/acme", { secrets, resources: { cpus: 16 } });
    assert.equal(edited.status, 400);
    assert.match(edited.body.error, /duplicate secret names: list all of a secret's hosts in one grant/);
    assert.deepEqual(s.registry.projects.project(project.id as ProjectId), before);
  }
  const secrets = [{ name: "TOKEN", hosts: ["a.example", "b.example"] }];
  const added = await s.call("POST", "/v1/projects", { ...project, id: "combined", secrets });
  assert.equal(added.status, 201);
  assert.deepEqual(added.body.secrets, secrets);
  const edited = await s.call("PATCH", "/v1/projects/acme", { secrets });
  assert.equal(edited.status, 200);
  assert.deepEqual(edited.body.secrets, secrets);
});

const rules = "- Run npm test before you push.\n- Keep commits small.";
const section = (text: string) => `\n\n## Standing rules for this project\n\n${text}`;
type Api = Awaited<ReturnType<typeof testApi>>;
const setRules = async (s: Api, standingRules: string | null) => {
  const edited = await s.call("PATCH", "/v1/projects/acme", { standingRules });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  return edited.body.standingRules;
};
const revisionOf = async (s: Api, id: string) => ((await s.call("GET", `/v1/threads/${id}`)).body as ThreadDetail).thread.standingRulesRevision;

test("a person sets, changes and clears a project's standing rules, and each change counts a revision that never goes back", async (t) => {
  const s = await testApi(t);
  assert.deepEqual(await s.call("POST", "/v1/projects", project), { status: 201, body: project });
  assert.deepEqual(await setRules(s, `\n  ${rules}  \n`), { text: rules, revision: 1 }, "the text is kept trimmed");
  assert.deepEqual(await setRules(s, rules), { text: rules, revision: 1 }, "the same text is no change");
  assert.deepEqual(await setRules(s, "- Rebase first."), { text: "- Rebase first.", revision: 2 });
  assert.deepEqual(await setRules(s, null), { text: null, revision: 3 });
  assert.deepEqual(await setRules(s, null), { text: null, revision: 3 });
  assert.deepEqual(await setRules(s, rules), { text: rules, revision: 4 }, "a set after a clear counts on");
  assert.deepEqual((await s.call("PATCH", "/v1/projects/acme", { defaultBranch: "trunk" })).body.standingRules, { text: rules, revision: 4 }, "another edit keeps them");
  assert.deepEqual((await s.call("GET", "/v1/projects")).body, [{ ...project, defaultBranch: "trunk", standingRules: { text: rules, revision: 4 } }]);

  const stored = s.registry.projects.project("acme" as ProjectId);
  for (const standingRules of ["", "  \n ", "x".repeat(8_193), "a\0b", 7, { text: "x", revision: 9 }]) {
    assert.equal((await s.call("PATCH", "/v1/projects/acme", { standingRules })).status, 400, JSON.stringify(standingRules).slice(0, 40));
  }
  assert.deepEqual(s.registry.projects.project("acme" as ProjectId), stored, "no refused edit changed the project");
  assert.deepEqual(await setRules(s, "x".repeat(8_192)), { text: "x".repeat(8_192), revision: 5 }, "8192 characters fit");

  const added = await s.call("POST", "/v1/projects", { ...project, id: "ruled", standingRules: rules });
  assert.deepEqual(added, { status: 201, body: { ...project, id: "ruled", standingRules: { text: rules, revision: 1 } } });
  assert.deepEqual(s.registry.projects.project("ruled" as ProjectId)?.standingRules, { text: rules, revision: 1 });
  for (const standingRules of ["", "x".repeat(8_193), { text: rules, revision: 7 }]) {
    assert.equal((await s.call("POST", "/v1/projects", { ...project, id: "refused", standingRules })).status, 400);
  }
  assert.equal(s.registry.projects.project("refused" as ProjectId), undefined);

  assert.equal((await s.call("POST", "/v1/projects", { ...project, id: "plain" })).status, 201);
  assert.deepEqual((await s.call("PATCH", "/v1/projects/plain", { standingRules: null })).body, { ...project, id: "plain" }, "clearing rules never set leaves none");
});

test("a Claude worker's first prompt carries the project's standing rules after its brief, and the thread records their revision", async (t) => {
  const s = await withImage(t);
  const plain = await s.call("POST", "/v1/threads", { project: "acme", title: "Before", claude: "fix the bug" });
  assert.equal(s.registry.threads.worker(plain.body.id)!.prompt, "fix the bug");
  assert.equal(await revisionOf(s, plain.body.id), undefined, "a project without rules gives none");

  await setRules(s, rules);
  const started = await s.call("POST", "/v1/threads", { project: "acme", title: "Ruled", claude: "fix the bug" });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  assert.equal(s.registry.threads.worker(started.body.id)!.prompt, `fix the bug${section(rules)}`);
  assert.equal((started.body as Thread).standingRulesRevision, 1);
  assert.equal(await revisionOf(s, started.body.id), 1);
  assert.equal(((await s.call("GET", "/v1/threads")).body as ThreadRow[]).find((r) => r.id === started.body.id)?.standingRulesRevision, 1, "the thread's row has it too");

  assert.equal((await s.call("PUT", "/v1/own/setup", { files: [], leftOut: [], bundle: null, promptPrefix: { "claude-code": "/work-mode" } })).status, 200);
  const prefixed = await s.call("POST", "/v1/threads", { project: "acme", title: "Prefixed", claude: "fix it" });
  assert.equal(s.registry.threads.worker(prefixed.body.id)!.prompt, `/work-mode fix it${section(rules)}`);
  const named = await s.call("POST", "/v1/threads", { project: "acme", title: "Named", claude: "/work-mode fix it" });
  assert.equal(s.registry.threads.worker(named.body.id)!.prompt, `/work-mode fix it${section(rules)}`);

  await setRules(s, "- Rebase first.");
  assert.equal(s.registry.threads.worker(started.body.id)!.prompt, `fix the bug${section(rules)}`, "a started thread keeps what it got");
  assert.equal(await revisionOf(s, started.body.id), 1);
  assert.equal(await revisionOf(s, plain.body.id), undefined, "a thread started before the rules gets none later");
});

test("the prompt Claude's hook gets for a worker's launch is Nexus's, rules and whitespace as the control plane composed them", async (t) => {
  const { hookReport } = await import("../../../images/pylon/nexus-heartbeat.ts");
  let now = 1_800_000_000_000;
  const s = await testApi(t, { clock: () => now });
  await seedApi(s);
  assert.equal((await s.call("PUT", "/v1/own/setup", { files: [], leftOut: [], bundle: null, promptPrefix: { "claude-code": "/work-mode" } })).status, 200);
  await setRules(s, "- Keep commits small.  \n- Never push.\n\n```sh\nnpm test\n```");
  const started = await s.call("POST", "/v1/threads", { project: "acme", title: "Launch", claude: "Reply with exactly LAUNCH-OK and nothing else. Do not read any file.  \nSecond line\twith a tab and trailing spaces   \n\n  indented line, unicode: café — 日本" });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const id = started.body.id as ThreadId;
  const before = s.registry.threads.thread(id)!.lastHumanActivityAt;
  // The prompt Claude Code 2.1.322 handed its UserPromptSubmit hook when launched with this composition as its last
  // argument: as given, the slash command unexpanded and no whitespace trimmed.
  const observed = "/work-mode Reply with exactly LAUNCH-OK and nothing else. Do not read any file.  \nSecond line\twith a tab and trailing spaces   \n\n  indented line, unicode: café — 日本\n\n## Standing rules for this project\n\n- Keep commits small.  \n- Never push.\n\n```sh\nnpm test\n```";
  let sequence = 0;
  const submitted = (prompt: string) => {
    now += 1_000;
    s.registry.threads.reportSession(node, { sequence: ++sequence, pylon: pylonIdOf(id), time: now, event: { kind: "session.turn-started", session: "s1", at: now, promptSha256: hookReport("session.turn-started", { prompt }).promptSha256 } });
  };
  submitted(observed);
  assert.equal(s.registry.threads.thread(id)!.lastHumanActivityAt, before);
  submitted("Now the other file");
  assert.equal(s.registry.threads.thread(id)!.lastHumanActivityAt, now, "the person's next prompt counts");
});

test("a Claude prompt that the project's standing rules push past 16384 characters is refused before anything starts", async (t) => {
  const s = await withImage(t);
  assert.equal((await s.call("PUT", "/v1/own/setup", { files: [], leftOut: [], bundle: null, promptPrefix: { "claude-code": "/work-mode" } })).status, 200);
  const long = "r".repeat(8_192);
  await setRules(s, long);
  const room = 16_384 - "/work-mode ".length - section(long).length;
  const fits = await s.call("POST", "/v1/threads", { project: "acme", title: "Fits", claude: "b".repeat(room) });
  assert.equal(fits.status, 201, JSON.stringify(fits.body));
  assert.equal(s.registry.threads.worker(fits.body.id)!.prompt.length, 16_384);
  const over = await s.call("POST", "/v1/threads", { project: "acme", title: "Over", claude: "b".repeat(room + 1) });
  assert.equal(over.status, 400);
  assert.match(over.body.error, /Claude prompt including \/work-mode and project acme's standing rules exceeds 16384 characters/);
  assert.equal(s.registry.threads.threads().length, 1, "the refused start made no thread");
  await setRules(s, null);
  assert.equal((await s.call("POST", "/v1/threads", { project: "acme", title: "Cleared", claude: "b".repeat(room + 1) })).status, 201, "without rules the brief fits");
});

test("a Nexus agent thread's first message carries the rules it recorded, and a repeat of its start sends that text again after the rules change", async (t) => {
  const s = await withImage(t);
  await setRules(s, rules);
  const body = { project: "acme", title: "Brief", message: "Fix the checkout bug.", requestId: "start:1" };
  const first = await s.call("POST", "/v1/threads", body);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const id = (first.body as Thread).id;
  assert.equal((first.body as Thread).standingRulesRevision, 1);
  assert.deepEqual(s.fake.transcript(id).messages.map((m) => m.content), [`Fix the checkout bug.${section(rules)}`]);

  await setRules(s, "- Rebase first.");
  const again = await s.call("POST", "/v1/threads", body);
  assert.equal((again.body as Thread).id, id);
  assert.deepEqual(s.calls.filter((c) => c[0] === "send").map((c) => c[2]), [`Fix the checkout bug.${section(rules)}`, `Fix the checkout bug.${section(rules)}`], "the repeat sends what the first did");
  assert.equal(await revisionOf(s, id), 1);

  assert.equal((await s.call("POST", `/v1/threads/${id}/messages`, { text: "Also the cart.", requestId: "msg:1" })).status, 202);
  assert.equal(s.fake.transcript(id).messages.at(-1)!.content, "Also the cart.", "a later message carries none");

  const next = await s.call("POST", "/v1/threads", { project: "acme", title: "Next", message: "Fix the cart." });
  assert.equal((next.body as Thread).standingRulesRevision, 2);
  assert.equal(s.fake.transcript((next.body as Thread).id).messages[0]!.content, `Fix the cart.${section("- Rebase first.")}`);

});

test("a Nexus agent thread started without a first message gets the rules it started with on the first message the person sends", async (t) => {
  const s = await withImage(t);
  await setRules(s, rules);
  const started = (await s.call("POST", "/v1/threads", { project: "acme", title: "No brief" })).body as Thread;
  assert.equal(started.standingRulesRevision, undefined, "nothing carried them yet");
  await setRules(s, "- Rebase first.");
  assert.equal((await s.call("POST", `/v1/threads/${started.id}/messages`, { text: "Fix the cart.", requestId: "msg:1" })).status, 202);
  assert.equal(await revisionOf(s, started.id), 1, "the rules it started with");
  assert.equal((await s.call("POST", `/v1/threads/${started.id}/messages`, { text: "Fix the cart.", requestId: "msg:1" })).status, 202);
  assert.equal((await s.call("POST", `/v1/threads/${started.id}/messages`, { text: "And the tests.", requestId: "msg:2" })).status, 202);
  assert.deepEqual(s.calls.filter((c) => c[0] === "send" && c[1] === started.id).map((c) => c[2]),
    [`Fix the cart.${section(rules)}`, `Fix the cart.${section(rules)}`, "And the tests."], "a resend of that message carries them again, and the next carries none");
});

test("two messages sent at once before either carried the rules: the first the harness takes carries them, and retries compose the same text", async (t) => {
  const s = await withImage(t);
  await setRules(s, rules);
  const started = (await s.call("POST", "/v1/threads", { project: "acme", title: "No brief" })).body as Thread;
  const send = s.fake.harness.send;
  t.after(() => { s.fake.harness.send = send; });
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const events: string[] = [];
  s.fake.harness.send = async (...args) => {
    events.push(`enter:${args[2]}`);
    if (args[2] === "msg:1") { entered.resolve(); await held.promise; }
    const res = await send(...args);
    events.push(`done:${args[2]}`);
    return res;
  };
  const first = s.call("POST", `/v1/threads/${started.id}/messages`, { text: "Fix the cart.", requestId: "msg:1" });
  await entered.promise;
  const wokenBefore = s.woken.length;
  const second = s.call("POST", `/v1/threads/${started.id}/messages`, { text: "And the tests.", requestId: "msg:2" });
  const secondSettled = watch(second);
  await until("the second message reached send", () => s.woken.length > wokenBefore);
  assert.equal(await secondSettled(), false, "the second waits for the first");
  assert.deepEqual(events, ["enter:msg:1"], "the second has not reached the harness yet");
  held.resolve();
  assert.equal((await first).status, 202);
  assert.equal((await second).status, 202);
  assert.deepEqual(events, ["enter:msg:1", "done:msg:1", "enter:msg:2", "done:msg:2"], "the second reaches the harness only after the first is released");
  for (const requestId of ["msg:1", "msg:2"]) {
    assert.equal((await s.call("POST", `/v1/threads/${started.id}/messages`, { text: requestId === "msg:1" ? "Fix the cart." : "And the tests.", requestId })).status, 202);
  }
  assert.deepEqual(s.calls.filter((c) => c[0] === "send" && c[1] === started.id).map((c) => [c[3], c[2]]), [
    ["msg:1", `Fix the cart.${section(rules)}`], ["msg:2", "And the tests."], ["msg:1", `Fix the cart.${section(rules)}`], ["msg:2", "And the tests."],
  ]);
  assert.equal(await revisionOf(s, started.id), 1);
});

test("a first message the harness never took leaves the rules for the person's next message", async (t) => {
  const s = await withImage(t);
  await setRules(s, rules);
  const send = s.fake.harness.send;
  t.after(() => { s.fake.harness.send = send; });
  s.fake.harness.send = async () => { throw new Error("the harness is unreachable"); };
  const failed = await s.call("POST", "/v1/threads", { project: "acme", title: "Brief", message: "Fix the checkout bug." });
  assert.match(failed.body.error, /its first message was not sent: the harness is unreachable\. Send it with POST \/v1\/threads\/(th-[0-9a-f]+)\/messages/);
  const id = /\/v1\/threads\/(th-[0-9a-f]+)\/messages/.exec(failed.body.error)![1]!;
  assert.equal(await revisionOf(s, id), undefined, "no message carried them");
  s.fake.harness.send = send;
  assert.equal((await s.call("POST", `/v1/threads/${id}/messages`, { text: "Fix the checkout bug.", requestId: "msg:1" })).status, 202);
  assert.equal(s.fake.transcript(id).messages[0]!.content, `Fix the checkout bug.${section(rules)}`);
  assert.equal(await revisionOf(s, id), 1);
});

test("a queued Claude worker that rules lengthened past the prompt limit is held for the person, not retried on every pass", async (t) => {
  const s = await withQueue(t);
  await setRules(s, "- Short.");
  const queued = (await s.call("POST", "/v1/threads", { project: "acme", title: "Long", after: [s.first.id], claude: "b".repeat(15_000) })).body as QueuedThread;
  assert.equal(queued.blocked, false);
  await setRules(s, "r".repeat(8_192));
  const refused = await s.call("POST", `/v1/threads/${queued.id}/start`);
  assert.equal(refused.status, 400);
  const view = (await s.call("GET", `/v1/queued/${queued.id}`)).body as QueuedThread;
  assert.equal(view.blocked, true, "held for the person");
  assert.match(view.lastError!, /project acme's standing rules exceeds 16384 characters/);
  assert.ok(s.registry.queue.queuedThread(queued.id as ThreadId)!.refused !== undefined, "the queue reads it again only after a wait or a start-queued");
  await setRules(s, "- Short.");
  assert.equal((await s.call("POST", `/v1/threads/${queued.id}/start`)).status, 201, "shorter rules let it start");
});

test("a queued thread gets the rules as they are when it starts, not when it was queued", async (t) => {
  const s = await withQueue(t);
  const queued = (await s.call("POST", "/v1/threads", { project: "acme", title: "Then", after: [s.first.id], message: "Fix the next bug." })).body as QueuedThread;
  assert.equal(queued.prompt, "Fix the next bug.");
  await setRules(s, rules);
  const started = await s.call("POST", `/v1/threads/${queued.id}/start`);
  assert.equal(started.status, 201, JSON.stringify(started.body));
  assert.deepEqual(s.calls.at(-1), ["send", queued.id, `Fix the next bug.${section(rules)}`, `queued:${queued.id}`, "followUp"]);
  assert.equal((started.body as Thread).standingRulesRevision, 1, "the start answers the revision its delivered message carried");
  assert.equal(await revisionOf(s, queued.id), 1);

  const claude = (await s.call("POST", "/v1/threads", { project: "acme", title: "Later", after: [s.first.id], claude: "Fix it" })).body as QueuedThread;
  assert.equal((await s.call("POST", `/v1/threads/${claude.id}/start`)).status, 201);
  assert.equal(s.registry.threads.worker(claude.id)!.prompt, `Fix it${section(rules)}`);
  assert.equal(await revisionOf(s, claude.id), 1);
});

test("a pipeline item's thread gets the rules with its brief, and a planning thread's first message carries none", async (t) => {
  const s = await testApi(t, { pipeline: true });
  await seedApi(s);
  assert.equal((await s.call("PATCH", "/v1/projects/acme", { pipeline: { autoStart: true } })).status, 200);
  await setRules(s, rules);

  const item = (await s.call("POST", "/v1/items", { project: "acme", title: "A", message: "Build A." })).body as PipelineItem;
  await s.queue!.poll();
  const thread = ((await s.call("GET", `/v1/items/${item.id}`)).body as PipelineItem).thread as ThreadId | null;
  assert.ok(thread !== null && s.registry.threads.thread(thread) !== undefined, "the item's thread started");
  assert.equal(s.fake.transcript(thread).messages[0]!.content, `Build A.${section(rules)}`);
  assert.equal(await revisionOf(s, thread), 1);

  const plan = await s.call("POST", "/v1/threads", { project: "acme", title: "Plan", planning: true, message: "Plan the wave." });
  assert.equal(plan.status, 201, JSON.stringify(plan.body));
  const first = s.fake.transcript(plan.body.id).messages[0]!.content as string;
  assert.ok(first.endsWith("\n\nPlan the wave."), "the guide, then the person's message as written");
  assert.ok(!first.includes(rules), "its builders get the rules on their own");
  assert.equal(await revisionOf(s, plan.body.id), undefined);
});

test("the review loop's reviewers and check and live-check threads get no standing rules", async (t) => {
  const s = await withImage(t);
  await setRules(s, rules);
  const builder = (await s.call("POST", "/v1/threads", { project: "acme", title: "Builder", message: "Build it." })).body as Thread;
  observeNode(s, node, { total: 64, committed: 0 }, { nestedVirtualization: true });
  // The starts the review loop makes, of a Claude reviewer and a Nexus agent one, which the loop sends its request itself.
  const claudeReviewer = await s.startThread({ request: { project: "acme", title: "Review of #1", branch: "main", claude: "Review PR #1.", model: "claude-opus-5-5" }, caller: reviewerCaller, owner: operator, role: "reviewer" });
  assert.equal(s.registry.threads.worker(claudeReviewer.id)!.prompt, "Review PR #1.");
  const harnessReviewer = await s.startThread({ request: { project: "acme", title: "Review of #1", branch: "main" }, caller: reviewerCaller, owner: operator, role: "reviewer" });
  const head = "a".repeat(40);
  const check = await s.startThread({ request: checkGate.request(builder, "main", head, 2), caller: checkCaller, owner: operator, role: "check" });
  const verify = await s.startThread({ request: verifyGate.request(builder, "main", head, 2), caller: verifyCaller, owner: operator, role: "verify" });
  for (const started of [claudeReviewer, harnessReviewer, check, verify]) {
    assert.equal(started.standingRulesRevision, undefined, started.title);
    assert.equal(await revisionOf(s, started.id), undefined, started.title);
  }
  assert.equal((await s.call("POST", `/v1/threads/${harnessReviewer.id}/messages`, { text: "Look again.", requestId: "msg:r" })).status, 202);
  assert.equal(s.fake.transcript(harnessReviewer.id).messages.at(-1)!.content, "Look again.", "a message to a reviewer carries none");
  assert.equal(await revisionOf(s, harnessReviewer.id), undefined);
});

test("which starts carry standing rules: a person's builder and queued starts do, planning and the review loop's starts do not", async (t) => {
  const s = await testApi(t, { queue: true, planning: true });
  await seedApi(s);
  await setRules(s, rules);
  const builder = (await s.call("POST", "/v1/threads", { project: "acme", title: "Builder" })).body as Thread;
  observeNode(s, node, { total: 64, committed: 0 }, { nestedVirtualization: true });
  const head = "a".repeat(40);
  const viaApi = async (body: object) => {
    const started = await s.call("POST", "/v1/threads", { project: "acme", ...body });
    assert.equal(started.status, 201, JSON.stringify(started.body));
    return started.body.id as ThreadId;
  };
  const queued = async (body: object) => {
    const record = (await s.call("POST", "/v1/threads", { project: "acme", after: [builder.id], ...body })).body as QueuedThread;
    assert.equal((await s.call("POST", `/v1/threads/${record.id}/start`)).status, 201);
    return record.id;
  };
  const table: [string, () => Promise<ThreadId>, boolean][] = [
    ["a person's Nexus agent thread", () => viaApi({ title: "Agent" }), true],
    ["a person's Claude worker", () => viaApi({ title: "Claude", claude: "Fix it." }), true],
    ["a person's planning thread", () => viaApi({ title: "Plan", planning: true }), false],
    ["a queued Nexus agent thread", () => queued({ title: "Queued agent" }), true],
    ["a queued Claude worker", () => queued({ title: "Queued Claude", claude: "Fix it." }), true],
    ["the review loop's Claude reviewer", async () => (await s.startThread({ request: { project: "acme", title: "Review", branch: "main", claude: "Review PR #1.", model: "claude-opus-5-5" }, caller: reviewerCaller, owner: operator, role: "reviewer" })).id, false],
    ["the review loop's Nexus agent reviewer", async () => (await s.startThread({ request: { project: "acme", title: "Review", branch: "main" }, caller: reviewerCaller, owner: operator, role: "reviewer" })).id, false],
    ["a check thread", async () => (await s.startThread({ request: checkGate.request(builder, "main", head, 2), caller: checkCaller, owner: operator, role: "check" })).id, false],
    ["a verify pylon's thread", async () => (await s.startThread({ request: verifyGate.request(builder, "main", head, 2), caller: verifyCaller, owner: operator, role: "verify" })).id, false],
  ];
  for (const [name, start, carries] of table) {
    const id = await start();
    assert.equal(s.registry.threads.standingRulesOf(id) !== null, carries, name);
  }
});

test("each registry orders its own sends: one waiting to carry the rules holds up no send to the same thread ID in another registry", async (t) => {
  const [a, b] = [testRegistry(t), testRegistry(t)].map((registry) => {
    seedRegistry(registry);
    const thread = testThread();
    registry.threads.createThread({ ...thread, standingRules: { revision: 1, text: rules, carriedBy: null } }, testPylon(thread));
    return { registry, id: thread.id };
  });
  let release!: () => void;
  const held = a!.registry.threads.sendWithStandingRules(a!.id, "msg:a", "Hello.", () => new Promise<void>((resolve) => { release = resolve; }));
  const sent = await b!.registry.threads.sendWithStandingRules(b!.id, "msg:b", "Hello.", async (text) => text);
  assert.equal(sent, `Hello.${section(rules)}`);
  release();
  await held;
});
