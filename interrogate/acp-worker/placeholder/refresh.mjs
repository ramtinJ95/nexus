// One refresh of the real file's refresh token at Google's token endpoint, as agy does it.
// Prints only the HTTP status, the answer's key names, expires_in, and whether the answer holds a new refresh token.
import { readFileSync } from "node:fs";
const [clientId, clientSecret] = process.argv.slice(2);
const real = JSON.parse(readFileSync("/home/user/.gemini/antigravity-cli/antigravity-oauth-token", "utf8"));
const res = await fetch("https://oauth2.googleapis.com/token", {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, grant_type: "refresh_token", refresh_token: real.token.refresh_token }),
});
let answer = {};
try { answer = await res.json(); } catch {}
console.log(`HTTP ${res.status}`);
console.log(`answer keys: ${Object.keys(answer).sort().join(", ")}`);
console.log(`expires_in: ${answer.expires_in}`);
console.log(`new refresh token in answer: ${"refresh_token" in answer ? (answer.refresh_token === real.token.refresh_token ? "yes, the same one" : "yes, a different one") : "no"}`);
if (answer.error) console.log(`error: ${answer.error}`);
