/** It imports only route.ts at run time, so a browser can bundle it. */
import { route } from "./route.ts";

/**
 * The only list of what `nexus setup sync` reads, as paths under the engineer's home. A file is read only when it is on
 * this list, or is a `.md` file under a listed folder. Nothing else in ~/.claude or ~/.codex is opened, which keeps every
 * credentials file there unread.
 */
export const setupFiles = [
  { path: ".claude/CLAUDE.md", what: "Claude Code's memory for every project" },
  { path: ".claude/settings.json", what: "Claude Code's settings, less the keys setupLeftOut names" },
  { path: ".claude/rules", what: "Claude Code's rules, each .md file under the folder", folder: true },
  { path: ".codex/config.toml", what: "Codex's config" },
  { path: ".codex/AGENTS.md", what: "Codex's instructions for every project" },
] as const satisfies readonly { path: string; what: string; folder?: true }[];

/** The guest writes each file of an overlay up to 1 MiB, and the control plane reads a request body up to 1 MiB. */
export const maxSetupFileBytes = 1 << 20;
export const maxSetupBytes = 1 << 20;
/** The overlay a running pylon is sent holds at most 64 files, and Nexus's own take a few. */
export const maxSetupFiles = 32;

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
  enabledPlugins: "plugins are not synced yet, and the image's own stay enabled",
  extraKnownMarketplaces: "plugins are not synced yet, and the image's own stay enabled",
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
export interface SetupSync { files: readonly SetupUpload[]; leftOut: readonly SetupKeyLeftOut[] }
/** What is stored for a person, as every route answers it: no file's content. `changedAt` is when a sync last changed that file, in ms since the epoch. */
export interface SetupStored {
  person: string;
  files: readonly { path: string; bytes: number; changedAt: number }[];
  leftOut: readonly SetupKeyLeftOut[];
}

export const setupRoutes = {
  show: route<SetupStored>()("GET", "/v1/own/setup"),
  sync: route<SetupStored, SetupSync>()("PUT", "/v1/own/setup"),
  person: route<SetupStored>()("GET", "/v1/people/{person}/setup"),
} as const;
