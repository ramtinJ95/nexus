import { test } from "node:test";
import assert from "node:assert/strict";
import { controlGitHub, githubClient } from "./github.ts";
import { installPolicy, soloPolicy } from "./install-policy.ts";
import { peopleOf } from "./people.ts";

test("a shared install's GitHub client has no merge and no branch update, and a solo install's landing has both", () => {
  const shared = controlGitHub("token", installPolicy(peopleOf({ "alice@example.com": "admin" })));
  assert.equal(shared.landing, null);
  assert.deepEqual(["merge", "update"].filter((name) => name in shared.github), []);
  const { landing } = controlGitHub("token", soloPolicy);
  assert.deepEqual(Object.keys(landing!).sort(), ["merge", "update"]);
});

test("githubClient resolves a dynamic token provider on each request and delegates token() to tokenStatus", async () => {
  let calls = 0;
  const seenAuth: string[] = [];
  const client = githubClient(
    async () => `ghs_dynamic_${++calls}`,
    async (_url, init) => {
      seenAuth.push(new Headers(init?.headers).get("authorization") ?? "");
      return new Response(JSON.stringify([]), { status: 200 });
    },
    Date.now,
    async () => ({ kind: "accepted", expiresAt: null }),
  );
  assert.deepEqual(await client.find("org/repo", "feat"), []);
  assert.deepEqual(await client.find("org/repo", "other"), []);
  assert.deepEqual(seenAuth, ["Bearer ghs_dynamic_1", "Bearer ghs_dynamic_2"]);
  assert.deepEqual(await client.token(), { kind: "accepted", expiresAt: null });
});
