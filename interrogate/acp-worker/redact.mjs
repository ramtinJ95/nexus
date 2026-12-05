// Masks the account's subscription tier, which `session/new` and `session/load` answers carry in
// `_meta.antigravity.tier`, so a recorded log says what shape agy sends without naming the person's plan.
// Usage as a module: redact(msg). As a script: node redact.mjs <file.jsonl>... rewrites the files in place.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const masked = "<redacted>";

export function redact(msg) {
  const tier = msg?.result?._meta?.antigravity?.tier;
  if (tier && typeof tier === "object") {
    if ("id" in tier) tier.id = masked;
    if ("name" in tier) tier.name = masked;
  }
  return msg;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const file of process.argv.slice(2)) {
    const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    for (const line of lines) redact(line.msg);
    writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  }
}
