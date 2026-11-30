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
  const sectionOf = (o: PylonOverlay, heading: string) => renderOverlay(o).find((f) => f.path === "/home/user/.nexus/PYLON.md")!.content.split(`\n## ${heading}\n`)[1]!.split("\n## ")[0]!;
  const solo = { ...overlay, logins: ["chatgpt", "claude"] as PylonOverlay["logins"], secrets: [chatgptTokenGrant] };
  assert.equal(sectionOf(solo, "Logins"), "\npi is already signed in to ChatGPT as its `openai` provider, so models such as `openai/gpt-6-astra` work without a login. Nexus rewrites that entry of ~/.pi/agent/auth.json on every boot. pi's `openai-codex` provider is not signed in, and needs no `/login`.\n\nCodex runs on the same ChatGPT login. Its model provider sends `NEXUS_CHATGPT_TOKEN`, a placeholder that is swapped for the token only in requests to api.openai.com, and Nexus rewrites its part of ~/.codex/config.toml on every boot.\n\nThis project also allows these logins: claude. Sign in with the device-code flow, which shows a code to enter in a browser on another device. A browser-callback login fails, because its callback listens inside this pylon, where that browser cannot reach it.\n");
  assert.match(sectionOf(solo, "Review before a pull request"), /The reviewer runs on pi's `openai` provider, which is signed in here/);
  const owner = { ...overlay, secrets: Object.values(ownerGrants) };
  const logins = sectionOf(owner, "Logins");
  assert.match(logins, /Codex runs on the ChatGPT login of this pylon's owner, which they sign in to with `nexus login chatgpt`/);
  assert.match(logins, /pi is off on a shared install, so it is not signed in/);
  assert.ok(!logins.includes("pi is already signed in"));
  assert.match(sectionOf(owner, "Review before a pull request"), /pi is off on a shared install, so its `openai` provider is not signed in/);
});
