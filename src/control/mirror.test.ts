import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { parseSmartHttpRefs, projectMirror } from "./mirror.ts";
import { setupHashOf } from "./templates.ts";
import type { RemoteProject } from "./project.ts";
import type { NodeName, ProjectId } from "../foundation/ids.ts";
import { tempDir } from "../test-support/kit.ts";

const dir = await tempDir("nexus-mirror-test-");

const origin = join(dir, "origin");
const git = async (...args: string[]) => (await promisify(execFile)("git", ["-C", origin, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args])).stdout.trim();
await mkdir(join(origin, ".nexus"), { recursive: true });
await git("init", "--quiet", "--initial-branch=main");
// As GitHub does, so the fetch leaves blobs out.
await git("config", "uploadpack.allowFilter", "true");
await writeFile(join(origin, ".nexus", "setup"), "#!/bin/sh\nnpm ci\n", { mode: 0o755 });
await git("add", ".");
await git("commit", "--quiet", "-m", "setup");
const first = await git("rev-parse", "HEAD");
await writeFile(join(origin, ".nexus", "setup"), "#!/bin/sh\nnpm ci && npm run build\n", { mode: 0o755 });
await git("commit", "--quiet", "-am", "build in setup");
await git("checkout", "--quiet", "-b", "bare-branch");
await git("rm", "--quiet", "-r", ".nexus");
await git("commit", "--quiet", "-m", "no setup");
await git("checkout", "--quiet", "main");
await git("checkout", "--quiet", "-b", "locks");
await writeFile(join(origin, "package-lock.json"), '{"lockfileVersion":3}\n');
await writeFile(join(origin, "README.md"), "one\n");
await git("add", ".");
await git("commit", "--quiet", "-m", "lockfile");
const lockedOnce = await git("rev-parse", "HEAD");
await writeFile(join(origin, "README.md"), "two\n");
await git("commit", "--quiet", "-am", "readme only");
const readmeChanged = await git("rev-parse", "HEAD");
await writeFile(join(origin, "package-lock.json"), '{"lockfileVersion":3,"packages":{}}\n');
await git("commit", "--quiet", "-am", "lockfile only");
const lockChanged = await git("rev-parse", "HEAD");
await writeFile(join(origin, "__proto__"), "one\n");
await git("add", ".");
await git("commit", "--quiet", "-m", "a file named __proto__");
const protoOnce = await git("rev-parse", "HEAD");
await writeFile(join(origin, "__proto__"), "two\n");
await git("commit", "--quiet", "-am", "__proto__ only");
const protoChanged = await git("rev-parse", "HEAD");
await git("checkout", "--quiet", "main");

const project: RemoteProject = {
  id: "acme" as ProjectId, repoUrl: pathToFileURL(origin).href, defaultBranch: "main", defaultNode: "rj-firebat" as NodeName,
  resources: { cpus: 2, memoryGiB: 4, diskGiB: 10 }, allowedHosts: [], secrets: [], logins: [], preSetup: null,
};
const mirror = projectMirror({ githubToken: null });

test("a branch resolves to its tip and the object ID of .nexus/setup there", async () => {
  assert.deepEqual(await mirror.setupInputs(project, { branch: "main" }), { commit: await git("rev-parse", "main"), setupBlob: await git("rev-parse", "main:.nexus/setup") });
});

test("a commit without .nexus/setup has none", async () => {
  assert.deepEqual(await mirror.setupInputs(project, { branch: "bare-branch" }), { commit: await git("rev-parse", "bare-branch"), setupBlob: null });
});

test("a full commit ID resolves to itself, though no branch ends there", async () => {
  assert.deepEqual(await mirror.setupInputs(project, { commit: first }), { commit: first, setupBlob: await git("rev-parse", `${first}:.nexus/setup`) });
});

test("reads that run at once each get their own ref's commit", async () => {
  const refs = ["main", "bare-branch", "main", "bare-branch"];
  const read = await Promise.all(refs.map((branch) => mirror.setupInputs(project, { branch })));
  assert.deepEqual(read.map((r) => r?.commit), await Promise.all(refs.map((branch) => git("rev-parse", branch))));
});

test("a branch the remote does not have reads as none, and a commit it does not have still fails with git's reason", async () => {
  assert.equal(await mirror.setupInputs(project, { branch: "gone" }), null);
  await assert.rejects(mirror.setupInputs(project, { commit: "0".repeat(40) }), /^Error: git fetch exited 128: /);
});

test("an SSH or other non-HTTPS remote is refused before git runs, whatever keys or agent the control plane's user has", async () => {
  for (const repoUrl of ["git@github.com:ramtin/acme.git", "ssh://git@10.255.255.1/ramtin/acme.git", "git://10.255.255.1/acme.git"]) {
    await assert.rejects(mirror.setupInputs({ ...project, repoUrl }, { branch: "main" }), new RegExp(`^Error: the control plane reads only https:// remotes, and holds no SSH key for ${repoUrl}$`));
  }
});

test("git's stderr over several lines is told on one line, after the subcommand and its exit code", async () => {
  const missing = { ...project, repoUrl: pathToFileURL(join(dir, "missing")).href };
  await assert.rejects(mirror.setupInputs(missing, { branch: "main" }), (err: Error) => {
    assert.match(err.message, /^git ls-remote exited 128: fatal: .*does not appear to be a git repository fatal: Could not read from remote repository\. Please make sure/);
    assert.doesNotMatch(err.message, /\n/);
    return true;
  });
});

test("an aborted read rejects, though the commit was read before", async () => {
  await assert.rejects(mirror.setupInputs(project, { branch: "main" }, AbortSignal.abort()), { name: "AbortError" });
  await mirror.setupInputs(project, { commit: first });
  await assert.rejects(mirror.setupInputs(project, { commit: first }, AbortSignal.abort()), { name: "AbortError" });
});

/** Runs `read` with git tracing each process into a directory of its own, and counts the fetches git ran. */
async function fetchesDuring(read: () => Promise<unknown>): Promise<number> {
  const traces = await tempDir("nexus-mirror-trace-");
  const before = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = traces;
  try {
    await read();
  } finally {
    if (before === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = before;
  }
  let fetches = 0;
  for (const file of await readdir(traces)) {
    const events = (await readFile(join(traces, file), "utf8")).split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as { event: string; name?: string });
    if (events.some((e) => e.event === "cmd_name" && e.name === "fetch")) fetches++;
  }
  return fetches;
}

test("two reads of one commit fetch it once, and a branch fetches again only once its tip moves", async () => {
  const fresh = projectMirror({ githubToken: null });
  const atFirst = { commit: first, setupBlob: await git("rev-parse", `${first}:.nexus/setup`) };
  assert.equal(await fetchesDuring(async () => assert.deepEqual(await fresh.setupInputs(project, { commit: first }), atFirst)), 1);
  assert.equal(await fetchesDuring(async () => assert.deepEqual(await fresh.setupInputs(project, { commit: first }), atFirst)), 0);

  await git("checkout", "--quiet", "-b", "moving", first);
  assert.equal(await fetchesDuring(async () => assert.deepEqual(await fresh.setupInputs(project, { branch: "moving" }), atFirst)), 0, "a branch at a commit already read only lists the remote");
  await writeFile(join(origin, ".nexus", "setup"), "#!/bin/sh\nnpm ci --moved\n", { mode: 0o755 });
  await git("commit", "--quiet", "-am", "move the branch");
  await git("checkout", "--quiet", "main");
  const moved = { commit: await git("rev-parse", "moving"), setupBlob: await git("rev-parse", "moving:.nexus/setup") };
  assert.equal(await fetchesDuring(async () => assert.deepEqual(await fresh.setupInputs(project, { branch: "moving" }), moved)), 1);
  assert.equal(await fetchesDuring(async () => assert.deepEqual(await fresh.setupInputs(project, { branch: "moving" }), moved)), 0);
});

test("a branch is matched by its whole name, not by a longer ref that ends in it", async () => {
  await git("branch", "nested/refs/heads/solo", "bare-branch");
  assert.equal(await mirror.setupInputs(project, { branch: "solo" }), null);
});

test("a listed template input keys the template: a commit that changes only it gets a new key, and one that changes an unlisted file keeps it", async () => {
  const listing: RemoteProject = { ...project, templateInputs: ["package-lock.json", "no/such/file"] };
  const keyAt = async (commit: string, at = listing) => setupHashOf(at, (await mirror.setupInputs(at, { commit }))!);
  assert.deepEqual(await mirror.setupInputs(listing, { commit: lockedOnce }), {
    commit: lockedOnce, setupBlob: await git("rev-parse", `${lockedOnce}:.nexus/setup`),
    inputBlobs: { "package-lock.json": await git("rev-parse", `${lockedOnce}:package-lock.json`), "no/such/file": null },
  });
  assert.equal(await keyAt(readmeChanged), await keyAt(lockedOnce), "README.md is not listed");
  assert.notEqual(await keyAt(lockChanged), await keyAt(readmeChanged), "package-lock.json is listed");
  assert.equal(await keyAt(lockChanged), await keyAt(lockChanged), "an absent path reads the same every time");
  assert.equal(await keyAt(lockChanged, project), await keyAt(lockedOnce, project), "a project that lists nothing keys on .nexus/setup alone");
  assert.equal(await keyAt(lockedOnce, { ...project, templateInputs: [] }), setupHashOf(project, { commit: lockedOnce, setupBlob: await git("rev-parse", `${lockedOnce}:.nexus/setup`) }), "an empty list keeps the key a project had before it listed any");
});

test("a template input named __proto__ keys the template like any other path", async () => {
  const listing: RemoteProject = { ...project, templateInputs: ["__proto__"] };
  const keyAt = async (commit: string) => setupHashOf(listing, (await mirror.setupInputs(listing, { commit }))!);
  assert.notEqual(await keyAt(protoChanged), await keyAt(protoOnce));
});

test("a commit read before its project listed a template input is read again for the new list", async () => {
  const fresh = projectMirror({ githubToken: null });
  assert.equal((await fresh.setupInputs(project, { commit: lockedOnce }))?.inputBlobs, undefined);
  const listing: RemoteProject = { ...project, templateInputs: ["package-lock.json"] };
  assert.deepEqual((await fresh.setupInputs(listing, { commit: lockedOnce }))?.inputBlobs, { "package-lock.json": await git("rev-parse", `${lockedOnce}:package-lock.json`) });
});

test("concurrent reads of the same uncached commit share one git fetch", async () => {
  const fresh = projectMirror({ githubToken: null });
  const listing: RemoteProject = { ...project, templateInputs: ["package-lock.json"] };
  const fetches = await fetchesDuring(async () => {
    const [a, b, c] = await Promise.all([
      fresh.setupInputs(listing, { commit: lockedOnce }),
      fresh.setupInputs(listing, { commit: lockedOnce }),
      fresh.setupInputs(listing, { commit: lockedOnce }),
    ]);
    assert.deepEqual(a, b);
    assert.deepEqual(b, c);
  });
  assert.equal(fetches, 1);
});

test("parseSmartHttpRefs extracts exact branch tips, handles UTF-8 byte lengths, and rejects non-smart payloads", () => {
  const pkt = (line: string) => {
    const bytes = Buffer.from(line, "utf8");
    return Buffer.concat([Buffer.from((bytes.length + 4).toString(16).padStart(4, "0"), "ascii"), bytes]);
  };
  const flush = Buffer.from("0000", "ascii");
  const shaA = "a".repeat(40);
  const shaB = "b".repeat(40);
  const shaUtf = "c".repeat(40);
  const body = Buffer.concat([
    pkt("# service=git-upload-pack\n"),
    flush,
    pkt(`${shaA} HEAD\0multi_ack thin-pack side-band\n`),
    pkt(`${shaA} refs/heads/main\n`),
    pkt(`${shaB} refs/heads/nested/refs/heads/solo\n`),
    pkt(`${shaUtf} refs/heads/café\n`),
    flush,
  ]);
  assert.equal(parseSmartHttpRefs(body, "refs/heads/main"), shaA);
  assert.equal(parseSmartHttpRefs(body, "refs/heads/café"), shaUtf);
  assert.equal(parseSmartHttpRefs(body, "refs/heads/solo"), null, "matches exact ref name only");
  assert.equal(parseSmartHttpRefs(body, "refs/heads/missing"), null);

  const emptyRepo = Buffer.concat([
    pkt("# service=git-upload-pack\n"),
    flush,
    pkt(`${"0".repeat(40)} capabilities^{}\0agent=git/2.47\n`),
    flush,
  ]);
  assert.equal(parseSmartHttpRefs(emptyRepo, "refs/heads/main"), null);
  assert.equal(parseSmartHttpRefs(Buffer.from("<html>not git</html>"), "refs/heads/main"), undefined);
  assert.equal(parseSmartHttpRefs(Buffer.from("001e# service=git-upload-pack"), "refs/heads/main"), undefined, "truncated pkt-line falls back");
});
