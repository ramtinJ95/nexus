/**
 * W8 of the plug-and-play plan, https://github.com/ramtinJ95/nexus/blob/5d4d63bf2685ddcda05e5599b1f34db2bd12f0b3/docs/explorations/plug-and-play.md#w8-rename-claude-to-worker-on-the-wire-and-in-the-registry, renames each name on the wire and in the registry that says `claude` where
 * any worker fits. Run it from the repository's root with `node scripts/rename-claude-worker.ts`. It prints each rule's
 * count of replacements and changes nothing on a second run, since no replacement matches its own rule.
 *
 * Names that mean Claude Code itself keep theirs: the `claude-code` harness ID, Claude's settings and hook files, the
 * Claude login and its grants, model IDs, the start request's `claude` brief, which W6 keeps as Claude Code's short
 * form, and prose about Claude Code. Internal identifiers and file names keep theirs too.
 *
 * The registry's migration in src/control/schema.ts and its test are written by hand, so neither is rewritten, nor are
 * the records of what was (the changelog, the plans under docs/explorations and the verification records).
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

interface Rule { name: string; pattern: RegExp; to: string; skip?: (path: string) => boolean }

/** A test that builds or rewinds a registry to a schema from before the rename names its old tables, so its SQL is edited by hand. */
const oldSchemaTests = new Set(["src/control/registry.test.ts", "src/control/pylon-agents-only.test.ts"]);

const rules: Rule[] = [
  // The registry's tables and index.
  { name: "index", pattern: /\bclaude_workers_starting\b/g, to: "workers_starting", skip: (p) => oldSchemaTests.has(p) },
  { name: "table workers", pattern: /\bclaude_workers\b/g, to: "workers", skip: (p) => oldSchemaTests.has(p) },
  { name: "tables worker_*", pattern: /\bclaude_(transcripts|entries|messages|senders)\b/g, to: "worker_$1", skip: (p) => oldSchemaTests.has(p) },

  // The transcript stream's route.
  { name: "route", pattern: /\/claude\/events\b/g, to: "/worker/events" },
  { name: "route key", pattern: /\bclaudeEvents\b/g, to: "workerEvents" },

  // The probe's commands.
  { name: "send outcome command", pattern: /\bsend-claude-outcome\b/g, to: "send-worker-outcome" },
  { name: "send command", pattern: /\bsend-claude\b/g, to: "send-worker" },
  { name: "interrupt command", pattern: /\binterrupt-claude\b/g, to: "interrupt-worker" },
  { name: "send outcomes", pattern: /\b(s|S)endClaudeOutcome(s?)\b/g, to: "$1endWorkerOutcome$2" },
  { name: "interrupt outcomes", pattern: /\b(i|I)nterruptClaudeOutcome(s?)\b/g, to: "$1nterruptWorkerOutcome$2" },

  // `nexus watch --json`'s lines.
  { name: "watch types", pattern: /"claude-(reset|entry)"/g, to: '"worker-$1"' },
  { name: "watch types in docs", pattern: /`claude-(reset|entry)`/g, to: "`worker-$1`" },

  // The worker conversation's types, served as they are. W1 kept ClaudeEntry as an alias until this change.
  { name: "entry alias", pattern: /^(export type \{ PromptSource, TranscriptImage) \} (from "..\/contract\/worker-entry.ts";)\n\/\*\* The name `WorkerEntry` had before[^\n]*\n^export type ClaudeEntry = WorkerEntry;\n/gm, to: "$1, WorkerEntry } $2\n" },
  { name: "rendered entry", pattern: /\bRenderedClaudeEntry\b/g, to: "RenderedWorkerEntry" },
  { name: "entry", pattern: /\bClaudeEntry\b/g, to: "WorkerEntry" },
  { name: "frame", pattern: /\bClaudeFrame\b/g, to: "WorkerFrame" },
  { name: "frames", pattern: /\bclaudeFrames\b/g, to: "workerFrames" },
  { name: "conversation", pattern: /\bClaudeConversation\b/g, to: "WorkerConversation" },
  { name: "conversation kind", pattern: /^(\s+kind: )"claude";$/gm, to: '$1"worker";' },
  { name: "conversation kind value", pattern: /\bkind: "claude", (session|view)\b/g, to: 'kind: "worker", $1' },
  { name: "conversation kind in docs", pattern: /(`WorkerConversation` for such a thread: `kind: )"claude"`/g, to: '$1"worker"`' },
  { name: "agent view kind", pattern: /\{ kind: "claude"; view: /g, to: '{ kind: "worker"; view: ' },
  { name: "agent view tests", pattern: /\b((?:view|read|served|got|shown)\??\.kind [!=]== )"claude"/g, to: '$1"worker"' },

  // ThreadDetail's worker, which `show --json` serves. The thread store's method of the same name is not the field.
  { name: "detail field", pattern: /(?<!threads\.|store\.|claude\.|function )\bclaudeWorker\b(?!\s*\()/g, to: "worker", skip: (p) => /\/(claude-worker|read-once|thread-store)\.ts$/.test(p) },

  // What a send to a worker answers.
  { name: "sent type", pattern: /\{ claude: ClaudeSent \}/g, to: "{ worker: ClaudeSent }" },
  { name: "sent value", pattern: /\{ claude: (stored\.result|typed\.sent) \}/g, to: "{ worker: $1 }" },
  { name: "sent read", pattern: /"claude" in (reply|sent)\b/g, to: '"worker" in $1' },
  { name: "sent field in docs", pattern: /(code 0 with its )`claude`( result)/g, to: "$1`worker`$2" },
  { name: "sent value in tests", pattern: /\{ claude: \{ session(:|,) /g, to: "{ worker: { session$1 " },
  { name: "sent field", pattern: /\b(reply|sent)\.claude\b/g, to: "$1.worker" },

  // A queued thread's and a pipeline item's worker.
  { name: "queued worker type", pattern: /\bworker: "harness" \| "claude";/g, to: 'worker: "harness" | "worker";' },
  { name: "queued worker value", pattern: /\bworker: claude \? "claude" : "harness"/g, to: 'worker: claude ? "worker" : "harness"' },
  { name: "queued worker in tests", pattern: /\bworker: "claude", (model|agent): /g, to: 'worker: "worker", $1: ' },
  { name: "queued worker read", pattern: /\b((?:[a-z]\.|item\.|queued\.)worker [!=]== )"claude"/g, to: '$1"worker"' },

  // A review's reviewers, stored in reviews.record and served with it, and the hold a worker reviewer's approval takes.
  { name: "second kind", pattern: /\b(second\??\.kind(?: [!=]== |, ))"claude"/g, to: '$1"worker"' },
  { name: "second kind extract", pattern: /(Review\["second"\]>, \{ kind: )"claude"/g, to: '$1"worker"' },
  { name: "second kind value", pattern: /\{ kind: "claude", rule: /g, to: '{ kind: "worker", rule: ' },
  { name: "second kind type", pattern: /\{ kind: "claude"; rule: /g, to: '{ kind: "worker"; rule: ' },
  { name: "reviewer kind", pattern: /\b(reviewerKind(?: [!=]== |: "harness" \| |: |: [^,]*\? "harness" : |, ))"claude"/g, to: '$1"worker"' },
  { name: "hold code", pattern: /\bclaude-approved\b/g, to: "worker-approved" },
  { name: "reviewer kind in docs", pattern: /`reviewerKind` is `harness` or `claude`/g, to: "`reviewerKind` is `harness` or `worker`" },
  { name: "second kind in docs", pattern: /\{ kind: "claude", rule, /g, to: '{ kind: "worker", rule, ' },

  // A failed worker's event.
  { name: "failure cause in docs", pattern: /`claude-worker`/g, to: "`worker`" },
  { name: "failure cause", pattern: /cause: "claude-worker"/g, to: 'cause: "worker"' },

  // The owner's first-prompt prefix, now keyed by harness.
  // setups.ts reads a stored setup's old key, and its test writes one, so both keep the old name where it is the key.
  { name: "prefix field", pattern: /\bclaudePromptPrefix\b/g, to: "promptPrefix", skip: (p) => /\/setups(\.test)?\.ts$/.test(p) },
  { name: "prefix limit", pattern: /\bmaxClaudePrefixChars\b/g, to: "maxPromptPrefixChars" },
  { name: "prefix check", pattern: /\bclaudePrefixFault\b/g, to: "promptPrefixFault" },
  { name: "prefix flag", pattern: /(--|")claude-prefix\b/g, to: "$1prompt-prefix" },
];

const roots = ["src", "images", "dev", "deploy", "docs", ".claude/skills", "README.md"];
const kept = (path: string) => path === "src/control/schema.ts" || path === "src/control/schema.test.ts" || path === "docs/changelog.md" || path.startsWith("docs/explorations/")
  || path.startsWith("docs/verification/") || path === "scripts/rename-claude-worker.ts" || /\.(png|jpe?g|gif|webp|gz|ico|woff2?)$/.test(path);

const files = execFileSync("git", ["ls-files", "-z", "--", ...roots], { encoding: "utf8" }).split("\0").filter((p) => p !== "" && !kept(p));
const counts = new Map<string, number>(rules.map((r) => [r.name, 0]));
let changed = 0;
for (const path of files) {
  const before = readFileSync(path, "utf8");
  let text = before;
  for (const rule of rules) {
    if (rule.skip?.(path)) continue;
    text = text.replace(rule.pattern, (...args) => {
      counts.set(rule.name, counts.get(rule.name)! + 1);
      const groups = args.slice(1, -2) as (string | undefined)[];
      return rule.to.replace(/\$(\d)/g, (_, n: string) => groups[Number(n) - 1] ?? "");
    });
  }
  if (text !== before) {
    writeFileSync(path, text);
    changed++;
  }
}
for (const [name, n] of counts) if (n > 0) console.log(`${String(n).padStart(5)}  ${name}`);
console.log(`${changed} files changed`);
