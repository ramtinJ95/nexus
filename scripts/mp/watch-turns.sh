#!/usr/bin/env bash
# Returns when the agent of any thread ends a turn on a message it had not ended on before: done, asking, or answering
# a review round. watch.sh does not return for a builder that asks while its review runs, and such a review spends its
# rounds on the same finding, so run this beside it and read the builder's last message each time it returns.
# usage: scripts/mp/watch-turns.sh <thread>...
# Bounded: 180 polls of 30 s. NEXUS_CLI names the CLI when `nexus` is not on PATH, such as "node <clone>/src/cli/nexus.ts".
set -u
cli() { ${NEXUS_CLI:-nexus} "$@"; }
cd "${TMPDIR:-/tmp}" || exit 2
key_of() { printf '%s' "$1" | tr -c 'A-Za-z0-9_' '_'; }
# The newest reply without its tool calls, its records and the lines Nexus quoted to it.
tail_of() { cli conversation "$1" --last 1 2>/dev/null | grep -v '^\[tool\]\|^\[record\]\|^>' | sha256sum | cut -c1-16; }
working() { cli show "$1" 2>/dev/null | grep -q "^status: .*agent working"; }
for t in "$@"; do eval "last_$(key_of "$t")=\$(tail_of \"\$t\")"; done
for _ in $(seq 180); do
  sleep 30
  for t in "$@"; do
    working "$t" && continue
    now=$(tail_of "$t")
    prev=$(eval "printf '%s' \"\${last_$(key_of "$t")}\"")
    if [ "$now" != "$prev" ]; then echo "WHY: $t ended a turn with a new message"; exit 0; fi
  done
done
echo "WHY: timeout after 90 minutes"
