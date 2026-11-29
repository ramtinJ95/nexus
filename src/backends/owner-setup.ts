/**
 * The boot hook that puts an owner's synced config files in place, after the dotfiles layer, so the owner's copy wins
 * over the layer's. It runs as user with node, which the image has. Each boot builds every file again from what the
 * overlay staged and, for ~/.claude/settings.json, from the copy of the image's own that ownerSetupKeep kept before
 * the first boot's dotfiles install, so it never merges from a file an earlier boot or a dotfiles layer wrote.
 * - ~/.claude/settings.json: the owner's keys over the image's, with the image's hooks kept.
 * - ~/.claude/CLAUDE.md: the owner's text, with the line that imports the pylon guide kept.
 * - any other file: the owner's text.
 * Each `${NAME}` of one of the owner's own secrets becomes this boot's placeholder for it. A file it cannot apply fails
 * the boot, naming the file and the owner, by exiting hookFailsBoot after one line that says why. It is the one place a
 * boot applies what an owner synced, so what else they sync later goes here too, before the files.
 */
import { shellQuote as q } from "../shell.ts";
import { hookFailsBoot } from "../guest-contract.ts";
import type { OwnerSetup } from "../protocol/spawn.ts";
import { home, ownSetupDir, pylonGuideFile } from "../../images/pylon/nexus-contract.ts";

/** The line the image's ~/.claude/CLAUDE.md holds. */
export const guideImport = `@~${pylonGuideFile.slice(home.length)}`;

const script = `
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const { person, paths, secrets, home, own, guideImport, failsBoot } = JSON.parse(process.argv[1]);
const started = Date.now();
const fail = (path, why) => {
  console.log("own setup: ~/" + path + " of " + person + " could not be applied: " + why);
  process.exit(failsBoot);
};
const fill = (path, text) => text.replace(/\\$\\{([A-Z_][A-Z0-9_]*)\\}/g, (whole, name) => {
  if (!secrets.includes(name)) return whole;
  const value = process.env[name];
  if (value === undefined || !/^[A-Za-z0-9._~+\\/=-]+$/.test(value)) fail(path, "this boot has no placeholder for its secret " + name);
  return value;
});
const write = (to, text) => {
  mkdirSync(dirname(to), { recursive: true });
  writeFileSync(to + ".nexus-own", text);
  renameSync(to + ".nexus-own", to);
};
const object = (path, text, what) => {
  let value;
  try { value = JSON.parse(text); } catch { fail(path, what + " is not JSON"); }
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(path, what + " is not a JSON object");
  return value;
};
for (const path of paths) {
  let text;
  try { text = readFileSync(join(own, "files", path), "utf8"); } catch (err) { fail(path, "the overlay did not stage it (" + err.code + ")"); }
  const to = join(home, path);
  try {
    if (path === ".claude/settings.json") {
      const base = join(own, "image", "settings.json");
      if (!existsSync(base)) fail(path, "the image's own settings.json was not kept before the dotfiles' install");
      const image = object(path, readFileSync(base, "utf8"), "the image's copy");
      const merged = { ...image, ...object(path, fill(path, text), "the synced file") };
      if ("hooks" in image) merged.hooks = image.hooks; else delete merged.hooks;
      write(to, JSON.stringify(merged, null, 2) + "\\n");
    } else if (path === ".claude/CLAUDE.md") {
      const mine = fill(path, text);
      write(to, mine.split("\\n").includes(guideImport) ? mine : guideImport + "\\n\\n" + mine);
    } else {
      write(to, fill(path, text));
    }
  } catch (err) {
    fail(path, err.message);
  }
}
console.log("own setup: applied " + paths.length + " files of " + person + " in " + (Date.now() - started) + " ms");
`;

/**
 * The hook that keeps the image's own ~/.claude/settings.json under ownSetupDir/image/, which runs before the dotfiles
 * pull, whose install may replace it. It keeps the copy once, on the pylon's first boot, so a later boot never keeps a
 * file an earlier one merged.
 */
export function ownerSetupKeep(dirs = { home, own: ownSetupDir }): string {
  const [from, kept] = [`${dirs.home}/.claude/settings.json`, `${dirs.own}/image/settings.json`];
  return `test -e ${q(kept)} || { mkdir -p ${q(`${dirs.own}/image`)} && { cat ${q(from)} 2>/dev/null || echo '{}'; } > ${q(`${kept}.partial`)} && mv ${q(`${kept}.partial`)} ${q(kept)} && echo "own setup: kept the image's settings.json"; }`;
}

/** The hook's command for `setup`, whose `${NAME}` references may name the owner's own secrets `secrets`. Tests run it in folders of their own. */
export function ownerSetupHook(setup: OwnerSetup, secrets: readonly string[], dirs = { home, own: ownSetupDir }): string {
  const spec = { person: setup.person, paths: setup.files.map((f) => f.path), secrets, ...dirs, guideImport, failsBoot: hookFailsBoot };
  return `node --input-type=module -e ${q(script)} ${q(JSON.stringify(spec))}`;
}
