/** Project routes: add, edit, grants and the identity a pylon boots with. */
import { operator } from "./people.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Thread } from "./thread-store.ts";
import { githubTokenGrant } from "../protocol/secret-grants.ts";
import type { ImageId, ProjectId } from "../ids.ts";
import type { TailnetNodeId } from "../ids.ts";
import { project, image, laptop, testApi, withThread } from "../test-support/api-kit.ts";
import { testPr } from "../test-support/registry-kit.ts";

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

test("a project, an edit or a start that asks for less memory than a pylon VM boots with is refused with the floor's reason", async (t) => {
  const s = await testApi(t);
  const refusedWith = async (method: "POST" | "PATCH", path: string, body: unknown) => {
    const res = await s.call(method, path, body);
    assert.equal(res.status, 400, `${method} ${path}`);
    assert.match(res.body.error, /pylon VMs need at least 3 GiB: a 2 GiB Gondolin 0\.13\.0 guest hangs at boot on infra-testbench\n.*at resources\.memoryGiB/);
  };
  await refusedWith("POST", "/v1/projects", { ...project, resources: { ...project.resources, memoryGiB: 2 } });
  assert.deepEqual((await s.call("GET", "/v1/projects")).body, []);
  assert.equal((await s.call("POST", "/v1/projects", { ...project, resources: { ...project.resources, memoryGiB: 3 } })).status, 201, "the floor itself boots");
  await refusedWith("PATCH", "/v1/projects/acme", { resources: { memoryGiB: 2 } });
  await refusedWith("POST", "/v1/threads", { project: "acme", title: "Small", resources: { memoryGiB: 2 } });
  assert.equal(s.registry.threads.threads({ project: "acme" as Thread["project"] }).length, 0, "no thread was created");

  s.registry.projects.createProject({ ...project, id: "older" as ProjectId, resources: { ...project.resources, memoryGiB: 2 } } as never);
  const inherited = await s.call("POST", "/v1/threads", { project: "older", title: "Inherits 2 GiB" });
  assert.equal(inherited.status, 400, "a project stored before the floor cannot start a pylon at its size");
  assert.match(inherited.body.error, /^the pylon would get 2 GiB, but pylon VMs need at least 3 GiB: a 2 GiB Gondolin 0\.13\.0 guest hangs at boot/);
  assert.equal(s.registry.threads.threads({ project: "older" as Thread["project"] }).length, 0, "no thread was created");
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

test("project add and edit refuse a grant of the ChatGPT token, which comes with the chatgpt login", async (t) => {
  const s = await withThread(t);
  const before = s.registry.projects.project(project.id as ProjectId);
  const secrets = [{ name: "NEXUS_CHATGPT_TOKEN", hosts: ["api.openai.com"] }];
  const added = await s.call("POST", "/v1/projects", { ...project, id: "granted", secrets });
  assert.equal(added.status, 400);
  assert.match(added.body.error, /NEXUS_CHATGPT_TOKEN comes with the chatgpt login: add the login instead/);
  assert.equal(s.registry.projects.project("granted" as ProjectId), undefined);
  const edited = await s.call("PATCH", "/v1/projects/acme", { secrets });
  assert.equal(edited.status, 400);
  assert.deepEqual(s.registry.projects.project(project.id as ProjectId), before);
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
