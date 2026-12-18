/**
 * The control plane's backup, which nexus-backup.timer runs as root on the control plane's machine every
 * backupEveryMs, and the restore and check beside it. Each backup is one directory under /var/backups/nexus, named for
 * its UTC time, and is complete only once its manifest exists, which is written last.
 *
 *   sudo node src/control/backup.ts backup [config.json]
 *   sudo node src/control/backup.ts check
 *   sudo node src/control/backup.ts restore <backup> [<file>]
 */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, type Stats } from "node:fs";
import { chmod, link, lstat, mkdir, open, readdir, readFile, rename, rm, rmdir, stat, unlink, writeFile, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { z } from "zod";
import { readConfig, type ControlPlaneConfig } from "./config.ts";
import { backupEveryMs, writeBackupStatus, type BackupStatus } from "./backup-status.ts";
import { backupStatusFile, configFiles, etc, unitNames } from "../node-base/node-layout.ts";
import { personFolders, personSetups, personStore } from "../node-base/people-layout.ts";
import { partialSuffix } from "./person-files.ts";

const exec = promisify(execFile);

export const backupRoot = "/var/backups/nexus";
/** A week of backups. */
export const kept = 7 * 24 * 60 * 60_000 / backupEveryMs;
const manifestFile = "manifest.json";
const backupName = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z$/;
/** Restore refuses while any of these runs. The deployer can restart the control plane, and a backup can prune the one restored. */
const stoppedUnits = [unitNames.control, unitNames.deployer, unitNames.deployerTimer, unitNames.deployerPath, unitNames.backup, unitNames.backupTimer] as const;

type Kind = "sqlite" | "file";
/** One thing a backup copies: `name` is its path inside the backup, `path` where it lives. */
export interface Source { name: string; path: string; kind: Kind }

const entrySchema = z.strictObject({
  name: z.string().min(1),
  path: z.string().min(1),
  kind: z.enum(["sqlite", "file"]),
  size: z.int().min(0),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  mode: z.int().min(0),
  uid: z.int().min(0),
  gid: z.int().min(0),
});
const folderNames = [personFolders.people, personFolders.setups] as const;
const folderSchema = z.strictObject({
  name: z.enum(folderNames),
  path: z.string().min(1),
  /** The folder's mode and owner, which its subfolders take too, or null when the install had no such folder. */
  dir: z.strictObject({ mode: z.int().min(0), uid: z.int().min(0), gid: z.int().min(0) }).nullable(),
});
/** `folders` is absent from a backup taken before backups held them, which a restore cannot tell from an empty folder. */
const manifestSchema = z.strictObject({ createdAt: z.iso.datetime(), entries: z.array(entrySchema).min(1), folders: z.array(folderSchema).optional() });
export type Manifest = z.infer<typeof manifestSchema>;
type Entry = Manifest["entries"][number];
type Folder = z.infer<typeof folderSchema>;

export type Verdict = { ok: true; manifest: Manifest } | { ok: false; reason: string };
export type BackupCheck =
  | { verified: true; name: string; createdAt: string; ageMs: number }
  | { verified: false; name?: string; createdAt?: string; ageMs?: number; reason: string };

/** What a backup copies, from the config: the registry, the harness's storage and credentials, and every file under etc. */
export async function sources(config: ControlPlaneConfig, etc: string): Promise<Source[]> {
  const files = (await readdir(etc, { recursive: true, withFileTypes: true }))
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  const githubFile = config.github === undefined ? undefined : "tokenFile" in config.github ? { name: "github-token", path: config.github.tokenFile } : { name: "github-app-key", path: config.github.privateKeyFile };
  const probeKeyFile = config.probeKeyFile === undefined ? undefined : { name: "control-probe-key", path: config.probeKeyFile };
  return [
    { name: "registry.db", path: config.db, kind: "sqlite" },
    { name: "harness.sqlite", path: config.harness.storage, kind: "sqlite" },
    { name: "harness-credentials.json", path: config.harness.credentials, kind: "file" },
    ...githubFile !== undefined && relative(etc, githubFile.path).startsWith("..") ? [{ name: githubFile.name, path: githubFile.path, kind: "file" as const }] : [],
    ...probeKeyFile !== undefined && relative(etc, probeKeyFile.path).startsWith("..") ? [{ name: probeKeyFile.name, path: probeKeyFile.path, kind: "file" as const }] : [],
    ...files.map((path) => ({ name: join("etc", relative(etc, path)), path, kind: "file" as const })),
  ];
}

const folders = (credentials: string): { name: Folder["name"]; path: string }[] => [
  { name: personFolders.people, path: personStore(credentials) },
  { name: personFolders.setups, path: personSetups(credentials) },
];

/** Streamed, since a database grows past the 2 GiB that readFile refuses. */
async function sha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * Opens a source as the regular file it is, never a link, and states it from the open file. A service user owns most
 * sources, so a link it swaps in after a check by path would land a file only root may read in the backup. O_NONBLOCK
 * keeps a FIFO swapped in from holding the open.
 */
async function openSource(path: string, at = path): Promise<{ file: FileHandle; facts: Stats }> {
  const file = await open(at, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((err: NodeJS.ErrnoException) => {
    const message = err.code === "ENOENT" ? `${path} is missing` : err.code === "ELOOP" ? `${path} is not a regular file` : `${path} does not open: ${err.message}`;
    throw Object.assign(new Error(message), { code: err.code });
  });
  try {
    const facts = await file.stat();
    if (!facts.isFile()) throw new Error(`${path} is not a regular file`);
    return { file, facts };
  } catch (err) {
    await file.close();
    throw err;
  }
}

/** Whether a descriptor other than `own` holds the file `facts` states, as SQLite's does once it has opened that file by its path. */
export async function heldElsewhere(own: number, facts: Stats): Promise<boolean> {
  for (const fd of await readdir("/dev/fd")) {
    if (Number(fd) === own) continue;
    const held = await stat(join("/dev/fd", fd)).catch(() => undefined);
    if (held !== undefined && held.dev === facts.dev && held.ino === facts.ino) return true;
  }
  return false;
}

const quoted = (path: string) => `'${path.replaceAll("'", "''")}'`;

function integrity(path: string): string | undefined {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
    return rows.length === 1 && rows[0]!.integrity_check === "ok" ? undefined : rows.map((r) => r.integrity_check).join("; ");
  } finally {
    db.close();
  }
}

/** Names the time as a backup directory, such as 2026-10-31T03-00-00Z. */
export const nameOf = (time: Date) => time.toISOString().replace(/\.\d+Z$/, "Z").replaceAll(":", "-");

/** Writes one backup under `root` and returns its directory. Only once it verifies are all but the newest `keep` removed. */
export async function backup(options: { config: ControlPlaneConfig; root: string; etc: string; now: Date; keep: number }): Promise<string> {
  const { root, keep } = options;
  await mkdir(root, { recursive: true, mode: 0o700 });
  await ownRoot(root);
  await chmod(root, 0o700);
  const dir = join(root, nameOf(options.now));
  await mkdir(dir, { mode: 0o700 });
  try {
    const entries: Entry[] = [];
    for (const source of await sources(options.config, options.etc)) entries.push((await copySource(dir, source)).entry);
    const copied: Folder[] = [];
    for (const folder of folders(options.config.harness.credentials)) {
      const { record, entries: held } = await copyFolder(dir, folder);
      copied.push(record);
      entries.push(...held);
    }
    const manifest: Manifest = { createdAt: options.now.toISOString(), entries, folders: copied };
    const partial = join(dir, `.${manifestFile}.${randomUUID()}`);
    await writeFile(partial, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    await rename(partial, join(dir, manifestFile));
    const verdict = await verify(dir);
    if (!verdict.ok) throw new Error(`the new backup does not verify: ${verdict.reason}`);
  } catch (err) {
    await rm(dir, { recursive: true, force: true });
    throw err;
  }
  const complete = await completeBackups(root);
  const keeping = new Set(complete.slice(0, keep));
  for (const name of await backupNames(root)) {
    if (!keeping.has(name)) await rm(join(root, name), { recursive: true, force: true });
  }
  return dir;
}

async function copySource(dir: string, source: Source, at = source.path): Promise<{ entry: Entry; facts: Stats }> {
  const { file, facts } = await openSource(source.path, at);
  const copy = join(dir, source.name);
  try {
    await mkdir(dirname(copy), { recursive: true, mode: 0o700 });
    if (source.kind === "sqlite") {
      // A read-only connection reads one snapshot through the live WAL, which a copy of the file would miss. On a stopped
      // database it leaves a -wal and -shm behind, which SQLite, run as root, gives the database's owner.
      const db = new DatabaseSync(source.path, { readOnly: true });
      try {
        // SQLite opens by path and follows a link, so it must hold the file that was opened without one.
        if (!await heldElsewhere(file.fd, facts)) throw new Error(`${source.path} changed as it was opened, so it is not copied`);
        db.exec(`VACUUM INTO ${quoted(copy)}`);
      } finally {
        db.close();
      }
      const broken = integrity(copy);
      if (broken !== undefined) throw new Error(`the copy of ${source.path} fails integrity_check: ${broken}`);
    } else {
      await writeFile(copy, file.createReadStream({ autoClose: false }), { flag: "wx", mode: 0o600 });
    }
  } finally {
    await file.close();
  }
  await chmod(copy, 0o600);
  return { entry: { ...source, size: (await stat(copy)).size, sha256: await sha256(copy), mode: facts.mode & 0o7777, uid: facts.uid, gid: facts.gid }, facts };
}

class Changed extends Error {}
const tries = 3;
const identity = (facts: Stats) => `${facts.dev}:${facts.ino}:${facts.ctimeMs}:${facts.size}`;
const missing = (err: NodeJS.ErrnoException) => err.code === "ENOENT" ? null : Promise.reject(err);
const directory = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
/** A path that reaches into the directory `held` holds, wherever it has been renamed to since. */
const within = (held: FileHandle, rel = "") => join(`/proc/self/fd/${held.fd}`, rel);

/**
 * Visits each file under the folder at `path`, by its path relative to the folder and a path that reaches it through
 * the open directory above it, and returns the folder's facts, or null when it is missing. It opens each directory
 * without following a link and reads only through it, so a link swapped in for a directory is never followed. A store
 * writes `<file>.<uuid>.partial` and renames it over the file, so a `.partial` is a write in progress and never a
 * stored state, and is left out.
 */
async function walkFolder(path: string, visit: (rel: string, at: string) => Promise<void>): Promise<Stats | null> {
  const top = await open(path, directory).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err.code === "ELOOP" || err.code === "ENOTDIR" ? new Error(`${path} is not a directory`) : err;
  });
  if (top === null) return null;
  const walk = async (held: FileHandle, rel: string) => {
    const found = (await readdir(within(held), { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : 1);
    for (const entry of found) {
      const name = join(rel, entry.name);
      if (!entry.isDirectory()) {
        if (!entry.name.endsWith(partialSuffix)) await visit(name, within(held, entry.name));
        continue;
      }
      const sub = await open(within(held, entry.name), directory).catch((err: NodeJS.ErrnoException) => {
        // Gone or swapped for a link since the listing. The next copy lists a link as a file and refuses it.
        throw ["ENOENT", "ENOTDIR", "ELOOP"].includes(err.code!) ? new Changed() : err;
      });
      try {
        await walk(sub, name);
      } finally {
        await sub.close();
      }
    }
  };
  try {
    await walk(top, "");
    return await top.stat();
  } finally {
    await top.close();
  }
}

/**
 * Copies every file under a folder, as it copies any other source, so a link or a FIFO is refused. The control plane
 * writes these while the backup runs, but only by renaming a whole new file over the old one, so each copy is one whole
 * version. The folder is walked again after the copy, and when any file was replaced, added or removed meanwhile, the
 * copy starts again. When nothing was, every copied version stood together between the two walks, so a person's setup
 * never names a bundle the backup does not hold.
 */
async function copyFolder(dir: string, folder: { name: Folder["name"]; path: string }): Promise<{ record: Folder; entries: Entry[] }> {
  for (let attempt = 1; ; attempt++) {
    try {
      const copied = new Map<string, string>();
      const entries: Entry[] = [];
      const facts = await walkFolder(folder.path, async (rel, at) => {
        const source: Source = { name: join(folder.name, rel), path: join(folder.path, rel), kind: "file" };
        const { entry, facts } = await copySource(dir, source, at).catch((err: NodeJS.ErrnoException) => {
          throw err.code === "ENOENT" ? new Changed() : err;
        });
        copied.set(rel, identity(facts));
        entries.push(entry);
      });
      const after = new Map<string, string>();
      const again = await walkFolder(folder.path, async (rel, at) => {
        const facts = await lstat(at).catch(missing);
        if (facts !== null) after.set(rel, identity(facts));
      });
      const same = (facts === null ? again === null : again !== null && identity(facts) === identity(again))
        && copied.size === after.size && [...copied].every(([rel, version]) => after.get(rel) === version);
      if (!same) throw new Changed();
      return { record: { ...folder, dir: facts === null ? null : { mode: facts.mode & 0o7777, uid: facts.uid, gid: facts.gid } }, entries };
    } catch (err) {
      if (!(err instanceof Changed)) throw err;
      await rm(join(dir, folder.name), { recursive: true, force: true });
      if (attempt === tries) throw new Error(`${folder.path} changed during each of ${tries} copies, so it is not backed up`);
    }
  }
}

/** Refuses a root that is a link or another user's, who could swap a backup's directory while credentials are written to it. */
async function ownRoot(root: string) {
  const facts = await lstat(root);
  if (!facts.isDirectory() || facts.uid !== process.getuid!()) throw new Error(`${root} is a link, not a directory, or not this user's, so nothing is written to or read from it`);
}

/** Every directory under `root` named as a backup, newest first. */
async function backupNames(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return [];
    throw err;
  });
  return entries.filter((e) => e.isDirectory() && backupName.test(e.name)).map((e) => e.name).sort().reverse();
}

async function completeBackups(root: string): Promise<string[]> {
  const names: string[] = [];
  for (const name of await backupNames(root)) {
    if (await lstat(join(root, name, manifestFile)).then((s) => s.isFile(), () => false)) names.push(name);
  }
  return names;
}

/** Whether the backup in `dir` is whole: its manifest, every file's size and SHA-256, and each database's integrity. */
export async function verify(dir: string): Promise<Verdict> {
  let manifest: Manifest;
  try {
    manifest = manifestSchema.parse(JSON.parse(await readFile(join(dir, manifestFile), "utf8")));
  } catch (err) {
    return { ok: false, reason: `${join(dir, manifestFile)}: ${(err as Error).message}` };
  }
  const named = new Set(manifest.entries.map((e) => e.name));
  const present = (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((e) => !e.isDirectory())
    .map((e) => relative(dir, join(e.parentPath, e.name)));
  const unnamed = present.filter((name) => name !== manifestFile && !named.has(name));
  if (unnamed.length > 0) return { ok: false, reason: `the manifest does not name ${unnamed.join(", ")}` };
  for (const folder of manifest.folders ?? []) {
    for (const entry of manifest.entries.filter((e) => e.name.startsWith(`${folder.name}/`))) {
      const rel = entry.name.slice(folder.name.length + 1);
      if (rel.split("/").includes("..") || entry.path !== join(folder.path, rel)) return { ok: false, reason: `${entry.name} is not under ${folder.path}` };
      if (folder.dir === null) return { ok: false, reason: `${entry.name} is in ${folder.path}, which the manifest says was missing` };
    }
  }
  for (const entry of manifest.entries) {
    const copy = join(dir, entry.name);
    const facts = await lstat(copy).catch(() => undefined);
    if (facts === undefined || !facts.isFile()) return { ok: false, reason: `${entry.name} is missing` };
    if (facts.size !== entry.size) return { ok: false, reason: `${entry.name} is ${facts.size} bytes, not the ${entry.size} the manifest says` };
    if (await sha256(copy) !== entry.sha256) return { ok: false, reason: `${entry.name} does not match its SHA-256` };
    if (entry.kind === "sqlite") {
      const broken = integrity(copy);
      if (broken !== undefined) return { ok: false, reason: `${entry.name} fails integrity_check: ${broken}` };
    }
  }
  return { ok: true, manifest };
}

/**
 * The newest complete backup under `root`, its age at `now`, and whether it verifies. The control plane may not read the
 * backups, so `nexus doctor` reads what each run wrote to backupStatusFile instead.
 */
export async function check(options: { root: string; now: Date }): Promise<BackupCheck> {
  const [name] = await completeBackups(options.root);
  if (name === undefined) return { verified: false, reason: `no complete backup in ${options.root}` };
  const verdict = await verify(join(options.root, name));
  if (!verdict.ok) return { verified: false, name, reason: verdict.reason };
  const { createdAt } = verdict.manifest;
  return { verified: true, name, createdAt, ageMs: options.now.getTime() - Date.parse(createdAt) };
}

/** The status after a run that failed: the newest complete backup that remains, and whether it still verifies. */
export async function failedRun(root: string, ranAt: Date): Promise<BackupStatus> {
  const newest = await check({ root, now: ranAt });
  return { ranAt: ranAt.toISOString(), succeeded: false, newest: newest.name === undefined ? null : { name: newest.name, verified: newest.verified, createdAt: newest.createdAt ?? null } };
}

/**
 * One run of the backup unit: the backup, then its status for `nexus doctor`. The backup alone decides whether the run
 * fails, so a status that is not written is logged, and leaves the last one, whose backup ages until doctor fails it.
 */
export async function runBackup(options: { configPath: string; root: string; etc: string; statusFile: string; now: Date; keep: number; log?: (message: string) => void }): Promise<string> {
  const { root, now, statusFile, log = (message: string) => console.error(message) } = options;
  const record = (status: () => Promise<BackupStatus>) => status().then((s) => writeBackupStatus(statusFile, s))
    .catch((err: unknown) => log(`backup: the status for nexus doctor was not written to ${statusFile}: ${(err as Error).message}`));
  let dir: string;
  try {
    dir = await backup({ config: await readConfig(options.configPath), root, etc: options.etc, now, keep: options.keep });
  } catch (err) {
    await record(() => failedRun(root, now));
    throw err;
  }
  await record(async () => ({ ranAt: now.toISOString(), succeeded: true, newest: { name: basename(dir), verified: true, createdAt: now.toISOString() } }));
  return dir;
}

/** Gives the directory `held` holds to the restore's user alone, root on a host, so its old owner can change nothing in it. */
async function own(held: FileHandle) {
  await held.chown(process.getuid!(), process.getgid!());
  await held.chmod(0o700);
}

/** Removes everything in the directory `held` holds, taking each directory in it before reading it, never by a path a link could redirect. */
async function empty(held: FileHandle) {
  for (const entry of await readdir(within(held), { withFileTypes: true })) {
    const at = within(held, entry.name);
    if (!entry.isDirectory()) {
      await unlink(at);
      continue;
    }
    const sub = await open(at, directory);
    try {
      await own(sub);
      await empty(sub);
    } finally {
      await sub.close();
    }
    await rmdir(at);
  }
}

/** Removes what is at `path`. A directory the control plane's user owned is taken first, so it cannot steer the removal through a link. */
async function discard(path: string) {
  const held = await open(path, directory).catch((err: NodeJS.ErrnoException) =>
    err.code === "ENOENT" ? null : err.code === "ELOOP" || err.code === "ENOTDIR" ? "not a directory" as const : Promise.reject(err));
  if (held === null) return;
  if (held === "not a directory") return void await rm(path, { force: true });
  try {
    await own(held);
    await empty(held);
  } finally {
    await held.close();
  }
  // Renamed away and replaced since it was opened, the name is not this restore's to remove.
  await rmdir(path).catch((err: NodeJS.ErrnoException) => ["ENOENT", "ENOTDIR", "ENOTEMPTY"].includes(err.code!) ? undefined : Promise.reject(err));
}

/** Where a folder is staged and set aside beside itself, named so a later restore finds what a crash left. */
const leftOver = (name: string) => new RegExp(`^\\.${RegExp.escape(name)}\\.(restore|old)-[0-9a-f-]{36}$`);

/** Refuses while any of `units` runs. `unitState` answers as `systemctl is-active` prints. */
async function stopped(units: readonly string[], unitState: (unit: string) => Promise<string>) {
  for (const unit of units) {
    const state = await unitState(unit);
    if (state !== "inactive" && state !== "failed") throw new Error(`${unit} is ${state}. Stop ${units.join(", ")} before a restore`);
  }
}

/** The backup `name` under `root` and its manifest, once it verifies. */
async function verified(root: string, name: string): Promise<{ dir: string; manifest: Manifest }> {
  if (!backupName.test(name)) throw new Error(`${name} is not a backup's name, such as 2026-10-31T03-00-00Z`);
  await ownRoot(root);
  const dir = join(root, name);
  const verdict = await verify(dir);
  if (!verdict.ok) throw new Error(`${dir} does not verify, so it is not restored: ${verdict.reason}`);
  return { dir, manifest: verdict.manifest };
}

async function replaceable(entry: Entry) {
  const parent = await stat(dirname(entry.path)).catch(() => undefined);
  if (!parent?.isDirectory()) throw new Error(`${dirname(entry.path)} is missing. Install the control role first`);
  if ((await lstat(entry.path).catch(() => undefined))?.isDirectory()) throw new Error(`${entry.path} is a directory, so it is not replaced`);
}

/** Where a file is staged. Opened with wx beside the target and renamed over it, so a link left at the target is replaced, never followed. */
const stagedPath = (entry: Entry) => join(dirname(entry.path), `.${basename(entry.path)}.restore-${randomUUID()}`);

/** The files SQLite keeps beside a database, which hold its latest writes until a checkpoint. */
const sidecars = ["-wal", "-shm", "-journal"] as const;

/**
 * Gives each database the restore replaces, and each file SQLite keeps beside it, a second name beside it,
 * `<database>.replaced-<time>` with the same suffix, so what the control plane recorded after the backup outlives the
 * restore and opens with its WAL. A link is refused at a name that exists, so no earlier kept file is overwritten.
 * Resolves the names. When one cannot be made, it removes those it made, which leaves each file under its own name,
 * and throws, so the restore replaces nothing.
 */
async function keep(entries: Entry[]): Promise<string[]> {
  const time = new Date().toISOString().replaceAll(":", "-");
  const kept: string[] = [];
  for (const entry of entries.filter((e) => e.kind === "sqlite")) {
    for (const suffix of ["", ...sidecars]) {
      const from = `${entry.path}${suffix}`;
      const to = `${entry.path}.replaced-${time}${suffix}`;
      try {
        if (await link(from, to).then(() => true, (err: NodeJS.ErrnoException) => err.code === "ENOENT" ? false : Promise.reject(err))) kept.push(to);
      } catch (err) {
        for (const name of kept) await unlink(name).catch(() => {});
        throw new Error(`${from} could not be kept as ${to}, so nothing is restored: ${(err as Error).message}`);
      }
    }
  }
  return kept;
}

async function replace(entry: Entry, staged: string) {
  // SQLite would replay a stale WAL over the restored database. keep gave each of these another name first.
  if (entry.kind === "sqlite") for (const suffix of sidecars) await rm(`${entry.path}${suffix}`, { force: true });
  await rename(staged, entry.path);
}

async function writeStagedEntry(dir: string, destPath: string, entry: Entry, flags: number | string): Promise<void> {
  const file = await open(destPath, flags, 0o600);
  try {
    await file.writeFile(createReadStream(join(dir, entry.name)));
    await file.chown(entry.uid, entry.gid);
    await file.chmod(entry.mode);
    await file.sync();
  } finally {
    await file.close();
  }
}

/**
 * Writes the backup's copy of a folder beside it, each file with its recorded mode and owner and each directory with
 * the folder's, and returns where. The control plane's user owns the directory it is staged in, and could rename the
 * new stage away and put its own directory there, so the stage is opened once, refused unless it is the restore's own
 * empty directory, and written only through that open directory. It is the restore's alone until everything is written.
 */
async function stageFolder(dir: string, folder: Folder & { dir: NonNullable<Folder["dir"]> }, entries: Entry[]): Promise<string> {
  const stage = join(dirname(folder.path), `.${basename(folder.path)}.restore-${randomUUID()}`);
  await mkdir(stage, { mode: 0o700 });
  const held = await open(stage, directory);
  const facts = await held.stat();
  // Only root makes a directory root owns, so an empty one of root's at the name is the one just made.
  const ours = facts.uid === process.getuid!() && (await readdir(within(held))).length === 0;
  try {
    if (!ours) throw new Error(`${stage} was replaced as it was made, so the restore stops`);
    const dirs = new Set<string>();
    for (const entry of entries) {
      const rel = relative(folder.path, entry.path);
      for (let up = dirname(rel); up !== "."; up = dirname(up)) dirs.add(up);
      await mkdir(within(held, dirname(rel)), { recursive: true, mode: 0o700 });
      await writeStagedEntry(dir, within(held, rel), entry, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW);
    }
    for (const rel of dirs) {
      const sub = await open(within(held, rel), directory);
      try {
        await sub.chown(folder.dir.uid, folder.dir.gid);
        await sub.chmod(folder.dir.mode);
      } finally {
        await sub.close();
      }
    }
    await held.chown(folder.dir.uid, folder.dir.gid);
    await held.chmod(folder.dir.mode);
  } catch (err) {
    if (ours) {
      await own(held);
      await empty(held);
      const at = await lstat(stage).catch(missing);
      if (at !== null && at.dev === facts.dev && at.ino === facts.ino) await rmdir(stage);
    }
    throw err;
  } finally {
    await held.close();
  }
  return stage;
}

/**
 * Sets the live folder aside, renames the staged one in its place, and removes the old one. A crash between the two
 * renames leaves no folder, and a crash before the removal leaves the old one aside. Either is what the next restore's
 * first step removes, and that restore stages the folder again.
 */
async function swapFolder(path: string, stage: string | null) {
  const aside = join(dirname(path), `.${basename(path)}.old-${randomUUID()}`);
  const moved = await rename(path, aside).then(() => true, (err: NodeJS.ErrnoException) => err.code === "ENOENT" ? false : Promise.reject(err));
  if (stage !== null) await rename(stage, path);
  if (moved) await discard(aside);
}

interface Restored {
  manifest: Manifest;
  /** The names keep gave the databases the restore replaced. */
  kept: string[];
  /** The folders a backup taken before backups held them leaves as they are. */
  untouched: string[];
}

/**
 * Puts every file of the backup `name` back where it was copied from, with its mode and owner, on a stopped control
 * plane, and makes each folder it holds what it was, removing what it does not hold. Each database it replaces is kept
 * under another name. `unitState` answers as `systemctl is-active` prints.
 */
export async function restore(options: { root: string; name: string; unitState: (unit: string) => Promise<string> }): Promise<Restored> {
  await stopped(stoppedUnits, options.unitState);
  const { dir, manifest } = await verified(options.root, options.name);
  const held = (folder: Folder) => manifest.entries.filter((e) => e.name.startsWith(`${folder.name}/`));
  const files = manifest.entries.filter((e) => !manifest.folders?.some((f) => e.name.startsWith(`${f.name}/`)));
  for (const entry of files) await replaceable(entry);
  for (const folder of manifest.folders ?? []) {
    if (!(await stat(dirname(folder.path)).catch(() => undefined))?.isDirectory()) throw new Error(`${dirname(folder.path)} is missing. Install the control role first`);
  }
  // A crash of an earlier restore leaves a staged folder or the old one set aside, which may hold the tokens of a person
  // the backup does not have. A backup taken before backups held the folders removes these too.
  const credentials = manifest.entries.find((e) => e.name === "harness-credentials.json")!.path;
  for (const folder of folders(credentials)) {
    const left = leftOver(basename(folder.path));
    const names = await readdir(dirname(folder.path)).catch(missing) ?? [];
    for (const name of names) if (left.test(name)) await discard(join(dirname(folder.path), name));
  }
  // Every file and folder is staged before any target changes, so a failure here leaves the control plane's state as it was.
  const staged: { entry: Entry; partial: string }[] = [];
  const stages: { path: string; stage: string | null }[] = [];
  let kept: string[];
  try {
    for (const entry of files) {
      const partial = stagedPath(entry);
      staged.push({ entry, partial });
      await writeStagedEntry(dir, partial, entry, "wx");
    }
    for (const folder of manifest.folders ?? []) {
      const { dir: facts } = folder;
      stages.push({ path: folder.path, stage: facts === null ? null : await stageFolder(dir, { ...folder, dir: facts }, held(folder)) });
    }
    kept = await keep(files);
  } catch (err) {
    for (const { stage } of stages) if (stage !== null) await discard(stage).catch(() => {});
    for (const { partial } of staged) await rm(partial, { force: true }).catch(() => {});
    throw err;
  }
  for (const { entry, partial } of staged) await replace(entry, partial);
  for (const { path, stage } of stages) await swapFolder(path, stage);
  return { manifest, kept, untouched: manifest.folders === undefined ? folders(credentials).map((f) => f.path) : [] };
}

/**
 * Puts the one file the backup `name` holds as `file` back where it was copied from, with its mode and owner, and
 * leaves everything else as it is. It refuses while the control plane runs but, unlike `restore`, runs beside the
 * deployer, which puts back harness.sqlite this way when a failed deploy migrated it and nothing else. A file in a
 * folder goes back only with its folder, in a whole restore. Resolves where the file went, and the names keep gave the
 * database it replaced.
 */
export async function restoreFile(options: { root: string; name: string; file: string; unitState: (unit: string) => Promise<string> }): Promise<{ path: string; kept: string[] }> {
  await stopped([unitNames.control], options.unitState);
  const { dir, manifest } = await verified(options.root, options.name);
  const entry = manifest.entries.find((e) => e.name === options.file);
  if (entry === undefined) throw new Error(`${dir} holds no ${options.file}`);
  const folder = manifest.folders?.find((f) => entry.name.startsWith(`${f.name}/`));
  if (folder !== undefined) throw new Error(`${options.file} is in ${folder.name}, which goes back only whole, in a restore of the backup`);
  await replaceable(entry);
  const partial = stagedPath(entry);
  let kept: string[];
  try {
    await writeStagedEntry(dir, partial, entry, "wx");
    kept = await keep([entry]);
  } catch (err) {
    await rm(partial, { force: true }).catch(() => {});
    throw err;
  }
  await replace(entry, partial);
  return { path: entry.path, kept };
}

const keptLine = (kept: string[]) => `kept the files it replaced as ${kept.join(", ")}`;

async function systemctlState(unit: string): Promise<string> {
  // is-active exits nonzero for every state but active, and prints the state either way.
  const result = await exec("systemctl", ["is-active", unit]).catch((err: { stdout?: string }) => ({ stdout: err.stdout ?? "" }));
  return result.stdout.trim() || "unknown";
}

async function host(args: string[]) {
  const [command, argument, file, ...extra] = args;
  const fits = command === "backup" || (command === "check" && argument === undefined) || (command === "restore" && argument !== undefined);
  if (!fits || extra.length > 0 || (command !== "restore" && file !== undefined)) {
    console.error("usage: sudo node src/control/backup.ts backup [config.json] | check | restore <backup> [<file>]");
    process.exit(64);
  }
  if (process.getuid?.() !== 0) {
    console.error("backup: run this as root on the control plane's machine. A backup holds the control plane's credentials");
    process.exit(77);
  }
  try {
    if (command === "backup") {
      const dir = await runBackup({ configPath: argument ?? configFiles.control, root: backupRoot, etc, statusFile: backupStatusFile, now: new Date(), keep: kept });
      console.log(`backed up the control plane to ${dir}`);
    } else if (command === "check") {
      const result = await check({ root: backupRoot, now: new Date() });
      const { ageMs, ...facts } = result;
      console.log(JSON.stringify({ ...facts, ...ageMs === undefined ? {} : { ageSeconds: Math.round(ageMs / 1000) } }));
      process.exitCode = result.verified ? 0 : 1;
    } else if (file !== undefined) {
      const { path, kept } = await restoreFile({ root: backupRoot, name: argument!, file, unitState: systemctlState });
      console.log(`restored ${path}`);
      if (kept.length > 0) console.log(keptLine(kept));
    } else {
      const { manifest, kept, untouched } = await restore({ root: backupRoot, name: argument!, unitState: systemctlState });
      const whole = manifest.folders ?? [];
      for (const entry of manifest.entries) if (!whole.some((f) => entry.name.startsWith(`${f.name}/`))) console.log(`restored ${entry.path}`);
      for (const folder of whole) console.log(folder.dir === null ? `removed ${folder.path}, which the backup did not have` : `restored ${folder.path} as the backup holds it`);
      if (kept.length > 0) console.log(keptLine(kept));
      for (const path of untouched) console.log(`left ${path} as it is: this backup was taken before backups held it, so it cannot tell an empty folder from one never copied`);
      console.log(`Start the control plane with sudo systemctl start ${unitNames.control}, then sudo systemctl start ${unitNames.deployerTimer} ${unitNames.deployerPath} ${unitNames.backupTimer}`);
    }
  } catch (err) {
    console.error(`backup: ${(err as Error).message}`);
    process.exit(1);
  }
}

if (import.meta.main) await host(process.argv.slice(2));
