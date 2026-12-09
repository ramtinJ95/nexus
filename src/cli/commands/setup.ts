import { ownRoutes } from "../../contract/own.ts";
import { maxBundleBodyChars, maxSetupBytes, setupRoutes, type BundleLeftOut, type PromptPrefixes, type SetupStored } from "../../contract/setup.ts";
import { harnesses, harnessIdPattern, skillFolders } from "../../protocol/harnesses.ts";
import { setupFiles } from "../../setup-files.ts";
import { bundleSummary, largestFiles, skillHarnesses, skillLabel } from "../../setup-bundle.ts";
import { promptPrefixFault, scrubSetup } from "../../setup-scrub.ts";
import { readBundle, readSetup } from "../setup-capture.ts";
import { configuredLeaveOuts } from "../config.ts";
import { CliError, UsageError } from "../errors.ts";
import { request } from "../client.ts";
import { strs, type Command } from "../command.ts";
import { table } from "../format.ts";

const listHelp = setupFiles.map((file) => `      ~/${file.path}${"folder" in file ? "/**/*.md" : ""}: ${file.what}`);
const homeFolders = (paths: readonly string[]) => paths.map((p) => `~/${p}`).join(" and ");

const leftOutLine = (l: BundleLeftOut) => `  ${l.path === undefined ? l.what : `${l.path} of ${l.what}`}: ${l.why}`;

function bundleText(bundle: NonNullable<SetupStored["bundle"]>): string[] {
  const plugin = (p: NonNullable<SetupStored["bundle"]>["plugins"][number]) => [
    `  claude plugin ${p.id} ${p.version}`,
    ...p.hooks === true ? [", brings hooks, which run beside Nexus's own"] : [],
    ...p.needs === undefined ? [] : [`; its manifest names ${p.needs.join(", ")}, which ${p.needs.length === 1 ? "was" : "were"} left out, so it may not work in a pylon`],
  ].join("");
  return [
    `Plugins and skills, in bundle ${bundle.id} of ${bundle.bytes} bytes gzipped:`,
    ...bundle.plugins.map(plugin),
    ...skillHarnesses(bundle.skills).flatMap((harness) => bundle.skills[harness]!.map((skill) => `  ${skillLabel(harness)} ${skill}`)),
    ...bundle.leftOut.length === 0 ? [] : ["Left out of the bundle:", ...bundle.leftOut.map(leftOutLine)],
  ];
}

function storedText(stored: SetupStored): string {
  if (stored.files.length === 0 && stored.bundle === null && stored.promptPrefix === undefined) {
    return `${stored.person} has no setup stored. Run nexus setup sync on their own machine`;
  }
  const files = stored.files.length === 0 ? [] : [table(["Path", "Bytes", "Changed"], stored.files.map((f) => [`~/${f.path}`, String(f.bytes), new Date(f.changedAt).toISOString()])).trimEnd()];
  const leftOut = stored.leftOut.length === 0 ? [] : ["Left out:", ...stored.leftOut.map((l) => `  ~/${l.path} ${l.key}: ${l.why}`)];
  const prefix = Object.entries(stored.promptPrefix ?? {}).map(([harness, text]) => `First-prompt prefix of ${harness} workers: ${text}`);
  return [`The setup of ${stored.person}, which each of their pylons gets from its start:`, ...prefix, ...files, ...leftOut, ...stored.bundle === null ? [] : bundleText(stored.bundle)].join("\n");
}

/** What `--prompt-prefix` gives: none when it is not given, null for "", and else each HARNESS=PREFIX by its harness. */
function prefixesOf(given: readonly string[]): PromptPrefixes | null | undefined {
  if (given.length === 0) return undefined;
  if (given.length === 1 && given[0]!.trim() === "") return null;
  const prefixes: Record<string, string> = {};
  for (const one of given) {
    const at = one.indexOf("=");
    const harness = one.slice(0, Math.max(at, 0)).trim();
    const text = one.slice(at + 1).trim();
    if (at < 0 || !harnessIdPattern.test(harness)) throw new UsageError(`--prompt-prefix: expected HARNESS=PREFIX, such as claude-code=/work-mode, not ${JSON.stringify(one)}`);
    if (harness in prefixes) throw new UsageError(`--prompt-prefix: ${harness} is given twice`);
    const fault = promptPrefixFault(text);
    if (fault !== null) throw new UsageError(`--prompt-prefix ${harness}: ${fault}`);
    prefixes[harness] = text;
  }
  return prefixes;
}

export const setupCommands: Readonly<Record<string, Command>> = {
  "setup sync": {
    help: [
      "  nexus setup sync [--prompt-prefix HARNESS=PREFIX]...",
      "    upload your own config files, which each pylon of yours gets from its start, in place of what you stored before.",
      "    It reads these files of your home and nothing else, so it never reads a credentials file:",
      ...listHelp,
      "    On a shared install, a secret value in them is replaced by ${NAME}, NAME being one of your own secrets (nexus secret set);",
      "    any other secret refuses the upload.",
      `    It also packs the ${harnesses["claude-code"].label} plugins you enabled, the skills in ${homeFolders(skillFolders["claude-code"].read)}, and the ${harnesses.codex.label} skills in`,
      `    ${homeFolders(skillFolders.codex.read)} into one bundle, which your pylons enable beside the image's own. It reads`,
      "    ~/.claude/plugins/installed_plugins.json, ~/.claude/settings.json and those plugins' and skills' folders. A file",
      "    that is not text is left out, and any secret in their files refuses the upload, one of your own secrets too.",
      "    The plugins and skills that leaveOut in the CLI config names stay out, beside Nexus's own clients.",
      "    --prompt-prefix sets a prefix placed in front of the first prompt of each worker of the harness HARNESS, such as",
      "    claude-code=/work-mode (except reviewers and prompts that already start with it). The prefixes given replace those",
      "    stored; pass \"\" to clear them all. Omitting the flag keeps the prefixes already stored",
    ],
    args: [0, 0],
    options: { "prompt-prefix": { type: "string", multiple: true } },
    async run(api, _, values, __, { io }) {
      const home = io.env.HOME;
      if (home === undefined || home === "") throw new UsageError("nexus setup sync reads your home folder, and HOME is not set");
      const chosenPrefix = prefixesOf(strs(values, "prompt-prefix"));
      // Read own secrets on a shared install before opening local files; solo installs have none (`solo-install`).
      let secrets = new Set<string>();
      try {
        const own = await request(api, ownRoutes.list, {});
        secrets = new Set(own.secrets.map((s) => s.name));
      } catch (err) {
        if (!(err instanceof CliError && err.code === "solo-install")) throw err;
      }
      const rules = await configuredLeaveOuts(io.env);
      const [read, packed] = await Promise.all([readSetup(home), readBundle(home, secrets, rules)]);
      const scrubbed = read.kind === "read" ? scrubSetup(read.files, secrets) : read;
      const problems = [...scrubbed.kind === "refused" ? scrubbed.problems : [], ...packed.kind === "refused" ? packed.problems : []];
      if (scrubbed.kind === "refused" || packed.kind === "refused") {
        return { json: { problems }, text: `Nothing was uploaded:\n${problems.map((p) => `  ${p}\n`).join("")}`.trimEnd(), exit: "invalid" };
      }
      const files = { files: scrubbed.files, leftOut: scrubbed.leftOut };
      const size = Buffer.byteLength(JSON.stringify(files), "utf8");
      if (size > maxSetupBytes) {
        const largest = largestFiles(scrubbed.files).map((path) => `~/${path}`);
        return { json: { problems: [`the sync is ${size} bytes`] }, text: `Nothing was uploaded: the sync is ${size} bytes, over the ${maxSetupBytes} one sync carries. The largest files are ${largest.join(", ")}`, exit: "invalid" };
      }
      const empty = packed.bundle.plugins.length === 0 && skillHarnesses(packed.bundle.skills).length === 0;
      const chars = JSON.stringify(packed.bundle).length;
      if (!empty && chars > maxBundleBodyChars) {
        return { json: { problems: [`the bundle is ${chars} characters of JSON`] }, text: `Nothing was uploaded: the bundle is ${chars} characters of JSON, over the ${maxBundleBodyChars} one upload carries`, exit: "invalid" };
      }
      // The bundle first, so the files' sync names one the control plane already holds.
      const put = empty ? null : await request(api, setupRoutes.bundle, { body: packed.bundle });
      const bundle = put === null ? null : { id: put.id, ...bundleSummary(packed.bundle, packed.leftOut), leftOut: packed.leftOut };
      const stored = await request(api, setupRoutes.sync, { body: { ...files, bundle, ...chosenPrefix === undefined ? {} : { promptPrefix: chosenPrefix } } });
      const replaced = scrubbed.replaced.length === 0 ? [] : ["Replaced by the name of your secret:", ...scrubbed.replaced.map((r) => `  ~/${r.path} ${r.key}: \${${r.secret}}`)];
      const unbundled = bundle === null && packed.leftOut.length > 0 ? ["No plugin or skill was bundled. Left out:", ...packed.leftOut.map(leftOutLine)] : [];
      return { json: { ...stored, replaced: scrubbed.replaced }, text: ["Synced. A running pylon keeps the setup it started with.", storedText(stored), ...replaced, ...unbundled].join("\n") };
    },
  },
  "setup show": {
    help: ["  nexus setup show [<person>]", "    the files of your setup that are stored, by path, size and time, never their content; on a shared install an admin may name any person"],
    args: [0, 1],
    async run(api, [person]) {
      const query = { skills: "by-harness" } as const;
      const stored = person === undefined ? await request(api, setupRoutes.show, { query }) : await request(api, setupRoutes.person, { person, query });
      return { json: stored, text: storedText(stored) };
    },
  },
};
