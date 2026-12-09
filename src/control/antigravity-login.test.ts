import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { antigravityLogins, antigravityLoginFile, antigravitySignInMs, googleSignInUrl } from "./antigravity-login.ts";
import { tokenHandoff } from "./chatgpt-token.ts";
import { parseConfig } from "./config.ts";
import { antigravityRedirect } from "../contract/logins.ts";
import { antigravityTokenGrant } from "../protocol/secret-grants.ts";
import { agyLogin, agyLoginScript } from "../probe/guest/launchers.ts";
import { checkoutDir } from "../../images/pylon/nexus-contract.ts";
import type { NodeName } from "../foundation/ids.ts";

const run = promisify(execFile);
const leakMarker = "LEAKMARK";
const client = { clientId: "made-up-client.apps.example.com", clientSecret: "made-up-client-secret" };

/** `after` holds the answer back until it settles. */
type Answer = { status: number; body: unknown; after?: Promise<void> };

async function googleTokenEndpoint(t: { after(fn: () => unknown): void }) {
  const forms: Record<string, string>[] = [];
  const answers: Answer[] = [];
  const server = createServer(async (req: IncomingMessage, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    forms.push(Object.fromEntries(new URLSearchParams(body)));
    const answer = answers.shift() ?? { status: 500, body: { error: "no_answer_queued" } };
    await answer.after;
    res.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}/token`, forms, answers };
}

const granted = (n: number, refresh = true) => ({
  status: 200,
  body: { access_token: `ya29.${leakMarker}-access-${n}`, expires_in: 3599, scope: "openid", token_type: "Bearer", id_token: `${leakMarker}-id`, ...refresh ? { refresh_token: `1//${leakMarker}-refresh` } : {} },
});

async function setup(t: { after(fn: () => unknown): void }, clientMode = 0o600) {
  const dir = await mkdtemp(join(tmpdir(), "antigravity-"));
  const clientFile = join(dir, "antigravity-client.json");
  await writeFile(clientFile, JSON.stringify(client), { mode: clientMode });
  const google = await googleTokenEndpoint(t);
  let at = Date.parse("2026-12-05T12:00:00Z");
  const logged: string[] = [];
  const file = antigravityLoginFile(join(dir, "harness-credentials.json"));
  const logins = antigravityLogins({ file, clientFile, tokenUrl: google.url, now: () => at, log: (line) => logged.push(line) });
  const answered: string[] = [];
  const caught = async <T>(work: Promise<T>) => work.then((value) => { answered.push(String(JSON.stringify(value))); return value; }, (err: Error) => { answered.push(err.message); throw err; });
  return {
    dir, file, clientFile, google, logins, logged, caught,
    seen: () => [...answered, ...logged],
    advance(ms: number) { at += ms; },
  };
}

async function signIn(s: Awaited<ReturnType<typeof setup>>) {
  const { url } = await s.caught(s.logins.start());
  s.google.answers.push(granted(1));
  await s.caught(s.logins.finish("4/0made-up-code"));
  return new URL(url);
}

test("the link asks for agy's scopes offline, with a PKCE challenge of the verifier the exchange sends, and the exchange stores the login in a mode 0600 file of its own", async (t) => {
  const s = await setup(t);
  const { url, endsAt } = await s.logins.start();
  const link = new URL(url);
  assert.equal(`${link.origin}${link.pathname}`, googleSignInUrl);
  const params = Object.fromEntries(link.searchParams);
  assert.deepEqual(Object.keys(params).toSorted(), ["access_type", "client_id", "code_challenge", "code_challenge_method", "prompt", "redirect_uri", "response_type", "scope", "state"]);
  assert.deepEqual({ ...params, code_challenge: "", state: "" }, {
    access_type: "offline", client_id: client.clientId, code_challenge: "", code_challenge_method: "S256", prompt: "consent",
    redirect_uri: antigravityRedirect, response_type: "code", state: "",
    scope: "https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/cclog https://www.googleapis.com/auth/experimentsandconfigs https://www.googleapis.com/auth/aicode openid",
  });
  assert.match(params["code_challenge"]!, /^[A-Za-z0-9_-]{43}$/);
  assert.match(params["state"]!, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(endsAt, new Date(Date.parse("2026-12-05T12:00:00Z") + antigravitySignInMs).toISOString());

  s.google.answers.push(granted(1));
  assert.deepEqual(await s.logins.finish(" 4/0made-up-code\n"), { state: "signed-in" });
  const [exchange] = s.google.forms;
  assert.deepEqual({ ...exchange, code_verifier: "" }, {
    client_id: client.clientId, client_secret: client.clientSecret, code: "4/0made-up-code", code_verifier: "",
    grant_type: "authorization_code", redirect_uri: antigravityRedirect,
  });
  assert.equal(createHash("sha256").update(exchange!["code_verifier"]!).digest("base64url"), params["code_challenge"]);
  assert.equal((await stat(s.file)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(s.file, "utf8")), { state: "signed-in", refreshToken: `1//${leakMarker}-refresh`, accessToken: `ya29.${leakMarker}-access-1`, expiresAt: "2026-12-05T12:59:59.000Z" });
  assert.equal(await s.logins.token(), `ya29.${leakMarker}-access-1`);
  assert.equal(s.google.forms.length, 1, "a fresh token needs no refresh");
  await assert.rejects(s.logins.finish("4/0made-up-code"), /no Antigravity sign-in is pending/, "a code is taken once");
});

test("the callback's whole address is taken for its code when its state is this sign-in's", async (t) => {
  const s = await setup(t);
  const state = new URL((await s.logins.start()).url).searchParams.get("state")!;
  await assert.rejects(s.logins.finish(`${antigravityRedirect}?state=other&code=4/0x`), { kind: "invalid", message: /state differs/ });
  s.google.answers.push(granted(1));
  await s.logins.finish(`${antigravityRedirect}?state=${state}&code=4/0from-url`);
  assert.equal(s.google.forms[0]!["code"], "4/0from-url");
});

test("no sign-in starts while another exchanges its code, so an older login never lands over a newer one", async (t) => {
  const s = await setup(t);
  await s.logins.start();
  const held = Promise.withResolvers<void>();
  s.google.answers.push({ ...granted(1), after: held.promise });
  const finishing = s.logins.finish("4/0first");
  while (s.google.forms.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  await assert.rejects(s.logins.start(), { message: /exchanging its code with Google/ });
  held.resolve();
  await finishing;
  await s.logins.start();
  s.google.answers.push(granted(2));
  await s.logins.finish("4/0second");
  assert.equal(await s.logins.token(), `ya29.${leakMarker}-access-2`);
});

test("a sign-in ends at its deadline", async (t) => {
  const s = await setup(t);
  await s.logins.start();
  s.advance(antigravitySignInMs);
  await assert.rejects(s.logins.finish("4/0late"), /no Antigravity sign-in is pending/);
  assert.equal(s.google.forms.length, 0);
});

test("the login is refreshed with ten minutes left, keeps its refresh token, and a probe that starts after the refresh gets the current token", async (t) => {
  const s = await setup(t);
  await signIn(s);
  const put: [string, string, string][] = [];
  const probe = (node: string) => ({ node: node as NodeName, async putSecret(name: string, value: string) { put.push([node, name, value]); } });
  const probes = [probe("rj-firebat")];
  const handoff = tokenHandoff({ grant: antigravityTokenGrant, probes: () => probes, token: s.logins.token, log: (line) => s.logged.push(line) });
  await handoff.poll();
  s.advance(49 * 60_000);
  await handoff.poll();
  assert.equal(s.google.forms.length, 1, "with 10 minutes 59 seconds left it is not refreshed yet");
  s.advance(60_000);
  s.google.answers.push(granted(2, false));
  await handoff.poll();
  assert.deepEqual(s.google.forms[1], { client_id: client.clientId, client_secret: client.clientSecret, grant_type: "refresh_token", refresh_token: `1//${leakMarker}-refresh` });
  assert.deepEqual(JSON.parse(await readFile(s.file, "utf8")), { state: "signed-in", refreshToken: `1//${leakMarker}-refresh`, accessToken: `ya29.${leakMarker}-access-2`, expiresAt: "2026-12-05T13:49:59.000Z" });
  probes.push(probe("infra-testbench"));
  handoff.observed({ heldSecrets: [antigravityTokenGrant.name], grants: { secrets: [], gitSsh: false } });
  await handoff.poll();
  assert.deepEqual(put.filter(([node]) => node === "infra-testbench"), [["infra-testbench", "NEXUS_ANTIGRAVITY_TOKEN", `ya29.${leakMarker}-access-2`]]);
  assert.deepEqual(put.map(([, name]) => name).filter((name) => name !== antigravityTokenGrant.name), []);
  assert.deepEqual(s.logged, []);
});

test("a refresh Google refuses with invalid_grant signs the login out, and nothing tries it again until the next sign-in", async (t) => {
  const s = await setup(t);
  await signIn(s);
  s.advance(55 * 60_000);
  s.google.answers.push({ status: 400, body: { error: "invalid_grant", error_description: `Token has been expired or revoked. ${leakMarker}` } });
  assert.equal(await s.caught(s.logins.token()), undefined);
  assert.deepEqual(await s.logins.state(), { state: "signed-out", at: "2026-12-05T12:55:00.000Z", why: "Google refused its refresh with invalid_grant" });
  assert.deepEqual(JSON.parse(await readFile(s.file, "utf8")), { state: "signed-out", at: "2026-12-05T12:55:00.000Z", why: "Google refused its refresh with invalid_grant" }, "the dead refresh token is not kept");
  assert.deepEqual(s.logged, ["the Antigravity login is signed out, as Google refused its refresh with invalid_grant. Run nexus login antigravity"]);
  s.advance(5 * 60_000);
  assert.equal(await s.logins.token(), undefined);
  assert.equal(s.google.forms.length, 2, "a signed-out login is not refreshed");
  await signIn(s);
  assert.deepEqual(await s.logins.state(), { state: "signed-in" });
  for (const line of s.seen()) assert.ok(!line.includes(leakMarker), `${line} holds nothing Google answered`);
});

test("a refresh that fails for a reason that passes keeps the login, says why without Google's answer, and the next pass tries again", async (t) => {
  const s = await setup(t);
  await signIn(s);
  s.advance(55 * 60_000);
  s.google.answers.push({ status: 503, body: { error: "backend_error", error_description: leakMarker } }, { status: 400, body: { error: "invalid_client", error_description: leakMarker } }, { status: 200, body: { note: leakMarker } });
  await assert.rejects(s.caught(s.logins.token()), { message: "refreshing the Antigravity login failed, and the next pass tries again: Google answered 503 backend_error" });
  await assert.rejects(s.caught(s.logins.token()), { message: "refreshing the Antigravity login failed, and the next pass tries again: Google answered 400 invalid_client" });
  await assert.rejects(s.caught(s.logins.token()), { message: "refreshing the Antigravity login failed, and the next pass tries again: Google answered 200 without an access token and its lifetime" });
  s.google.answers.push(granted(2));
  assert.equal(await s.logins.token(), `ya29.${leakMarker}-access-2`);
  assert.deepEqual(await s.logins.state(), { state: "signed-in" });
  for (const line of s.seen()) assert.ok(!line.includes(leakMarker), `${line} holds no token and nothing Google answered`);
});

test("a token endpoint that cannot be reached keeps the login, and its error holds no token", async (t) => {
  const s = await setup(t);
  await signIn(s);
  s.advance(55 * 60_000);
  const gone = antigravityLogins({ file: s.file, clientFile: s.clientFile, tokenUrl: "http://127.0.0.1:1/token", now: () => Date.parse("2026-12-05T12:55:00Z") });
  await assert.rejects(s.caught(gone.token()), { message: "refreshing the Antigravity login failed, and the next pass tries again: Google's token endpoint could not be reached" });
  assert.deepEqual(await gone.state(), { state: "signed-in" });
  for (const line of s.seen()) assert.ok(!line.includes(leakMarker), line);
});

test("an exchange Google refuses stores nothing and names only its status and error code", async (t) => {
  const s = await setup(t);
  await s.logins.start();
  s.google.answers.push({ status: 401, body: { error: "invalid_client", error_description: `The OAuth client was not found. ${leakMarker}` } });
  await assert.rejects(s.caught(s.logins.finish("4/0made-up-code")), { kind: "upstream", message: "the Antigravity sign-in was not stored: Google answered 401 invalid_client. Run nexus login antigravity again" });
  await s.logins.start();
  s.google.answers.push(granted(1, false));
  await assert.rejects(s.caught(s.logins.finish("4/0made-up-code")), /Google's answer held no refresh token/);
  assert.deepEqual(await s.logins.state(), { state: "none" });
  await assert.rejects(stat(s.file), { code: "ENOENT" });
  for (const line of s.seen()) assert.ok(!line.includes(leakMarker) && !line.includes("4/0made-up-code"), line);
});

test("a client file others can read, or of another shape, is refused without its values", async (t) => {
  const open = await setup(t, 0o640);
  await assert.rejects(open.logins.start(), { message: `the Antigravity sign-in could not start: antigravityClientFile ${open.clientFile} has mode 640, so others can read the client secret. Run chmod 600 ${open.clientFile}` });
  const s = await setup(t);
  await writeFile(s.clientFile, JSON.stringify({ ...client, extra: true }));
  await assert.rejects(s.logins.start(), (err: Error) => /must hold \{"clientId": string, "clientSecret": string\}/.test(err.message) && !err.message.includes(client.clientSecret));
  const missing = antigravityLogins({ file: s.file, clientFile: join(s.dir, "absent.json") });
  await assert.rejects(missing.start(), /antigravityClientFile .*absent\.json cannot be read, with a ENOENT error/);
});

test("control.json takes antigravityClientFile as an absolute path, and without it parses as before", async () => {
  const example = JSON.parse(await readFile(new URL("../../deploy/control.example.json", import.meta.url), "utf8")) as Record<string, unknown>;
  assert.equal(parseConfig(JSON.stringify(example)).antigravityClientFile, "/etc/nexus/antigravity-client.json");
  const { antigravityClientFile: _, ...without } = example;
  assert.equal(parseConfig(JSON.stringify(without)).antigravityClientFile, undefined);
  assert.throws(() => parseConfig(JSON.stringify({ ...without, antigravityClientFile: "antigravity-client.json" })), /antigravityClientFile/);
});

test("the boot login writes agy's token file with the placeholder and no refresh token, mode 0600, trusts the checkout keeping settings.json's other keys, refuses to trust root or HOME, and without the placeholder leaves the file as it is", async () => {
  const home = await mkdtemp(join(tmpdir(), "agy-home-"));
  const file = join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
  const placeholder = `${"a1".repeat(24)}.antigravity_token`;
  const { stdout } = await run("bash", ["-c", agyLogin], { env: { ...process.env, HOME: home, NEXUS_ANTIGRAVITY_TOKEN: placeholder } });
  assert.equal(stdout, "agy: signed in to Google through NEXUS_ANTIGRAVITY_TOKEN\nagy: trusts the checkout\n");
  const written = JSON.parse(await readFile(file, "utf8")) as { token: Record<string, unknown>; auth_method: unknown };
  assert.deepEqual(Object.keys(written).toSorted(), ["auth_method", "token"]);
  assert.deepEqual(Object.keys(written.token).toSorted(), ["access_token", "expiry", "token_type"]);
  assert.equal(written.token["access_token"], placeholder);
  assert.equal(written.token["token_type"], "Bearer");
  assert.equal(written.token["expiry"], "2100-01-01T00:00:00Z");
  assert.equal(written.auth_method, "consumer");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const settings = join(home, ".gemini", "antigravity-cli", "settings.json");
  assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), { trustedWorkspaces: [checkoutDir] });

  const own = JSON.stringify({ theme: "dark", trustedWorkspaces: ["/elsewhere"] });
  await writeFile(settings, own);
  await run("bash", ["-c", agyLogin], { env: { ...process.env, HOME: home, NEXUS_ANTIGRAVITY_TOKEN: placeholder } });
  const trusted = await readFile(settings, "utf8");
  assert.deepEqual(JSON.parse(trusted), { theme: "dark", trustedWorkspaces: ["/elsewhere", checkoutDir] }, "the checkout is added and the other keys stay");
  await run("bash", ["-c", agyLogin], { env: { ...process.env, HOME: home, NEXUS_ANTIGRAVITY_TOKEN: placeholder } });
  assert.equal(await readFile(settings, "utf8"), trusted, "a file that lists the checkout is left as it is");

  await writeFile(settings, own);
  for (const checkout of ["/", home]) {
    const refused = await run("python3", ["-S", "-c", agyLoginScript, checkout], { env: { ...process.env, HOME: home, NEXUS_ANTIGRAVITY_TOKEN: placeholder } }).then(() => null, (err: { code: number; stdout: string }) => err);
    assert.equal(refused?.code, 1);
    assert.match(refused!.stdout, /agy: refusing to trust root or HOME\n$/);
    assert.equal(await readFile(settings, "utf8"), own);
  }

  await writeFile(file, "the person's own file\n");
  const { NEXUS_ANTIGRAVITY_TOKEN: _, ...env } = process.env;
  const failed = await run("bash", ["-c", agyLogin], { env: { ...env, HOME: home } }).then(() => null, (err: { code: number; stdout: string }) => err);
  assert.equal(failed?.code, 1);
  assert.equal(failed?.stdout, "agy: NEXUS_ANTIGRAVITY_TOKEN is not set, so ~/.gemini/antigravity-cli/antigravity-oauth-token is left as it is\n");
  assert.equal(await readFile(file, "utf8"), "the person's own file\n");

  const fresh = await mkdtemp(join(tmpdir(), "agy-home-"));
  await run("bash", ["-c", agyLogin], { env: { ...process.env, HOME: fresh, NEXUS_ANTIGRAVITY_TOKEN: placeholder } });
  assert.equal((await stat(join(fresh, ".gemini", "antigravity-cli"))).mode & 0o777, 0o700);
});
