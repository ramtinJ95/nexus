/**
 * The conversation half of `nexus handoff`: which agent's session this runs in, read from the harness definitions the
 * control plane serves, and that session's files as far as a handoff carries them. An agent names its session in a
 * variable of the commands it runs, its definition's `sessionEnv`, and its definition's `conversation` says where the
 * session's files are and how each is copied.
 */
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import type { HarnessView } from "../contract/config.ts";
import type { HarnessConversation } from "../protocol/harnesses.ts";
import { maxFileBytes, patternSegments, sessionIdPattern } from "../contract/handoff.ts";
import { UsageError } from "./errors.ts";
import type { Io } from "./command.ts";

/** A file of a session's conversation: its `path` under the store, which the handoff names, and `file`, where it is here. */
type SessionFile = { path: string; file: string } & ({ snapshot: "lines"; bytes: number } | { snapshot: "sqlite" });

/** A session to hand off, the harness it runs in, and what named it: `--session`, or its harness's variable. */
export interface FoundSession { harness: HarnessView; id: string; by: string; store: string; files: readonly [SessionFile, ...SessionFile[]] }

/** A file as the seed sends it: the first `bytes` of `file`, which lands at `path` under the store. */
export interface CarriedFile { path: string; file: string; bytes: number }

const valueOf = (env: Io["env"], variable: string): string | undefined => env[variable] === "" ? undefined : env[variable];

/** The bytes of `file` up to its last line break, since its agent may be writing the next line. */
async function wholeLines(file: string): Promise<number> {
  const handle = await open(file, "r");
  try {
    let end = (await handle.stat()).size;
    const chunk = Buffer.alloc(64 << 10);
    while (end > 0) {
      const start = Math.max(0, end - chunk.length);
      const { bytesRead } = await handle.read(chunk, 0, end - start, start);
      const at = chunk.subarray(0, bytesRead).lastIndexOf(0x0a);
      if (at !== -1) return start + at + 1;
      end = start;
    }
    return 0;
  } finally {
    await handle.close();
  }
}

/** The paths under `store` that `pattern` names for session `id`, each a file. */
async function located(store: string, pattern: string, id: string): Promise<string[]> {
  const tests = patternSegments(pattern, id);
  let found = [""];
  for (const [i, test] of tests.entries()) {
    const last = i === tests.length - 1;
    const next: string[] = [];
    for (const folder of found) {
      for (const entry of await readdir(join(store, folder), { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT" || err.code === "ENOTDIR") return [];
        throw err;
      })) {
        if (test(entry.name) && (last ? entry.isFile() : entry.isDirectory())) next.push(folder === "" ? entry.name : `${folder}/${entry.name}`);
      }
    }
    found = next;
  }
  return found;
}

/**
 * The harness and session this command hands off. `--harness` names the agent, and `--session` the session, which its
 * variable names without it. With no `--harness`, the one definition whose variable is set names both. Several set, as
 * in an agent started from inside another, which inherits the outer one's variable, is a refusal, and so is none. So is
 * an agent whose mark is set and whose variable is not, which runs the command without naming its session, since a
 * variable set there then names another agent's, also with `--harness` and no `--session`.
 */
function sessionNamed(env: Io["env"], known: readonly HarnessView[], named: { harness: string | undefined; session: string | undefined }): { harness: HarnessView; id: string; by: string } {
  const agents = known.filter((h) => h.sessionEnv !== null);
  const set = (variable: string | null) => variable !== null && valueOf(env, variable) !== undefined;
  const unnamed = known.filter((h) => h.markEnv && set(h.markEnv) && !set(h.sessionEnv));
  const unnamedRefusal = (taken: readonly HarnessView[]) => {
    const marked = unnamed.map((h) => `${h.markEnv} says ${h.label} runs this command, or started the agent that does, and ${h.label} did not name its session to this command, ${h.sessionEnv === null ? "as its definition names no variable for it" : `since ${h.sessionEnv} is not set`}`);
    const passed = taken.map((h) => `. ${h.sessionEnv} names a ${h.label} session, not a ${unnamed.map((u) => u.label).join(" or ")} session, so it is not taken`);
    return new UsageError(`${marked.join(", and ")}${passed.join("")}. Nothing moved. Name the session with --harness ${unnamed[0]!.id} --session ID, or move this checkout alone with --agent A --message M`);
  };
  if (named.harness !== undefined) {
    const harness = known.find((h) => h.id === named.harness);
    if (harness === undefined) throw new UsageError(`--harness ${named.harness} names no harness this control plane knows. The harnesses are ${known.map((h) => h.id).join(", ")}`);
    const fromEnv = harness.sessionEnv === null ? undefined : valueOf(env, harness.sessionEnv);
    const id = named.session ?? fromEnv;
    if (id === undefined) {
      const unset = harness.sessionEnv === null ? `${harness.label}'s definition names no variable for its session` : `${harness.sessionEnv}, which ${harness.label} names its session in, is not set here`;
      throw new UsageError(`--harness ${harness.id} names the agent, and ${unset}. Name the session with --session ID`);
    }
    if (named.session === undefined && unnamed.length > 0) throw unnamedRefusal([harness]);
    return { harness, id, by: named.session !== undefined ? "--session" : harness.sessionEnv! };
  }
  const running = agents.filter((h) => valueOf(env, h.sessionEnv!) !== undefined);
  if (running.length > 1) {
    throw new UsageError(`this runs inside ${running.length} agent sessions at once, as when one agent is started from inside another, which inherits its variable: ${running.map((h) => `${h.sessionEnv} names a ${h.label} session`).join(", and ")}. Nothing moved. Name the agent whose conversation moves with --harness, as --harness ${running[0]!.id}`);
  }
  if (unnamed.length > 0) throw unnamedRefusal(running);
  if (running.length === 0) {
    throw new UsageError(`this runs in no agent session Nexus knows, since none of ${agents.map((h) => h.sessionEnv).join(", ")} is set. Name the session with --harness H --session ID, where H is one of ${agents.map((h) => h.id).join(", ")}, or move this checkout alone with --agent A --message M`);
  }
  const [harness] = running as [HarnessView];
  return { harness, id: named.session ?? valueOf(env, harness.sessionEnv!)!, by: named.session !== undefined ? "--session" : harness.sessionEnv! };
}

/** The folder a harness keeps its sessions' files in here: the one its store variable names when set, and its path under the home otherwise. */
export const storeOf = (env: Io["env"], conversation: HarnessConversation): string => {
  const moved = conversation.store.env === undefined ? undefined : valueOf(env, conversation.store.env);
  return moved ?? join(env.HOME ?? homedir(), conversation.store.path);
};

/**
 * The session to hand off and where its files are: under the folder its harness's store variable names when that is
 * set, and the store's path under the home otherwise. A `lines` file is measured to its last line break here. A harness
 * whose definition names no conversation is refused, since only the checkout of its session can move.
 */
export async function sessionOf(env: Io["env"], known: readonly HarnessView[], named: { harness: string | undefined; session: string | undefined }): Promise<FoundSession> {
  const { harness, id, by } = sessionNamed(env, known, named);
  const { label, conversation } = harness;
  if (!sessionIdPattern.test(id)) throw new UsageError(`${by} names a ${label} session by its ID, such as 0b0e6f0a-58c1-4c6e-9f0e-2f7d4b9a1c11, not ${JSON.stringify(id)}`);
  if (conversation === null) {
    throw new UsageError(`this is a ${label} session, and its conversation cannot be handed off, since ${harness.id}'s definition says where none of its files are. --agent A --message M moves this checkout alone to a new worker of agent A, which starts on M`);
  }
  const store = storeOf(env, conversation);
  const where = conversation.store.env === undefined || valueOf(env, conversation.store.env) === undefined ? store : `${store}, which ${conversation.store.env} names`;
  const files: SessionFile[] = [];
  for (const { path: pattern, snapshot } of conversation.files) {
    const paths = await located(store, pattern, id);
    const named = pattern.replaceAll("{id}", id);
    if (paths.length === 0) throw new UsageError(`${label} session ${id}, which ${by} names, has no file ${named} under ${where}. Hand it off from the machine it ran on, or name another with --session ID`);
    if (paths.length > 1) throw new UsageError(`${label} session ${id}, which ${by} names, has ${paths.length} files ${named} under ${where}, so which one moves is unclear: ${paths.join(", ")}`);
    const path = paths[0]!;
    const file = join(store, path);
    if (snapshot === "sqlite") {
      files.push({ path, file, snapshot });
      continue;
    }
    const bytes = await wholeLines(file);
    if (bytes === 0) throw new UsageError(`${label} session ${id} has nothing in ${file} yet, so there is no conversation to hand off`);
    if (bytes > maxFileBytes) throw new UsageError(`${file} of ${label} session ${id} is ${bytes} bytes, and a handoff carries at most ${maxFileBytes} of each file. Push the branch and start a new conversation on it with nexus start --branch instead`);
    files.push({ path, file, snapshot, bytes });
  }
  return { harness, id, by, store, files: files as [SessionFile, ...SessionFile[]] };
}

/**
 * The session's files as the seed sends them. A `lines` file is sent from where it is, up to the line break measured
 * when it was found. A `sqlite` file is a backup SQLite takes into `scratch`, which holds what its write-ahead log holds
 * too, since the database file alone may lack it while its agent runs.
 */
export async function carried(session: FoundSession, scratch: string): Promise<CarriedFile[]> {
  return await Promise.all(session.files.map(async (f, i) => {
    if (f.snapshot === "lines") return { path: f.path, file: f.file, bytes: f.bytes };
    const copy = join(scratch, `conversation-${i}.db`);
    const db = new DatabaseSync(f.file, { readOnly: true });
    try {
      await backup(db, copy);
    } finally {
      db.close();
    }
    const { size } = await stat(copy);
    if (size > maxFileBytes) throw new UsageError(`${f.file} of ${session.harness.label} session ${session.id} is ${size} bytes, and a handoff carries at most ${maxFileBytes} of each file`);
    return { path: f.path, file: copy, bytes: size };
  }));
}
