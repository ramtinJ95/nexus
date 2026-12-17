/**
 * The git half of `nexus handback`: the snapshot that runs in the pylon, the fetch of what it wrote over this CLI's
 * own exec, and the landing of it in a checkout here. The pylon's script writes the worktree's index and working tree
 * as trees, as handoff-git.ts does here, and holds them under refs a fetch takes. Each step reads what is there and
 * does only what is left, so a run after one that died converges.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { checkoutDir } from "../../images/pylon/nexus-contract.ts";
import type { HandbackSnapshot } from "../contract/handback.ts";
import type { Handoff } from "../contract/handoff.ts";
import { shellQuote } from "../foundation/shell.ts";
import { CliError, UsageError } from "./errors.ts";
import { git, gitOr, treesOf, unfinished } from "./handoff-git.ts";

const run = promisify(execFile);

/** The exit code of the snapshot's refusals, which name what to change in the pylon. */
const refusedSnapshot = 66;

/**
 * The snapshot, a POSIX shell script run in the pylon with the thread, the worktree `--path` names or nothing, and the
 * pylon's checkout. It refuses what a handback cannot carry, picks the worktree the work is in, writes its trees to a
 * repository of its own under /tmp that borrows the checkout's objects, and prints one `HandbackSnapshot` line. The
 * commits that hold the trees have a fixed author, committer and date, so the same state gives the same commits.
 */
export const snapshotScript = `exec 2>&1
set -eu
umask 077
thread=$1 want=$2 repo=$3
refuse() { echo "nexus handback: $1"; exit ${refusedSnapshot}; }
command -v jq > /dev/null || refuse "the pylon has no jq to print the snapshot with"
scratch=/tmp/nexus-handback-$thread
x=$scratch/x.git
rm -rf "$scratch"
mkdir -p "$scratch"
cd "$repo"
# The untracked links of the worktree at $1 that point outside it, each ended by a NUL.
outward() {
  (cd "$1" && git ls-files -z --others --exclude-standard | xargs -0r sh -c 'top=$(pwd -P); for p; do [ -L "$p" ] || continue; case $(realpath -m -- "$p") in "$top" | "$top"/*) ;; *) printf "%s\\0" "$p" ;; esac; done' outward)
}
tab=$(printf '\\t')
git worktree list --porcelain | {
  path=
  while IFS= read -r line; do
    case $line in
      "worktree "*) path=\${line#worktree } branch="a detached HEAD" ;;
      "branch refs/heads/"*) branch=\${line#branch refs/heads/} ;;
      bare | prunable*) path= ;;
      "") [ -z "$path" ] || printf '%s\\t%s\\n' "$path" "$branch"; path= ;;
    esac
  done
  [ -z "$path" ] || printf '%s\\t%s\\n' "$path" "$branch"
} > "$scratch/worktrees"
chosen= differs=0 listed=
while IFS=$tab read -r path branch; do
  links=$(outward "$path" | tr -dc '\\0' | wc -c)
  changed=$(git -C "$path" status --porcelain -z --untracked-files=all --no-renames | tr -dc '\\0' | wc -c)
  dirty=$((changed - links))
  unpushed=$(git -C "$path" rev-list --count HEAD --not --remotes=origin 2> /dev/null || echo 0)
  listed="$listed
  $path on $branch: $dirty changed, $unpushed unpushed"
  if [ -n "$want" ]; then
    [ "$(realpath -m -- "$path")" != "$(realpath -m -- "$want")" ] || chosen=$path
  elif [ "$dirty" -gt 0 ] || [ "$unpushed" -gt 0 ]; then
    chosen=$path differs=$((differs + 1))
  fi
done < "$scratch/worktrees"
if [ -n "$want" ]; then
  [ -n "$chosen" ] || refuse "--path $want is not a worktree of the pylon's checkout. Its worktrees:$listed"
elif [ "$(wc -l < "$scratch/worktrees")" -eq 1 ]; then
  IFS=$tab read -r chosen branch < "$scratch/worktrees"
elif [ "$differs" -ne 1 ]; then
  [ "$differs" -eq 0 ] && which="none differs" || which="$differs differ"
  refuse "of the pylon's worktrees, $which from origin by changed files or unpushed commits, so which one the work is in is not plain. --path P names it. Its worktrees:$listed"
fi
cd "$chosen"
git rev-parse --verify --quiet 'HEAD^{commit}' > /dev/null || refuse "$chosen has no commit yet, so it has no work to hand back"
${unfinished.map(([file, what, abort]) => `[ ! -e "$(git rev-parse --git-path ${file})" ] || refuse "a ${what} is in progress in $chosen, and a handback carries only a settled worktree. Finish it there, or end it with ${abort}, then hand back again"`).join("\n")}
# The full name, as --short answers heads/NAME when a tag is named NAME too.
ref=$(git symbolic-ref --quiet HEAD) || refuse "HEAD is detached in $chosen, and a handback lands on a branch. Name one there with git switch -c <branch>, then hand back again"
branch=\${ref#refs/heads/}
subs=$(git status --porcelain=v2 --ignore-submodules=none --untracked-files=no | awk '($1 == "1" || $1 == "2" || $1 == "u") && $3 ~ /^S/ { n = $1 == "1" ? 9 : $1 == "2" ? 10 : 11; p = $n; for (i = n + 1; i <= NF; i++) p = p " " $i; print "  " p }')
[ -z "$subs" ] || refuse "a handback carries no submodule's own work, and these submodules of $chosen have changes or are at another commit than HEAD names. Commit, push and record them, or reset them, then hand back again:
$subs"
nested=$(git ls-files -z --others --exclude-standard | tr '\\0' '\\n' | sed -n 's|^\\(.*\\)/$|  \\1|p')
[ -z "$nested" ] || refuse "a handback carries no repository inside the worktree, and these untracked folders of $chosen are repositories. Move them out, or ignore them, then hand back again:
$nested"
head=$(git rev-parse HEAD)
git init --quiet --bare "$x"
objects=$(cd "$(git rev-parse --git-path objects)" && pwd -P)
printf '%s\\n' "$objects" > "$x/objects/info/alternates"
index=$(git rev-parse --git-path index)
# git compares by content each file changed no earlier than its index was written, so the copy keeps the index's time, to the second.
if [ -e "$index" ]; then cp "$index" "$scratch/index" && touch -d "@$(stat -c %Y "$index")" "$scratch/index"; fi
outward . > "$scratch/dropped"
export GIT_INDEX_FILE="$scratch/index" GIT_OBJECT_DIRECTORY="$x/objects" GIT_ALTERNATE_OBJECT_DIRECTORIES="$objects"
itree=$(git write-tree) || refuse "git could not write the index of $chosen as a tree, as when it holds unmerged paths. Resolve them there, then hand back again"
git add --all
[ ! -s "$scratch/dropped" ] || GIT_LITERAL_PATHSPECS=1 git rm --cached --quiet --ignore-unmatch --pathspec-from-file="$scratch/dropped" --pathspec-file-nul
wtree=$(git write-tree)
export GIT_AUTHOR_NAME=Nexus GIT_AUTHOR_EMAIL=handback@nexus.invalid GIT_COMMITTER_NAME=Nexus GIT_COMMITTER_EMAIL=handback@nexus.invalid
export GIT_AUTHOR_DATE=1970-01-01T00:00:00Z GIT_COMMITTER_DATE=1970-01-01T00:00:00Z
icommit=$(git -c commit.gpgSign=false commit-tree "$itree" -p "$head" -m "nexus handback: the index")
wcommit=$(git -c commit.gpgSign=false commit-tree "$wtree" -p "$head" -m "nexus handback: the working tree")
unset GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
git --git-dir="$x" update-ref refs/handback/head "$head"
git --git-dir="$x" update-ref refs/handback/index "$icommit"
git --git-dir="$x" update-ref refs/handback/worktree "$wcommit"
jq -cn --arg path "$chosen" --arg branch "$branch" --arg head "$head" --arg index "$itree" --arg worktree "$wtree" --arg scratch "$x" --rawfile dropped "$scratch/dropped" \\
  '{path: $path, branch: $branch, git: {head: $head, index: $index, worktree: $worktree}, dropped: ($dropped | split("\\u0000") | map(select(. != ""))), scratch: $scratch, conversation: null}'
`;

/**
 * The exec line that runs the snapshot, which comes on its stdin, since a line is a URL's query and the script would
 * outgrow one. `path` is what `--path` gave, or null.
 */
export const snapshotLine = (thread: string, path: string | null): string =>
  `script=$(cat) && exec sh -c "$script" nexus-handback ${shellQuote(thread)} ${shellQuote(path ?? "")} ${shellQuote(checkoutDir)}`;

/** Where a handback of `thread` keeps what it fetched, and `landing` while it lands. */
export const refsOf = (thread: string) => {
  const root = `refs/nexus/handback/${thread}`;
  return { root, head: `${root}/head`, index: `${root}/index`, worktree: `${root}/worktree`, landing: `${root}/landing`, ended: `${root}/ended` };
};

/** What an earlier handback of `thread` fetched here, as objects, or null when none did. */
export async function fetchedOf(top: string, thread: string): Promise<Handoff["git"] | null> {
  const refs = refsOf(thread);
  const at = (ref: string) => gitOr(top, ["rev-parse", "--verify", "--quiet", ref], null);
  const [head, index, worktree] = await Promise.all([at(`${refs.head}^{commit}`), at(`${refs.index}^{tree}`), at(`${refs.worktree}^{tree}`)]);
  return head === null || index === null || worktree === null ? null : { head, index, worktree };
}

/**
 * Fetches what the snapshot wrote into `refs/nexus/handback/<thread>/`, through `sshCommand`, this CLI's own exec. The
 * refspec is forced and the commits are the same for the same state, so a rerun's fetch moves nothing. Submodules and
 * tags stay where they are. Fails when the refs do not hold what the snapshot printed.
 */
export async function fetchSnapshot(top: string, thread: string, snap: HandbackSnapshot, sshCommand: string): Promise<void> {
  const env = { ...process.env, GIT_SSH_COMMAND: sshCommand, GIT_SSH_VARIANT: "simple" };
  // Pruning would delete the landing ref, which is this machine's alone, in the namespace the refspec fills.
  await run("git", ["fetch", "--quiet", "--no-recurse-submodules", "--no-tags", "--no-prune", `${thread}:${snap.scratch}`, `+refs/handback/*:${refsOf(thread).root}/*`], { cwd: top, env, maxBuffer: 64 << 20 }).catch((err: Error & { stderr?: string }) => {
    throw new CliError("failed", `git could not fetch the snapshot from the pylon of ${thread}, so nothing here changed: ${(err.stderr ?? err.message).trim()}`);
  });
  const got = await fetchedOf(top, thread);
  if (got === null || got.head !== snap.git.head || got.index !== snap.git.index || got.worktree !== snap.git.worktree) {
    throw new CliError("failed", `the refs fetched from the pylon of ${thread} do not hold the snapshot it printed, so nothing here changed. Run nexus handback again`);
  }
}

/** A checkout's state as a handoff names it: `HEAD`'s commit, and the trees of its index and its working tree. */
export async function stateOf(dir: string, scratch: string): Promise<Handoff["git"]> {
  const head = await gitOr(dir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], null);
  if (head === null) throw new UsageError(`${dir} has no commit yet, so a handback cannot tell what in it is new. Give --worktree DIR to land in a new worktree`);
  return { head, ...await treesOf(dir, scratch, "handback") };
}

export const sameState = (a: Handoff["git"], b: Handoff["git"] | null | undefined) => b != null && a.head === b.head && a.index === b.index && a.worktree === b.worktree;

/**
 * Refuses a checkout a handback would overwrite work in. One may be landed in when nothing in it is new: it is clean,
 * or its state is what the thread was handed off with, or what an earlier handback of the thread landed.
 */
export async function refuseNewWork(dir: string, state: Handoff["git"], handedOff: Handoff["git"] | undefined, fetched: Handoff["git"] | null): Promise<void> {
  const tree = await git(dir, ["rev-parse", `${state.head}^{tree}`]);
  if (state.index === tree && state.worktree === tree) return;
  if (sameState(state, handedOff) || sameState(state, fetched)) return;
  throw new UsageError(`${dir} has changes of its own (git status lists them), and a handback overwrites only a checkout with nothing new in it: a clean one, or the one the thread was handed off from as it was then. Commit or stash them, or give --worktree DIR to land in a new worktree`);
}

/** Each worktree of the repository at `top` with the branch it has checked out, by its real path. */
async function worktreesOf(top: string): Promise<{ path: string; branch: string | null }[]> {
  const records = (await git(top, ["worktree", "list", "--porcelain"])).split("\n\n");
  return await Promise.all(records.map(async (record) => {
    const lines = record.split("\n");
    const path = lines.find((line) => line.startsWith("worktree "))!.slice("worktree ".length);
    const branch = lines.find((line) => line.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length) ?? null;
    return { path: await realpath(path).catch(() => path), branch };
  }));
}

/**
 * Refuses a branch the landing cannot put at `head`: one checked out in a worktree other than `dir`, or one whose tip
 * is not in `head`'s history, since moving it would drop commits.
 */
async function refuseBranch(top: string, dir: string, branch: string, head: string): Promise<void> {
  const elsewhere = (await worktreesOf(top)).find((w) => w.branch === branch && w.path !== dir);
  if (elsewhere !== undefined) throw new UsageError(`branch ${branch} is checked out in ${elsewhere.path}, so the handback cannot move it. --branch NAME lands the work on another branch`);
  const tip = await gitOr(top, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`], null);
  if (tip === null || tip === head) return;
  const ancestor = await run("git", ["merge-base", "--is-ancestor", tip, head], { cwd: top }).then(() => true, (err: { code?: unknown }) => {
    if (err.code === 1) return false;
    throw err;
  });
  if (!ancestor) throw new UsageError(`branch ${branch} here is at ${tip.slice(0, 12)}, which is not in the history of the thread's ${head.slice(0, 12)}, so moving it would drop commits. --branch NAME lands the work on another branch`);
}

/** The paths in `dir` git ignores, as `git ls-files --others --ignored --directory` lists them, a folder it ignores whole with a slash at its end. */
export async function ignoredIn(dir: string): Promise<string[]> {
  return (await run("git", ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], { cwd: dir, maxBuffer: 64 << 20 })).stdout.split("\0").filter((path) => path !== "");
}

/** The untracked paths in `dir` that git does not ignore. */
export async function untrackedIn(dir: string): Promise<string[]> {
  return (await run("git", ["ls-files", "-z", "--others", "--exclude-standard"], { cwd: dir, maxBuffer: 64 << 20 })).stdout.split("\0").filter((path) => path !== "");
}

/** How git in `top` compares paths: in lower case when it ignores case, as one on macOS does, since its disk does. */
async function keyIn(top: string): Promise<(path: string) => string> {
  const folded = await gitOr(top, ["config", "--bool", "core.ignorecase"], "false") === "true";
  return (path) => folded ? path.toLowerCase() : path;
}

/**
 * The files of `trees` with the objects they hold there, the folders around them, which a landing writes and makes,
 * and how to compare a path to them, as keyIn says.
 */
async function writtenBy(top: string, trees: readonly string[]) {
  const key = await keyIn(top);
  const files = new Map<string, Set<string>>();
  const made = new Set<string>();
  for (const tree of trees) {
    for (const entry of (await run("git", ["ls-tree", "-r", "-z", tree], { cwd: top, maxBuffer: 256 << 20 })).stdout.split("\0")) {
      if (entry === "") continue;
      const tab = entry.indexOf("\t");
      const parts = key(entry.slice(tab + 1)).split("/");
      const whole = parts.join("/");
      files.set(whole, (files.get(whole) ?? new Set()).add(entry.slice(0, tab).split(" ")[2]!));
      for (let i = 1; i < parts.length; i++) made.add(parts.slice(0, i).join("/"));
    }
  }
  return { key, files, made };
}

const listed = (paths: readonly string[]) => `${paths.slice(0, 10).join(", ")}${paths.length > 10 ? ", ..." : ""}`;

/**
 * Refuses a landing that would write over a path `dir` ignores. The commit's checkout and the working tree's move write
 * each file of `trees` and make each folder around one, so an ignored path is lost when it is one of those files or
 * folders, as a folder the landing writes into is, or when one of those files stands where a folder around it is.
 */
async function refuseIgnored(top: string, dir: string, ignored: readonly string[], trees: readonly string[]): Promise<void> {
  if (ignored.length === 0) return;
  const { key, files, made } = await writtenBy(top, trees);
  const taken = ignored.filter((entry) => {
    const parts = key(entry.replace(/\/$/, "")).split("/");
    const whole = parts.join("/");
    return files.has(whole) || made.has(whole) || parts.slice(0, -1).some((_, i) => files.has(parts.slice(0, i + 1).join("/")));
  });
  if (taken.length === 0) return;
  const one = taken.length === 1;
  throw new UsageError(`the thread's work writes ${one ? "a path" : `${taken.length} paths`} that ${dir} ignores and has, and landing would overwrite or delete ${one ? "it" : "them"}: ${listed(taken)}. Move ${one ? "it" : "them"} aside, or give --worktree DIR to land in a new worktree`);
}

/**
 * The objects the files `paths` in `dir` hold, as git would store them, by path. They are written under `scratch`, not
 * into the repository, as they may be what it ignores.
 */
export async function objectsIn(dir: string, paths: readonly string[], scratch: string): Promise<Map<string, string>> {
  const objects = new Map<string, string>();
  if (paths.length === 0) return objects;
  const at = await mkdtemp(join(scratch, "objects-"));
  await mkdir(join(at, "objects"));
  // A file of paths, as a command line has room for only so many.
  await writeFile(join(at, "paths"), paths.join("\0"));
  const env = { ...process.env, GIT_INDEX_FILE: join(at, "index"), GIT_OBJECT_DIRECTORY: join(at, "objects"), GIT_LITERAL_PATHSPECS: "1" };
  await run("git", ["add", "--force", `--pathspec-from-file=${join(at, "paths")}`, "--pathspec-file-nul"], { cwd: dir, env, maxBuffer: 64 << 20 });
  for (const entry of (await run("git", ["ls-files", "-s", "-z"], { cwd: dir, env, maxBuffer: 256 << 20 })).stdout.split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab > 0) objects.set(entry.slice(tab + 1), entry.slice(0, tab).split(" ")[1]!);
  }
  return objects;
}

/**
 * Whether the file `path`, compared as `key` does, is under a path a landing's folder ignored, which its clean keeps:
 * a file it names, or anything in a folder it names, though not a file where that folder was.
 */
const keptBy = (kept: readonly string[], key: (path: string) => string) => {
  const entries = kept.map(key);
  return (path: string) => {
    const at = key(path);
    return entries.some((entry) => entry.endsWith("/") ? at.startsWith(entry) : at === entry || at.startsWith(`${entry}/`));
  };
};

/**
 * Refuses to finish a landing over files that appeared or changed in its folder since it began, as after a crash and a
 * cancel, which its tree moves and its clean would overwrite or delete: any file not tracked there, ignored or not and
 * not under a path it ignored then, that holds neither what `trees` put at its path nor what it held when the landing
 * began.
 */
async function refuseAppeared(top: string, landing: Landing, trees: readonly string[], scratch: string): Promise<void> {
  const { key, files } = await writtenBy(top, trees);
  const before = new Map(Object.entries(landing.untracked).map(([path, object]) => [key(path), object]));
  const kept = keptBy(landing.ignored, key);
  // Each file, as git lists a folder it ignores whole only as it is at the time, which a landing changes.
  const ignoredNow = (await run("git", ["ls-files", "-z", "--others", "--ignored", "--exclude-standard"], { cwd: landing.dir, maxBuffer: 256 << 20 })).stdout.split("\0");
  const unknown = [...await untrackedIn(landing.dir), ...ignoredNow].filter((path) => path !== "" && !kept(path));
  const objects = await objectsIn(landing.dir, unknown, scratch);
  const appeared = unknown.filter((path) => {
    const object = objects.get(path);
    return object === undefined || !(files.get(key(path))?.has(object) || before.get(key(path)) === object);
  });
  if (appeared.length === 0) return;
  const one = appeared.length === 1;
  throw new UsageError(`${one ? "a file" : `${appeared.length} files`} appeared or changed in ${landing.dir} since a handback began landing there, and finishing it would overwrite or delete ${one ? "it" : "them"}: ${listed(appeared)}. Move ${one ? "it" : "them"} aside, then run nexus handback again`);
}

/**
 * Whether the landing's folder holds what it lands: its branch at the commit, the index, and in its working tree the
 * files of the working tree's tree and no other file git does not ignore, beside the paths it kept.
 */
export async function landedIn(landing: Landing, scratch: string): Promise<boolean> {
  const { dir, branch, git: state } = landing;
  if (!await occupied(dir) || await gitOr(dir, ["rev-parse", "--show-toplevel"], null) === null) return false;
  if (await gitOr(dir, ["symbolic-ref", "--quiet", "HEAD"], null) !== `refs/heads/${branch}` || await git(dir, ["rev-parse", "HEAD"]) !== state.head) return false;
  if (await gitOr(dir, ["write-tree"], null) !== state.index) return false;
  // An index of the working tree's tree, which git compares to the files there by content.
  const at = await mkdtemp(join(scratch, "landed-"));
  const env = { ...process.env, GIT_INDEX_FILE: join(at, "index") };
  await run("git", ["read-tree", state.worktree], { cwd: dir, env });
  await run("git", ["update-index", "-q", "--refresh"], { cwd: dir, env }).catch(() => undefined);
  const same = await run("git", ["diff-files", "--quiet"], { cwd: dir, env }).then(() => true, (err: { code?: unknown }) => {
    if (err.code === 1) return false;
    throw err;
  });
  if (!same) return false;
  const kept = keptBy(landing.ignored, await keyIn(dir));
  return (await run("git", ["ls-files", "-z", "--others", "--exclude-standard"], { cwd: dir, env, maxBuffer: 64 << 20 })).stdout.split("\0").every((path) => path === "" || kept(path));
}

/** An ignored path as a pattern of `git clean -e` that names it alone, anchored at the top. */
const exactPattern = (path: string) => `/${path.replace(/[\\*?[]/g, "\\$&").replace(/ +$/, (spaces) => spaces.replaceAll(" ", "\\ "))}`;

/** Whether `dir` exists and holds anything. */
export const occupied = (dir: string) => readdir(dir).then((names) => names.length > 0, (err: NodeJS.ErrnoException) => {
  if (err.code === "ENOENT") return false;
  throw err;
});

/**
 * What the `landing` ref records from the landing's start until the thread is archived: where it lands, on which
 * branch, the snapshot's state it lands, the untracked files the folder had with the objects they held, the paths it
 * ignored, which the landing keeps even where the thread's `.gitignore` no longer ignores them, and whether the run
 * ends with --keep, which leaves the thread open and so archives none.
 */
export interface Landing { dir: string; branch: string; git: Handoff["git"]; untracked: Record<string, string>; ignored: string[]; keep: boolean }

/** Points `ref` at a blob of `value` as JSON. */
export async function record(top: string, ref: string, value: unknown, scratch: string): Promise<void> {
  const file = join(await mkdtemp(join(scratch, "record-")), "value.json");
  await writeFile(file, JSON.stringify(value));
  await git(top, ["update-ref", ref, await git(top, ["hash-object", "-w", file])]);
}

/** What the blob `ref` points at holds, as JSON, or null when there is no `ref`. */
async function recorded(top: string, ref: string): Promise<unknown> {
  if (await gitOr(top, ["rev-parse", "--verify", "--quiet", ref], null) === null) return null;
  const text = await git(top, ["cat-file", "blob", ref]).catch(() => "");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * The handback of `thread` that ended here: the commit it landed, and when the archive its end made was, which is the
 * thread's `archivedAt` only while that archive lasts. Null when none ended here.
 */
export async function endedOf(top: string, thread: string): Promise<{ head: string; archivedAt: number } | null> {
  const ended = await recorded(top, refsOf(thread).ended) as { head?: unknown; archivedAt?: unknown } | null | undefined;
  return ended != null && typeof ended.head === "string" && typeof ended.archivedAt === "number" ? { head: ended.head, archivedAt: ended.archivedAt } : null;
}

/** The landing of `thread` in progress in the repository at `top`, or null when none is. */
export async function landingOf(top: string, thread: string): Promise<Landing | null> {
  const ref = refsOf(thread).landing;
  const landing = await recorded(top, ref) as Landing | null | undefined;
  if (landing === null) return null;
  const ids = landing === undefined || landing.git === null || typeof landing.git !== "object" ? [] : [landing.git.head, landing.git.index, landing.git.worktree];
  if (landing !== undefined && typeof landing.dir === "string" && typeof landing.branch === "string" && ids.every((id) => typeof id === "string") && ids.length === 3
    && typeof landing.untracked === "object" && landing.untracked !== null && !Array.isArray(landing.untracked) && Object.values(landing.untracked).every((object) => typeof object === "string")
    && Array.isArray(landing.ignored) && landing.ignored.every((path) => typeof path === "string") && typeof landing.keep === "boolean") return landing;
  throw new CliError("failed", `${ref} holds no landing this nexus wrote. Delete it with git update-ref -d ${ref}, then run nexus handback again`);
}

/**
 * Lands the fetched snapshot as `landing` says: in its folder, on its branch. With no landing in progress it refuses
 * first, with nothing changed: a branch it cannot move, and an ignored path it would write over. Then it writes the
 * `landing` ref, which records `landing`, makes the worktree if its folder is empty, puts the branch at the commit, and
 * the working tree and the index at their trees, as the pylon's seed does for a handoff. The caller deletes the ref
 * once the thread is archived. With the ref there, `resumed` is true and a run that died is finished, unless files
 * appeared that the clean would delete: the branch is left where it is if it is checked out at the commit, and the two
 * tree moves, which converge from any point, run again. `scratch` is a folder of the caller's.
 */
export async function land(top: string, thread: string, landing: Landing, resumed: boolean, scratch: string): Promise<void> {
  const { dir, branch, ignored } = landing;
  const { head, index, worktree } = landing.git;
  if (!resumed) {
    await refuseBranch(top, dir, branch, head);
    await refuseIgnored(top, dir, ignored, [head, worktree]);
    await record(top, refsOf(thread).landing, landing, scratch);
  }
  if (!await occupied(dir)) await git(top, ["worktree", "add", "--quiet", "--detach", dir, head]);
  // git in a folder that is not a checkout's top works on the checkout around it, which is not the one to land in.
  const found = await gitOr(dir, ["rev-parse", "--show-toplevel"], null);
  if (found === null || await realpath(found) !== dir) throw new CliError("failed", `${dir} is not the top of a worktree of this repository, so the handback cannot land there. Remove it, then run nexus handback again`);
  if (resumed) await refuseAppeared(top, landing, [head, worktree], scratch);
  const at = await gitOr(dir, ["symbolic-ref", "--quiet", "HEAD"], null) === `refs/heads/${branch}` && await git(dir, ["rev-parse", "HEAD"]) === head;
  if (!at) {
    await refuseBranch(top, dir, branch, head);
    await git(dir, ["checkout", "--quiet", "--force", "-B", branch, head]);
  }
  await git(dir, ["read-tree", "--reset", "-u", worktree]);
  // The thread's .gitignore may not ignore what this folder's did, and what it ignored is not the thread's to delete.
  await git(dir, ["clean", "-fdq", ...ignored.flatMap((path) => ["-e", exactPattern(path)])]);
  await git(dir, ["read-tree", index]);
}

/** The real path of `dir`, which may not exist yet, by its nearest folder that does. */
export async function realDir(dir: string): Promise<string> {
  const whole = resolve(dir);
  return await realpath(whole).catch(async (err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
    const above = resolve(whole, "..");
    if (above === whole) throw err;
    return join(await realDir(above), whole.slice(above.length + (above.endsWith("/") ? 0 : 1)));
  });
}
