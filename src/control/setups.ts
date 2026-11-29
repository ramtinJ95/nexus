/**
 * Each person's own config files, which `nexus setup sync` uploads, one file for each person in a directory only the
 * control plane's user reads, as their logins are kept. A sync takes the place of everything the person had stored.
 * Only `files` hands a file's content back, to the control plane alone, which freezes it into that person's next pylons.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Person } from "../ids.ts";
import type { SetupKeyLeftOut, SetupStored, SetupSync, SetupUpload } from "../contract/setup.ts";

type Stored = { files: Record<string, { content: string; changedAt: number }>; leftOut: SetupKeyLeftOut[] };

export interface SetupStore {
  /** Paths, sizes and times, never a file's content. */
  stored(person: Person): Promise<Omit<SetupStored, "person">>;
  /** For a start alone, which freezes them into the pylon's boot. Sorted by path. */
  files(person: Person): Promise<readonly SetupUpload[]>;
  /** Takes the place of what the person had. A file whose content is unchanged keeps its time. A sync of no files removes the person's file. */
  sync(person: Person, sync: SetupSync, now: number): Promise<void>;
}

const bytes = (content: string) => Buffer.byteLength(content, "utf8");

export function setupStore(dir: string): SetupStore {
  const fileOf = (person: Person) => join(dir, `${encodeURIComponent(person)}.json`);
  const writes = new Map<Person, Promise<void>>();

  async function read(person: Person): Promise<Stored> {
    try {
      return JSON.parse(await readFile(fileOf(person), "utf8")) as Stored;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { files: {}, leftOut: [] };
      throw new Error(`the setup of ${person} cannot be read: ${(err as NodeJS.ErrnoException).code ?? "not JSON"}`);
    }
  }

  return {
    async stored(person) {
      const { files, leftOut } = await read(person);
      return { files: Object.entries(files).map(([path, { content, changedAt }]) => ({ path, bytes: bytes(content), changedAt })).sort((a, b) => a.path < b.path ? -1 : 1), leftOut };
    },
    async files(person) {
      const { files } = await read(person);
      return Object.entries(files).map(([path, { content }]) => ({ path, content })).sort((a, b) => a.path < b.path ? -1 : 1);
    },
    sync(person, { files, leftOut }, now) {
      const next = (writes.get(person) ?? Promise.resolve()).catch(() => {}).then(async () => {
        const before = (await read(person)).files;
        const stored: Stored = {
          files: Object.fromEntries(files.map(({ path, content }) => [path, { content, changedAt: before[path]?.content === content ? before[path].changedAt : now }])),
          leftOut: [...leftOut],
        };
        await mkdir(dir, { recursive: true, mode: 0o700 });
        if (files.length === 0) return void await rm(fileOf(person), { force: true });
        const partial = `${fileOf(person)}.${randomUUID()}.partial`;
        try {
          await writeFile(partial, `${JSON.stringify(stored)}\n`, { flag: "wx", mode: 0o600 });
          await rename(partial, fileOf(person));
        } finally {
          await rm(partial, { force: true });
        }
      });
      writes.set(person, next);
      return next;
    },
  };
}
