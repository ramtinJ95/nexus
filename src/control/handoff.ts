/**
 * The control plane's side of a handoff (contract/handoff.ts): the first prompt its Claude worker is launched with,
 * and the seed, which runs one script of the control plane's in the pylon over a raw pipe. The client only sends
 * bytes down that pipe. Every path the script touches comes from the guest contract, and every value a client gave,
 * parsed when the thread started, reaches it as an argument of its own, never as shell text.
 */
import { checkoutDir, claudeProjects } from "../../images/pylon/nexus-contract.ts";
import { claudeProjectSlug, maxSeedBytes, type Handoff } from "../contract/handoff.ts";
import type { ByteStream, StreamEnd } from "../protocol/streams.ts";
import { beforeBytes, type TranscriptCursor } from "./claude-transcript.ts";

/** What a handoff's worker keeps of its start: where it came from, the git state its seed applies, and the session Nexus picked for it. */
export interface WorkerHandoff extends Handoff { session: string }

/** Where the seed writes the transcript: Claude Code's folder for the pylon's checkout, under the session Nexus picked. */
export const seededTranscript = (session: string): string => `${claudeProjects}/${claudeProjectSlug(checkoutDir)}/${session}.jsonl`;

/** What the script exits with when what came down the pipe is not what the start named, which a rerun of the handoff sends again. */
const badSeed = 65;

/**
 * Applies a seed. Its stdin is the transcript, $7 bytes of it, and then a git pack to its end. Nothing in the pylon
 * changes until both have come whole: the pack's objects are only added to the repository, and the transcript waits
 * beside its place. Then the checkout becomes the handed-off one: `HEAD` at commit $3 on branch $2, the working tree
 * tree $5's with every untracked file that is not ignored removed, and the index tree $4's. Applying it again gives
 * the same state. Its last line is `seeded`, the transcript's bytes and the SHA-256 of its last $8, which is where
 * the control plane's readers of the transcript start. stderr joins stdout, since a pipe carries only stdout.
 */
const applyScript = `exec 2>&1
set -eu
repo=$1 branch=$2 head=$3 index=$4 tree=$5 file=$6 bytes=$7 before=$8
fail() { echo "nexus handoff: $1"; exit ${badSeed}; }
cd "$repo"
mkdir -p "$(dirname "$file")"
tmp=$file.seed
(umask 077; head -c "$bytes" > "$tmp")
got=$(($(wc -c < "$tmp")))
[ "$got" -eq "$bytes" ] || fail "the transcript came as $got of $bytes bytes"
git index-pack --stdin > /dev/null || fail "the pack of the checkout's objects did not come whole"
for object in "$head^{commit}" "$index^{tree}" "$tree^{tree}"; do
  git cat-file -e "$object" || fail "the pack and the pylon's clone lack $object"
done
git checkout --quiet --force -B "$branch" "$head"
git read-tree --reset -u "$tree"
git clean -fdq
git read-tree "$index"
mv -f "$tmp" "$file"
n=$((bytes < before ? bytes : before))
echo "seeded $bytes $(tail -c "$n" "$file" | sha256sum | cut -d' ' -f1)"
`;

/** The argv that applies `handoff`'s seed in the pylon, whose transcript is `transcript` bytes. */
export const applyArgv = (handoff: WorkerHandoff, branch: string, transcript: number): string[] => [
  "sh", "-c", applyScript, "nexus-handoff", checkoutDir, branch, handoff.git.head, handoff.git.index, handoff.git.worktree,
  seededTranscript(handoff.session), String(transcript), String(beforeBytes),
];

/** Where the readers of a seeded transcript start: after the imported bytes, which no reader counts as the thread's own. */
export interface Seeded { path: string; cursor: TranscriptCursor }

/** What the apply script's output says it seeded, or null when its last line is not the script's `seeded` of `transcript` bytes. */
export function seededBy(handoff: WorkerHandoff, transcript: number, output: string): Seeded | null {
  const said = /^seeded (\d{1,15}) ([0-9a-f]{64})$/.exec(output.trimEnd().split("\n").at(-1) ?? "");
  if (said === null || Number(said[1]) !== transcript) return null;
  return { path: seededTranscript(handoff.session), cursor: { offset: transcript, skipping: false, before: said[2]! } };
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

/** What a handoff does not carry, as the first prompt, the command's output and the docs say it. */
export const notCarried = "ignored files, anything outside the repository, stashes, other local branches, submodule working trees, the session's tool-results and subagents folders, and the machine's environment";

/**
 * The first prompt a handed-off session gets in the pylon: where it came from, where its paths are now, what came
 * along and what did not, and that the `nexus handoff` call it may have been running went through, since the
 * transcript it resumes from was copied while that call still ran and so records no result. Then the person's message.
 */
export const handoffPrompt = (handoff: Handoff, branch: string, message: string): string => [
  `This conversation was handed off to Nexus with \`nexus handoff\`. It began on ${handoff.from.host} in ${handoff.from.path}, and you now run in a Nexus pylon, a machine of this thread's own.`,
  `The repository is at ${checkoutDir} here. A path under ${handoff.from.path} earlier in this conversation is the same path under ${checkoutDir} now.`,
  `What came along: branch ${branch} at the same commit with its unpushed commits, the staged and unstaged changes, and the untracked files that are not ignored.`,
  `What did not: ${notCarried}. So dependencies and build output are what this pylon's setup made, and background processes and shells from before are gone.`,
  "If the last thing in this conversation is a `nexus handoff` command with no result, it succeeded: this is where it brought you. Do not run it again.",
  "",
  message,
].join("\n");
