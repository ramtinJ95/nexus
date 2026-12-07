/**
 * The base pylon image's recipe. The control plane reads images/pylon/ with loadImageRecipe and sends the recipe
 * inline in a build-image job, which buildImage in build.ts runs.
 */
import { lstat, readFile, stat } from "node:fs/promises";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { agentSetupManifest, parseAgentSetup } from "../../images/pylon/agent-setup/manifest.ts";
import { compare } from "../util/compare.ts";
import { z } from "zod";
import { buildPinsSchema, type BuildPins, type ImagePins, type ImageRecipe } from "../protocol/images.ts";
import type { ClaudeModelPolicy } from "../protocol/models.ts";
import { withBuiltIns, type HarnessDefinition, type HarnessDefinitions } from "../protocol/harnesses.ts";
import { shellQuote } from "../shell.ts";

export const pylonRecipeDir = fileURLToPath(new URL("../../images/pylon/", import.meta.url));

/**
 * The files under images/pylon that make the image, so that a file joins it only when it is named here. The rest
 * are build.sh, which only runs a build, and pins.json, which becomes ImageRecipe.pins.
 */
export const recipePaths = [
  "Dockerfile",
  "agent-setup/install.ts",
  "agent-setup/manifest.json",
  "agent-setup/manifest.ts",
  "checkout-files.py",
  "claude-managed-settings.json",
  "dotfiles/README.md",
  "gondolin.json",
  "nexus",
  "nexus-acp-bridge.mjs",
  "nexus-ask.ts",
  "nexus-claude-hook",
  "nexus-claude-hook.mjs",
  "nexus-contract.ts",
  "nexus-heartbeat.ts",
  "nexus-kvm",
  "nexus-outbox.ts",
  "nexus-pi-acp.mjs",
  "nexus-turn.ts",
  "rootfs-init.sh",
  "rootfs-init-extra.sh",
];

/** Claude Code's managed settings in the recipe, which the image installs as claudeManagedSettings. */
export const managedSettingsPath = "claude-managed-settings.json";

export interface LoadImageRecipeOptions {
  /** Replaces agent-setup/manifest.json in the recipe with this file outside the repository. */
  agentSetupFile?: string | undefined;
  /** Replaces managedSettingsPath in the recipe with this content, which control.json's claudeManagedSettingsFile held. */
  claudeManagedSettings?: string | undefined;
  /** Replaces these pins of pins.json. */
  imagePins?: ImagePins | undefined;
  /** control.json's harness definitions, which the image installs beside the built-ins. */
  harnesses?: HarnessDefinitions | undefined;
}

/** External agent-setup manifest could not be read or failed validation. */
export class AgentSetupFileError extends Error {
  readonly file: string;
  constructor(file: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AgentSetupFileError";
    this.file = file;
  }
}

/** Reads and validates an external agent-setup manifest, naming the file in every failure. */
async function readAgentSetupFile(file: string): Promise<string> {
  let facts;
  try {
    facts = await stat(file);
  } catch (err) {
    throw new AgentSetupFileError(file, `agent setup manifest ${file}: ${(err as Error).message}`, { cause: err });
  }
  if (!facts.isFile()) throw new AgentSetupFileError(file, `agent setup manifest ${file} is not a regular file`);
  let content: string;
  try {
    content = await readFile(file, "utf8");
  } catch (err) {
    throw new AgentSetupFileError(file, `agent setup manifest ${file}: ${(err as Error).message}`, { cause: err });
  }
  try {
    parseAgentSetup(content);
  } catch (err) {
    throw new AgentSetupFileError(file, `invalid agent setup manifest ${file}: ${(err as Error).message}`, { cause: err });
  }
  return content;
}

const managedSettingsSchema = z.looseObject({ deniedModels: z.array(z.string().min(1)).optional() });

/**
 * The Claude Code managed settings the install's images hold, read once as the control plane starts: control.json's
 * claudeManagedSettingsFile, or else the repository's. Image builds install its content, and a start refuses a Claude
 * worker's model by its deniedModels.
 */
export async function readClaudeManagedSettings(file: string = join(pylonRecipeDir, managedSettingsPath)): Promise<{ content: string; policy: ClaudeModelPolicy }> {
  const content = await readFile(file, "utf8");
  let parsed;
  try {
    parsed = managedSettingsSchema.safeParse(JSON.parse(content));
  } catch (err) {
    throw new Error(`Claude Code managed settings ${file} is not JSON: ${(err as Error).message}`);
  }
  if (!parsed.success) throw new Error(`invalid Claude Code managed settings ${file}:\n${z.prettifyError(parsed.error)}`);
  return { content, policy: { file, deniedModels: parsed.data.deniedModels ?? [] } };
}

/** The recipe file that the Dockerfile's harness step runs, which loadImageRecipe renders rather than reads. */
export const harnessInstallFile = "harness-install.sh";

/**
 * The script that installs, as root, every npm and archive entry of `definitions` at `pins`. It checks each digest
 * before it installs anything, then installs every npm package in one `npm install --global`. A `recipe` entry is a
 * hand-written Dockerfile step, and `none` needs nothing.
 */
export function harnessInstallScript(definitions: Readonly<Record<string, HarnessDefinition>>, pins: BuildPins): string {
  const fetches: string[] = [];
  const packages: string[] = [];
  const unpacks: string[] = [];
  const download = (url: string, sha256: string, file: string) =>
    fetches.push(`curl -fsSLo ${shellQuote(file)} ${shellQuote(url)}`, `echo ${shellQuote(`${sha256}  ${file}`)} | sha256sum -c -`);
  for (const [id, { install }] of Object.entries(definitions)) {
    if (install.kind === "npm" && "pin" in install) {
      packages.push(shellQuote(`${install.package}@${pins[install.pin]}`));
    } else if (install.kind === "npm") {
      const file = `${id}.tgz`;
      download(`https://registry.npmjs.org/${install.package}/-/${posix.basename(install.package)}-${install.version}.tgz`, install.sha256, file);
      packages.push(shellQuote(`./${file}`));
    } else if (install.kind === "archive") {
      const file = `${id}.archive`;
      const dir = `/opt/nexus/harnesses/${id}`;
      download(install.url, install.sha256, file);
      unpacks.push(
        `mkdir -p ${shellQuote(dir)}`,
        `tar -xf ${shellQuote(file)} -C ${shellQuote(dir)} --no-same-owner`,
        `ln -s ${shellQuote(posix.join(dir, install.bin))} ${shellQuote(posix.join("/usr/local/bin", posix.basename(install.bin)))}`,
      );
    }
  }
  return [
    "#!/bin/sh",
    "# Rendered by loadImageRecipe (src/image/recipe.ts) from the install entries in src/protocol/harnesses.ts.",
    "set -eu",
    'work=$(mktemp -d)',
    'cd "$work"',
    ...fetches,
    ...(packages.length > 0 ? [`npm install --global ${packages.join(" ")}`] : []),
    ...unpacks,
    "cd /",
    'rm -r "$work"',
    "",
  ].join("\n");
}

/** pins.json as this release ships it. */
export async function releasePins(dir: string = pylonRecipeDir): Promise<BuildPins> {
  return buildPinsSchema.parse(JSON.parse(await readFile(join(dir, "pins.json"), "utf8")));
}

/**
 * `paths` under `dir` sorted by path, each executable when its owner may execute it, as git checks it out, and pins.json
 * parsed with `imagePins` over it. The install script of the built-in definitions and `harnesses` joins the files, rendered with those pins.
 */
export async function loadImageRecipe(
  dir: string = pylonRecipeDir,
  paths: readonly string[] = recipePaths,
  options: LoadImageRecipeOptions = {},
): Promise<ImageRecipe & { pins: BuildPins }> {
  const { agentSetupFile, claudeManagedSettings, imagePins, harnesses } = options;
  if (agentSetupFile !== undefined && !paths.includes(agentSetupManifest)) {
    throw new Error(`agent setup manifest ${agentSetupFile} cannot replace ${agentSetupManifest}: recipe paths omit it`);
  }
  const files: ImageRecipe["files"][number][] = [];
  for (const path of paths) {
    if (agentSetupFile !== undefined && path === agentSetupManifest) {
      files.push({ path, mode: 0o644, content: await readAgentSetupFile(agentSetupFile) });
      continue;
    }
    if (claudeManagedSettings !== undefined && path === managedSettingsPath) {
      files.push({ path, mode: 0o644, content: claudeManagedSettings });
      continue;
    }
    const from = join(dir, path);
    if (!(await lstat(from)).isFile()) throw new Error(`${path} in ${dir} is not a regular file`);
    files.push({ path, mode: ((await stat(from)).mode & 0o100) === 0 ? 0o644 : 0o755, content: await readFile(from, "utf8") });
  }
  const pins = buildPinsSchema.parse({ ...JSON.parse(await readFile(join(dir, "pins.json"), "utf8")), ...imagePins });
  files.push({ path: harnessInstallFile, mode: 0o644, content: harnessInstallScript(withBuiltIns(harnesses), pins) });
  files.sort((a, b) => compare(a.path, b.path));
  return { files, pins };
}
