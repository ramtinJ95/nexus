/**
 * The boot hook that puts an owner's synced setup in place, after the dotfiles layer, so the owner's copy wins over the
 * layer's. It runs as user with node, which the image has. Each boot builds every file again from what the boot was
 * handed and, for Claude Code's settings and plugin records, from the copies of the image's own that ownerSetupKeep
 * kept before the first boot's dotfiles install, so it never merges from a file an earlier boot or a dotfiles layer
 * wrote. The bundle comes before the files:
 * - The bundle of plugins and skills: the first boot reads its parts, which the backend wrote beside the hook's folder,
 *   checks their sha256 and the bundle's ID, unpacks it under ownSetupDir/bundle/<id>/ and removes the parts, so a
 *   later boot needs none. Every boot then lists the bundle's plugins in ~/.claude/plugins/installed_plugins.json and
 *   known_marketplaces.json, beside the image's, each bundled marketplace a folder of the unpacked bundle, enables them
 *   in settings.json, and copies each bundled skill over the image's of that name in the folder skillFolders names for
 *   its harness, such as ~/.claude/skills. A bundle stored before 0.100.0 lists Claude Code's skills as an array and
 *   Codex's as codexSkills, at its top folders skills/ and codex-skills/, and is applied as it is. A bundled
 *   marketplace with the name of one of the image's replaces it whole: the image's plugins of it go, since Claude Code
 *   reads one marketplace of a name.
 * - ~/.claude/settings.json: the owner's keys over the image's, with the image's hooks kept.
 * - ~/.claude/CLAUDE.md: the owner's text, with the line that imports the pylon guide kept.
 * - any other file: the owner's text.
 * A bundled plugin's own hooks, its hooks/hooks.json, run as on the owner's machine. Claude Code runs a plugin's hooks
 * beside those of settings.json, which keeps the image's, so no plugin removes Nexus's own, and `disableAllHooks` is
 * never synced. Each `${NAME}` of one of the owner's own secrets becomes this boot's placeholder for it. What it cannot
 * apply fails the boot, naming the file or the bundle and the owner, by exiting hookFailsBoot after one line that says
 * why. It is the one place a boot applies what an owner synced, so what else they sync later goes here too.
 */
import { shellQuote as q } from "../foundation/shell.ts";
import { hookFailsBoot } from "../guest-contract.ts";
import { maxSetupFileBytes, skillFolders } from "../contract/setup.ts";
import type { BundleId } from "../foundation/ids.ts";
import { secretNamePattern, tokenAlphabet } from "../protocol/secret-grants.ts";
import type { OverlayFile, OwnerSetup } from "../protocol/spawn.ts";
import { home, ownSetupDir, pylonGuideFile } from "../../images/pylon/nexus-contract.ts";

/** The line the image's ~/.claude/CLAUDE.md holds. */
export const guideImport = `@~${pylonGuideFile.slice(home.length)}`;

/** Why the hook fails a boot that was handed none of the bundle's parts on a disk that holds no unpacked copy. A backend that skipped the parts reads it from the boot's log. */
export const bundlePartsMissing = "this boot was handed none of its parts, and this disk holds no copy unpacked before";

const keptFiles = [".claude/settings.json", ".claude/plugins/installed_plugins.json", ".claude/plugins/known_marketplaces.json"] as const;

export const needsOwnerSetupKeep = (owner: OwnerSetup): boolean =>
  owner.bundle !== undefined || owner.files.some((f) => f.path === ".claude/settings.json");

const script = `
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
const { person, paths, secrets, home, own, guideImport, failsBoot, bundle, skillDirs, secretRefSource, tokenAlphabetSource } = JSON.parse(process.argv[1]);
const secretRef = new RegExp(secretRefSource, "g");
const tokenRe = new RegExp(tokenAlphabetSource);
let started = Date.now();
const fail = (what, why) => {
  console.log("own setup: " + what + " of " + person + " could not be applied: " + why);
  process.exit(failsBoot);
};
const fill = (path, text) => text.replace(secretRef, (whole, name) => {
  if (!secrets.includes(name)) return whole;
  const value = process.env[name];
  if (value === undefined || !tokenRe.test(value)) fail("~/" + path, "this boot has no placeholder for its secret " + name);
  return value;
});
/** Whether \`to\` already holds \`text\` with \`mode\`, as a wake finds what the boot before wrote. */
const holds = (to, text, mode) => {
  try {
    const at = lstatSync(to);
    return at.isFile() && (at.mode & 0o7777) === mode && readFileSync(to, "utf8") === text;
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return false;
    throw err;
  }
};
const write = (to, text, mode = 0o644) => {
  if (holds(to, text, mode)) return;
  mkdirSync(dirname(to), { recursive: true });
  writeFileSync(to + ".nexus-own", text);
  chmodSync(to + ".nexus-own", mode);
  renameSync(to + ".nexus-own", to);
};
const json = (value) => JSON.stringify(value, null, 2) + "\\n";
const object = (what, text, whose) => {
  let value;
  try { value = JSON.parse(text); } catch { fail(what, whose + " is not JSON"); }
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(what, whose + " is not a JSON object");
  return value;
};
/** The image's own copy of a file, kept before the first boot's dotfiles install. */
const kept = (path) => {
  const at = join(own, "image", basename(path));
  if (!existsSync(at)) fail("~/" + path, "the image's own " + basename(path) + " was not kept before the dotfiles' install");
  return object("~/" + path, readFileSync(at, "utf8"), "the image's copy");
};
const without = (record, drop) => Object.fromEntries(Object.entries(record ?? {}).filter(([key]) => !drop(key)));
const canonical = (v) => typeof v !== "object" || v === null ? v : Array.isArray(v) ? v.map(canonical) : Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]));
const pluginParts = (id) => { const at = id.lastIndexOf("@"); return { name: id.slice(0, at), market: id.slice(at + 1) }; };
/** Each harness's skills: the unpacked bundle's folder of them, the home's folder they go to, and their names. */
const skillSets = (unpack) => Array.isArray(unpack.skills)
  ? [["skills", skillDirs["claude-code"], unpack.skills], ["codex-skills", skillDirs.codex, unpack.codexSkills ?? []]]
  : Object.entries(unpack.skills).map(([harness, list]) => {
    if (!Object.hasOwn(skillDirs, harness)) fail("bundle " + unpack.id, "it holds skills of " + harness + ", whose skills this pylon takes none of");
    return [join("skills", harness), skillDirs[harness], list];
  });
/**
 * Whether the tree at \`to\` is a copy of the one at \`from\`: the same names, and files of the same mode and bytes. A
 * missing \`from\` throws, as the copy would.
 */
const copied = (from, to) => {
  const source = statSync(from);
  let target;
  try { target = lstatSync(to); } catch (err) { if (err.code === "ENOENT") return false; throw err; }
  if (source.isDirectory()) {
    if (!target.isDirectory()) return false;
    const names = readdirSync(from).sort();
    const theirs = readdirSync(to).sort();
    return names.length === theirs.length && names.every((name, i) => name === theirs[i] && copied(join(from, name), join(to, name)));
  }
  return target.isFile() && target.mode === source.mode && target.size === source.size && readFileSync(from).equals(readFileSync(to));
};

/** settings.json as the image has it, with the bundle's plugins in place of the image's of their marketplaces. */
let settings = null;
if (bundle !== null) {
  try {
    const what = "bundle " + bundle.id;
    const parts = join(own, "bundle");
    const dir = join(parts, bundle.id);
    const partsOf = () => (existsSync(parts) ? readdirSync(parts) : [])
      .filter((name) => name.startsWith(bundle.id + ".") && /^[0-9]+$/.test(name.slice(bundle.id.length + 1)))
      .sort((a, b) => Number(a.slice(bundle.id.length + 1)) - Number(b.slice(bundle.id.length + 1)));
    let unpacked = null;
    let unpack = null;
    if (!existsSync(join(dir, "bundle.json"))) {
      const names = partsOf();
      if (names.length === 0) fail(what, ${JSON.stringify(bundlePartsMissing)});
      const archive = Buffer.from(names.map((name) => readFileSync(join(parts, name), "utf8")).join(""), "base64");
      const sha256 = createHash("sha256").update(archive).digest("hex");
      if (sha256 !== bundle.sha256) fail(what, "its parts hash to " + sha256 + ", not " + bundle.sha256);
      let value;
      try { value = JSON.parse(gunzipSync(archive).toString("utf8")); } catch (err) { fail(what, "its archive is not gzipped JSON: " + err.message); }
      const id = "bnd-" + createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex").slice(0, 12);
      if (id !== bundle.id) fail(what, "its parts hold bundle " + id);
      rmSync(dir, { recursive: true, force: true });
      for (const file of value.files) {
        if (file.path.split("/").some((part) => part === "" || part === "." || part === "..")) fail(what, file.path + " is no path inside it");
        write(join(dir, file.path), file.content, file.executable === true ? 0o755 : 0o644);
      }
      const markets = [...new Set(value.plugins.map((p) => pluginParts(p.id).market))];
      for (const market of markets) {
        const plugins = value.plugins.filter((p) => pluginParts(p.id).market === market).map((p) => pluginParts(p.id).name);
        write(join(dir, "plugins", market, ".claude-plugin", "marketplace.json"), json({ name: market, owner: { name: person }, plugins: plugins.map((name) => ({ name, source: "./" + name })) }));
      }
      unpack = { id, plugins: value.plugins, skills: value.skills, codexSkills: value.codexSkills, files: value.files.length, unpackedAt: new Date().toISOString() };
      write(join(dir, "bundle.json"), json(unpack));
      unpacked = value.files.length;
    } else {
      unpack = object(what, readFileSync(join(dir, "bundle.json"), "utf8"), "its bundle.json");
    }
    for (const name of partsOf()) rmSync(join(parts, name), { force: true });
    const markets = [...new Set(unpack.plugins.map((p) => pluginParts(p.id).market))];
    const bundled = (id) => markets.includes(pluginParts(id).market);
    const at = (market) => join(dir, "plugins", market);
    if (unpack.plugins.length > 0) {
      const installed = kept(".claude/plugins/installed_plugins.json");
      const plugins = Object.fromEntries(unpack.plugins.map((p) => {
        const { name, market } = pluginParts(p.id);
        return [p.id, [{ scope: "user", installPath: join(at(market), name), version: p.version, installedAt: unpack.unpackedAt, lastUpdated: unpack.unpackedAt }]];
      }));
      write(join(home, ".claude/plugins/installed_plugins.json"), json({ ...installed, version: 2, plugins: { ...without(installed.plugins, bundled), ...plugins } }));
      const known = kept(".claude/plugins/known_marketplaces.json");
      const ours = Object.fromEntries(markets.map((market) => [market, { source: { source: "directory", path: at(market) }, installLocation: at(market), lastUpdated: unpack.unpackedAt }]));
      write(join(home, ".claude/plugins/known_marketplaces.json"), json({ ...without(known, (name) => markets.includes(name)), ...ours }));
      const image = kept(".claude/settings.json");
      settings = {
        ...image,
        enabledPlugins: { ...without(image.enabledPlugins, bundled), ...Object.fromEntries(unpack.plugins.map((p) => [p.id, true])) },
        extraKnownMarketplaces: { ...without(image.extraKnownMarketplaces, (name) => markets.includes(name)), ...Object.fromEntries(markets.map((market) => [market, { source: { source: "directory", path: at(market) } }])) },
      };
      if (!paths.includes(".claude/settings.json")) write(join(home, ".claude/settings.json"), json(settings));
    }
    for (const [srcDir, dstDir, list] of skillSets(unpack)) {
      for (const skill of list) {
        const to = join(home, dstDir, skill);
        if (copied(join(dir, srcDir, skill), to)) continue;
        rmSync(to, { recursive: true, force: true });
        mkdirSync(dirname(to), { recursive: true });
        cpSync(join(dir, srcDir, skill), to, { recursive: true });
      }
    }
    console.log(unpacked === null
      ? "own setup: applied bundle " + bundle.id + " of " + person + " in " + (Date.now() - started) + " ms"
      : "own setup: unpacked bundle " + bundle.id + " of " + person + " (" + unpacked + " files) in " + (Date.now() - started) + " ms");
    started = Date.now();
  } catch (err) {
    fail("bundle " + bundle.id, err.message);
  }
}
for (const path of paths) {
  let text;
  try { text = readFileSync(join(own, "files", path), "utf8"); } catch (err) { fail("~/" + path, "the overlay did not stage it (" + err.code + ")"); }
  const to = join(home, path);
  try {
    if (path === ".claude/settings.json") {
      const image = settings ?? kept(path);
      const merged = { ...image, ...object("~/" + path, fill(path, text), "the synced file") };
      if ("hooks" in image) merged.hooks = image.hooks; else delete merged.hooks;
      if (settings !== null) Object.assign(merged, { enabledPlugins: settings.enabledPlugins, extraKnownMarketplaces: settings.extraKnownMarketplaces });
      write(to, json(merged));
    } else if (path === ".claude/CLAUDE.md") {
      const mine = fill(path, text);
      write(to, mine.split("\\n").includes(guideImport) ? mine : guideImport + "\\n\\n" + mine);
    } else {
      write(to, fill(path, text));
    }
  } catch (err) {
    fail("~/" + path, err.message);
  }
}
if (paths.length > 0) console.log("own setup: applied " + paths.length + " files of " + person + " in " + (Date.now() - started) + " ms");
`;

/**
 * The hook that keeps the image's own ~/.claude/settings.json and Claude Code's plugin records under ownSetupDir/image/,
 * which runs before the dotfiles pull, whose install may replace them. It keeps the copies once, as one folder, on the
 * pylon's first boot, so a later boot never keeps a file an earlier one merged. A file the image lacks is kept as `{}`.
 */
export function ownerSetupKeep(dirs = { home, own: ownSetupDir }): string {
  const [kept, partial] = [`${dirs.own}/image`, `${dirs.own}/image.partial`];
  const copies = keptFiles.map((path) => {
    const src = q(`${dirs.home}/${path}`);
    const dst = q(`${partial}/${path.split("/").at(-1)}`);
    return `{ if [ -e ${src} ]; then cat ${src}; else echo '{}'; fi; } > ${dst}`;
  });
  return `test -d ${q(kept)} || { rm -rf ${q(partial)} && mkdir -p ${q(partial)} && ${copies.join(" && ")} && mv ${q(partial)} ${q(kept)} && echo "own setup: kept the image's Claude Code settings and plugin records"; }`;
}

/** The hook's command for `setup`, whose `${NAME}` references may name the owner's own secrets `secrets`. Tests run it in folders of their own. */
export function ownerSetupHook(setup: OwnerSetup, secrets: readonly string[], dirs = { home, own: ownSetupDir }): string {
  const secretRefSource = `\\$\\{(${secretNamePattern.source.replace(/^\^|\$$/g, "")})\\}`;
  const spec = {
    person: setup.person,
    paths: setup.files.map((f) => f.path),
    secrets,
    ...dirs,
    guideImport,
    failsBoot: hookFailsBoot,
    bundle: setup.bundle ?? null,
    skillDirs: Object.fromEntries(Object.entries(skillFolders).map(([harness, { pylon }]) => [harness, pylon])),
    secretRefSource,
    tokenAlphabetSource: tokenAlphabet.source,
  };
  return `node --input-type=module -e ${q(script)} ${q(JSON.stringify(spec))}`;
}

/**
 * The gzipped bundle `archive` as the files a boot writes for the hook, the owner's alone, before the hooks run. They
 * are boot files only, never the overlay a running pylon is sent, which takes at most 64 files.
 */
export function bundleParts(id: BundleId, archive: Buffer, own = ownSetupDir): OverlayFile[] {
  const text = archive.toString("base64");
  return Array.from({ length: Math.ceil(text.length / maxSetupFileBytes) }, (_, i) => ({
    path: `${own}/bundle/${id}.${String(i).padStart(2, "0")}` as `/${string}`, mode: 0o600 as const, owner: "user" as const, content: text.slice(i * maxSetupFileBytes, (i + 1) * maxSetupFileBytes),
  }));
}
