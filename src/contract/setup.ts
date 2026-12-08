/** It imports only route.ts at run time, so a browser can bundle it. */
import { route, type QueryCodec } from "./route.ts";
import type { SessionHarness } from "../protocol/harnesses.ts";
import type { BundleId } from "../foundation/ids.ts";

/**
 * The harnesses whose skills a bundle carries, each a folder that holds a SKILL.md: the folders under the home
 * `nexus setup sync` reads them from, where the first that holds a name wins, and the folder a pylon puts them in.
 */
export const skillFolders = {
  "claude-code": { read: [".claude/skills"], pylon: ".claude/skills" },
  codex: { read: [".codex/skills", ".agents/skills"], pylon: ".agents/skills" },
} as const satisfies Partial<Record<SessionHarness, { read: readonly string[]; pylon: string }>>;
export type SkillHarness = keyof typeof skillFolders;
/** Each harness's skills by name, as a bundle lists them. */
export type BundleSkills = Readonly<Partial<Record<SkillHarness, readonly string[]>>>;

/** The guest writes each file of an overlay up to 1 MiB, and the control plane reads a request body up to 1 MiB. */
export const maxSetupFileBytes = 1 << 20;
export const maxSetupBytes = 1 << 20;
/** The overlay a running pylon is sent holds at most 64 files, and Nexus's own take a few. */
export const maxSetupFiles = 48;
/** Maximum length of a person's optional first-prompt prefix for a harness, such as `/work-mode`. */
export const maxPromptPrefixChars = 256;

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

/** One file as it is uploaded: its path under the home and its text, with each secret value already replaced by `${NAME}`. */
export interface SetupUpload { path: string; content: string }
/** A key the capture left out of a file, and why. Never its value. */
export interface SetupKeyLeftOut { path: string; key: string; why: string }
/** A person's first-prompt prefixes, by the ID of the harness whose workers' first prompts each goes in front of. */
export type PromptPrefixes = Readonly<Record<string, string>>;
/** The most harnesses a person keeps a first-prompt prefix for. */
export const maxPromptPrefixes = 16;
/** `bundle` names one the person put before the sync, or is null when they have no plugins or skills. Each of `promptPrefix`, when set, is placed in front of the first prompt of each worker of its harness unless it is a reviewer or already starts with it; omitting it keeps the stored prefixes, and `null` or `{}` clears them. */
export interface SetupSync { files: readonly SetupUpload[]; leftOut: readonly SetupKeyLeftOut[]; bundle: BundleRef | null; promptPrefix?: PromptPrefixes | null }
/**
 * What is stored for a person, as every route answers it: no file's content. `changedAt` is when a sync last changed
 * that file, in ms since the epoch. A bundle's `bytes` are its gzipped archive's. `promptPrefix` is omitted
 * when none is configured.
 */
export interface SetupStored {
  person: string;
  files: readonly { path: string; bytes: number; changedAt: number }[];
  leftOut: readonly SetupKeyLeftOut[];
  bundle: (BundleRef & { bytes: number }) | null;
  promptPrefix?: PromptPrefixes;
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
 * The Claude Code plugins and each harness's skills of an engineer's own machine, which `nexus setup sync` packs.
 * Canonical: plugins sorted by ID, each harness's skills sorted (a harness with none omitted), files sorted by path,
 * each at `plugins/<marketplace>/<name>/<path>` or `skills/<harness>/<name>/<path>`. A plugin's ID is
 * `<name>@<marketplace>`.
 */
export interface SetupBundle {
  plugins: readonly { id: string; version: string }[];
  skills: BundleSkills;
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
export interface BundleRef { id: BundleId; plugins: readonly BundlePlugin[]; skills: BundleSkills; leftOut: readonly BundleLeftOut[] }

/**
 * What a read of a setup sends to say it reads `skills` keyed by harness. The control plane refuses a read without it,
 * which a CLI before 0.100.0 sends, with what to run, since that CLI cannot read the answer.
 */
export interface SetupReadQuery { skills?: "by-harness" }
const setupReadQuery: QueryCodec<SetupReadQuery, { skills?: string }> = {
  encode: () => "?skills=by-harness",
  decode: (params) => params.has("skills") ? { skills: params.get("skills")! } : {},
};

export const setupRoutes = {
  show: route<SetupStored>()("GET", "/v1/own/setup", setupReadQuery),
  sync: route<SetupStored, SetupSync>()("PUT", "/v1/own/setup"),
  /** Its body is larger than any other route's, up to maxBundleBytes of text in JSON. */
  bundle: route<{ id: BundleId; bytes: number }, SetupBundle>()("PUT", "/v1/own/setup/bundle"),
  person: route<SetupStored>()("GET", "/v1/people/{person}/setup", setupReadQuery),
} as const;
