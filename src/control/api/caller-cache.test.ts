/** The API asks whois once for the requests a kept-alive connection carries, and works out the caller's roles for each. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Agent, request } from "node:http";
import type { TailnetNodeId } from "../../foundation/ids.ts";
import { alice, testApi } from "../../test-support/api-kit.ts";

/** A GET on `agent`'s connections, which it keeps alive between requests. */
function get(port: number, path: string, agent: Agent): Promise<number> {
  return new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port, path, agent, headers: { host: `127.0.0.1:${port}` } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    }).on("error", reject).end();
  });
}

function keptAlive(t: { after(fn: () => void): void }): Agent {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  return agent;
}

test("the requests of one connection share a whois, and a new connection asks again", async (t) => {
  const s = await testApi(t, { callerTtlMs: 60_000 });
  s.callAs(alice);
  const one = keptAlive(t);
  const before = s.requests();
  for (let i = 0; i < 5; i++) assert.equal(await get(s.port, "/v1/threads", one), 200);
  assert.equal(s.requests() - before, 1, "five requests on one connection, one whois");
  const other = keptAlive(t);
  assert.equal(await get(s.port, "/v1/threads", other), 200);
  assert.equal(s.requests() - before, 2, "another connection from the same address asks for itself");
  assert.equal(await get(s.port, "/v1/threads", one), 200);
  assert.equal(s.requests() - before, 2);
});

test("a connection's whois is asked again once its answer is older than callerTtlMs", async (t) => {
  let now = 1_000;
  const s = await testApi(t, { callerTtlMs: 100, callerClock: () => now });
  s.callAs(alice);
  const agent = keptAlive(t);
  const before = s.requests();
  assert.equal(await get(s.port, "/v1/threads", agent), 200);
  assert.equal(await get(s.port, "/v1/threads", agent), 200);
  assert.equal(s.requests() - before, 1);
  now += 99;
  assert.equal(await get(s.port, "/v1/threads", agent), 200);
  assert.equal(s.requests() - before, 1, "still within callerTtlMs");
  now += 1;
  assert.equal(await get(s.port, "/v1/threads", agent), 200);
  assert.equal(s.requests() - before, 2, "the kept answer ran out, so the same connection asked again");
});

test("a caller taken off the allowlist is refused on the connection whose whois is kept", async (t) => {
  const allowed = new Set<TailnetNodeId>([alice]);
  const s = await testApi(t, { callerTtlMs: 60_000, allowed });
  s.callAs(alice);
  const agent = keptAlive(t);
  const before = s.requests();
  assert.equal(await get(s.port, "/v1/threads", agent), 200);
  allowed.delete(alice);
  assert.equal(await get(s.port, "/v1/threads", agent), 403, "roles are worked out for each request, from the allowlist as it is now");
  allowed.add(alice);
  assert.equal(await get(s.port, "/v1/threads", agent), 200);
  assert.equal(s.requests() - before, 1, "all on one whois");
});

test("a whois that fails is not kept, so the connection's next request asks again", async (t) => {
  let failing = true;
  let asked = 0;
  const s = await testApi(t, {
    callerTtlMs: 60_000,
    whois: async () => {
      asked++;
      if (failing) throw new Error("tailscaled is restarting");
      return { id: alice, user: "alice@example.com", tags: [] };
    },
  });
  const agent = keptAlive(t);
  assert.equal(await get(s.port, "/v1/threads", agent), 500);
  failing = false;
  assert.equal(await get(s.port, "/v1/threads", agent), 200);
  assert.equal(await get(s.port, "/v1/threads", agent), 200);
  assert.equal(asked, 2);
});
