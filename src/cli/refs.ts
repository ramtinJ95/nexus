/**
 * What a person types for a thread or a project, made into the ID the API takes before the command's request: a
 * thread by a prefix of its ID or `@last`, and a start's project by this checkout's `origin`.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { threadRoutes } from "../contract/threads.ts";
import { projectRoutes } from "../contract/projects.ts";
import { CliError, NoMatchingProjectError, UsageError } from "./errors.ts";
import { request, type Api } from "./client.ts";
import { str, type Io, type Values } from "./command.ts";

const fullThreadId = /^th-[0-9a-f]{12}$/;
const lastThread = "@last";

interface Named { id: string; title: string; status: string; createdAt: number }

/**
 * A full ID passes as typed, without a request. A prefix that names no thread passes too, so the API answers it
 * as it answers any thread it does not have. A deleted thread counts only when no other fits.
 */
export const threadOf = (api: Api, given: string): Promise<string> => threadsOf(api)(given);

/**
 * `threadOf` for each of several names, which share one read of the threads and the queue, made by the first that
 * needs it. A read that failed is not kept, so the next name reads again.
 */
export function threadsOf(api: Api): (given: string) => Promise<string> {
  let reading: Promise<Named[]> | undefined;
  const read = async () => {
    const [threads, queued] = await Promise.all([request(api, threadRoutes.list, { query: {} }), request(api, threadRoutes.queued, { query: {} })]);
    return [...threads, ...queued.filter((q) => !threads.some((t) => t.id === q.id))];
  };
  const listed = () => reading ??= read().catch((err: unknown) => {
    reading = undefined;
    throw err;
  });
  return async (given) => fullThreadId.test(given) ? given : named(given, await listed());
}

function named(given: string, all: readonly Named[]): string {
  if (given === lastThread) {
    const newest = all.filter((t) => t.status !== "deleted").sort((a, b) => b.createdAt - a.createdAt)[0];
    if (newest === undefined) throw new CliError("not-found", `${lastThread} names the newest thread that is not deleted, and there is none`);
    return newest.id;
  }
  if (all.some((t) => t.id === given)) return given;
  const fitting = all.filter((t) => t.id.startsWith(given) || t.id.startsWith(`th-${given}`));
  const live = fitting.filter((t) => t.status !== "deleted");
  const matches = live.length > 0 ? live : fitting;
  if (matches.length === 1) return matches[0]!.id;
  if (matches.length === 0) return given;
  const named = matches.map((t) => `${t.id} (${t.status}: ${t.title})`);
  throw new CliError("invalid", `${given} is the start of ${matches.length} threads, ${named.join(", ")}. Give more of the ID`);
}

const defaultPorts: Readonly<Record<string, string>> = { https: "443", http: "80", ssh: "22", git: "9418" };

/**
 * `git@github.com:o/r.git`, `ssh://git@github.com/o/r` and `https://github.com/o/r` are all `github.com/o/r`. A port
 * stays unless it is its scheme's default, since another port may be another server, and the path keeps its case,
 * as a server may.
 */
export function repoKey(url: string): string | null {
  const given = url.trim();
  let host: string, port = "", path: string;
  if (given.includes("://")) {
    let u: URL;
    try {
      u = new URL(given);
    } catch {
      return null;
    }
    const scheme = u.protocol.slice(0, -1).toLowerCase();
    [host, path] = [u.hostname, u.pathname];
    if (u.port !== "" && u.port !== defaultPorts[scheme]) port = `:${u.port}`;
  } else {
    const scp = /^(?:[^@/]+@)?([^/:]+):(.+)$/.exec(given);
    if (scp === null) return null;
    [, host, path] = scp as unknown as [string, string, string];
  }
  const repo = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  return host === "" || repo === "" ? null : `${host.toLowerCase()}${port}/${repo}`;
}

export async function origin(cwd?: string): Promise<string | null> {
  try {
    return (await promisify(execFile)("git", ["remote", "get-url", "origin"], { encoding: "utf8", ...cwd === undefined ? {} : { cwd } })).stdout.trim();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (typeof code === "number" || code === "ENOENT") return null;
    throw err;
  }
}

/** Without --project, the one project whose repository is this checkout's `origin`, which it names on stderr. */
export async function projectOf(api: Api, v: Values, verb: string, io: Pick<Io, "stderr" | "cwd">): Promise<string> {
  const given = str(v, "project");
  if (given !== undefined) return given;
  const remote = await origin(io.cwd?.());
  const key = remote === null ? null : repoKey(remote);
  if (key === null) throw new UsageError(`${verb} needs --project`);
  const matching = (await request(api, projectRoutes.list, {})).filter((p) => p.repoUrl !== null && repoKey(p.repoUrl) === key).map((p) => p.id);
  if (matching.length === 0) {
    throw new NoMatchingProjectError(`${verb} needs --project, since no project has this checkout's origin, ${remote}`);
  }
  if (matching.length > 1) {
    throw new UsageError(`${verb} needs --project, since projects ${matching.join(", ")} all have this checkout's origin, ${remote}`);
  }
  io.stderr.write(`nexus: project ${matching[0]}, from this checkout's origin\n`);
  return matching[0]!;
}
