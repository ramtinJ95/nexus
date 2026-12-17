/**
 * The capture of the pylon's agent setup: reads the pi layer of the dotfiles repo at one commit, and Claude Code's
 * plugins and skills from ~/.claude or, with --keep-claude, from the current manifest, and captures them into a
 * manifest file (by default images/pylon/agent-setup/manifest.json, or --out <path> outside the repository), which
 * the image build installs.
 *   node src/image/agent-setup.ts --dotfiles <https url> --commit <sha> [--keep-claude] [--dry-run] [--out <path>] [--leave-out <kind>:<name>]...
 * It fetches the commit into a scratch repository it removes, asks npm's registry when each version of a pi package
 * written with no version was published, reads ~/.claude and the dotfiles repo it links into, asks the remotes what
 * they hold, and writes nothing but the manifest. It leaves out Nexus's own clients, each entry of `leaveOut` in the
 * CLI config, cli.json, and each --leave-out. Thin readers (readPiSource, readClaudeHome) collect plain facts and a
 * pure planner (planAgentSetup) holds every policy.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { promisify, parseArgs } from "node:util";
import { z } from "zod";
import {
  agentSetupManifest, asCommit, asDotfilesPath, asHttpsUrl, basename, formatAgentSetup, parseAgentSetup, piSettingsKeys, pylonProvider,
  semverPattern, type AgentSetup, type Commit, type DotfilesPath, type HttpsUrl, type PiDefaults, type PiPackage,
  type PluginId,
} from "../../images/pylon/agent-setup/manifest.ts";
import { output as execOutput } from "../foundation/exec.ts";
import { loadImageRecipe, pylonRecipeDir } from "./recipe.ts";
import { imageIdOf, type ImageRecipe } from "../protocol/images.ts";
import { parseJson } from "../foundation/parse.ts";
import { leaveOutKinds, pluginMarkers, type LeaveOut, type LeaveOutKind } from "../setup-rules.ts";
import { configuredLeaveOuts } from "../setup-config.ts";

/** Git blob IDs by POSIX path inside a plugin's directory, as `git ls-tree` prints them. */
export type PluginFiles = ReadonlyMap<string, string>;

/** How the reader showed that a commit is on its remote, or why it could not. */
type OriginEvidence = { shown: true; by: string } | { shown: false; why: string };

type HomeMarketplace =
  | { name: string; github: null }
  | {
    name: string;
    /** `owner/repo` of the GitHub source in known_marketplaces.json. */
    github: string;
    head: Commit;
    onOrigin: OriginEvidence;
    /**
     * Each plugin of .claude-plugin/marketplace.json at `head`, by name: the files of its source directory at
     * `head` (`git ls-tree`), or null when its source is not a directory in the marketplace repo.
     */
    plugins: ReadonlyMap<string, PluginFiles | null>;
  };

/** Where the dotfiles repo keeps ~/.pi/agent. */
export const piLayer = "common-config/common-dotfiles/pi/.pi/agent";

/** What the reader saw in the dotfiles repo's pi layer at the commit, before any policy. Every path is in the repo. */
export interface PiSource {
  /** The commit's committer date, ISO 8601. */
  committedAt: string;
  /** settings.json `packages`, as written. */
  packages: readonly string[];
  /**
   * Each npm package an entry names with no version: each version npm's registry lists, to when it was published, or
   * why the registry did not list them, which matters only if the package is not left out.
   */
  npmReleases: ReadonlyMap<string, ReadonlyMap<string, string> | { unlisted: string }>;
  /**
   * An entry that is a path relative to ~/.pi/agent, to its path in the repo, when it resolves from the layer to
   * something in the layer at the commit whose links stay in the repo.
   */
  localPackages: ReadonlyMap<string, string>;
  /**
   * Entries of extensions/ that pi discovers: all but dot entries and node_modules. loads: pi's auto-discovery loads
   * it, being a .ts or .js file, or a directory whose package.json `pi.extensions` names a file that exists, or one
   * with an index.ts or index.js. inRepo: it and all under it, through any link, is in the repo with no loop, so the
   * image build can copy it.
   */
  extensions: readonly { name: string; path: string; loads: boolean; inRepo: boolean }[];
  /**
   * Directories of shepherdr/profiles but dot entries, sorted, and entries that link outside the repo. files: every
   * regular file under it, by POSIX path, as text. links: every link under it, by POSIX path, to its target as
   * written, never followed, since the image build copies the link, not what it reaches. inRepo: the entry, through
   * any link, is in the repo; when it is not, files and links are empty.
   */
  shepherdrProfiles: readonly { name: string; path: string; files: ReadonlyMap<string, string>; links: ReadonlyMap<string, string>; inRepo: boolean }[];
  /** settings.json's value under each of piSettingsKeys, as written. */
  defaults: Partial<Record<keyof PiDefaults, unknown>>;
  /**
   * When the kept manifest's skills are pinned to another commit of the repo: that commit, and each skill's path to its
   * git tree there (`kept`) and at this commit (`now`), null where it is no directory with a SKILL.md.
   */
  keptSkills?: { commit: Commit; trees: ReadonlyMap<string, { kept: string | null; now: string | null }> };
}

/** Where the Claude part comes from: ~/.claude, or with --keep-claude the current manifest's Claude part. */
export type ClaudeSource =
  | {
    kind: "home";
    /** The repo ~/.claude links into. tracked: `git ls-files`. changed: `git status -uall`, untracked included. Both repo-relative. */
    dotfiles: { root: string; url: HttpsUrl; commit: Commit; tracked: ReadonlySet<string>; changed: ReadonlySet<string> };
    /** installed_plugins.json with settings.json `enabledPlugins`. files: the installPath, hashed as git hashes blobs. Every realPath has its symlinks resolved. */
    plugins: readonly { id: string; version: string; enabled: boolean; files: PluginFiles }[];
    /** The marketplaces of the installed plugins, from known_marketplaces.json and each clone. */
    marketplaces: readonly HomeMarketplace[];
    /** Entries of ~/.claude/skills that hold a SKILL.md, links resolved. synced/ and dot entries hold none at top level. */
    skills: readonly { name: string; realPath: string }[];
    /** skillOverrides entries set to "off": not a capability here, so not shipped to Claude Code. */
    skillsOff: ReadonlySet<string>;
    /** For the version skew note only. */
    claudeCode: string;
  }
  | { kind: "kept"; file: string; setup: AgentSetup };

export interface SetupSource {
  /** --dotfiles and --commit: the one dotfiles commit the manifest pins, which the pi part was read from. */
  dotfiles: { url: HttpsUrl; commit: Commit };
  pi: PiSource;
  claude: ClaudeSource;
}

export type Capture =
  | {
    kind: "captured"; setup: AgentSetup; leftOut: readonly LeaveOut[]; byDate: readonly string[]; notes: readonly string[];
    /** Kept skills carried from the kept manifest's commit to the pi part's, and those whose files differ between the two. */
    skillsMoved?: { from: Commit; changed: readonly string[] };
  }
  | { kind: "refused"; problems: readonly string[] };

/**
 * Pure. Ships every enabled plugin, Claude Code skill, pi package, loading pi extension and shepherdr profile, and the
 * pi defaults, that `rules` does not leave out.
 * Refuses, listing every problem rather than the first, when an item would ship but:
 * - it is a Claude Code skill whose real path is outside the dotfiles repo ~/.claude links into, or any file under it
 *   is uncommitted or changed there. The build fetches the public repo, so only committed bytes can reach it;
 * - the Claude Code skills come from another dotfiles repo or commit than the pi part: the manifest pins one;
 * - its marketplace is not a GitHub repo, or its HEAD is not shown to be on GitHub, or the plugin's installed copy
 *   differs from its directory at the marketplace's HEAD (Claude's .in_use and .orphaned_at markers aside): the fix
 *   is `claude plugin update <id>`, then capture again;
 * - it is a pi package source other than npm: or a path relative to ~/.pi/agent that the layer holds, or an npm
 *   package whose version is not exact, or one written with no version that npm had no release of when the commit was
 *   made. With no version, the newest release then ships, which a rerun picks again;
 * - it is a shepherdr profile that names something outside it or unknown to pi-shepherdr (profileProblems);
 * - its name differs from its directory's name, which is the name the image installs it under;
 * - two shipped skills, extensions or local packages share a name, or anything else the manifest parser refuses.
 * An extension entry that is also a local package ships once, as the package. Any other entry pi loads nothing from is
 * no capability, so it comes back as a leave-out saying so. With --keep-claude the current manifest's plugins and its
 * skills for Claude Code ship as they are, less what `rules` leaves out. A pi-package leave-out npm:<name> matches that
 * package whatever version its entry pins. A leave-out that matches nothing comes back as a note, so a stale entry is
 * visible without blocking a capture.
 */
export function planAgentSetup(source: SetupSource, rules: readonly LeaveOut[]): Capture {
  const problems: string[] = [];
  const matched = new Set<LeaveOut>();
  const leftOut = (kind: LeaveOutKind, name: string): boolean => {
    const rule = rules.find((r) => r.kind === kind && r.name === name);
    if (rule !== undefined) matched.add(rule);
    return rule !== undefined;
  };
  const { dotfiles, claude, pi } = source;
  const short = dotfiles.commit.slice(0, 7);
  /** The item's path as the manifest names it, or null after recording why it cannot. */
  const repoPath = (kind: LeaveOutKind, name: string, path: string): DotfilesPath | null => {
    try {
      return asDotfilesPath(path, `${leaveOutKinds[kind]} ${name}`);
    } catch (err) {
      problems.push((err as Error).message);
      return null;
    }
  };

  const plugins: { id: PluginId; version: string }[] = [];
  const marketplaces = new Map<string, AgentSetup["claude"]["marketplaces"][number]>();
  const skills: AgentSetup["skills"][number][] = [];
  let skillsFrom: { where: string; url: HttpsUrl; commit: Commit } | undefined;
  if (claude.kind === "kept") {
    const { setup, file } = claude;
    for (const plugin of setup.claude.plugins) {
      if (leftOut("claude-plugin", plugin.id)) continue;
      plugins.push(plugin);
      const name = plugin.id.slice(plugin.id.lastIndexOf("@") + 1);
      marketplaces.set(name, setup.claude.marketplaces.find((m) => m.name === name)!);
    }
    for (const skill of setup.skills) {
      if (!leftOut("skill", basename(skill.path))) skills.push(skill);
    }
    if (setup.dotfiles !== undefined) skillsFrom = { where: file, ...setup.dotfiles };
  } else {
    for (const plugin of claude.plugins) {
      if (!plugin.enabled || leftOut("claude-plugin", plugin.id)) continue;
      const at = plugin.id.lastIndexOf("@");
      const [name, marketplaceName] = [plugin.id.slice(0, at), plugin.id.slice(at + 1)];
      const marketplace = claude.marketplaces.find((m) => m.name === marketplaceName);
      if (marketplace === undefined) {
        problems.push(`claude plugin ${plugin.id}: ~/.claude knows no marketplace ${marketplaceName}`);
        continue;
      }
      if (marketplace.github === null) {
        problems.push(`claude plugin ${plugin.id}: its marketplace ${marketplaceName} is not a GitHub repo, so the image build cannot fetch it`);
        continue;
      }
      const head = marketplace.head.slice(0, 7);
      const atHead = marketplace.plugins.get(name);
      if (atHead === undefined) problems.push(`claude plugin ${plugin.id}: marketplace ${marketplaceName} at ${head} does not list it`);
      else if (atHead === null) problems.push(`claude plugin ${plugin.id}: marketplace ${marketplaceName} lists it with a source outside the marketplace repo`);
      else if (!samePluginFiles(plugin.files, atHead)) {
        problems.push(`claude plugin ${plugin.id}: the installed copy differs from marketplace ${marketplaceName} at ${head}. Run \`claude plugin update ${plugin.id}\`, then capture again`);
      } else plugins.push({ id: plugin.id as PluginId, version: plugin.version });
      if (!marketplaces.has(marketplaceName)) {
        if (!marketplace.onOrigin.shown) {
          problems.push(`marketplace ${marketplaceName}: HEAD ${head} is not shown to be on GitHub (${marketplace.onOrigin.why}). Run \`claude plugin marketplace update ${marketplaceName}\`, then capture again`);
        }
        marketplaces.set(marketplaceName, { name: marketplaceName, url: `https://github.com/${marketplace.github}`, commit: marketplace.head });
      }
    }
    const { root, tracked, changed } = claude.dotfiles;
    for (const { name, realPath } of claude.skills) {
      if (claude.skillsOff.has(name) || leftOut("skill", name)) continue;
      const rel = relative(root, realPath).split(sep).join("/");
      if (rel === "" || rel === ".." || rel.startsWith("../")) {
        problems.push(`skill ${name}: ${realPath} is outside ${root}`);
        continue;
      }
      const under = (path: string) => path === rel || path.startsWith(`${rel}/`);
      if (![...tracked].some(under)) problems.push(`skill ${name}: ${rel} is not committed in ${root}`);
      else if ([...changed].some(under)) problems.push(`skill ${name}: ${rel} has uncommitted changes in ${root}`);
      if (posix.basename(rel) !== name) problems.push(`skill ${name}: it is ${rel}, which the image would install as ${posix.basename(rel)}`);
      const path = repoPath("skill", name, rel);
      if (path !== null) skills.push({ path, for: ["claude"] });
    }
    skillsFrom = { where: root, url: claude.dotfiles.url, commit: claude.dotfiles.commit };
  }
  let skillsMoved: { from: Commit; changed: string[] } | undefined;
  if (skills.length > 0 && skillsFrom !== undefined && skillsFrom.url === dotfiles.url && skillsFrom.commit === pi.keptSkills?.commit) {
    // Kept skills move to the pi part's commit, as the manifest pins one. Each must be there; a changed one is named.
    skillsMoved = { from: skillsFrom.commit, changed: [] };
    for (const skill of skills) {
      const tree = pi.keptSkills.trees.get(skill.path);
      if (tree?.now == null) problems.push(`skill ${basename(skill.path)}: ${skill.path} is no skill, a directory with a SKILL.md, in ${dotfiles.url} at ${short}, where the pi part comes from. Leave it out, or capture at ${skillsFrom.commit.slice(0, 7)}`);
      else if (tree.now !== tree.kept) skillsMoved.changed.push(basename(skill.path));
    }
  } else if (skills.length > 0 && skillsFrom !== undefined && (skillsFrom.url !== dotfiles.url || skillsFrom.commit !== dotfiles.commit)) {
    problems.push(`claude skills: they come from ${skillsFrom.url} at ${skillsFrom.commit.slice(0, 7)} (${skillsFrom.where}) and the pi part from ${dotfiles.url} at ${short}, but the manifest pins one dotfiles commit. Capture at the same commit, or leave the skills out`);
  }

  const packages: PiPackage[] = [];
  const byDate: string[] = [];
  for (const entry of pi.packages) {
    const npm = npmEntry(entry);
    if (leftOut("pi-package", npm === null ? entry : `npm:${npm.name}`)) continue;
    const local = pi.localPackages.get(entry);
    if (npm !== null) {
      const releases = npm.version === null ? pi.npmReleases.get(npm.name) ?? new Map<string, string>() : new Map<string, string>();
      const version = "unlisted" in releases ? undefined : npm.version ?? versionAt(releases, pi.committedAt);
      if ("unlisted" in releases) problems.push(`pi package ${entry}: npm's registry did not list the releases of ${npm.name} (${releases.unlisted})`);
      else if (version == null) problems.push(`pi package ${entry}: npm has no release of ${npm.name} published by ${pi.committedAt}, when ${short} was committed`);
      else if (!semverPattern.test(version)) problems.push(`pi package ${entry}: ${version} is not an exact version. Pin one, or write none for the newest release when the commit was made`);
      else {
        packages.push({ kind: "npm", name: npm.name, version });
        if (npm.version === null) byDate.push(`${npm.name} ${version}`);
      }
    } else if (local !== undefined) {
      const path = repoPath("pi-package", entry, local);
      if (path !== null) packages.push({ kind: "local", path });
    } else problems.push(`pi package ${entry}: only npm: packages and paths relative to ~/.pi/agent that ${piLayer} holds at ${short} are captured`);
  }

  const localPaths = new Set(pi.localPackages.values());
  const extensions: DotfilesPath[] = [];
  const loadNothing: LeaveOut[] = [];
  for (const extension of pi.extensions) {
    if (localPaths.has(extension.path) || leftOut("pi-extension", extension.name)) continue;
    if (!extension.inRepo) {
      problems.push(`pi extension ${extension.name}: ${extension.path} links outside the dotfiles repo, so the image build cannot copy it`);
      continue;
    }
    if (!extension.loads) {
      loadNothing.push({ kind: "pi-extension", name: extension.name, why: loadsNothing });
      continue;
    }
    const path = repoPath("pi-extension", extension.name, extension.path);
    if (path !== null) extensions.push(path);
  }

  const shepherdrProfiles: DotfilesPath[] = [];
  for (const profile of pi.shepherdrProfiles) {
    if (leftOut("shepherdr-profile", profile.name)) continue;
    if (!profile.inRepo) {
      problems.push(`shepherdr profile ${profile.name}: ${profile.path} links outside the dotfiles repo, so the image build cannot copy it`);
      continue;
    }
    const path = repoPath("shepherdr-profile", profile.name, profile.path);
    const defects = profileProblems(profile.name, profile.files, profile.links);
    problems.push(...defects);
    if (path !== null && defects.length === 0) shepherdrProfiles.push(path);
  }

  const candidate: AgentSetup = {
    dotfiles: { url: dotfiles.url, commit: dotfiles.commit },
    claude: { marketplaces: [...marketplaces.values()], plugins },
    // The parser below refuses a default that is not one pi takes.
    pi: { packages, extensions, shepherdrProfiles, defaults: pi.defaults as PiDefaults },
    skills,
  };
  let setup: AgentSetup | undefined;
  try {
    setup = parseAgentSetup(formatAgentSetup(candidate));
  } catch (err) {
    problems.push(`the manifest would not parse: ${(err as Error).message}`);
  }
  if (problems.length > 0 || setup === undefined) return { kind: "refused", problems };
  return {
    kind: "captured",
    setup,
    leftOut: [...rules.filter((rule) => matched.has(rule)), ...loadNothing],
    byDate,
    notes: rules.filter((rule) => !matched.has(rule)).map((rule) => `leave-out ${rule.kind}:${rule.name} matches nothing to capture`),
    ...(skillsMoved === undefined ? {} : { skillsMoved }),
  };
}

const loadsNothing = "pi loads nothing from it: it is not a .ts or .js file, nor a directory with a package.json pi.extensions file, index.ts or index.js";

/** The package name of an npm: settings entry and the version it pins, if any, as pi parses it; null for any other entry. */
function npmEntry(entry: string): { name: string; version: string | null } | null {
  const match = /^npm:\s*(@?[^@]+)(?:@(.*))?$/.exec(entry.trim());
  return match === null ? null : { name: match[1]!.trim(), version: match[2]?.trim() ?? null };
}

/**
 * The newest release of a package published at `at` or before, given each version to when it was published, or null
 * when there is none. A prerelease is no release. The same versions and date give the same answer on every rerun.
 * It is the highest version, not npm's `latest` tag at that date, since the registry keeps no history of its tags, so
 * a release a maintainer published under another tag, above `latest`, is the one picked.
 */
export function versionAt(published: ReadonlyMap<string, string>, at: string): string | null {
  const parts = (version: string) => version.split(".").map(Number) as [number, number, number];
  const releases = [...published].filter(([version, time]) => /^\d+\.\d+\.\d+$/.test(version) && Date.parse(time) <= Date.parse(at)).map(([version]) => parts(version));
  releases.sort((a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2]);
  return releases[0]?.join(".") ?? null;
}

const profileFields = new Set(["accepts", "blocking", "description", "model", "pi_args", "prepare", "prompt", "share_context", "thinking"]);

/**
 * Why the shepherdr profile `name` with these files cannot work once copied into a pylon, one line per defect: its
 * profile.json is missing, unparsable or has a field pi-shepherdr refuses, its prompt or prepare is not a file in
 * it, a pi_args entry is a path on this Mac, its prepare file or a module it imports, transitively, imports what is
 * neither node: nor a file in it, or a link
 * in it is absolute or leads to anything but a file in it. A link to a file in it counts as that file.
 */
function profileProblems(name: string, regularFiles: ReadonlyMap<string, string>, links: ReadonlyMap<string, string>): string[] {
  const problem = (why: string) => `shepherdr profile ${name}: ${why}`;
  const files = new Map(regularFiles);
  const linkProblems: string[] = [];
  for (const [path, target] of links) {
    const resolved = posix.normalize(posix.join(posix.dirname(path), target));
    const content = files.get(resolved);
    if (target.startsWith("/") || resolved === ".." || resolved.startsWith("../")) linkProblems.push(problem(`${path} links to ${target}, outside the profile`));
    else if (content === undefined) linkProblems.push(problem(`${path} links to ${target}, which is not a file in the profile`));
    else files.set(path, content);
  }
  const text = files.get("profile.json");
  if (text === undefined) return [...linkProblems, problem("it has no profile.json")];
  let profile: unknown;
  try {
    profile = JSON.parse(text);
  } catch (err) {
    return [...linkProblems, problem(`profile.json is not JSON (${(err as Error).message})`)];
  }
  if (typeof profile !== "object" || profile === null || Array.isArray(profile)) return [...linkProblems, problem("profile.json is not an object")];
  const fields = profile as Record<string, unknown>;
  /** The profile's file a relative path from `from` names, or null when it names none. */
  const fileAt = (path: unknown, from = "."): string | null => {
    if (typeof path !== "string" || path.startsWith("/") || path.startsWith("~")) return null;
    const normal = posix.normalize(posix.join(from, path));
    return files.has(normal) ? normal : null;
  };
  const problems = [...linkProblems, ...Object.keys(fields).filter((key) => !profileFields.has(key)).map((key) => problem(`pi-shepherdr does not know its field ${key}`))];
  for (const key of ["prompt", "prepare"]) {
    if (Object.hasOwn(fields, key) && fileAt(fields[key]) === null) problems.push(problem(`${key} ${JSON.stringify(fields[key])} is not a file in the profile`));
  }
  const args: unknown[] = Array.isArray(fields.pi_args) ? fields.pi_args : [];
  for (const arg of args) {
    if (typeof arg === "string" && /^[/~]/.test(arg)) problems.push(problem(`pi_args entry ${JSON.stringify(arg)} is a path on this Mac`));
  }
  const prepare = fileAt(fields.prepare);
  const modules = prepare === null ? [] : [prepare];
  for (const module of modules) {
    for (const [, , specifier] of files.get(module)!.matchAll(moduleSpecifier)) {
      if (specifier!.startsWith("node:")) continue;
      const local = /^\.\.?\//.test(specifier!) ? fileAt(specifier, posix.dirname(module)) : null;
      if (local === null) problems.push(problem(`${module} imports ${JSON.stringify(specifier)}, which is neither node: nor a file in the profile`));
      else if (!modules.includes(local)) modules.push(local);
    }
  }
  return problems;
}

/** `from "x"`, `import "x"`, `import("x")` and `require("x")`, the specifier in group 2. */
const moduleSpecifier = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(["'])(.+?)\1/g;

function samePluginFiles(installed: PluginFiles, atHead: PluginFiles): boolean {
  const files = [...installed].filter(([path]) => !pluginMarkers.has(path.split("/")[0]!));
  return files.length === atHead.size && files.every(([path, blob]) => atHead.get(path) === blob);
}

// The readers. Everything below only reads, but for the scratch repository readPiSource fetches into and removes:
// git runs without optional locks, and nothing runs that updates a marketplace, a plugin or a remote-tracking branch.

const gitEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
const execFileAsync = promisify(execFile);

const output = (command: string, args: readonly string[], cwd?: string) => execOutput(command, args, { cwd, env: { ...gitEnv, PI_OFFLINE: "1" }, maxBuffer: 256 * 1024 * 1024 });

async function succeeds(command: string, args: readonly string[]): Promise<boolean> {
  return output(command, args).then(() => true, () => false);
}

/** The commits among `shas` that the clone at `dir` has, asked in one `git cat-file --batch-check`. */
async function commitsIn(dir: string, shas: readonly string[]): Promise<string[]> {
  const asked = execFileAsync("git", ["-C", dir, "cat-file", "--batch-check"], { env: gitEnv, maxBuffer: 64 * 1024 * 1024 });
  asked.child.stdin!.end(shas.map((sha) => `${sha}\n`).join(""));
  return (await asked).stdout.split("\n").flatMap((line) => (/^([0-9a-f]{40}) commit /.exec(line)?.slice(1, 2) ?? []));
}

const git = (dir: string, ...args: string[]) => output("git", ["-C", dir, ...args]);

/** `git@github.com:o/r.git`, `ssh://git@github.com/o/r` and `https://github.com/o/r.git` all read https://github.com/o/r. */
export function httpsRemote(remote: string): HttpsUrl {
  const scp = /^[^@/]+@([^:/]+):(.+)$/.exec(remote);
  const url = scp !== null ? `https://${scp[1]}/${scp[2]}` : remote.replace(/^(?:ssh|git):\/\/(?:[^@/]+@)?/, "https://");
  return asHttpsUrl(url.replace(/\.git$/, "").replace(/\/$/, ""), `remote ${remote}`);
}

/**
 * Whether `commit` is on `url`, shown without fetching: it is a branch or tag tip there, or an ancestor of a tip
 * this clone already has, or GitHub's compare API reports it behind or at the default branch.
 */
async function onOrigin(dir: string, url: HttpsUrl, commit: Commit): Promise<OriginEvidence> {
  const advertised = (await output("git", ["ls-remote", url, "HEAD", "refs/heads/*", "refs/tags/*"]))
    .split("\n").filter((line) => line !== "").map((line) => line.split("\t") as [string, string]);
  if (advertised.some(([sha]) => sha === commit)) return { shown: true, by: "git ls-remote" };
  for (const sha of await commitsIn(dir, [...new Set(advertised.map(([sha]) => sha))])) {
    if (await succeeds("git", ["-C", dir, "merge-base", "--is-ancestor", commit, sha])) return { shown: true, by: `this clone's history of ${sha.slice(0, 7)}` };
  }
  const head = advertised.find(([, ref]) => ref === "HEAD")?.[0];
  const github = /^https:\/\/github\.com\/([^/]+\/[^/]+)$/.exec(url)?.[1];
  if (head === undefined || github === undefined) return { shown: false, why: "no branch or tag there is it or a descendant this clone has" };
  const response = await fetch(`https://api.github.com/repos/${github}/compare/${commit}...${head}`, { headers: { accept: "application/vnd.github+json" } });
  if (!response.ok) return { shown: false, why: `this clone lacks origin's tips, and GitHub's compare API answered ${response.status}` };
  const { status } = (await response.json()) as { status: string };
  if (status === "identical" || status === "ahead") return { shown: true, by: `GitHub's compare API, as an ancestor of ${head.slice(0, 7)}` };
  return { shown: false, why: `GitHub's compare API says it has ${status} from the default branch` };
}

/** Git's blob ID of each file under `dir`, by POSIX path. A symlink's blob is its target, as git stores it. */
async function hashTree(dir: string): Promise<PluginFiles> {
  const files = new Map<string, string>();
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const full = join(entry.parentPath, entry.name);
    const content = entry.isSymbolicLink() ? Buffer.from(await readlink(full)) : await readFile(full);
    const blob = createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
    files.set(relative(dir, full).split(sep).join("/"), blob);
  }
  return files;
}

async function treeAt(dir: string, commit: Commit, source: string): Promise<PluginFiles> {
  const prefix = posix.normalize(source);
  const listing = await git(dir, "ls-tree", "-r", "-z", commit, ...(prefix === "." ? [] : ["--", prefix]));
  const files = new Map<string, string>();
  for (const line of listing.split("\0").filter((l) => l !== "")) {
    const [meta, path] = line.split("\t") as [string, string];
    files.set(prefix === "." ? path : posix.relative(prefix, path), meta.split(" ")[2]!);
  }
  return files;
}

const installedPluginsSchema = z.object({
  version: z.literal(2),
  plugins: z.record(z.string(), z.array(z.object({ scope: z.string(), installPath: z.string(), version: z.string() }))),
});
const knownMarketplacesSchema = z.record(z.string(), z.object({
  source: z.object({ source: z.string(), repo: z.string().optional() }),
  installLocation: z.string(),
}));
const marketplaceJsonSchema = z.object({ plugins: z.array(z.object({ name: z.string(), source: z.unknown() })) });
const claudeSettingsSchema = z.object({
  enabledPlugins: z.record(z.string(), z.boolean()).default({}),
  skillOverrides: z.record(z.string(), z.string()).default({}),
});
const piSettingsSchema = z.object({ packages: z.array(z.string()).default([]) }).catchall(z.unknown());
const packumentSchema = z.object({ versions: z.record(z.string(), z.unknown()), time: z.record(z.string(), z.unknown()) });

const readConfig = async <T>(path: string, schema: z.ZodType<T>): Promise<T> => parseJson(schema, await readFile(path, "utf8"), path);

/** Entries of `dir` that hold a SKILL.md, by name, sorted. */
async function skillsIn(dir: string): Promise<{ name: string; realPath: string }[]> {
  if (!existsSync(dir)) return [];
  const names = (await readdir(dir)).filter((name) => !name.startsWith(".") && existsSync(join(dir, name, "SKILL.md"))).sort();
  return Promise.all(names.map(async (name) => ({ name, realPath: await realpath(join(dir, name)) })));
}

/** Every regular file under `dir` as text, and every link to its target as written, by POSIX path. Links are not followed. */
async function profileTree(dir: string, prefix = "", tree = { files: new Map<string, string>(), links: new Map<string, string>() }) {
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const full = join(dir, entry.name);
    const path = `${prefix}${entry.name}`;
    if (entry.isSymbolicLink()) tree.links.set(path, await readlink(full));
    else if (entry.isDirectory()) await profileTree(full, `${path}/`, tree);
    else if (entry.isFile()) tree.files.set(path, await readFile(full, "utf8"));
  }
  return tree;
}

/**
 * The Claude part of the reader: ~/.claude under `home` (git, Claude Code's JSON files, realpaths). It reads Claude
 * Code's plugin files rather than running `claude plugin list`, because a Claude Code start may update a marketplace
 * with autoUpdate on. Throws on a missing input.
 */
async function readClaudeHome(home: string): Promise<ClaudeSource> {
  const claudeDir = join(home, ".claude");
  const root = (await git(await realpath(claudeDir), "rev-parse", "--show-toplevel")).trim();
  const url = httpsRemote((await git(root, "remote", "get-url", "origin")).trim());
  const commit = asCommit((await git(root, "rev-parse", "HEAD")).trim(), "dotfiles HEAD");
  const tracked = new Set((await git(root, "ls-files", "-z")).split("\0").filter((p) => p !== ""));
  const changed = new Set<string>();
  const status = (await git(root, "status", "--porcelain=v1", "-z", "-uall")).split("\0");
  for (let i = 0; i < status.length; i++) {
    const record = status[i]!;
    if (record === "") continue;
    changed.add(record.slice(3));
    if (/^[RC]/.test(record)) changed.add(status[++i]!);
  }

  const claudeSettings = await readConfig(join(claudeDir, "settings.json"), claudeSettingsSchema);
  const installed = await readConfig(join(claudeDir, "plugins", "installed_plugins.json"), installedPluginsSchema);
  const plugins = await Promise.all(Object.entries(installed.plugins).flatMap(([id, installs]) =>
    installs.filter((i) => i.scope === "user").map(async (i) => ({
      id, version: i.version, enabled: claudeSettings.enabledPlugins[id] === true, files: await hashTree(i.installPath),
    }))));
  const known = await readConfig(join(claudeDir, "plugins", "known_marketplaces.json"), knownMarketplacesSchema);
  const marketplaceNames = [...new Set(plugins.map((p) => p.id.slice(p.id.lastIndexOf("@") + 1)))].sort();
  const marketplaces = await Promise.all(marketplaceNames.flatMap((name): Promise<HomeMarketplace>[] => {
    const entry = known[name];
    if (entry === undefined) return [];
    return [(async (): Promise<HomeMarketplace> => {
      if (entry.source.source !== "github" || entry.source.repo === undefined) return { name, github: null };
      const dir = entry.installLocation;
      const head = asCommit((await git(dir, "rev-parse", "HEAD")).trim(), `marketplace ${name} HEAD`);
      const listed = marketplaceJsonSchema.parse(JSON.parse(await git(dir, "show", `${head}:.claude-plugin/marketplace.json`)));
      const files = new Map<string, PluginFiles | null>();
      for (const plugin of listed.plugins) {
        files.set(plugin.name, typeof plugin.source === "string" && plugin.source.startsWith("./") ? await treeAt(dir, head, plugin.source) : null);
      }
      return { name, github: entry.source.repo, head, onOrigin: await onOrigin(dir, asHttpsUrl(`https://github.com/${entry.source.repo}`, `marketplace ${name}`), head), plugins: files };
    })()];
  }));

  return {
    kind: "home",
    dotfiles: { root, url, commit, tracked, changed },
    plugins: plugins.sort((a, b) => (a.id < b.id ? -1 : 1)),
    marketplaces,
    skills: await skillsIn(join(claudeDir, "skills")),
    skillsOff: new Set(Object.entries(claudeSettings.skillOverrides).filter(([, v]) => v === "off").map(([k]) => k)),
    claudeCode: (await output("claude", ["--version"])).trim().split(" ")[0]!,
  };
}

/** The current manifest, whose Claude part --keep-claude keeps: --out's file when it exists, else the recipe's. */
async function readKeptClaude(recipe: ImageRecipe, out: string | undefined): Promise<ClaudeSource> {
  if (out !== undefined && existsSync(out)) return { kind: "kept", file: out, setup: parseAgentSetup(await readFile(out, "utf8")) };
  const file = relative(process.cwd(), join(pylonRecipeDir, agentSetupManifest));
  return { kind: "kept", file, setup: parseAgentSetup(recipe.files.find((f) => f.path === agentSetupManifest)!.content) };
}

const piManifestSchema = z.object({ pi: z.object({ extensions: z.array(z.string()).catch([]) }) });

/** Whether pi auto-loads the extension directory `dir`: its package.json `pi.extensions` names a file that exists, or it has an index.ts or index.js. */
async function directoryLoads(dir: string): Promise<boolean> {
  // pi reads a missing, unparsable or pi-less package.json as declaring no extensions.
  const entries = await readFile(join(dir, "package.json"), "utf8")
    .then((text) => piManifestSchema.parse(JSON.parse(text.replace(/^\uFEFF/, ""))).pi.extensions)
    .catch(() => []);
  return entries.some((entry) => existsSync(resolve(dir, entry))) || existsSync(join(dir, "index.ts")) || existsSync(join(dir, "index.js"));
}

/**
 * The pi part of the reader: fetches `commit` from `url` into a scratch repository, as the image build does, reads
 * the pi layer there, and asks `releases` about each npm package an entry names with no version. Removes the scratch
 * repository. Throws when the fetch or a read fails.
 */
export async function readPiSource(url: string, commit: Commit, releases = npmReleases, keptSkills?: { commit: Commit; paths: readonly string[] }): Promise<PiSource> {
  const dir = await mkdtemp(join(tmpdir(), "agent-setup-dotfiles-"));
  try {
    await git(dir, "init", "-q");
    await git(dir, "fetch", "-q", "--depth", "1", url, commit);
    await git(dir, "checkout", "-q", "--detach", "FETCH_HEAD");
    const head = (await git(dir, "rev-parse", "HEAD")).trim();
    if (head !== commit) throw new Error(`${url} at ${commit} checked out ${head}`);
    const layer = join(dir, piLayer);
    const repo = await realpath(dir);
    /**
     * Whether `path` and everything under it, through any link, is in the repo, as the image build's dereferencing
     * copy needs. A link that loops back to a directory above it fails too, since that copy would never end.
     */
    const inRepo = async (path: string, above: readonly string[] = []): Promise<boolean> => {
      const real = await realpath(path).catch(() => null);
      if (real === null || !real.startsWith(`${repo}${sep}`) || above.includes(real)) return false;
      if (!(await stat(real)).isDirectory()) return true;
      for (const name of await readdir(real)) {
        if (!(await inRepo(join(real, name), [...above, real]))) return false;
      }
      return true;
    };
    const settings = await readConfig(join(layer, "settings.json"), piSettingsSchema);
    const unversioned = settings.packages.flatMap((entry) => {
      const npm = npmEntry(entry);
      return npm !== null && npm.version === null ? [npm.name] : [];
    });
    const localPackages = new Map<string, string>();
    for (const entry of settings.packages) {
      // pi resolves a relative path from ~/.pi/agent, which the layer is.
      const path = posix.join(piLayer, entry.trim());
      if (!/^(?:[a-z+]+:|[~/])/.test(entry.trim()) && path.startsWith(`${piLayer}/`) && await inRepo(join(dir, path))) localPackages.set(entry, path);
    }
    const extensionsDir = join(layer, "extensions");
    const discovered = (existsSync(extensionsDir) ? await readdir(extensionsDir) : []).filter((name) => !name.startsWith(".") && name !== "node_modules");
    const extensions = await Promise.all(discovered.sort().map(async (name) => {
      const full = join(extensionsDir, name);
      const path = `${piLayer}/extensions/${name}`;
      if (!(await inRepo(full))) return { name, path, loads: false, inRepo: false };
      return { name, path, loads: (await stat(full)).isDirectory() ? await directoryLoads(full) : /\.[tj]s$/.test(name), inRepo: true };
    }));
    const profilesDir = join(layer, "shepherdr", "profiles");
    const profileNames = existsSync(profilesDir) ? (await readdir(profilesDir)).filter((name) => !name.startsWith(".")).sort() : [];
    const shepherdrProfiles = (await Promise.all(profileNames.map(async (name) => {
      const full = join(profilesDir, name);
      const path = `${piLayer}/shepherdr/profiles/${name}`;
      // Only the entry itself: profileProblems judges each link under it.
      const real = await realpath(full).catch(() => null);
      if (real === null || !real.startsWith(`${repo}${sep}`)) return [{ name, path, files: new Map<string, string>(), links: new Map<string, string>(), inRepo: false }];
      return (await stat(full)).isDirectory() ? [{ name, path, ...(await profileTree(full)), inRepo: true }] : [];
    }))).flat();
    return {
      committedAt: (await git(dir, "show", "-s", "--format=%cI", "HEAD")).trim(),
      packages: settings.packages,
      npmReleases: new Map(await Promise.all(unversioned.map(async (name) => [name, await releases(name).catch((err: Error) => ({ unlisted: err.message }))] as const))),
      localPackages,
      extensions,
      shepherdrProfiles,
      defaults: Object.fromEntries(Object.entries(piSettingsKeys).flatMap(([key, setting]) => (settings[setting] === undefined ? [] : [[key, settings[setting]]]))),
      ...(keptSkills === undefined ? {} : { keptSkills: { commit: keptSkills.commit, trees: await skillTrees(dir, url, commit, keptSkills) } }),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Each of `kept.paths` to its git tree at `kept.commit`, which this fetches beside `commit`, and at `commit`: null where
 * it is no skill there, a directory with a SKILL.md file, which the image's install check asks of each.
 */
async function skillTrees(dir: string, url: string, commit: Commit, kept: { commit: Commit; paths: readonly string[] }) {
  await git(dir, "fetch", "-q", "--depth", "1", url, kept.commit);
  const tree = async (at: Commit, path: string) => {
    const hasSkill = /^\d+ blob [0-9a-f]+\t/.test(await git(dir, "ls-tree", at, "--", `${path}/SKILL.md`));
    return hasSkill ? /^\d+ tree ([0-9a-f]+)\t/.exec(await git(dir, "ls-tree", at, "--", path))?.[1] ?? null : null;
  };
  return new Map(await Promise.all(kept.paths.map(async (path) => [path, { kept: await tree(kept.commit, path), now: await tree(commit, path) }] as const)));
}

/** Each version npm's registry lists for `name`, to when it was published. */
async function npmReleases(name: string): Promise<ReadonlyMap<string, string>> {
  const url = `https://registry.npmjs.org/${name.replace("/", "%2F")}`;
  const response = await fetch(url, { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  const { versions, time } = parseJson(packumentSchema, await response.text(), url);
  return new Map(Object.keys(versions).flatMap((version) => {
    const published = time[version];
    return typeof published === "string" ? [[version, published]] : [];
  }));
}

/** `<kind>:<name>`, split at the first colon, since pi package names such as npm:x carry their own. */
export function parseLeaveOut(flag: string): LeaveOut {
  const at = flag.indexOf(":");
  const kind = flag.slice(0, at);
  if (at < 1 || at === flag.length - 1 || !Object.hasOwn(leaveOutKinds, kind)) {
    throw new Error(`--leave-out takes <kind>:<name> with kind one of ${Object.keys(leaveOutKinds).join(", ")}, such as skill:ramtin-mode`);
  }
  return { kind: kind as LeaveOutKind, name: flag.slice(at + 1), why: "left out on the command line" };
}

/** The lines after the first: what ships, what is left out and why, and anything worth a look. */
export function captureSummary(capture: Extract<Capture, { kind: "captured" }>, source: SetupSource, pins: ImageRecipe["pins"]): string {
  const { setup } = capture;
  const { claude, pi } = source;
  const at = `${source.dotfiles.url} at ${source.dotfiles.commit.slice(0, 7)}`;
  const notes = [
    ...capture.notes,
    ...(claude.kind === "kept" || claude.claudeCode === pins.claudeCode ? [] : [`this machine runs Claude Code ${claude.claudeCode} and the image pins ${pins.claudeCode} (pins.json is yours to change)`]),
  ];
  const { provider, model, thinkingLevel } = setup.pi.defaults;
  const defaults = [
    ...(provider === undefined ? [] : [`provider ${provider}${pylonProvider(provider) === provider ? "" : ` (${pylonProvider(provider)} in a pylon)`}`]),
    ...(model === undefined ? [] : [`model ${model}`]),
    ...(thinkingLevel === undefined ? [] : [`thinking level ${thinkingLevel}`]),
  ];
  const rows: [string, readonly string[]][] = [
    ["claude", [claude.kind === "kept" ? `kept from ${claude.file}` : "read from ~/.claude", ...setup.claude.plugins.map((p) => `${p.id} ${p.version}`)]],
    ["skills", [
      `${setup.skills.filter((s) => s.for.includes("claude")).length} for Claude Code, ${setup.skills.filter((s) => s.for.includes("pi")).length} for pi`,
      ...(capture.skillsMoved === undefined ? [] : [
        `moved from ${capture.skillsMoved.from.slice(0, 7)} to ${source.dotfiles.commit.slice(0, 7)}: ${capture.skillsMoved.changed.length === 0 ? "none changed" : `changed ${capture.skillsMoved.changed.join(", ")}`}`,
      ]),
    ]],
    ["pi", [`${at}: ${setup.pi.packages.length} packages, ${setup.pi.extensions.length} extensions, ${setup.pi.shepherdrProfiles.length} shepherdr profiles`]],
    ["defaults", [defaults.length === 0 ? "none" : defaults.join(", ")]],
    ["npm", capture.byDate.length === 0 ? [] : [`the newest release by ${pi.committedAt}, when the commit was made:`, ...capture.byDate]],
    ["left out", capture.leftOut.map((rule) => `${leaveOutKinds[rule.kind]} ${rule.name}: ${rule.why}`)],
    ["note", notes],
  ];
  return rows.flatMap(([label, lines]) => lines.map((line, i) => `  ${(i === 0 ? label : "").padEnd(10)} ${line}\n`)).join("");
}

export interface AgentSetupArgs {
  dotfiles: HttpsUrl;
  commit: Commit;
  keepClaude: boolean;
  dryRun: boolean;
  out?: string;
  leaveOut: LeaveOut[];
}

export function parseAgentSetupArgs(argv: readonly string[]): AgentSetupArgs {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      "dotfiles": { type: "string" },
      "commit": { type: "string" },
      "keep-claude": { type: "boolean" },
      "dry-run": { type: "boolean" },
      "out": { type: "string" },
      "leave-out": { type: "string", multiple: true },
    },
    strict: true,
  });
  if (values.dotfiles === undefined || values.commit === undefined) throw new Error("--dotfiles and --commit name the dotfiles repo and the commit to capture");
  if (values.out !== undefined && values.out.trim() === "") {
    throw new Error("--out takes a file path, such as /etc/nexus/agent-setup.json");
  }
  return {
    dotfiles: httpsRemote(values.dotfiles),
    commit: asCommit(values.commit, "--commit"),
    keepClaude: values["keep-claude"] === true,
    dryRun: values["dry-run"] === true,
    ...(values.out === undefined ? {} : { out: values.out }),
    leaveOut: (values["leave-out"] ?? []).map(parseLeaveOut),
  };
}

export interface WriteCapturedSetupResult {
  file: string;
  before: string | null;
  after: string;
  written: boolean;
  message: string;
}

/**
 * Compares `manifest` against the target file (either `out` or the repository's manifest under `recipeDir`),
 * writes it unless unchanged or `dryRun`, and returns the status line.
 */
export async function writeCapturedSetup(
  manifest: string,
  recipe: ImageRecipe,
  options: { out?: string; dryRun?: boolean; recipeDir?: string; cwd?: string } = {},
): Promise<WriteCapturedSetupResult> {
  const { out, dryRun = false, recipeDir = pylonRecipeDir, cwd = process.cwd() } = options;
  const file = out === undefined ? join(recipeDir, agentSetupManifest) : resolve(cwd, out);
  const shown = out === undefined ? relative(cwd, file) : out;
  const withManifest = (content: string) =>
    imageIdOf({ ...recipe, files: recipe.files.map((f) => (f.path === agentSetupManifest ? { ...f, content } : f)) });
  const after = withManifest(manifest);
  let existing: string | null;
  if (out === undefined) {
    existing = recipe.files.find((f) => f.path === agentSetupManifest)?.content ?? null;
  } else {
    try {
      existing = await readFile(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") existing = null;
      else throw err;
    }
  }
  const before = existing === null ? null : withManifest(existing);
  if (existing === manifest) {
    return { file, before, after, written: false, message: `${shown} is unchanged. The image stays ${after}.\n` };
  }
  if (dryRun) {
    const now = before === null ? "" : ` (now ${before})`;
    return { file, before, after, written: false, message: `Would write ${shown}, which makes the image ${after}${now}. Dry run: wrote nothing.\n` };
  }
  if (out !== undefined) await mkdir(dirname(file), { recursive: true });
  await writeFile(file, manifest);
  const was = before === null ? "" : ` (was ${before})`;
  return { file, before, after, written: true, message: `Wrote ${shown}. The image is now ${after}${was}.\n` };
}

if (import.meta.main) {
  let args: AgentSetupArgs;
  try {
    args = parseAgentSetupArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${(err as Error).message}\nusage: node src/image/agent-setup.ts --dotfiles <https url> --commit <sha> [--keep-claude] [--dry-run] [--out <path>] [--leave-out <kind>:<name>]...`);
    process.exit(64);
  }
  let rules: readonly LeaveOut[];
  try {
    rules = [...await configuredLeaveOuts(process.env), ...args.leaveOut];
  } catch (err) {
    console.error((err as Error).message);
    process.exit(64);
  }
  const recipe = await loadImageRecipe();
  const claude = args.keepClaude ? await readKeptClaude(recipe, args.out) : await readClaudeHome(homedir());
  const kept = claude.kind === "kept" ? claude.setup : undefined;
  const carried = kept?.dotfiles !== undefined && kept.dotfiles.url === args.dotfiles && kept.dotfiles.commit !== args.commit && kept.skills.length > 0
    ? { commit: kept.dotfiles.commit, paths: kept.skills.map((skill) => skill.path) }
    : undefined;
  const source: SetupSource = {
    dotfiles: { url: args.dotfiles, commit: args.commit },
    pi: await readPiSource(args.dotfiles, args.commit, undefined, carried),
    claude,
  };
  const capture = planAgentSetup(source, rules);
  if (capture.kind === "refused") {
    process.stderr.write(`${capture.problems.map((p) => `  ${p}\n`).join("")}Wrote nothing: ${capture.problems.length} problems above.\n`);
    process.exit(1);
  }
  const manifest = formatAgentSetup(capture.setup);
  const result = await writeCapturedSetup(manifest, recipe, { ...(args.out === undefined ? {} : { out: args.out }), dryRun: args.dryRun });
  process.stdout.write(result.message);
  process.stdout.write(captureSummary(capture, source, recipe.pins));
}

