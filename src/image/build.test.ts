import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { artifactDirectory, tarCodec } from "./artifacts.ts";
import { JobFailure } from "../protocol/jobs.ts";
import {
  buildImage, debugfsErrors, debugfsModeCommands, debugfsStatCommands, modeMismatches,
  parseDebugfsModes, parseModeListing, smokeChecks, smokeFailure,
} from "./build.ts";
import { harnessInstallFile, harnessInstallScript, loadImageRecipe, pylonRecipeDir } from "./recipe.ts";
import { harnesses } from "../protocol/harnesses.ts";
import { imageIdOf, type BuildPins, type ImageRecipe } from "../protocol/images.ts";
import { agentSetupManifest, installedLayout, parseAgentSetup } from "../../images/pylon/agent-setup/manifest.ts";
import type { NodeName } from "../foundation/ids.ts";
import { tempDir } from "../test-support/kit.ts";

const pins: BuildPins = {
  debianDigest: `sha256:${"a".repeat(64)}`,
  node: "26.12.1",
  nodeSha256: "b".repeat(64),
  claudeCode: "2.1.308",
  pi: "1.4.0",
  codex: "0.172.0",
  codexSha256: "7".repeat(64),
  codexLinuxX64Sha256: "8".repeat(64),
  codexAcp: "2.13.0",
  herdrCore: "0.1.20",
  herdrCoreSha256: "9".repeat(64),
  piEnv: "1.4.0",
  piEnvSha256: "c".repeat(64),
  gondolin: "0.14.0",
  alpineKernel: "6.18.58-0-virt",
  dotfilesCommon: "placeholder",
  gh: "2.103.2",
  ghSha256: "d".repeat(64),
  neovim: "0.12.6",
  neovimSha256: "e".repeat(64),
  go: "1.27.4",
  goSha256: "f".repeat(64),
  task: "3.54.0",
  taskSha256: "1".repeat(64),
  pnpm: "12.3.4",
};
const manifest: ImageRecipe["files"][number] = { path: agentSetupManifest, mode: 0o644, content: await readFile(join(pylonRecipeDir, agentSetupManifest), "utf8") };
const modelPolicy: ImageRecipe["files"][number] = { path: "claude-managed-settings.json", mode: 0o644, content: await readFile(join(pylonRecipeDir, "claude-managed-settings.json"), "utf8") };

test("the image supplies Playwright Chromium's Debian 12 runtime and checks it at smoke boot", async () => {
  const recipe = await loadImageRecipe();
  const dockerfile = recipe.files.find((f) => f.path === "Dockerfile")!.content;
  // Playwright's nativeDeps.ts, debian12-x64.chromium; keep browsers version-matched to each project's Playwright.
  const packages = ["libasound2", "libatk-bridge2.0-0", "libatk1.0-0", "libatspi2.0-0", "libcairo2", "libcups2", "libdbus-1-3", "libdrm2", "libgbm1", "libglib2.0-0", "libnspr4", "libnss3", "libpango-1.0-0", "libx11-6", "libxcb1", "libxcomposite1", "libxdamage1", "libxext6", "libxfixes3", "libxkbcommon0", "libxrandr2", "fonts-liberation", "fonts-noto-color-emoji"];
  const installs = dockerfile.replace(/\\\n/g, " ").split("\n").filter((line) => line.startsWith("RUN ") && line.includes("apt-get install")).join(" ").split(/\s+/);
  for (const name of packages) assert.ok(installs.includes(name), `the image installs ${name}`);
  const check = smokeChecks(recipe).find((c) => c.name === "Chromium runtime");
  assert.ok(check, "a real image build must check the runtime, not only its recipe");
  assert.match(check.argv.join(" "), /libnss3\.so/);
  assert.equal(smokeFailure(check, 1, "missing library"), "exited 1");
});

async function recipeDir(t: { after(fn: () => Promise<void>): void }, files: Record<string, string>): Promise<string> {
  const dir = await tempDir("nexus-recipe-", t);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(dir, path, ".."), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  return dir;
}

test("the checked-in recipe loads, with pins.json as its pins and build.sh left out", async () => {
  const recipe = await loadImageRecipe();
  const paths = recipe.files.map((f) => f.path);
  assert.deepEqual(recipe.pins, JSON.parse(await readFile(join(pylonRecipeDir, "pins.json"), "utf8")));
  for (const path of ["Dockerfile", "gondolin.json", "nexus", "nexus-turn.ts", "checkout-files.py", "rootfs-init-extra.sh"]) assert.ok(paths.includes(path), `${path} is an image input`);
  assert.ok(!paths.includes("build.sh") && !paths.includes("pins.json"));
  const modes = Object.fromEntries(recipe.files.map((f) => [f.path, f.mode.toString(8)]));
  assert.deepEqual([modes["nexus"], modes["nexus-claude-hook"], modes["nexus-kvm"], modes["nexus-turn.ts"], modes["checkout-files.py"]], ["755", "755", "755", "644", "644"]);
});

test("each helper the Dockerfile installs in /usr/local/bin finds every module it imports there, and the contract imports nothing", async () => {
  const dockerfile = await readFile(join(pylonRecipeDir, "Dockerfile"), "utf8");
  const installed = new Set([...dockerfile.matchAll(/^COPY (\S+) \/usr\/local\/bin\/\1$/gm)].map((m) => m[1]!));
  assert.ok(installed.has("nexus-claude-hook"), "the Dockerfile installs the hook");
  for (const helper of installed) {
    const source = await readFile(join(pylonRecipeDir, helper), "utf8");
    for (const [, name] of source.matchAll(/^import [^;]* from "\.\/([^"]+)";$/gm)) assert.ok(installed.has(name!), `${helper} imports ./${name}, which the Dockerfile installs beside it`);
  }
  assert.doesNotMatch(await readFile(join(pylonRecipeDir, "nexus-contract.ts"), "utf8"), /^(import\b|export [^;]* from )/m);
});

test("a recipe is its declared files under its directory, nested ones by posix path, and the rendered harness install, sorted", async (t) => {
  const dir = await recipeDir(t, {
    "pins.json": JSON.stringify(pins),
    "build.sh": "echo runner",
    "nexus": "#!/bin/sh\n",
    "dotfiles-common/pi/AGENTS.md": "pi rules",
    "Dockerfile": "FROM scratch\n",
  });
  await chmod(join(dir, "nexus"), 0o700);
  assert.deepEqual(await loadImageRecipe(dir, ["nexus", "dotfiles-common/pi/AGENTS.md", "Dockerfile"]), {
    files: [
      { path: "Dockerfile", mode: 0o644, content: "FROM scratch\n" },
      { path: "dotfiles-common/pi/AGENTS.md", mode: 0o644, content: "pi rules" },
      { path: harnessInstallFile, mode: 0o644, content: harnessInstallScript(harnesses, pins) },
      { path: "nexus", mode: 0o755, content: "#!/bin/sh\n" },
    ],
    pins,
  });
});

test("loading refuses pins with a missing or unknown field, Herdr 0.9.5, a bad digest, and a symlink in the recipe", async (t) => {
  const { herdrCore: _, ...noCore } = pins;
  const { herdrCoreSha256: __, ...uncheckedCore } = pins;
  const withHerdr = [{ ...pins, herdr: "0.9.5" }, { ...pins, herdr: "0.9.5", herdrSha256: "f".repeat(64) }];
  for (const bad of [noCore, uncheckedCore, ...withHerdr, { ...pins, herdrCore: "latest" }, { ...pins, extra: "1" }, { ...pins, debianDigest: "bookworm-slim" }]) {
    await assert.rejects(loadImageRecipe(await recipeDir(t, { "pins.json": JSON.stringify(bad) }), []));
  }
  const dir = await recipeDir(t, { "pins.json": JSON.stringify(pins), "Dockerfile": "" });
  await symlink("Dockerfile", join(dir, "Containerfile"));
  await assert.rejects(loadImageRecipe(dir, ["Dockerfile", "Containerfile"]), /Containerfile .* is not a regular file/);
});

test("buildImage refuses a recipe from a job whose paths, modes, pins, nexus script or agent setup manifest are unsafe, before it writes anything", async (t) => {
  const root = await tempDir("nexus-image-out-", t);
  const store = artifactDirectory(root, tarCodec);
  const node = "infra-testbench" as NodeName;
  const bad: readonly ImageRecipe[] = [
    { files: [{ path: "../escape", mode: 0o644, content: "" }], pins },
    { files: [{ path: "/etc/passwd", mode: 0o644, content: "" }], pins },
    { files: [{ path: "a//b", mode: 0o644, content: "" }], pins },
    { files: [{ ...manifest, mode: 0o600 as 0o644 }], pins },
    { files: [{ path: manifest.path, content: manifest.content } as ImageRecipe["files"][number]], pins },
    { files: [], pins: { ...pins, nodeSha256: "not-a-digest" } },
    { files: [manifest], pins: { ...pins, herdr: "0.9.5", herdrSha256: "f".repeat(64) } },
    { files: [manifest], pins: (({ herdrCoreSha256: _, ...rest }) => rest)(pins) },
    { files: [manifest], pins: { ...pins, gh: "latest" } },
    { files: [manifest], pins: { ...pins, neovim: "stable" } },
    { files: [manifest, { path: "nexus", mode: 0o644, content: '#!/usr/bin/env node\nconst version = "dev";\n' }], pins },
    { files: [{ path: "nexus", mode: 0o644, content: 'const version = "0.7.3";\n' }], pins },
    { files: [{ ...manifest, content: manifest.content.replace(/"commit":"([0-9a-f]{7})[0-9a-f]+"/, '"commit":"$1"') }], pins },
  ];
  for (const recipe of bad) {
    await assert.rejects(buildImage(recipe, node, store, AbortSignal.timeout(60_000)), (err) => err instanceof JobFailure && err.code === "invalid");
  }
  assert.deepEqual(await readdir(root), []);
});

test("a build job under the probe's 077 umask gives Docker each recipe file with its own mode, and directories 0755", async (t) => {
  const root = await tempDir("nexus-image-modes-", t);
  const docker = join(root, "bin", "docker");
  await mkdir(join(root, "bin"));
  // The failed build's .partial is removed, so the context is copied out first.
  await writeFile(docker, `#!/bin/sh\n[ "$1" = build ] || exit 0\nfor context; do :; done\ncp -a "$context" ${root}/context\nexit 1\n`);
  await chmod(docker, 0o755);
  const recipe = await loadImageRecipe();
  const path = process.env.PATH;
  const umask = process.umask(0o077);
  process.env.PATH = `${join(root, "bin")}:${path}`;
  try {
    await assert.rejects(buildImage(recipe, "infra-testbench" as NodeName, artifactDirectory(join(root, "out"), tarCodec), AbortSignal.timeout(60_000)), /docker build exited 1/);
  } finally {
    process.umask(umask);
    process.env.PATH = path;
  }
  const context = join(root, "context");
  const modes = new Map<string, string>();
  for (const entry of await readdir(context, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    modes.set(relative(context, path), ((await stat(path)).mode & 0o7777).toString(8));
  }
  assert.deepEqual([modes.get("nexus"), modes.get("nexus-turn.ts"), modes.get("checkout-files.py")], ["755", "644", "644"]);
  for (const file of recipe.files) assert.equal(modes.get(file.path), file.mode.toString(8), file.path);
  for (const dir of ["agent-setup", "dotfiles"]) assert.equal(modes.get(dir), "755", dir);
  assert.equal(modes.size, recipe.files.length + 2);
});

test("every download in the Dockerfile is checked against a sha256 that buildImage passes from pins.json", async (t) => {
  const root = await tempDir("nexus-image-args-", t);
  await mkdir(join(root, "bin"));
  await writeFile(join(root, "bin", "docker"), `#!/bin/sh\n[ "$1" = build ] || exit 0\nprintf '%s\\n' "$@" > ${root}/argv\nexit 1\n`, { mode: 0o755 });
  const recipe = await loadImageRecipe();
  const path = process.env.PATH;
  process.env.PATH = `${join(root, "bin")}:${path}`;
  try {
    await assert.rejects(buildImage(recipe, "infra-testbench" as NodeName, artifactDirectory(join(root, "out"), tarCodec), AbortSignal.timeout(60_000)), /docker build exited 1/);
  } finally {
    process.env.PATH = path;
  }
  const argv = (await readFile(join(root, "argv"), "utf8")).split("\n");
  const buildArgs = new Map(argv.flatMap((arg, i) => argv[i - 1] === "--build-arg" ? [arg.split("=", 2) as [string, string]] : []));
  const dockerfile = await readFile(join(pylonRecipeDir, "Dockerfile"), "utf8");
  for (const [, name] of dockerfile.matchAll(/^ARG (\w+)$/gm)) assert.ok(buildArgs.has(name!), `buildImage passes ${name}`);
  assert.deepEqual([buildArgs.get("CLAUDE_CODE_VERSION"), buildArgs.get("PI_VERSION")], [recipe.pins.claudeCode, recipe.pins.pi], "a recipe from before harness-install.sh still gets its pins");
  const runs = dockerfile.replace(/\\\n/g, " ").split("\n").filter((line) => line.startsWith("RUN ") && /\bcurl -/.test(line));
  assert.ok(runs.length >= 5, "the Dockerfile downloads Node, pi-env, Herdr Core, gh and Neovim");
  for (const run of runs) {
    const checked = /echo "\$\{(\w+_SHA256)\}  [^"]+" \| sha256sum -c -/.exec(run);
    assert.ok(checked !== null, `a download is checked with sha256sum: ${run}`);
    assert.match(buildArgs.get(checked[1]!) ?? "", /^[0-9a-f]{64}$/, `${checked[1]} is a sha256 from pins.json`);
  }
  assert.equal(buildArgs.get("HERDR_CORE_SHA256"), recipe.pins.herdrCoreSha256);
  assert.equal(buildArgs.get("CODEX_SHA256"), recipe.pins.codexSha256);
  assert.equal(buildArgs.get("CODEX_LINUX_X64_SHA256"), recipe.pins.codexLinuxX64Sha256);
  for (const tarball of ["codex-${CODEX_VERSION}.tgz", "codex-${CODEX_VERSION}-linux-x64.tgz"]) assert.ok(runs.some((run) => run.includes(`https://registry.npmjs.org/@openai/codex/-/${tarball}`)), `Codex's ${tarball} is its pinned release`);
  assert.ok(runs.some((run) => run.includes("https://releases.herdr.dev/core/${HERDR_CORE_VERSION}/herdr-core-linux-x86_64.tar.gz")), "Herdr Core is its pinned release");
  const lines = dockerfile.split("\n");
  const lastDownload = lines.findLastIndex((line) => /\bcurl -/.test(line));
  assert.ok(lines.findIndex((line) => line.startsWith("RUN sh /tmp/harness-install.sh")) > lastDownload, "a Claude Code or pi bump reuses the download layers from cache");
});

test("an image.json in the store that names the recipe's image but is no manifest fails the build before any docker call", async (t) => {
  const root = await tempDir("nexus-image-held-", t);
  await mkdir(join(root, "bin"));
  await writeFile(join(root, "bin", "docker"), `#!/bin/sh\necho "$@" >> ${root}/calls\n`, { mode: 0o755 });
  const recipe = await loadImageRecipe();
  const store = artifactDirectory(join(root, "artifacts"), tarCodec);
  await mkdir(store.path(imageIdOf(recipe)), { recursive: true });
  await writeFile(join(store.path(imageIdOf(recipe)), "image.json"), JSON.stringify({ id: imageIdOf(recipe), builtOn: "infra-testbench" }));
  const path = process.env.PATH;
  process.env.PATH = `${join(root, "bin")}:${path}`;
  try {
    await assert.rejects(buildImage(recipe, "infra-testbench" as NodeName, store, AbortSignal.timeout(60_000)));
  } finally {
    process.env.PATH = path;
  }
  assert.equal(existsSync(join(root, "calls")), false, "no docker call");
});

test("the smoke boot expects each tool's exact pinned version, and whatever the recipe's nexus CLI prints", async () => {
  const recipe = await loadImageRecipe();
  const versions = Object.fromEntries(smokeChecks(recipe).filter((c) => c.name.endsWith(" version")).map((c) => [c.name, c.expect]));
  assert.deepEqual(versions, {
    "node version": `v${recipe.pins.node}\n`,
    "claude version": `${recipe.pins.claudeCode} (Claude Code)\n`,
    "pi version": `${recipe.pins.pi}\n`,
    "codex version": `codex-cli ${recipe.pins.codex}\n`,
    "codex-acp version": `@agentclientprotocol/codex-acp ${recipe.pins.codexAcp}\n`,
    "herdr-core version": `hc ${recipe.pins.herdrCore}\n`,
    "pi-env version": `pi-env ${recipe.pins.piEnv}\n`,
    "nexus version": execFileSync(process.execPath, [join(pylonRecipeDir, "nexus"), "--version"], { encoding: "utf8" }),
    "nvim version": `NVIM v${recipe.pins.neovim}\n`,
    "go version": `go version go${recipe.pins.go} linux/amd64\n`,
    "task version": `${recipe.pins.task}\n`,
    "pnpm version": `${recipe.pins.pnpm}\n`,
  });
});

test("a version check fails on any other version, naming the expected and actual output", () => {
  const checks = smokeChecks({ files: [{ path: "nexus", mode: 0o644, content: 'const version = "0.7.3";\n' }, manifest, modelPolicy], pins });
  const check = (name: string) => checks.find((c) => c.name === name)!;
  assert.equal(smokeFailure(check("claude version"), 0, "2.1.308 (Claude Code)\n"), undefined);
  assert.equal(smokeFailure(check("claude version"), 0, "2.1.309 (Claude Code)\n"), 'expected "2.1.308 (Claude Code)\\n", got "2.1.309 (Claude Code)\\n"');
  assert.equal(smokeFailure(check("nexus version"), 0, "nexus 0.7.3\n"), undefined);
  assert.equal(smokeFailure(check("nexus version"), 0, "nexus 0.1.0\n"), 'expected "nexus 0.7.3\\n", got "nexus 0.1.0\\n"');
  assert.equal(smokeFailure(check("node version"), 0, "v26.12.10\n"), 'expected "v26.12.1\\n", got "v26.12.10\\n"');
  assert.equal(smokeFailure(check("pi version"), 127, "-bash: pi: command not found\n"), "exited 127");
  assert.equal(smokeFailure(check("nvim version"), 0, "NVIM v0.12.6\n"), undefined);
  assert.equal(smokeFailure(check("nvim version"), 0, "NVIM v0.7.2\n"), 'expected "NVIM v0.12.6\\n", got "NVIM v0.7.2\\n"');
});

test("the smoke boot checks the agent setup against the layout derived from the recipe's own manifest", async () => {
  const recipe = await loadImageRecipe();
  const check = smokeChecks(recipe).find((c) => c.name === "agent setup")!;
  const expected = installedLayout(parseAgentSetup(manifest.content));
  assert.ok(check.argv.at(-1)!.includes(` check '${JSON.stringify(expected)}'`), "the installer's check gets the derived layout");
  assert.equal(check.expect, "ok\n");

  const populated = (version: string) => ({
    ...manifest,
    content: JSON.stringify({
      claude: {
        marketplaces: [{ name: "claude-mods", url: "https://github.com/example/claude-mods", commit: "a".repeat(40) }],
        plugins: [{ id: "notes-compaction@claude-mods", version }],
      },
      pi: { packages: [], extensions: [], shepherdrProfiles: [], defaults: { provider: "openai-codex", model: "gpt-6.3-astra" } },
      skills: [],
    }),
  });
  const first = smokeChecks({ ...recipe, files: [...recipe.files.filter((f) => f.path !== agentSetupManifest), populated("0.2.11")] }).find((c) => c.name === "agent setup")!;
  assert.ok(first.argv.at(-1)!.includes("notes-compaction@claude-mods 0.2.11 enabled"));
  assert.ok(first.argv.at(-1)!.includes('"piDefaults":["defaultProvider openai-codex","defaultModel gpt-6.3-astra"]'), "the check expects the provider the dotfiles name");
  const other = smokeChecks({ ...recipe, files: [...recipe.files.filter((f) => f.path !== agentSetupManifest), populated("0.2.12")] }).find((c) => c.name === "agent setup")!;
  assert.ok(other.argv.at(-1)!.includes("notes-compaction@claude-mods 0.2.12 enabled") && !other.argv.at(-1)!.includes("0.2.11"));
});

test("a recipe without an agent setup manifest has no smoke checks", () => {
  assert.throws(() => smokeChecks({ files: [{ path: "nexus", mode: 0o644, content: 'const version = "0.7.3";\n' }], pins }), (err) => err instanceof JobFailure && err.code === "invalid");
});

test("the smoke boot expects the offline switches in every exec, and the PYLON.md import and link", async () => {
  const checks = smokeChecks({ ...(await loadImageRecipe()), pins });
  const check = (name: string) => checks.find((c) => c.name === name)!;
  assert.equal(smokeFailure(check("exec environment"), 0, "v26.12.1 /run/gondolin/ca-certificates.crt 1 1\n"), undefined);
  assert.notEqual(smokeFailure(check("exec environment"), 0, "v26.12.1 /run/gondolin/ca-certificates.crt undefined 1\n"), undefined);
  assert.equal(smokeFailure(check("pylon guide"), 0, "@~/.nexus/PYLON.md\n/home/user/.nexus/PYLON.md\n"), undefined);
  assert.notEqual(smokeFailure(check("pylon guide"), 0, "@~/.nexus/PYLON.md\n"), undefined);
});

test("the repository's managed settings are {}, so an image built without claudeManagedSettingsFile denies Claude Code no model", () => {
  assert.equal(modelPolicy.content, "{}\n");
});

test("the smoke boot expects the recipe's managed settings installed root's and read-only to user", async () => {
  const check = smokeChecks({ ...(await loadImageRecipe()), pins }).find((c) => c.name === "Claude Code's managed model policy")!;
  assert.equal(smokeFailure(check, 0, `root root 755\nroot root 644\nread-only\n${modelPolicy.content}`), undefined);
  assert.notEqual(smokeFailure(check, 0, `root root 755\nuser user 644\n${modelPolicy.content}`), undefined, "a policy user may rewrite");
  assert.notEqual(smokeFailure(check, 0, `root root 755\nroot root 644\nread-only\n{"deniedModels": ["fable"]}\n`), undefined, "another policy");
  assert.notEqual(smokeFailure(check, 1, "stat: cannot statx '/etc/claude-code': No such file or directory\n"), undefined, "no policy");
});

test("the smoke boot expects gh at its pin, answering git's credential request with GH_TOKEN", async () => {
  const gh = smokeChecks({ ...(await loadImageRecipe()), pins }).find((c) => c.name === "gh and git credentials")!;
  const credential = "protocol=https\nhost=github.com\nusername=x-access-token\npassword=nexus-smoke\n";
  assert.equal(smokeFailure(gh, 0, `gh version 2.103.2 (2026-10-23)\n${credential}`), undefined);
  assert.notEqual(smokeFailure(gh, 0, `gh version 2.103.1 (2026-10-01)\n${credential}`), undefined);
  assert.notEqual(smokeFailure(gh, 0, "gh version 2.103.2 (2026-10-23)\nprotocol=https\nhost=github.com\n"), undefined);
});

test("the smoke boot expects PID 1 to be tini and to reap an exec's orphan, which sandboxd leaves a zombie", async () => {
  const reaps = smokeChecks({ ...(await loadImageRecipe()), pins }).find((c) => c.name === "PID 1 reaps orphans")!;
  assert.equal(smokeFailure(reaps, 0, "tini\nreaped\n"), undefined);
  assert.notEqual(smokeFailure(reaps, 0, "sandboxd\nZ\n"), undefined);
  assert.notEqual(smokeFailure(reaps, 0, "tini\nZ\n"), undefined);
});

test("the smoke boot expects no KVM in an ordinary boot, then has nexus-kvm load it for user as its last check", async () => {
  const checks = smokeChecks({ ...(await loadImageRecipe()), pins });
  const ordinary = checks.find((c) => c.name === "no KVM without nested virtualization")!;
  const load = checks.find((c) => c.name === "nexus-kvm loads KVM for user")!;
  assert.equal(checks.at(-1), load, "no later check sees a guest with KVM loaded");
  assert.equal(smokeFailure(ordinary, 0, "unloaded\n"), undefined);
  assert.equal(smokeFailure(ordinary, 1, ""), "exited 1");
  assert.equal(smokeFailure(load, 0, "irqbypass\nkvm\nkvm_intel\noverlay\nuser opens /dev/kvm\n"), undefined);
  assert.equal(smokeFailure(load, 0, "irqbypass\nkvm\nkvm_amd\noverlay\nuser opens /dev/kvm\n"), undefined);
  assert.notEqual(smokeFailure(load, 0, "irqbypass\nkvm\nkvm_intel\noverlay\n"), undefined, "a /dev/kvm only root can open");
  assert.equal(smokeFailure(load, 1, "insmod: ERROR: could not insert module /tmp/tmp.x/kvm_intel.ko: Operation not supported\n"), "exited 1");
});

test("the smoke boot refuses a home that carries a hook outbox or an agent session from the build, before any check starts an agent", async (t) => {
  const checks = smokeChecks({ ...(await loadImageRecipe()), pins });
  const clean = checks.find((c) => c.name === "no build sessions")!;
  assert.ok(checks.indexOf(clean) < checks.findIndex((c) => c.name === "agent setup"), "pi, which starts Claude, runs in the agent setup check");
  const home = await tempDir("nexus-smoke-home-", t);
  const run = () => execFileSync("sh", ["-c", clean.argv.at(-1)!], { cwd: home, encoding: "utf8" });
  assert.equal(smokeFailure(clean, 0, run()), undefined);
  await mkdir(join(home, ".nexus", "outbox"), { recursive: true });
  await writeFile(join(home, ".nexus", "outbox", "0001793089661334-433-000000-8b97cd5c.json"), '{"kind":"session.turn-started"}');
  await mkdir(join(home, ".claude", "projects", "-"), { recursive: true });
  assert.equal(smokeFailure(clean, 0, run()), 'expected "clean\\n", got ".claude/projects\\n.nexus\\nclean\\n"');
});

test("the mode listing parses into sorted fixes, and one without a setuid or setgid file is refused", () => {
  const listing = 'd 1777 /tmp\nf 4755 /usr/bin/sudo\nf 2755 /usr/bin/ssh-agent\nf 755 /usr/bin/odd "name"\n';
  assert.deepEqual(parseModeListing(listing), [
    { type: "d", mode: 0o1777, path: "/tmp" },
    { type: "f", mode: 0o755, path: '/usr/bin/odd "name"' },
    { type: "f", mode: 0o2755, path: "/usr/bin/ssh-agent" },
    { type: "f", mode: 0o4755, path: "/usr/bin/sudo" },
  ]);
  assert.throws(() => parseModeListing("d 1777 /tmp\n"), /no setuid or setgid file/);
  assert.throws(() => parseModeListing(""), /no setuid or setgid file/);
  assert.throws(() => parseModeListing("l 777 /bin/sh\n"), /unexpected mode listing line/);
  assert.throws(() => parseModeListing("f 4755 relative\n"), /unexpected mode listing line/);
  assert.throws(() => parseModeListing("f 4755 /a\tb\n"), /unexpected mode listing line/);
});

test("debugfs commands set the whole i_mode, quote paths as its parser reads them, and their stat read-back parses", () => {
  const fixes = parseModeListing('d 1777 /tmp\nf 4755 /usr/bin/sudo\nf 755 /odd "q" \\x\n');
  assert.equal(debugfsModeCommands(fixes), [
    'sif "/odd ""q"" \\x" mode 0100755',
    'sif "/tmp" mode 041777',
    'sif "/usr/bin/sudo" mode 0104755',
    "",
  ].join("\n"));
  const stats = debugfsStatCommands(fixes);
  assert.equal(stats, 'stat "/odd ""q"" \\x"\nstat "/tmp"\nstat "/usr/bin/sudo"\n');

  // As debugfs -f prints it: each command echoed, then stat's inode block.
  const output = [
    'debugfs: stat "/odd ""q"" \\x"',
    "Inode: 12   Type: regular    Mode:  0755   Flags: 0x80000",
    'debugfs: stat "/tmp"',
    "Inode: 13   Type: directory    Mode:  1777   Flags: 0x80000",
    "Generation: 0    Version: 0x00000000:00000000",
    'debugfs: stat "/usr/bin/sudo"',
    "Inode: 14   Type: regular    Mode:  0755   Flags: 0x80000",
    "",
  ].join("\n");
  const modes = parseDebugfsModes(output);
  assert.deepEqual([...modes], [['/odd "q" \\x', 0o755], ["/tmp", 0o1777], ["/usr/bin/sudo", 0o755]]);
  assert.deepEqual(modeMismatches(fixes, modes), ["/usr/bin/sudo: want 4755, got 755"]);
  assert.deepEqual(modeMismatches(fixes, new Map()), [
    '/odd "q" \\x: want 755, got nothing',
    "/tmp: want 1777, got nothing",
    "/usr/bin/sudo: want 4755, got nothing",
  ]);
  assert.deepEqual(modeMismatches(fixes, new Map([...modes, ["/usr/bin/sudo", 0o4755]])), []);
});

test("debugfs errors are its stderr without the version banner", () => {
  assert.deepEqual(debugfsErrors("debugfs 1.47.0 (5-Feb-2023)\n"), []);
  assert.deepEqual(debugfsErrors('debugfs 1.47.0 (5-Feb-2023)\nsif: File not found by ext2_lookup while resolving "/x"\n'), [
    'sif: File not found by ext2_lookup while resolving "/x"',
  ]);
});


test("the init keeps SIGPIPE ignored and sends tini and sandboxd output to /dev/null without changing stdin", async () => {
  const init = await readFile(join(pylonRecipeDir, "rootfs-init-extra.sh"), "utf8");
  assert.match(init, /trap '' PIPE\nexec \/usr\/bin\/tini -- \/usr\/bin\/sandboxd >\/dev\/null 2>&1\n/);
});

test("the smoke boot requires both sandboxd output descriptors to be /dev/null", async () => {
  const check = smokeChecks(await loadImageRecipe()).find((c) => c.name === "sandboxd output")!;
  assert.ok(check);
  assert.deepEqual(check.argv, ["sh", "-c", 'pid="$(pidof sandboxd)" && readlink "/proc/$pid/fd/1" "/proc/$pid/fd/2"']);
  assert.equal(smokeFailure(check, 0, "/dev/null\n/dev/null\n"), undefined);
  for (const target of ["/dev/console", "/dev/ttyS0", "/dev/tty1", "/dev/pts/0", "/var/log/sandboxd.log"]) {
    for (const output of [`${target}\n/dev/null\n`, `/dev/null\n${target}\n`]) {
      assert.notEqual(smokeFailure(check, 0, output), undefined);
    }
  }
  assert.notEqual(smokeFailure(check, 0, "/dev/null\n"), undefined);
  assert.notEqual(smokeFailure(check, 1, ""), undefined);
});
