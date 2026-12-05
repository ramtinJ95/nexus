// Every backticked repo path the plan names, with whether it exists at this commit. New files the plan marks "new" are listed apart.
import { existsSync, readFileSync } from "node:fs";
const plan = readFileSync("docs/explorations/plug-and-play.md", "utf8");
const seen = new Map();
for (const [i, line] of plan.split("\n").entries()) {
  for (const m of line.matchAll(/`((?:src|images|deploy|docs|scripts|interrogate|\.claude)\/[\w./@-]*\w\/?)`(,? (?:and `[^`]+`, )?(?:both )?new)?/g)) {
    const path = m[1];
    const isNew = /`[^`]*`,? new|both new|, new\b/.test(line.slice(m.index, m.index + m[0].length + 40)) && /new/.test(line.slice(m.index + m[1].length, m.index + m[1].length + 60));
    if (!seen.has(path)) seen.set(path, { line: i + 1, isNew });
  }
}
const missing = [...seen].filter(([path]) => !existsSync(path));
console.log(`${seen.size} paths named, ${missing.length} do not exist:`);
for (const [path, { line, isNew }] of missing) console.log(`  line ${line}: ${path}${isNew ? "  (marked new nearby)" : ""}`);
