// Starts `agy acp --login` in an empty HOME, reads the sign-in link it prints, stops it, and describes the link.
// The state and the code challenge are masked: only their length is printed.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";

const home = mkdtempSync("/tmp/agy-d/login-home-");
const child = spawn("/home/user/.local/bin/agy", ["acp", "--login", "--log-file", `${home}/login.log`], {
  env: { ...process.env, HOME: home },
  stdio: ["pipe", "pipe", "pipe"],
});
let out = "";
const done = new Promise((resolve) => {
  const onData = (d) => {
    out += d;
    if (/https:\/\/accounts\.google\.com\S+/.test(out) && /paste/i.test(out)) resolve();
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  setTimeout(resolve, 20_000).unref();
});
await done;
child.kill("SIGTERM");
await new Promise((r) => child.on("exit", r));
rmSync(home, { recursive: true, force: true });

const link = new URL(out.match(/https:\/\/accounts\.google\.com\S+/)[0]);
const masked = new Set(["state", "code_challenge"]);
console.log(`endpoint: ${link.origin}${link.pathname}`);
for (const [k, v] of link.searchParams) {
  if (masked.has(k)) console.log(`${k}: <masked, length ${v.length}>`);
  else if (k === "scope") console.log(`scope:\n${v.split(" ").map((s) => `  ${s}`).join("\n")}`);
  else console.log(`${k}: ${v}`);
}
console.log(`waits for a pasted code: ${/paste/i.test(out)}`);
console.log(`empty HOME removed: ${home}`);
