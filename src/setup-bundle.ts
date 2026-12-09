/**
 * A person's bundle of Claude Code plugins and skills, as `nexus setup sync` packs it and the control plane checks it
 * again: its ID, which is the same for the same setup on any machine, what refuses one, and what a person is shown of it.
 */
import { canonicalSha256 } from "./foundation/canonical-sha256.ts";
import { compare } from "./util/compare.ts";
import { bundleIdFrom, type BundleId } from "./foundation/ids.ts";
import { maxBundleBytes, maxBundleFiles, type BundleLeftOut, type BundlePlugin, type BundleSkills, type SetupBundle } from "./contract/setup.ts";
import { skillFolders, type SkillHarness } from "./protocol/harnesses.ts";
import { leaveOuts } from "./setup-rules.ts";
import { bundleSecrets } from "./setup-scrub.ts";

/** A plugin's, a marketplace's or a skill's name, which names a folder in the pylon. A leading dot would hide it, or clash with `.claude-plugin`. */
export const bundleName = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const pluginLabel = (id: string) => `claude plugin ${id}`;
/** What a person is shown a harness's skill as: Claude Code's as a skill, any other's with its harness's name in front. */
export const skillLabel = (harness: SkillHarness) => harness === "claude-code" ? "skill" : `${harness} skill`;
/** The harnesses a bundle lists skills of. */
export const skillHarnesses = (skills: BundleSkills) => Object.keys(skills) as SkillHarness[];

/** The bundle in its canonical order, so the order a capture read it in never changes its ID. */
export function canonicalBundle(bundle: SetupBundle): SetupBundle {
  return {
    plugins: [...bundle.plugins].map(({ id, version }) => ({ id, version })).sort((a, b) => compare(a.id, b.id)),
    skills: Object.fromEntries(skillHarnesses(bundle.skills).sort(compare).flatMap((h) => bundle.skills[h]!.length === 0 ? [] : [[h, [...bundle.skills[h]!].sort(compare)]])),
    files: [...bundle.files].map(({ path, content, executable }) => ({ path, content, ...executable === true ? { executable } : {} })).sort((a, b) => compare(a.path, b.path)),
  };
}

/** The one ID of a bundle, from its canonical JSON, which the CLI, the control plane and the pylon's boot hook all compute. */
export const bundleIdOf = (bundle: SetupBundle): BundleId => bundleIdFrom(canonicalSha256(canonicalBundle(bundle)));

export function pluginParts(id: string): { name: string; marketplace: string } {
  const at = id.lastIndexOf("@");
  return at < 0 ? { name: "", marketplace: "" } : { name: id.slice(0, at), marketplace: id.slice(at + 1) };
}

export function largestFiles(files: readonly { path: string; content: string }[], limit = 3): string[] {
  return [...files]
    .sort((a, b) => Buffer.byteLength(b.content, "utf8") - Buffer.byteLength(a.content, "utf8"))
    .slice(0, limit)
    .map((f) => f.path);
}

export function bundleTooLarge(bundle: SetupBundle): string | null {
  const bytes = bundle.files.reduce((sum, f) => sum + Buffer.byteLength(f.content, "utf8"), 0);
  if (bytes > maxBundleBytes) return `the bundle is ${bytes} bytes of files, over the ${maxBundleBytes} a bundle carries`;
  if (bundle.files.length > maxBundleFiles) return `the bundle is ${bundle.files.length} files, over the ${maxBundleFiles} a bundle carries`;
  return null;
}

function ownerOf(path: string): { plugin: string; rel: string } | { harness: string; skill: string; rel: string } | null {
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return null;
  if (parts[0] === "plugins" && parts.length >= 4 && bundleName.test(parts[1]!) && bundleName.test(parts[2]!)) return { plugin: `${parts[2]}@${parts[1]}`, rel: parts.slice(3).join("/") };
  if (parts[0] === "skills" && parts.length >= 4 && bundleName.test(parts[2]!)) return { harness: parts[1]!, skill: parts[2]!, rel: parts.slice(3).join("/") };
  return null;
}

/**
 * What the control plane refuses of an uploaded bundle, which `nexus setup sync` would not have sent.
 * Lists every problem, never a file's content.
 */
export function bundleFaults(bundle: SetupBundle): string[] {
  const faults: string[] = [];
  const plugins = new Set(bundle.plugins.map((p) => p.id));
  const harnesses = skillHarnesses(bundle.skills);
  const skills = new Set(harnesses.flatMap((h) => bundle.skills[h]!.map((skill) => `${h}/${skill}`)));
  for (const { id } of bundle.plugins) {
    const { name, marketplace } = pluginParts(id);
    if (!bundleName.test(name) || !bundleName.test(marketplace)) faults.push(`plugin ${id} is not <name>@<marketplace>, each a folder's name`);
  }
  for (const harness of harnesses) {
    if (!Object.hasOwn(skillFolders, harness)) {
      faults.push(`it lists skills of ${harness}, which is no harness whose skills a pylon takes, those of ${Object.keys(skillFolders).join(", ")}`);
      continue;
    }
    for (const skill of bundle.skills[harness]!) {
      if (!bundleName.test(skill)) faults.push(`${skillLabel(harness)} ${skill} is not a folder's name`);
      if (!bundle.files.some((f) => f.path === `skills/${harness}/${skill}/SKILL.md`)) faults.push(`${skillLabel(harness)} ${skill} has no SKILL.md`);
    }
  }
  const skillNames = new Set(harnesses.flatMap((h) => bundle.skills[h]!));
  for (const rule of leaveOuts) {
    if ((rule.kind === "claude-plugin" && plugins.has(rule.name)) || (rule.kind === "skill" && skillNames.has(rule.name))) {
      faults.push(`${rule.kind === "skill" ? "skill" : "plugin"} ${rule.name} is left out of every pylon: ${rule.why}`);
    }
  }
  if (plugins.size !== bundle.plugins.length || skills.size !== harnesses.reduce((n, h) => n + bundle.skills[h]!.length, 0)) faults.push("a plugin or a skill is listed twice");
  const seen = new Set<string>();
  for (const { path, content } of bundle.files) {
    const owner = ownerOf(path);
    const listed = owner !== null && ("plugin" in owner ? plugins.has(owner.plugin) : skills.has(`${owner.harness}/${owner.skill}`));
    if (!listed) faults.push(`${path} is no file of a plugin or skill the bundle lists`);
    if (seen.has(path)) faults.push(`${path} is given twice`);
    seen.add(path);
    if (content.includes("\0") || Buffer.from(content, "utf8").toString("utf8") !== content) faults.push(`${path} is not UTF-8 text`);
  }
  faults.push(...bundleSecrets(bundle.files, new Set()));
  const large = bundleTooLarge(bundle);
  if (large !== null) faults.push(large);
  return faults;
}

/** A plugin's own manifests, whose text may name its other files. */
const manifests = new Set([".claude-plugin/plugin.json", ".mcp.json", "hooks/hooks.json"]);

/**
 * What a person is shown of a bundle: each plugin with whether it brings hooks, from hooks/hooks.json or a `hooks` its
 * plugin.json names, and the files left out of it that its own manifests name; and the skills.
 */
export function bundleSummary(bundle: SetupBundle, leftOut: readonly BundleLeftOut[]): { plugins: BundlePlugin[]; skills: BundleSkills } {
  const canon = canonicalBundle(bundle);
  const plugins = canon.plugins.map(({ id, version }): BundlePlugin => {
    const own = canon.files.flatMap((f) => {
      const owner = ownerOf(f.path);
      return owner !== null && "plugin" in owner && owner.plugin === id ? [{ rel: owner.rel, content: f.content }] : [];
    });
    const manifest = own.find((f) => f.rel === ".claude-plugin/plugin.json")?.content;
    let named = false;
    try {
      named = manifest !== undefined && Object.hasOwn(JSON.parse(manifest) as object, "hooks");
    } catch {
      named = false;
    }
    const hooks = named || own.some((f) => f.rel === "hooks/hooks.json");
    const texts = own.filter((f) => manifests.has(f.rel)).map((f) => f.content);
    const label = pluginLabel(id);
    const needs = leftOut.flatMap((l) => l.what === label && l.path !== undefined && texts.some((text) => text.includes(l.path!)) ? [l.path] : []);
    return { id, version, ...hooks ? { hooks: true as const } : {}, ...needs.length > 0 ? { needs } : {} };
  });
  return { plugins, skills: canon.skills };
}
