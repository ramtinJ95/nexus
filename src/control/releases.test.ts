import assert from "node:assert/strict";
import { test } from "node:test";
import { command } from "../deploy/install.ts";
import { resolveMain } from "./releases.ts";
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
