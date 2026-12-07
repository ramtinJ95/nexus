// Runs scrub() of acp.mjs over every file in out/ again, for logs written before a scrub rule existed.
// Usage: node rescrub.mjs
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scrub } from "./acp.mjs";

const dir = new URL("./out/", import.meta.url).pathname;
for (const f of readdirSync(dir)) {
  const before = readFileSync(join(dir, f), "utf8");
  const after = scrub(before);
  if (after !== before) { writeFileSync(join(dir, f), after); console.log(`rewrote ${f}`); }
}
