/**
 * Crash-safe atomic file writes: writes to a mode-0600 temporary sibling, optionally fsyncs it, renames it into place,
 * and cleans up the partial file on failure.
 */
import { randomUUID } from "node:crypto";
import { open, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** Suffix for in-flight atomic writes, which backup skips when snapshotting per-person folders. */
export const partialSuffix = ".partial";

export interface AtomicWriteIo {
  writeFile: typeof writeFile;
  rename: typeof rename;
  sync(path: string): Promise<void>;
}

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export const defaultAtomicIo: AtomicWriteIo = { writeFile, rename, sync: syncPath };

export async function writeAtomic(path: string, data: string | Buffer, options: { io?: AtomicWriteIo; fsync?: boolean; syncDir?: boolean } = {}): Promise<void> {
  const io = options.io ?? defaultAtomicIo;
  const partial = `${path}.${randomUUID()}${partialSuffix}`;
  try {
    await io.writeFile(partial, data, { flag: "wx", mode: 0o600 });
    if (options.fsync === true) await io.sync(partial);
    await io.rename(partial, path);
  } finally {
    await rm(partial, { force: true });
  }
  if (options.syncDir === true) await io.sync(dirname(path));
}
