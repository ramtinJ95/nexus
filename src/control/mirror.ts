/**
 * What keys a project's templates, read by the control plane straight from the project's remote: one commit, fetched
 * shallow and without blobs into a bare repository the call makes for itself and removes after. Concurrent starts
 * share nothing on disk, so one start's FETCH_HEAD can never hand another start its commit. A commit's inputs cannot
 * change, so they are kept by remote and commit, and a branch costs one `ls-remote` once its tip has been read.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exit, type Exit } from "../foundation/exec.ts";
import type { ProjectMirror, SetupInputs } from "./templates.ts";

/** A thread's start waits on the read, so a slow remote boots the thread fresh instead of holding its start. */
const readTimeoutMs = 15_000;

/** Each entry is a URL and two object IDs, so the cache stays well under a megabyte. */
const keptCommits = 1024;

/**
 * `githubToken` reaches https://github.com as an HTTP header set through git's environment, so it never shows in a
 * process listing. Only an https:// remote is read, or a file:// one in tests: the control plane holds no SSH key, so any
 * other remote is refused before git runs, and git itself may use no other transport.
 */
export function projectMirror(options: { githubToken: string | (() => Promise<string | null>) | null }): ProjectMirror {
  const kept = new Map<string, SetupInputs>();
  const inFlight = new Map<string, Promise<SetupInputs | null>>();
  // The paths are in the key, so an edit of a project's templateInputs never gets a read made for the old list.
  const keyOf = (url: string, commit: string, paths: readonly string[]) => `${url} ${commit} ${JSON.stringify(paths)}`;
  const keep = (url: string, paths: readonly string[], inputs: SetupInputs) => {
    const key = keyOf(url, inputs.commit, paths);
    kept.delete(key);
    kept.set(key, inputs);
    if (kept.size > keptCommits) kept.delete(kept.keys().next().value!);
    return inputs;
  };
  return {
    async setupInputs(project, ref, signal) {
      if (!/^(?:https|file):\/\//.test(project.repoUrl)) throw new Error(`the control plane reads only https:// remotes, and holds no SSH key for ${project.repoUrl}`);
      const deadline = AbortSignal.timeout(readTimeoutMs);
      const bounded = signal === undefined ? deadline : AbortSignal.any([deadline, signal]);
      const githubToken = typeof options.githubToken === "function" ? await options.githubToken() : options.githubToken;
      const env = gitEnv(project.repoUrl, githubToken);
      try {
        bounded.throwIfAborted();
        const commit = "commit" in ref ? ref.commit : await tipOf(project.repoUrl, ref.branch, githubToken, env, bounded);
        if (commit === null) return null;
        const paths = project.templateInputs ?? [];
        const key = keyOf(project.repoUrl, commit, paths);
        const known = kept.get(key);
        if (known !== undefined) return keep(project.repoUrl, paths, known);
        let pending = inFlight.get(key);
        if (pending === undefined) {
          const shared = fetchInputs(project.repoUrl, ref, paths, env, AbortSignal.timeout(readTimeoutMs))
            .then((read) => read === null ? null : keep(project.repoUrl, paths, read))
            .finally(() => { if (inFlight.get(key) === shared) inFlight.delete(key); });
          shared.catch(() => {});
          inFlight.set(key, pending = shared);
        }
        return await raceAbort(pending, bounded);
      } catch (err) {
        if (deadline.aborted) throw new Error(`git did not read ${project.repoUrl} within ${readTimeoutMs / 1000} s`);
        throw err;
      }
    },
  };
}

/** Settles with `work` or rejects with `signal.reason` as soon as `signal` aborts. */
function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([work, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

/**
 * Parses a git smart-HTTP v1 `info/refs?service=git-upload-pack` pkt-line response for `refName`.
 * Returns the 40-hex commit ID, `null` when the valid advertisement has no such ref, or `undefined` if the
 * payload is not a valid smart-HTTP v1 advertisement (signaling fallback to `git ls-remote`).
 */
export function parseSmartHttpRefs(body: Buffer, refName: string): string | null | undefined {
  let i = 0;
  let sawService = false;
  let found: string | null = null;
  while (i < body.length) {
    if (i + 4 > body.length) return undefined;
    const hex = body.subarray(i, i + 4).toString("ascii");
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) return undefined;
    const len = parseInt(hex, 16);
    if (len === 0) {
      i += 4;
      continue;
    }
    if (len < 4 || i + len > body.length) return undefined;
    const payload = body.subarray(i + 4, i + len).toString("utf8").replace(/\r?\n$/, "");
    i += len;
    if (!sawService) {
      if (payload === "# service=git-upload-pack") {
        sawService = true;
        continue;
      }
      return undefined;
    }
    const nul = payload.indexOf("\0");
    const line = nul === -1 ? payload : payload.slice(0, nul);
    const sp = line.indexOf(" ");
    if (sp !== 40) continue;
    const sha = line.slice(0, 40);
    const name = line.slice(41);
    if (name === refName && /^[0-9a-f]{40}$/i.test(sha) && !/^0+$/.test(sha)) found = sha;
  }
  return sawService ? found : undefined;
}

/**
 * Fast path for HTTPS remotes: reuses Node's persistent HTTP/TLS keep-alive pool against git's smart-HTTP
 * `info/refs` endpoint (~180 ms warm vs ~420 ms spawning `git ls-remote`). Returns `undefined` to fall back
 * to `git ls-remote` on redirects, non-smart responses, or network/auth edge cases.
 */
async function tipOfHttps(url: string, name: string, githubToken: string | null, signal: AbortSignal): Promise<string | null | undefined> {
  if (!url.startsWith("https://")) return undefined;
  const headers: Record<string, string> = { "user-agent": "git/2.47" };
  if (githubToken !== null && url.startsWith("https://github.com/")) {
    headers.authorization = `Basic ${Buffer.from(`x-access-token:${githubToken}`).toString("base64")}`;
  }
  const res = await fetch(`${url.replace(/\/$/, "")}/info/refs?service=git-upload-pack`, {
    headers,
    redirect: "manual",
    signal,
  });
  if (res.status !== 200 || !(res.headers.get("content-type") ?? "").toLowerCase().startsWith("application/x-git-upload-pack-advertisement")) {
    await res.body?.cancel();
    return undefined;
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return parseSmartHttpRefs(buf, name);
}

/** Null when the remote has no such branch. */
async function tipOf(url: string, branch: string, githubToken: string | null, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string | null> {
  const name = `refs/heads/${branch}`;
  if (url.startsWith("https://")) {
    try {
      const fast = await tipOfHttps(url, name, githubToken, signal);
      if (fast !== undefined) return fast;
    } catch (err) {
      if (signal.aborted) throw err;
    }
  }
  const args = ["ls-remote", "--heads", url, name];
  const listed = await exit("git", args, { env, signal });
  if (listed.code !== 0) throw failed(args, listed);
  // ls-remote matches a pattern against the end of each ref, so refs/heads/x/refs/heads/main would match main too.
  const line = listed.stdout.split("\n").map((l) => l.split("\t")).find(([, ref]) => ref === name);
  return line === undefined ? null : line[0]!;
}

/** Fetches the branch itself rather than the tip ls-remote saw, so a force-push that drops that tip cannot fail the read. */
async function fetchInputs(url: string, ref: { branch: string } | { commit: string }, paths: readonly string[], env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<SetupInputs | null> {
  const dir = await mkdtemp(join(tmpdir(), "nexus-mirror-"));
  const git = (args: readonly string[]) => exit("git", [`--git-dir=${dir}`, ...args], { env, signal });
  const ok = async (args: readonly string[]) => {
    const result = await git(args);
    if (result.code !== 0) throw failed(args, result);
    return result.stdout.trim();
  };
  try {
    await ok(["init", "--quiet", "--bare"]);
    const fetch = ["fetch", "--quiet", "--depth=1", "--filter=blob:none", url, "branch" in ref ? `refs/heads/${ref.branch}` : ref.commit];
    const fetched = await git(fetch);
    if (fetched.code !== 0) {
      if ("branch" in ref && /couldn't find remote ref/.test(fetched.stderr)) return null;
      throw failed(fetch, fetched);
    }
    const allPaths = [".nexus/setup", ...paths];
    const lsTree = ["--literal-pathspecs", "ls-tree", "-z", "FETCH_HEAD", "--", ...allPaths];
    // One ls-tree reads every path's tree entry without fetching blobs, in parallel with resolving the commit ID.
    const [commit, treeResult] = await Promise.all([
      ok(["rev-parse", "--verify", "FETCH_HEAD^{commit}"]),
      git(lsTree),
    ]);
    if (treeResult.code !== 0) throw failed(lsTree, treeResult);
    const objects = new Map<string, string>();
    for (const entry of treeResult.stdout.split("\0")) {
      if (entry === "") continue;
      const tab = entry.indexOf("\t");
      if (tab === -1) continue;
      const sha = entry.slice(0, tab).split(" ")[2];
      if (sha !== undefined) objects.set(entry.slice(tab + 1), sha);
    }
    const setupBlob = objects.get(".nexus/setup") ?? null;
    if (paths.length === 0) return { commit, setupBlob };
    // fromEntries defines each key, where assignment would call Object.prototype's setter for a path named __proto__.
    return { commit, setupBlob, inputBlobs: Object.fromEntries(paths.map((path) => [path, objects.get(path) ?? null])) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function gitEnv(url: string, githubToken: string | null): NodeJS.ProcessEnv {
  // In the C locale, so a missing branch reads as the `couldn't find remote ref` that setupInputs matches.
  const env = { ...process.env, LC_ALL: "C", LANGUAGE: "", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "https:file" };
  if (githubToken === null || !url.startsWith("https://github.com/")) return env;
  const basic = Buffer.from(`x-access-token:${githubToken}`).toString("base64");
  return { ...env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}` };
}

/** git's stderr on one line, as a thread's setup reason shows only its first. */
function failed(args: readonly string[], { code, stderr }: Exit): Error {
  const said = stderr.split("\n").map((line) => line.trim()).filter((line) => line !== "").join(" ").slice(-500);
  return new Error(`git ${args[0]} exited ${code}${said === "" ? "" : `: ${said}`}`);
}
