/**
 * The control plane's daily backup, which nexus-backup.timer runs as root on the control plane's machine, and the
 * restore and check beside it. Each backup is one directory under /var/backups/nexus, named for its UTC time, and is
 * complete only once its manifest exists, which is written last.
 *
 *   sudo node src/control/backup.ts backup [config.json]
 *   sudo node src/control/backup.ts check
 *   sudo node src/control/backup.ts restore <backup>
 */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, type Stats } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, rm, rmdir, stat, writeFile, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { z } from "zod";
import { readConfig, type ControlPlaneConfig } from "./main.ts";
import { writeBackupStatus, type BackupStatus } from "./backup-status.ts";
import { backupStatusFile, configFiles, etc, unitNames } from "../node-base/node-layout.ts";
import { personSetups, personStore } from "../deploy/credentials.ts";

const exec = promisify(execFile);

export const backupRoot = "/var/backups/nexus";
export const kept = 7;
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
const folderNames = ["people", "setups"] as const;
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
  const tokenFile = config.github?.tokenFile;
  return [
    { name: "registry.db", path: config.db, kind: "sqlite" },
    { name: "harness.sqlite", path: config.harness.storage, kind: "sqlite" },
    { name: "harness-credentials.json", path: config.harness.credentials, kind: "file" },
    ...tokenFile !== undefined && relative(etc, tokenFile).startsWith("..") ? [{ name: "github-token", path: tokenFile, kind: "file" as const }] : [],
    ...files.map((path) => ({ name: join("etc", relative(etc, path)), path, kind: "file" as const })),
  ];
}

/** The folders a backup copies whole: each person's logins, hosts and secrets in `people`, their synced setup and bundles in `setups`. */
export const folders = (credentials: string): { name: Folder["name"]; path: string }[] => [
  { name: "people", path: personStore(credentials) },
  { name: "setups", path: personSetups(credentials) },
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
async function openSource(path: string): Promise<{ file: FileHandle; facts: Stats }> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((err: NodeJS.ErrnoException) => {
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

/** Copies one source into the backup `dir`, and returns its manifest entry and the facts of the file it read. */
async function copySource(dir: string, source: Source): Promise<{ entry: Entry; facts: Stats }> {
  const { file, facts } = await openSource(source.path);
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

/** A folder that changed while it was copied. */
class Changed extends Error {}
const tries = 3;
const identity = (facts: Stats) => `${facts.dev}:${facts.ino}:${facts.ctimeMs}:${facts.size}`;
const missing = (err: NodeJS.ErrnoException) => err.code === "ENOENT" ? null : Promise.reject(err);

/**
 * The folder at `path` and each file under it, by path relative to it, with what identifies that version of the file.
 * It descends only into directories, never through a link. A store writes `<file>.<uuid>.partial` and renames it over
 * the file, so a `.partial` is a write in progress and never a stored state, and is left out.
 */
async function listFolder(path: string): Promise<{ dir: Stats | null; files: Map<string, string> }> {
  const dir = await lstat(path).catch(missing);
  if (dir === null) return { dir, files: new Map() };
  if (!dir.isDirectory()) throw new Error(`${path} is not a directory`);
  const files = new Map<string, string>();
  const walk = async (rel: string) => {
    const found = await readdir(join(path, rel), { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
      throw err.code === "ENOENT" ? new Changed() : err;
    });
    for (const entry of found) {
      const name = join(rel, entry.name);
      if (entry.isDirectory()) await walk(name);
      else if (!entry.name.endsWith(".partial")) {
        const facts = await lstat(join(path, name)).catch(missing);
        if (facts !== null) files.set(name, identity(facts));
      }
    }
  };
  await walk("");
  return { dir, files: new Map([...files].sort(([a], [b]) => a < b ? -1 : 1)) };
}

/**
 * Copies every file under a folder, as it copies any other source, so a link or a FIFO is refused. The control plane
 * writes these while the backup runs, but only by renaming a whole new file over the old one, so each copy is one whole
 * version. The folder is listed again after the copy, and when any file was replaced, added or removed meanwhile, the
 * copy starts again, so a person's setup never names a bundle the backup does not hold.
 */
async function copyFolder(dir: string, folder: { name: Folder["name"]; path: string }): Promise<{ record: Folder; entries: Entry[] }> {
  for (let attempt = 1; ; attempt++) {
    try {
      const before = await listFolder(folder.path);
      const entries: Entry[] = [];
      for (const [rel, version] of before.files) {
        const source: Source = { name: join(folder.name, rel), path: join(folder.path, rel), kind: "file" };
        const { entry, facts } = await copySource(dir, source).catch((err: NodeJS.ErrnoException) => {
          throw err.code === "ENOENT" ? new Changed() : err;
        });
        if (identity(facts) !== version) throw new Changed();
        entries.push(entry);
      }
      const after = await listFolder(folder.path);
      const same = (before.dir === null) === (after.dir === null) && before.dir?.ino === after.dir?.ino
        && before.files.size === after.files.size && [...before.files].every(([rel, version]) => after.files.get(rel) === version);
      if (!same) throw new Changed();
      const { dir: facts } = before;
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

/**
 * Opens the directory at `path` and refuses it unless the kernel's path of the open directory is `path`. The control
 * plane's user owns the folder a restore works in as root, and can rename what is in it, so the restore reaches into
 * a directory it made or took only through `within` the open one, wherever it is renamed to.
 */
async function openHere(path: string): Promise<FileHandle> {
  const held = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  if (await readlink(`/proc/self/fd/${held.fd}`) !== path) {
    await held.close();
    throw new Error(`${path} leads elsewhere through a link, so the restore stops`);
  }
  return held;
}
const within = (held: FileHandle, rel = "") => join(`/proc/self/fd/${held.fd}`, rel);

/** Gives a directory to the restore's user alone, root on a host, so its old owner can no longer change what is in it, then removes it. */
async function discard(path: string) {
  const facts = await lstat(path).catch(missing);
  if (facts === null) return;
  if (!facts.isDirectory()) return void await rm(path, { force: true });
  const held = await openHere(path);
  try {
    await held.chown(process.getuid!(), process.getgid!());
    await held.chmod(0o700);
    for (const name of await readdir(within(held))) await rm(within(held, name), { recursive: true, force: true });
  } finally {
    await held.close();
  }
  // Renamed away and replaced since it was opened, the name is not this restore's to remove.
  await rmdir(path).catch((err: NodeJS.ErrnoException) => ["ENOENT", "ENOTDIR", "ENOTEMPTY"].includes(err.code!) ? undefined : Promise.reject(err));
}

/** Where a folder is staged and set aside beside itself, named so a later restore finds what a crash left. */
const leftOver = (name: string) => new RegExp(`^\\.${name}\\.(restore|old)-[0-9a-f-]{36}$`);

/**
 * Writes the backup's copy of a folder beside it, each file with its recorded mode and owner and each directory with
 * the folder's, and returns where. The staged directory is root's alone until everything in it is written.
 */
async function stageFolder(dir: string, folder: Folder & { dir: NonNullable<Folder["dir"]> }, entries: Entry[]): Promise<string> {
  const stage = join(await realpath(dirname(folder.path)), `.${basename(folder.path)}.restore-${randomUUID()}`);
  await mkdir(stage, { mode: 0o700 });
  const held = await openHere(stage);
  try {
    const dirs = new Set<string>();
    for (const entry of entries) {
      const rel = relative(folder.path, entry.path);
      for (let up = dirname(rel); up !== "."; up = dirname(up)) dirs.add(up);
      await mkdir(within(held, dirname(rel)), { recursive: true, mode: 0o700 });
      const file = await open(within(held, rel), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        await file.writeFile(createReadStream(join(dir, entry.name)));
        await file.chown(entry.uid, entry.gid);
        await file.chmod(entry.mode);
        await file.sync();
      } finally {
        await file.close();
      }
    }
    for (const rel of dirs) {
      const sub = await open(within(held, rel), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        await sub.chown(folder.dir.uid, folder.dir.gid);
        await sub.chmod(folder.dir.mode);
      } finally {
        await sub.close();
      }
    }
    await held.chown(folder.dir.uid, folder.dir.gid);
    await held.chmod(folder.dir.mode);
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
  const aside = join(await realpath(dirname(path)), `.${basename(path)}.old-${randomUUID()}`);
  const moved = await rename(path, aside).then(() => true, (err: NodeJS.ErrnoException) => err.code === "ENOENT" ? false : Promise.reject(err));
  if (stage !== null) await rename(stage, path);
  if (moved) await discard(aside);
}

export interface Restored {
  manifest: Manifest;
  /** The folders a backup taken before backups held them leaves as they are. */
  untouched: string[];
}

/**
 * Puts every file of the backup `name` back where it was copied from, with its mode and owner, on a stopped control
 * plane, and makes each folder it holds what it was, removing what it does not hold. `unitState` answers as
 * `systemctl is-active` prints.
 */
export async function restore(options: { root: string; name: string; unitState: (unit: string) => Promise<string> }): Promise<Restored> {
  for (const unit of stoppedUnits) {
    const state = await options.unitState(unit);
    if (state !== "inactive" && state !== "failed") throw new Error(`${unit} is ${state}. Stop ${stoppedUnits.join(", ")} before a restore`);
  }
  if (!backupName.test(options.name)) throw new Error(`${options.name} is not a backup's name, such as 2026-10-31T03-00-00Z`);
  await ownRoot(options.root);
  const dir = join(options.root, options.name);
  const verdict = await verify(dir);
  if (!verdict.ok) throw new Error(`${dir} does not verify, so it is not restored: ${verdict.reason}`);
  const { manifest } = verdict;
  const held = (folder: Folder) => manifest.entries.filter((e) => e.name.startsWith(`${folder.name}/`));
  const files = manifest.entries.filter((e) => !manifest.folders?.some((f) => e.name.startsWith(`${f.name}/`)));
  for (const entry of files) {
    const parent = await stat(dirname(entry.path)).catch(() => undefined);
    if (!parent?.isDirectory()) throw new Error(`${dirname(entry.path)} is missing. Install the control role first`);
    if ((await lstat(entry.path).catch(() => undefined))?.isDirectory()) throw new Error(`${entry.path} is a directory, so it is not replaced`);
  }
  for (const folder of manifest.folders ?? []) {
    if (!(await stat(dirname(folder.path)).catch(() => undefined))?.isDirectory()) throw new Error(`${dirname(folder.path)} is missing. Install the control role first`);
    for (const entry of held(folder)) {
      if (entry.path !== join(folder.path, entry.name.slice(folder.name.length + 1))) throw new Error(`${entry.name} is not under ${folder.path}, so the backup is not restored`);
    }
    if (folder.dir === null && held(folder).length > 0) throw new Error(`the backup holds files under ${folder.path} but not the folder, so it is not restored`);
  }
  // A crash of an earlier restore leaves a staged folder or the old one set aside, which may hold the tokens of a person
  // the backup does not have.
  for (const folder of manifest.folders ?? []) {
    const parent = await realpath(dirname(folder.path));
    const left = leftOver(basename(folder.path));
    for (const name of await readdir(parent)) if (left.test(name)) await discard(join(parent, name));
  }
  // Every file and folder is staged before any target changes, so a failure here leaves the control plane's state as it was.
  const staged: { entry: Entry; partial: string }[] = [];
  const stages: { path: string; stage: string | null }[] = [];
  try {
    for (const entry of files) {
      // Opened with wx beside the target and renamed over it, so a link left at the target is replaced, never followed.
      const partial = join(dirname(entry.path), `.${basename(entry.path)}.restore-${randomUUID()}`);
      const file = await open(partial, "wx", 0o600);
      staged.push({ entry, partial });
      try {
        await file.writeFile(createReadStream(join(dir, entry.name)));
        await file.chown(entry.uid, entry.gid);
        await file.chmod(entry.mode);
        await file.sync();
      } finally {
        await file.close();
      }
    }
    for (const folder of manifest.folders ?? []) {
      const { dir: facts } = folder;
      stages.push({ path: folder.path, stage: facts === null ? null : await stageFolder(dir, { ...folder, dir: facts }, held(folder)) });
    }
  } catch (err) {
    for (const { partial } of staged) await rm(partial, { force: true });
    for (const { stage } of stages) if (stage !== null) await discard(stage);
    throw err;
  }
  for (const { entry, partial } of staged) {
    // SQLite would replay a stale WAL over the restored database.
    if (entry.kind === "sqlite") for (const suffix of ["-wal", "-shm", "-journal"]) await rm(`${entry.path}${suffix}`, { force: true });
    await rename(partial, entry.path);
  }
  for (const { path, stage } of stages) await swapFolder(path, stage);
  const credentials = manifest.entries.find((e) => e.name === "harness-credentials.json")!.path;
  return { manifest, untouched: manifest.folders === undefined ? folders(credentials).map((f) => f.path) : [] };
}

async function systemctlState(unit: string): Promise<string> {
  // is-active exits nonzero for every state but active, and prints the state either way.
  const result = await exec("systemctl", ["is-active", unit]).catch((err: { stdout?: string }) => ({ stdout: err.stdout ?? "" }));
  return result.stdout.trim() || "unknown";
}

async function host(args: string[]) {
  const [command, argument, ...extra] = args;
  const fits = command === "backup" || (command === "check" && argument === undefined) || (command === "restore" && argument !== undefined);
  if (!fits || extra.length > 0) {
    console.error("usage: sudo node src/control/backup.ts backup [config.json] | check | restore <backup>");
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
    } else {
      const { manifest, untouched } = await restore({ root: backupRoot, name: argument!, unitState: systemctlState });
      const whole = manifest.folders ?? [];
      for (const entry of manifest.entries) if (!whole.some((f) => entry.name.startsWith(`${f.name}/`))) console.log(`restored ${entry.path}`);
      for (const folder of whole) console.log(folder.dir === null ? `removed ${folder.path}, which the backup did not have` : `restored ${folder.path} as the backup holds it`);
      for (const path of untouched) console.log(`left ${path} as it is: this backup was taken before backups held it, so it cannot tell an empty folder from one never copied`);
      console.log(`Start the control plane with sudo systemctl start ${unitNames.control}, then sudo systemctl start ${unitNames.deployerTimer} ${unitNames.deployerPath} ${unitNames.backupTimer}`);
    }
  } catch (err) {
    console.error(`backup: ${(err as Error).message}`);
    process.exit(1);
  }
}

if (import.meta.main) await host(process.argv.slice(2));
