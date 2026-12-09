/** The existing reader on a log of WorkerEntry lines, as W4's bridge appends them: does the cursor follow, and what does it parse? */
import { localPipes } from "../../src/test-support/fake-guest.ts";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTranscript, transcriptStart } from "../../src/control/claude-transcript.ts";

const dir = mkdtempSync(join(tmpdir(), "worker-log-"));
const session = "41089898-95a7-4b97-a4c4-c20a199b98e6";
mkdirSync(join(dir, "workers"));
const file = join(dir, "workers", `${session}.jsonl`);
const { open } = localPipes();
const line = (entry: object) => JSON.stringify(entry) + "\n";
try {
  writeFileSync(file, line({ kind: "prompt", at: 1, text: "hi", from: "person" }) + line({ kind: "reply", at: 2, text: "hello" }));
  // The folder the bridge writes, as the reader's `projects`.
  console.log("workers/<session>.jsonl ->", JSON.stringify(await readTranscript(open, session, transcriptStart, null, join(dir, "workers"))));
  // One folder up, so the reader's "$1"/*/"$0".jsonl finds it.
  const first = await readTranscript(open, session, transcriptStart, null, dir);
  console.log("found from the parent ->", JSON.stringify(first?.entries));
  appendFileSync(file, line({ kind: "turn", at: 3, durationMs: 9 }) + '{"kind":"reply","at":4,"te');
  const second = await readTranscript(open, session, first!.cursor, null, dir);
  console.log("after an append and a partial line ->", JSON.stringify(second?.entries), "offset", second?.cursor.offset, "reset", second?.reset);
} finally { rmSync(dir, { recursive: true, force: true }); }
