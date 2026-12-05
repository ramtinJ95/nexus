// Describes a token file's shape without printing any value: format, key names, value types and lengths,
// the character classes a string uses, and for a time value whether it is past or future and by how long.
import { readFileSync } from "node:fs";

const file = process.argv[2];
const raw = readFileSync(file);
const classes = (s) => {
  const c = [];
  if (/[a-z]/.test(s)) c.push("a-z");
  if (/[A-Z]/.test(s)) c.push("A-Z");
  if (/[0-9]/.test(s)) c.push("0-9");
  const other = [...new Set(s.replace(/[A-Za-z0-9]/g, ""))].sort().join("");
  if (other) c.push(`other:${JSON.stringify(other)}`);
  return c.join(" ");
};
const human = (ms) => {
  const a = Math.abs(ms) / 1000;
  return a < 3600 ? `${Math.round(a / 60)} min` : a < 86400 * 2 ? `${(a / 3600).toFixed(1)} h` : `${(a / 86400 / 365.25).toFixed(1)} years`;
};
const when = (v) => {
  let t;
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v)) t = Date.parse(v);
  else if (typeof v === "number" && v > 1e9 && v < 1e10) t = v * 1000;
  else if (typeof v === "number" && v > 1e12 && v < 1e13) t = v;
  if (t === undefined || Number.isNaN(t)) return "";
  const d = t - Date.now();
  return ` time, ${d >= 0 ? "future" : "past"} by ${human(d)}`;
};
const describe = (v, path) => {
  if (v === null) return console.log(`${path}: null`);
  if (Array.isArray(v)) {
    console.log(`${path}: array of ${v.length}`);
    v.forEach((x, i) => describe(x, `${path}[${i}]`));
    return;
  }
  if (typeof v === "object") {
    console.log(`${path || "(root)"}: object with ${Object.keys(v).length} keys`);
    for (const [k, x] of Object.entries(v)) describe(x, path ? `${path}.${k}` : k);
    return;
  }
  if (typeof v === "string") {
    const dotParts = v.split(".").length;
    console.log(`${path}: string, length ${v.length}, chars ${classes(v)}${dotParts === 3 && v.startsWith("eyJ") ? ", three dot-separated parts like a JWT" : ""}${when(v)}`);
    return;
  }
  console.log(`${path}: ${typeof v}${typeof v === "number" ? `, ${String(v).length} digits` : ""}${when(v)}`);
};

console.log(`${raw.length} bytes, first byte ${raw[0] === 0x7b ? "'{'" : `0x${raw[0].toString(16)}`}, ${raw.every((b) => b === 9 || b === 10 || b === 13 || (b >= 32 && b < 127)) ? "printable ASCII" : "binary"}`);
try {
  describe(JSON.parse(raw.toString("utf8")), "");
  console.log("format: JSON");
} catch {
  console.log("format: not JSON");
}
