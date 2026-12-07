// Fails when a file in out/ could name a person, an account or a whole session: an email address, a token, the
// git identity of this machine, an account or user ID field, the pylon's secret placeholders, or a full UUID.
// Grown from ../../acp-worker/check-logs.mjs. Usage: node check-logs.mjs [dir]
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2] ?? new URL("./out/", import.meta.url).pathname;
const git = (key) => { try { return execFileSync("git", ["config", key], { encoding: "utf8" }).trim(); } catch { return ""; } };
const literal = (w) => new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
const personal = [git("user.email"), ...git("user.name").split(/\s+/)].filter((w) => w.length >= 3);
const secrets = ["GH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "NEXUS_CHATGPT_TOKEN"].map((k) => process.env[k]).filter((v) => typeof v === "string" && v.length >= 8);

const patterns = [
  ["email address", /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
  ["JWT", /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./],
  ["bearer token", /Bearer\s+(?!<secret>)[A-Za-z0-9._-]{8,}/i],
  ["API key", /\bsk-[A-Za-z0-9_-]{10,}/],
  ["account or user ID field", /"(?:creator_)?(?:account|user)_?id"\s*:\s*"(?!<)/i],
  ["full UUID", /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i],
  ...secrets.map((s) => ["secret placeholder", literal(s)]),
  ...personal.map((w) => ["git identity", literal(w)]),
];

let findings = 0;
for (const file of readdirSync(dir)) {
  readFileSync(join(dir, file), "utf8").split("\n").forEach((line, i) => {
    for (const [label, re] of patterns) if (re.test(line)) { findings++; console.log(`${file}:${i + 1}: ${label}`); }
  });
}
console.log(findings === 0 ? "clean" : `${findings} finding(s)`);
process.exit(findings === 0 ? 0 : 1);
