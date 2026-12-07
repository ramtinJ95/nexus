#!/usr/bin/env bash
# Runs one scenario of probe.mjs under a timeout, keeps its console in out/<adapter>-<scenario>.txt,
# and lists any adapter, agent or sleep that is still running afterwards.
# Usage: [S0_RUN=<label>] interrogate/handoff/acp-adapters/run.sh <adapter> <scenario> [timeout seconds, default 900]
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$here/out"
timeout --kill-after=10 "${3:-900}" node "$here/probe.mjs" "$1" "$2" 2>&1 | tee "$here/out/$1-$2${S0_RUN:+-$S0_RUN}.txt"
status=${PIPESTATUS[0]}
[ "$status" -eq 124 ] && echo "HANG: $1 $2 hit the ${3:-900} s timeout" | tee -a "$here/out/$1-$2${S0_RUN:+-$S0_RUN}.txt"
echo "exit $status" >> "$here/out/$1-$2${S0_RUN:+-$S0_RUN}.txt"
left="$(ps -e -o pid=,args= | awk '$2 ~ /^\/tmp\/s0\// || ($2 ~ /node$/ && ($3 ~ /^\/tmp\/s0\// || $3 ~ /nexus-acp-bridge|nexus-outbox|nexus-pi-acp/)) || $2 == "pi" || ($2 ~ /node$/ && $3 ~ /bin\/pi$/) || $2 ~ /codex$/ || ($2 == "sleep" && $3 ~ /^(12|15|41|42|43)\./)')"
echo "${left:-nothing left running}"
exit "$status"
