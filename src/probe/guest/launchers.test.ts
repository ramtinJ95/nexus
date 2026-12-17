import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { tempDir } from "../../test-support/kit.ts";
import { checkoutDir } from "../../../images/pylon/nexus-contract.ts";
import { codexModel, harnessLoginCommand } from "../../protocol/harnesses.ts";
import { tokenPlaceholder } from "../../pylon-vm/chatgpt-login.ts";

const run = promisify(execFile);

/** Isolated PATH with a stub `codex`, which counts its runs in `home`/codex-runs, so host installs never interfere with boot login tests. */
async function stubCodex(home: string, exitCode = 0): Promise<string> {
  const bin = join(home, "bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "codex"), `#!/bin/sh\necho "$*" >> ${join(home, "codex-runs")}\nexit ${exitCode}\n`, { mode: 0o755 });
  return `${bin}:${process.env.PATH}`;
}
const codexRuns = (home: string) => readFile(join(home, "codex-runs"), "utf8").then((text) => text.split("\n").filter(Boolean).length, () => 0);

test("Codex's boot login writes its provider, trust and session hook between markers, keeps the rest of config.toml, and gives the same file at every boot", async (t) => {
  const home = await tempDir("nexus-codex-login-", t);
  const path = await stubCodex(home);
  const file = join(home, ".codex", "config.toml");
  await mkdir(join(home, ".codex"));
  await writeFile(file, 'model = "o3"\napproval_policy = "never"\n\n[projects."/home/user/workspace/repo"]\ntrust_level = "untrusted"\n\n[mcp_servers.docs]\ncommand = "docs-mcp"\n');
  const login = () => run("bash", ["-c", harnessLoginCommand("codex")!], { env: { ...process.env, HOME: home, PATH: path, NEXUS_CHATGPT_TOKEN: "made-up-placeholder" } });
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

test("pi's boot login trusts the checkout in trust.json, keeps every other decision, and gives the same file at every boot", async (t) => {
  const home = await tempDir("nexus-pi-login-", t);
  const file = join(home, ".pi", "agent", "trust.json");
  await mkdir(join(home, ".pi", "agent"), { recursive: true });
  await writeFile(file, JSON.stringify({ "/elsewhere": false, [checkoutDir]: false }));
  const login = () => run("bash", ["-c", harnessLoginCommand("pi")!], { env: { ...process.env, HOME: home, NEXUS_CHATGPT_TOKEN: tokenPlaceholder("nexus-chatgpt-account-0123") } });
  assert.match((await login()).stdout, /pi: trusts the checkout/);
  const once = await readFile(file, "utf8");
  assert.deepEqual(JSON.parse(once), { "/elsewhere": false, [checkoutDir]: true }, "the checkout is trusted and another path's decision stays");
  await login();
  assert.equal(await readFile(file, "utf8"), once, "a second boot gives the same file");
});

test("Codex's boot login has Codex read only a config.toml that changed and holds the person's own TOML", async (t) => {
  const home = await tempDir("nexus-codex-login-", t);
  const path = await stubCodex(home);
  const file = join(home, ".codex", "config.toml");
  const login = () => run("bash", ["-c", harnessLoginCommand("codex")!], { env: { ...process.env, HOME: home, PATH: path, NEXUS_CHATGPT_TOKEN: "made-up-placeholder" } });
  assert.match((await login()).stdout, /codex: its model provider sends NEXUS_CHATGPT_TOKEN/);
  assert.equal(await codexRuns(home), 0, "a file of Nexus's part alone is not read");
  await writeFile(file, `${await readFile(file, "utf8")}\n[mcp_servers.docs]\ncommand = "docs-mcp"\n`);
  await login();
  assert.equal(await codexRuns(home), 1, "a file with the person's TOML in it is read");
  const written = await stat(file);
  assert.match((await login()).stdout, /codex: its model provider sends NEXUS_CHATGPT_TOKEN/);
  assert.equal(await codexRuns(home), 1, "a wake that finds the file as it would write it reads nothing");
  assert.deepEqual([(await stat(file)).ino, (await stat(file)).mtimeMs], [written.ino, written.mtimeMs], "and writes nothing");
});

test("Codex's SessionStart hook labels its terminal with the session it reads on its stdin, and does nothing outside a Herdr Core terminal", async (t) => {
  const home = await tempDir("nexus-codex-hook-", t);
  await run("bash", ["-c", harnessLoginCommand("codex")!], { env: { ...process.env, HOME: home, PATH: await stubCodex(home), NEXUS_CHATGPT_TOKEN: "made-up-placeholder" } });
  const hook = /^command = '''(.*)'''$/m.exec(await readFile(join(home, ".codex", "config.toml"), "utf8"))![1]!;
  assert.ok(!hook.includes("node"), "the hook starts no Node");
  await writeFile(join(home, "bin", "herdr-core"), `#!/bin/sh\necho "$*" > ${join(home, "labelled")}\n`, { mode: 0o755 });
  const fire = (env: Record<string, string>) => run("bash", ["-c", `echo '{"session_id":"0199-abc","cwd":"/x"}' | { ${hook}; }`], { env: { ...process.env, PATH: `${join(home, "bin")}:${process.env.PATH}`, ...env } });
  await fire({ HC_TERMINAL_ID: "" });
  await assert.rejects(readFile(join(home, "labelled")), /ENOENT/);
  await fire({ HC_TERMINAL_ID: "t7" });
  assert.equal(await readFile(join(home, "labelled"), "utf8"), "label t7 codex.session_id=0199-abc\n");
});

test("Codex's boot login leaves config.toml as it is when the pylon has no ChatGPT grant", async (t) => {
  const home = await tempDir("nexus-codex-login-", t);
  const { NEXUS_CHATGPT_TOKEN: _, ...env } = process.env;
  const failed = await run("bash", ["-c", harnessLoginCommand("codex")!], { env: { ...env, HOME: home } }).then(() => null, (err: { code: number; stdout: string }) => err);
  assert.equal(failed?.code, 1);
  assert.match(failed!.stdout, /NEXUS_CHATGPT_TOKEN is not set, so ~\/\.codex\/config\.toml is left as it is/);
});

test("Codex's boot login reads config.toml as TOML: a commented or quoted table, a quoted key and a line inside a multi-line string or array are each what TOML says", async (t) => {
  const home = await tempDir("nexus-codex-login-", t);
  const file = join(home, ".codex", "config.toml");
  await mkdir(join(home, ".codex"));
  const instructions = 'developer_instructions = """\nmodel = "keep this line"\n[projects."/home/user/workspace/repo"]\n"""';
  await writeFile(file, [
    '"model" = "o3"',
    instructions,
    "mcp_servers.docs.args = [",
    '  "[not-a-table]",',
    "]",
    'mcp_servers.docs.command = "docs-mcp"',
    '[ projects . "/home/user/workspace/repo" ] # the checkout',
    'trust_level = "untrusted"',
    "[projects.'/elsewhere']",
    'trust_level = "trusted"',
    "",
  ].join("\n"));
  const path = await stubCodex(home);
  await run("bash", ["-c", harnessLoginCommand("codex")!], { env: { ...process.env, HOME: home, PATH: path, NEXUS_CHATGPT_TOKEN: "made-up-placeholder" } });
  const written = await readFile(file, "utf8");
  assert.ok(!written.includes('"model" = "o3"'), "a quoted key Nexus owns is dropped");
  assert.ok(written.includes(instructions), "a multi-line string is kept whole, with the lines inside it");
  assert.ok(written.includes('mcp_servers.docs.args = [\n  "[not-a-table]",\n]'), "a line of a multi-line array is not a table");
  assert.ok(!written.includes("# the checkout") && !written.includes("untrusted"), "the checkout's table is known by its name, with spaces and a comment");
  assert.ok(written.includes("[projects.'/elsewhere']\ntrust_level = \"trusted\""), "another project's trust stays");
});

test("Codex's boot login puts config.toml back as it was when Codex refuses the file it wrote", async (t) => {
  const home = await tempDir("nexus-codex-login-", t);
  const path = await stubCodex(home, 1);
  await mkdir(join(home, ".codex"));
  const before = 'approval_policy = "never"\n';
  await writeFile(join(home, ".codex", "config.toml"), before);
  const failed = await run("bash", ["-c", harnessLoginCommand("codex")!], { env: { ...process.env, HOME: home, PATH: path, NEXUS_CHATGPT_TOKEN: "made-up-placeholder" } }).then(() => null, (err: { code: number; stdout: string }) => err);
  assert.equal(failed?.code, 1);
  assert.match(failed!.stdout, /Codex refuses ~\/\.codex\/config\.toml with Nexus's part in it, so the file is left as it was/);
  assert.equal(await readFile(join(home, ".codex", "config.toml"), "utf8"), before);
});
