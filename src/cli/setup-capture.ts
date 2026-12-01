/**
 * The reader of `nexus setup sync`: the files setupFiles lists under one home, on macOS or Linux. It opens nothing else,
 * so no credentials file is read: ~/.claude/.credentials.json, which holds Claude Code's OAuth tokens on Linux (macOS
 * keeps them in the Keychain), ~/.codex/auth.json, which holds Codex's API key or ChatGPT tokens, and
 * ~/.codex/.credentials.json, where Codex keeps MCP servers' OAuth tokens when it has no keyring. A listed path that is a
 * link to one of those is refused by its real path, which is resolved without opening the file. readBundle packs the
 * plugins and skills Claude Code has under ~/.claude/plugins and ~/.claude/skills, and reads nothing else there.
 */
import { lstat, readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { isSetupPath, maxSetupFileBytes, maxSetupFiles, setupFiles, type BundleFile, type BundleLeftOut, type SetupBundle, type SetupUpload } from "../contract/setup.ts";
import type { BundleId } from "../ids.ts";
import { leaveOuts, pluginMarkers, type LeaveOut } from "../image/agent-setup.ts";
import { bundleIdOf, bundleName, bundleTooLarge, canonicalBundle, pluginParts } from "../setup-bundle.ts";
import { bundleSecrets } from "../setup-scrub.ts";
import { compare } from "../util/compare.ts";

/** The names of the files that hold a token: those in ~/.claude and ~/.codex, and ~/.claude.json, which Claude Code keeps beside ~/.claude. */
export const credentialFiles: readonly string[] = [".credentials.json", "auth.json", ".claude.json"];

/** The calls the reader makes, which a test records. */
export interface SetupIo { readFile(path: string): Promise<Buffer>; readdir: typeof readdir; lstat: typeof lstat; stat: typeof stat; realpath: typeof realpath; readlink: typeof readlink }
const fsIo: SetupIo = { readFile: (path) => readFile(path), readdir, lstat, stat, realpath, readlink };

export type SetupRead = { kind: "read"; files: readonly SetupUpload[] } | { kind: "refused"; problems: readonly string[] };

const missing = (err: unknown) => ["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "");

/** The path at `full` and each target its links name in turn, none of them opened, or null when the chain ends at nothing. */
async function chain(io: SetupIo, full: string): Promise<string[] | null> {
  const hops = [full];
  while (hops.length < 40) {
    const at = hops.at(-1)!;
    try {
      if (!(await io.lstat(at)).isSymbolicLink()) return hops;
      // A relative target is relative to the folder the link is really in, and is left as written, since `a/..` is
      // where a's own link leads and then up, which only the file system resolves.
      const target = await io.readlink(at);
      hops.push(isAbsolute(target) ? target : `${await io.realpath(dirname(at))}/${target}`);
    } catch (err) {
      if (missing(err)) return null;
      throw err;
    }
  }
  return hops;
}

/** Whether `bytes` read back as the same UTF-8 text, with no NUL. */
function textOf(bytes: Buffer): string | null {
  const content = bytes.toString("utf8");
  return content.includes("\0") || !Buffer.from(content, "utf8").equals(bytes) ? null : content;
}

/**
 * Reads every listed file that exists. Refuses, listing every problem, a file over the overlay's limit, one that is not
 * text, a link that passes through a credentials file, and a link to a file of ~/.claude or ~/.codex the list does not name.
 */
export async function readSetup(home: string, io: SetupIo = fsIo): Promise<SetupRead> {
  const problems: string[] = [];
  const files: SetupUpload[] = [];
  /** ~/.claude and ~/.codex with their links resolved, and the name each has under the home. */
  const agentDirs: { real: string; name: string }[] = [];
  for (const name of [".claude", ".codex"]) {
    try {
      agentDirs.push({ real: await io.realpath(join(home, name)), name });
    } catch (err) {
      if (!missing(err)) throw err;
    }
  }

  async function readOne(path: string): Promise<void> {
    const full = join(home, path);
    const hops = await chain(io, full);
    if (hops === null) return;
    const through = hops.find((hop) => credentialFiles.includes(basename(hop)));
    if (through !== undefined) return void problems.push(`~/${path} is a link through ${through}, a credentials file, which nexus setup sync never reads`);
    let real: string;
    try {
      real = await io.realpath(full);
    } catch (err) {
      if (missing(err)) return;
      throw err;
    }
    if (credentialFiles.includes(basename(real))) return void problems.push(`~/${path} is a link to ${real}, a credentials file, which nexus setup sync never reads`);
    const inside = agentDirs.find((dir) => real.startsWith(`${dir.real}${sep}`));
    if (inside !== undefined && !isSetupPath(`${inside.name}/${relative(inside.real, real).split(sep).join("/")}`)) return void problems.push(`~/${path} is a link to ${real}, which is not on the list nexus setup sync reads`);
    const facts = await io.stat(real);
    if (!facts.isFile()) return void problems.push(`~/${path} is not a file`);
    if (facts.size > maxSetupFileBytes) return void problems.push(`~/${path} is ${facts.size} bytes, over the ${maxSetupFileBytes}-byte limit of a file a pylon is given`);
    const content = textOf(await io.readFile(real));
    if (content === null) return void problems.push(`~/${path} is not UTF-8 text`);
    files.push({ path, content });
  }

  /** The .md files under a listed folder, links to files followed, links to folders not, at most four folders deep. */
  async function walk(folder: string, depth: number): Promise<void> {
    let entries: string[];
    try {
      entries = (await io.readdir(join(home, folder))).sort();
    } catch (err) {
      if (missing(err)) return;
      throw err;
    }
    for (const name of entries) {
      const path = `${folder}/${name}`;
      const kind = await io.lstat(join(home, path));
      if (kind.isDirectory() && depth < 4) await walk(path, depth + 1);
      else if (name.endsWith(".md") && (kind.isFile() || kind.isSymbolicLink())) await readOne(path);
    }
  }

  for (const file of setupFiles) {
    if ("folder" in file) await walk(file.path, 1);
    else await readOne(file.path);
  }
  if (files.length > maxSetupFiles) problems.push(`there are ${files.length} files to sync, over the ${maxSetupFiles} a pylon is given: ${files.map((f) => f.path).join(", ")}`);
  return problems.length > 0 ? { kind: "refused", problems } : { kind: "read", files: files.sort((a, b) => a.path < b.path ? -1 : 1) };
}

export type BundleRead =
  | { kind: "packed"; bundle: SetupBundle; id: BundleId; leftOut: readonly BundleLeftOut[] }
  | { kind: "refused"; problems: readonly string[] };

const textOnly = "it is not UTF-8 text, and a bundle carries text only";

/**
 * Packs the Claude Code plugins and skills and Codex skills of the home at `home` into one bundle. It reads only
 * ~/.claude/plugins/installed_plugins.json's user-scope entries, ~/.claude/settings.json's `enabledPlugins` and
 * `skillOverrides`, each enabled plugin's installPath, which must be under ~/.claude/plugins, each entry of
 * ~/.claude/skills that holds a SKILL.md, and each entry of ~/.codex/skills and ~/.agents/skills that holds a
 * SKILL.md (~/.codex/skills takes precedence on name collision). A link is followed to a file inside its plugin's or
 * skill's folder, and one through a credentials file refuses the bundle. The image's leave-out rules apply, and each
 * file that is not text is left out. Every file is put to the secret test with the names of the person's own secrets
 * `secrets`, and any secret refuses the bundle, naming the file and the key. Lists every problem rather than the first.
 */
export async function readBundle(home: string, secrets: ReadonlySet<string>, io: SetupIo = fsIo): Promise<BundleRead> {
  const problems: string[] = [];
  const leftOut: BundleLeftOut[] = [];
  const files: (BundleFile & { source: string })[] = [];
  const plugins: { id: string; version: string }[] = [];
  const skills: string[] = [];
  const codexSkills: string[] = [];
  const claude = join(home, ".claude");
  const rule = (kind: LeaveOut["kind"], name: string) => leaveOuts.find((r) => r.kind === kind && r.name === name);

  /** A JSON file's object, `{}` when it is absent, or null after recording why it cannot be read. */
  async function config(path: string): Promise<Record<string, unknown> | null> {
    const hops = await chain(io, join(home, path));
    if (hops === null) return {};
    const through = hops.find((hop) => credentialFiles.includes(basename(hop)));
    if (through !== undefined) {
      problems.push(`~/${path} is a link through ${through}, a credentials file, which nexus setup sync never reads`);
      return null;
    }
    try {
      const value: unknown = JSON.parse((await io.readFile(join(home, path))).toString("utf8"));
      if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch {
      // Refused below, as a file that is not a JSON object.
    }
    problems.push(`~/${path} is not a JSON object`);
    return null;
  }
  const record = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};

  /**
   * Every file under `root`, a plugin's or skill's real folder, into the bundle under `prefix`, each named by its path
   * under the home through `source`. `what` names the plugin or skill in what it leaves out.
   */
  async function pack(root: string, dir: string, prefix: string, source: string, what: string, skip: ReadonlySet<string>, allowedRoots: readonly string[] = [root]): Promise<void> {
    for (const name of (await io.readdir(dir)).sort()) {
      const full = join(dir, name);
      const rel = relative(root, full).split(sep).join("/");
      if (skip.has(rel)) continue;
      const kind = await io.lstat(full);
      if (kind.isDirectory()) {
        await pack(root, full, prefix, source, what, skip, allowedRoots);
        continue;
      }
      let real = full;
      if (kind.isSymbolicLink()) {
        const hops = await chain(io, full);
        if (hops === null) continue;
        const through = hops.find((hop) => credentialFiles.includes(basename(hop)));
        if (through !== undefined) {
          problems.push(`~/${source}/${rel} is a link through ${through}, a credentials file, which nexus setup sync never reads`);
          continue;
        }
        real = await io.realpath(full);
        if ((await io.stat(real)).isDirectory()) {
          leftOut.push({ what, path: rel, why: "it is a link to a folder, which a bundle does not follow" });
          continue;
        }
        if (!allowedRoots.some((allowed) => real.startsWith(`${allowed}${sep}`))) {
          leftOut.push({ what, path: rel, why: `it is a link to ${real}, outside the folder` });
          continue;
        }
      }
      const facts = await io.stat(real);
      if (!facts.isFile()) continue;
      const content = textOf(await io.readFile(real));
      if (content === null) {
        leftOut.push({ what, path: rel, why: textOnly });
        continue;
      }
      files.push({ path: `${prefix}/${rel}`, content, ...(facts.mode & 0o111) !== 0 ? { executable: true as const } : {}, source: `${source}/${rel}` });
    }
  }

  const installed = await config(".claude/plugins/installed_plugins.json");
  const settings = await config(".claude/settings.json");
  if (installed === null || settings === null) return { kind: "refused", problems };
  const enabled = record(settings.enabledPlugins);
  const off = new Set(Object.entries(record(settings.skillOverrides)).flatMap(([name, value]) => value === "off" ? [name] : []));

  let pluginsRoot: string | null = null;
  try {
    pluginsRoot = await io.realpath(join(claude, "plugins"));
  } catch (err) {
    if (!missing(err)) throw err;
  }
  for (const [id, installs] of Object.entries(record(installed.plugins)).sort(([a], [b]) => compare(a, b))) {
    const install = (Array.isArray(installs) ? installs as unknown[] : []).map(record).find((i) => i.scope === "user");
    if (install === undefined || enabled[id] !== true) continue;
    const what = `claude plugin ${id}`;
    const left = rule("claude-plugin", id);
    if (left !== undefined) {
      leftOut.push({ what, why: left.why });
      continue;
    }
    const { name, marketplace } = pluginParts(id);
    if (!bundleName.test(name) || !bundleName.test(marketplace)) {
      leftOut.push({ what, why: "it is not <name>@<marketplace>, each a folder's name a pylon can make" });
      continue;
    }
    const at = typeof install.installPath === "string" ? install.installPath : "";
    const inside = (path: string, under: string | null) => under !== null && path.startsWith(`${under}${sep}`);
    let real: string | null = null;
    try {
      real = await io.realpath(at);
    } catch (err) {
      if (!missing(err) && at !== "") throw err;
    }
    if (!inside(normalize(at), join(claude, "plugins")) || real === null || !inside(real, pluginsRoot)) {
      problems.push(`${what}: its installPath ${at || "(none)"} is not a folder under ~/.claude/plugins, which is all nexus setup sync reads of a plugin`);
      continue;
    }
    plugins.push({ id, version: typeof install.version === "string" ? install.version : "" });
    await pack(real, real, `plugins/${marketplace}/${name}`, relative(home, normalize(at)).split(sep).join("/"), what, pluginMarkers);
  }

  /** Real directories of ~/.claude and ~/.codex, so a Stow-style SKILL.md symlink never widens a skill's root into agent config. */
  const agentRealDirs: string[] = [];
  for (const name of [".claude", ".codex"]) {
    try {
      agentRealDirs.push(await io.realpath(join(home, name)));
    } catch (err) {
      if (!missing(err)) throw err;
    }
  }
  /**
   * Allowed symlink target roots for a skill directory. A dotfile manager such as GNU Stow may create a real skill
   * directory whose files (including SKILL.md) are symlinks into a single source folder outside ~/.claude and ~/.codex.
   */
  async function skillRoots(real: string): Promise<string[]> {
    const roots = [real];
    const skillMd = join(real, "SKILL.md");
    try {
      if ((await io.lstat(skillMd)).isSymbolicLink()) {
        const hops = await chain(io, skillMd);
        if (hops === null || hops.some((hop) => credentialFiles.includes(basename(hop)))) return roots;
        const target = await io.realpath(skillMd);
        const dir = dirname(target);
        const insideAgent = agentRealDirs.some((a) => dir === a || dir.startsWith(`${a}${sep}`));
        if (basename(target) === "SKILL.md" && dir !== real && !insideAgent) roots.push(dir);
      }
    } catch (err) {
      if (!missing(err)) throw err;
    }
    return roots;
  }

  let entries: string[] = [];
  try {
    entries = (await io.readdir(join(claude, "skills"))).sort();
  } catch (err) {
    if (!missing(err)) throw err;
  }
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const at = join(claude, "skills", name);
    const hops = await chain(io, at);
    const through = hops?.find((hop) => credentialFiles.includes(basename(hop)));
    if (through !== undefined) {
      problems.push(`~/.claude/skills/${name} is a link through ${through}, a credentials file, which nexus setup sync never reads`);
      continue;
    }
    let real: string;
    try {
      real = await io.realpath(at);
      if (!(await io.stat(real)).isDirectory() || !(await io.stat(join(real, "SKILL.md"))).isFile()) continue;
    } catch (err) {
      if (missing(err)) continue;
      throw err;
    }
    const what = `skill ${name}`;
    const left = rule("skill", name);
    if (left !== undefined || off.has(name) || !bundleName.test(name)) {
      leftOut.push({ what, why: left?.why ?? (off.has(name) ? "skillOverrides turns it off" : "its name is not a folder's name a pylon can make") });
      continue;
    }
    const before = files.length;
    await pack(real, real, `skills/${name}`, `.claude/skills/${name}`, what, new Set(), await skillRoots(real));
    // A SKILL.md that is a link out of the folder is left out, and Claude Code loads no skill without one.
    if (!files.slice(before).some((f) => f.path === `skills/${name}/SKILL.md`)) {
      files.splice(before);
      leftOut.push({ what, why: "its SKILL.md was left out, and Claude Code loads no skill without one" });
      continue;
    }
    skills.push(name);
  }

  const seenCodex = new Set<string>();
  for (const rootRel of [".codex/skills", ".agents/skills"]) {
    let codexEntries: string[] = [];
    try {
      codexEntries = (await io.readdir(join(home, rootRel))).sort();
    } catch (err) {
      if (!missing(err)) throw err;
    }
    for (const name of codexEntries) {
      if (name.startsWith(".") || seenCodex.has(name)) continue;
      const at = join(home, rootRel, name);
      const hops = await chain(io, at);
      const through = hops?.find((hop) => credentialFiles.includes(basename(hop)));
      if (through !== undefined) {
        problems.push(`~/${rootRel}/${name} is a link through ${through}, a credentials file, which nexus setup sync never reads`);
        continue;
      }
      let real: string;
      try {
        real = await io.realpath(at);
        if (!(await io.stat(real)).isDirectory() || !(await io.stat(join(real, "SKILL.md"))).isFile()) continue;
      } catch (err) {
        if (missing(err)) continue;
        throw err;
      }
      seenCodex.add(name);
      const what = `codex skill ${name}`;
      const left = rule("skill", name);
      if (left !== undefined || !bundleName.test(name)) {
        leftOut.push({ what, why: left?.why ?? "its name is not a folder's name a pylon can make" });
        continue;
      }
      const before = files.length;
      await pack(real, real, `codex-skills/${name}`, `${rootRel}/${name}`, what, new Set(), await skillRoots(real));
      if (!files.slice(before).some((f) => f.path === `codex-skills/${name}/SKILL.md`)) {
        files.splice(before);
        leftOut.push({ what, why: "its SKILL.md was left out, and Codex loads no skill without one" });
        continue;
      }
      codexSkills.push(name);
    }
  }

  problems.push(...bundleSecrets(files.map((f) => ({ path: f.source, content: f.content })), secrets));
  const bundle = canonicalBundle({
    plugins,
    skills,
    ...(codexSkills.length > 0 ? { codexSkills } : {}),
    files: files.map(({ source: _, ...file }) => file),
  });
  const large = bundleTooLarge(bundle.files.reduce((sum, f) => sum + Buffer.byteLength(f.content, "utf8"), 0), bundle.files.length);
  if (large !== null) {
    const largest = [...files].sort((a, b) => b.content.length - a.content.length).slice(0, 3).map((f) => `~/${f.source}`);
    problems.push(`${large}. The largest files are ${largest.join(", ")}`);
  }
  return problems.length > 0 ? { kind: "refused", problems } : { kind: "packed", bundle, id: bundleIdOf(bundle), leftOut };
}
