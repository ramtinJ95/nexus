import { test } from "node:test";
import assert from "node:assert/strict";
import type { NodeName, ProjectId, PylonId } from "../ids.ts";
import { chatgptTokenGrant, githubTokenGrant, ownerGrants } from "../protocol/secret-grants.ts";
import { renderOverlay, type PylonOverlay } from "./overlay.ts";
import { latest } from "./agent-protocol.ts";
import { noChangeAnswer } from "./prompts.ts";

const overlay: PylonOverlay = {
  pylonId: "pylon-th-1" as PylonId,
  threadId: "th-1",
  project: "spoon" as ProjectId,
  node: "rj-firebat" as NodeName,
  allowedHosts: ["github.com"],
  previews: [],
  logins: [],
  dotfiles: { repo: "https://github.com/example/dotfiles.git", ref: "main" },
  repo: { kind: "empty", branch: "main" },
  secrets: [],
  reviewsBuilders: false,
};
const guide = renderOverlay(overlay).find((f) => f.path === "/home/user/.nexus/PYLON.md")!.content;
const section = (heading: string) => guide.split(`\n## ${heading}\n`)[1]!.split("\n## ")[0]!;
const guideOf = (o: PylonOverlay) => renderOverlay(o).find((f) => f.path === "/home/user/.nexus/PYLON.md")!.content;
const sectionOf = (o: PylonOverlay, heading: string) => guideOf(o).split(`\n## ${heading}\n`)[1]!.split("\n## ")[0]!;

test("the guide's reviewer spawn names every field shepherdr requires for it", () => {
  const review = section("Review before a pull request");
  assert.match(review, /`agent_type: "reviewer"`/);
  assert.match(review, /`label`/);
  assert.match(review, /`base`/);
});

test("in a project that reviews its builders, the guide shows the no-change block under the thread's own token, which the nudger reads", () => {
  const reviewed = renderOverlay({ ...overlay, reviewsBuilders: true }).find((f) => f.path === "/home/user/.nexus/PYLON.md")!.content;
  const noChange = reviewed.split("\n## When the task needs no change\n")[1]!.split("\n## ")[0]!;
  assert.deepEqual(latest([noChange], noChangeAnswer.fence, noChangeAnswer.schema, overlay.threadId), { token: "th-1", reason: "why no change is needed, and how you checked" });
  assert.ok(!guide.includes("nexus-no-change"), "a project that does not review its builders has no use for the block");
});

test("the guide's Shell section warns that pkill -f matches its own command and says when a bracket pattern avoids it", () => {
  const shell = section("Shell");
  assert.match(shell, /`pkill -f`.*match the shell that runs them/);
  assert.match(shell, /`pkill -f '\[s\]tack\.ts'`, which cannot match its own text, in a command that names `stack\.ts` nowhere else/);
  assert.match(shell, /Claude Code alone refuses a command that starts with a long `sleep`/);
  assert.ok(guide.indexOf("\n## Shell\n") < guide.indexOf("\n## Services\n"));
});

test("the guide's Repository section tells the agent to push through origin and not to pipe the push into head, for a clone and an empty repository", () => {
  const repos: PylonOverlay["repo"][] = [
    { kind: "clone", url: "https://github.com/example/spoon.git", checkout: { branch: "main", commit: "abc123" } },
    { kind: "empty", branch: "main" },
  ];
  for (const repo of repos) {
    const pylonGuide = renderOverlay({ ...overlay, repo, secrets: [githubTokenGrant] }).find((f) => f.path === "/home/user/.nexus/PYLON.md")!.content;
    const repository = pylonGuide.split("\n## Repository\n")[1]!.split("\n## ")[0]!;
    assert.match(repository, /push through a named remote such as `origin`/, repo.kind);
    assert.match(repository, /A push piped into `head` can die after GitHub takes it and before git writes the record/, repo.kind);
    assert.match(repository, /shorten the output with `tail` instead/, repo.kind);
    assert.match(repository, /If a push was cut short, push the same branch through `origin` again before any fetch, which records it; after a fetch, only a push that moves the branch records it\./, repo.kind);
  }
});

test("an owner's boot tells the agent Codex runs on the owner's ChatGPT login and pi is off, and a one-person boot's that both run on the install's", () => {
  const solo = { ...overlay, logins: ["chatgpt", "claude"] as PylonOverlay["logins"], secrets: [chatgptTokenGrant] };
  assert.equal(sectionOf(solo, "Logins"), "\npi is already signed in to ChatGPT as its `openai` provider, so models such as `openai/gpt-6-astra` work without a login. Nexus rewrites that entry of ~/.pi/agent/auth.json on every boot. pi's `openai-codex` provider is not signed in, and needs no `/login`.\n\nCodex runs on the same ChatGPT login. Its model provider sends `NEXUS_CHATGPT_TOKEN`, a placeholder that is swapped for the token only in requests to api.openai.com, and Nexus rewrites its part of ~/.codex/config.toml on every boot.\n\nThis project also allows these logins: claude. Sign in with the device-code flow, which shows a code to enter in a browser on another device. A browser-callback login fails, because its callback listens inside this pylon, where that browser cannot reach it.\n\nA pi agent you start runs on pi's `openai` provider, which is signed in here. If it stops on a login or model error anyway, say in your reply and in the pull request what was skipped and why, and go on with the work.\n");
  const owner = { ...overlay, secrets: Object.values(ownerGrants) };
  const logins = sectionOf(owner, "Logins");
  assert.match(logins, /Codex runs on the ChatGPT login of this pylon's owner, which they sign in to with `nexus login chatgpt`/);
  assert.match(logins, /pi is off on a shared install, so it is not signed in/);
  assert.ok(!logins.includes("pi is already signed in"));
});

test("the guide's Logins section says whether a pi agent can run on pi's openai provider, for each ChatGPT grant, and the review section does not", () => {
  const variants: [PylonOverlay["secrets"], RegExp][] = [
    [[chatgptTokenGrant], /A pi agent you start runs on pi's `openai` provider, which is signed in here\./],
    [Object.values(ownerGrants), /pi is off on a shared install, so its `openai` provider is not signed in and a pi agent you start on it stops with `Provider is not configured: openai`\./],
    [[], /This pylon was not granted the ChatGPT token, so pi is not signed in and a pi agent you start on its `openai` provider stops with `Provider is not configured: openai`\..* The human can add the `chatgpt` login to the project/],
  ];
  for (const [secrets, paragraph] of variants) {
    const o = { ...overlay, secrets };
    const logins = sectionOf(o, "Logins");
    assert.match(logins, paragraph);
    assert.match(logins, /say in your reply and in the pull request what was skipped and why, and go on with the work\./i);
    assert.doesNotMatch(sectionOf(o, "Review before a pull request"), /openai|Provider is not configured/);
  }
});

test("guideFile's text takes the built-in review section's place, after Logins", () => {
  const custom = { ...overlay, reviewsBuilders: true, guide: "## Pull requests\n\nHave the operator's reviewer check your diff before you open a pull request.\n" };
  const md = guideOf(custom);
  const headings = md.split("\n").filter((line) => line.startsWith("## "));
  assert.deepEqual(headings.slice(headings.indexOf("## Logins"), headings.indexOf("## Shell")), ["## Logins", "## Pull requests", "## When the task needs no change"]);
  assert.equal(sectionOf(custom, "Pull requests"), "\nHave the operator's reviewer check your diff before you open a pull request.\n");
  assert.doesNotMatch(md, /Review before a pull request|mcp__shepherdr__agents/);
});

test("a guideFile that opens with an indented code block keeps its indentation", () => {
  const md = guideOf({ ...overlay, guide: "\n    npm run lint\n    npm test\n\n" });
  assert.match(md, /\n\n {4}npm run lint\n {4}npm test\n\n## Shell\n/);
});

test("a guideFile that holds the built-in review section renders the same PYLON.md as no guideFile", () => {
  for (const o of [overlay, { ...overlay, reviewsBuilders: true, secrets: [chatgptTokenGrant] }]) {
    const builtIn = `## Review before a pull request\n${sectionOf(o, "Review before a pull request")}`;
    assert.equal(guideOf({ ...o, guide: builtIn }), guideOf(o));
  }
});
