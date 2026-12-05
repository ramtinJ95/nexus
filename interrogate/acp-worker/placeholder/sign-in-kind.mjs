// Prints the real file's auth_method only if it is a literal string in the agy binary, so it is an enum and not account data.
import { readFileSync } from "node:fs";
const v = JSON.parse(readFileSync("/home/user/.gemini/antigravity-cli/antigravity-oauth-token", "utf8")).auth_method;
const bin = readFileSync("/home/user/.local/bin/agy");
const count = (s) => { let n = 0, i = -1; while ((i = bin.indexOf(s, i + 1)) >= 0) n++; return n; };
const quoted = count(`"${v}"`), plain = count(v);
console.log(/^[a-z]+$/.test(v) && plain > 0 ? `auth_method is "${v}", which appears ${plain} times in the binary (${quoted} times in quotes)` : `auth_method is not a plain literal of the binary; length ${v.length}`);
