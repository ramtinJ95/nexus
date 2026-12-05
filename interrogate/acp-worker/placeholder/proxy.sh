#!/usr/bin/env bash
# Starts the recording proxy in the background and prints its PID. Its output goes through a mask for long tokens.
export AGY_D_TOKEN_FILES="real=/home/user/.gemini/antigravity-cli/antigravity-oauth-token:test=/tmp/agy-d/home-b/.gemini/antigravity-cli/antigravity-oauth-token:made-up=/tmp/agy-d/home-c/.gemini/antigravity-cli/antigravity-oauth-token"
[ -f /tmp/agy-d/strings.txt ] || strings -n 8 /home/user/.local/bin/agy > /tmp/agy-d/strings.txt
export AGY_D_CLIENT_SECRETS="$(grep -o -E 'GOCSPX-[A-Za-z0-9_-]{28}' /tmp/agy-d/strings.txt | sort -u | paste -sd,)"
mkdir -p /tmp/agy-d/mitm; touch /tmp/agy-d/proxy.log
( mitmdump -q --set confdir=/tmp/agy-d/mitm --listen-host 127.0.0.1 -p 8899 \
    --set ssl_verify_upstream_trusted_ca="$NODE_EXTRA_CA_CERTS" -s "$(dirname "$0")/where.py" 2>&1 \
  | sed -u -E "s/[A-Za-z0-9_-]{40,}/<masked>/g" > /tmp/agy-d/proxy.log ) &
echo $!
