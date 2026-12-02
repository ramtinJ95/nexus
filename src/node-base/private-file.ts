/**
 * Private-file read and atomic file write helpers. Uses only Node builtins so deploy scripts can load it before npm ci.
 */
import { constants } from "node:fs";
import { chmod, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/**
 * Reads a regular file from a single open descriptor without following symlinks or blocking on FIFOs.
 * Refuses any file readable or writable by others (`o-rwx`).
 */
export async function readPrivateFile(path: string): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ELOOP") throw new Error(`${path} is not a regular file (refusing symlink)`);
    throw err;
  });
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error(`${path} is not a regular file`);
    if ((stat.mode & 0o007) !== 0) {
      throw new Error(`${path} has mode ${(stat.mode & 0o777).toString(8)}, so every user on this node can reach it. Run chmod o-rwx ${path}`);
    }
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

let saves = 0;

/**
 * Writes `content` to `path` atomically at exact `mode`, whatever the umask. `wx` creates the temp file afresh rather
 * than writing through a leftover file or symlink.
 */
export async function writeAtomicFile(path: string, content: string, { mode = 0o600, mkdir: parent = false }: { mode?: number; mkdir?: boolean } = {}): Promise<void> {
  if (parent) await mkdir(dirname(path), { recursive: true, mode: 0o755 });
  const temporary = `${path}.${process.pid}.${++saves}.tmp`;
  await rm(temporary, { force: true });
  try {
    await writeFile(temporary, content, { mode, flag: "wx" });
    await chmod(temporary, mode);
    await rename(temporary, path);
  } catch (err) {
    await rm(temporary, { force: true }).catch(() => {});
    throw err;
  }
}
