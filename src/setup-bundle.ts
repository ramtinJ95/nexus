/**
 * A person's bundle of Claude Code plugins and skills, as `nexus setup sync` packs it and the control plane checks it
 * again: its ID, which is the same for the same setup on any machine, what refuses one, and what a person is shown of it.
 */
import { canonicalSha256 } from "./util/canonical-sha256.ts";
import { compare } from "./util/compare.ts";
import { bundleIdFrom, type BundleId } from "./ids.ts";
import { maxBundleBytes, maxBundleFiles, type BundleLeftOut, type BundlePlugin, type SetupBundle } from "./contract/setup.ts";
import { leaveOuts } from "./image/agent-setup.ts";
import { bundleSecrets } from "./setup-scrub.ts";

/** A plugin's, a marketplace's or a skill's name, which names a folder in the pylon. A leading dot would hide it, or clash with `.claude-plugin`. */
export const bundleName = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The bundle in its canonical order, so the order a capture read it in never changes its ID. */
export function canonicalBundle(bundle: SetupBundle): SetupBundle {
  const codexSkills = [...(bundle.codexSkills ?? [])].sort(compare);
  return {
    plugins: [...bundle.plugins].map(({ id, version }) => ({ id, version })).sort((a, b) => compare(a.id, b.id)),
    skills: [...bundle.skills].sort(compare),
    ...(codexSkills.length > 0 ? { codexSkills } : {}),
    files: [...bundle.files].map(({ path, content, executable }) => ({ path, content, ...executable === true ? { executable } : {} })).sort((a, b) => compare(a.path, b.path)),
  };
}

/** The one ID of a bundle, from its canonical JSON, which the CLI, the control plane and the pylon's boot hook all compute. */
export const bundleIdOf = (bundle: SetupBundle): BundleId => bundleIdFrom(canonicalSha256(canonicalBundle(bundle)));

/** `<name>@<marketplace>` split at its last `@`. */
export function pluginParts(id: string): { name: string; marketplace: string } {
  const at = id.lastIndexOf("@");
  return { name: id.slice(0, at), marketplace: id.slice(at + 1) };
}

const bytesOf = (bundle: SetupBundle) => bundle.files.reduce((sum, f) => sum + Buffer.byteLength(f.content, "utf8"), 0);

/** Why a bundle of `files` files holding `bytes` bytes of text is too large, or null. */
export function bundleTooLarge(bytes: number, files: number): string | null {
  if (bytes > maxBundleBytes) return `the bundle is ${bytes} bytes of files, over the ${maxBundleBytes} a bundle carries`;
  if (files > maxBundleFiles) return `the bundle is ${files} files, over the ${maxBundleFiles} a bundle carries`;
  return null;
}

/** The plugin or skill a bundle path is a file of, by its kind and name, and its path inside it, or null for a path no bundle has. */
export function ownerOf(path: string): { plugin: string; rel: string } | { skill: string; rel: string } | { codexSkill: string; rel: string } | null {
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return null;
  if (parts[0] === "plugins" && parts.length >= 4 && bundleName.test(parts[1]!) && bundleName.test(parts[2]!)) return { plugin: `${parts[2]}@${parts[1]}`, rel: parts.slice(3).join("/") };
  if (parts[0] === "skills" && parts.length >= 3 && bundleName.test(parts[1]!)) return { skill: parts[1]!, rel: parts.slice(2).join("/") };
  if (parts[0] === "codex-skills" && parts.length >= 3 && bundleName.test(parts[1]!)) return { codexSkill: parts[1]!, rel: parts.slice(2).join("/") };
  return null;
}

/**
 * What the control plane refuses of an uploaded bundle, which `nexus setup sync` would not have sent: a plugin or skill
 * a leave-out rule names or whose name is no folder name, a path outside a listed plugin or skill, a file given twice,
 * one that is not text or holds a token's shape, and a bundle over the limits. Every problem, never a file's content.
 */
export function bundleFaults(bundle: SetupBundle): string[] {
  const faults: string[] = [];
  const plugins = new Set(bundle.plugins.map((p) => p.id));
  const skills = new Set(bundle.skills);
  const codexList = bundle.codexSkills ?? [];
  const codexSkills = new Set(codexList);
  for (const { id } of bundle.plugins) {
    const { name, marketplace } = pluginParts(id);
    if (!bundleName.test(name) || !bundleName.test(marketplace)) faults.push(`plugin ${id} is not <name>@<marketplace>, each a folder's name`);
  }
  for (const skill of bundle.skills) if (!bundleName.test(skill)) faults.push(`skill ${skill} is not a folder's name`);
  for (const skill of bundle.skills) if (!bundle.files.some((f) => f.path === `skills/${skill}/SKILL.md`)) faults.push(`skill ${skill} has no SKILL.md`);
  for (const skill of codexList) if (!bundleName.test(skill)) faults.push(`codex skill ${skill} is not a folder's name`);
  for (const skill of codexList) if (!bundle.files.some((f) => f.path === `codex-skills/${skill}/SKILL.md`)) faults.push(`codex skill ${skill} has no SKILL.md`);
  for (const rule of leaveOuts) {
    if ((rule.kind === "claude-plugin" && plugins.has(rule.name)) || (rule.kind === "skill" && (skills.has(rule.name) || codexSkills.has(rule.name)))) {
      faults.push(`${rule.kind === "skill" ? "skill" : "plugin"} ${rule.name} is left out of every pylon: ${rule.why}`);
    }
  }
  if (plugins.size !== bundle.plugins.length || skills.size !== bundle.skills.length || codexSkills.size !== codexList.length) faults.push("a plugin or a skill is listed twice");
  const seen = new Set<string>();
  for (const { path, content } of bundle.files) {
    const owner = ownerOf(path);
    const listed = owner !== null && ("plugin" in owner ? plugins.has(owner.plugin) : "skill" in owner ? skills.has(owner.skill) : codexSkills.has(owner.codexSkill));
    if (!listed) faults.push(`${path} is no file of a plugin or skill the bundle lists`);
    if (seen.has(path)) faults.push(`${path} is given twice`);
    seen.add(path);
    if (content.includes("\0") || Buffer.from(content, "utf8").toString("utf8") !== content) faults.push(`${path} is not UTF-8 text`);
  }
  // The test the CLI runs, without the person's own secret names, whose keys name a secret already.
  faults.push(...bundleSecrets(bundle.files, new Set()).map((problem) => problem.replace(/^~\//, "")));
  const large = bundleTooLarge(bytesOf(bundle), bundle.files.length);
  if (large !== null) faults.push(large);
  return faults;
}

/** A plugin's own manifests, whose text may name its other files. */
const manifests = new Set([".claude-plugin/plugin.json", ".mcp.json", "hooks/hooks.json"]);

/**
 * What a person is shown of a bundle: each plugin with whether it brings hooks, from hooks/hooks.json or a `hooks` its
 * plugin.json names, and the files left out of it that its own manifests name; and the skills.
 */
export function bundleSummary(bundle: SetupBundle, leftOut: readonly BundleLeftOut[]): { plugins: BundlePlugin[]; skills: string[]; codexSkills?: string[] } {
  const plugins = canonicalBundle(bundle).plugins.map(({ id, version }): BundlePlugin => {
    const { name, marketplace } = pluginParts(id);
    const own = bundle.files.flatMap((f) => {
      const owner = ownerOf(f.path);
      return owner !== null && "plugin" in owner && owner.plugin === `${name}@${marketplace}` ? [{ rel: owner.rel, content: f.content }] : [];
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
    const needs = leftOut.flatMap((l) => l.what === `claude plugin ${id}` && l.path !== undefined && texts.some((text) => text.includes(l.path!)) ? [l.path] : []);
    return { id, version, ...hooks ? { hooks: true as const } : {}, ...needs.length > 0 ? { needs } : {} };
  });
  const codexSkills = [...(bundle.codexSkills ?? [])].sort(compare);
  return { plugins, skills: [...bundle.skills].sort(compare), ...(codexSkills.length > 0 ? { codexSkills } : {}) };
}
