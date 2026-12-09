/**
 * Each person's own config files, which `nexus setup sync` uploads, one file for each person in a directory only the
 * control plane's user reads, as their logins are kept, and beside it their bundle of plugins and skills, gzipped and
 * named by its ID. A sync takes the place of everything the person had stored. Only `frozen` hands content back, to
 * the control plane alone, which freezes it into that person's next pylons. Reads of a person's setup run beside each
 * other, and a put or a sync of theirs waits for them and runs alone. Archives are gzipped and gunzipped off the event
 * loop, so a bundle of several MiB never stalls the control plane.
 */
import { createHash } from "node:crypto";
import { access, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzip as gunzipCallback, gzip as gzipCallback } from "node:zlib";
import type { BundleId, NodeName, Person } from "../foundation/ids.ts";
import type { BundleRef, PromptPrefixes, SetupBundle, SetupKeyLeftOut, SetupStored, SetupSync, SetupUpload } from "../contract/setup.ts";
import type { ProbeClient } from "../protocol/client.ts";
import { isProbeError, ProbeHttpError } from "../protocol/http.ts";
import { canonicalBundle } from "../setup-bundle.ts";
import { compare } from "../util/compare.ts";
import { personJsonPath, readPersonJson, writeAtomic, writePersonJson } from "./person-files.ts";
import { Refusal } from "./refusal.ts";

/** What is kept of the person's bundle beside its archive: what they are shown, and the archive's size and sha256. */
type StoredBundle = BundleRef & { bytes: number; sha256: string };
/** A bundle stored before 0.100.0 lists Claude Code's skills as an array, and Codex's as `codexSkills`. */
type OldStoredBundle = Omit<StoredBundle, "skills"> & { skills: readonly string[]; codexSkills?: readonly string[] };
/** A person stored before bundles has no `bundle`; one stored before prefixes has no `promptPrefix`. */
type Stored = { files: Record<string, { content: string; changedAt: number }>; leftOut: SetupKeyLeftOut[]; bundle?: StoredBundle | OldStoredBundle | null; promptPrefix?: PromptPrefixes };
/** A person stored before 0.102.0 keeps Claude Code's prefix alone, as `claudePromptPrefix`. */
type OldStored = Omit<Stored, "promptPrefix"> & { claudePromptPrefix?: string | null };

/** The stored setup in this release's shape: an old prefix becomes Claude Code's, which the next sync stores so. */
function storedNow(stored: Stored | OldStored): Stored {
  if (!("claudePromptPrefix" in stored)) return stored as Stored;
  const { claudePromptPrefix, ...rest } = stored;
  return claudePromptPrefix == null ? rest : { ...rest, promptPrefix: { "claude-code": claudePromptPrefix } };
}

/** The stored bundle as a person is shown it, each harness's skills under its ID, whenever it was stored. */
function shownBundle({ sha256: _, ...bundle }: StoredBundle | OldStoredBundle): BundleRef & { bytes: number } {
  if (!Array.isArray(bundle.skills)) return bundle as BundleRef & { bytes: number };
  const { skills, codexSkills = [], ...ref } = bundle as Omit<OldStoredBundle, "sha256">;
  return { ...ref, skills: { ...skills.length > 0 ? { "claude-code": skills } : {}, ...codexSkills.length > 0 ? { codex: codexSkills } : {} } };
}

interface HeldBundle { bundle: SetupBundle; bytes: number; sha256: string }
/** The bundle a setup names, without its archive, which is read only when a node needs it put. */
export interface FrozenBundle { id: BundleId; sha256: string }
/** What a start freezes into a pylon's boot, read at one moment, so a sync meanwhile never splits the files from the bundle. */
export interface FrozenSetup { files: readonly SetupUpload[]; bundle: FrozenBundle | null; promptPrefix: PromptPrefixes | null }

export interface SetupStore {
  /** Paths, sizes and times, and what the bundle holds, never a file's content. */
  stored(person: Person): Promise<Omit<SetupStored, "person">>;
  /**
   * The person's stored first-prompt prefixes alone, or null when none are set. Cached per file state (modification
   * time, size, inode and mode) so an unchanged file is not read again.
   */
  promptPrefixes(person: Person): Promise<PromptPrefixes | null>;
  /** For a start alone, which freezes them into the pylon's boot. Files sorted by path. */
  frozen(person: Person): Promise<FrozenSetup>;
  /** The gzipped archive of the person's bundle `id`, or null once a sync has dropped it. */
  bundleArchive(person: Person, id: BundleId): Promise<Buffer | null>;
  /** The bundle `id` the person holds, or null when they hold none of that ID, whoever else does. */
  bundle(person: Person, id: BundleId): Promise<HeldBundle | null>;
  /** Keeps `bundle`, whose ID is `id`, under the person until a sync names another. Holding it already is a no-op. */
  putBundle(person: Person, bundle: SetupBundle, id: BundleId): Promise<{ bytes: number }>;
  /**
   * Takes the place of what the person had. A file whose content is unchanged keeps its time. Omitting
   * `promptPrefix` keeps the stored prefixes; an explicit `null` or `{}` clears them. Refused when its bundle is one the
   * person does not hold, and their other bundles go once it is written. A sync leaving no files, no bundle and no
   * prefix removes the person's file.
   */
  sync(person: Person, sync: Omit<SetupSync, "bundle"> & { bundle: StoredBundle | null }, now: number): Promise<void>;
}

/** Delivers an owner's stored setup bundle to a node's probe before a pylon boots or moves there. */
export interface BundleDelivery {
  /** Reads the bundle's archive and puts it on `node`. Refused when a sync has dropped the archive since the bundle was read. */
  putBundle(node: NodeName, owner: Person, bundle: FrozenBundle): Promise<void>;
  /** The bundle `id` when it is the one the owner's setup names now, or else null. */
  heldBundle(owner: Person, id: BundleId): Promise<FrozenBundle | null>;
}

export function bundleDelivery(options: {
  setups: Pick<SetupStore, "frozen" | "bundleArchive">;
  probes: ReadonlyMap<NodeName, Pick<ProbeClient, "putBundle">>;
}): BundleDelivery {
  const { setups, probes } = options;
  return {
    async putBundle(node, owner, { id, sha256 }) {
      const probe = probes.get(node);
      const what = `bundle ${id} of ${owner}, the plugins and skills their pylon boots with,`;
      if (probe === undefined) throw new Refusal("conflict", `${what} cannot be put on ${node}, which has no probe this control plane follows`);
      const archive = await setups.bundleArchive(owner, id);
      if (archive === null) throw new Refusal("conflict", `${what} is no longer kept by Nexus, as ${owner} synced another setup meanwhile. Start again, which takes the current setup`);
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
const gzip = promisify(gzipCallback);
const gunzip = promisify(gunzipCallback);
export const bundleNotHeld = (person: Person, id: BundleId) => new Refusal("conflict", `${person} holds no bundle ${id}, so the setup was not stored. Run nexus setup sync again`);

export function setupStore(dir: string): SetupStore {
  const bundlesOf = (person: Person) => join(dir, `${encodeURIComponent(person)}.bundles`);
  const archiveOf = (person: Person, id: BundleId) => join(bundlesOf(person), bundleFileName(id));
  const locks = keyedReadWriteLock<Person>();
  type PrefixOutcome = { ok: true; prefixes: PromptPrefixes | null } | { ok: false; error: Error };
  const prefixCache = new Map<Person, { stamp: string; load: Promise<PrefixOutcome> }>();

  const read = async (person: Person) => storedNow(await readPersonJson<Stored | OldStored>(personJsonPath(dir, person), "the setup", person, () => ({ files: {}, leftOut: [] })));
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
      const { files, leftOut, bundle, promptPrefix } = await read(person);
      const shown = bundle == null ? null : shownBundle(bundle);
      return {
        files: Object.entries(files).map(([path, { content, changedAt }]) => ({ path, bytes: bytes(content), changedAt })).sort((a, b) => compare(a.path, b.path)),
        leftOut,
        bundle: shown,
        ...promptPrefix == null ? {} : { promptPrefix },
      };
    },
    async promptPrefixes(person) {
      const file = personJsonPath(dir, person);
      let stamp: string;
      try {
        const info = await stat(file, { bigint: true });
        stamp = `${info.ino}:${info.mtimeNs}:${info.size}:${info.mode}`;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          prefixCache.delete(person);
          return null;
        }
        stamp = `stat:${code ?? "unknown"}`;
        const cached = prefixCache.get(person);
        if (cached !== undefined && cached.stamp === stamp) {
          const outcome = await cached.load;
          if (outcome.ok) return outcome.prefixes;
          throw outcome.error;
        }
        const error = new Error(`the setup of ${person} cannot be read: ${code ?? "unknown"}`);
        prefixCache.set(person, { stamp, load: Promise.resolve({ ok: false, error }) });
        throw error;
      }
      const cached = prefixCache.get(person);
      let load: Promise<PrefixOutcome>;
      if (cached !== undefined && cached.stamp === stamp) {
        load = cached.load;
      } else {
        // Share the in-flight read across concurrent callers seeing the same stamp so a malformed file fails with one Error.
        load = read(person).then(
          (stored): PrefixOutcome => ({ ok: true, prefixes: stored.promptPrefix ?? null }),
          (err): PrefixOutcome => ({ ok: false, error: err instanceof Error ? err : new Error(String(err)) }),
        );
        prefixCache.set(person, { stamp, load });
      }
      const outcome = await load;
      if (outcome.ok) return outcome.prefixes;
      throw outcome.error;
    },
    frozen: (person) => locks.read(person, async () => {
      const { files, bundle, promptPrefix } = await read(person);
      const sorted = Object.entries(files).map(([path, { content }]) => ({ path, content })).sort((a, b) => compare(a.path, b.path));
      const prefix = promptPrefix ?? null;
      if (bundle == null) return { files: sorted, bundle: null, promptPrefix: prefix };
      try {
        await access(archiveOf(person, bundle.id));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`the bundle ${bundle.id} of ${person} is stored without its archive`);
        throw err;
      }
      return { files: sorted, bundle: { id: bundle.id, sha256: bundle.sha256 }, promptPrefix: prefix };
    }),
    bundleArchive: (person, id) => locks.read(person, () => archive(person, id)),
    async bundle(person, id) {
      const held = await archive(person, id);
      return held === null ? null : { bundle: JSON.parse((await gunzip(held)).toString("utf8")) as SetupBundle, bytes: held.length, sha256: sha256Of(held) };
    },
    async putBundle(person, bundle, id) {
      // Compressed outside the lock, so the person's starts read their setup meanwhile. The same bundle compresses to the
      // same archive, so a put that finds it written meanwhile keeps the one there. Checked under the read lock, so a
      // sync dropping the archive is never seen halfway, which would answer for an archive about to go.
      const known = await locks.read(person, () => archive(person, id));
      if (known !== null) return { bytes: known.length };
      const gz = await gzip(JSON.stringify(canonicalBundle(bundle)));
      return locks.write(person, async () => {
        const held = await archive(person, id);
        if (held !== null) return { bytes: held.length };
        await mkdir(bundlesOf(person), { recursive: true, mode: 0o700 });
        await writeAtomic(archiveOf(person, id), gz);
        return { bytes: gz.length };
      });
    },
    sync: (person, { files, leftOut, bundle, promptPrefix }, now) => locks.write(person, async () => {
      if (bundle !== null && await archive(person, bundle.id) === null) throw bundleNotHeld(person, bundle.id);
      const prior = await read(person);
      const before = prior.files;
      const given = promptPrefix === undefined ? (prior.promptPrefix ?? null) : promptPrefix;
      const prefix = given === null || Object.keys(given).length === 0 ? null : given;
      const stored: Stored = {
        files: Object.fromEntries(files.map(({ path, content }) => [path, { content, changedAt: before[path]?.content === content ? before[path].changedAt : now }])),
        leftOut: [...leftOut],
        bundle,
        ...prefix === null ? {} : { promptPrefix: prefix },
      };
      await writePersonJson(dir, person, files.length === 0 && bundle === null && prefix === null ? null : `${JSON.stringify(stored)}\n`);
      prefixCache.delete(person);
      const kept = bundle === null ? null : bundleFileName(bundle.id);
      const names = await readdir(bundlesOf(person)).catch((err: NodeJS.ErrnoException) => err.code === "ENOENT" ? [] : Promise.reject(err));
      await Promise.all(names.filter((name) => name !== kept).map((name) => rm(join(bundlesOf(person), name), { force: true })));
      if (kept === null) await rm(bundlesOf(person), { recursive: true, force: true });
    }),
  };
}

/**
 * Per key, reads run beside each other and a write runs alone, each granted in the order it asked, so a write waits
 * only for the reads ahead of it and a read that asks after a waiting write waits for that write. An idle key is dropped.
 */
export function keyedReadWriteLock<K>() {
  interface Lock { readers: number; writing: boolean; waiting: { write: boolean; grant: () => void }[] }
  const locks = new Map<K, Lock>();
  const grant = (key: K, lock: Lock) => {
    while (!lock.writing && lock.waiting.length > 0) {
      const next = lock.waiting[0]!;
      if (next.write && lock.readers > 0) break;
      lock.waiting.shift();
      if (next.write) lock.writing = true;
      else lock.readers++;
      next.grant();
    }
    if (!lock.writing && lock.readers === 0 && lock.waiting.length === 0) locks.delete(key);
  };
  async function run<T>(key: K, write: boolean, work: () => Promise<T>): Promise<T> {
    let lock = locks.get(key);
    if (lock === undefined) locks.set(key, lock = { readers: 0, writing: false, waiting: [] });
    const { promise, resolve } = Promise.withResolvers<void>();
    lock.waiting.push({ write, grant: resolve });
    grant(key, lock);
    await promise;
    try {
      return await work();
    } finally {
      if (write) lock.writing = false;
      else lock.readers--;
      grant(key, lock);
    }
  }
  return {
    read: <T>(key: K, work: () => Promise<T>) => run(key, false, work),
    write: <T>(key: K, work: () => Promise<T>) => run(key, true, work),
  };
}
