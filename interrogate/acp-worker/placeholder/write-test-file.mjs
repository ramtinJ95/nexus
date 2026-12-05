// Writes a test token file for agy into a fresh home, built from the real file, and prints only its key names.
// Usage: node write-test-file.mjs <home> <minimal|auth-method|no-refresh|empty-refresh> <real|made-up|placeholder>
//   real         the real file's current access token
//   made-up      a random access token of the same length and alphabet
//   placeholder  a value shaped like a Gondolin placeholder, <48 hex>.antigravity_token
import { readFileSync, writeFileSync, mkdirSync, chmodSync, statSync } from "node:fs";
import { randomBytes, randomInt } from "node:crypto";

const [home, shape, source] = process.argv.slice(2);
const real = JSON.parse(readFileSync("/home/user/.gemini/antigravity-cli/antigravity-oauth-token", "utf8"));
const alphabet = [...new Set(real.token.access_token)].join("");
const access =
  source === "real"
    ? real.token.access_token
    : source === "placeholder"
    ? `${randomBytes(24).toString("hex")}.antigravity_token`
    : Array.from({ length: real.token.access_token.length }, () => alphabet[randomInt(alphabet.length)]).join("");
const expiry = "2100-01-01T00:00:00Z";

const shapes = {
  minimal: { token: { access_token: access, token_type: "Bearer", expiry } },
  "auth-method": { token: { access_token: access, token_type: "Bearer", expiry }, auth_method: real.auth_method },
  "no-refresh": {
    token: { access_token: access, token_type: real.token.token_type, expiry, expires_in: real.token.expires_in },
    auth_method: real.auth_method,
    id_token_email: real.id_token_email,
  },
  "empty-refresh": {
    token: { access_token: access, token_type: real.token.token_type, refresh_token: "", expiry, expires_in: real.token.expires_in },
    auth_method: real.auth_method,
    id_token_email: real.id_token_email,
  },
};
const body = shapes[shape];
const dir = `${home}/.gemini/antigravity-cli`;
mkdirSync(dir, { recursive: true, mode: 0o700 });
const file = `${dir}/antigravity-oauth-token`;
writeFileSync(file, JSON.stringify(body), { mode: 0o600 });
chmodSync(file, 0o600);
const keys = (o, p = "") => Object.entries(o).flatMap(([k, v]) => (v && typeof v === "object" ? keys(v, `${p}${k}.`) : [`${p}${k}`]));
console.log(`wrote ${shape} with a ${source} access token (length ${access.length}), mode ${(statSync(file).mode & 0o777).toString(8)}`);
console.log(`keys: ${keys(body).join(", ")}`);
