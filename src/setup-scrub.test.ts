import { test } from "node:test";
import assert from "node:assert/strict";
import { isSecret, scrubSetup, uploadFaults } from "./setup-scrub.ts";

const mcp = "mcp-made-up-value-0001";
const github = `ghp_${"a".repeat(36)}`;

test("a secret under a key that names one of the person's own secrets is replaced by that name, in JSON and in TOML", () => {
  const settings = { model: "sonnet", env: { MCP_TOKEN: mcp, EDITOR: "vim" }, hooks: { Stop: [] }, apiKeyHelper: "~/bin/key", enabledPlugins: { "x@y": true } };
  const toml = `model = "gpt-6"\n[mcp_servers.docs]\nenv = { MCP_TOKEN = "${mcp}", LOG = "debug" }\n# MCP_TOKEN = "${mcp}" in a comment is replaced too\n`;
  const result = scrubSetup([
    { path: ".claude/settings.json", content: JSON.stringify(settings) },
    { path: ".codex/config.toml", content: toml },
  ], new Set(["MCP_TOKEN"]));
  assert.equal(result.kind, "scrubbed", JSON.stringify(result));
  if (result.kind !== "scrubbed") return;
  assert.deepEqual(JSON.parse(result.files[0]!.content), { model: "sonnet", env: { MCP_TOKEN: "${MCP_TOKEN}", EDITOR: "vim" } });
  assert.equal(result.files[1]!.content.split("\n")[2], 'env = { MCP_TOKEN = "${MCP_TOKEN}", LOG = "debug" }');
  assert.deepEqual(result.replaced, [
    { path: ".claude/settings.json", key: "env.MCP_TOKEN", secret: "MCP_TOKEN" },
    { path: ".codex/config.toml", key: "line 3, MCP_TOKEN", secret: "MCP_TOKEN" },
    { path: ".codex/config.toml", key: "line 4, MCP_TOKEN", secret: "MCP_TOKEN" },
  ]);
  assert.deepEqual(result.leftOut.map((l) => l.key), ["hooks", "apiKeyHelper", "enabledPlugins"], "each left-out key is named, with why");
  assert.ok(result.leftOut.every((l) => l.why.length > 0 && l.path === ".claude/settings.json"));
});

test("a secret the person has no secret for refuses the upload, naming the file and the key and never the value", () => {
  const result = scrubSetup([
    { path: ".claude/settings.json", content: JSON.stringify({ env: { DOCS_API_KEY: mcp, GH_TOKEN: github }, mcp: { headers: { Authorization: `Bearer ${"b".repeat(24)}` } } }) },
    { path: ".codex/config.toml", content: `experimental_bearer_token = "${mcp}"\n` },
    { path: ".claude/CLAUDE.md", content: `Use ${github} to push.\n` },
  ], new Set(["MCP_TOKEN"]));
  assert.equal(result.kind, "refused");
  if (result.kind !== "refused") return;
  assert.deepEqual(result.problems, [
    "~/.claude/settings.json: env.DOCS_API_KEY holds what looks like a secret, and you have no secret DOCS_API_KEY. Add it with nexus secret set DOCS_API_KEY <host>... and sync again, or remove it from the file",
    "~/.claude/settings.json: env.GH_TOKEN holds what looks like a secret, and your pylons get GH_TOKEN from your own nexus login. Remove it from the file",
    "~/.claude/settings.json: mcp.headers.Authorization holds what looks like a secret, and a pylon gets a secret only as an environment variable. Put it in one, add it with nexus secret set NAME <host>..., and use ${NAME} in the file",
    "~/.codex/config.toml: line 1, experimental_bearer_token holds what looks like a secret, and a pylon gets a secret only as an environment variable. Put it in one, add it with nexus secret set NAME <host>..., and use ${NAME} in the file",
    "~/.claude/CLAUDE.md: line 1 holds what looks like a token. Remove it from the file",
  ]);
  for (const problem of result.problems) assert.ok(!problem.includes(mcp) && !problem.includes(github) && !problem.includes("bbbb"), "no problem repeats a value");
});

test("every value under a key that names a secret, or under one of the person's own secret names, is a secret, in any TOML string", () => {
  assert.equal(isSecret("DB_PASSWORD", "correct-horse!battery staple"), true);
  assert.equal(isSecret("MCP_AUTH", "opaque-value-0001", new Set(["MCP_AUTH"])), true);
  const toml = [`MCP_TOKEN = """${mcp}"""`, `'MCP_TOKEN' = '${mcp}'`, `# MCP_TOKEN = "${mcp}"`, `x = "a" # DOCS_TOKEN = '${mcp}'`].join("\n");
  const scrubbed = scrubSetup([{ path: ".codex/config.toml", content: toml }], new Set(["MCP_TOKEN"]));
  assert.deepEqual(scrubbed, { kind: "refused", problems: ["~/.codex/config.toml: line 4, DOCS_TOKEN holds what looks like a secret, and you have no secret DOCS_TOKEN. Add it with nexus secret set DOCS_TOKEN <host>... and sync again, or remove it from the file"] });
  const mapped = scrubSetup([{ path: ".codex/config.toml", content: toml.split("\n").slice(0, 3).join("\n") }], new Set(["MCP_TOKEN"]));
  assert.ok(mapped.kind === "scrubbed" && !mapped.files[0]!.content.includes(mcp), "a multi-line, a literal and a commented value are each replaced");
  assert.deepEqual(scrubSetup([{ path: ".claude/settings.json", content: JSON.stringify({ disableAllHooks: true }) }], new Set()).kind === "scrubbed" ? "left out" : "kept", "left out");
});

test("a secret that starts like a path, hides its key behind TOML escapes, or sits in prose is still found", () => {
  assert.equal(isSecret("AWS_SECRET_ACCESS_KEY", "/abcdEFGH1234ijklMNOP5678qrstUVWX9012yzAB"), true);
  assert.equal(isSecret("tokenFile", "~/.config/token"), false);
  const escaped = scrubSetup([{ path: ".codex/config.toml", content: `[mcp_servers.docs.env]\n"DOCS\\u005fTOKEN" = "opaque-value-0001"\n` }], new Set());
  assert.deepEqual(escaped.kind === "refused" ? escaped.problems : [], ["~/.codex/config.toml: line 2, DOCS_TOKEN holds what looks like a secret, and you have no secret DOCS_TOKEN. Add it with nexus secret set DOCS_TOKEN <host>... and sync again, or remove it from the file"]);
  const prose = scrubSetup([
    { path: ".claude/rules/leak.md", content: '{"tokens": {"refresh_token": "opaque-refresh-token-0001"}}\n' },
    { path: ".claude/rules/types.md", content: "A login body is { token: string } and a secret is { name, hosts }.\nmaxTokens: 4096\n" },
    { path: ".claude/CLAUDE.md", content: "password: correct-horse!battery\n" },
  ], new Set());
  assert.deepEqual(prose.kind === "refused" ? prose.problems : [], [
    "~/.claude/rules/leak.md: line 1 holds what looks like a secret under refresh_token. Remove it from the file",
    "~/.claude/CLAUDE.md: line 1 holds what looks like a secret under password. Remove it from the file",
  ], "prose that only describes a token is kept");
});

test("a number under a secret's name is replaced or refused, and a name of an environment variable or a header of references alone is kept", () => {
  const toml = 'PASSWORD = 123456789\nmaxTokens = 4096\n[mcp_servers.docs]\nbearer_token_env_var = "MCP_TOKEN"\nhttp_headers = { Authorization = "Bearer ${MCP_TOKEN}" }\nenv_http_headers = { "X-Key" = "MCP_TOKEN" }\n';
  const scrubbed = scrubSetup([{ path: ".codex/config.toml", content: toml }], new Set(["PASSWORD", "MCP_TOKEN"]));
  assert.equal(scrubbed.kind === "scrubbed" ? scrubbed.files[0]!.content : "", toml.replace("123456789", '"${PASSWORD}"'));
  const json = scrubSetup([{ path: ".claude/settings.json", content: JSON.stringify({ env: { PASSWORD: 123456789, DB_PASSWORD: 42424242, MAX_TURNS: 5 } }) }], new Set(["PASSWORD"]));
  assert.deepEqual(json.kind === "refused" ? json.problems : [], ["~/.claude/settings.json: env.DB_PASSWORD holds what looks like a secret, and you have no secret DB_PASSWORD. Add it with nexus secret set DB_PASSWORD <host>... and sync again, or remove it from the file"]);
  const mapped = scrubSetup([{ path: ".claude/settings.json", content: JSON.stringify({ env: { PASSWORD: 123456789, MAX_TURNS: 5 } }) }], new Set(["PASSWORD"]));
  assert.deepEqual(mapped.kind === "scrubbed" ? JSON.parse(mapped.files[0]!.content) : null, { env: { PASSWORD: "${PASSWORD}", MAX_TURNS: 5 } });
  assert.equal(scrubSetup([{ path: ".codex/config.toml", content: 'http_headers = { Authorization = "Bearer abc-literal-0001" }\n' }], new Set(["MCP_TOKEN"])).kind, "refused", "a literal bearer is still refused");
  const literals = scrubSetup([
    { path: ".claude/settings.json", content: JSON.stringify({ env: { ENV_API_KEY: "PRIVATEVALUE", PASSWORD: "secret${HOME}" } }) },
    { path: ".codex/config.toml", content: 'ENV_TOKEN = "PRIVATEVALUE"\n[mcp_servers.docs.http_headers]\nAuthorization = "Bearer${MCP_TOKEN}"\nX-Key = "secret ${MCP_TOKEN}"\n' },
  ], new Set(["ENV_API_KEY", "PASSWORD", "ENV_TOKEN", "Authorization", "X-Key"]));
  assert.deepEqual(literals.kind === "scrubbed" ? literals.replaced.map((r) => r.key) : literals, ["env.ENV_API_KEY", "env.PASSWORD", "line 1, ENV_TOKEN", "line 3, Authorization", "line 4, X-Key"], "an upper-case literal or a reference beside a word is a value, outside Codex's reference fields");
  const tabled = scrubSetup([{ path: ".codex/config.toml", content: '[mcp_servers.docs.env_http_headers]\n"X-Key" = "MCP_TOKEN"\n[mcp_servers.docs.http_headers]\nAuthorization = "Bearer ${MCP_TOKEN}"\n' }], new Set(["MCP_TOKEN"]));
  assert.deepEqual(tabled.kind === "scrubbed" ? tabled.replaced : tabled, [], "Codex's reference fields as tables keep their names and references");
  const stale = scrubSetup([{ path: ".codex/config.toml", content: '[mcp_servers.docs.env_http_headers]\n"X-Key" = "MCP_TOKEN"\n[mcp_servers.docs.http_headers] # Literal headers\nAuthorization = "PRIVATEVALUE"\n' }], new Set());
  assert.equal(stale.kind, "refused", "a header with a comment after it starts a new table, so the literal under it is refused");
  const commented = scrubSetup([{ path: ".codex/config.toml", content: '[mcp_servers.docs.http_headers]\nX = "1"\n[mcp_servers.docs.env_http_headers] # by name\n"X-Key" = "MCP_TOKEN"\n[ "mcp_servers" . "docs" . "http_headers" ] # quoted\nAuthorization = "Bearer ${MCP_TOKEN}"\n' }], new Set(["MCP_TOKEN"]));
  assert.deepEqual(commented.kind === "scrubbed" ? commented.replaced : commented, [], "a commented or quoted header still names its table");
  const unreadable = scrubSetup([{ path: ".codex/config.toml", content: '[mcp_servers.docs.env_http_headers]\n"X-Key" = "MCP_TOKEN"\n[mcp_servers.docs.http_headers] trailing\nAuthorization = "MCP_TOKEN"\n' }], new Set(["MCP_TOKEN"]));
  assert.equal(unreadable.kind, "refused", "after a header it cannot read, nothing is exempt");
});

test("an inline table is opened and closed only by braces outside strings and comments, and a CRLF file reads its headers", () => {
  const toml = (content: string, secrets: readonly string[] = []) => scrubSetup([{ path: ".codex/config.toml", content }], new Set(secrets));
  const braced = toml('[mcp_servers.demo]\nhttp_headers = { Authorization = "Bearer ${MCP_TOKEN}", X-Api-Key = "Bearer ${OTHER_TOKEN}" }\n');
  assert.deepEqual(braced.kind === "scrubbed" ? braced.replaced : braced, [], "a } in a reference closes no table");
  assert.equal(toml('note = "env_http_headers = {", api_key = "REAL_SECRET_VAL"\n').kind, "refused", "a { in a string opens no table");
  assert.equal(toml("note = 'env_http_headers = {', api_key = \"REAL_SECRET_VAL\"\n").kind, "refused", "nor one in a literal string");
  assert.equal(toml('# env_http_headers = { api_key = "REAL_SECRET_VAL" }\n').kind, "refused", "nor one in a comment, whose pairs are read too");
  assert.equal(toml('[a.env_http_headers]\n# old = { api_key = "REAL_SECRET_VAL" }\n').kind, "refused", "a { in a comment leaves the table its pairs are in uncertain");
  assert.equal(toml('[a.env_http_headers]\nx = """a"""", y = { api_key = "REAL_SECRET_VAL" }\n').kind, "refused", "a multi-line string ends with all its closing quotes");
  assert.equal(toml('[a.env_http_headers]\nx = { y = """foo\nbar""", z = { api_key = "REAL_SECRET_VAL" } }\n').kind, "refused", "a line that starts inside a string is in no certain table");
  assert.equal(toml('[a.env_http_headers]\nx = { y = """foo\nbar""", z = { api_key = "REAL_SECRET_VAL", note = """xyz""" } }\n').kind, "refused", "a multi-line string's closing quotes open no string");
  const continued = toml('[a.http_headers]\nnote = """\n[not.a.header]\n"""\nAuthorization = "Bearer ${MCP_TOKEN}"\n');
  assert.deepEqual(continued.kind === "scrubbed" ? continued.replaced : continued, [], "a line in a multi-line string is no header");
  const crlf = toml('[mcp_servers.docs.env_http_headers]\r\n"X-Api-Key" = "MCP_TOKEN"\r\n[mcp_servers.docs.http_headers] # literal\r\nAuthorization = "Bearer ${MCP_TOKEN}"\r\n');
  assert.deepEqual(crlf.kind === "scrubbed" ? crlf.replaced : crlf, [], "a header ends before its CR");
});

test("an inline table ends with its line, closed or not, so one left open exempts no secret on a later line or under a later header", () => {
  const toml = (content: string) => scrubSetup([{ path: ".codex/config.toml", content }], new Set());
  const refusedAt = (content: string) => { const s = toml(content); return s.kind === "refused" ? s.problems.map((p) => /line \d+, \w+/.exec(p)?.[0]) : s.kind; };
  assert.deepEqual(refusedAt('[mcp_servers.demo]\nenv_http_headers = { api_key = "REAL_SECRET_VAL" }\n'), "scrubbed", "in the table, the value is the name of a variable");
  assert.deepEqual(refusedAt('[mcp_servers.demo]\nenv_http_headers = {\napi_key = "REAL_SECRET_VAL"\n'), ["line 3, api_key"]);
  assert.deepEqual(refusedAt('[mcp_servers.demo]\nenv_http_headers = {\n[mcp_servers.other]\napi_key = "REAL_SECRET_VAL"\n'), ["line 4, api_key"]);
  assert.deepEqual(refusedAt('[mcp_servers.demo]\nargs = { verbose = true }\n[mcp_servers.demo.env_http_headers]\napi_key = "REAL_SECRET_VAL"\n'), "scrubbed", "and the table of a later header is certain again");
});

test("a reference, a path, a URL or a setting that only mentions tokens is not a secret", () => {
  for (const [key, value] of [["MCP_TOKEN", "${MCP_TOKEN}"], ["MCP_TOKEN", "$MCP_TOKEN"], ["tokenFile", "~/.config/token"], ["authTokenUrl", "https://auth.example.com/token"], ["maxTokens", "4096"], ["author", "alice-and-bob-2026"], ["model", "claude-sonnet-5-5"]] as const) {
    assert.equal(isSecret(key, value), false, `${key}=${value}`);
  }
  for (const [key, value] of [["anything", github], ["ANTHROPIC_API_KEY", "sk-ant-api03-made-up-0000"], ["password", "hunter2hunter2"], ["clientSecret", "abcdef0123456789"]] as const) {
    assert.equal(isSecret(key, value), true, `${key}`);
  }
});

test("a run of words in angle brackets is a placeholder a document writes, and a token in brackets or an unclosed bracket is still a secret", () => {
  const prose = (line: string) => scrubSetup([{ path: ".claude/rules/bots.md", content: `type: secret-request\n${line}\nsecret.field: key\n` }], new Set());
  assert.equal(prose("secret.connector: <routine folder slug>").kind, "scrubbed", "pstack 0.15.36's make-bot-ui/SKILL.md line 49 passes");
  assert.deepEqual(prose(`secret.connector: <${github} slug>`), { kind: "refused", problems: ["~/.claude/rules/bots.md: line 2 holds what looks like a secret under secret.connector. Remove it from the file", "~/.claude/rules/bots.md: line 2 holds what looks like a token. Remove it from the file"] });
  assert.equal(prose("secret.connector: <routineFolderSlug").kind, "refused", "an unclosed bracket of 8 or more characters keeps today's answer");
  assert.equal(prose("secret.connector: <routineFolderSlug>").kind, "refused", "a bracketed run with no space is one value");
  assert.equal(isSecret("apiKey", "<your api key>"), false, "a JSON value is its own line");
  assert.equal(isSecret("apiKey", `<${github}>`), true);
});

test("a long line of prose is read in time proportional to its length", () => {
  const cpu = process.cpuUsage();
  const result = scrubSetup([{ path: ".claude/rules/long.md", content: `${"x".repeat(1 << 20)}\npassword: hunter2hunter2\n` }], new Set());
  const used = process.cpuUsage(cpu);
  const cpuMs = (used.user + used.system) / 1000;
  assert.ok(cpuMs < 2_000, `a 1 MiB line took ${cpuMs.toFixed(1)} ms of CPU time`);
  assert.deepEqual(result, { kind: "refused", problems: ["~/.claude/rules/long.md: line 2 holds what looks like a secret under password. Remove it from the file"] });
});

test("a large TOML file is read in time proportional to its length, each pair keeping its line and its table", () => {
  const pairs = Array.from({ length: 40_000 }, (_, i) => `k${i} = "v${i}"`);
  const toml = `[mcp_servers.docs.http_headers]\n${pairs.join("\n")}\nAuthorization = "Bearer \${MCP_TOKEN}"\nenv = { ${pairs.join(", ")}, DOCS_TOKEN = "opaque-value-0001" }\n`;
  const cpu = process.cpuUsage();
  const result = scrubSetup([{ path: ".codex/config.toml", content: toml }], new Set(["MCP_TOKEN"]));
  const used = process.cpuUsage(cpu);
  const cpuMs = (used.user + used.system) / 1000;
  assert.ok(cpuMs < 2_000, `a ${toml.length}-character TOML file took ${cpuMs.toFixed(1)} ms of CPU time`);
  assert.deepEqual(result, { kind: "refused", problems: [
    "~/.codex/config.toml: line 40003, DOCS_TOKEN holds what looks like a secret, and you have no secret DOCS_TOKEN. Add it with nexus secret set DOCS_TOKEN <host>... and sync again, or remove it from the file",
  ] }, "the header 40,000 lines above still exempts the reference under it");
});

test("a settings.json that is not a JSON object is refused before upload, and the control plane refuses what the capture would not send", () => {
  assert.deepEqual(scrubSetup([{ path: ".claude/settings.json", content: "[1]" }], new Set()), { kind: "refused", problems: ["~/.claude/settings.json is not a JSON object"] });
  assert.deepEqual(scrubSetup([{ path: ".claude/settings.json", content: "{" }], new Set()), { kind: "refused", problems: ["~/.claude/settings.json is not JSON"] });
  assert.deepEqual(uploadFaults([
    { path: ".claude/settings.json", content: '{"hooks": {}}' },
    { path: ".claude/.credentials.json", content: "{}" },
    { path: ".claude/rules/../../.ssh/id_ed25519", content: "x" },
    { path: ".codex/AGENTS.md", content: "x".repeat((1 << 20) + 1) },
    { path: ".claude/CLAUDE.md", content: github },
    { path: ".claude/settings.json", content: `{"note": "\\u0067${github.slice(1)}"}` },
    { path: ".claude/settings.json", content: `{"note": "\\u0067${github.slice(1)}", "note": "safe"}` },
    { path: ".gemini/antigravity-cli/cache/onboarding.json", content: `{"\\u0067${github.slice(1)}": 1` },
  ]), [
    "~/.claude/settings.json holds hooks, which a pylon never takes: the scripts its hooks run are not synced, and a hook that fails can stop every tool call",
    ".claude/.credentials.json is not on the list nexus setup sync reads",
    ".claude/rules/../../.ssh/id_ed25519 is not on the list nexus setup sync reads",
    "~/.codex/AGENTS.md is 1048577 bytes, over the 1048576-byte limit of a file a pylon is given",
    "~/.claude/CLAUDE.md holds what looks like a token",
    "~/.claude/settings.json holds what looks like a token",
    "~/.claude/settings.json holds what looks like a token",
    "~/.gemini/antigravity-cli/cache/onboarding.json holds what looks like a token",
  ]);
});

test("a JSON file's strings are read at upload in time proportional to its length, however many are left open", () => {
  const cpu = process.cpuUsage();
  const faults = uploadFaults([{ path: ".gemini/antigravity-cli/cache/onboarding.json", content: `"${'\\"'.repeat(128_000)}` }]);
  const used = process.cpuUsage(cpu);
  const cpuMs = (used.user + used.system) / 1000;
  assert.ok(cpuMs < 2_000, `256 KiB of escaped quotes took ${cpuMs.toFixed(1)} ms of CPU time`);
  assert.deepEqual(faults, []);
});

test("a JSON file of another harness's config folder is walked by key as Claude Code's settings are, with none of its keys left out", () => {
  const settings = JSON.stringify({ hooks: {}, env: { DOCS_API_KEY: "opaque-private-value-123456" } });
  const result = scrubSetup([{ path: ".agent/settings.json", content: settings }], new Set());
  assert.equal(result.kind, "refused");
  if (result.kind !== "refused") return;
  assert.deepEqual(result.problems, [
    "~/.agent/settings.json: env.DOCS_API_KEY holds what looks like a secret, and you have no secret DOCS_API_KEY. Add it with nexus secret set DOCS_API_KEY <host>... and sync again, or remove it from the file",
  ]);
  const mapped = scrubSetup([{ path: ".agent/settings.json", content: settings }], new Set(["DOCS_API_KEY"]));
  assert.equal(mapped.kind, "scrubbed");
  if (mapped.kind !== "scrubbed") return;
  assert.deepEqual(JSON.parse(mapped.files[0]!.content), { hooks: {}, env: { DOCS_API_KEY: "${DOCS_API_KEY}" } });
  assert.deepEqual(mapped.leftOut, []);
});
