import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { tempDir } from "../../test-support/kit.ts";
import { codexModel, launchers } from "./launchers.ts";

const run = promisify(execFile);

test("Codex's boot login writes its provider, trust and session hook between markers, keeps the rest of config.toml, and gives the same file at every boot", async (t) => {
  const home = await tempDir("nexus-codex-login-", t);
  const file = join(home, ".codex", "config.toml");
  await mkdir(join(home, ".codex"));
  await writeFile(file, 'model = "o3"\napproval_policy = "never"\n\n[projects."/home/user/workspace/repo"]\ntrust_level = "untrusted"\n\n[mcp_servers.docs]\ncommand = "docs-mcp"\n');
  const login = () => run("bash", ["-c", launchers.codex!.login!], { env: { ...process.env, HOME: home, NEXUS_CHATGPT_TOKEN: "made-up-placeholder" } });
  assert.match((await login()).stdout, /codex: its model provider sends NEXUS_CHATGPT_TOKEN/);
  const once = await readFile(file, "utf8");
  await login();
  assert.equal(await readFile(file, "utf8"), once, "a second boot gives the same file");
  const lines = once.split("\n");
  const count = (line: string) => lines.filter((l) => l === line).length;
  assert.equal(count(`model = "${codexModel}"`), 1);
  assert.equal(count('model = "o3"'), 0, "Nexus's model takes the place of the person's");
  assert.equal(count('approval_policy = "never"'), 1, "a key Nexus does not own stays");
  assert.ok(lines.indexOf(`model = "${codexModel}"`) < lines.findIndex((l) => l.startsWith("[")), "the top-level keys come before any table");
  assert.equal(count("[mcp_servers.docs]"), 1);
  assert.equal(count('[projects."/home/user/workspace/repo"]'), 1);
  assert.equal(count('trust_level = "untrusted"'), 0, "the checkout is trusted, so Codex asks nothing before its first prompt");
  assert.equal(count('env_key = "NEXUS_CHATGPT_TOKEN"'), 1);
  assert.equal(count("[[hooks.SessionStart]]"), 1);
  assert.ok(!once.includes("made-up-placeholder"), "the file names the variable, never its value");
});

test("Codex's boot login leaves config.toml as it is when the pylon has no ChatGPT grant", async (t) => {
  const home = await tempDir("nexus-codex-login-", t);
  const { NEXUS_CHATGPT_TOKEN: _, ...env } = process.env;
  const failed = await run("bash", ["-c", launchers.codex!.login!], { env: { ...env, HOME: home } }).then(() => null, (err: { code: number; stdout: string }) => err);
  assert.equal(failed?.code, 1);
  assert.match(failed!.stdout, /NEXUS_CHATGPT_TOKEN is not set, so ~\/\.codex\/config\.toml is left as it is/);
});
