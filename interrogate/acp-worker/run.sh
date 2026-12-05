#!/usr/bin/env bash
# Runs one probe scenario while tcpdump records DNS lookups, then reports the hosts it looked up,
# which of them the pylon's egress allowlist lacks, and any 403 that agy logged.
# Usage: interrogate/acp-worker/run.sh <scenario> [arg]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
export AGY_LOG_DIR="${AGY_LOG_DIR:-/tmp/acp-agy-logs}"
mkdir -p "$here/out" "$AGY_LOG_DIR"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
dns="$AGY_LOG_DIR/dns-$1-$stamp.txt"

sudo tcpdump -i any -n -l 'udp port 53 or tcp port 53' > "$dns" 2>/dev/null &
tcpdump_pid=$!
sleep 1
node "$here/probe.mjs" "$@" | tee "$AGY_LOG_DIR/console-$1-$stamp.txt"
sleep 2
sudo kill "$tcpdump_pid" 2>/dev/null || true
wait "$tcpdump_pid" 2>/dev/null || true

run_log="$(ls -t "$here"/out/"$1"-*.jsonl | head -1)"
hosts="${run_log%.jsonl}.hosts.txt"
node "$here/hosts.mjs" "$dns" "$AGY_LOG_DIR/$(basename "${run_log%.jsonl}").log" > "$hosts"
cat "$hosts"
