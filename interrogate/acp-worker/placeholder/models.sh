#!/usr/bin/env bash
# Runs `agy models` in the given home through the recording proxy and prints the exit code, model count,
# agy's sign-in messages, the proxy's record, and whether the token file changed.
home=$1; label=$2
[ -f /tmp/agy-d/mitm/bundle.pem ] || cat /run/gondolin/ca-certificates.crt /tmp/agy-d/mitm/mitmproxy-ca-cert.pem > /tmp/agy-d/mitm/bundle.pem
f="$home/.gemini/antigravity-cli/antigravity-oauth-token"
before=$(sha256sum "$f" 2>/dev/null | cut -c1-16)
off=$(stat -c %s /tmp/agy-d/proxy.log)
HOME="$home" HTTPS_PROXY=http://127.0.0.1:8899 HTTP_PROXY=http://127.0.0.1:8899 NO_PROXY=localhost,127.0.0.1 \
  AGY_CA_CERT=/tmp/agy-d/mitm/mitmproxy-ca-cert.pem SSL_CERT_FILE=/tmp/agy-d/mitm/bundle.pem timeout 90 strace -f -qq -e trace=connect -e signal=none -o "/tmp/agy-d/$label.connect" /home/user/.local/bin/agy --log-file "/tmp/agy-d/$label.log" models \
  </dev/null > "/tmp/agy-d/$label.out" 2>&1
echo "agy models rc=$? output lines=$(wc -l < "/tmp/agy-d/$label.out")"
grep -v -E '^gemini|^claude' "/tmp/agy-d/$label.out" | head -3
sleep 1
echo "proxy record:"; tail -c +$((off+1)) /tmp/agy-d/proxy.log | tr -d "\000"
after=$(sha256sum "$f" 2>/dev/null | cut -c1-16 || echo gone)
echo "token file: before ${before:-none}, after ${after:-gone}, $( [ "$before" = "$after" ] && echo unchanged || echo CHANGED)"
