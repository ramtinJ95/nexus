/**
 * Each person's own config files, which `nexus setup sync` uploads, one file for each person in a directory only the
 * control plane's user reads, as their logins are kept, and beside it their bundle of plugins and skills, gzipped and
 * named by its ID. A sync takes the place of everything the person had stored. Only `frozen` hands content back, to
 * the control plane alone, which freezes it into that person's next pylons.
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { BundleId, NodeName, Person } from "../ids.ts";
import type { BundleRef, SetupBundle, SetupKeyLeftOut, SetupStored, SetupSync, SetupUpload } from "../contract/setup.ts";
import type { ProbeClient } from "../protocol/client.ts";
import { isProbeError, ProbeHttpError } from "../protocol/http.ts";
import { canonicalBundle } from "../setup-bundle.ts";
import { keyedSerialQueue } from "../single-flight.ts";
import { compare } from "../util/compare.ts";
import { personJsonPath, readPersonJson, writeAtomic, writePersonJson } from "./person-files.ts";
import { Refusal } from "./refusal.ts";

/** What is kept of the person's bundle beside its archive: what they are shown, and the archive's size and sha256. */
type StoredBundle = BundleRef & { bytes: number; sha256: string };
/** A person stored before bundles has no `bundle`. */
type Stored = { files: Record<string, { content: string; changedAt: number }>; leftOut: SetupKeyLeftOut[]; bundle?: StoredBundle | null };

interface HeldBundle { bundle: SetupBundle; bytes: number; sha256: string }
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

/** Delivers an owner's stored setup bundle to a node's probe before a pylon boots or moves there. */
export interface BundleDelivery {
  putBundle(node: NodeName, owner: Person, bundle: NonNullable<FrozenSetup["bundle"]>): Promise<void>;
  /** The bundle `id` with its archive when it is the one the owner's setup names now, or else null. */
  heldBundle(owner: Person, id: BundleId): Promise<NonNullable<FrozenSetup["bundle"]> | null>;
}

export function bundleDelivery(options: {
  setups: Pick<SetupStore, "frozen">;
  probes: ReadonlyMap<NodeName, Pick<ProbeClient, "putBundle">>;
}): BundleDelivery {
  const { setups, probes } = options;
  return {
    async putBundle(node, owner, { id, sha256, archive }) {
      const probe = probes.get(node);
      const what = `bundle ${id} of ${owner}, the plugins and skills their pylon boots with,`;
      if (probe === undefined) throw new Refusal("conflict", `${what} cannot be put on ${node}, which has no probe this control plane follows`);
      try {
        await probe.putBundle({ id, sha256, bytes: archive.length, builtAt: new Date().toISOString() }, archive);
      } catch (err) {
        if (err instanceof ProbeHttpError && err.status === 404) throw new Refusal("conflict", `${node}'s probe cannot take ${what} so it needs this release of Nexus on its probe`, "probe-too-old");
        if (isProbeError(err) && err.code === "unreachable") throw new Refusal("unavailable", `${what} could not be put on ${node}, whose probe did not answer: ${err.message}`, "probe-unreachable");
        throw new Refusal("conflict", `${what} could not be put on ${node}: ${(err as Error).message}`);
      }
    },
    async heldBundle(owner, id) {
      const { bundle } = await setups.frozen(owner);
      return bundle?.id === id ? bundle : null;
    },
  };
}

const bytes = (content: string) => Buffer.byteLength(content, "utf8");
const sha256Of = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const bundleFileName = (id: BundleId) => `${id}.json.gz`;
export const bundleNotHeld = (person: Person, id: BundleId) => new Refusal("conflict", `${person} holds no bundle ${id}, so the setup was not stored. Run nexus setup sync again`);

export function setupStore(dir: string): SetupStore {
  const bundlesOf = (person: Person) => join(dir, `${encodeURIComponent(person)}.bundles`);
  const archiveOf = (person: Person, id: BundleId) => join(bundlesOf(person), bundleFileName(id));
  const writes = keyedSerialQueue<Person>();
  const queued = <T>(person: Person, work: () => Promise<T>) => writes.run(person, work);

  const read = (person: Person) => readPersonJson<Stored>(personJsonPath(dir, person), "the setup", person, () => ({ files: {}, leftOut: [] }));
  async function archive(person: Person, id: BundleId): Promise<Buffer | null> {
    try {
      return await readFile(archiveOf(person, id));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  return {
    async stored(person) {
      const { files, leftOut, bundle } = await read(person);
      const shown = bundle == null ? null : (({ sha256: _, ...rest }) => rest)(bundle);
      return { files: Object.entries(files).map(([path, { content, changedAt }]) => ({ path, bytes: bytes(content), changedAt })).sort((a, b) => compare(a.path, b.path)), leftOut, bundle: shown };
    },
    frozen: (person) => queued(person, async () => {
      const { files, bundle } = await read(person);
      const sorted = Object.entries(files).map(([path, { content }]) => ({ path, content })).sort((a, b) => compare(a.path, b.path));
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
      await writeAtomic(archiveOf(person, id), gz);
      return { bytes: gz.length };
    }),
    sync: (person, { files, leftOut, bundle }, now) => queued(person, async () => {
      if (bundle !== null && await archive(person, bundle.id) === null) throw bundleNotHeld(person, bundle.id);
      const before = (await read(person)).files;
      const stored: Stored = {
        files: Object.fromEntries(files.map(({ path, content }) => [path, { content, changedAt: before[path]?.content === content ? before[path].changedAt : now }])),
        leftOut: [...leftOut],
        bundle,
      };
      await writePersonJson(dir, person, files.length === 0 && bundle === null ? null : `${JSON.stringify(stored)}\n`);
      const kept = bundle === null ? null : bundleFileName(bundle.id);
      const names = await readdir(bundlesOf(person)).catch((err: NodeJS.ErrnoException) => err.code === "ENOENT" ? [] : Promise.reject(err));
      await Promise.all(names.filter((name) => name !== kept).map((name) => rm(join(bundlesOf(person), name), { force: true })));
      if (kept === null) await rm(bundlesOf(person), { recursive: true, force: true });
    }),
  };
}
