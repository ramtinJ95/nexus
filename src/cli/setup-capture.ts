/**
 * The reader of `nexus setup sync`: the files setupFiles lists under one home, on macOS or Linux. It opens nothing else,
 * so no credentials file is read: ~/.claude/.credentials.json, which holds Claude Code's OAuth tokens on Linux (macOS
 * keeps them in the Keychain), ~/.codex/auth.json, which holds Codex's API key or ChatGPT tokens, and
 * ~/.codex/.credentials.json, where Codex keeps MCP servers' OAuth tokens when it has no keyring. A listed path that is a
 * link to one of those is refused by its real path, which is resolved without opening the file. readBundle packs the
 * plugins Claude Code has under ~/.claude/plugins and each harness's skills from the folders skillFolders names, and
 * reads nothing else there.
 */
import type { Stats } from "node:fs";
import { lstat, readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { harnesses } from "../protocol/harnesses.ts";
import { maxSetupFileBytes, maxSetupFiles, skillFolders, type BundleFile, type BundleLeftOut, type SetupBundle, type SetupUpload, type SkillHarness } from "../contract/setup.ts";
import { pluginMarkers, type LeaveOut } from "../setup-rules.ts";
import { isSetupPath, setupFiles } from "../setup-files.ts";
import { bundleName, bundleTooLarge, canonicalBundle, largestFiles, pluginLabel, pluginParts, skillLabel } from "../setup-bundle.ts";
import { bundleSecrets } from "../setup-scrub.ts";
import { compare } from "../util/compare.ts";

/** The names of the files that hold a token: those in ~/.claude and ~/.codex, and ~/.claude.json, which Claude Code keeps beside ~/.claude. */
const credentialFiles: readonly string[] = [".credentials.json", "auth.json", ".claude.json"];

/** The calls the reader makes, which a test records. */
export interface SetupIo { readFile(path: string): Promise<Buffer>; readdir: typeof readdir; lstat: typeof lstat; stat: typeof stat; realpath: typeof realpath; readlink: typeof readlink }
const fsIo: SetupIo = { readFile: (path) => readFile(path), readdir, lstat, stat, realpath, readlink };

/** How many of the reader's calls are in flight at once, so a large home is read in parallel without running out of file descriptors. */
const ioSlots = 32;

/**
 * `io` with at most `slots` of its calls in flight. Each call holds a slot only while it runs, never while the reader
 * waits on other calls, so a folder's reader that waits on its subfolders' cannot starve them.
 */
function limited(io: SetupIo, slots: number): SetupIo {
  let free = slots;
  const waiting: (() => void)[] = [];
  async function run<T>(call: () => Promise<T>): Promise<T> {
    if (free > 0) free--;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await call();
    } finally {
      const next = waiting.shift();
      if (next === undefined) free++;
      else next();
    }
  }
  return {
    readFile: (path) => run(() => io.readFile(path)),
    readdir: ((path: string) => run(() => io.readdir(path))) as SetupIo["readdir"],
    lstat: ((path: string) => run(() => io.lstat(path))) as SetupIo["lstat"],
    stat: ((path: string) => run(() => io.stat(path))) as SetupIo["stat"],
    realpath: ((path: string) => run(() => io.realpath(path))) as SetupIo["realpath"],
    readlink: ((path: string) => run(() => io.readlink(path))) as SetupIo["readlink"],
  };
}

type SetupRead = { kind: "read"; files: readonly SetupUpload[] } | { kind: "refused"; problems: readonly string[] };

const missing = (err: unknown) => ["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "");

/**
 * The path at `full` and each target its links name in turn, none of them opened, or null when the chain ends at
 * nothing. `known` is `full`'s own lstat, when the caller already has it.
 */
async function chain(io: SetupIo, full: string, known?: Stats): Promise<string[] | null> {
  const hops = [full];
  while (hops.length < 40) {
    const at = hops.at(-1)!;
    try {
      if (!(hops.length === 1 && known !== undefined ? known : await io.lstat(at)).isSymbolicLink()) return hops;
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

function credentialLinkFault(displayPath: string, hops: readonly string[] | null): string | null {
  const through = hops?.find((hop) => credentialFiles.includes(basename(hop)));
  return through === undefined ? null : `${displayPath} is a link through ${through}, a credentials file, which nexus setup sync never reads`;
}

/** The harnesses' config folders, each the top folder of a path setupFiles lists, such as ~/.claude and ~/.codex. */
const agentDirNames = [...new Set(setupFiles.map((file) => file.path.split("/")[0]!))];

async function resolveAgentDirs(home: string, io: SetupIo): Promise<{ real: string; name: string }[]> {
  const dirs: { real: string; name: string }[] = [];
  for (const name of agentDirNames) {
    try {
      dirs.push({ real: await io.realpath(join(home, name)), name });
    } catch (err) {
      if (!missing(err)) throw err;
    }
  }
  return dirs;
}

function textOf(bytes: Buffer): string | null {
  const content = bytes.toString("utf8");
  return content.includes("\0") || !Buffer.from(content, "utf8").equals(bytes) ? null : content;
}

/** A path readSetup reads, with its lstat when the walk that found it has one. */
type Listed = { path: string; kind?: Stats };

/**
 * Reads every listed file that exists. Refuses, listing every problem, a file over the overlay's limit, one that is not
 * text, a link that passes through a credentials file, and a link to a file of ~/.claude or ~/.codex the list does not name.
 */
export async function readSetup(home: string, given: SetupIo = fsIo): Promise<SetupRead> {
  const io = limited(given, ioSlots);
  const agentDirs = await resolveAgentDirs(home, io);

  /** The file at `path`, a problem with it, or null when it is not there. `kind` is its lstat, when the walk has it. */
  async function readOne(path: string, kind?: Stats): Promise<{ file: SetupUpload } | { problem: string } | null> {
    const full = join(home, path);
    const hops = await chain(io, full, kind);
    if (hops === null) return null;
    const credFault = credentialLinkFault(`~/${path}`, hops);
    if (credFault !== null) return { problem: credFault };
    let real: string;
    try {
      real = await io.realpath(full);
    } catch (err) {
      if (missing(err)) return null;
      throw err;
    }
    if (credentialFiles.includes(basename(real))) return { problem: `~/${path} is a link to ${real}, a credentials file, which nexus setup sync never reads` };
    const inside = agentDirs.find((dir) => real.startsWith(`${dir.real}${sep}`));
    if (inside !== undefined && !isSetupPath(`${inside.name}/${relative(inside.real, real).split(sep).join("/")}`)) {
      return { problem: hops.length > 1
        ? `~/${path} is a link to ${real}, which is not on the list nexus setup sync reads`
        : `~/${path} is not on the list nexus setup sync reads` };
    }
    // A path that is no link is the file itself, so the walk's lstat of it is what a stat would say.
    const facts = hops.length === 1 && kind !== undefined ? kind : await io.stat(real);
    if (!facts.isFile()) return { problem: `~/${path} is not a file` };
    if (facts.size > maxSetupFileBytes) return { problem: `~/${path} is ${facts.size} bytes, over the ${maxSetupFileBytes}-byte limit of a file a pylon is given` };
    const content = textOf(await io.readFile(real));
    if (content === null) return { problem: `~/${path} is not UTF-8 text` };
    return { file: { path, content } };
  }

  /** The .md files under a listed folder, in name order, links to files followed, links to folders not, at most four folders deep. */
  async function walk(folder: string, depth: number): Promise<Listed[]> {
    let entries: string[];
    try {
      entries = (await io.readdir(join(home, folder))).sort();
    } catch (err) {
      if (missing(err)) return [];
      throw err;
    }
    const found = await Promise.all(entries.map(async (name) => {
      const path = `${folder}/${name}`;
      const kind = await io.lstat(join(home, path));
      if (kind.isDirectory() && depth < 4) return walk(path, depth + 1);
      return name.endsWith(".md") && (kind.isFile() || kind.isSymbolicLink()) ? [{ path, kind }] : [];
    }));
    return found.flat();
  }

  const listed = (await Promise.all(setupFiles.map((file): Promise<Listed[]> | Listed[] => "folder" in file ? walk(file.path, 1) : [{ path: file.path }]))).flat();
  // Each file's answer is kept in the order the list and the walk give, so the problems read the same on every run.
  const read = await Promise.all(listed.map(({ path, kind }) => readOne(path, kind)));
  const files = read.flatMap((r) => r !== null && "file" in r ? [r.file] : []);
  const problems = read.flatMap((r) => r !== null && "problem" in r ? [r.problem] : []);
  if (files.length > maxSetupFiles) problems.push(`there are ${files.length} files to sync, over the ${maxSetupFiles} a pylon is given: ${files.map((f) => f.path).join(", ")}`);
  return problems.length > 0 ? { kind: "refused", problems } : { kind: "read", files: files.sort((a, b) => compare(a.path, b.path)) };
}

type BundleRead =
  | { kind: "packed"; bundle: SetupBundle; leftOut: readonly BundleLeftOut[] }
  | { kind: "refused"; problems: readonly string[] };

const textOnly = "it is not UTF-8 text, and a bundle carries text only";

/**
 * What packing a bundle finds, kept in the order a reader of one entry at a time finds it, though entries are read in
 * parallel, so the problems and what is left out read the same on every run.
 */
type Found =
  | { file: BundleFile & { source: string } }
  | { left: BundleLeftOut }
  | { problem: string }
  | { plugin: { id: string; version: string } }
  | { listed: SkillHarness; name: string };

/**
 * Packs the Claude Code plugins and each harness's skills of the home at `home` into one bundle. It reads only
 * ~/.claude/plugins/installed_plugins.json's user-scope entries, ~/.claude/settings.json's `enabledPlugins` and
 * `skillOverrides`, each enabled plugin's installPath, which must be under ~/.claude/plugins, and each entry that holds
 * a SKILL.md of the folders skillFolders names for a harness, the first folder that holds a name winning. A link is
 * followed to a file inside its plugin's or skill's folder, and one through a credentials file refuses the bundle. Each
 * plugin and skill that `rules` names is left out, and so is each file that is not text. Every file is put to the secret test with the names of the person's
 * own secrets `secrets`, and any secret refuses the bundle, naming the file and the key. Lists every problem rather than
 * the first.
 */
export async function readBundle(home: string, secrets: ReadonlySet<string>, rules: readonly LeaveOut[], given: SetupIo = fsIo): Promise<BundleRead> {
  const io = limited(given, ioSlots);
  const problems: string[] = [];
  const claude = join(home, ".claude");
  const rule = (kind: LeaveOut["kind"], name: string) => rules.find((r) => r.kind === kind && r.name === name);

  /** A JSON file's object, `{}` when it is absent, or null after recording why it cannot be read. */
  async function config(path: string): Promise<Record<string, unknown> | null> {
    const hops = await chain(io, join(home, path));
    if (hops === null) return {};
    const credFault = credentialLinkFault(`~/${path}`, hops);
    if (credFault !== null) {
      problems.push(credFault);
      return null;
    }
    const raw = (await io.readFile(join(home, path))).toString("utf8");
    try {
      const value: unknown = JSON.parse(raw);
      if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch {
      // Malformed JSON is reported below as not a JSON object.
    }
    problems.push(`~/${path} is not a JSON object`);
    return null;
  }
  const record = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};

  /**
   * Every file under `root`, a plugin's or skill's real folder, into the bundle under `prefix`, each named by its path
   * under the home through `source`. `what` names the plugin or skill in what it leaves out.
   */
  async function pack(root: string, dir: string, prefix: string, source: string, what: string, skip: ReadonlySet<string>, allowedRoots: readonly string[] = [root]): Promise<Found[]> {
    const names = (await io.readdir(dir)).sort();
    const found = await Promise.all(names.map(async (name): Promise<Found[]> => {
      const full = join(dir, name);
      const rel = relative(root, full).split(sep).join("/");
      if (skip.has(rel)) return [];
      const kind = await io.lstat(full);
      if (kind.isDirectory()) return pack(root, full, prefix, source, what, skip, allowedRoots);
      let real = full;
      // A path that is no link is the file itself, so its lstat is what a stat would say.
      let facts = kind;
      if (kind.isSymbolicLink()) {
        const hops = await chain(io, full, kind);
        if (hops === null) return [];
        const credFault = credentialLinkFault(`~/${source}/${rel}`, hops);
        if (credFault !== null) return [{ problem: credFault }];
        real = await io.realpath(full);
        facts = await io.stat(real);
        if (facts.isDirectory()) return [{ left: { what, path: rel, why: "it is a link to a folder, which a bundle does not follow" } }];
        if (!allowedRoots.some((allowed) => real.startsWith(`${allowed}${sep}`))) return [{ left: { what, path: rel, why: `it is a link to ${real}, outside the folder` } }];
      }
      if (!facts.isFile()) return [];
      const content = textOf(await io.readFile(real));
      if (content === null) return [{ left: { what, path: rel, why: textOnly } }];
      return [{ file: { path: `${prefix}/${rel}`, content, ...(facts.mode & 0o111) !== 0 ? { executable: true as const } : {}, source: `${source}/${rel}` } }];
    }));
    return found.flat();
  }

  const installed = await config(".claude/plugins/installed_plugins.json");
  const settings = await config(".claude/settings.json");
  if (installed === null || settings === null) return { kind: "refused", problems };
  const enabled = record(settings.enabledPlugins);
  const off = new Set(Object.entries(record(settings.skillOverrides)).flatMap(([name, value]) => value === "off" ? [name] : []));

  async function pluginsRealRoot(): Promise<string | null> {
    try {
      return await io.realpath(join(claude, "plugins"));
    } catch (err) {
      if (!missing(err)) throw err;
      return null;
    }
  }
  /** Real directories of ~/.claude and ~/.codex, so a Stow-style SKILL.md symlink never widens a skill's root into agent config. */
  const [pluginsRoot, agentRealDirs] = await Promise.all([pluginsRealRoot(), resolveAgentDirs(home, io).then((dirs) => dirs.map((d) => d.real))]);

  async function packPlugin(id: string, installs: unknown): Promise<Found[]> {
    const install = (Array.isArray(installs) ? installs as unknown[] : []).map(record).find((i) => i.scope === "user");
    if (install === undefined || enabled[id] !== true) return [];
    const what = pluginLabel(id);
    const left = rule("claude-plugin", id);
    if (left !== undefined) return [{ left: { what, why: left.why } }];
    const { name, marketplace } = pluginParts(id);
    if (!bundleName.test(name) || !bundleName.test(marketplace)) return [{ left: { what, why: "it is not <name>@<marketplace>, each a folder's name a pylon can make" } }];
    const at = typeof install.installPath === "string" ? install.installPath : "";
    const inside = (path: string, under: string | null) => under !== null && path.startsWith(`${under}${sep}`);
    let real: string | null = null;
    if (at !== "") {
      try {
        real = await io.realpath(at);
      } catch (err) {
        if (!missing(err)) throw err;
      }
    }
    if (!inside(normalize(at), join(claude, "plugins")) || real === null || !inside(real, pluginsRoot)) {
      return [{ problem: `${what}: its installPath ${at || "(none)"} is not a folder under ~/.claude/plugins, which is all nexus setup sync reads of a plugin` }];
    }
    const plugin = { id, version: typeof install.version === "string" ? install.version : "" };
    return [{ plugin }, ...await pack(real, real, `plugins/${marketplace}/${name}`, relative(home, normalize(at)).split(sep).join("/"), what, pluginMarkers)];
  }

  /**
   * Allowed symlink target roots for a skill directory. A dotfile manager such as GNU Stow may create a real skill
   * directory whose files (including SKILL.md) are symlinks into a single source folder outside ~/.claude and ~/.codex.
   */
  async function skillRoots(real: string): Promise<string[]> {
    const roots = [real];
    const skillMd = join(real, "SKILL.md");
    try {
      const kind = await io.lstat(skillMd);
      if (kind.isSymbolicLink()) {
        const hops = await chain(io, skillMd, kind);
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

  async function packSkillGroup(harness: SkillHarness, disabled?: ReadonlySet<string>): Promise<Found[]> {
    const bundleDir = `skills/${harness}`;
    const seen = new Set<string>();
    /** Each skill's packing, begun only once every root is checked, so none fails while nothing awaits it. */
    const packing: (() => Found[] | Promise<Found[]>)[] = [];
    async function packSkill(real: string, rootRel: string, name: string, what: string): Promise<Found[]> {
      const packed = await pack(real, real, `${bundleDir}/${name}`, `${rootRel}/${name}`, what, new Set(), await skillRoots(real));
      if (!packed.some((f) => "file" in f && f.file.path === `${bundleDir}/${name}/SKILL.md`)) {
        return [...packed.filter((f) => !("file" in f)), { left: { what, why: `its SKILL.md was left out, and ${harnesses[harness].label} loads no skill without one` } }];
      }
      return [...packed, { listed: harness, name }];
    }
    for (const rootRel of skillFolders[harness].read) {
      let entries: string[] = [];
      try {
        entries = (await io.readdir(join(home, rootRel))).sort();
      } catch (err) {
        if (!missing(err)) throw err;
      }
      // A root's names are its own, so only an earlier root's skills can hide one of them.
      const checked = await Promise.all(entries.filter((name) => !name.startsWith(".") && !seen.has(name)).map(async (name) => {
        const at = join(home, rootRel, name);
        const credFault = credentialLinkFault(`~/${rootRel}/${name}`, await chain(io, at));
        if (credFault !== null) return { name, problem: credFault };
        try {
          const real = await io.realpath(at);
          if (!(await io.stat(real)).isDirectory() || !(await io.stat(join(real, "SKILL.md"))).isFile()) return { name };
          return { name, real };
        } catch (err) {
          if (missing(err)) return { name };
          throw err;
        }
      }));
      for (const { name, problem, real } of checked) {
        if (problem !== undefined) {
          packing.push(() => [{ problem }]);
          continue;
        }
        if (real === undefined) continue;
        seen.add(name);
        const what = `${skillLabel(harness)} ${name}`;
        const left = rule("skill", name);
        const turnedOff = disabled?.has(name) === true;
        if (left !== undefined || turnedOff || !bundleName.test(name)) {
          packing.push(() => [{ left: { what, why: left?.why ?? (turnedOff ? "skillOverrides turns it off" : "its name is not a folder's name a pylon can make") } }]);
          continue;
        }
        packing.push(() => packSkill(real, rootRel, name, what));
      }
    }
    return (await Promise.all(packing.map((job) => job()))).flat();
  }

  const found = (await Promise.all([
    ...Object.entries(record(installed.plugins)).sort(([a], [b]) => compare(a, b)).map(([id, installs]) => packPlugin(id, installs)),
    // Claude Code's skillOverrides turns its own skills off.
    ...(Object.keys(skillFolders) as SkillHarness[]).map((harness) => packSkillGroup(harness, harness === "claude-code" ? off : undefined)),
  ])).flat();
  const files = found.flatMap((f) => "file" in f ? [f.file] : []);
  const leftOut = found.flatMap((f) => "left" in f ? [f.left] : []);
  const listedAs = (harness: SkillHarness) => found.flatMap((f) => "listed" in f && f.listed === harness ? [f.name] : []);
  problems.push(...found.flatMap((f) => "problem" in f ? [f.problem] : []));

  problems.push(...bundleSecrets(files.map((f) => ({ path: `~/${f.source}`, content: f.content })), secrets));
  const bundle = canonicalBundle({
    plugins: found.flatMap((f) => "plugin" in f ? [f.plugin] : []),
    skills: Object.fromEntries((Object.keys(skillFolders) as SkillHarness[]).map((harness) => [harness, listedAs(harness)])),
    files: files.map(({ source: _, ...file }) => file),
  });
  const large = bundleTooLarge(bundle);
  if (large !== null) {
    const largest = largestFiles(files.map((f) => ({ path: `~/${f.source}`, content: f.content })));
    problems.push(`${large}. The largest files are ${largest.join(", ")}`);
  }
  return problems.length > 0 ? { kind: "refused", problems } : { kind: "packed", bundle, leftOut };
}
