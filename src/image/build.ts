/**
 * The base pylon image build. buildImage runs a build-image job, whose recipe loadImageRecipe (recipe.ts) read, on
 * the image build node: Docker builds the root filesystem, Gondolin turns it into guest assets, and a smoke boot
 * gates publishing.
 *
 * An image artifact directory is a Gondolin asset directory (Gondolin's own manifest.json, kernel, initramfs,
 * rootfs.ext4), so the pylon VM backend boots it as is, plus image.json, the ImageManifest.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createReadStream, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHttpHooks, parseBuildConfig, verifyAssets, VM, type AlpineConfig, type BuildConfig } from "@earendil-works/gondolin";
import { z } from "zod";
import { agentSetupManifest, installedLayout, parseAgentSetup, type AgentSetup } from "../../images/pylon/agent-setup/manifest.ts";
import { artifactDirectory, sha256Of, tarCodec, type ArtifactDirectory } from "./artifacts.ts";
import { JobFailure } from "../protocol/jobs.ts";
import { reapGroup, signalGroup } from "../process-group.ts";
import { compare } from "../util/compare.ts";
import { buildPinsSchema, imageIdOf, type BuildPins, type ImageManifest, type ImageRecipe } from "../protocol/images.ts";
import { loadImageRecipe } from "./recipe.ts";
import { shellQuote } from "../foundation/shell.ts";
import type { ImageId, NodeName } from "../foundation/ids.ts";
import { asUser } from "../guest-contract.ts";
import { agentSetupInstaller, bakedDotfilesDir, claudeManagedSettings, home, nexusKvm, nexusTurn, piEnv, pylonGuideFile } from "../../images/pylon/nexus-contract.ts";

const gondolinBuild = fileURLToPath(new URL("./gondolin-build.ts", import.meta.url));

/**
 * The recipe arrives in a job, so its paths, modes, pins and agent setup manifest are checked again before
 * anything touches the disk.
 */
function parseRecipe(recipe: ImageRecipe): ImageRecipe & { pins: BuildPins } {
  const pins = buildPinsSchema.safeParse(recipe.pins);
  if (!pins.success) throw new JobFailure("invalid", `recipe pins: ${z.prettifyError(pins.error)}`);
  for (const { path, mode } of recipe.files) {
    if (path.startsWith("/") || path.split("/").some((part) => part === "" || part === "." || part === "..")) {
      throw new JobFailure("invalid", `recipe file path ${JSON.stringify(path)} is not a plain relative path`);
    }
    if (mode !== 0o644 && mode !== 0o755) throw new JobFailure("invalid", `recipe file ${path} has mode ${(mode as number | undefined)?.toString(8) ?? "none"}, not 644 or 755`);
  }
  agentSetupOf(recipe);
  return { files: recipe.files, pins: pins.data };
}

/** The recipe's agent setup, read by the parser the in-build installer runs. */
function agentSetupOf(recipe: ImageRecipe): AgentSetup {
  const json = recipeFile(recipe, agentSetupManifest);
  try {
    return parseAgentSetup(json);
  } catch (err) {
    throw new JobFailure("invalid", `the recipe's ${agentSetupManifest}: ${(err as Error).message}`);
  }
}

function recipeFile(recipe: ImageRecipe, path: string): string {
  const file = recipe.files.find((f) => f.path === path);
  if (file === undefined) throw new JobFailure("invalid", `the recipe has no ${path}`);
  return file.content;
}

/**
 * Writes the files under `context` with their recipe modes, and the directories 0755, as a git checkout has them.
 * Docker's COPY keeps those modes, and the probe's umask would otherwise leave root's files unreadable to user.
 */
async function writeRecipeFiles(files: ImageRecipe["files"], context: string): Promise<void> {
  const dirs = new Set([context]);
  for (const file of files) {
    const path = join(context, file.path);
    for (let dir = dirname(path); dir !== context; dir = dirname(dir)) dirs.add(dir);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, file.content);
    await chmod(path, file.mode);
  }
  for (const dir of dirs) await chmod(dir, 0o755);
}

function dockerBuildArgs(pins: BuildPins): Record<string, string> {
  return {
    DEBIAN_DIGEST: pins.debianDigest,
    NODE_VERSION: pins.node,
    NODE_SHA256: pins.nodeSha256,
    // A recipe from before harness-install.sh installs Claude Code and pi with these, and may come from an older control plane.
    CLAUDE_CODE_VERSION: pins.claudeCode,
    PI_VERSION: pins.pi,
    CODEX_VERSION: pins.codex,
    CODEX_SHA256: pins.codexSha256,
    CODEX_LINUX_X64_SHA256: pins.codexLinuxX64Sha256,
    CODEX_ACP_VERSION: pins.codexAcp,
    HERDR_CORE_VERSION: pins.herdrCore,
    HERDR_CORE_SHA256: pins.herdrCoreSha256,
    PI_ENV_VERSION: pins.piEnv,
    PI_ENV_SHA256: pins.piEnvSha256,
    DOTFILES_COMMIT: pins.dotfilesCommon,
    GH_VERSION: pins.gh,
    GH_SHA256: pins.ghSha256,
    NEOVIM_VERSION: pins.neovim,
    NEOVIM_SHA256: pins.neovimSha256,
    GO_VERSION: pins.go,
    GO_SHA256: pins.goSha256,
    TASK_VERSION: pins.task,
    TASK_SHA256: pins.taskSha256,
    PNPM_VERSION: pins.pnpm,
  };
}

/**
 * Runs on the image build node inside a build-image job. The build user needs Docker access and KVM.
 * 1. docker build the Dockerfile, tagged nexus-pylon:<image ID>, with the pins as build args.
 * 2. Seed: the Alpine module tree for pins.alpineKernel, absolute vmlinuz link included. A kernel that
 *    differs from the pin fails the job, because the workaround breaks silently otherwise.
 * 3. Gondolin's build into the store's <image ID>.partial.
 * 3a. Modes (restoreModes): Gondolin 0.13.0 extracts the OCI rootfs with a non-root `tar -xf`, which drops setuid, setgid
 *    and sticky bits and applies the umask, and it restores only owners. The modes of every file and
 *    directory with one of those bits are listed from the Docker image, written into rootfs.ext4 with
 *    debugfs, read back, and Gondolin's manifest is updated for the changed rootfs. Then the Docker tag is
 *    removed. Delete this step, like the seed, once the Gondolin pin moves to a release that keeps modes.
 * 4. Smoke boot at 4 GiB (2 GiB hangs): plain exec PATH, CA and the offline switches for pi and Claude Code's
 *    official marketplace, `user` with a setuid sudo that prints no warning and the hostname pylon, which
 *    resolves through /etc/hosts, a home with no hook outbox and no Claude or pi session from the build, the exact
 *    pinned versions of node, claude, pi, herdr-core, pi-env and nvim and the nexus CLI's declared version as user,
 *    sshd and sandboxssh, Herdr Core as hc with its notes turned off, no KVM module loaded,
 *    the agent setup installed exactly as the recipe's manifest says with pi loading every extension offline,
 *    the PYLON.md import for Claude Code and pi, Claude Code's managed settings as the recipe has them, root's and
 *    read-only to user, gh at its pin answering git's credential requests from GH_TOKEN,
 *    curl and Node fetch to an allowed host through TLS interception, tini reaping an orphan it adopts as
 *    subreaper and as PID 1, nexus-kvm giving user /dev/kvm, which needs a build node that passes nested
 *    virtualization through, sandboxd stdout and stderr on /dev/null, and sandboxd surviving a write to an exec's closed stdin. Any failure is setup-failed and publishes nothing.
 * 5. The store hashes the directory, writes image.json and renames it in (ArtifactDirectory.publish).
 * A crash leaves only the .partial, which the next attempt removes. An image the store holds is the finished
 * image, because its ID names its inputs.
 */
export async function buildImage(input: ImageRecipe, node: NodeName, store: ArtifactDirectory, signal: AbortSignal): Promise<ImageManifest> {
  const recipe = parseRecipe(input);
  const checks = smokeChecks(recipe);
  const id = imageIdOf(recipe);
  const built = await store.manifest(id);
  if (built !== null) return built;
  const gondolin = gondolinVersion();
  if (gondolin !== recipe.pins.gondolin) {
    throw new JobFailure("invalid", `this node runs Gondolin ${gondolin}, but the recipe pins ${recipe.pins.gondolin}, which the kernel module seed workaround is tied to`);
  }
  return store.publish(id, async (partial) => {
    const scratch = join(partial, ".scratch");
    const context = join(scratch, "context");
    await writeRecipeFiles(recipe.files, context);
    // The tag only lives until the modes are listed from it.
    const tag = `nexus-pylon:${id}`;
    const seed = join(scratch, "kernel-module-seed");
    const { config, alpine } = gondolinConfig(recipe, tag, seed, context);
    const configFile = join(scratch, "gondolin.json");
    await writeFile(configFile, JSON.stringify(config, null, 2));

    const args = Object.entries(dockerBuildArgs(recipe.pins)).flatMap(([name, value]) => ["--build-arg", `${name}=${value}`]);
    await run("docker", ["build", "--platform", "linux/amd64", "--label", `nexus.image=${id}`, "--tag", tag, ...args, context], signal);
    try {
      // The S1 workaround. Delete this step once Gondolin's kernel-modules copy sets verbatimSymlinks
      // (spikes/UPSTREAM-ISSUE-DRAFT.md).
      await seedKernelModules(config.arch, alpine, recipe.pins.alpineKernel, scratch, seed, signal);
      await run(process.execPath, [gondolinBuild, configFile, partial, join(scratch, "gondolin-work")], signal);
      await restoreModes(tag, partial, `nexus.image=${id}`, signal);
    } finally {
      await run("docker", ["image", "rm", tag], AbortSignal.timeout(60_000))
        .catch((err: Error) => process.stderr.write(`buildImage could not remove ${tag}, so it stays in Docker: ${err.message}\n`));
    }
    await rm(scratch, { recursive: true });

    // Nothing is published unless a pylon booted from these assets works.
    await smokeBoot(partial, checks, id, signal);

    const gondolinManifest = JSON.parse(await readFile(join(partial, "manifest.json"), "utf8")) as { buildId?: string };
    if (gondolinManifest.buildId === undefined) throw new JobFailure("backend", `Gondolin wrote no buildId into ${partial}/manifest.json`);
    return { gondolinBuildId: gondolinManifest.buildId, pins: recipe.pins, builtOn: node, builtAt: new Date().toISOString() };
  }, signal);
}

type SeedAlpine = AlpineConfig & { kernelPackage: string };

/**
 * The gondolin.json fields a recipe may set. The others name host paths (init scripts, sandbox helpers) that
 * Gondolin would read from the build node into the image, or belong to buildImage (postBuild, and init, which
 * buildImage points at the recipe's rootfs-init-extra.sh).
 */
const recipeConfigKeys = new Set(["arch", "distro", "alpine", "oci", "rootfs", "env", "runtimeDefaults"]);

/** The recipe's custom Gondolin rootfs /init, when present. */
const rootfsInit = "rootfs-init.sh";
/** The recipe's snippet that Gondolin's /init runs as root before sandboxd. */
const rootfsInitExtra = "rootfs-init-extra.sh";

/**
 * gondolin.json plus what buildImage adds, checked by Gondolin's own parser: oci.image, the seed copy, and
 * init.rootfsInit / init.rootfsInitExtra pointing at the recipe's copies in `context`.
 */
function gondolinConfig(recipe: ImageRecipe, image: string, seed: string, context: string): { config: BuildConfig; alpine: SeedAlpine } {
  recipeFile(recipe, rootfsInitExtra);
  const hasRootfsInit = recipe.files.some((f) => f.path === rootfsInit);
  try {
    const config = JSON.parse(recipeFile(recipe, "gondolin.json")) as Partial<BuildConfig>;
    const refused = Object.keys(config).filter((key) => !recipeConfigKeys.has(key));
    if (refused.length > 0) throw new Error(`it may not set ${refused.join(", ")}`);
    const alpine = config.alpine;
    if (alpine?.kernelPackage === undefined) throw new Error("it needs alpine.kernelPackage, which the module seed installs");
    const full = parseBuildConfig(JSON.stringify({
      ...config,
      oci: { ...config.oci, image },
      postBuild: { copy: [{ src: seed, dest: "/lib/modules" }] },
      init: {
        ...(hasRootfsInit ? { rootfsInit: join(context, rootfsInit) } : {}),
        rootfsInitExtra: join(context, rootfsInitExtra),
      },
    }));
    return { config: full, alpine: { ...alpine, kernelPackage: alpine.kernelPackage } };
  } catch (err) {
    if (err instanceof JobFailure) throw err;
    throw new JobFailure("invalid", `the recipe's gondolin.json: ${(err as Error).message}`);
  }
}

/**
 * Leaves the Alpine module tree for `kernel`, absolute vmlinuz link included, at `seed`/<kernel>. It comes
 * from a plain Alpine build of the same kernel package with Gondolin's own cache and package index, so it is
 * the tree the OCI build is about to install. A Debian rootfs that already holds that version skips the copy
 * that crashes. A different kernel version would skip nothing, so it fails here instead.
 */
async function seedKernelModules(arch: BuildConfig["arch"], alpine: SeedAlpine, kernel: string, scratch: string, seed: string, signal: AbortSignal): Promise<void> {
  const work = join(scratch, "seed-work");
  const configFile = join(scratch, "seed-gondolin.json");
  const config: BuildConfig = { arch, distro: "alpine", alpine: { ...alpine, rootfsPackages: [alpine.kernelPackage], initramfsPackages: [] } };
  await writeFile(configFile, JSON.stringify(config, null, 2));
  await run(process.execPath, [gondolinBuild, configFile, join(scratch, "seed-assets"), work], signal);
  const modules = join(work, "rootfs", "lib", "modules");
  const versions = await readdir(modules);
  if (versions.length !== 1 || versions[0] !== kernel) {
    throw new JobFailure("invalid", `Gondolin's Alpine ${alpine.version} now installs kernel ${versions.join(", ")}, but pins.json pins ${kernel}. The module seed must match the kernel exactly: update alpineKernel`);
  }
  await mkdir(seed, { recursive: true });
  await rename(join(modules, kernel), join(seed, kernel));
  await rm(work, { recursive: true });
  await rm(join(scratch, "seed-assets"), { recursive: true });
  await rm(configFile);
}

const gondolinPackageJson = createRequire(import.meta.url).resolve("@earendil-works/gondolin/package.json");

function gondolinVersion(): string {
  return (JSON.parse(readFileSync(gondolinPackageJson, "utf8")) as { version: string }).version;
}

/** A file or directory whose full permission bits the rootfs must get back. */
interface ModeFix {
  path: string;
  type: "f" | "d";
  mode: number; // permission bits, at most 0o7777
}

/**
 * find arguments that list, inside the Docker image and as root, since the image ends as user, every file and directory with a bit the non-root
 * extraction loses: setuid, setgid, sticky, and group or other write, which gondolin-build.ts's 022 umask
 * strips. Each line is `<f|d> <octal mode> <path>`.
 */
const modeListingArgs = ["/", "-xdev", "(", "-type", "f", "-o", "-type", "d", ")", "-perm", "/7022", "-printf", "%y %m %p\\n"];

/**
 * Sorted by path. Debian with sudo always has setuid files, so a listing without one means the listing
 * broke, and it throws rather than publish an image whose sudo cannot work.
 */
export function parseModeListing(listing: string): readonly ModeFix[] {
  const fixes = listing.split("\n").filter((line) => line !== "").map((line): ModeFix => {
    const match = /^([fd]) ([0-7]{1,4}) (\/[^\x00-\x1f\x7f]*)$/.exec(line);
    if (match === null) throw new Error(`unexpected mode listing line ${JSON.stringify(line)}`);
    return { type: match[1] as ModeFix["type"], mode: parseInt(match[2]!, 8), path: match[3]! };
  });
  if (!fixes.some((fix) => fix.type === "f" && (fix.mode & 0o6000) !== 0)) {
    throw new Error("the image lists no setuid or setgid file, so the mode listing is broken");
  }
  return fixes.sort((a, b) => compare(a.path, b.path));
}

/** debugfs's command parser takes `""` inside quotes as a quote and has no other escapes. */
const debugfsPath = (path: string): string => `"${path.replaceAll('"', '""')}"`;

/** `sif <path> mode` takes the whole i_mode, so the file type bits go in too. */
export function debugfsModeCommands(fixes: readonly ModeFix[]): string {
  const typeBits = { f: 0o100000, d: 0o040000 } as const;
  return fixes.map((fix) => `sif ${debugfsPath(fix.path)} mode 0${(typeBits[fix.type] | fix.mode).toString(8)}\n`).join("");
}

export function debugfsStatCommands(fixes: readonly ModeFix[]): string {
  return fixes.map((fix) => `stat ${debugfsPath(fix.path)}\n`).join("");
}

/** debugfs -f echoes each command as `debugfs: <command>`, and stat prints `Mode:  04755` (permission bits). */
export function parseDebugfsModes(output: string): ReadonlyMap<string, number> {
  const modes = new Map<string, number>();
  let path: string | null = null;
  for (const line of output.split("\n")) {
    const command = /^debugfs: stat "((?:[^"]|"")*)"$/.exec(line);
    if (command !== null) {
      path = command[1]!.replaceAll('""', '"');
      continue;
    }
    const mode = /\bMode:\s+([0-7]+)/.exec(line);
    if (path !== null && mode !== null) {
      modes.set(path, parseInt(mode[1]!, 8));
      path = null;
    }
  }
  return modes;
}

/** One line per fix whose read-back mode differs or is missing. */
export function modeMismatches(fixes: readonly ModeFix[], modes: ReadonlyMap<string, number>): readonly string[] {
  return fixes.flatMap((fix) => {
    const got = modes.get(fix.path);
    return got === fix.mode ? [] : [`${fix.path}: want ${fix.mode.toString(8)}, got ${got === undefined ? "nothing" : got.toString(8)}`];
  });
}

/** debugfs exits 0 on most errors and reports them on stderr, after its version banner. */
export function debugfsErrors(stderr: string): readonly string[] {
  return stderr.split("\n").filter((line) => line.trim() !== "" && !/^debugfs \d/.test(line));
}

function parseOrFail<T>(parse: () => T): T {
  try {
    return parse();
  } catch (err) {
    throw new JobFailure("backend", (err as Error).message);
  }
}

/**
 * Gives the rootfs of the Gondolin build in `assets` back the modes its extraction lost (buildImage's step
 * 3a), for any build from the Docker image `tag`, which must still exist. The modes are listed as root in a
 * container labelled `label`, written with debugfs and read back, and Gondolin's manifest is updated.
 */
export async function restoreModes(tag: string, assets: string, label: string, signal: AbortSignal): Promise<void> {
  const listing = await run("docker", ["run", "--rm", "--network", "none", "--label", label, "--user", "0:0", "--entrypoint", "find", tag, ...modeListingArgs], signal);
  const fixes = parseOrFail(() => parseModeListing(listing.stdout));
  const manifestFile = join(assets, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestFile, "utf8")) as GondolinManifest;
  const rootfs = join(assets, manifest.assets.rootfs);
  const scratch = await mkdtemp(join(tmpdir(), "nexus-modes-"));
  try {
    const writes = join(scratch, "debugfs-modes.txt");
    const reads = join(scratch, "debugfs-stat.txt");
    await writeFile(writes, debugfsModeCommands(fixes));
    await writeFile(reads, debugfsStatCommands(fixes));
    const written = await run("debugfs", ["-w", "-f", writes, rootfs], signal);
    const errors = debugfsErrors(written.stderr);
    if (errors.length > 0) throw new JobFailure("backend", `debugfs could not restore modes in ${rootfs}`, errors.join("\n"));
    const mismatches = modeMismatches(fixes, parseDebugfsModes((await run("debugfs", ["-f", reads, rootfs], signal)).stdout));
    if (mismatches.length > 0) throw new JobFailure("backend", `${mismatches.length} modes did not stick in ${rootfs}`, mismatches.join("\n"));
  } finally {
    await rm(scratch, { recursive: true });
  }

  // The rootfs changed, so Gondolin's checksum and its content-derived build ID are recomputed with its own function.
  const { computeAssetBuildId } = (await import(pathToFileURL(join(dirname(gondolinPackageJson), "dist", "src", "assets.js")).href)) as {
    computeAssetBuildId(input: { checksums: GondolinManifest["checksums"]; arch?: string }): string;
  };
  manifest.checksums.rootfs = await sha256Of(createReadStream(rootfs));
  manifest.buildId = computeAssetBuildId({ checksums: manifest.checksums, arch: manifest.config.arch });
  await writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  if (!verifyAssets(assets)) throw new JobFailure("backend", `Gondolin's manifest in ${assets} does not verify after the mode fix`);
}

interface GondolinManifest {
  buildId?: string;
  config: { arch: string };
  assets: { rootfs: string };
  checksums: { kernel: string; initramfs: string; rootfs: string; krunKernel?: string; krunInitrd?: string };
}

const smokeHost = "api.anthropic.com";

interface SmokeCheck {
  name: string;
  argv: readonly string[];
  /** Stdout and stderr together after a zero exit: exactly this string, or matching this pattern. */
  expect: string | RegExp;
}

/** Stderr joins stdout, so a check's `expect` sees both. */
const userSmoke = (script: string): readonly string[] => asUser(`exec 2>&1; ${script}`);
const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The nexus CLI has no pin. Its script declares the version that `nexus --version` prints. */
function nexusCliVersion(recipe: ImageRecipe): string {
  const declared = /^const version = "(\d+\.\d+\.\d+)";$/m.exec(recipeFile(recipe, "nexus"));
  if (declared === null) throw new JobFailure("invalid", 'the recipe\'s nexus script declares no `const version = "X.Y.Z";`');
  return declared[1]!;
}

/**
 * Each tool's `--version` output for its pin, in the format that tool prints it. Neovim's is its first line,
 * because the lines after it describe the build rather than the release.
 */
function versionChecks(recipe: ImageRecipe & { pins: BuildPins }): SmokeCheck[] {
  const { pins } = recipe;
  const versions: [tool: string, script: string, output: string][] = [
    ["node", "node --version", `v${pins.node}`],
    ["claude", "claude --version", `${pins.claudeCode} (Claude Code)`],
    ["pi", "pi --version", pins.pi],
    ["codex", "codex --version", `codex-cli ${pins.codex}`],
    ["codex-acp", "codex-acp --version", `@agentclientprotocol/codex-acp ${pins.codexAcp}`],
    ["herdr-core", "herdr-core --version", `hc ${pins.herdrCore}`],
    ["pi-env", `${piEnv} --version`, `pi-env ${pins.piEnv}`],
    ["nexus", "nexus --version", `nexus ${nexusCliVersion(recipe)}`],
    ["nvim", "nvim --version | head -n 1", `NVIM v${pins.neovim}`],
    ["go", "go version", `go version go${pins.go} linux/amd64`],
    ["task", "task --version", pins.task],
    ["pnpm", "pnpm --version", pins.pnpm],
  ];
  return versions.map(([tool, script, output]) => ({ name: `${tool} version`, argv: userSmoke(script), expect: `${output}\n` }));
}

/** Plain execs run with sandboxd's environment, and `runuser -l` gives the login shell that SSH and Herdr Core terminals get. */
export function smokeChecks(recipe: ImageRecipe & { pins: BuildPins }): readonly SmokeCheck[] {
  const { pins } = recipe;
  const agentSetup = installedLayout(agentSetupOf(recipe));
  return [
    {
      name: "exec environment",
      argv: ["node", "-p", "`${process.version} ${process.env.NODE_EXTRA_CA_CERTS} ${process.env.PI_OFFLINE} ${process.env.CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL}`"],
      expect: new RegExp(`^v${literal(pins.node)} /run/gondolin/ca-certificates\\.crt 1 1\\n$`),
    },
    {
      name: "user",
      argv: userSmoke("id; stat -c '%a %U' /usr/bin/sudo; sudo -n true && echo sudo ok; stat -c '%U %a' workspace; cat /proc/sys/kernel/hostname; getent hosts pylon; getent ahostsv4 pylon | head -n 1"),
      expect: /^uid=1000\(user\) gid=1000\(user\) [^\n]*\n4755 root\nsudo ok\nuser 755\npylon\n::1\s+pylon\n127\.0\.[01]\.1\s+STREAM pylon\n$/,
    },
    {
      // Ahead of the agent setup check, whose pi starts a Claude session on this throwaway disk.
      name: "no build sessions",
      argv: userSmoke("ls -d .nexus .claude/projects .claude/session-env .pi/agent/sessions 2>/dev/null; echo clean"),
      expect: "clean\n",
    },
    ...versionChecks(recipe),
    {
      // Load the shared libraries in the real guest; merely finding package names in the recipe proves nothing.
      name: "Chromium runtime",
      argv: userSmoke(`python3 -c 'import ctypes; [ctypes.CDLL(lib) for lib in ["libasound.so.2", "libatk-1.0.so.0", "libatk-bridge-2.0.so.0", "libatspi.so.0", "libcairo.so.2", "libcups.so.2", "libdbus-1.so.3", "libdrm.so.2", "libgbm.so.1", "libglib-2.0.so.0", "libnspr4.so", "libnss3.so", "libpango-1.0.so.0", "libX11.so.6", "libxcb.so.1", "libXcomposite.so.1", "libXdamage.so.1", "libXext.so.6", "libXfixes.so.3", "libxkbcommon.so.0", "libXrandr.so.2"]]; print("Chromium runtime ready")'`),
      expect: "Chromium runtime ready\n",
    },
    {
      name: "guest tools",
      argv: userSmoke("command -v ssh sshd sandboxssh rg fd gofmt gcc nexus-dockerd; grep -c '^Include /etc/ssh/ssh_config.d/\\*.conf' /etc/ssh/ssh_config"),
      expect: "/usr/bin/ssh\n/usr/sbin/sshd\n/usr/bin/sandboxssh\n/usr/bin/rg\n/usr/local/bin/fd\n/usr/local/go/bin/gofmt\n/usr/bin/gcc\n/usr/local/bin/nexus-dockerd\n1\n",
    },
    {
      // nexus-kvm runs only when the boot spec asks for it, and this boot did not.
      name: "no KVM without nested virtualization",
      argv: ["sh", "-c", "test ! -e /dev/kvm && ! grep -q '^kvm' /proc/modules && echo unloaded"],
      expect: "unloaded\n",
    },
    {
      // The layout comes from the recipe's manifest, not the copy in the image.
      name: "agent setup",
      argv: userSmoke(`node ${agentSetupInstaller} check ${shellQuote(JSON.stringify(agentSetup))}`),
      expect: "ok\n",
    },
    {
      // Gondolin's rootfs copy rewrites the Dockerfile's absolute link as ../../.nexus/PYLON.md, so this checks
      // where the link leads, not its text. PYLON.md itself appears only on spawn, hence -m.
      name: "pylon guide",
      argv: userSmoke("cat ~/.claude/CLAUDE.md; realpath -m ~/.pi/agent/AGENTS.md"),
      expect: `@~${pylonGuideFile.slice(home.length)}\n${pylonGuideFile}\n`,
    },
    {
      // The recipe's copy is the policy, which build.test.ts holds to Opus, Sonnet and Haiku without Fable.
      name: "Claude Code's managed model policy",
      argv: userSmoke(`stat -c '%U %G %a' ${dirname(claudeManagedSettings)} ${claudeManagedSettings}; test -w ${claudeManagedSettings} || echo read-only; cat ${claudeManagedSettings}`),
      expect: `root root 755\nroot root 644\nread-only\n${recipeFile(recipe, "claude-managed-settings.json")}`,
    },
    {
      // gh's version line carries a release date that the pin does not know. The token is read when git asks.
      name: "gh and git credentials",
      argv: userSmoke("gh --version | head -n 1; printf 'protocol=https\\nhost=github.com\\n\\n' | GIT_TERMINAL_PROMPT=0 GH_TOKEN=nexus-smoke git credential fill"),
      expect: new RegExp(`^gh version ${literal(pins.gh)} \\(\\d{4}-\\d{2}-\\d{2}\\)\\n(?:[^\\n]*\\n)*password=nexus-smoke\\n$`),
    },
    {
      name: "Herdr Core answers as hc and types nothing on its own",
      argv: userSmoke("hc --version; cat ~/.config/herdr-core/config.toml"),
      expect: `hc ${pins.herdrCore}\nnotes = false\n`,
    },
    {
      // The subshell exits at once, so tini adopts its `sleep 0`. A second later tini's only child is sh, not
      // sh and a zombie.
      name: "tini reaps orphans",
      argv: userSmoke(`tini --version; tini -s -- sh -c '(sleep 0 &); sleep 1; ps -o stat= --ppid "$PPID"'`),
      expect: /^tini version \d+\.\d+\.\d+[^\n]*\n[^Z\n]+\n$/,
    },
    {
      // A plain exec runs under sandboxd, outside any tini -s tree, so the subshell's `sleep 0` is orphaned to
      // PID 1, which must reap it.
      name: "PID 1 reaps orphans",
      argv: ["sh", "-c", 'ps -o comm= -p 1; pid="$( (sleep 0 >/dev/null & echo $!) )"; sleep 1; ps -o stat= -p "$pid" || echo reaped'],
      expect: "tini\nreaped\n",
    },
    {
      name: "sandboxd output",
      argv: ["sh", "-c", 'pid="$(pidof sandboxd)" && readlink "/proc/$pid/fd/1" "/proc/$pid/fd/2"'],
      expect: "/dev/null\n/dev/null\n",
    },
    {
      name: "baked dotfiles",
      argv: userSmoke(`stat -c %U ${bakedDotfilesDir} && git clone -q ${bakedDotfilesDir} "$(mktemp -d)/dotfiles" && echo cloned && git -C ${bakedDotfilesDir} log -1 --format=%s`),
      expect: new RegExp(`^user\\ncloned\\ndotfiles common layer at ${literal(pins.dotfilesCommon)}\\n$`),
    },
    {
      // The harness starts the daemon this way, through a login shell, and reads its sync line.
      name: "pi-env daemon",
      argv: userSmoke(`bash -lc 'exec ${piEnv} "$@"' pi-env serve --token 00ff </dev/null`),
      expect: /^PI-ENV 00ff\n/,
    },
    {
      name: "Claude turn snapshot",
      argv: userSmoke(`d="$(mktemp -d)" && git -C "$d" init -q && echo a > "$d/a" && node --input-type=module -e "const { snapshotTurn } = await import('${nexusTurn}'); console.log(await snapshotTurn(process.argv[1], 'smoke', 60_000))" "$d" && git -C "$d" log -1 --format=%s refs/nexus/turn`),
      expect: "true\nNexus turn smoke\n",
    },
    {
      name: "TLS through Gondolin's interception",
      argv: userSmoke(`curl -sS -o /dev/null -w '%{http_code}\\n' https://${smokeHost}/v1/models && node -e "fetch('https://${smokeHost}/v1/models').then((r) => console.log(r.status))"`),
      expect: /^401\n401\n$/,
    },
    {
      // Last, because it leaves the guest with KVM loaded. The build node's host must pass nested virtualization
      // through, as infra-testbench's does, or no verify pylon could run on it either.
      name: "nexus-kvm loads KVM for user",
      argv: ["sh", "-c", `${nexusKvm} && cut -d ' ' -f 1 /proc/modules | grep -E '^(irqbypass|kvm|kvm_intel|kvm_amd|overlay)$' | sort && runuser -u user -- python3 -c 'import os; os.close(os.open(\"/dev/kvm\", os.O_RDWR))' && echo user opens /dev/kvm`],
      expect: /^irqbypass\nkvm\nkvm_(?:intel|amd)\noverlay\nuser opens \/dev\/kvm\n$/,
    },
  ];
}

export function smokeFailure(check: SmokeCheck, exitCode: number, output: string): string | undefined {
  if (exitCode !== 0) return `exited ${exitCode}`;
  if (typeof check.expect === "string") {
    return output === check.expect ? undefined : `expected ${JSON.stringify(check.expect)}, got ${JSON.stringify(output)}`;
  }
  return check.expect.test(output) ? undefined : `output does not match ${check.expect}`;
}

async function smokeBoot(assets: string, checks: readonly SmokeCheck[], id: ImageId, signal: AbortSignal): Promise<void> {
  const fail = (check: string, message: string, log = ""): never => {
    throw new JobFailure("setup-failed", `smoke boot of ${id}: ${check}: ${message}`, log);
  };
  const vm = await VM.create({
    sandbox: { vmm: "qemu", accel: "kvm", imagePath: assets },
    rootfs: { mode: "memory" },
    memory: "4G",
    cpus: 2,
    httpHooks: createHttpHooks({ allowedHosts: [smokeHost] }).httpHooks,
    sessionLabel: `nexus-image-smoke:${id}`,
  }).catch((err: Error) => fail("boot", err.message));
  try {
    const exec = async (argv: readonly string[]) => {
      const result = await vm.exec([...argv], { signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) });
      return { exitCode: result.exitCode, output: result.stdout + result.stderr };
    };
    for (const check of checks) {
      const { exitCode, output } = await exec(check.argv);
      const failure = smokeFailure(check, exitCode, output);
      if (failure !== undefined) fail(check.name, failure, output);
    }

    // sandboxd as tini's child has no PID 1 immunity to the SIGPIPE that this write raises in it.
    const closed = vm.exec(["sh", "-c", "exec 0<&-; echo ready; sleep 1"], { stdin: true, stdout: "pipe", signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) });
    const written = closed.result.catch((err: Error) => fail("stdin to a closed pipe", err.message));
    const ready = await Promise.race([once(closed.stdout!, "data").then(() => true, () => false), written.then(() => false)]);
    if (!ready) fail("stdin to a closed pipe", "the exec ended before it printed ready");
    closed.write("x\n");
    const result = await written;
    if (result.exitCode !== 0) fail("stdin to a closed pipe", `exited ${result.exitCode}`, result.stdout + result.stderr);
    const after = await exec(["true"]).catch((err: Error) => fail("stdin to a closed pipe", `the next exec failed: ${err.message}`));
    if (after.exitCode !== 0) fail("stdin to a closed pipe", `the next exec exited ${after.exitCode}`, after.output);
  } finally {
    await vm.close();
  }
}

const logTailBytes = 16_384;

/**
 * Tees the command's output to this process's stderr for the build log, and keeps its tail for the JobFailure. An abort signals the whole process group, because Gondolin's build runs docker, mke2fs
 * and others as its own children, and rejects only once every process in the group is gone.
 */
async function run(command: string, args: readonly string[], signal: AbortSignal): Promise<{ stdout: string; stderr: string }> {
  signal.throwIfAborted();
  const child = spawn(command, args, { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const terminate = () => {
    if (child.pid !== undefined) signalGroup(child.pid, "SIGTERM");
  };
  signal.addEventListener("abort", terminate, { once: true });
  let tail = "";
  const output = { stdout: "", stderr: "" };
  for (const stream of ["stdout", "stderr"] as const) {
    child[stream].setEncoding("utf8");
    child[stream].on("data", (chunk: string) => {
      process.stderr.write(chunk);
      tail = (tail + chunk).slice(-logTailBytes);
      output[stream] += chunk;
    });
  }
  let code: number | null;
  let killedBy: NodeJS.Signals | null;
  try {
    [code, killedBy] = (await once(child, "close")) as [number | null, NodeJS.Signals | null];
  } finally {
    signal.removeEventListener("abort", terminate);
  }
  if (signal.aborted) {
    await reapGroup(child.pid!, command);
    throw signal.reason;
  }
  if (code !== 0) throw new JobFailure("backend", `${command} ${args[0]} ${killedBy === null ? `exited ${code}` : `was killed by ${killedBy}`}`, tail);
  return output;
}

if (import.meta.main) {
  const [node, artifacts] = process.argv.slice(2);
  if (node === undefined || artifacts === undefined) {
    console.error("usage: node src/image/build.ts <node name> <artifacts directory>");
    process.exit(64);
  }
  const recipe = await loadImageRecipe();
  const manifest = await buildImage(recipe, node as NodeName, artifactDirectory(artifacts, tarCodec), AbortSignal.timeout(30 * 60_000));
  console.log(JSON.stringify(manifest, null, 2));
}
