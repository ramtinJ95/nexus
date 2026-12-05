// Reports the hosts a run looked up, whether the pylon's egress allowlist has each,
// and every line in agy's log that shows a policy refusal. The capture sees every process on the
// pylon, Claude Code included, so each host also says whether the agy binary names it.
// Usage: node hosts.mjs <tcpdump-dns.txt> <agy.log>
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const allowed = new Set(
  readFileSync(new URL("./egress-allowlist.txt", import.meta.url), "utf8").split("\n").map((l) => l.trim()).filter(Boolean),
);
const [dnsPath, agyLogPath] = process.argv.slice(2);

const looked = new Set();
for (const line of readFileSync(dnsPath, "utf8").split("\n")) {
  const m = line.match(/ (?:A|AAAA)\? ([^ ]+?)\.? \(/);
  if (m) looked.add(m[1].toLowerCase());
}
const agyBinary = readFileSync(process.env.AGY_BIN ?? join(homedir(), ".local/bin/agy"));
console.log("hosts looked up:");
for (const host of [...looked].sort()) {
  const source = agyBinary.includes(host) ? "named by agy" : "not in agy binary";
  console.log(`  ${allowed.has(host) ? "allowed" : "REFUSED"} ${host} (${source})`);
}

const refusals = existsSync(agyLogPath)
  ? readFileSync(agyLogPath, "utf8").split("\n").filter((l) => /blocked by policy|\b403\b/.test(l))
  : [];
console.log(`agy log lines with 403 or "blocked by policy": ${refusals.length}`);
for (const host of new Set(refusals.flatMap((l) => [...l.matchAll(/blocked by policy: ([a-z0-9.-]+)/g)].map((m) => m[1])))) {
  console.log(`  refused per agy log: ${host}`);
}
