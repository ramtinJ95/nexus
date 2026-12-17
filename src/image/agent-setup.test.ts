import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  agentSetupManifest, formatAgentSetup, installedLayout, parseAgentSetup, type AgentSetup, type Commit, type InstalledAgentSetup,
} from "../../images/pylon/agent-setup/manifest.ts";
import { claudeHooks, installedPackage, installMismatches, pylonProfile } from "../../images/pylon/agent-setup/install.ts";
import { settleMs } from "../../images/pylon/nexus-outbox.ts";
import {
  captureSummary, httpsRemote, parseAgentSetupArgs, parseLeaveOut, piLayer, planAgentSetup, readPiSource, versionAt, writeCapturedSetup,
  type Capture, type ClaudeSource, type PluginFiles, type SetupSource,
} from "./agent-setup.ts";
import { leaveOuts, type LeaveOut } from "../setup-rules.ts";
import { loadImageRecipe, pylonRecipeDir } from "./recipe.ts";
import type { ImageRecipe } from "../protocol/images.ts";
import { tempDir } from "../test-support/kit.ts";

const checkedIn = await readFile(join(pylonRecipeDir, agentSetupManifest), "utf8");

const commit = (c: string) => c.repeat(40);
const small = {
  dotfiles: { url: "https://github.com/me/dotfiles", commit: commit("a") },
  claude: {
    marketplaces: [{ name: "mods", url: "https://github.com/me/mods", commit: commit("b") }],
    plugins: [{ id: "notes@mods", version: "0.2.11" }],
  },
  pi: {
    packages: [{ kind: "npm", name: "@me/pi-ask", version: "0.0.16" }, { kind: "local", path: "pi/extensions/pi-viz" }],
    extensions: ["pi/extensions/pi-vim", "pi/extensions/silly.ts"],
    shepherdrProfiles: ["pi/shepherdr/reviewer", "pi/shepherdr/general"],
    defaults: { thinkingLevel: "high", model: "gpt-6.3-astra", provider: "openai-codex" },
  },
  skills: [{ path: "skills/grok", for: ["pi"] }, { path: "claude/skills/show-me", for: ["claude", "pi"] }],
};
const json = (value: unknown) => JSON.stringify(value);

test("the checked-in manifest parses, and formatting it gives back the file byte for byte", () => {
  assert.equal(formatAgentSetup(parseAgentSetup(checkedIn)), checkedIn);
});

test("formatting is canonical: arrays sorted, except pi packages, which keep the order pi loads them in", () => {
  const shuffled = {
    ...small,
    claude: { ...small.claude, marketplaces: [{ name: "z", url: "https://github.com/me/z", commit: commit("c") }, ...small.claude.marketplaces] },
    pi: { packages: [...small.pi.packages].reverse(), extensions: [...small.pi.extensions].reverse(), shepherdrProfiles: small.pi.shepherdrProfiles, defaults: small.pi.defaults },
    skills: [...small.skills].reverse().map((s) => ({ ...s, for: [...s.for].reverse() })),
  };
  const formatted = parseAgentSetup(formatAgentSetup(parseAgentSetup(json(shuffled))));
  assert.deepEqual(formatted.claude.marketplaces.map((m) => m.name), ["mods", "z"]);
  assert.deepEqual(formatted.pi.extensions, ["pi/extensions/pi-vim", "pi/extensions/silly.ts"]);
  assert.deepEqual(formatted.pi.shepherdrProfiles, ["pi/shepherdr/general", "pi/shepherdr/reviewer"]);
  assert.deepEqual(formatted.pi.packages, [...small.pi.packages].reverse());
  assert.deepEqual(formatted.skills, [{ path: "claude/skills/show-me", for: ["claude", "pi"] }, { path: "skills/grok", for: ["pi"] }]);
  const twice = formatAgentSetup(formatted);
  assert.equal(formatAgentSetup(parseAgentSetup(twice)), twice);
  assert.ok(twice.includes('\n    "defaults": {"provider":"openai-codex","model":"gpt-6.3-astra","thinkingLevel":"high"},\n'), twice);
});

test("pi defaults that set nothing are left out of the manifest, as a clean base has them", () => {
  const none = formatAgentSetup(parseAgentSetup(json({ ...small, pi: { ...small.pi, defaults: {} } })));
  assert.doesNotMatch(none, /defaults/);
  assert.deepEqual(parseAgentSetup(none).pi.defaults, {});
  assert.deepEqual(parseAgentSetup(formatAgentSetup(parseAgentSetup(json({ ...small, pi: { ...small.pi, defaults: { model: "gpt-6.3-astra" } } })))).pi.defaults, { model: "gpt-6.3-astra" });
});

test("the parser refuses what the build cannot fetch exactly or install unambiguously, naming the field", () => {
  const refusals: [unknown, RegExp][] = [
    [{ ...small, dotfiles: { ...small.dotfiles, commit: "aaaaaaa" } }, /dotfiles\.commit/],
    [{ ...small, dotfiles: { ...small.dotfiles, url: "http://github.com/me/dotfiles" } }, /dotfiles\.url/],
    [{ ...small, skills: [{ path: "skills/../etc", for: ["pi"] }] }, /skills\[0\]\.path/],
    [{ ...small, skills: [{ path: "/skills/grok", for: ["pi"] }] }, /skills\[0\]\.path/],
    [{ ...small, skills: [{ path: "skills/grok", for: [] }] }, /skills\[0\]\.for/],
    [{ ...small, skills: [{ path: "skills/grok", for: ["pi", "pi"] }] }, /skills\[0\]\.for/],
    [{ ...small, skills: [{ path: "skills/grok", for: ["codex"] }] }, /skills\[0\]\.for\[0\]/],
    [{ ...small, skills: [{ path: "a/grok", for: ["pi"] }, { path: "b/grok", for: ["claude"] }] }, /skills: two entries with skill name grok/],
    [{ ...small, pi: { ...small.pi, extensions: ["a/x.ts", "b/x.ts"] } }, /pi\.extensions: two entries/],
    [{ ...small, pi: { ...small.pi, shepherdrProfiles: ["a/reviewer", "b/reviewer"] } }, /pi\.shepherdrProfiles: two entries with profile name reviewer/],
    [{ ...small, pi: { packages: [], extensions: [] } }, /pi: missing shepherdrProfiles/],
    [{ ...small, pi: { ...small.pi, packages: [{ kind: "local", path: "a/viz" }, { kind: "local", path: "b/viz" }] } }, /pi\.packages: two entries/],
    [{ ...small, pi: { ...small.pi, packages: [{ kind: "git", url: "https://github.com/me/x" }] } }, /pi\.packages\[0\]\.kind/],
    [{ ...small, pi: { ...small.pi, packages: [{ kind: "npm", name: "@me/x", version: "^1.0.0" }] } }, /pi\.packages\[0\]\.version/],
    [{ ...small, pi: { ...small.pi, defaults: { thinkingLevel: "extreme" } } }, /pi\.defaults\.thinkingLevel: expected one of off, minimal, low, medium, high, xhigh, max/],
    [{ ...small, pi: { ...small.pi, defaults: { provider: "openai", temperature: 1 } } }, /pi\.defaults: unknown temperature/],
    [{ ...small, pi: { ...small.pi, defaults: { model: "" } } }, /pi\.defaults\.model/],
    [{ ...small, pi: { ...small.pi, defaults: { provider: "open ai" } } }, /pi\.defaults\.provider/],
    [{ ...small, pi: { ...small.pi, defaults: "openai" } }, /pi\.defaults: expected an object/],
    [{ ...small, claude: { ...small.claude, plugins: [{ id: "notes@elsewhere", version: "1.0.0" }] } }, /claude\.plugins\[0\]\.id: marketplace elsewhere/],
    [{ ...small, extra: true }, /manifest: unknown extra/],
    [{ ...small, claude: { plugins: [] } }, /claude: missing marketplaces/],
    [{ claude: small.claude, pi: small.pi, skills: small.skills }, /manifest: missing dotfiles/],
  ];
  for (const [value, message] of refusals) assert.throws(() => parseAgentSetup(json(value)), message, json(value));
});

test("the installed layout names each plugin, skill directory, extension, pi settings entry, shepherdr profile and pi default a correct install leaves, the provider as a pylon reaches it", () => {
  assert.deepEqual(installedLayout(parseAgentSetup(json(small))), {
    plugins: ["notes@mods 0.2.11 enabled"],
    claudeSkills: ["show-me"],
    piSkills: ["grok", "show-me"],
    piExtensions: ["pi-vim", "silly.ts"],
    piPackages: ["npm:@me/pi-ask@0.0.16", "packages/pi-viz"],
    shepherdrProfiles: ["general", "reviewer"],
    piDefaults: ["defaultProvider openai", "defaultModel gpt-6.3-astra", "defaultThinkingLevel high"],
  });
  const anthropic = parseAgentSetup(json({ ...small, pi: { ...small.pi, defaults: { provider: "anthropic", thinkingLevel: "max" } } }));
  assert.deepEqual(installedLayout(anthropic).piDefaults, ["defaultProvider anthropic", "defaultThinkingLevel max"]);
});
test("Claude's notifications count as waiting only for a permission or input prompt, not its idle prompt", () => {
  const [, , matcher] = claudeHooks.find(([hook]) => hook === "Notification")!;
  const waits = ["permission_prompt", "idle_prompt", "elicitation_dialog", "auth_success"].filter((type) => new RegExp(matcher).test(type));
  assert.deepEqual(waits, ["permission_prompt", "elicitation_dialog"]);
});

test("AskUserQuestion alone runs the ask hook, at its PreToolUse and at its permission dialog, which waits for an answer for as long as a day, and every other hook returns within seconds", () => {
  const asks = claudeHooks.filter(([, kind]) => kind === "ask");
  assert.deepEqual(asks.map(([hook, , , timeout]) => [hook, timeout]), [["PreToolUse", 2], ["PermissionRequest", 86_400]]);
  for (const [, , matcher] of asks) assert.deepEqual(["AskUserQuestion", "Bash", "Write"].filter((tool) => new RegExp(`^(?:${matcher})$`).test(tool)), ["AskUserQuestion"]);
  assert.ok(claudeHooks.every(([hook, , , timeout]) => hook === "PermissionRequest" || timeout <= 2));
});

test("a turn's snapshot is killed before Claude kills the hook that takes it, and the outbox holds an event until every hook stamped before it has ended", async () => {
  // Read from the source: the deadline is a parameter's default, and exporting it would change the image.
  const deadline = /\bdeadlineMs = ([\d_]+)/.exec(await readFile(join(pylonRecipeDir, "nexus-turn.ts"), "utf8"))?.[1];
  assert.ok(deadline, "nexus-turn.ts gives snapshotTurn's deadline as the default of deadlineMs");
  const reporting = claudeHooks.filter(([, kind]) => kind !== "ask");
  const [, , , turnStarted] = reporting.find(([, kind]) => kind === "session.turn-started")!;
  assert.ok(Number(deadline.replaceAll("_", "")) < turnStarted * 1000, "a snapshot still capturing when Claude kills the hook could include Claude's first edits");
  for (const [hook, , , timeout] of reporting) assert.ok(timeout * 1000 <= settleMs, `${hook} may still be writing an earlier event when the outbox sends a later one`);
});

test("a profile installed in a pylon names the openai provider for a model the Mac reaches through openai-codex, and is otherwise unchanged", () => {
  const astra = JSON.stringify({ description: "Read-only review", blocking: true, model: "openai-codex/gpt-6-astra", thinking: "high", prompt: "prompt.md" }, null, "\t");
  assert.deepEqual(JSON.parse(pylonProfile(astra)), { description: "Read-only review", blocking: true, model: "openai/gpt-6-astra", thinking: "high", prompt: "prompt.md" });
  const other = '{"model": "anthropic/claude-opus-5-5", "thinking": "high"}';
  assert.equal(pylonProfile(other), other);
  assert.equal(pylonProfile('{"model":"openai/gpt-6-sol"}'), '{"model":"openai/gpt-6-sol"}');
});


test("an install that differs from its layout is named item by item, and pi packages out of order are caught", () => {
  const expected = installedLayout(parseAgentSetup(json(small)));
  assert.deepEqual(installMismatches(expected, expected), []);
  const actual: InstalledAgentSetup = {
    ...expected,
    plugins: ["notes@mods 0.2.10 enabled"],
    claudeSkills: [],
    piSkills: ["grok", "show-me (no SKILL.md)"],
    piPackages: ["npm:@me/pi-ask@0.0.16 (installed 0.0.17)", "packages/pi-viz"],
    shepherdrProfiles: ["explorer", "reviewer"],
    piDefaults: ["defaultProvider openai-codex", "defaultModel gpt-6.3-astra"],
  };
  assert.deepEqual(installMismatches(expected, actual), [
    "missing Claude plugin notes@mods 0.2.11 enabled",
    "unexpected Claude plugin notes@mods 0.2.10 enabled",
    "missing Claude Code skill show-me",
    "missing pi skill show-me",
    "unexpected pi skill show-me (no SKILL.md)",
    "missing pi package npm:@me/pi-ask@0.0.16",
    "unexpected pi package npm:@me/pi-ask@0.0.16 (installed 0.0.17)",
    "missing shepherdr profile general",
    "unexpected shepherdr profile explorer",
    "missing pi default defaultProvider openai",
    "missing pi default defaultThinkingLevel high",
    "unexpected pi default defaultProvider openai-codex",
  ]);
  assert.deepEqual(installMismatches(expected, { ...expected, piPackages: [...expected.piPackages].reverse() }), [
    "pi packages are out of order: expected npm:@me/pi-ask@0.0.16, packages/pi-viz, got packages/pi-viz, npm:@me/pi-ask@0.0.16",
  ]);
});

// A miniature of the real setup: the dotfiles' pi layer at one commit, ~/.claude linking into the same repo, and one
// case of each rule.
const root = "/Users/me/dotfiles";
const agentSkills = "common-config/common-dotfiles/agents/.agents/skills";
const extensions = `${piLayer}/extensions`;
const claudeSkills = "mac-config/mac-dotfiles/claude/.claude/skills";
const profiles = `${piLayer}/shepherdr/profiles`;
const dotfiles: SetupSource["dotfiles"] = { url: "https://github.com/me/dotfiles", commit: commit("a") as Commit };
const committedAt = "2026-12-16T20:25:11+01:00";
const reviewer = new Map([
  ["profile.json", JSON.stringify({ description: "Read-only review", blocking: true, model: "openai-codex/gpt-6-astra", thinking: "high", prompt: "prompt.md", prepare: "prepare.mjs", accepts: ["base"], pi_args: [] })],
  ["prompt.md", "You are a read-only reviewer."],
  ["prepare.mjs", 'import { spawnSync } from "node:child_process";\nexport default () => spawnSync("git", ["diff"]);\n'],
]);
const blobs = (entries: Record<string, string>): PluginFiles => new Map(Object.entries(entries).map(([path, c]) => [path, c.repeat(40)]));
const notesAtHead = blobs({ ".claude-plugin/plugin.json": "1", "hooks/hooks.json": "2", "register.ts": "3" });
const nexusAtHead = blobs({ ".claude-plugin/plugin.json": "4" });
const pstackAtHead = blobs({ "plugin.json": "5", "skills/how/SKILL.md": "6" });
const skill = (dir: string, name: string) => ({ name, realPath: `${root}/${dir}/${name}` });
const extension = (name: string, loads: boolean) => ({ name, path: `${extensions}/${name}`, loads, inRepo: true });
const shown = { shown: true, by: "git ls-remote" } as const;
type Home = Extract<ClaudeSource, { kind: "home" }>;

function thisSource(): SetupSource & { claude: Home } {
  return {
    dotfiles,
    pi: {
      committedAt,
      packages: ["npm:@howaboua/pi-ask", "extensions/pi-visualize-code-changes", "npm:@ramtinj95/pi-nexus", "npm:@me/pi-pinned@2.0.1"],
      npmReleases: new Map([
        ["@howaboua/pi-ask", new Map([["0.0.16", "2026-12-01T10:00:00.000Z"], ["0.0.17", "2026-12-17T10:00:00.000Z"]])],
        ["@ramtinj95/pi-nexus", new Map([["0.5.0", "2026-12-01T10:00:00.000Z"]])],
      ]),
      localPackages: new Map([["extensions/pi-visualize-code-changes", `${extensions}/pi-visualize-code-changes`]]),
      extensions: [
        extension("atuin.ts", true), extension("herdr-agent-state.ts", true), extension("pi-better-openai-lite", false),
        extension("pi-vim", true), extension("pi-visualize-code-changes", false), extension("silly-messages.ts", true),
      ],
      shepherdrProfiles: [{ name: "reviewer", path: `${profiles}/reviewer`, files: reviewer, links: new Map(), inRepo: true }],
      defaults: { provider: "openai-codex", model: "gpt-6.3-astra", thinkingLevel: "high" },
    },
    claude: {
      kind: "home",
      dotfiles: {
        root, ...dotfiles,
        tracked: new Set([
          `${agentSkills}/anki-cards/SKILL.md`, `${agentSkills}/grok/SKILL.md`, `${agentSkills}/herdr/SKILL.md`, `${agentSkills}/teach/SKILL.md`,
          `${claudeSkills}/show-me/SKILL.md`, `${extensions}/pi-visualize-code-changes/skills/visualize-code-changes/SKILL.md`,
        ]),
        changed: new Set([`${claudeSkills}/ramtin-mode/SKILL.md`, "unrelated/settings.json"]),
      },
      plugins: [
        { id: "nexus@claude-mods", version: "0.6.0", enabled: true, files: nexusAtHead },
        { id: "notes-compaction@claude-mods", version: "0.2.11", enabled: true, files: new Map([...notesAtHead, ...blobs({ ".in_use/4242": "9", ".orphaned_at": "8" })]) },
        { id: "old@claude-mods", version: "1.0.0", enabled: false, files: blobs({ "x": "7" }) },
        { id: "pstack@cursor-plugins", version: "0.15.32", enabled: true, files: pstackAtHead },
      ],
      marketplaces: [
        {
          name: "claude-mods", github: "me/claude-mods", head: commit("b") as Commit, onOrigin: shown,
          plugins: new Map([["notes-compaction", notesAtHead], ["nexus", nexusAtHead], ["old", null]]),
        },
        { name: "cursor-plugins", github: "cursor/plugins", head: commit("c") as Commit, onOrigin: shown, plugins: new Map([["pstack", pstackAtHead]]) },
      ],
      skills: [
        skill(agentSkills, "anki-cards"), skill(agentSkills, "herdr"), skill(claudeSkills, "ramtin-mode"), skill(claudeSkills, "show-me"),
        skill(agentSkills, "teach"), { name: "visualize-code-changes", realPath: `${root}/${extensions}/pi-visualize-code-changes/skills/visualize-code-changes` },
      ],
      skillsOff: new Set(["visualize-code-changes"]),
      claudeCode: "2.1.310",
    },
  };
}
const withHome = (source: SetupSource & { claude: Home }, claude: Partial<Home>): SetupSource & { claude: Home } => ({ ...source, claude: { ...source.claude, ...claude } });
const withPi = (source: SetupSource, pi: Partial<SetupSource["pi"]>): SetupSource => ({ ...source, pi: { ...source.pi, ...pi } });

const ramtinMode = parseLeaveOut("skill:ramtin-mode");
const operatorLeaveOuts: readonly LeaveOut[] = [
  { kind: "skill", name: "anki-cards", why: "Mac-only" },
  { kind: "skill", name: "voxcraft-remote", why: "Mac-only" },
  { kind: "skill", name: "macmini-handoff", why: "Mac-only" },
  { kind: "skill", name: "herdr", why: "drives Herdr 0.9.5, which a pylon does not run" },
  { kind: "pi-extension", name: "atuin.ts", why: "needs the atuin binary" },
  { kind: "pi-extension", name: "herdr-agent-state.ts", why: "reports to Herdr 0.9.5, which a pylon does not run" },
];
const plan = (source: SetupSource, extra: readonly LeaveOut[] = [ramtinMode]): Capture => planAgentSetup(source, [...leaveOuts, ...operatorLeaveOuts, ...extra]);
const captured = (capture: Capture) => {
  assert.equal(capture.kind, "captured", capture.kind === "refused" ? capture.problems.join("\n") : "");
  return capture as Extract<Capture, { kind: "captured" }>;
};
const problemsOf = (capture: Capture) => {
  assert.equal(capture.kind, "refused");
  return (capture as Extract<Capture, { kind: "refused" }>).problems;
};

test("the plan ships the pi layer at the commit and what ~/.claude runs, reports each settled leave-out and each npm version picked by date, and a leave-out that matches nothing is a note", () => {
  const { setup, leftOut, byDate, notes } = captured(plan(thisSource()));
  const expected: AgentSetup = parseAgentSetup(json({
    dotfiles,
    claude: {
      marketplaces: [
        { name: "claude-mods", url: "https://github.com/me/claude-mods", commit: commit("b") },
        { name: "cursor-plugins", url: "https://github.com/cursor/plugins", commit: commit("c") },
      ],
      plugins: [{ id: "notes-compaction@claude-mods", version: "0.2.11" }, { id: "pstack@cursor-plugins", version: "0.15.32" }],
    },
    pi: {
      defaults: { provider: "openai-codex", model: "gpt-6.3-astra", thinkingLevel: "high" },
      packages: [
        { kind: "npm", name: "@howaboua/pi-ask", version: "0.0.16" },
        { kind: "local", path: `${extensions}/pi-visualize-code-changes` },
        { kind: "npm", name: "@me/pi-pinned", version: "2.0.1" },
      ],
      extensions: [`${extensions}/pi-vim`, `${extensions}/silly-messages.ts`],
      shepherdrProfiles: [`${profiles}/reviewer`],
    },
    skills: [{ path: `${agentSkills}/teach`, for: ["claude"] }, { path: `${claudeSkills}/show-me`, for: ["claude"] }],
  }));
  assert.deepEqual(setup, expected);
  assert.deepEqual(leftOut.map((rule) => `${rule.kind}:${rule.name}`), [
    "claude-plugin:nexus@claude-mods", "pi-package:npm:@ramtinj95/pi-nexus", "skill:anki-cards", "skill:herdr", "pi-extension:atuin.ts",
    "pi-extension:herdr-agent-state.ts", "skill:ramtin-mode", "pi-extension:pi-better-openai-lite",
  ]);
  assert.deepEqual(byDate, ["@howaboua/pi-ask 0.0.16"]);
  assert.deepEqual(notes, [
    "leave-out skill:voxcraft-remote matches nothing to capture",
    "leave-out skill:macmini-handoff matches nothing to capture",
  ]);
});

test("an npm package written with no version resolves to the newest release published by the commit's date, prereleases and later releases aside", () => {
  const published = new Map([
    ["1.2.0", "2026-11-01T00:00:00.000Z"], ["1.10.0", "2026-12-10T00:00:00.000Z"], ["1.9.9", "2026-12-12T00:00:00.000Z"],
    ["2.0.0-beta.1", "2026-12-12T00:00:00.000Z"], ["1.11.0", "2026-12-16T19:25:12.000Z"], ["1.10.1", "2026-12-16T19:25:11.000Z"],
  ]);
  assert.equal(versionAt(published, committedAt), "1.10.1", "1.10.1, published the second the commit was, is the newest by then");
  assert.equal(versionAt(published, "2026-12-11T00:00:00Z"), "1.10.0");
  assert.equal(versionAt(published, "2026-10-01T00:00:00Z"), null);
  assert.equal(versionAt(new Map([["1.0.0-rc.1", "2026-01-01T00:00:00Z"]]), committedAt), null);
});

test("pi packages: an exact version ships as written, and a range, a tag, or no release by the commit's date is refused", () => {
  const source = thisSource();
  const packages = ["npm:@me/exact@1.2.3", "npm:@me/rc@2.0.0-rc.1", "npm:@me/range@^1.0.0", "npm:@me/tag@latest", "npm:@me/late"];
  const later = new Map([["@me/late", new Map([["1.0.0", "2026-12-17T00:00:00.000Z"]])]]);
  assert.deepEqual(problemsOf(plan(withPi(source, { packages, npmReleases: later }))), [
    "pi package npm:@me/range@^1.0.0: ^1.0.0 is not an exact version. Pin one, or write none for the newest release when the commit was made",
    "pi package npm:@me/tag@latest: latest is not an exact version. Pin one, or write none for the newest release when the commit was made",
    `pi package npm:@me/late: npm has no release of @me/late published by ${committedAt}, when aaaaaaa was committed`,
  ]);
  const { setup, byDate } = captured(plan(withPi(source, { packages: packages.slice(0, 2) })));
  assert.deepEqual(setup.pi.packages, [{ kind: "npm", name: "@me/exact", version: "1.2.3" }, { kind: "npm", name: "@me/rc", version: "2.0.0-rc.1" }]);
  assert.deepEqual(byDate, []);
});

test("pi packages: only npm and paths the layer holds ship, and a local package is not also an extension", () => {
  const source = thisSource();
  const { setup } = captured(plan(source));
  assert.deepEqual(setup.pi.packages.filter((p) => p.kind === "local"), [{ kind: "local", path: `${extensions}/pi-visualize-code-changes` }]);
  assert.ok(!setup.pi.extensions.some((path) => path.endsWith("/pi-visualize-code-changes")));
  const sources = withPi(source, { packages: [...source.pi.packages, "git:github.com/me/pi-x", "~/pkgs/viz"] });
  assert.deepEqual(problemsOf(plan(sources)), [
    `pi package git:github.com/me/pi-x: only npm: packages and paths relative to ~/.pi/agent that ${piLayer} holds at aaaaaaa are captured`,
    `pi package ~/pkgs/viz: only npm: packages and paths relative to ~/.pi/agent that ${piLayer} holds at aaaaaaa are captured`,
  ]);
});

test("a pi package leave-out names the npm package, so a settings entry that pins a version is left out too", () => {
  const source = thisSource();
  const pinned = withPi(source, { packages: source.pi.packages.map((p) => (p === "npm:@ramtinj95/pi-nexus" ? "npm:@ramtinj95/pi-nexus@0.5.0" : p)) });
  const { setup, leftOut, notes } = captured(plan(pinned));
  assert.ok(!setup.pi.packages.some((p) => p.kind === "npm" && p.name === "@ramtinj95/pi-nexus"), "pi-nexus is not shipped");
  assert.ok(leftOut.some((rule) => rule.kind === "pi-package" && rule.name === "npm:@ramtinj95/pi-nexus"));
  assert.ok(!notes.some((note) => note.includes("pi-nexus")), notes.join("\n"));
});

test("a pi default pi does not take is refused, and defaults that set nothing ship as none", () => {
  const source = thisSource();
  assert.deepEqual(problemsOf(plan(withPi(source, { defaults: { thinkingLevel: "extreme" } }))), [
    'the manifest would not parse: pi.defaults.thinkingLevel: expected one of off, minimal, low, medium, high, xhigh, max, got "extreme"',
  ]);
  assert.deepEqual(captured(plan(withPi(source, { defaults: {} }))).setup.pi.defaults, {});
});

test("Claude Code skills from another dotfiles commit than the pi part are refused, since the manifest pins one, and ship once left out", () => {
  const source = thisSource();
  const elsewhere = withHome(source, { dotfiles: { ...source.claude.dotfiles, commit: commit("d") as Commit } });
  assert.deepEqual(problemsOf(plan(elsewhere)), [
    `claude skills: they come from https://github.com/me/dotfiles at ddddddd (${root}) and the pi part from https://github.com/me/dotfiles at aaaaaaa, but the manifest pins one dotfiles commit. Capture at the same commit, or leave the skills out`,
  ]);
  const { setup } = captured(plan(elsewhere, [ramtinMode, parseLeaveOut("skill:teach"), parseLeaveOut("skill:show-me")]));
  assert.deepEqual(setup.skills, []);
  assert.equal(setup.dotfiles?.commit, commit("a"));
});

test("--keep-claude ships the current manifest's plugins and skills as they are, carries skills pinned at another commit of the repo to the pi part's commit, naming those that changed, and refuses one not there", () => {
  const current = parseAgentSetup(json(small));
  const kept: SetupSource = { ...thisSource(), claude: { kind: "kept", file: "current.json", setup: current } };
  const { setup, skillsMoved } = captured(plan(kept, []));
  assert.deepEqual(setup.claude, current.claude);
  const byPath = (skills: AgentSetup["skills"]) => [...skills].sort((x, y) => (x.path < y.path ? -1 : 1));
  assert.deepEqual(byPath(setup.skills), byPath(current.skills), "every skill ships for the harnesses it names, pi's too");
  assert.equal(skillsMoved, undefined);
  assert.deepEqual(setup.pi, captured(plan(thisSource())).setup.pi, "the pi part is the layer's, not the current manifest's");

  const older = commit("e") as Commit;
  const moved: SetupSource = { ...kept, claude: { kind: "kept", file: "current.json", setup: { ...current, dotfiles: { ...current.dotfiles!, commit: older } } } };
  const [first] = current.skills.map((skill) => skill.path);
  const trees = (now: (path: string) => string | null) => new Map(current.skills.map(({ path }) => [path, { kept: `tree-${path}`, now: now(path) }]));
  const carried = captured(plan(withPi(moved, { keptSkills: { commit: older, trees: trees((path) => (path === first ? "tree-changed" : `tree-${path}`)) } }), []));
  assert.deepEqual(byPath(carried.setup.skills), byPath(current.skills));
  assert.deepEqual(carried.setup.dotfiles, { url: current.dotfiles!.url, commit: thisSource().dotfiles.commit }, "one commit, the pi part's");
  assert.deepEqual(carried.skillsMoved, { from: older, changed: [basename(first!)] });
  assert.deepEqual(problemsOf(plan(withPi(moved, { keptSkills: { commit: older, trees: trees((path) => (path === first ? null : path)) } }), [])), [
    `skill ${basename(first!)}: ${first} is no skill, a directory with a SKILL.md, in https://github.com/me/dotfiles at aaaaaaa, where the pi part comes from. Leave it out, or capture at eeeeeee`,
  ]);
  assert.deepEqual(problemsOf(plan(moved, [])), [
    "claude skills: they come from https://github.com/me/dotfiles at eeeeeee (current.json) and the pi part from https://github.com/me/dotfiles at aaaaaaa, but the manifest pins one dotfiles commit. Capture at the same commit, or leave the skills out",
  ], "without the trees of both commits, nothing is carried");
});

test("uncommitted Claude Code skills are refused together, and --leave-out lets the rest ship", () => {
  const source = thisSource();
  const unready = withHome(source, {
    dotfiles: { ...source.claude.dotfiles, changed: new Set([...source.claude.dotfiles.changed, `${claudeSkills}/readable-log/SKILL.md`]) },
    skills: [...source.claude.skills, skill(claudeSkills, "readable-log")],
  });
  const problems = problemsOf(plan(unready, []));
  assert.equal(problems.length, 2, problems.join("\n"));
  assert.match(problems.join("\n"), /skill ramtin-mode: mac-config\/.*\/ramtin-mode is not committed/);
  assert.match(problems.join("\n"), /skill readable-log: mac-config\/.*\/readable-log is not committed/);

  const flags = ["skill:ramtin-mode", "skill:readable-log"].map(parseLeaveOut);
  const { leftOut } = captured(plan(unready, flags));
  assert.deepEqual(leftOut.filter((rule) => rule.why === "left out on the command line").map((rule) => rule.name), ["ramtin-mode", "readable-log"]);
});

test("a committed Claude Code skill with uncommitted changes, or one outside the dotfiles, is refused, and one turned off in skillOverrides ships nowhere", () => {
  const source = thisSource();
  const changed = withHome(source, { dotfiles: { ...source.claude.dotfiles, changed: new Set([`${agentSkills}/teach/SKILL.md`]) } });
  assert.deepEqual(problemsOf(plan(changed)), [`skill teach: ${agentSkills}/teach has uncommitted changes in ${root}`]);
  const outside = withHome(source, { skills: [...source.claude.skills, { name: "loose", realPath: "/Users/me/loose" }] });
  assert.deepEqual(problemsOf(plan(outside)), [`skill loose: /Users/me/loose is outside ${root}`]);
  assert.ok(!captured(plan(source)).setup.skills.some((s) => s.path.endsWith("/visualize-code-changes")));
});

const withProfile = (source: SetupSource, name: string, files: Record<string, string>, links: Record<string, string> = {}): SetupSource => withPi(source, {
  shepherdrProfiles: [...source.pi.shepherdrProfiles, { name, path: `${profiles}/${name}`, files: new Map(Object.entries(files)), links: new Map(Object.entries(links)), inRepo: true }],
});

test("a shepherdr profile that names something that cannot ship is refused, every defect named, and --leave-out shepherdr-profile lets the rest ship", () => {
  const broken = withProfile(thisSource(), "broken", {
    "profile.json": JSON.stringify({
      description: "d", model: "m", thinking: "high", tools: ["read"], prompt: "../reviewer/prompt.md", prepare: "lib/prepare.mjs",
      pi_args: ["--no-session", "~/notes.md", "/Users/me/x"],
    }),
    "lib/prepare.mjs": [
      'import { x } from "./util.mjs";', 'import "node:fs";', 'import lodash from "lodash";', 'const y = await import("../outside.mjs");',
      'const z = require("./missing.cjs");',
    ].join("\n"),
    "lib/util.mjs": "export const x = 1;",
  });
  const unparsable = withProfile(thisSource(), "unparsable", { "profile.json": "{" });
  const bare = withProfile(thisSource(), "bare", { "prompt.md": "" });
  const list = withProfile(thisSource(), "list", { "profile.json": "[]" });
  const absolute = withProfile(thisSource(), "absolute", { "profile.json": JSON.stringify({ prompt: "/Users/me/prompt.md", prepare: "~/prepare.mjs" }) });
  assert.deepEqual(problemsOf(plan(broken)), [
    "shepherdr profile broken: pi-shepherdr does not know its field tools",
    'shepherdr profile broken: prompt "../reviewer/prompt.md" is not a file in the profile',
    'shepherdr profile broken: pi_args entry "~/notes.md" is a path on this Mac',
    'shepherdr profile broken: pi_args entry "/Users/me/x" is a path on this Mac',
    'shepherdr profile broken: lib/prepare.mjs imports "lodash", which is neither node: nor a file in the profile',
    'shepherdr profile broken: lib/prepare.mjs imports "../outside.mjs", which is neither node: nor a file in the profile',
    'shepherdr profile broken: lib/prepare.mjs imports "./missing.cjs", which is neither node: nor a file in the profile',
  ]);
  assert.match(problemsOf(plan(unparsable)).join("\n"), /^shepherdr profile unparsable: profile\.json is not JSON/);
  assert.deepEqual(problemsOf(plan(bare)), ["shepherdr profile bare: it has no profile.json"]);
  assert.deepEqual(problemsOf(plan(list)), ["shepherdr profile list: profile.json is not an object"]);
  assert.deepEqual(problemsOf(plan(absolute)), [
    'shepherdr profile absolute: prompt "/Users/me/prompt.md" is not a file in the profile',
    'shepherdr profile absolute: prepare "~/prepare.mjs" is not a file in the profile',
  ]);
  const { setup, leftOut } = captured(plan(broken, [ramtinMode, parseLeaveOut("shepherdr-profile:broken")]));
  assert.deepEqual(setup.pi.shepherdrProfiles, [`${profiles}/reviewer`]);
  assert.ok(leftOut.some((rule) => rule.kind === "shepherdr-profile" && rule.name === "broken"));
});

test("a shepherdr profile's prepare file is checked through every local module it imports, cycles included", () => {
  const profile = (name: string, helper: string) => withProfile(thisSource(), name, {
    "profile.json": JSON.stringify({ description: "d", model: "m", thinking: "high", prepare: "prepare.mjs" }),
    "prepare.mjs": 'import { git } from "./lib/git.mjs";\nexport const prepare = (input) => git(input);\n',
    "lib/git.mjs": helper,
    "lib/util.mjs": 'import { git } from "./git.mjs";\nimport { spawnSync } from "node:child_process";\nexport const run = spawnSync;\n',
  });
  const reaching = profile("reaching", 'import { run } from "./util.mjs";\nimport mac from "../../mac-only.mjs";\nimport lodash from "lodash";\nexport const git = run;\n');
  assert.deepEqual(problemsOf(plan(reaching)), [
    'shepherdr profile reaching: lib/git.mjs imports "../../mac-only.mjs", which is neither node: nor a file in the profile',
    'shepherdr profile reaching: lib/git.mjs imports "lodash", which is neither node: nor a file in the profile',
  ]);
  const cyclic = profile("cyclic", 'import { run } from "./util.mjs";\nexport const git = run;\n');
  assert.deepEqual(captured(plan(cyclic)).setup.pi.shepherdrProfiles, [`${profiles}/cyclic`, `${profiles}/reviewer`]);
});

test("a committed link in a shepherdr profile ships only when it leads to a file in the profile, since the build copies the link, not what it reaches", () => {
  const linked = withProfile(thisSource(), "linked", {
    "profile.json": JSON.stringify({ description: "d", model: "m", thinking: "high", prompt: "prompt.md" }),
    "prompts/review.md": "Review.",
  }, {
    "prompt.md": "prompts/review.md",
    "private.md": "/Users/me/private/prompt.md",
    "notes.md": "../../../notes.md",
    "lib": "prompts",
    "self": ".",
    "gone.md": "prompts/gone.md",
  });
  assert.deepEqual(problemsOf(plan(linked)), [
    "shepherdr profile linked: private.md links to /Users/me/private/prompt.md, outside the profile",
    "shepherdr profile linked: notes.md links to ../../../notes.md, outside the profile",
    "shepherdr profile linked: lib links to prompts, which is not a file in the profile",
    "shepherdr profile linked: self links to ., which is not a file in the profile",
    "shepherdr profile linked: gone.md links to prompts/gone.md, which is not a file in the profile",
  ]);
  const inside = withProfile(thisSource(), "inside", {
    "profile.json": JSON.stringify({ description: "d", model: "m", thinking: "high", prompt: "prompt.md" }),
    "prompts/review.md": "Review.",
  }, { "prompt.md": "prompts/review.md" });
  assert.deepEqual(captured(plan(inside)).setup.pi.shepherdrProfiles, [`${profiles}/inside`, `${profiles}/reviewer`]);
});

test("a plugin ships only when its installed copy is byte for byte its directory at the marketplace's HEAD", () => {
  const source = thisSource();
  const withNotes = (files: PluginFiles) => withHome(source, {
    plugins: source.claude.plugins.map((p) => (p.id === "notes-compaction@claude-mods" ? { ...p, files } : p)),
  });
  const update = /claude plugin notes-compaction@claude-mods: the installed copy differs from marketplace claude-mods at bbbbbbb\. Run `claude plugin update notes-compaction@claude-mods`/;
  const edited = new Map([...notesAtHead, ["register.ts", "f".repeat(40)]]);
  const extra = new Map([...notesAtHead, ["scratch.md", "f".repeat(40)]]);
  const missing = new Map([...notesAtHead].filter(([path]) => path !== "register.ts"));
  for (const files of [edited, extra, missing]) {
    const problems = problemsOf(plan(withNotes(files)));
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, update);
  }
  assert.equal(captured(plan(withNotes(new Map([...notesAtHead, ...blobs({ ".in_use/1": "9", ".orphaned_at": "8" })])))).setup.claude.plugins.length, 2);
});

test("a plugin whose marketplace cannot be fetched from GitHub at its HEAD is refused", () => {
  const source = thisSource();
  const withMods = (mods: Home["marketplaces"][number]) => withHome(source, { marketplaces: [mods, ...source.claude.marketplaces.slice(1)] });
  assert.match(problemsOf(plan(withMods({ name: "claude-mods", github: null }))).join("\n"), /notes-compaction@claude-mods: its marketplace claude-mods is not a GitHub repo/);
  const mods = source.claude.marketplaces[0] as Extract<Home["marketplaces"][number], { github: string }>;
  assert.match(problemsOf(plan(withMods({ ...mods, onOrigin: { shown: false, why: "no tip" } }))).join("\n"), /marketplace claude-mods: HEAD bbbbbbb is not shown to be on GitHub \(no tip\)\. Run `claude plugin marketplace update claude-mods`/);
  const moved = withHome(source, { plugins: [...source.claude.plugins, { id: "gone@claude-mods", version: "1.0.0", enabled: true, files: new Map() }] });
  assert.match(problemsOf(plan(moved)).join("\n"), /claude plugin gone@claude-mods: marketplace claude-mods at bbbbbbb does not list it/);
});

test("two shipped skills with one name are refused, since the image installs each under its name", () => {
  const source = thisSource();
  const twin = withHome(source, {
    dotfiles: { ...source.claude.dotfiles, tracked: new Set([...source.claude.dotfiles.tracked, `${claudeSkills}/teach/SKILL.md`]) },
    skills: [...source.claude.skills, { name: "teach", realPath: `${root}/${claudeSkills}/teach` }],
  });
  assert.match(problemsOf(plan(twin)).join("\n"), /skills: two entries with skill name teach/);
  const renamed = withHome(source, { skills: [...source.claude.skills, { name: "teacher", realPath: `${root}/${agentSkills}/teach` }] });
  assert.match(problemsOf(plan(renamed)).join("\n"), /skill teacher: it is .*\/teach, which the image would install as teach/);
});

test("the plan is deterministic: the same sources in any listing order format to the same bytes", () => {
  const source = thisSource();
  const reversed = withPi(withHome(source, {
    plugins: [...source.claude.plugins].reverse(), marketplaces: [...source.claude.marketplaces].reverse(), skills: [...source.claude.skills].reverse(),
  }), { extensions: [...source.pi.extensions].reverse() });
  const bytes = formatAgentSetup(captured(plan(source)).setup);
  assert.equal(formatAgentSetup(captured(plan(thisSource())).setup), bytes);
  assert.equal(formatAgentSetup(captured(plan(reversed)).setup), bytes);
});

test("--leave-out takes <kind>:<name>, splitting at the first colon", () => {
  assert.deepEqual(parseLeaveOut("pi-package:npm:@me/pi-x"), { kind: "pi-package", name: "npm:@me/pi-x", why: "left out on the command line" });
  for (const bad of ["ramtin-mode", "skills:ramtin-mode", "skill:", ":ramtin-mode"]) assert.throws(() => parseLeaveOut(bad), /--leave-out takes <kind>:<name>/);
});

const kinds = ["claude-plugin", "pi-package", "skill", "pi-extension", "shepherdr-profile"] as const;

test("--leave-out takes every kind, and refuses another, an inherited name included, naming them all", () => {
  for (const kind of kinds) assert.deepEqual(parseLeaveOut(`${kind}:x`), { kind, name: "x", why: "left out on the command line" });
  for (const bad of ["plugin:x", "toString:x"]) assert.throws(() => parseLeaveOut(bad), { message: `--leave-out takes <kind>:<name> with kind one of ${kinds.join(", ")}, such as skill:ramtin-mode` });
});

const pins = { claudeCode: "2.1.337", pi: "1.10.0" } as ImageRecipe["pins"];

test("the capture summary labels each kind of leave-out", () => {
  const capture = { ...captured(plan(thisSource())), leftOut: kinds.map((kind) => ({ kind, name: "x", why: "y" })), notes: [] };
  const leftOut = captureSummary(capture, thisSource(), pins).split("\n").filter((line) => line.includes(" x: y"));
  assert.deepEqual(leftOut.map((line) => line.trim()), ["left out   claude plugin x: y", "pi package x: y", "skill x: y", "pi extension x: y", "shepherdr profile x: y"]);
});

test("the capture summary names the pi layer's commit, its defaults and each npm version picked by date, and Claude Code's version skew only when it read ~/.claude", () => {
  const source = thisSource();
  const summary = captureSummary(captured(plan(source)), source, pins);
  assert.match(summary, /\n {2}pi {9}https:\/\/github\.com\/me\/dotfiles at aaaaaaa: 3 packages, 2 extensions, 1 shepherdr profiles\n/);
  assert.match(summary, /\n {2}defaults {3}provider openai-codex \(openai in a pylon\), model gpt-6\.3-astra, thinking level high\n/);
  assert.match(summary, /\n {2}npm {8}the newest release by 2026-12-16T20:25:11\+01:00, when the commit was made:\n {13}@howaboua\/pi-ask 0\.0\.16\n/);
  assert.match(summary, /this machine runs Claude Code 2\.1\.310 and the image pins 2\.1\.337/);
  const kept: SetupSource = { ...source, claude: { kind: "kept", file: "current.json", setup: parseAgentSetup(json(small)) } };
  const keptSummary = captureSummary(captured(plan(kept)), kept, pins);
  assert.match(keptSummary, /^ {2}claude {5}kept from current\.json\n {13}notes@mods 0\.2\.11\n/);
  assert.doesNotMatch(keptSummary, /2\.1\.310/);
});

test("git remotes read as the https URL the image build fetches", () => {
  assert.equal(httpsRemote("git@github.com:ramtinJ95/dotfiles.git"), "https://github.com/ramtinJ95/dotfiles");
  assert.equal(httpsRemote("ssh://git@github.com/ramtinJ95/dotfiles.git"), "https://github.com/ramtinJ95/dotfiles");
  assert.equal(httpsRemote("https://github.com/ramtinJ95/dotfiles.git"), "https://github.com/ramtinJ95/dotfiles");
  assert.throws(() => httpsRemote("/srv/git/dotfiles"));
});

/**
 * A dotfiles repository whose one commit, at committedAt, holds `files` under the pi layer, and the URL to fetch it
 * from: a path ending in / is a directory, a { link } value a symlink, anything else a file.
 */
async function dotfilesRepo(t: { after: (fn: () => Promise<void>) => void }, files: Record<string, string | { link: string }>): Promise<{ url: string; commit: Commit }> {
  const dir = await tempDir("agent-setup-layer-", t);
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, piLayer, path);
    await mkdir(path.endsWith("/") ? full : dirname(full), { recursive: true });
    if (typeof content === "object") await symlink(content.link, full);
    else if (!path.endsWith("/")) await writeFile(full, content);
  }
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: committedAt, GIT_COMMITTER_DATE: committedAt } }).trim();
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "dotfiles");
  return { url: `file://${dir}`, commit: git("rev-parse", "HEAD") as Commit };
}
/** npm's registry as `releases` has it, recording each package it is asked about. */
const registry = (releases: Record<string, Record<string, string>>, asked: string[] = []) => async (name: string) => {
  asked.push(name);
  if (releases[name] === undefined) throw new Error(`npm has no ${name}`);
  return new Map(Object.entries(releases[name]));
};
const noClaude: ClaudeSource = {
  kind: "kept", file: "current.json",
  setup: parseAgentSetup(json({ claude: { marketplaces: [], plugins: [] }, pi: { packages: [], extensions: [], shepherdrProfiles: [] }, skills: [] })),
};
const planLayer = (pi: SetupSource["pi"], at: Commit, extra: readonly LeaveOut[] = []) => planAgentSetup({ dotfiles: { ...dotfiles, commit: at }, pi, claude: noClaude }, [...leaveOuts, ...operatorLeaveOuts, ...extra]);
const scratchRepos = async () => (await readdir(tmpdir())).filter((name) => name.startsWith("agent-setup-dotfiles-")).length;

test("the pi reader fetches the commit, reads the layer's packages, defaults and each shepherdr profile's files and unfollowed links, asks npm only about packages written with no version, and removes its scratch repository", async (t) => {
  const repo = await dotfilesRepo(t, {
    "settings.json": JSON.stringify({ defaultProvider: "openai-codex", theme: "dark", defaultModel: "gpt-6.3-astra", defaultThinkingLevel: "high", packages: ["npm:@me/pi-ask", "npm:@me/pi-pinned@2.0.1"] }),
    "shepherdr/profiles/reviewer/profile.json": '{"prompt":"prompt.md"}',
    "shepherdr/profiles/reviewer/prompt.md": "Review.",
    "shepherdr/profiles/reviewer/lib/util.mjs": "export {};",
    "shepherdr/profiles/reviewer/private.md": { link: "/Users/me/private/prompt.md" },
    "shepherdr/profiles/reviewer/loop": { link: "." },
    "shepherdr/profiles/.general-x1/general/profile.json": "{}",
    "shepherdr/profiles/notes.md": "",
  });
  const before = await scratchRepos();
  const asked: string[] = [];
  const pi = await readPiSource(repo.url, repo.commit, registry({ "@me/pi-ask": { "0.0.16": "2026-12-01T00:00:00.000Z", "0.0.17": "2026-12-17T00:00:00.000Z" } }, asked));
  assert.equal(await scratchRepos(), before, "the scratch repository is removed");
  assert.deepEqual(asked, ["@me/pi-ask"]);
  assert.equal(pi.committedAt, committedAt);
  assert.deepEqual(pi.shepherdrProfiles, [{
    name: "reviewer", path: `${profiles}/reviewer`,
    files: new Map([["lib/util.mjs", "export {};"], ["profile.json", '{"prompt":"prompt.md"}'], ["prompt.md", "Review."]]),
    links: new Map([["loop", "."], ["private.md", "/Users/me/private/prompt.md"]]), inRepo: true,
  }]);
  const { setup } = captured(planLayer({ ...pi, shepherdrProfiles: [] }, repo.commit));
  assert.deepEqual(setup.pi.packages, [{ kind: "npm", name: "@me/pi-ask", version: "0.0.16" }, { kind: "npm", name: "@me/pi-pinned", version: "2.0.1" }]);
  assert.deepEqual(setup.pi.defaults, { provider: "openai-codex", model: "gpt-6.3-astra", thinkingLevel: "high" });

  await assert.rejects(readPiSource(repo.url, commit("f") as Commit, registry({})), /git .*fetch/);
  assert.equal(await scratchRepos(), before, "a failed fetch removes the scratch repository too");
});

test("pi extensions: an entry of the layer ships when pi loads it, and every other entry is listed as left out with the reason", async (t) => {
  const repo = await dotfilesRepo(t, {
    "settings.json": JSON.stringify({ packages: ["extensions/viz"] }),
    "extensions/one.ts": "",
    "extensions/by-index/index.ts": "",
    "extensions/by-manifest/package.json": JSON.stringify({ pi: { extensions: ["./main.ts"] } }),
    "extensions/by-manifest/main.ts": "",
    "extensions/viz/package.json": JSON.stringify({ pi: { skills: ["./skills"] } }),
    "extensions/viz/skills/viz/SKILL.md": "viz",
    "extensions/docs/README.md": "",
    "extensions/unbuilt/package.json": JSON.stringify({ pi: { extensions: ["./dist/index.js"] } }),
    "extensions/broken/package.json": "{",
    "extensions/broken-indexed/package.json": "{",
    "extensions/broken-indexed/index.js": "",
    "extensions/notes.md": "",
    "extensions/.cache/x.ts": "",
  });
  const { setup, leftOut } = captured(planLayer(await readPiSource(repo.url, repo.commit, registry({})), repo.commit));
  assert.deepEqual(setup.pi.extensions, ["broken-indexed", "by-index", "by-manifest", "one.ts"].map((name) => `${extensions}/${name}`));
  assert.deepEqual(setup.pi.packages, [{ kind: "local", path: `${extensions}/viz` }]);
  assert.deepEqual(setup.pi.defaults, {});
  const nothing = leftOut.filter((rule) => rule.kind === "pi-extension");
  assert.deepEqual(nothing.map((rule) => rule.name), ["broken", "docs", "notes.md", "unbuilt"]);
  for (const rule of nothing) assert.match(rule.why, /pi loads nothing from it/);
});

test("a local pi package ships only as a path relative to ~/.pi/agent that the layer holds at the commit", async (t) => {
  const bad = ["~/pkgs/viz", "/Users/me/pkgs/viz", "../../../../../outside", "pkgs/missing"];
  const repo = await dotfilesRepo(t, {
    "settings.json": JSON.stringify({ packages: ["pkgs/viz", ...bad] }),
    "pkgs/viz/index.ts": "",
    "../../../../../outside/index.ts": "",
  });
  const pi = await readPiSource(repo.url, repo.commit, registry({}));
  assert.deepEqual(problemsOf(planLayer(pi, repo.commit)), bad.map((entry) => `pi package ${entry}: only npm: packages and paths relative to ~/.pi/agent that ${piLayer} holds at ${repo.commit.slice(0, 7)} are captured`));
  const { setup } = captured(planLayer(pi, repo.commit, bad.map((entry) => parseLeaveOut(`pi-package:${entry}`))));
  assert.deepEqual(setup.pi.packages, [{ kind: "local", path: `${piLayer}/pkgs/viz` }]);
});

test("the install check names a local pi package whose directory, declared resources or skills' SKILL.md files are missing", async () => {
  const agentDir = await tempDir("agent-setup-pi-");
  const write = async (path: string, content: string) => {
    await mkdir(dirname(join(agentDir, path)), { recursive: true });
    await writeFile(join(agentDir, path), content);
  };
  await write("packages/viz/package.json", JSON.stringify({ pi: { skills: ["./skills"] } }));
  await write("packages/viz/skills/viz/SKILL.md", "viz");
  await write("packages/bare/package.json", JSON.stringify({ pi: { skills: ["./skills"] } }));
  await write("packages/bare/skills/viz/README.md", "no SKILL.md");
  await write("packages/unbuilt/package.json", JSON.stringify({ pi: { extensions: ["./dist/index.js"] } }));
  const expected = installedLayout(parseAgentSetup(json({
    ...small,
    pi: { ...small.pi, packages: ["viz", "gone", "bare", "unbuilt"].map((name) => ({ kind: "local", path: `pi/${name}` })) },
  })));
  const actual = { ...expected, piPackages: await Promise.all(expected.piPackages.map((entry) => installedPackage(entry, agentDir))) };
  assert.deepEqual(installMismatches(expected, actual).filter((line) => line.startsWith("missing")), [
    "missing pi package packages/gone",
    "missing pi package packages/bare",
    "missing pi package packages/unbuilt",
  ]);
});

test("the image build installs and checks the agent setup without starting an agent, whose sessions and hook events the image would keep", async (t) => {
  const root = await tempDir("agent-setup-build-", t);
  const setup = join(root, "setup");
  await mkdir(setup);
  for (const file of ["install.ts", "manifest.ts"]) await copyFile(join(pylonRecipeDir, "agent-setup", file), join(setup, file));
  await writeFile(join(setup, agentSetupManifest.slice("agent-setup/".length)), json({
    dotfiles: small.dotfiles, claude: { marketplaces: [], plugins: [] }, pi: { packages: [], extensions: [], shepherdrProfiles: [] }, skills: [],
  }));
  const home = join(root, "home");
  await mkdir(join(home, ".claude"), { recursive: true });
  await writeFile(join(home, ".claude", "settings.json"), "{}\n");
  await mkdir(join(root, "bin"));
  const stub = `#!/bin/sh
echo "$(basename "$0") $*" >> ${root}/calls
case "$(basename "$0") $*" in
  git*" rev-parse HEAD") echo ${small.dotfiles.commit} ;;
  "claude plugin list --json") echo [] ;;
  pi*) echo "No API key found" ;;
esac
`;
  for (const tool of ["git", "claude", "pi"]) {
    await writeFile(join(root, "bin", tool), stub);
    await chmod(join(root, "bin", tool), 0o755);
  }
  const output = execFileSync(process.execPath, [join(setup, "install.ts")], { env: { ...process.env, HOME: home, PATH: `${join(root, "bin")}:${process.env.PATH}` }, encoding: "utf8" });
  assert.equal(output, "ok\n");
  const calls = (await readFile(join(root, "calls"), "utf8")).trim().split("\n");
  const hooks = (JSON.parse(await readFile(join(home, ".claude", "settings.json"), "utf8")) as { hooks: Record<string, { hooks: { command: string }[] }[]> }).hooks;
  const installed = Object.entries(hooks).flatMap(([hook, entries]) => entries.flatMap((entry) => entry.hooks.map((h) => `${hook} ${h.command}`)));
  assert.deepEqual(installed, claudeHooks.map(([hook, kind]) => `${hook} /usr/local/bin/nexus-claude-hook ${kind}`), "the build installed the hooks an agent run would fire");
  assert.deepEqual(calls.filter((call) => /^(claude|pi) /.test(call)), ["claude plugin list --json"]);
});

test("a clean base manifest omits dotfiles, skips git fetch, and creates ~/.claude/settings.json with Nexus's hooks alone", async (t) => {
  const clean = { claude: { marketplaces: [], plugins: [] }, pi: { packages: [], extensions: [], shepherdrProfiles: [] }, skills: [] };
  const parsed = parseAgentSetup(json(clean));
  assert.equal(parsed.dotfiles, undefined);
  const manifest = formatAgentSetup(parsed);
  assert.doesNotMatch(manifest, /dotfiles|defaults/);
  assert.deepEqual(installedLayout(parsed), { plugins: [], claudeSkills: [], piSkills: [], piExtensions: [], piPackages: [], shepherdrProfiles: [], piDefaults: [] });

  const root = await tempDir("agent-setup-clean-", t);
  const setup = join(root, "setup");
  await mkdir(setup);
  for (const file of ["install.ts", "manifest.ts"]) await copyFile(join(pylonRecipeDir, "agent-setup", file), join(setup, file));
  await writeFile(join(setup, agentSetupManifest.slice("agent-setup/".length)), manifest);
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  await mkdir(join(root, "bin"));
  const stub = `#!/bin/sh
echo "$(basename "$0") $*" >> ${root}/calls
case "$(basename "$0") $*" in
  "claude plugin list --json") echo [] ;;
  pi*) echo "No API key found" ;;
  git*) exit 99 ;;
esac
`;
  for (const tool of ["git", "claude", "pi"]) {
    await writeFile(join(root, "bin", tool), stub);
    await chmod(join(root, "bin", tool), 0o755);
  }
  const output = execFileSync(process.execPath, [join(setup, "install.ts")], { env: { ...process.env, HOME: home, PATH: `${join(root, "bin")}:${process.env.PATH}` }, encoding: "utf8" });
  assert.equal(output, "ok\n");
  const smokeOutput = execFileSync(process.execPath, [join(setup, "install.ts"), "check", JSON.stringify(installedLayout(parsed))], { env: { ...process.env, HOME: home, PATH: `${join(root, "bin")}:${process.env.PATH}` }, encoding: "utf8" });
  assert.equal(smokeOutput, "ok\n");
  const calls = (await readFile(join(root, "calls"), "utf8")).trim().split("\n");
  assert.deepEqual(calls, ["claude plugin list --json", "claude plugin list --json", "pi --offline -p hi"], "git is never called when no dotfiles items are configured, and smoke check passes");
  const settings = JSON.parse(await readFile(join(home, ".claude", "settings.json"), "utf8")) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
  assert.deepEqual(Object.keys(settings), ["hooks"], "settings.json is created with only Nexus's hooks");
  const installed = Object.entries(settings.hooks).flatMap(([hook, entries]) => entries.flatMap((entry) => entry.hooks.map((h) => `${hook} ${h.command}`)));
  assert.deepEqual(installed, claudeHooks.map(([hook, kind]) => `${hook} /usr/local/bin/nexus-claude-hook ${kind}`));
});

test("the plugins Claude Code ships with are no part of the installed layout, and any other unlisted plugin still fails the check", async (t) => {
  const root = await tempDir("agent-setup-builtin-", t);
  const setup = join(root, "setup");
  await mkdir(setup);
  for (const file of ["install.ts", "manifest.ts"]) await copyFile(join(pylonRecipeDir, "agent-setup", file), join(setup, file));
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  await mkdir(join(root, "bin"));
  const builtin = { id: "cc-plugin-verbs@builtin", version: "unknown", scope: "user", enabled: true };
  const stray = { id: "stray@somewhere", version: "1.0.0", scope: "user", enabled: true };
  const empty = JSON.stringify({ plugins: [], claudeSkills: [], piSkills: [], piExtensions: [], piPackages: [], shepherdrProfiles: [], piDefaults: [] });
  const checkWith = async (listed: unknown[]) => {
    await writeFile(join(root, "bin", "claude"), `#!/bin/sh\necho '${JSON.stringify(listed)}'\n`);
    await writeFile(join(root, "bin", "pi"), `#!/bin/sh\necho "No API key found"\n`);
    for (const tool of ["claude", "pi"]) await chmod(join(root, "bin", tool), 0o755);
    return spawnSync(process.execPath, [join(setup, "install.ts"), "check", empty], { env: { ...process.env, HOME: home, PATH: `${join(root, "bin")}:${process.env.PATH}` }, encoding: "utf8" });
  };
  const shipped = await checkWith([builtin]);
  assert.equal(shipped.stdout, "ok\n");
  assert.equal(shipped.status, 0);
  const other = await checkWith([builtin, stray]);
  assert.equal(other.stdout, "unexpected Claude plugin stray@somewhere 1.0.0 enabled\n");
  assert.equal(other.status, 1);
});

/** install.ts beside `manifest` in a scratch root, run as a home with stub claude and pi on PATH, the pi printing `piOutput`. */
async function installer(t: { after: (fn: () => Promise<void>) => void }, manifest: string, piOutput = "No API key found\n") {
  const root = await tempDir("agent-setup-install-", t);
  const setup = join(root, "setup");
  await mkdir(setup);
  for (const file of ["install.ts", "manifest.ts"]) await copyFile(join(pylonRecipeDir, "agent-setup", file), join(setup, file));
  await writeFile(join(setup, "manifest.json"), manifest);
  const home = join(root, "home");
  await mkdir(join(root, "bin"), { recursive: true });
  await mkdir(home);
  await writeFile(join(root, "pi-output"), piOutput);
  await writeFile(join(root, "bin", "claude"), "#!/bin/sh\necho []\n");
  await writeFile(join(root, "bin", "pi"), `#!/bin/sh\necho "$@" > ${join(root, "pi-args")}\ncat ${join(root, "pi-output")}\n`);
  for (const tool of ["claude", "pi"]) await chmod(join(root, "bin", tool), 0o755);
  const run = (...args: string[]) => spawnSync(process.execPath, [join(setup, "install.ts"), ...args], { env: { ...process.env, HOME: home, PATH: `${join(root, "bin")}:${process.env.PATH}` }, encoding: "utf8" });
  return { home, run, piArgs: () => readFile(join(root, "pi-args"), "utf8") };
}

test("the install merges the pi defaults into pi's settings with the provider a pylon reaches, keeping every other key, and the check names a default that differs", async (t) => {
  const manifest = formatAgentSetup(parseAgentSetup(json({
    claude: { marketplaces: [], plugins: [] },
    pi: { packages: [], extensions: [], shepherdrProfiles: [], defaults: { provider: "openai-codex", model: "gpt-6.3-astra", thinkingLevel: "high" } },
    skills: [],
  })));
  const { home, run, piArgs } = await installer(t, manifest);
  const settings = join(home, ".pi", "agent", "settings.json");
  await mkdir(dirname(settings), { recursive: true });
  await writeFile(settings, JSON.stringify({ theme: "dark", defaultProvider: "anthropic", compaction: { enabled: true } }));
  assert.equal(run().stdout, "ok\n");
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), {
    theme: "dark", defaultProvider: "openai", compaction: { enabled: true }, defaultModel: "gpt-6.3-astra", defaultThinkingLevel: "high",
  });

  await writeFile(settings, JSON.stringify({ defaultProvider: "openai", defaultModel: "gpt-6.3-astra", defaultThinkingLevel: "high" }));
  const layout = JSON.stringify(installedLayout(parseAgentSetup(manifest)));
  assert.equal(run("check", layout).stdout, "ok\n");
  assert.equal(await piArgs(), "--offline --model openai/gpt-6.3-astra -p hi\n", "the check runs the default model, not a fallback such as claude-delegation's");
  await writeFile(settings, JSON.stringify({ defaultProvider: "openai-codex", defaultModel: "gpt-6.3-astra" }));
  const drifted = run("check", layout);
  assert.equal(drifted.stdout, "missing pi default defaultProvider openai\nmissing pi default defaultThinkingLevel high\nunexpected pi default defaultProvider openai-codex\n");
  assert.equal(drifted.status, 1);
});

test("the check passes pi 1.10.0's output with no login, and fails naming the first lines when an extension threw at load or in a handler", async (t) => {
  const manifest = formatAgentSetup(parseAgentSetup(json({ claude: { marketplaces: [], plugins: [] }, pi: { packages: [], extensions: [], shepherdrProfiles: [] }, skills: [] })));
  const layout = JSON.stringify(installedLayout(parseAgentSetup(manifest)));
  const docs = "/usr/lib/node_modules/@earendil-works/pi/docs";
  const noModels = `Warning: No models available. Use /login to log into a provider via OAuth or API key. See:\n  ${docs}/providers.md\n  ${docs}/models.md\n`;
  const noLogin = await installer(t, manifest, `${noModels}No API key found for the selected model.\n`);
  assert.equal(noLogin.run("check", layout).stdout, "ok\n");
  const threw = 'Error: Failed to load extension "/home/user/.pi/agent/extensions/broken.ts": boom\n';
  const handler = "Extension error (/home/user/.pi/agent/extensions/late.ts): boom at start\n";
  for (const output of [`${threw}${noModels}Hint: Start without extensions using "pi -ne".\n`, `${threw}${noModels}No API key found for the selected model.\n`, `${handler}No API key found for openai.\n`]) {
    const check = (await installer(t, manifest, output)).run("check", layout);
    assert.equal(check.stdout, `pi does not start cleanly: ${output.trim().split("\n").slice(0, 5).join(" | ")}\n`);
    assert.equal(check.status, 1);
  }
});

test("agent-setup CLI flags need --dotfiles and --commit, take --keep-claude, --out, --dry-run and --leave-out, and refuse an empty --out", () => {
  const sha = commit("d");
  assert.deepEqual(parseAgentSetupArgs(["--dotfiles", "https://github.com/me/dotfiles.git", "--commit", sha, "--keep-claude", "--out", "/etc/nexus/agent-setup.json", "--dry-run", "--leave-out", "skill:drafts"]), {
    dotfiles: "https://github.com/me/dotfiles",
    commit: sha,
    keepClaude: true,
    dryRun: true,
    out: "/etc/nexus/agent-setup.json",
    leaveOut: [{ kind: "skill", name: "drafts", why: "left out on the command line" }],
  });
  const required = ["--dotfiles", "https://github.com/me/dotfiles", "--commit", sha];
  assert.deepEqual(parseAgentSetupArgs(required), { dotfiles: "https://github.com/me/dotfiles", commit: sha, keepClaude: false, dryRun: false, leaveOut: [] });
  assert.throws(() => parseAgentSetupArgs([]), /--dotfiles and --commit/);
  assert.throws(() => parseAgentSetupArgs(required.slice(0, 2)), /--dotfiles and --commit/);
  assert.throws(() => parseAgentSetupArgs([...required.slice(0, 3), "d0e6250"]), /--commit/);
  assert.throws(() => parseAgentSetupArgs([...required, "--out", ""]), /--out takes a file path/);
  assert.throws(() => parseAgentSetupArgs([...required, "--out", "   "]), /--out takes a file path/);
  const bare = spawnSync(process.execPath, [join(import.meta.dirname, "agent-setup.ts")], { encoding: "utf8" });
  assert.equal(bare.status, 64);
  assert.match(bare.stderr, /usage: node src\/image\/agent-setup\.ts --dotfiles <https url> --commit <sha>/);
});

test("writeCapturedSetup writes outside the repository with --out, respects --dry-run, and leaves the repo manifest untouched", async (t) => {
  const dir = await tempDir("agent-setup-out-", t);
  const recipe = await loadImageRecipe();
  const out = join(dir, "nested", "agent-setup.json");
  const first = formatAgentSetup(parseAgentSetup(json(small)));
  const second = formatAgentSetup(parseAgentSetup(json({
    ...small,
    pi: { ...small.pi, packages: [{ kind: "npm", name: "@me/pi-ask", version: "0.0.17" }] },
  })));

  const dry = await writeCapturedSetup(first, recipe, { out, dryRun: true, cwd: dir });
  assert.equal(dry.written, false);
  assert.equal(dry.before, null);
  assert.match(dry.message, new RegExp(`^Would write ${out.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}, which makes the image ${dry.after}\\. Dry run: wrote nothing\\.\n$`));
  await assert.rejects(readFile(out, "utf8"), { code: "ENOENT" });

  const created = await writeCapturedSetup(first, recipe, { out, cwd: dir });
  assert.equal(created.written, true);
  assert.equal(created.before, null);
  assert.equal(created.after, dry.after);
  assert.equal(await readFile(out, "utf8"), first);
  assert.equal(await readFile(join(pylonRecipeDir, agentSetupManifest), "utf8"), checkedIn, "the repository manifest is untouched");

  const same = await writeCapturedSetup(first, recipe, { out, cwd: dir });
  assert.equal(same.written, false);
  assert.equal(same.before, created.after);
  assert.equal(same.after, created.after);
  assert.match(same.message, /is unchanged\. The image stays /);

  const dryUpdate = await writeCapturedSetup(second, recipe, { out, dryRun: true, cwd: dir });
  assert.equal(dryUpdate.written, false);
  assert.equal(dryUpdate.before, created.after);
  assert.notEqual(dryUpdate.after, created.after);
  assert.match(dryUpdate.message, new RegExp(`makes the image ${dryUpdate.after} \\(now ${created.after}\\)`));
  assert.equal(await readFile(out, "utf8"), first, "dry run leaves the existing external file untouched");

  const updated = await writeCapturedSetup(second, recipe, { out, cwd: dir });
  assert.equal(updated.written, true);
  assert.equal(updated.before, created.after);
  assert.equal(updated.after, dryUpdate.after);
  assert.equal(await readFile(out, "utf8"), second);
  assert.match(updated.message, new RegExp(`is now ${updated.after} \\(was ${created.after}\\)`));
});

test("a pi extension, local package or shepherdr profile that links outside the dotfiles repo is refused, since the image build copies from the repo alone", async (t) => {
  const host = await tempDir("agent-setup-host-", t);
  await writeFile(join(host, "index.ts"), "");
  const repo = await dotfilesRepo(t, {
    "settings.json": JSON.stringify({ packages: ["pkgs/linked", "pkgs/inside"] }),
    "pkgs/linked": { link: host },
    "pkgs/real/index.ts": "",
    "pkgs/inside": { link: "real" },
    "extensions/host-tool": { link: host },
    "extensions/gone.ts": { link: "/nonexistent/gone.ts" },
    "extensions/one.ts": "",
    "shepherdr/profiles/host-profile": { link: host },
    "shepherdr/profiles/gone": { link: "/nonexistent/profile" },
    "shepherdr/profiles/reviewer/profile.json": "{}",
  });
  const pi = await readPiSource(repo.url, repo.commit, registry({}));
  assert.deepEqual(problemsOf(planLayer(pi, repo.commit)), [
    `pi package pkgs/linked: only npm: packages and paths relative to ~/.pi/agent that ${piLayer} holds at ${repo.commit.slice(0, 7)} are captured`,
    `pi extension gone.ts: ${extensions}/gone.ts links outside the dotfiles repo, so the image build cannot copy it`,
    `pi extension host-tool: ${extensions}/host-tool links outside the dotfiles repo, so the image build cannot copy it`,
    `shepherdr profile gone: ${profiles}/gone links outside the dotfiles repo, so the image build cannot copy it`,
    `shepherdr profile host-profile: ${profiles}/host-profile links outside the dotfiles repo, so the image build cannot copy it`,
  ]);
  const outside = ["pi-package:pkgs/linked", "pi-extension:gone.ts", "pi-extension:host-tool", "shepherdr-profile:gone", "shepherdr-profile:host-profile"];
  const { setup } = captured(planLayer(pi, repo.commit, outside.map(parseLeaveOut)));
  assert.deepEqual(setup.pi.packages, [{ kind: "local", path: `${piLayer}/pkgs/inside` }]);
  assert.deepEqual(setup.pi.extensions, [`${extensions}/one.ts`]);
  assert.deepEqual(setup.pi.shepherdrProfiles, [`${profiles}/reviewer`]);
});

test("a pi extension or local package directory with a link anywhere under it that leaves the repo or loops is refused", async (t) => {
  const host = await tempDir("agent-setup-host-", t);
  await writeFile(join(host, "passwd"), "");
  const repo = await dotfilesRepo(t, {
    "settings.json": JSON.stringify({ packages: ["pkgs/leaky", "pkgs/tidy"] }),
    "pkgs/leaky/index.ts": "",
    "pkgs/leaky/lib/host-file": { link: join(host, "passwd") },
    "pkgs/tidy/index.ts": "",
    "pkgs/tidy/shared": { link: "../../extensions/one.ts" },
    "extensions/demo/index.ts": "",
    "extensions/demo/host-file": { link: join(host, "passwd") },
    "extensions/dangling/index.ts": "",
    "extensions/dangling/gone": { link: "missing" },
    "extensions/loop/index.ts": "",
    "extensions/loop/deeper/up": { link: ".." },
    "extensions/one.ts": "",
  });
  const pi = await readPiSource(repo.url, repo.commit, registry({}));
  const short = repo.commit.slice(0, 7);
  assert.deepEqual(problemsOf(planLayer(pi, repo.commit)), [
    `pi package pkgs/leaky: only npm: packages and paths relative to ~/.pi/agent that ${piLayer} holds at ${short} are captured`,
    `pi extension dangling: ${extensions}/dangling links outside the dotfiles repo, so the image build cannot copy it`,
    `pi extension demo: ${extensions}/demo links outside the dotfiles repo, so the image build cannot copy it`,
    `pi extension loop: ${extensions}/loop links outside the dotfiles repo, so the image build cannot copy it`,
  ]);
  const { setup } = captured(planLayer(pi, repo.commit, ["pi-package:pkgs/leaky", "pi-extension:dangling", "pi-extension:demo", "pi-extension:loop"].map(parseLeaveOut)));
  assert.deepEqual(setup.pi.packages, [{ kind: "local", path: `${piLayer}/pkgs/tidy` }]);
  assert.deepEqual(setup.pi.extensions, [`${extensions}/one.ts`]);
});

test("a package npm's registry does not list is a problem only when it is not left out", async (t) => {
  const repo = await dotfilesRepo(t, { "settings.json": JSON.stringify({ packages: ["npm:@me/private", "npm:@me/pi-ask"] }) });
  const pi = await readPiSource(repo.url, repo.commit, registry({ "@me/pi-ask": { "0.0.16": "2026-12-01T00:00:00.000Z" } }));
  assert.deepEqual(problemsOf(planLayer(pi, repo.commit)), ["pi package npm:@me/private: npm's registry did not list the releases of @me/private (npm has no @me/private)"]);
  const { setup } = captured(planLayer(pi, repo.commit, [parseLeaveOut("pi-package:npm:@me/private")]));
  assert.deepEqual(setup.pi.packages, [{ kind: "npm", name: "@me/pi-ask", version: "0.0.16" }]);
});

test("the pi reader gives each kept skill's tree at the kept commit and at the captured one, null where it is gone or lost its SKILL.md", async (t) => {
  const repo = await dotfilesRepo(t, {
    "settings.json": JSON.stringify({ packages: [] }),
    "skills/same/SKILL.md": "same\n",
    "skills/edited/SKILL.md": "before\n",
    "skills/gone/SKILL.md": "gone\n",
    "skills/hollowed/SKILL.md": "hollowed\n",
    "skills/hollowed/scripts/run.sh": "true\n",
  });
  const dir = repo.url.slice("file://".length);
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: committedAt, GIT_COMMITTER_DATE: committedAt } }).trim();
  await writeFile(join(dir, piLayer, "skills/edited/SKILL.md"), "after\n");
  git("rm", "-q", "-r", `${piLayer}/skills/gone`);
  git("rm", "-q", `${piLayer}/skills/hollowed/SKILL.md`);
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qam", "later");
  const later = git("rev-parse", "HEAD") as Commit;
  const paths = ["same", "edited", "gone", "hollowed"].map((name) => `${piLayer}/skills/${name}`);
  const pi = await readPiSource(repo.url, later, registry({}), { commit: repo.commit, paths });
  assert.equal(pi.keptSkills?.commit, repo.commit);
  const trees = pi.keptSkills!.trees;
  assert.equal(trees.get(paths[0]!)!.now, trees.get(paths[0]!)!.kept);
  assert.notEqual(trees.get(paths[1]!)!.now, trees.get(paths[1]!)!.kept);
  assert.match(trees.get(paths[1]!)!.now!, /^[0-9a-f]{40}$/);
  assert.deepEqual([trees.get(paths[2]!)!.now === null, trees.get(paths[2]!)!.kept !== null], [true, true]);
  assert.deepEqual([trees.get(paths[3]!)!.now === null, trees.get(paths[3]!)!.kept !== null], [true, true], "a directory left without its SKILL.md is no skill");
  assert.equal((await readPiSource(repo.url, later, registry({}))).keptSkills, undefined);
});
