/**
 * Shared per-person atomic JSON file storage primitives used by LoginStore, SetupStore, and Backup.
 */
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Person } from "../foundation/ids.ts";
import { defaultAtomicIo, partialSuffix, writeAtomic, type AtomicWriteIo } from "../foundation/atomic-write.ts";
import { personFileName } from "../node-base/people-layout.ts";

export { defaultAtomicIo, partialSuffix, writeAtomic, type AtomicWriteIo };

export const personJsonPath = (dir: string, person: Person) => join(dir, personFileName(person));

export async function readPersonJson<T>(file: string, what: string, person: Person, fallback: () => T): Promise<T> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return fallback();
    throw new Error(`${what} of ${person} cannot be read: ${(err as NodeJS.ErrnoException).code ?? "not JSON"}`);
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
