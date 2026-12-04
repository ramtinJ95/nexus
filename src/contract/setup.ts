/** It imports only route.ts at run time, so a browser can bundle it. */
import { route } from "./route.ts";
import type { BundleId } from "../ids.ts";

/**
 * The only list of what `nexus setup sync` reads, as paths under the engineer's home. A file is read only when it is on
 * this list, or is a `.md` file under a listed folder. Nothing else in ~/.claude or ~/.codex is opened, which keeps every
 * credentials file there unread.
 */
export const setupFiles = [
  { path: ".claude/CLAUDE.md", what: "Claude Code's memory for every project" },
  { path: ".claude/settings.json", what: "Claude Code's settings, less the keys setupLeftOut names" },
  { path: ".claude/rules", what: "Claude Code's rules, each .md file under the folder", folder: true },
  { path: ".claude/commands", what: "Claude Code's custom slash commands, each .md file under the folder", folder: true },
  { path: ".codex/config.toml", what: "Codex's config" },
  { path: ".codex/AGENTS.md", what: "Codex's instructions for every project" },
] as const satisfies readonly { path: string; what: string; folder?: true }[];

/** The guest writes each file of an overlay up to 1 MiB, and the control plane reads a request body up to 1 MiB. */
export const maxSetupFileBytes = 1 << 20;
export const maxSetupBytes = 1 << 20;
/** The overlay a running pylon is sent holds at most 64 files, and Nexus's own take a few. */
export const maxSetupFiles = 48;
/** Maximum length of a person's optional Claude Code first-prompt prefix, such as `/work-mode`. */
export const maxClaudePrefixChars = 256;

/**
 * The keys of a person's ~/.claude/settings.json that never reach a pylon, and why. The pylon keeps the image's value of
 * each, so Nexus's own hooks and the image's plugins stay.
 */
export const setupLeftOut: Readonly<Record<string, string>> = {
  hooks: "the scripts its hooks run are not synced, and a hook that fails can stop every tool call",
  disableAllHooks: "it would turn off Nexus's own hooks, which tell Nexus when a turn starts and ends",
  statusLine: "the script it runs is not synced",
  apiKeyHelper: "it runs a program for a credential, and a pylon signs in with its owner's own nexus login",
  awsAuthRefresh: "it runs a program for a credential, and a pylon signs in with its owner's own nexus login",
  awsCredentialExport: "it runs a program for a credential, and a pylon signs in with its owner's own nexus login",
  otelHeadersHelper: "it runs a program for a credential, and a pylon signs in with its owner's own nexus login",
  enabledPlugins: "the plugins come in the bundle nexus setup sync packs, which a pylon enables beside the image's own",
  extraKnownMarketplaces: "the plugins come in the bundle nexus setup sync packs, which a pylon enables beside the image's own",
};

/** Whether `path` is one `nexus setup sync` may upload: a listed file, or a .md file under a listed folder, with no `.` or `..` part. */
export function isSetupPath(path: string): boolean {
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === ".." || !/^[A-Za-z0-9._ -]+$/.test(part))) return false;
  return setupFiles.some((file) => "folder" in file ? path.startsWith(`${file.path}/`) && path.endsWith(".md") : path === file.path);
}

/** One file as it is uploaded: its path under the home and its text, with each secret value already replaced by `${NAME}`. */
export interface SetupUpload { path: string; content: string }
/** A key the capture left out of a file, and why. Never its value. */
export interface SetupKeyLeftOut { path: string; key: string; why: string }
/** `bundle` names one the person put before the sync, or is null when they have no plugins or skills. `claudePromptPrefix`, when set, is placed in front of each Claude Code worker's first prompt unless it is a reviewer or already starts with it; omitting it keeps the stored prefix and `null` clears it. */
export interface SetupSync { files: readonly SetupUpload[]; leftOut: readonly SetupKeyLeftOut[]; bundle: BundleRef | null; claudePromptPrefix?: string | null }
/**
 * What is stored for a person, as every route answers it: no file's content. `changedAt` is when a sync last changed
 * that file, in ms since the epoch. A bundle's `bytes` are its gzipped archive's. `claudePromptPrefix` is omitted
 * when none is configured.
 */
export interface SetupStored {
  person: string;
  files: readonly { path: string; bytes: number; changedAt: number }[];
  leftOut: readonly SetupKeyLeftOut[];
  bundle: (BundleRef & { bytes: number }) | null;
  claudePromptPrefix?: string;
}

/**
 * What a bundle carries at most: its files' text summed as UTF-8 bytes, and its files. One engineer's measured setup is
 * 6.3 MB in 640 files. A pylon's boot is handed the gzipped bundle in base64 parts beside its other boot files, and the
 * control plane reads the upload whole, so the limit keeps both a few tens of MiB at most.
 */
export const maxBundleBytes = 16 << 20;
export const maxBundleFiles = 4096;
/** The characters of a bundle's upload, its files' text in JSON, which escapes some characters. */
export const maxBundleBodyChars = 2 * maxBundleBytes;

export interface BundleFile { path: string; content: string; executable?: true }
/**
 * The Claude Code plugins and skills and Codex skills of an engineer's own machine, which `nexus setup sync` packs.
 * Canonical: plugins sorted by ID, skills and codexSkills sorted (codexSkills omitted when empty), files sorted by
 * path, each at `plugins/<marketplace>/<name>/<path>`, `skills/<name>/<path>`, or `codex-skills/<name>/<path>`.
 * A plugin's ID is `<name>@<marketplace>`.
 */
export interface SetupBundle {
  plugins: readonly { id: string; version: string }[];
  skills: readonly string[];
  codexSkills?: readonly string[];
  files: readonly BundleFile[];
}
/**
 * What the capture left out, and why: a plugin or skill a leave-out rule names, a skill turned off, or one file of a
 * plugin or skill (`what`) by its path inside it, such as one that is not text.
 */
export interface BundleLeftOut { what: string; why: string; path?: string }
/**
 * A bundled plugin as the person is shown it: `hooks` when it brings hooks of its own, which run in the pylon beside
 * Nexus's, and `needs` for the files left out of it that its own manifests name, so it may not work in a pylon.
 */
export interface BundlePlugin { id: string; version: string; hooks?: true; needs?: readonly string[] }
/** What a sync says of the bundle it uploaded, and what is stored of it: never a file's content. */
export interface BundleRef { id: BundleId; plugins: readonly BundlePlugin[]; skills: readonly string[]; codexSkills?: readonly string[]; leftOut: readonly BundleLeftOut[] }

export const setupRoutes = {
  show: route<SetupStored>()("GET", "/v1/own/setup"),
  sync: route<SetupStored, SetupSync>()("PUT", "/v1/own/setup"),
  /** Its body is larger than any other route's, up to maxBundleBytes of text in JSON. */
  bundle: route<{ id: BundleId; bytes: number }, SetupBundle>()("PUT", "/v1/own/setup/bundle"),
  person: route<SetupStored>()("GET", "/v1/people/{person}/setup"),
} as const;
