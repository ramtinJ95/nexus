// Fails when a recorded log could identify the account: an email address, a Google token,
// or the name or email that git is configured with on this machine.
// Usage: node check-logs.mjs [dir]   (defaults to out/)
import { readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const dir = process.argv[2] ?? new URL("./out/", import.meta.url).pathname;
const git = (key) => {
  try {
    return execFileSync("git", ["config", key], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
};
const personal = [git("user.email"), ...git("user.name").split(/\s+/)].filter((w) => w.length >= 3);

const patterns = [
  ["email address", /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
  ["Google access token", /ya29\.[A-Za-z0-9_-]+/],
  ["Google refresh token", /\b1\/\/[A-Za-z0-9_-]{20,}/],
  ["JWT", /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./],
  ["API key", /AIza[0-9A-Za-z_-]{30,}/],
  ["unmasked subscription tier", /"tier":\{[^}]*"(?:id|name)":"(?!<redacted>)/],
  ...personal.map((w) => ["git identity", new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")]),
];

let findings = 0;
for (const file of readdirSync(dir).filter((f) => f.endsWith(".jsonl") || f.endsWith(".txt") || f.endsWith(".json"))) {
  readFileSync(join(dir, file), "utf8").split("\n").forEach((line, i) => {
    for (const [label, re] of patterns) {
      if (re.test(line)) {
        findings++;
        console.log(`${file}:${i + 1}: ${label}`);
      }
    }
  });
}
console.log(findings === 0 ? "clean" : `${findings} finding(s)`);
process.exit(findings === 0 ? 0 : 1);
