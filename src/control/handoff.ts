/**
 * The control plane's side of a handoff (contract/handoff.ts): the first prompt its worker is launched with, and the
 * seed, which runs one script of the control plane's in the pylon over a raw pipe. The client only sends bytes down
 * that pipe. Every path the script touches comes from the guest contract or a harness's definition, and every value a
 * client gave, parsed and checked against that definition when the thread started, reaches it as an argument of its
 * own, never as shell text.
 */
import { randomUUID } from "node:crypto";
import { acpBridge, checkoutDir, claudeProjects } from "../../images/pylon/nexus-contract.ts";
import { secretsProfile } from "../guest-contract.ts";
import { shellQuote } from "../foundation/shell.ts";
import { badSeed, claudeProjectSlug, maxSeedBytes, notCarried, refusedSeed, type Handoff } from "../contract/handoff.ts";
import { codexProvider, isHarness, signInGranted, type HarnessDefinitions, type HarnessId } from "../protocol/harnesses.ts";
import { launchers } from "../probe/guest/launchers.ts";
import type { SecretGrant } from "../protocol/secret-grants.ts";
import type { ByteStream, StreamEnd } from "../protocol/streams.ts";
import type { ThreadId } from "../foundation/ids.ts";
import { beforeBytes, type TranscriptCursor } from "./claude-transcript.ts";
import type { WorkerHandoff } from "./claude-worker.ts";
import { Refusal } from "./refusal.ts";
import type { Registry } from "./registry.ts";

const cameFrom = ({ from }: Handoff) => `${from.host}:${from.path}`;

/** Why a thread whose worker waits for its seed takes no message, and what ends the wait. */
export const waitsForSeed = (thread: string, handoff: Handoff): string =>
  `thread ${thread} waits for its handoff from ${cameFrom(handoff)}, so its worker has not started and it takes no messages yet. \`nexus handoff\` there sends the checkout${handoff.conversation === undefined ? "" : " and the conversation"}, and run again it finishes a handoff that stopped halfway`;

/** The one line a handed-off thread's conversation starts with, in place of the turns its session had before. `label` is its worker's harness's. */
export const continuesFrom = (handoff: Handoff, label: string): string => handoff.conversation === undefined
  ? `This thread continues work from ${cameFrom(handoff)} in a new ${label} session.`
  : `This thread continues the ${label} session from ${cameFrom(handoff)}. Its earlier turns are in the session's own history and are not shown or counted here.`;

/**
 * A session's transcript under `projects`, Claude Code's folder of them, which in a pylon is the guest contract's
 * `claudeProjects`: in the folder of the pylon's checkout, named by the session Nexus picked.
 */
export const transcriptIn = (projects: string, session: string): string => `${projects}/${claudeProjectSlug(checkoutDir)}/${session}.jsonl`;

/**
 * The harnesses whose conversation a function of their own places in the pylon, in place of its files' paths under the
 * store, beside the `terminal` driver's other code. Claude Code resumes a session by its file's name, in the folder of
 * the directory it is launched in, so its transcript goes under the pylon checkout's folder, named by a session ID
 * Nexus picks at the start. That transcript is the one the control plane reads, which starts after what the seed wrote.
 */
const placedByCode: Readonly<Record<HarnessId, (session: string) => readonly string[]>> = {
  "claude-code": (session) => [transcriptIn(claudeProjects, session)],
};
const placementOf = (harness: HarnessId) => Object.hasOwn(placedByCode, harness) ? placedByCode[harness] : undefined;

/**
 * A program `node -e` runs on a Codex session's file as it lands, with the file's path, which points the two fields
 * that name its model provider at the pylon's and changes no other byte. Codex refuses to resume a session under a
 * provider other than the one it recorded, and a person's machine records `openai` (interrogate/handoff/codex.md). A
 * file whose header is not one it knows, or that `codex exec` made, which codex-acp does not list, is refused: it prints
 * why and exits refusedSeed, since the file stays what it is on a rerun.
 */
const codexProviderRewrite = String.raw`
const fs = require("node:fs");
const file = process.argv[1];
const provider = ${JSON.stringify(codexProvider)};
const bytes = fs.readFileSync(file);
const refuse = (why) => { console.log(why); process.exit(${refusedSeed}); };
const parse = (start, end) => { try { return JSON.parse(bytes.subarray(start, end).toString()); } catch { return undefined; } };
const edits = [];
function retarget(start, end, key, old) {
  const field = Buffer.from('"' + key + '":' + JSON.stringify(old));
  const at = bytes.indexOf(field, start);
  const again = at < 0 ? -1 : bytes.indexOf(field, at + 1);
  if (at < 0 || at >= end || (again >= 0 && again < end)) refuse("its " + key + " is not written once on its line as " + field + ", so it cannot be pointed at this pylon's provider, " + provider);
  edits.push([at + key.length + 3, at + field.length]);
}
const first = bytes.indexOf(10);
const header = first < 0 ? undefined : parse(0, first);
const meta = header?.type === "session_meta" ? header.payload : undefined;
if (typeof meta?.model_provider !== "string") refuse("its first line is not the session_meta of a Codex session that names its model_provider, so it cannot be pointed at this pylon's provider, " + provider);
if (meta.source === "exec") refuse("\x60codex exec\x60 made this session, and codex-acp, which runs a pylon's Codex, does not list such sessions, so it cannot resume there. A session of Codex's interactive terminal moves");
retarget(0, first, "model_provider", meta.model_provider);
const key = Buffer.from('"model_provider_id"');
for (let at = bytes.indexOf(key, first); at >= 0;) {
  const start = bytes.lastIndexOf(10, at) + 1;
  const next = bytes.indexOf(10, at);
  const end = next < 0 ? bytes.length : next;
  const record = parse(start, end);
  const settings = record?.type === "event_msg" && record.payload?.type === "thread_settings_applied" ? record.payload.thread_settings : undefined;
  if (typeof settings?.model_provider_id === "string") retarget(start, end, "model_provider_id", settings.model_provider_id);
  at = bytes.indexOf(key, end);
}
const out = fs.openSync(file, "w");
const put = (part) => { for (let done = 0; done < part.length;) done += fs.writeSync(out, part, done); };
let from = 0;
for (const [start, end] of edits) {
  put(bytes.subarray(from, start));
  put(Buffer.from(JSON.stringify(provider)));
  from = end;
}
put(bytes.subarray(from));
fs.closeSync(out);
`;

/** The harnesses whose files a program of their own rewrites as each lands, before anything in the pylon changes, beside the ones placed by code. */
const rewrittenByCode: Readonly<Record<HarnessId, string>> = { codex: codexProviderRewrite };
const rewriteOf = ({ conversation }: WorkerHandoff) =>
  conversation !== undefined && Object.hasOwn(rewrittenByCode, conversation.harness) ? rewrittenByCode[conversation.harness]! : "";

/**
 * The session a handoff's worker launches, picked at its start: a new one for a handoff of the checkout alone and for a
 * conversation its harness's function places, and the session's own ID for one whose files keep their names.
 */
export const handoffSession = ({ conversation }: Handoff): string =>
  conversation === undefined || placementOf(conversation.harness) !== undefined ? randomUUID() : conversation.session;

/**
 * Where each of a handoff's files lands in the pylon, in its order: an absolute path where its harness's function
 * places it, and otherwise its path under the store, as a path under the home of the user the seed's script runs as.
 */
export function placesOf(handoff: WorkerHandoff, known: HarnessDefinitions): readonly string[] {
  const { conversation } = handoff;
  if (conversation === undefined) return [];
  const placed = placementOf(conversation.harness);
  if (placed !== undefined) return placed(handoff.session);
  const store = Object.hasOwn(known, conversation.harness) ? known[conversation.harness]!.conversation?.store.path : undefined;
  if (store === undefined) throw new Refusal("conflict", `the handoff moves a ${conversation.harness} session, and this control plane's definition of ${conversation.harness} no longer says where its conversation goes`);
  return conversation.files.map(({ path }) => `${store}/${path}`);
}

/** The ACP server the seed starts to ask where a session of `harness` started: its worker's, when its files keep their places. */
function askedAgent(harness: HarnessId, known: HarnessDefinitions): readonly string[] | undefined {
  const worker = placementOf(harness) === undefined && Object.hasOwn(known, harness) ? known[harness]!.worker : undefined;
  return worker?.driver === "acp" ? worker.argv : undefined;
}

/**
 * A `--` and the command that prints the folder a handoff's session started in, which its agent's ACP server lists,
 * for a harness whose worker runs one and whose files keep their places. Nothing for any other.
 */
function recordedBy({ conversation }: WorkerHandoff, known: HarnessDefinitions): string[] {
  if (conversation === undefined) return [];
  const agent = askedAgent(conversation.harness, known);
  return agent === undefined ? [] : ["--", "node", acpBridge, "recorded", conversation.session, "--", ...agent];
}

/**
 * The login of a harness whose agent lists sessions only once signed in, the one its pylon's boot runs, which the seed
 * runs again before it changes anything, so a login that failed at boot fails the handoff with its own words. The seed's
 * shell is no login shell, so it first reads the granted secrets as the boot's login shell does. The handoff folder is
 * one more argument, which Antigravity's login trusts beside the checkout, so its terminal opens there without asking.
 * Nothing for any other harness.
 */
function loginOf({ conversation, from }: WorkerHandoff, known: HarnessDefinitions): string {
  if (conversation === undefined || !isHarness(conversation.harness) || !Object.hasOwn(known, conversation.harness)) return "";
  const login = known[conversation.harness]!.conversation?.listsSignedIn === true ? launchers[conversation.harness]?.login : undefined;
  return login === undefined ? "" : `[ ! -r ${secretsProfile} ] || . ${secretsProfile}; ${login} ${shellQuote(from.path)}`;
}

/**
 * Refuses a handoff whose seed would ask an agent that lists sessions only once signed in, when its pylon, booted with
 * `secrets`, is granted none of its sign-in grants (signInGranted), so no login there, at boot or in the seed, has a
 * token to write.
 */
export function checkSeedSignIn({ conversation }: Handoff, project: string, known: HarnessDefinitions, secrets: readonly SecretGrant[]): void {
  if (conversation === undefined || askedAgent(conversation.harness, known) === undefined) return;
  const definition = known[conversation.harness]!;
  const { signIn } = definition;
  if (definition.conversation?.listsSignedIn !== true || signIn === null || signInGranted(definition, secrets)) return;
  throw new Refusal("conflict", `the seed of this handoff asks ${definition.label} where its session started, and a pylon signs ${definition.label} in only through ${signIn.grants.map(({ name }) => name).join(" or ")}, which project ${project} does not grant its pylons. Grant project ${project} ${signIn.grants[0]!.name}, then hand off again`, "no-login");
}

/**
 * Applies a seed. $6 is how many bytes of each file's end the last line hashes, $7 the handoff folder, $8 the program
 * rewriteOf gives, or nothing, $9 the login loginOf gives, or nothing, which runs first, so a login that fails fails the
 * seed with exit 1 and what it printed before anything changes, each pair of arguments after it up to a `--` a file: its place, absolute or under $HOME,
 * and its bytes, and the arguments after the `--` the command recordedBy gives, if any. Its stdin is each file's bytes
 * in turn, and then a git pack to its end. Each file, once whole, is rewritten by the program, and one it refuses fails
 * the seed with the program's exit code, refusedSeed for a file that cannot land here, and what it printed. Nothing in
 * the pylon changes until all have come whole and been rewritten: the pack's objects are only added to the repository,
 * and each file waits beside its place as `<place>.seed`. Every exit removes those, a hangup's, an interrupt's, a
 * terminate's and a closed pipe's too, so a seed that fails leaves none. Then the checkout becomes the handed-off one:
 * `HEAD` at commit $3 on branch $2, the working tree tree $5's with every untracked file that is not ignored removed,
 * and the index tree $4's, the handoff folder becomes a link to the checkout, and each file moves into its place. The
 * link is made directly, and through `sudo -n` where that is refused: a pylon's user has `sudo`, and the local stack
 * runs as root without one. A handoff folder that is the checkout makes nothing, one inside the checkout fails the seed
 * with refusedSeed, and one that is already something else, or that the user it runs as cannot reach, with exit 1,
 * since the checkout changed. Then the command, once the files are in place, prints the folder the session started in,
 * which is made as the link is when it does not resolve, and an agent that lists no such session fails the seed with
 * exit 1. Applying it again gives the same state. Its last line is `seeded`, the
 * first file's bytes and the SHA-256 of its last $6, 0 and the empty hash for a handoff with no file, which is where the
 * control plane's readers of the first file start. stderr joins stdout, since a pipe carries only stdout.
 */
const applyScript = `exec 2>&1
set -eu
repo=$1 branch=$2 head=$3 index=$4 tree=$5 before=$6 from=$7 rewrite=$8 login=$9
shift 9
fail() { echo "nexus handoff: $1"; exit "\${2:-${badSeed}}"; }
seeds=
trap 'eval "rm -f -- $seeds"' EXIT
trap 'exit 1' HUP INT TERM PIPE
asRoot() { "$@" 2> /dev/null || sudo -n "$@"; }
cd "$repo"
git check-ref-format --branch "$branch" > /dev/null || fail "$branch is not a branch name git takes"
[ -z "$login" ] || said=$(sh -c "$login" 2>&1) || fail "the agent's login failed before anything here changed, so it cannot be asked where the session started: $said" 1
# Each pair up to a -- goes from the front of the list to its back, with its place made absolute. Then the -- is
# dropped and the command after it goes to the back too, so the files are first again.
files=0
for arg; do
  [ "$arg" != -- ] || break
  files=$((files + 1))
done
files=$((files / 2))
first= firstBytes=0 n=$files
while [ "$n" -gt 0 ]; do
  case $1 in /*) file=$1 ;; *) file=$HOME/$1 ;; esac
  bytes=$2
  shift 2
  mkdir -p "$(dirname "$file")"
  seeds="$seeds '$(printf '%s\\n' "$file.seed" | sed "s/'/'\\"'\\"'/g")'"
  (umask 077; head -c "$bytes" > "$file.seed")
  got=$(($(wc -c < "$file.seed")))
  [ "$got" -eq "$bytes" ] || fail "$file came as $got of $bytes bytes"
  [ -z "$rewrite" ] || why=$(node -e "$rewrite" "$file.seed") || fail "$file cannot land here: $why" $?
  [ -n "$first" ] || first=$file firstBytes=$bytes
  set -- "$@" "$file" "$bytes"
  n=$((n - 1))
done
n=$(($# - 2 * files))
[ "$n" -eq 0 ] || { shift; n=$((n - 1)); }
while [ "$n" -gt 0 ]; do
  set -- "$@" "$1"
  shift
  n=$((n - 1))
done
git index-pack --stdin > /dev/null || fail "the pack of the checkout's objects did not come whole"
for object in "$head^{commit}" "$index^{tree}" "$tree^{tree}"; do
  git cat-file -e "$object" || fail "the pack and the pylon's clone lack $object"
done
git checkout --quiet --force -B "$branch" "$head"
git read-tree --reset -u "$tree"
git clean -fdq
git read-tree "$index"
if [ "$from" != "$repo" ] && ! { [ -L "$from" ] && [ "$(readlink "$from")" = "$repo" ]; }; then
  case $from in "$repo"/*) fail "$from, the folder the handoff came from, is inside the pylon's checkout, so it cannot be a link to it" ${refusedSeed} ;; esac
  if [ -e "$from" ] || [ -L "$from" ]; then fail "$from, the folder the handoff came from, is already here and is not a link to $repo, so the paths under it cannot reach the checkout" 1; fi
  asRoot mkdir -p "$(dirname "$from")" || fail "could not make $(dirname "$from") for the link at $from" 1
  asRoot ln -s "$repo" "$from" || fail "could not link $from to $repo" 1
fi
[ -d "$from/.git" ] || fail "$from links to the checkout, but $(id -un) cannot reach it through the folders above it" 1
while [ "$files" -gt 0 ]; do
  mv -f "$1.seed" "$1"
  shift 2
  files=$((files - 1))
done
if [ $# -gt 0 ]; then
  recorded=$("$@") || fail "the agent did not say which folder the session started in, so it cannot resume here" 1
  if [ -n "$recorded" ] && [ ! -d "$recorded" ]; then
    asRoot mkdir -p "$recorded" || fail "could not make $recorded, the folder the session started in" 1
  fi
  [ -z "$recorded" ] || (cd "$recorded") || fail "$recorded is the folder the session started in, but $(id -un) cannot reach it" 1
fi
n=$((firstBytes < before ? firstBytes : before))
echo "seeded $firstBytes $({ [ -z "$first" ] || tail -c "$n" "$first"; } | sha256sum | cut -d' ' -f1)"
`;

/** A file of a seed: where it lands in the pylon, as placesOf says, and its bytes. */
export interface SeedFile { place: string; bytes: number }

/** The argv that applies `handoff`'s seed in the pylon, with its `files` in the handoff's order, among the harnesses `known`. */
export const applyArgv = (handoff: WorkerHandoff, branch: string, files: readonly SeedFile[], known: HarnessDefinitions): string[] => [
  "sh", "-c", applyScript, "nexus-handoff", checkoutDir, branch, handoff.git.head, handoff.git.index, handoff.git.worktree, String(beforeBytes), handoff.from.path, rewriteOf(handoff), loginOf(handoff, known),
  ...files.flatMap(({ place, bytes }) => [place, String(bytes)]), ...recordedBy(handoff, known),
];

/** Where the first file the apply script wrote ends, as its output says, or null when its last line is not the script's `seeded` of `first` bytes. */
export function seededBy(first: number, output: string): TranscriptCursor | null {
  const said = /^seeded (\d{1,15}) ([0-9a-f]{64})$/.exec(output.trimEnd().split("\n").at(-1) ?? "");
  if (said === null || Number(said[1]) !== first) return null;
  return { offset: first, skipping: false, before: said[2]! };
}

/**
 * Stores the seed the script's `output` says it applied, which ends the worker's wait, so its launch goes on the
 * node's next pass. Only a harness whose function placed its conversation has the worker's transcript start after
 * it, since an ACP worker's is its bridge's log. `label` is the worker's harness's. Throws when the output is not the
 * script's, or the worker no longer waits for a seed.
 */
export function recordSeed(registry: Pick<Registry, "threads" | "now">, thread: ThreadId, handoff: WorkerHandoff, files: readonly number[], output: string, label: string): void {
  const seeded = seededBy(files[0] ?? 0, output);
  if (seeded === null) throw new Error("the seed's script did not end with the line that says what it seeded");
  const { conversation } = handoff;
  const transcript = conversation !== undefined && placementOf(conversation.harness) !== undefined ? seeded : null;
  const at = registry.now();
  if (!registry.threads.seedClaudeWorker(thread, conversation === undefined ? null : seeded, transcript, { kind: "notice", at, tone: "info", text: continuesFrom(handoff, label) }, at)) throw new Error(`the worker of ${thread} no longer waits for a seed`);
}

/** What the pipe's client is told when the script ran but the control plane could not record its seed. */
export const unrecorded = 70;

/**
 * The seed's pipe as the exec route serves it: what the script prints goes to the client as it comes, so a person
 * reads git's own words for a failure. A script that exits 0 has applied the seed, which `record` then stores, given
 * what it printed last. The pipe's end waits for that, so a client told 0 finds the worker past its seed, and one
 * whose record failed is told `unrecorded`. A client that sends more than a seed may hold is dropped.
 */
export function seedPipe(stream: ByteStream, record: (output: string) => void, log: (message: string) => void): ByteStream {
  let sent = 0;
  let tail = "";
  const done = stream.done.then((end): StreamEnd => {
    if (end.kind !== "exited" || end.code !== 0) return end;
    try {
      record(tail);
      return end;
    } catch (err) {
      log(`a seed the pylon applied was not recorded: ${(err as Error).message}`);
      return { kind: "exited", code: unrecorded };
    }
  });
  return {
    async write(chunk) {
      sent += chunk.length;
      if (sent > maxSeedBytes) {
        stream.abort();
        throw new Error(`a seed is at most ${maxSeedBytes} bytes`);
      }
      await stream.write(chunk);
    },
    close: () => stream.close(),
    abort: () => stream.abort(),
    done,
    async *[Symbol.asyncIterator]() {
      for await (const chunk of stream) {
        // Only the script's last line is read, and it is short.
        tail = (tail + Buffer.from(chunk).toString("latin1")).slice(-4096);
        yield chunk;
      }
    },
  };
}

/**
 * The first prompt a handed-off session gets in the pylon: where it came from, where its paths are now, what came
 * along and what did not, and that the `nexus handoff` call it may have been running went through, since the
 * transcript it resumes from was copied while that call still ran and so records no result. Then the person's message.
 */
export const handoffPrompt = (handoff: Handoff, branch: string, message: string): string => [
  `This conversation was handed off to Nexus with \`nexus handoff\`. It began on ${handoff.from.host} in ${handoff.from.path}, and you now run in a Nexus pylon, a machine of this thread's own.`,
  `The repository is at ${checkoutDir} here. A path under ${handoff.from.path} earlier in this conversation still resolves here, and the checkout's own path is ${checkoutDir}.`,
  ...handoff.conversation === undefined || placementOf(handoff.conversation.harness) !== undefined ? [] : [
    `You may resume in the folder this session started in on ${handoff.from.host}. When that folder is outside ${handoff.from.path}, the work is not in it here: it is in ${checkoutDir}.`,
  ],
  `What came along: branch ${branch} at the same commit with its unpushed commits, the staged and unstaged changes, and the untracked files that are not ignored.`,
  `What did not: ${notCarried}. So dependencies and build output are what this pylon's setup made, and background processes and shells from before are gone.`,
  "If the last thing in this conversation is a `nexus handoff` command with no result, it succeeded: this is where it brought you. Do not run it again.",
  "",
  message,
].join("\n");
