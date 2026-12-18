/**
 * nexus project and nexus item, against the control plane's real API with a fake harness behind it. src/test-
 * support/cli-kit.ts says when a test runs the CLI in its own process and when as a child.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PipelineItem } from "../contract/projects.ts";
import type { Thread } from "../contract/threads.ts";
import type { Project } from "../contract/projects.ts";
import { defaultProjectResources } from "../contract/projects-parse.ts";
import type { ProjectId } from "../foundation/ids.ts";
import { deadPort } from "../test-support/kit.ts";
import { cli, node, laptop, phone, project, setup } from "../test-support/cli-kit.ts";
import { alice, twoPeople } from "../test-support/api-kit.ts";

test("project remove keeps history, lists it only with --all, and reports refusals", async (t) => {
  const s = await setup(t);
  const started = await s.json(["start", "--project", "acme", "--title", "Keep history"]);
  assert.equal((await s.nexus(["project", "remove", "acme"])).code, 5);
  await s.nexus(["archive", started.id]);
  const removed = await s.nexus(["project", "remove", "acme"]);
  assert.deepEqual([removed.code, removed.stdout, removed.stderr], [0, "Removed project acme. Thread history and usage are kept; its GitHub repository is unchanged.\n", ""]);
  assert.deepEqual(await s.json(["projects"]), []);
  const all = await s.json(["projects", "--all"]);
  assert.equal(all.length, 1);
  assert.equal(all[0].removed.by, laptop);
  assert.match((await s.nexus(["projects", "--all"])).stdout, /acme \(removed\)/);
  assert.match((await s.nexus(["project", "show", "acme"])).stdout, /Removed by .*History is kept/);
  assert.deepEqual(await s.json(["project", "show", "acme"]), all[0]);
  assert.deepEqual(await s.json(["project", "remove", "acme"]), all[0]);
  assert.equal((await s.json(["show", started.id])).thread.status, "archived");
  assert.equal((await s.nexus(["project", "remove", "missing"])).code, 4);
  assert.equal((await s.nexus(["project", "remove"])).code, 64);
  assert.equal((await s.nexus(["start", "--project", "acme", "--title", "No"])).code, 5);
});

test("project add sizes a project at 2 CPUs, 3 GiB of memory and 10 GiB of disk, and each size flag overrides its own field", async (t) => {
  const s = await setup(t);
  const repo = "https://github.com/octocat/Hello-World.git";
  assert.deepEqual((await s.json(["project", "add", "plain", repo, "--node", node])).resources, { cpus: 2, memoryGiB: 3, diskGiB: 10 });
  assert.deepEqual((await s.json(["project", "add", "big", repo, "--node", node, "--memory", "6"])).resources, { cpus: 2, memoryGiB: 6, diskGiB: 10 });
  assert.deepEqual((await s.json(["project", "add", "wide", repo, "--node", node, "--cpus", "4"])).resources, { cpus: 4, memoryGiB: 3, diskGiB: 10 });
  assert.deepEqual(s.registry.projects.project("big" as ProjectId)?.resources, { cpus: 2, memoryGiB: 6, diskGiB: 10 });
});

test("project add creates a project with the contract's defaults or its flags, and maps the API's refusals", async (t) => {
  const s = await setup(t);
  const repo = "https://github.com/octocat/Hello-World.git";
  const added = await s.nexus(["project", "add", "hello", repo, "--node", node]);
  assert.deepEqual([added.code, added.stdout, added.stderr], [0, `Added project hello (${repo}) on ${node}\n`, ""]);
  assert.deepEqual(s.registry.projects.project("hello" as ProjectId), {
    id: "hello", repoUrl: repo, defaultBranch: "main", defaultNode: node,
    resources: { cpus: 2, memoryGiB: 3, diskGiB: 10 }, allowedHosts: [], secrets: [], logins: [], preSetup: null,
  }, "an unflagged project gets main, 2 CPUs, 3 GiB of memory and 10 GiB of disk");
  assert.deepEqual(s.registry.projects.project("hello" as ProjectId)?.resources, defaultProjectResources, "the resources the dashboard's new-project dialog gives");

  const custom = await s.json([
    "project", "add", "custom", "git@github.com:octocat/Spoon-Knife.git", "--node", node, "--branch", "dev", "--cpus", "4", "--memory", "8", "--disk", "20",
    "--allow-host", "registry.npmjs.org", "--login", "claude", "--allow-host", "api.stripe.com", "--login", "chatgpt",
  ]);
  assert.deepEqual(custom, {
    id: "custom", repoUrl: "git@github.com:octocat/Spoon-Knife.git", defaultBranch: "dev", defaultNode: node,
    resources: { cpus: 4, memoryGiB: 8, diskGiB: 20 }, allowedHosts: ["registry.npmjs.org", "api.stripe.com"], secrets: [], logins: ["claude", "chatgpt"], preSetup: null,
  }, "--json prints the created project, with each repeated flag's values in order");
  assert.deepEqual(s.registry.projects.project("custom" as ProjectId), custom);
  assert.deepEqual((await s.json(["projects"])).map((p: Project) => p.id).toSorted(), ["acme", "custom", "hello"]);

  const fails = async (args: readonly string[], code: number, error: Record<string, unknown>, overrides?: Record<string, string>) => {
    const res = await s.nexus([...args, "--json"], overrides);
    assert.equal(res.code, code, `${args.join(" ")}: ${res.stderr}`);
    assert.equal(res.stdout, "");
    const reported = JSON.parse(res.stderr);
    assert.deepEqual(Object.fromEntries(Object.keys(error).map((k) => [k, reported[k]])), error);
  };
  await fails(["project", "add", "hello", repo, "--node", node], 5, { kind: "conflict", status: 409, error: "project hello exists" });
  await fails(["project", "add", "other", repo, "--node", "nowhere"], 64, { kind: "invalid", status: 400, error: "no node nowhere" });
  await fails(["project", "add", "Not_An_Id", repo, "--node", node], 64, { kind: "invalid", status: 400 });
  await fails(["project", "add", "other", "https://", "--node", node], 64, { kind: "invalid", status: 400 });
  await fails(["project", "add", "other", repo, "--node", node, "--login", "gemini"], 64, { kind: "invalid", status: 400 });
  await fails(["project", "add", "other", repo, "--node", node, "--cpus", "two"], 64, { kind: "invalid", status: null, error: "--cpus takes a whole number, got two" });
  await fails(["project", "add"], 64, { kind: "invalid", status: null, error: "project add takes 1 to 2 arguments, got 0" });
  await fails(["project", "other"], 64, { kind: "invalid", status: null, error: "unknown command project other" });
  assert.deepEqual(s.registry.projects.projects().map((p) => p.id).toSorted(), ["acme", "custom", "hello"], "no refused project was created");

  const spread = await s.nexus(["project", "add", "spread", repo]);
  assert.deepEqual([spread.code, spread.stdout, spread.stderr], [0, `Added project spread (${repo}) on auto\n`, ""]);
  assert.equal(s.registry.projects.project("spread" as ProjectId)!.defaultNode, "auto", "without --node its threads boot where they fit best");
});

test("project add --scratch makes a project with no repository, --secret grants each NAME:HOST in order, and start cannot pin its commit", async (t) => {
  const s = await setup(t);
  const added = await s.nexus(["project", "add", "sketch", "--scratch", "--node", node, "--secret", "GH_TOKEN:api.github.com,github.com", "--secret", "EXA_API_KEY:api.exa.ai"]);
  assert.deepEqual([added.code, added.stdout, added.stderr], [0, `Added scratch project sketch on ${node}\n`, ""]);
  assert.deepEqual(s.registry.projects.project("sketch" as ProjectId), {
    id: "sketch", repoUrl: null, defaultBranch: "main", defaultNode: node, resources: { cpus: 2, memoryGiB: 3, diskGiB: 10 }, allowedHosts: [],
    secrets: [{ name: "GH_TOKEN", hosts: ["api.github.com", "github.com"] }, { name: "EXA_API_KEY", hosts: ["api.exa.ai"] }], logins: [], preSetup: null,
  });
  assert.match((await s.nexus(["projects"])).stdout, /^Project +Node +Branch +Review +Pipeline +Repository$[^]*^sketch +rj-firebat +main +auto review off +pipeline off +scratch$/m);

  const pinned = await s.nexus(["start", "--project", "sketch", "--title", "x", "--commit", "abc123", "--json"]);
  assert.equal(pinned.code, 64);
  assert.deepEqual((({ kind, status, error }) => ({ kind, status, error }))(JSON.parse(pinned.stderr)), { kind: "invalid", status: 400, error: "project sketch is a scratch project, so it has no commit to check out" });

  // Through a proxy nothing listens on, so each of these fails before it sends a request.
  const offline = { NEXUS_SOCKS: `127.0.0.1:${await deadPort(t)}` };
  const refused = async (args: readonly string[], error: string) => {
    const res = await s.nexus(["project", "add", "other", ...args, "--node", node, "--json"], offline);
    assert.deepEqual([res.code, res.stdout], [64, ""], `${args.join(" ")}: ${res.stderr}`);
    assert.deepEqual((({ kind, status, error }) => ({ kind, status, error }))(JSON.parse(res.stderr)), { kind: "invalid", status: null, error }, args.join(" "));
    return res.stderr;
  };
  const either = "project add takes a <repo-url> or --scratch, and not both";
  await refused(["https://github.com/octocat/Hello-World.git", "--scratch"], either);
  await refused([], either);
  const grant = "--secret takes NAME:HOST[,HOST...], an upper-case name and lower-case hostnames, such as GH_TOKEN:api.github.com,github.com. The value stays in each node's secret file";
  assert.doesNotMatch(await refused(["--scratch", "--secret", "GH_TOKEN=ghp_pastedbymistake"], grant), /ghp_pastedbymistake/, "a pasted token is not repeated");
  for (const malformed of ["gh_token:github.com", "GH_TOKEN:", "GH_TOKEN:github.com,", "GH_TOKEN:ghp_pastedbymistake", "GH_TOKEN:GitHub.com"]) {
    await refused(["--scratch", "--secret", malformed], grant);
  }
  assert.deepEqual(s.registry.projects.projects().map((p) => p.id).toSorted(), ["acme", "sketch"], "no refused project was created");
});

test("project edit replaces supplied grants and preserves omitted settings", async (t) => {
  const repo = "https://github.com/example/repo.git";
  const s = await setup(t);
  await s.nexus(["project", "add", "editable", repo, "--node", node]);
  const changed = await s.nexus(["project", "edit", "editable", "--login", "claude", "--secret", "CLAUDE_CODE_OAUTH_TOKEN:api.anthropic.com", "--git-name", "Example Person", "--git-email", "person@example.com", "--json"]);
  assert.equal(changed.code, 0, changed.stderr);
  const p = JSON.parse(changed.stdout);
  assert.deepEqual(p.secrets, [{ name: "CLAUDE_CODE_OAUTH_TOKEN", hosts: ["api.anthropic.com"] }]);
  assert.equal(p.repoUrl, repo);
  assert.equal(p.defaultNode, node);
  assert.equal((await s.nexus(["project", "edit", "editable", "--secret", "TOKEN:*.example.com"])).code, 64);
  assert.equal((await s.json(["project", "edit", "editable", "--node", "auto"])).defaultNode, "auto");
  assert.match((await s.nexus(["projects"])).stdout, /^editable +auto +main/m);
  const cleared = await s.nexus(["project", "edit", "editable", "--clear-secrets", "--clear-git-identity", "--json"]);
  assert.equal(cleared.code, 0, cleared.stderr);
  assert.deepEqual(JSON.parse(cleared.stdout).secrets, []);
  assert.equal(JSON.parse(cleared.stdout).gitIdentity, null);
});

test("project edit turns reviews of its own on and off, and projects shows who turned them on", async (t) => {
  const s = await setup(t);
  await s.nexus(["project", "add", "auto", "--scratch", "--node", node]);
  assert.match((await s.nexus(["projects"])).stdout, new RegExp(`^auto +${node} +main +auto review off +pipeline off +scratch$`, "m"));
  assert.equal((await s.nexus(["project", "edit", "auto", "--auto-review", "always"])).code, 64);
  const landing = await s.nexus(["project", "edit", "auto", "--auto-review", "land"]);
  assert.equal(landing.stdout, `Updated project auto, auto review and land, for ${laptop}, pipeline off. Existing threads keep their boot settings and grants; start a new thread to apply them.\n`);
  assert.match((await s.nexus(["projects"])).stdout, new RegExp(`^auto +${node} +main +auto review and land, for ${laptop} +pipeline off +scratch$`, "m"));
  assert.deepEqual((await s.json(["project", "edit", "auto", "--auto-review", "review"])).autoReview, { mode: "review", enabledBy: laptop });
  const yolo = await s.nexus(["project", "edit", "auto", "--auto-review", "yolo"]);
  assert.equal(yolo.stdout, `Updated project auto, auto review and land, waiving holds, for ${laptop}, pipeline off. Existing threads keep their boot settings and grants; start a new thread to apply them.\n`);
  assert.match((await s.nexus(["project", "show", "auto"])).stdout, new RegExp(`^auto review and land, waiving holds, for ${laptop}, pipeline off$`, "m"));
  assert.equal((await s.json(["project", "edit", "auto", "--auto-review", "off"])).autoReview, undefined);
  const added = await s.nexus(["project", "add", "overnight", "--scratch", "--node", node, "--auto-review", "yolo"]);
  assert.equal(added.stdout, `Added scratch project overnight on ${node}, auto review and land, waiving holds, for ${laptop}\n`);
  assert.equal((await s.nexus(["project", "add", "bad", "--scratch", "--node", node, "--auto-review", "always"])).code, 64);
  assert.doesNotMatch((await s.nexus(["projects"])).stdout, /^bad /m, "an invalid value is refused before the add");
  s.callAs(phone);
  const refused = await s.nexus(["project", "add", "phoned", "--scratch", "--node", node, "--auto-review", "yolo"]);
  assert.equal(refused.code, 3);
  assert.match(refused.stderr, /^nexus: Added project phoned, but its auto review was not set: .*only deployers may.*\. Set it with nexus project edit phoned --auto-review/m);
});

test("project add and edit cap the rounds of reviews that start on their own at 1 to 5, an edit that does not name it keeps it, and project show says it", async (t) => {
  const s = await setup(t);
  const added = await s.nexus(["project", "add", "capped", "--scratch", "--node", node, "--review-rounds", "4"]);
  assert.equal(added.stdout, `Added scratch project capped on ${node}, auto review off, at most 4 rounds a pull request\n`);
  for (const [bad, why] of [["0", />=1\n.*reviewRounds/], ["6", /<=5\n.*reviewRounds/], ["three", /--review-rounds takes a whole number, got three/]] as const) {
    const refused = await s.nexus(["project", "edit", "capped", "--review-rounds", bad]);
    assert.equal(refused.code, 64, bad);
    assert.match(refused.stderr, why, bad);
  }
  assert.equal((await s.nexus(["project", "add", "uncapped", "--scratch", "--node", node, "--review-rounds", "6"])).code, 64);
  assert.doesNotMatch((await s.nexus(["projects"])).stdout, /^uncapped /m, "an add with a limit past 5 adds nothing");
  const edited = await s.nexus(["project", "edit", "capped", "--auto-review", "review", "--review-rounds", "3"]);
  assert.equal(edited.stdout, `Updated project capped, auto review, set by ${laptop}, at most 3 rounds a pull request, pipeline off. Existing threads keep their boot settings and grants; start a new thread to apply them.\n`);
  assert.equal((await s.json(["project", "edit", "capped", "--node", node])).reviewRounds, 3, "an edit that does not name it keeps it");
  assert.match((await s.nexus(["project", "show", "capped"])).stdout, new RegExp(`^auto review, set by ${laptop}, at most 3 rounds a pull request, pipeline off$`, "m"));
  assert.equal((await s.json(["project", "show", "capped"])).reviewRounds, 3);
  assert.match((await s.nexus(["config", "show", "--project", "capped"])).stdout, /^Review rounds before one that starts on its own needs your word: 3, from the project$/m);
  assert.match((await s.nexus(["config", "show"])).stdout, /^Review rounds before one that starts on its own needs your word: 5, from the default$/m);
  const dropped = await s.nexus(["project", "edit", "capped", "--review-rounds", "default"]);
  assert.match(dropped.stdout, new RegExp(`^Updated project capped, auto review, set by ${laptop}, pipeline off\\. `));
  assert.equal((await s.json(["project", "show", "capped"])).reviewRounds, undefined);
  assert.match((await s.nexus(["config", "show", "--project", "capped"])).stdout, /: 5, from the default$/m);
  assert.equal((await s.json(["project", "add", "plain", "--scratch", "--node", node, "--review-rounds", "default"])).reviewRounds, undefined, "a new project has no limit to drop");
});

test("project edit sets which pull requests get an independent second reviewer on Claude Opus 5.5, and project show says it", async (t) => {
  const s = await setup(t);
  await s.nexus(["project", "add", "second", "--scratch", "--node", node]);
  for (const bad of ["yes", "lines=0", "reserved,reserved", "lines=1,lines=2", "lines"]) assert.equal((await s.nexus(["project", "edit", "second", "--second-reviewer", bad])).code, 64, bad);
  const on = await s.nexus(["project", "edit", "second", "--second-reviewer", "on"]);
  assert.equal(on.stdout, "Updated project second, auto review off, pipeline off, an independent second reviewer for a pull request with a reserved path hold or at least 150 changed lines, on Claude Opus 5.5 unless a seat names another model. Existing threads keep their boot settings and grants; start a new thread to apply them.\n");
  assert.deepEqual((await s.json(["project", "edit", "second", "--second-reviewer", "lines=400"])).secondReview, { always: false, lines: 400, reserved: false });
  assert.deepEqual((await s.json(["project", "edit", "second", "--second-reviewer", "always"])).secondReview, { always: true });
  assert.match((await s.nexus(["project", "show", "second"])).stdout, /^an independent second reviewer for every pull request, on Claude Opus 5.5 unless a seat names another model$/m);
  assert.deepEqual((await s.json(["project", "edit", "second", "--node", node])).secondReview, { always: true }, "an edit that does not name it keeps it");
  assert.equal((await s.json(["project", "edit", "second", "--second-reviewer", "off"])).secondReview, undefined);
  assert.doesNotMatch((await s.nexus(["project", "show", "second"])).stdout, /second reviewer/);
});

test("project edit seats the project's reviewers over the install's, changes only the seats it names, and project show says them", async (t) => {
  const s = await setup(t);
  await s.nexus(["project", "add", "seated", "--scratch", "--node", node]);
  for (const [flag, bad] of [["--reviewer-agent", "claude"], ["--reviewer-agent", "none"], ["--reviewer-agent", "claude-code:"], ["--second-reviewer-agent", "nexus"], ["--second-reviewer-agent", "other-family"]] as const) {
    assert.equal((await s.nexus(["project", "edit", "seated", flag, bad])).code, 64, `${flag} ${bad}`);
  }
  assert.match((await s.nexus(["project", "edit", "seated", "--second-reviewer-agent", "nexus"])).stderr, /--second-reviewer-agent takes none, claude-code\[:MODEL\] or default/);
  const set = await s.nexus(["project", "edit", "seated", "--reviewer-agent", "claude-code:claude-sonnet-5-5", "--second-reviewer-agent", "none"]);
  assert.equal(set.stdout, "Updated project seated, auto review off, pipeline off, seats: reviewer Claude Code on claude-sonnet-5-5, second reviewer none. Existing threads keep their boot settings and grants; start a new thread to apply them.\n");
  assert.deepEqual((await s.json(["project", "edit", "seated", "--reviewer-agent", "nexus"])).roles, { reviewer: { agent: "nexus" }, secondReviewer: null }, "a flag changes only its own seat");
  assert.deepEqual((await s.json(["project", "edit", "seated", "--node", node])).roles, { reviewer: { agent: "nexus" }, secondReviewer: null }, "an edit that names no seat keeps them");
  assert.match((await s.nexus(["project", "show", "seated"])).stdout, /^seats: reviewer the Nexus agent, second reviewer none$/m);
  assert.deepEqual((await s.json(["project", "edit", "seated", "--reviewer-agent", "other-family", "--second-reviewer-agent", "claude-code"])).roles, { reviewer: { rule: "other-family" }, secondReviewer: { agent: "claude-code" } });
  assert.deepEqual((await s.json(["project", "edit", "seated", "--second-reviewer-agent", "default"])).roles, { reviewer: { rule: "other-family" } });
  assert.match((await s.nexus(["project", "edit", "seated", "--reviewer-agent", "default"])).stdout, /, the install's reviewer seats\. /);
  assert.doesNotMatch((await s.nexus(["project", "show", "seated"])).stdout, /seats/);
});

test("project edit sets the files that key the project's templates, project show lists them, and a path outside the repository is refused", async (t) => {
  const s = await setup(t);
  await s.nexus(["project", "add", "keyed", "https://github.com/example/repo.git", "--node", node]);
  assert.deepEqual((await s.json(["project", "edit", "keyed", "--template-input", "package-lock.json", "--template-input", "web/package-lock.json"])).templateInputs, ["package-lock.json", "web/package-lock.json"]);
  assert.match((await s.nexus(["project", "show", "keyed"])).stdout, /^template inputs: package-lock\.json, web\/package-lock\.json$/m);
  assert.deepEqual((await s.json(["project", "edit", "keyed", "--node", node])).templateInputs, ["package-lock.json", "web/package-lock.json"], "an edit that does not name them keeps them");
  for (const bad of ["/etc/passwd", "../x", "a//b", "a/", "./a"]) assert.equal((await s.nexus(["project", "edit", "keyed", "--template-input", bad])).code, 64, bad);
  assert.equal((await s.nexus(["project", "edit", "keyed", "--template-input", "a", "--template-input", "a"])).code, 64, "a path listed twice");
  assert.equal((await s.nexus(["project", "edit", "keyed", "--template-input", "a", "--clear-template-inputs"])).code, 64);
  assert.deepEqual((await s.json(["project", "edit", "keyed", "--clear-template-inputs"])).templateInputs, []);
  assert.doesNotMatch((await s.nexus(["project", "show", "keyed"])).stdout, /template inputs/);
});

test("project add and edit set standing rules from a file or stdin, edit clears them, and project show and show print them", async (t) => {
  const s = await setup(t);
  const dir = await mkdtemp(join(tmpdir(), "nexus-rules-"));
  t.after(() => rm(dir, { recursive: true }));
  const file = join(dir, "rules.md");
  await writeFile(file, "- Run npm test before you push.\n");
  const added = await s.nexus(["project", "add", "ruled", "--scratch", "--node", node, "--rules-file", file]);
  assert.deepEqual([added.code, added.stdout, added.stderr], [0, `Added scratch project ruled on ${node}, with standing rules\n`, ""]);
  const ruled = () => s.registry.projects.project("ruled" as ProjectId)!;
  assert.deepEqual(ruled().standingRules, { text: "- Run npm test before you push.", revision: 1 });

  const show = await s.nexus(["project", "show", "ruled"]);
  assert.deepEqual([show.code, show.stdout], [0, [
    "ruled: scratch",
    `node ${node}, branch main, 2 CPUs, 3 GiB memory, 10 GiB disk`,
    "hosts: none. logins: none. secrets: none",
    "auto review off, pipeline off",
    "",
    "Standing rules, revision 1:",
    "",
    "- Run npm test before you push.",
    "",
  ].join("\n")]);
  assert.deepEqual(await s.json(["project", "show", "ruled"]), ruled(), "--json prints the project");

  const piped = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(process.execPath, [cli, "project", "edit", "ruled", "--rules-file", "-"], { env: s.env() }, (err, stdout, stderr) => {
      resolve({ code: err === null ? 0 : (err as { code: number }).code, stdout, stderr });
    });
    child.stdin!.end("- Keep commits small.\n");
  });
  assert.equal(piped.code, 0, piped.stderr);
  assert.match(piped.stdout, / Builder threads started from now get its standing rules, revision 2\.\n$/);
  assert.deepEqual(ruled().standingRules, { text: "- Keep commits small.", revision: 2 }, "- reads stdin");

  const thread: Thread = await s.json(["start", "--project", "ruled", "--message", "Fix the build"]);
  assert.equal(s.fake.transcript(thread.id).messages[0]!.content, "Fix the build\n\n## Standing rules for this project\n\n- Keep commits small.");
  assert.match((await s.nexus(["show", thread.id])).stdout, /^standing rules: revision 2 of the project's, sent with its first message$/m);

  const fails = async (args: readonly string[], code: number, error: Record<string, unknown>) => {
    const res = await s.nexus([...args, "--json"]);
    assert.deepEqual([res.code, res.stdout], [code, ""], `${args.join(" ")}: ${res.stderr}`);
    const reported = JSON.parse(res.stderr);
    assert.deepEqual(Object.fromEntries(Object.keys(error).map((k) => [k, reported[k]])), error, args.join(" "));
  };
  await fails(["project", "edit", "ruled", "--rules-file", file, "--clear-rules"], 64, { kind: "invalid", status: null, error: "--clear-rules conflicts with --rules-file" });
  await fails(["project", "edit", "ruled", "--rules-file", join(dir, "missing.md")], 64, { kind: "invalid", status: null });
  await writeFile(join(dir, "empty.md"), "\n");
  await fails(["project", "edit", "ruled", "--rules-file", join(dir, "empty.md")], 64, { kind: "invalid", status: 400 });
  await fails(["project", "show", "nope"], 4, { kind: "not-found", status: null, error: "no project nope" });
  assert.deepEqual(ruled().standingRules, { text: "- Keep commits small.", revision: 2 }, "no refused edit changed the rules");

  assert.deepEqual((await s.json(["project", "edit", "ruled", "--clear-rules"])).standingRules, { text: null, revision: 3 });
  assert.match((await s.nexus(["project", "show", "ruled"])).stdout, /\n\nNo standing rules, cleared at revision 3\.\n$/);
  assert.match((await s.nexus(["project", "show", "acme"])).stdout, /\n\nNo standing rules\.\n$/);

  const inProcEdit = await s.nexus(["project", "edit", "ruled", "--rules-file", "-"], undefined, "- From injected stdin.\n");
  assert.equal(inProcEdit.code, 0, inProcEdit.stderr);
  assert.deepEqual(ruled().standingRules, { text: "- From injected stdin.", revision: 4 }, "edit --rules-file - reads io.stdin");
  const inProcAdd = await s.nexus(["project", "add", "ruled-stdin", "--scratch", "--node", node, "--rules-file", "-"], undefined, "- Added from injected stdin.\n");
  assert.equal(inProcAdd.code, 0, inProcAdd.stderr);
  assert.deepEqual(s.registry.projects.project("ruled-stdin" as ProjectId)!.standingRules, { text: "- Added from injected stdin.", revision: 1 }, "add --rules-file - reads io.stdin");
});

test("concurrent project edits preserve independently changed resources", async (t) => {
  const s = await setup(t);
  assert.equal((await s.nexus(["project", "add", "concurrent", "--scratch", "--node", node, "--cpus", "1", "--memory", "3", "--disk", "10"])).code, 0);
  const before = s.proxy.connects.length;
  const edits = await Promise.all([
    s.nexus(["project", "edit", "concurrent", "--cpus", "4"]),
    s.nexus(["project", "edit", "concurrent", "--memory", "8"]),
  ]);
  for (const result of edits) assert.equal(result.code, 0, result.stderr);
  assert.equal(s.proxy.connects.length - before, 4, "each edit reads health, then sends only its PATCH, without reading the project first");
  const projects = await s.json(["projects"]);
  assert.deepEqual(projects.find((p: Project) => p.id === "concurrent").resources, { cpus: 4, memoryGiB: 8, diskGiB: 10 });
});

test("project add and edit exit 64 for duplicate secret names and explain how to combine hosts", async (t) => {
  const s = await setup(t);
  const before = s.registry.projects.project(project.id);
  for (const args of [
    ["project", "add", "duplicate", "--scratch", "--node", node],
    ["project", "edit", project.id],
  ]) {
    const result = await s.nexus([...args, "--secret", "TOKEN:a.example", "--secret", "TOKEN:b.example", "--json"]);
    assert.equal(result.code, 64);
    const error = JSON.parse(result.stderr);
    assert.equal(error.status, 400);
    assert.match(error.error, /duplicate secret names: list all of a secret's hosts in one grant/);
  }
  assert.equal(s.registry.projects.project("duplicate" as ProjectId), undefined);
  assert.deepEqual(s.registry.projects.project(project.id), before);
  const added = await s.json(["project", "add", "combined", "--scratch", "--node", node, "--secret", "TOKEN:a.example,b.example"]);
  assert.deepEqual(added.secrets, [{ name: "TOKEN", hosts: ["a.example", "b.example"] }]);
  const edited = await s.json(["project", "edit", project.id, "--secret", "TOKEN:a.example,b.example"]);
  assert.deepEqual(edited.secrets, added.secrets);
});

test("item add lines up items behind each other, project edit --pipeline decides whether they start on their own, and items and item show say each one's phase", async (t) => {
  const s = await setup(t, { queue: true });
  const off = await s.nexus(["item", "add", "--project", "acme", "--message", "Build A"]);
  assert.deepEqual([off.code, off.stderr], [5, "nexus: the pipeline does not run for project acme. nexus project edit acme --pipeline start turns it on\n"]);
  assert.equal((await s.nexus(["item", "add", "--project", "acme", "--title", "No brief"])).code, 64);
  assert.equal((await s.nexus(["project", "edit", "acme", "--pipeline", "sometimes"])).code, 64);
  assert.match((await s.nexus(["project", "edit", "acme", "--pipeline", "approve"])).stdout, /^Updated project acme, auto review off, pipeline waits for approval\./);
  assert.match((await s.nexus(["projects"])).stdout, /^acme\s+rj-firebat\s+main\s+auto review off\s+pipeline waits for approval\s/m);

  const added = await s.nexus(["item", "add", "--project", "acme", "--message", "Build A\nwith tests"]);
  assert.equal(added.code, 0, added.stderr);
  const [a] = s.registry.pipeline.items();
  assert.equal(added.stdout, `Added ${a!.id} to acme: Build A. It is held: project acme waits for the person to approve each item: nexus item approve ${a!.id}.\n`);
  const b: PipelineItem = await s.json(["item", "add", "--project", "acme", "--title", "B", "--claude", "Build B", "--model", "claude-sonnet-5-5", "--after", a!.id]);
  assert.deepEqual([b.worker, b.model, b.brief, b.after, b.phase.kind], ["worker", "claude-sonnet-5-5", "Build B", [a!.id], "planned"]);
  assert.equal((await s.nexus(["item", "add", "--project", "acme", "--message", "x", "--after", "it-000000000000"])).code, 4);

  const approved = await s.nexus(["item", "approve", a!.id]);
  assert.equal(approved.code, 0, approved.stderr);
  const thread = s.registry.queue.queuedThread(s.registry.queue.queuedThreads()[0]!.id)!;
  assert.match(approved.stdout, new RegExp(`^Approved ${a!.id}\\. It is (queued|building): `));
  assert.equal(thread.message, "Build A\nwith tests", "the brief is the queued thread's first message");
  const cancelled = await s.nexus(["item", "cancel", b.id]);
  assert.equal(cancelled.stdout, `Cancelled ${b.id}. It will never become a thread.\n`);
  assert.equal((await s.nexus(["item", "cancel", a!.id])).code, 5, "an item that is a thread is cancelled by archiving its thread");

  const rows = (await s.nexus(["items"])).stdout;
  assert.match(rows, new RegExp(`^${a!.id}\\s+(queued|building)\\s+.+\\s+${thread.id}\\s+acme\\s+\\S+ ago \\(.+\\)\\s+Build A$`, "m"));
  assert.doesNotMatch(rows, new RegExp(b.id), "a cancelled item is listed only with --all");
  assert.match((await s.nexus(["items", "--all"])).stdout, new RegExp(`^${b.id}\\s+cancelled\\s+cancelled by nLAPTOP\\s+no thread yet\\s`, "m"));
  assert.deepEqual((await s.json(["items", "--project", "other"])), []);
  const shown = (await s.nexus(["item", "show", b.id])).stdout;
  assert.equal(shown, [
    `${b.id}  B`, "project: acme", "phase: cancelled, cancelled by nLAPTOP", "thread: none yet", "worker: Claude worker, model claude-sonnet-5-5", `after: ${a!.id}`, "brief: Build B",
    shown.split("\n")[7], "",
  ].join("\n"));
  assert.match(shown.split("\n")[7]!, /^added by nLAPTOP \S+ ago \(\d{4}-\d\d-\d\d \d\d:\d\d\)$/);
  assert.equal((await s.nexus(["item", "show", "it-000000000000"])).code, 4);
});

const ghNote = "Template builds clone with this project's GH_TOKEN, the value each node holds, which should be a read-only token. No engineer's pylon gets it, and each uses its owner's own login from nexus login instead, though api.github.com and github.com still join the allowlist.";

test("on a shared install project show, edit and add say what a grant an owner brings does, and a solo install says nothing new", async (t) => {
  const s = await setup(t, { people: twoPeople });
  s.callAs(alice);
  s.registry.projects.createProject({ ...project, id: "granted" as ProjectId, secrets: [{ name: "GH_TOKEN", hosts: ["api.github.com", "github.com"] }] });
  const shown = await s.nexus(["project", "show", "granted"]);
  assert.equal(shown.code, 0, shown.stderr);
  assert.match(shown.stdout, /^hosts: none\. logins: none\. secrets: GH_TOKEN\n(.*)$/m, "a project that named the grant before this change shows the note");
  assert.equal(shown.stdout.split("\n").find((line) => line.startsWith("Template builds")), ghNote);

  const edited = await s.nexus(["project", "edit", "acme", "--secret", "GH_TOKEN:api.github.com,github.com", "--secret", "NPM_TOKEN:registry.npmjs.org"]);
  assert.equal(edited.code, 0, edited.stderr);
  assert.match(edited.stdout, /^Updated project acme, .*\n(.*)\n$/);
  assert.equal(edited.stdout.trimEnd().split("\n").at(-1), ghNote, "the edit prints one note, for GH_TOKEN and not NPM_TOKEN");

  const added = await s.nexus(["project", "add", "fresh", "https://github.com/example/repo.git", "--node", node, "--secret", "GH_TOKEN:api.github.com,github.com"]);
  assert.equal(added.stdout, `Added project fresh (https://github.com/example/repo.git) on ${node}\n${ghNote}\n`);
  assert.doesNotMatch((await s.nexus(["project", "show", "acme"])).stdout.replace(ghNote, ""), /Template builds/, "the note is printed once");

  const solo = await setup(t);
  solo.registry.projects.createProject({ ...project, id: "granted" as ProjectId, secrets: [{ name: "GH_TOKEN", hosts: ["api.github.com", "github.com"] }] });
  assert.doesNotMatch((await solo.nexus(["project", "show", "granted"])).stdout, /Template builds/, "a solo install's show prints no note");
  assert.doesNotMatch((await solo.nexus(["project", "edit", "granted", "--branch", "next"])).stdout, /Template builds/, "nor its edit");
  assert.ok(!("ownerGrantNotes" in await solo.json(["project", "show", "granted"])), "and its JSON is as before");
});
