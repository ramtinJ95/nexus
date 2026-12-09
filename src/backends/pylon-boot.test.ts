import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { coreHome, tempDir, unixSockets } from "../test-support/kit.ts";
import { hookFailsBoot } from "../guest-contract.ts";
import { bootHooks, commitMissing, ownerBundleParts, repoInitCommand, setupRemoved, templateCheckout } from "./pylon-boot.ts";
import { agyLogin, launchers } from "../probe/guest/launchers.ts";
import { antigravityTokenGrant, chatgptTokenGrant, ownerGrants, type SecretGrant } from "../protocol/secret-grants.ts";
import { bundleParts } from "./owner-setup.ts";
import { artifactDirectory, tarCodec } from "../image/artifacts.ts";
import { bakedDotfilesDir, home } from "../../images/pylon/nexus-contract.ts";
import type { BootInputs } from "../protocol/spawn.ts";
import type { PylonId } from "../foundation/ids.ts";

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
  // As the media branch that filled the disk. Its size does not matter here, only that neither checkout fetches it.
  await git(work, "checkout", "--quiet", "--orphan", "pr-assets");
  await run("sh", ["-c", `head -c 4096 /dev/urandom > ${join(work, "assets.bin")}`]);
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

test("a boot is handed its owner's bundle in parts from the node's store, a first boot on a node without it fails, and a boot with no bundle is handed nothing", async (t) => {
  const store = artifactDirectory(join(await tempDir("nexus-boot-bundle-", t), "artifacts"), tarCodec);
  const archive = gzipSync("{}");
  const bundle = { id: "bnd-0123456789ab" as const, sha256: createHash("sha256").update(archive).digest("hex") };
  const owned = { ownerSetup: { person: "alice@example.com", files: [], bundle } };
  await assert.rejects(ownerBundleParts(owned, store, true, "this node's store"), { code: "artifact-missing", message: "bundle bnd-0123456789ab of alice@example.com is not in this node's store" });
  assert.deepEqual(await ownerBundleParts(owned, store, false, "this node's store"), [], "a wake boots the copy its disk unpacked");
  await store.import({ ...bundle, bytes: archive.length, builtAt: "2027-01-01T00:00:00.000Z" }, Readable.from([archive]), AbortSignal.timeout(60_000));
  assert.deepEqual(await ownerBundleParts(owned, store, true, "this node's store"), bundleParts(bundle.id, archive));
  assert.deepEqual(await ownerBundleParts({}, null, true, "no store"), [], "a solo install's boot has no owner setup and is handed no part");
});

/**
 * Git's smart HTTP over git-http-backend, answering 401 unless Basic auth carries `password`, as GitHub does for a
 * private repository once the edge has swapped a placeholder for the token. Here the edge is left out, so the password is
 * the placeholder the boot's environment holds.
 */
async function privateGitServer(root: string, password: () => string) {
  const { createServer } = await import("node:http");
  const { spawn } = await import("node:child_process");
  const server = createServer((req, res) => {
    const auth = req.headers.authorization ?? "";
    if (auth !== `Basic ${Buffer.from(`x-access-token:${password()}`).toString("base64")}`) {
      res.writeHead(401, { "www-authenticate": 'Basic realm="private"' }).end();
      return;
    }
    const url = new URL(req.url!, "http://localhost");
    const cgi = spawn("git", ["http-backend"], { env: {
      ...process.env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: "x-access-token", PATH_INFO: url.pathname,
      QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method!, CONTENT_TYPE: req.headers["content-type"] ?? "",
    } });
    req.pipe(cgi.stdin);
    const chunks: Buffer[] = [];
    cgi.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    cgi.on("close", () => {
      const out = Buffer.concat(chunks);
      const split = out.indexOf("\r\n\r\n");
      const headers = out.subarray(0, split).toString().split("\r\n").map((line) => line.split(": ", 2) as [string, string]);
      const status = Number(headers.find(([name]) => name.toLowerCase() === "status")?.[1]?.split(" ")[0] ?? 200);
      res.writeHead(status, Object.fromEntries(headers.filter(([name]) => name.toLowerCase() !== "status"))).end(out.subarray(split + 4));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as { port: number }).port };
}

test("a checkout cloned with a build's GH_TOKEN placeholder keeps none, and a pylon booted from it fetches and pushes with its own", { skip: (await sh("test -x \"$(git --exec-path)/git-http-backend\"")) !== 0 && "needs git-http-backend" }, async (t) => {
  const dir = await tempDir("nexus-pylon-boot-", t);
  const [root, work, template] = ["root", "work", "template"].map((name) => join(dir, name)) as [string, string, string];
  await run("git", ["init", "--quiet", "--bare", "--initial-branch=main", join(root, "private.git")]);
  await run("git", ["clone", "--quiet", join(root, "private.git"), work]);
  await git(work, "commit", "--quiet", "--allow-empty", "-m", "base");
  await git(work, "push", "--quiet", "origin", "HEAD:main");
  const head = await git(work, "rev-parse", "HEAD");
  let placeholder = "GONDOLIN_SECRET_0123456789abcdef0build";
  const { server, port } = await privateGitServer(root, () => placeholder);
  t.after(() => server.close());
  // As the image's /etc/gitconfig: git asks gh, and gh reads GH_TOKEN, only when the server asks for credentials.
  const gitconfig = join(dir, "gitconfig");
  await writeFile(gitconfig, `[credential]\n\thelper = "!f() { test \\"$1\\" = get && echo username=x-access-token && echo password=$GH_TOKEN; }; f"\n[user]\n\tname = t\n\temail = t@t\n`);
  const boot = (script: string) => run("sh", ["-c", script], { env: { ...process.env, GH_TOKEN: placeholder, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" } }).then(() => 0, (err: { code: number; stderr: string }) => { t.diagnostic(err.stderr); return err.code; });
  const url = `http://127.0.0.1:${port}/private.git`;

  assert.notEqual(await run("sh", ["-c", `git ls-remote ${url}`], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" } }).then(() => 0, () => 1), 0, "the repository is private");
  assert.equal(await boot(repoInitCommand({ kind: "clone", url, checkout: { branch: "main", commit: head } }, template)), 0, "the build clones");
  const config = await readFile(join(template, ".git", "config"), "utf8");
  assert.equal(await git(template, "remote", "get-url", "origin"), url, "the remote URL holds no credential");
  assert.ok(!config.includes("GONDOLIN") && !config.includes("x-access-token"), config);
  assert.equal(await sh(`grep -rl GONDOLIN_SECRET ${join(template, ".git")}`), 1, "no file of the checkout holds the build's placeholder");

  placeholder = "GONDOLIN_SECRET_fedcba98765432100pylon";
  assert.equal(await boot(`git -C ${template} fetch --quiet origin main`), 0, "a pylon booted from the template fetches with its own placeholder");
  assert.equal(await boot(`git -C ${template} commit --quiet --allow-empty -m work && git -C ${template} push --quiet origin HEAD:feature`), 0, "and pushes");
});

/** The script a hook runs as user, as the guest's command supervisor reads it out of `runuser -l user -c`. */
function userScript(hook: string): string {
  const prefix = "'runuser' '-l' 'user' '-c' '";
  assert.ok(hook.startsWith(prefix) && hook.endsWith("'"), hook);
  return hook.slice(prefix.length, -1).replaceAll("'\\''", "'");
}

test("pi signs in on the install's ChatGPT grant alone, and Codex on it or on an owner's, and a boot without the grant signs in neither", () => {
  const logins = { pi: launchers.pi!.login!, codex: launchers.codex!.login! };
  const signedIn = (secrets: readonly SecretGrant[]) => {
    const after = userScript(bootHooks({ network: { allowedHosts: [], secrets } }).at(-1)!);
    return Object.entries(logins).flatMap(([kind, login]) => after.includes(login) ? [kind] : []);
  };
  const solo = bootHooks({ network: { allowedHosts: [], secrets: [chatgptTokenGrant] } });
  const none = bootHooks({ network: { allowedHosts: [], secrets: [] } });
  assert.deepEqual([solo.length, solo[0]], [2, none[0]], "a boot's logins are in the hook after the dotfiles pull");
  const after = userScript(solo[1]!);
  assert.ok(after.indexOf(logins.pi) < after.indexOf(logins.codex) && after.indexOf(logins.codex) < after.indexOf("herdr-core: running"), "pi's login, then Codex's, then the core's start");
  assert.deepEqual(signedIn([chatgptTokenGrant]), ["pi", "codex"]);
  assert.deepEqual(signedIn([ownerGrants.chatgpt]), ["codex"]);
  assert.deepEqual(signedIn([]), []);
});

test("agy's token file is written at boot on the Antigravity grant alone, before the core's start", () => {
  const after = (secrets: readonly SecretGrant[]) => userScript(bootHooks({ network: { allowedHosts: [], secrets } }).at(-1)!);
  assert.equal(launchers.antigravity.login, agyLogin);
  const granted = after([antigravityTokenGrant]);
  assert.ok(granted.includes(agyLogin) && granted.indexOf(agyLogin) < granted.indexOf("herdr-core: running"));
  assert.ok(!after([]).includes(agyLogin));
  assert.ok(!after([chatgptTokenGrant]).includes(agyLogin));
});

test("the steps after the dotfiles pull are one hook that runs each in order, logs a step that failed and runs the next, and ends at once at one that fails the boot", async (t) => {
  // No core runs, and the one it starts fails at once, so the core's step waits it out, here with no sleep, and says so.
  const userHome = await tempDir("nexus-pylon-boot-after-", t);
  const bin = join(userHome, "bin");
  await mkdir(bin);
  for (const command of ["setsid", "sleep"]) await writeFile(join(bin, command), `#!/bin/sh\nexit ${command === "setsid" ? 1 : 0}\n`, { mode: 0o755 });
  const person = "alice@example.com";
  const hooks = bootHooks({
    network: { allowedHosts: [], secrets: [chatgptTokenGrant] },
    gitIdentity: { name: "Alice", email: "alice@example.com" },
    ownerSetup: { person, files: [{ path: ".claude/CLAUDE.md", content: "mine\n" }] },
  }).map((hook) => hook.replaceAll(home, userHome));
  assert.equal(hooks.length, 2, "the dotfiles pull, then one hook for the rest");
  // The grant is there, and its placeholder is not, so both logins fail.
  // `errexit` as a login profile may set it.
  // git writes its global config under XDG_CONFIG_HOME when a config is already there, so HOME alone would let the
  // hook's git identity step overwrite the name and email of whoever runs the tests. The core's step reads core.lock
  // under XDG_STATE_HOME, which without its own would name a Herdr Core that runs on this machine, and no core must run.
  const runAfter = (errexit = false) => run("bash", ["-c", `runuser() { bash ${errexit ? "-ec" : "-c"} "$4"; }; ${hooks[1]!}`], { env: { ...process.env, HOME: userHome, XDG_CONFIG_HOME: join(userHome, ".config"), XDG_STATE_HOME: join(userHome, ".local/state"), PATH: `${bin}:${process.env.PATH}`, NEXUS_CHATGPT_TOKEN: "" } })
    .then(({ stdout }) => ({ code: 0, lines: stdout.trim().split("\n") }), (err: { code: number; stdout: string }) => ({ code: err.code, lines: err.stdout.trim().split("\n") }));

  const failed = await runAfter();
  assert.deepEqual(failed, { code: hookFailsBoot, lines: [`own setup: ~/.claude/CLAUDE.md of ${person} could not be applied: the overlay did not stage it (ENOENT)`] }, "the owner's setup fails the boot, and nothing after it runs");

  await mkdir(join(userHome, ".nexus/own/files/.claude"), { recursive: true });
  await writeFile(join(userHome, ".nexus/own/files/.claude/CLAUDE.md"), "mine\n");
  const passed = await runAfter();
  assert.equal(passed.code, 1, "the hook exits with the last failed step's code");
  assert.match(passed.lines[0]!, /^own setup: applied 1 files of alice@example\.com in \d+ ms$/);
  assert.deepEqual(passed.lines.slice(1), [
    "pi: NEXUS_CHATGPT_TOKEN is not set, so ~/.pi/agent/auth.json is left as it is", "pi login: exited 1",
    "codex: NEXUS_CHATGPT_TOKEN is not set, so ~/.codex/config.toml is left as it is", "codex login: exited 1",
    "herdr-core: did not start within 5 s",
  ], "a login that failed is logged, and the steps after it run");
  assert.deepEqual((await runAfter(true)).lines.slice(1), passed.lines.slice(1), "also under a login profile that sets errexit");
  assert.match(await readFile(join(userHome, ".gitconfig"), "utf8"), /name = Alice\n\temail = alice@example\.com/);
});
