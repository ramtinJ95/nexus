#!/usr/bin/env bash
# W1 prototype: add the `usage` kind to the entry union, typecheck, then put the file back.
set -u
file=src/control/claude-transcript.ts
sed -i 's/^  | { kind: "turn"; at: number; durationMs: number }$/&\n  | { kind: "usage"; at: number; inputTokens: number; outputTokens: number }/' "$file"
grep -n 'kind: "usage"' "$file"
node_modules/.bin/tsc --noEmit
echo "tsc exit=$?"
git checkout -- "$file"
