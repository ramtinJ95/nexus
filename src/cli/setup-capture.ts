/**
 * The reader of `nexus setup sync`: the files setupFiles lists under one home, on macOS or Linux. It opens nothing else,
 * so no credentials file is read: ~/.claude/.credentials.json, which holds Claude Code's OAuth tokens on Linux (macOS
 * keeps them in the Keychain), ~/.codex/auth.json, which holds Codex's API key or ChatGPT tokens, and
 * ~/.codex/.credentials.json, where Codex keeps MCP servers' OAuth tokens when it has no keyring. A listed path that is a
 * link to one of those is refused by its real path, which is resolved without opening the file.
 */
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { maxSetupFileBytes, maxSetupFiles, setupFiles, type SetupUpload } from "../contract/setup.ts";

/** The names of the files that hold a token: those in ~/.claude and ~/.codex, and ~/.claude.json, which Claude Code keeps beside ~/.claude. */
export const credentialFiles: readonly string[] = [".credentials.json", "auth.json", ".claude.json"];

/** The calls the reader makes, which a test records. */
export interface SetupIo { readFile(path: string): Promise<Buffer>; readdir: typeof readdir; lstat: typeof lstat; stat: typeof stat; realpath: typeof realpath }
const fsIo: SetupIo = { readFile: (path) => readFile(path), readdir, lstat, stat, realpath };

export type SetupRead = { kind: "read"; files: readonly SetupUpload[] } | { kind: "refused"; problems: readonly string[] };

const missing = (err: unknown) => ["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "");

/** Reads every listed file that exists. Refuses, listing every problem, a file over the overlay's limit, one that is not text, and a link to a credentials file. */
export async function readSetup(home: string, io: SetupIo = fsIo): Promise<SetupRead> {
  const problems: string[] = [];
  const files: SetupUpload[] = [];

  async function readOne(path: string): Promise<void> {
    const full = join(home, path);
    let real: string;
    try {
      real = await io.realpath(full);
    } catch (err) {
      if (missing(err)) return;
      throw err;
    }
    if (credentialFiles.includes(basename(real))) return void problems.push(`~/${path} is a link to ${real}, a credentials file, which nexus setup sync never reads`);
    const facts = await io.stat(real);
    if (!facts.isFile()) return void problems.push(`~/${path} is not a file`);
    if (facts.size > maxSetupFileBytes) return void problems.push(`~/${path} is ${facts.size} bytes, over the ${maxSetupFileBytes}-byte limit of a file a pylon is given`);
    const bytes = await io.readFile(real);
    const content = bytes.toString("utf8");
    if (content.includes("\0") || !Buffer.from(content, "utf8").equals(bytes)) return void problems.push(`~/${path} is not UTF-8 text`);
    files.push({ path, content });
  }

  /** The .md files under a listed folder, links to files followed, links to folders not, at most four folders deep. */
  async function walk(folder: string, depth: number): Promise<void> {
    let entries: string[];
    try {
      entries = (await io.readdir(join(home, folder))).sort();
    } catch (err) {
      if (missing(err)) return;
      throw err;
    }
    for (const name of entries) {
      const path = `${folder}/${name}`;
      const kind = await io.lstat(join(home, path));
      if (kind.isDirectory() && depth < 4) await walk(path, depth + 1);
      else if (name.endsWith(".md") && (kind.isFile() || kind.isSymbolicLink())) await readOne(path);
    }
  }

  for (const file of setupFiles) {
    if ("folder" in file) await walk(file.path, 1);
    else await readOne(file.path);
  }
  if (files.length > maxSetupFiles) problems.push(`there are ${files.length} files to sync, over the ${maxSetupFiles} a pylon is given: ${files.map((f) => f.path).join(", ")}`);
  return problems.length > 0 ? { kind: "refused", problems } : { kind: "read", files: files.sort((a, b) => a.path < b.path ? -1 : 1) };
}
