/**
 * Shared per-person atomic JSON file storage primitives used by LoginStore, SetupStore, and Backup.
 */
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Person } from "../foundation/ids.ts";
import { personFileName } from "../node-base/people-layout.ts";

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

export const personJsonPath = (dir: string, person: Person) => join(dir, personFileName(person));

export async function readPersonJson<T>(file: string, what: string, person: Person, fallback: () => T): Promise<T> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return fallback();
    throw new Error(`${what} of ${person} cannot be read: ${(err as NodeJS.ErrnoException).code ?? "not JSON"}`);
  }
}

export async function writeAtomic(path: string, data: string | Buffer, options: { io?: AtomicWriteIo; fsync?: boolean } = {}): Promise<void> {
  const io = options.io ?? defaultAtomicIo;
  const partial = `${path}.${randomUUID()}${partialSuffix}`;
  try {
    await io.writeFile(partial, data, { flag: "wx", mode: 0o600 });
    if (options.fsync === true) await io.sync(partial);
    await io.rename(partial, path);
  } finally {
    await rm(partial, { force: true });
  }
}

export async function writePersonJson(dir: string, person: Person, data: string | null, options: { io?: AtomicWriteIo; fsync?: boolean } = {}): Promise<void> {
  const io = options.io ?? defaultAtomicIo;
  const file = personJsonPath(dir, person);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (data === null) {
    await rm(file, { force: true });
    if (options.fsync === true) await io.sync(dir);
    return;
  }
  await writeAtomic(file, data, options);
  if (options.fsync === true) await io.sync(dir);
}
