#!/usr/bin/env bash
# W1 prototype: add the `usage` kind to the entry union, typecheck, then put the file back.
set -u
file=src/control/claude-transcript.ts
git diff --quiet -- "$file" || { echo "$file has unstaged edits, which the closing git checkout would discard" >&2; exit 1; }
sed -i 's/^  | { kind: "turn"; at: number; durationMs: number }$/&\n  | { kind: "usage"; at: number; inputTokens: number; outputTokens: number }/' "$file"
grep -n 'kind: "usage"' "$file"
node_modules/.bin/tsc --noEmit
echo "tsc exit=$?"
git checkout -- "$file"
