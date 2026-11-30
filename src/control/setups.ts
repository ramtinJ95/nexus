/**
 * Each person's own config files, which `nexus setup sync` uploads, one file for each person in a directory only the
 * control plane's user reads, as their logins are kept, and beside it their bundle of plugins and skills, gzipped and
 * named by its ID. A sync takes the place of everything the person had stored. Only `frozen` hands content back, to
 * the control plane alone, which freezes it into that person's next pylons.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { BundleId, Person } from "../ids.ts";
import type { BundleRef, SetupBundle, SetupKeyLeftOut, SetupStored, SetupSync, SetupUpload } from "../contract/setup.ts";
import { canonicalBundle } from "../setup-bundle.ts";
import { Refusal } from "./refusal.ts";

/** What is kept of the person's bundle beside its archive: what they are shown, and the archive's size and sha256. */
type StoredBundle = BundleRef & { bytes: number; sha256: string };
/** A person stored before bundles has no `bundle`. */
type Stored = { files: Record<string, { content: string; changedAt: number }>; leftOut: SetupKeyLeftOut[]; bundle?: StoredBundle | null };

/** A bundle the person holds, as its archive. */
export interface HeldBundle { bundle: SetupBundle; bytes: number; sha256: string }
/** What a start freezes into a pylon's boot, read at one moment, so a sync meanwhile never splits the files from the bundle. */
export interface FrozenSetup { files: readonly SetupUpload[]; bundle: { id: BundleId; sha256: string; archive: Buffer } | null }

export interface SetupStore {
  /** Paths, sizes and times, and what the bundle holds, never a file's content. */
  stored(person: Person): Promise<Omit<SetupStored, "person">>;
  /** For a start alone, which freezes them into the pylon's boot. Files sorted by path. */
  frozen(person: Person): Promise<FrozenSetup>;
  /** The bundle `id` the person holds, or null when they hold none of that ID, whoever else does. */
  bundle(person: Person, id: BundleId): Promise<HeldBundle | null>;
  /** Keeps `bundle`, whose ID is `id`, under the person until a sync names another. Holding it already is a no-op. */
  putBundle(person: Person, bundle: SetupBundle, id: BundleId): Promise<{ bytes: number }>;
  /**
   * Takes the place of what the person had. A file whose content is unchanged keeps its time. Refused when its bundle
   * is one the person does not hold, and their other bundles go once it is written. A sync of no files and no bundle
   * removes the person's file.
   */
  sync(person: Person, sync: Omit<SetupSync, "bundle"> & { bundle: StoredBundle | null }, now: number): Promise<void>;
}

const bytes = (content: string) => Buffer.byteLength(content, "utf8");
const sha256Of = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const notHeld = (person: Person, id: BundleId) => new Refusal("conflict", `${person} holds no bundle ${id}, so the setup was not stored. Run nexus setup sync again`);

export function setupStore(dir: string): SetupStore {
  const fileOf = (person: Person) => join(dir, `${encodeURIComponent(person)}.json`);
  const bundlesOf = (person: Person) => join(dir, `${encodeURIComponent(person)}.bundles`);
  const archiveOf = (person: Person, id: BundleId) => join(bundlesOf(person), `${id}.json.gz`);
  const writes = new Map<Person, Promise<unknown>>();
  /** One write or frozen read of a person's setup at a time, so a start never reads a bundle a sync is removing. */
  function queued<T>(person: Person, work: () => Promise<T>): Promise<T> {
    const next = (writes.get(person) ?? Promise.resolve()).catch(() => {}).then(work);
    writes.set(person, next);
    return next;
  }

  async function read(person: Person): Promise<Stored> {
    try {
      return JSON.parse(await readFile(fileOf(person), "utf8")) as Stored;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { files: {}, leftOut: [] };
      throw new Error(`the setup of ${person} cannot be read: ${(err as NodeJS.ErrnoException).code ?? "not JSON"}`);
    }
  }
  async function archive(person: Person, id: BundleId): Promise<Buffer | null> {
    try {
      return await readFile(archiveOf(person, id));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }
  async function atomically(path: string, data: string | Buffer): Promise<void> {
    const partial = `${path}.${randomUUID()}.partial`;
    try {
      await writeFile(partial, data, { flag: "wx", mode: 0o600 });
      await rename(partial, path);
    } finally {
      await rm(partial, { force: true });
    }
  }

  return {
    async stored(person) {
      const { files, leftOut, bundle } = await read(person);
      const shown = bundle == null ? null : (({ sha256: _, ...rest }) => rest)(bundle);
      return { files: Object.entries(files).map(([path, { content, changedAt }]) => ({ path, bytes: bytes(content), changedAt })).sort((a, b) => a.path < b.path ? -1 : 1), leftOut, bundle: shown };
    },
    frozen: (person) => queued(person, async () => {
      const { files, bundle } = await read(person);
      const sorted = Object.entries(files).map(([path, { content }]) => ({ path, content })).sort((a, b) => a.path < b.path ? -1 : 1);
      if (bundle == null) return { files: sorted, bundle: null };
      const held = await archive(person, bundle.id);
      if (held === null) throw new Error(`the bundle ${bundle.id} of ${person} is stored without its archive`);
      return { files: sorted, bundle: { id: bundle.id, sha256: bundle.sha256, archive: held } };
    }),
    async bundle(person, id) {
      const held = await archive(person, id);
      return held === null ? null : { bundle: JSON.parse(gunzipSync(held).toString("utf8")) as SetupBundle, bytes: held.length, sha256: sha256Of(held) };
    },
    putBundle: (person, bundle, id) => queued(person, async () => {
      const held = await archive(person, id);
      if (held !== null) return { bytes: held.length };
      await mkdir(bundlesOf(person), { recursive: true, mode: 0o700 });
      const gz = gzipSync(JSON.stringify(canonicalBundle(bundle)));
      await atomically(archiveOf(person, id), gz);
      return { bytes: gz.length };
    }),
    sync: (person, { files, leftOut, bundle }, now) => queued(person, async () => {
      if (bundle !== null && await archive(person, bundle.id) === null) throw notHeld(person, bundle.id);
      const before = (await read(person)).files;
      const stored: Stored = {
        files: Object.fromEntries(files.map(({ path, content }) => [path, { content, changedAt: before[path]?.content === content ? before[path].changedAt : now }])),
        leftOut: [...leftOut],
        bundle,
      };
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (files.length === 0 && bundle === null) await rm(fileOf(person), { force: true });
      else await atomically(fileOf(person), `${JSON.stringify(stored)}\n`);
      const kept = bundle === null ? null : `${bundle.id}.json.gz`;
      const names = await readdir(bundlesOf(person)).catch((err: NodeJS.ErrnoException) => err.code === "ENOENT" ? [] : Promise.reject(err));
      await Promise.all(names.filter((name) => name !== kept).map((name) => rm(join(bundlesOf(person), name), { force: true })));
      if (kept === null) await rm(bundlesOf(person), { recursive: true, force: true });
    }),
  };
}
