import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { coreHome, tempDir, unixSockets } from "../test-support/kit.ts";
import { bootHooks, commitMissing, repoInitCommand, setupRemoved, templateCheckout } from "./pylon-boot.ts";
import { chatgptTokenGrant } from "../protocol/secret-grants.ts";
import { bakedDotfilesDir, home } from "../../images/pylon/nexus-contract.ts";
import type { BootInputs } from "../protocol/spawn.ts";
import type { PylonId } from "../ids.ts";

const run = promisify(execFile);
const git = (cwd: string, ...args: string[]) => run("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-C", cwd, ...args]).then((r) => r.stdout.trim());
const sh = (script: string) => run("sh", ["-c", script]).then(() => 0, (err: { code: number }) => err.code);

test("a template boot's checkout of a commit a force-push took off its remote fails at once as final", async (t) => {
  const dir = await tempDir("nexus-pylon-boot-", t);
  const [remote, work, template] = ["remote.git", "work", "template"].map((name) => join(dir, name)) as [string, string, string];
  await run("git", ["init", "--quiet", "--bare", "--initial-branch=main", remote]);
  await run("git", ["clone", "--quiet", remote, work]);
  await git(work, "commit", "--quiet", "--allow-empty", "-m", "base");
  await git(work, "push", "--quiet", "origin", "HEAD:main", "HEAD:feature");
  await run("git", ["clone", "--quiet", remote, template]);
  await git(work, "commit", "--quiet", "--allow-empty", "-m", "round head");
  await git(work, "push", "--quiet", "origin", "HEAD:feature");
  const roundHead = await git(work, "rev-parse", "HEAD");
  await git(work, "commit", "--quiet", "--amend", "--allow-empty", "-m", "rebased");
  await git(work, "push", "--quiet", "--force", "origin", "HEAD:feature");
  await git(remote, "reflog", "expire", "--expire=now", "--all");
  await git(remote, "gc", "--quiet", "--prune=now");
  const newHead = await git(work, "rev-parse", "HEAD");

  const checkout = (commit: string) => sh(templateCheckout({ kind: "clone", url: remote, checkout: { branch: "feature", commit } }, template));
  const outage = join(dir, "upload-pack");
  await writeFile(outage, `#!/bin/sh\nif [ -e "$0.used" ]; then echo 'The requested URL returned error: 503' >&2; exit 128; fi\ntouch "$0.used"; exec git-upload-pack "$@"\n`, { mode: 0o755 });
  await git(template, "config", "remote.origin.uploadpack", outage);
  assert.equal(await checkout(roundHead), 1, "a fetch of the commit that failed in an outage may pass");
  await git(template, "config", "--unset", "remote.origin.uploadpack");
  assert.equal(await checkout(roundHead), commitMissing, "the round's head is on no ref of the remote");
  assert.equal(setupRemoved("pylon-th-check" as PylonId, true, `Setup exited ${commitMissing}`, "", commitMissing).code, "setup-failed", "no retry boots it again");
  assert.equal(setupRemoved("pylon-th-check" as PylonId, true, "Setup exited 128", "", 128).code, "backend", "a fetch that failed is retried");
  assert.equal(await checkout(newHead), 0);
  assert.equal(await git(template, "rev-parse", "HEAD"), newHead);
});

test("a fresh clone and a template checkout fetch the pylon's branch and commit, never a large branch beside it, and a branch gone from the remote leaves its commit", async (t) => {
  const dir = await tempDir("nexus-pylon-boot-", t);
  const [remote, work, template, fresh, orphan] = ["remote.git", "work", "template", "fresh", "orphan"].map((name) => join(dir, name)) as [string, string, string, string, string];
  await run("git", ["init", "--quiet", "--bare", "--initial-branch=main", remote]);
  await run("git", ["clone", "--quiet", remote, work]);
  await git(work, "commit", "--quiet", "--allow-empty", "-m", "base");
  await git(work, "push", "--quiet", "origin", "HEAD:main");
  await run("git", ["clone", "--quiet", remote, template]);
  await git(work, "commit", "--quiet", "--allow-empty", "-m", "head");
  await git(work, "push", "--quiet", "origin", "HEAD:main");
  const head = await git(work, "rev-parse", "HEAD");
  // As the media branch that filled the disk: 32 MiB of random bytes that compress to nothing.
  await git(work, "checkout", "--quiet", "--orphan", "pr-assets");
  await run("sh", ["-c", `head -c 33554432 /dev/urandom > ${join(work, "assets.bin")}`]);
  await git(work, "add", "assets.bin");
  await git(work, "commit", "--quiet", "-m", "assets");
  await git(work, "push", "--quiet", "origin", "HEAD:pr-assets");
  const assets = await git(work, "rev-parse", "HEAD:assets.bin");
  const holds = (repo: string, object: string) => sh(`git -C ${repo} cat-file -e ${object}`).then((code) => code === 0);
  const url = `file://${remote}`;

  assert.equal(await sh(repoInitCommand({ kind: "clone", url, checkout: { branch: "main", commit: "origin/main" } }, fresh)), 0);
  assert.equal(await sh(templateCheckout({ kind: "clone", url, checkout: { branch: "main", commit: head } }, template)), 0);
  for (const repo of [fresh, template]) {
    assert.equal(await git(repo, "rev-parse", "HEAD"), head);
    assert.equal(await holds(repo, assets), false, `${repo} fetched the large branch`);
    await git(repo, "push", "--quiet", "origin", "HEAD:refs/heads/nexus/fix");
    assert.equal(await git(repo, "rev-parse", "origin/nexus/fix"), head, "a push records its remote-tracking branch, which the pylon's outputs read");
    await git(repo, "fetch", "--quiet", "origin", "pr-assets");
    assert.equal(await holds(repo, assets), true, "a branch asked for by name is fetched");
  }
  assert.equal(await sh(repoInitCommand({ kind: "clone", url, checkout: { branch: "deleted", commit: head } }, orphan)), 0, "a branch the remote lost leaves its commit to fetch");
  assert.equal(await git(orphan, "rev-parse", "HEAD"), head);
});

test("a template checkout skips the network fetch when its tracking ref is already at the target commit", async (t) => {
  const dir = await tempDir("nexus-template-skip-fetch-", t);
  const [remote, template] = ["remote.git", "template"].map((name) => join(dir, name)) as [string, string];
  await run("git", ["init", "--quiet", "--initial-branch=main", remote]);
  await run("git", ["-C", remote, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "--allow-empty", "-m", "base"]);
  const head = await git(remote, "rev-parse", "HEAD");
  await run("git", ["clone", "--quiet", remote, template]);
  const forbidFetch = join(dir, "forbid-upload-pack");
  await writeFile(forbidFetch, "#!/bin/sh\necho 'unexpected fetch' >&2\nexit 99\n", { mode: 0o755 });
  await git(template, "config", "remote.origin.uploadpack", forbidFetch);
  const cmd = templateCheckout({ kind: "clone", url: remote, checkout: { branch: "main", commit: head } }, template);
  const { stdout } = await run("sh", ["-c", cmd]);
  assert.doesNotMatch(stdout, /no fetch of main/, "did not attempt a fetch");
  assert.equal(await git(template, "rev-parse", "HEAD"), head);
  assert.equal(await git(template, "rev-parse", "refs/nexus/base"), head);
});

test("a template checkout warns when setup's packages may be stale and the repository has no resume hook", async (t) => {
  const dir = await tempDir("nexus-template-deps-", t);
  for (const resume of [false, true]) {
    const remote = join(dir, `remote-${resume}`);
    const template = join(dir, `template-${resume}`);
    await run("git", ["init", "--quiet", "--initial-branch=main", remote]);
    await writeFile(join(remote, "package-lock.json"), "old lockfile\n");
    if (resume) {
      await mkdir(join(remote, ".nexus"));
      await writeFile(join(remote, ".nexus/resume"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    await git(remote, "add", ".");
    await git(remote, "commit", "--quiet", "-m", "template setup inputs");
    const old = await git(remote, "rev-parse", "HEAD");
    await run("git", ["clone", "--quiet", remote, template]);
    await mkdir(join(template, "node_modules"));
    await writeFile(join(template, "node_modules/installed-lock"), "old lockfile\n");
    await writeFile(join(remote, "package-lock.json"), "new lockfile\n");
    await git(remote, "commit", "--quiet", "-am", "add dependencies");
    const head = await git(remote, "rev-parse", "HEAD");
    const command = templateCheckout({ kind: "clone", url: remote, checkout: { branch: "feature", commit: head } }, template);
    const { stdout } = await run("sh", ["-c", command]);
    if (resume) assert.doesNotMatch(stdout, /dependencies may be stale/);
    else {
      assert.match(stdout, /dependencies may be stale/);
      assert.ok(stdout.includes(old) && stdout.includes(head), "the warning names the template's checkout and the new one");
      assert.match(stdout, /no .nexus\/resume/);
    }
    assert.equal(await readFile(join(template, "package-lock.json"), "utf8"), "new lockfile\n");
    assert.equal(await readFile(join(template, "node_modules/installed-lock"), "utf8"), "old lockfile\n", "checkout must not pretend to install anything");
    const same = await run("sh", ["-c", command]);
    assert.doesNotMatch(same.stdout, /dependencies may be stale/, "an unchanged checkout needs no warning");
  }
});

test("a boot pulls the dotfiles repository it names when the remote moved, and keeps the image's baked layer without one or when the pull fails", async (t) => {
  const dir = await tempDir("nexus-dotfiles-pull-", t);
  const [baked, remote] = [join(dir, "baked"), join(dir, "remote")];
  for (const [repo, layer] of [[baked, "baked"], [remote, "pulled"]] as const) {
    await run("git", ["init", "--quiet", "--initial-branch=main", repo]);
    await writeFile(join(repo, "install"), `#!/bin/sh\necho ${layer} > ../layer\n`, { mode: 0o755 });
    await git(repo, "add", "install");
    await git(repo, "commit", "--quiet", "-m", layer);
  }
  const [bakedAt, remoteAt] = [await git(baked, "rev-parse", "--short", "HEAD"), await git(remote, "rev-parse", "--short", "HEAD")];
  // A git that records each command it is asked for, so a boot shows whether it fetched.
  const [bin, asked] = [join(dir, "bin"), join(dir, "asked")];
  await mkdir(bin);
  await writeFile(join(bin, "git"), `#!/bin/sh\necho "$*" >> ${asked}\nexec ${(await run("sh", ["-c", "command -v git"])).stdout.trim()} "$@"\n`, { mode: 0o755 });
  let boots = 0;
  const boot = async (dotfiles: BootInputs["dotfiles"], user = join(dir, `home-${boots++}`)) => {
    await mkdir(join(user, ".nexus"), { recursive: true });
    await writeFile(asked, "");
    const hook = bootHooks({ network: { allowedHosts: [], secrets: [] }, ...dotfiles === undefined ? {} : { dotfiles } })[0]!
      .replaceAll(bakedDotfilesDir, baked).replaceAll(home, user);
    const { stdout } = await run("bash", ["-c", `runuser() { bash -c "$4"; }; ${hook}`], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    return {
      log: stdout.trim().split("\n").filter((line) => line.startsWith("dotfiles:")), layer: await run("cat", [join(user, ".nexus/layer")]).then((r) => r.stdout.trim()),
      fetched: (await readFile(asked, "utf8")).split("\n").some((line) => / fetch /.test(line)),
    };
  };
  assert.deepEqual(await boot(undefined), { log: [`dotfiles: no repository is set, keeping ${bakedAt}`, "dotfiles: installed"], layer: "baked", fetched: false });
  const pulled = join(dir, "home-pulled");
  assert.deepEqual(await boot({ repo: remote, ref: "main" }, pulled), { log: [`dotfiles: pulled ${remote} main at ${remoteAt}`, "dotfiles: installed"], layer: "pulled", fetched: true });
  assert.deepEqual(await boot({ repo: remote, ref: "main" }, pulled), { log: [`dotfiles: ${remote} main is still at ${remoteAt}`, "dotfiles: installed"], layer: "pulled", fetched: false }, "a disk at the remote's commit fetches nothing");
  await writeFile(join(remote, "install"), "#!/bin/sh\necho newer > ../layer\n", { mode: 0o755 });
  await git(remote, "commit", "--quiet", "-am", "newer");
  const newerAt = await git(remote, "rev-parse", "--short", "HEAD");
  assert.deepEqual(await boot({ repo: remote, ref: "main" }, pulled), { log: [`dotfiles: pulled ${remote} main at ${newerAt}`, "dotfiles: installed"], layer: "newer", fetched: true }, "a remote that moved is pulled");
  // Two refs end in the name, so the answer names no single commit, and the fetch decides as before.
  await git(remote, "branch", "team/main");
  assert.deepEqual(await boot({ repo: remote, ref: "main" }, pulled), { log: [`dotfiles: pulled ${remote} main at ${newerAt}`, "dotfiles: installed"], layer: "newer", fetched: true });
  const typo = join(dir, "typo");
  assert.deepEqual(await boot({ repo: typo, ref: "main" }), { log: [`dotfiles: the pull of ${typo} main failed, keeping ${bakedAt}`, "dotfiles: installed"], layer: "baked", fetched: true });
});

test("every boot starts Herdr Core last, as user and detached, unless one runs", { skip: unixSockets !== true && unixSockets }, async (t) => {
  const dir = await tempDir("nexus-pylon-boot-core-", t);
  const user = await coreHome(t);
  const bin = join(dir, "bin");
  await mkdir(bin);
  // The core setsid starts listens at the socket its lock names, for a few seconds.
  await writeFile(join(bin, "setsid"), `#!/bin/sh\necho "$*" >> ${dir}/setsid\n${process.execPath} -e 'require("net").createServer().listen(process.argv[1]); setTimeout(() => process.exit(), 5000)' ${user.socket} </dev/null >/dev/null 2>&1 &\necho $! > ${dir}/core\n`, { mode: 0o755 });
  t.after(() => sh(`kill $(cat ${dir}/core) 2>/dev/null`));
  const hooks = bootHooks({ network: { allowedHosts: [], secrets: [] } });
  const boot = () => run("bash", ["-c", `runuser() { echo "$1 $2 $3" > ${dir}/as; PATH=${bin}:$PATH bash -c "$4"; }; ${hooks.at(-1)!.replaceAll(home, dir)}`], { env: user.env }).then((r) => r.stdout.trim());
  assert.equal(await boot(), "herdr-core: running");
  assert.equal(await run("cat", [join(dir, "setsid"), join(dir, "as")]).then((r) => r.stdout), "-f tini -s -- herdr-core serve\n-l user -c\n");
  await sh(`kill $(cat ${dir}/core); rm -f ${user.socket} ${dir}/setsid`);
  await user.listen("core");
  assert.equal(await boot(), "herdr-core: running");
  assert.equal(await sh(`test -e ${dir}/setsid`), 1, "a core that runs is not started again");
});
test("the steps after the dotfiles pull are one hook that runs each in order and logs a step that failed while running the next", async (t) => {
  // No core runs, and the one it starts fails at once, so the core's step waits it out, here with no sleep, and says so.
  const userHome = await tempDir("nexus-pylon-boot-after-", t);
  const user = await coreHome(t);
  const bin = join(userHome, "bin");
  await mkdir(bin);
  for (const command of ["setsid", "sleep"]) await writeFile(join(bin, command), `#!/bin/sh\nexit ${command === "setsid" ? 1 : 0}\n`, { mode: 0o755 });
  const hooks = bootHooks({
    network: { allowedHosts: [], secrets: [chatgptTokenGrant] },
    gitIdentity: { name: "Alice", email: "alice@example.com" },
  }).map((hook) => hook.replaceAll(home, userHome));
  assert.equal(hooks.length, 2, "the dotfiles pull, then one hook for the rest");
  // The grant is there, and its placeholder is not, so pi's login fails.
  // `errexit` as a login profile may set it.
  const runAfter = (errexit = false) => run("bash", ["-c", `runuser() { bash ${errexit ? "-ec" : "-c"} "$4"; }; ${hooks[1]!}`], { env: { ...user.env, HOME: userHome, XDG_CONFIG_HOME: join(userHome, ".config"), PATH: `${bin}:${process.env.PATH}`, NEXUS_CHATGPT_TOKEN: "" } })
    .then(({ stdout }) => ({ code: 0, lines: stdout.trim().split("\n") }), (err: { code: number; stdout: string }) => ({ code: err.code, lines: err.stdout.trim().split("\n") }));

  const passed = await runAfter();
  assert.equal(passed.code, 1, "the hook exits with the last failed step's code");
  assert.deepEqual(passed.lines, [
    "pi: NEXUS_CHATGPT_TOKEN is not set, so ~/.pi/agent/auth.json is left as it is", "pi login: exited 1",
    "herdr-core: did not start within 5 s",
  ], "a login that failed is logged, and the steps after it run");
  assert.deepEqual((await runAfter(true)).lines, passed.lines, "also under a login profile that sets errexit");
  assert.match(await readFile(join(userHome, ".gitconfig"), "utf8"), /name = Alice\n\temail = alice@example\.com/);
});
