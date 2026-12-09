import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { command, type Command } from "../foundation/exec.ts";
import { resolveLatest, resolveMain } from "./releases.ts";
import { tempDir } from "../test-support/kit.ts";

test("deploy main resolves the tip of exactly the release branch, and names a branch the repository lacks", async (t) => {
  const remote = await tempDir("nexus-releases-", t);
  const git = (...args: string[]) => command("git", args, remote);
  await git("init", "-q", "-b", "main");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "on main");
  const main = await git("rev-parse", "HEAD");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "on multiplayer");
  const multiplayer = await git("rev-parse", "HEAD");
  await git("branch", "multiplayer");
  await git("branch", "aaa/refs/heads/main");
  await git("reset", "-q", "--hard", main);
  assert.equal(await resolveMain("main", remote), main, "a branch whose name ends in refs/heads/main is not main");
  assert.equal(await resolveMain("multiplayer", remote), multiplayer);
  await assert.rejects(resolveMain("release", remote), /has no branch release/);
});

test("deploy main resolves the tip of the release repository it is given, so a fork deploys from itself", async (t) => {
  const dir = await tempDir("nexus-releases-fork-", t);
  const git = (...args: string[]) => command("git", args, dir);
  const commit = (message: string) => git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-C", "work", "commit", "-q", "--allow-empty", "-m", message);
  await git("init", "-q", "-b", "main", "work");
  await commit("upstream");
  await git("clone", "-q", "--bare", "work", "upstream.git");
  await commit("only in the fork");
  await git("clone", "-q", "--bare", "work", "fork.git");
  const upstream = await git("-C", "upstream.git", "rev-parse", "main");
  const fork = await git("-C", "fork.git", "rev-parse", "main");
  assert.notEqual(fork, upstream);
  assert.equal(await resolveMain("main", `${dir}/fork.git`), fork);
  assert.equal(await resolveMain("main", `${dir}/upstream.git`), upstream);
});

test("deploy latest resolves the newest release tag on the release branch to its commit, never the branch's tip", async (t) => {
  const remote = await tempDir("nexus-releases-latest-", t);
  const git = (...args: string[]) => command("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], remote);
  const commit = async (message: string) => {
    await git("commit", "-q", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const resolvesTo = async (expected: string, why: string) => {
    const resolved = await resolveLatest("main", remote);
    assert.equal(resolved, expected, why);
    assert.equal(await git("cat-file", "-t", resolved), "commit");
  };
  await git("init", "-q", "-b", "main");
  await commit("before any release");
  await assert.rejects(resolveLatest("main", remote), { kind: "missing", message: /has no release tag on main/ });
  const lightweight = await commit("v1.9.0");
  await git("tag", "v1.9.0");
  await commit("after v1.9.0");
  await resolvesTo(lightweight, "a lightweight tag names its commit");
  const annotated = await commit("v1.10.0");
  await git("tag", "-a", "-m", "v1.10.0", "v1.10.0");
  assert.equal(await git("cat-file", "-t", "v1.10.0"), "tag");
  await commit("after v1.10.0");
  await resolvesTo(annotated, "an annotated tag resolves to the commit on its ^{} line, and v1.10.0 is newer than v1.9.0");
  await git("checkout", "-q", "-b", "side");
  await commit("only on side");
  await git("tag", "-a", "-m", "v2.0.0", "v2.0.0");
  await git("tag", "v1.11.0-rc.1", "main");
  await git("checkout", "-q", "main");
  await resolvesTo(annotated, "a tag off the release branch, and one that is not numbers, are no release");
});

test("deploy latest starts no git maintenance, which would still write into the repository it removes", async (t) => {
  const remote = await tempDir("nexus-releases-maintenance-", t);
  const trace = join(await tempDir("nexus-releases-trace-", t), "trace");
  const git = (...args: string[]) => command("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], remote);
  await git("init", "-q", "-b", "main");
  await git("commit", "-q", "--allow-empty", "-m", "v1.0.0");
  await git("tag", "v1.0.0");
  const traced: Command = (program, args, cwd, timeoutMs) => command("env", [`GIT_TRACE=${trace}`, program, ...args], cwd, timeoutMs);
  assert.equal(await resolveLatest("main", remote, traced), await git("rev-parse", "HEAD"));
  const spawned = (await readFile(trace, "utf8")).split("\n").filter((line) => line.includes("run_command:"));
  assert.ok(spawned.some((line) => line.includes("upload-pack")), "the trace records what the fetch ran");
  assert.deepEqual(spawned.filter((line) => /maintenance run|gc --auto/.test(line)), []);
});
