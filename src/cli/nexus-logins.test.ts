import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { main } from "./main.ts";
import { setup } from "../test-support/cli-kit.ts";
import { loginStore, NoGithubIdentity } from "../control/logins.ts";
import type { Credential } from "@earendil-works/pi-ai";
import { chatgptLogins, codexPasted, githubLogins, type ChatgptSignInFlow } from "../control/login-flows.ts";
import type { CodexLogin } from "../control/harness/credentials.ts";
import { codexSignedOut } from "../protocol/secret-grants.ts";
import { GithubRefreshRefused } from "../control/github-app.ts";
import type { Person } from "../foundation/ids.ts";
import { tempDir } from "../test-support/kit.ts";
import { alice } from "../test-support/api-kit.ts";
import { tailnet } from "../test-support/people.ts";
import { peopleOf } from "../control/people.ts";
import { harnesses, type HarnessDefinition } from "../protocol/harnesses.ts";

const token = "sk-ant-oat01-made-up-0000";

test("login reads a token from stdin and logins says which are set, never what they are", async (t) => {
  const s = await setup(t);
  const stored = await s.nexus(["login", "claude"], undefined, `${token}\n`);
  assert.equal(stored.code, 0, stored.stderr);
  assert.equal(stored.stdout, "Stored your Claude token.\nLogins of operator:\nLogin    State\nclaude   set\ngithub   not set\nchatgpt  not set\n");
  const listed = await s.nexus(["logins", "--json"]);
  assert.deepEqual(JSON.parse(listed.stdout), { person: "operator", set: { claude: true, github: false, chatgpt: false }, broken: {} });
  const removed = await s.nexus(["logout", "claude"]);
  assert.match(removed.stdout, /^Removed your Claude token, if one was set\.\n.*\nclaude   not set\n/s);
  for (const run of [stored, listed, removed]) assert.ok(!`${run.stdout}${run.stderr}`.includes(token));
});

test("login refuses a terminal's stdin, an empty one, and a kind it does not know, before it calls the API", async (t) => {
  const s = await setup(t);
  const stdin = Object.assign(new PassThrough(), { isTTY: true });
  const stderr = new PassThrough();
  let shown = "";
  stderr.on("data", (chunk: Buffer) => { shown += chunk.toString(); });
  assert.equal(await main(["login", "github"], { stdin, stdout: new PassThrough(), stderr, env: s.env() }), 64);
  assert.match(shown, /reads the token from stdin, so a terminal never shows it\. Pipe it in, such as: pbpaste \| nexus login github/);
  assert.match((await s.nexus(["login", "github"], undefined, "\n")).stderr, /read no token from stdin/);
  assert.match((await s.nexus(["login", "codex"], undefined, token)).stderr, /no login codex: the logins are claude, github/);
  assert.deepEqual(JSON.parse((await s.nexus(["logins", "--json"])).stdout).set, { claude: false, github: false, chatgpt: false });
});

test("nexus login github runs the GitHub App device flow in a terminal, polls to completion, and nexus logins names a broken GitHub login", async (t) => {
  const storeDir = await tempDir("nexus-cli-ghapp-", t);
  const logins = loginStore(storeDir);
  let polls = 0;
  const ghLogins = githubLogins({
    logins,
    flow: {
      async start() {
        return { deviceCode: "dc_cli", userCode: "WXYZ-9876", verificationUri: "https://github.com/login/device", expiresAtMs: Date.now() + 600_000, intervalSeconds: 0 };
      },
      async poll() {
        polls++;
        if (polls === 1) return { kind: "pending" };
        if (polls === 2) throw new Error("GitHub answered the device sign-in poll with HTTP 502");
        return { kind: "complete", credential: { accessToken: "ghu_cli_1", expiresAt: Date.now() + 60_000, refreshToken: "ghr_cli_1" } };
      },
    },
    githubIdentity: async () => ({ name: "Operator", email: "1+op@users.noreply.github.com" }),
    changed() {},
  });
  t.after(() => ghLogins.close());
  const s = await setup(t, { logins, githubLogins: ghLogins });

  const stdin = Object.assign(new PassThrough(), { isTTY: true });
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c: Buffer) => { out += c.toString(); });
  stderr.on("data", (c: Buffer) => { err += c.toString(); });

  assert.equal(await main(["login", "github"], { stdin, stdout, stderr, env: s.env() }), 0, err);
  assert.match(err, /https:\/\/github\.com\/login\/device/);
  assert.match(err, /Code: WXYZ-9876/);
  assert.match(out, /Signed in to GitHub\./);
  assert.match(out, /github\s+set/);
  assert.ok(!`${out}${err}`.includes("ghu_cli_1") && !`${out}${err}`.includes("ghr_cli_1"));

  // Mark the GitHub login broken via a permanently refused refresh and check `nexus logins` names it.
  await logins.refreshGithubApp("operator" as Person, async () => {
    throw new GithubRefreshRefused("GitHub refused to refresh it with bad_refresh_token");
  }, Date.now());
  const listed = await s.nexus(["logins"]);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /github\s+broken since .+, as GitHub refused to refresh it with bad_refresh_token\. Run nexus login github/);
});

test("nexus login github surfaces a terminal 502 identity failure immediately without retrying into no-pending-sign-in", async (t) => {
  const storeDir = await tempDir("nexus-cli-ghapp-idfail-", t);
  const logins = loginStore(storeDir);
  const ghLogins = githubLogins({
    logins,
    flow: {
      async start() {
        return { deviceCode: "dc_idfail", userCode: "IDFL-0001", verificationUri: "https://github.com/login/device", expiresAtMs: Date.now() + 600_000, intervalSeconds: 0 };
      },
      async poll() {
        return { kind: "complete", credential: { accessToken: "ghu_idfail", expiresAt: Date.now() + 60_000, refreshToken: "ghr_idfail" } };
      },
    },
    githubIdentity: async () => { throw new NoGithubIdentity("GitHub answered GET /user with 500", false); },
    changed() {},
  });
  t.after(() => ghLogins.close());
  const s = await setup(t, { logins, githubLogins: ghLogins });

  const stdin = Object.assign(new PassThrough(), { isTTY: true });
  const stderr = new PassThrough();
  let err = "";
  stderr.on("data", (c: Buffer) => { err += c.toString(); });
  assert.notEqual(await main(["login", "github"], { stdin, stdout: new PassThrough(), stderr, env: s.env() }), 0);
  assert.match(err, /the github login was not stored: GitHub answered GET \/user with 500/);
  assert.doesNotMatch(err, /no GitHub sign-in pending/);
});

test("nexus login stores a key for a harness the control plane defines, nexus logins lists it, and nexus logout removes it", async (t) => {
  const people = peopleOf({ [tailnet.alice.UserProfile!.LoginName]: "admin" });
  const repl: HarnessDefinition = {
    label: "REPL", menu: { text: "New REPL", place: 4 }, activity: "herdr",
    signIn: { grants: [{ name: "REPL_API_KEY", hosts: ["api.repl.example"] }], held: false }, session: null, setup: { files: [] }, shared: true,
    install: { kind: "none" },
  };
  const s = await setup(t, { people, harnesses: { repl } });
  s.callAs(alice);
  const key = "repl-made-up-key-0000";
  const stored = await s.nexus(["login", "repl"], undefined, `${key}\n`);
  assert.equal(stored.code, 0, stored.stderr);
  assert.equal(stored.stdout, "Stored your repl key.\nLogins of alice@example.com:\nLogin    State\nclaude   set\ngithub   set\nchatgpt  not set\nrepl     set\n");
  assert.deepEqual(JSON.parse((await s.nexus(["logins", "--json"])).stdout).set, { claude: true, github: true, chatgpt: false, repl: true });
  const stdin = Object.assign(new PassThrough(), { isTTY: true });
  const stderr = new PassThrough();
  let shown = "";
  stderr.on("data", (chunk: Buffer) => { shown += chunk.toString(); });
  assert.equal(await main(["login", "nope"], { stdin, stdout: new PassThrough(), stderr, env: s.env() }), 64);
  assert.match(shown, /no login nope: the logins are claude, github, chatgpt, repl/, "a name the control plane does not know is refused before a key is read");
  const removed = await s.nexus(["logout", "repl"]);
  assert.match(removed.stdout, /^Removed your repl key, if one was set\.\n.*\nrepl     not set\n$/s);
  for (const run of [stored, removed]) assert.ok(!`${run.stdout}${run.stderr}`.includes(key));
});

test("nexus login chatgpt-codex signs the install in through the pasted address, nexus logins shows it, and nexus logout chatgpt-codex signs it out", async (t) => {
  let held: Credential | undefined;
  const login: CodexLogin = {
    token: async () => held?.type === "oauth" ? held.access : codexSignedOut,
    signedIn: async () => held !== undefined,
    broken: () => undefined,
    store: async (exchange) => { held = await exchange(); },
    remove: async () => { held = undefined; },
  };
  const flow: ChatgptSignInFlow = async (_deviceId, interaction) => {
    interaction.notify({ type: "auth_url", url: "https://auth.openai.com/oauth/authorize?state=cli-state" });
    const pasted = new URL(await interaction.prompt({ type: "manual_code", message: "paste" }));
    return { type: "oauth", access: `codex-${pasted.searchParams.get("code")}`, refresh: "r", expires: Date.now() + 3_600_000 };
  };
  const signIns = chatgptLogins({ login: codexPasted, logins: { chatgptDevice: async () => "", signedIn: (_, exchange) => login.store(exchange) }, flow, changed() {} });
  t.after(() => signIns.close());
  const s = await setup(t, { codex: { login, signIns } });

  const signedIn = await s.nexus(["login", "chatgpt-codex"], undefined, "http://localhost:1455/auth/callback?code=cli-code&state=cli-state\n");
  assert.equal(signedIn.code, 0, signedIn.stderr);
  assert.match(signedIn.stderr, /Open this URL in a browser and approve:\n\n {2}https:\/\/auth\.openai\.com\/oauth\/authorize\?state=cli-state\n\nThe browser then lands on an address that starts with http:\/\/localhost:1455\/auth\/callback/);
  assert.match(signedIn.stdout, /^Signed in to ChatGPT for Codex\. .*\nLogins of operator:\n.*chatgpt-codex +set\n$/s);
  assert.equal(await login.token(), "codex-cli-code");
  assert.equal(JSON.parse((await s.nexus(["logins", "--json"])).stdout).set["chatgpt-codex"], true);
  const out = await s.nexus(["logout", "chatgpt-codex"]);
  assert.equal(out.code, 0, out.stderr);
  assert.match(out.stdout, /^Removed your ChatGPT for Codex login, if one was set\.\n.*chatgpt-codex +not set\n$/s);
  assert.equal(await login.token(), codexSignedOut);
});
