import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { JobFailure } from "../protocol/jobs.ts";
import type { PylonId } from "../foundation/ids.ts";
import { readRoutes, servedMaxAgeMs, startPreviews } from "./serve.ts";
import { fakeTailscale, nodeHost, viaGateway } from "../test-support/fake-tailscale.ts";

const a = "pylon-a" as PylonId;
const b = "pylon-b" as PylonId;
const foreign = "http://127.0.0.1:3000";

async function setup(t: import("node:test").TestContext, initial?: (gatewayOrigin: string) => Promise<string>) {
  const dir = await mkdtemp(join(tmpdir(), "nexus-serve-"));
  t.after(() => rm(dir, { recursive: true }));
  const routesFile = join(dir, "routes.json");
  // The fake's first serve config names the gateway origin, which is known once the gateway listens.
  let tailscale: ReturnType<typeof fakeTailscale> | undefined;
  let statusReads = 0;
  const warm = viaGateway(() => serve.origin);
  const serve = await startPreviews({
    port: 0, origin: () => ({ unavailable: "unused" }), onHit: () => {},
    cli: (args, signal) => {
      if (args.join(" ") === "serve status --json") statusReads++;
      return tailscale!.cli(args, signal);
    },
    routesFile, get: warm.get,
  });
  t.after(() => serve.close());
  tailscale = fakeTailscale(initial && await initial(serve.origin));
  const gateway = { origin: serve.origin, routes: () => new Map(serve.routes().map(({ httpsPort, ...route }) => [httpsPort, route])) };
  const signal = AbortSignal.timeout(60_000);
  return { gateway, tailscale, warm, serve, signal, routesFile, statusReads: () => statusReads };
}

test("converge publishes exactly the assigned ports, warms each through the gateway, and a repeat changes nothing", async (t) => {
  const { gateway, tailscale, warm, serve, signal } = await setup(t);
  await serve.converge(a, [{ service: "web", httpsPort: 10000 }, { service: "api", httpsPort: 10001 }], signal);
  assert.deepEqual(tailscale.entries(), { 10000: gateway.origin, 10001: gateway.origin });
  assert.deepEqual(warm.urls.sort(), [`https://${nodeHost}:10000/`, `https://${nodeHost}:10001/`]);

  const before = tailscale.changes.length;
  await serve.converge(a, [{ service: "web", httpsPort: 10000 }, { service: "api", httpsPort: 10001 }], signal);
  assert.equal(tailscale.changes.length, before);
});

test("converge removes only this pylon's other ports, never another pylon's or a foreign entry", async (t) => {
  const { gateway, tailscale, serve, signal } = await setup(t);
  await tailscale.cli(["serve", "--bg", "--https=8443", foreign], signal);
  await serve.converge(a, [{ service: "web", httpsPort: 10000 }, { service: "api", httpsPort: 10001 }], signal);
  await serve.converge(b, [{ service: "web", httpsPort: 10002 }], signal);

  await serve.converge(a, [{ service: "api", httpsPort: 10001 }], signal);
  assert.deepEqual(tailscale.entries(), { 8443: foreign, 10001: gateway.origin, 10002: gateway.origin });

  await serve.converge(a, [], signal);
  assert.deepEqual(tailscale.entries(), { 8443: foreign, 10002: gateway.origin });
});

// What tailscale 1.102.3 printed for `serve status --json` in S6 (spikes/S6.md), after the steps it ran.
const s6Status = async (name: string) => JSON.parse(await readFile(new URL(`../../spikes/evidence/logs/s6-status-${name}-json.txt`, import.meta.url), "utf8")) as unknown;

test("the fake tailscale prints what the real one printed for the commands S6 ran", async () => {
  const { cli } = fakeTailscale();
  const status = async () => JSON.parse(await cli(["serve", "status", "--json"])) as unknown;
  const gateway = "http://127.0.0.1:18090";
  const ports = [8443, 10000, 10001, 10002, 18443, 40000];
  assert.deepEqual(await status(), await s6Status("before"));

  for (const port of ports) await cli(["serve", "--bg", `--https=${port}`, gateway]);
  assert.deepEqual(await status(), await s6Status("all-active"));

  await cli(["serve", "--https=10001", "off"]);
  assert.deepEqual(await status(), await s6Status("one-removed"));

  for (const port of ports.filter((p) => p !== 10001)) await cli(["serve", `--https=${port}`, "off"]);
  assert.deepEqual(await status(), await s6Status("final"));
});

test("after a restart, gateway entries no pylon has claimed are swept, and foreign ones are kept", async (t) => {
  // S6's capture of six live entries, pointed at this gateway, plus one entry Nexus does not own.
  const s6 = new URL("../../spikes/evidence/logs/s6-status-all-active-json.txt", import.meta.url);
  const { gateway, tailscale, serve, signal } = await setup(t, async (origin) => (await readFile(s6, "utf8")).replaceAll("http://127.0.0.1:18090", origin));
  await tailscale.cli(["serve", "--bg", "--https=8080", foreign], signal);

  await serve.converge(b, [{ service: "web", httpsPort: 10001 }], signal);
  assert.deepEqual(tailscale.entries(), { 8080: foreign, 10001: gateway.origin });
  assert.ok(!tailscale.changes.includes("serve --bg --https=10001 " + gateway.origin), "the existing entry is reused, not re-added");
});

test("a port that something else serves fails the job as invalid and changes nothing", async (t) => {
  const { tailscale, serve, signal } = await setup(t);
  await tailscale.cli(["serve", "--bg", "--https=10000", foreign], signal);
  const before = tailscale.changes.length;
  await assert.rejects(serve.converge(a, [{ service: "web", httpsPort: 10000 }], signal), (err) => err instanceof JobFailure && err.code === "invalid");
  assert.equal(tailscale.changes.length, before);
});

test("a warm-up that times out is retried until the URL answers", async (t) => {
  const { warm, serve, signal } = await setup(t);
  warm.failNext(2);
  await serve.converge(a, [{ service: "web", httpsPort: 10000 }], signal);
  assert.equal(warm.urls.length, 3);
});

test("a URL that never answers stops at the job's deadline", async (t) => {
  const { warm, serve } = await setup(t);
  warm.failNext(Infinity);
  await assert.rejects(serve.converge(a, [{ service: "web", httpsPort: 10000 }], AbortSignal.timeout(300)), { name: "TimeoutError" });
});

test("a slow warm-up for one pylon does not hold up another pylon's publish", async (t) => {
  const { gateway, tailscale, warm, serve, signal } = await setup(t);
  const release = warm.hold(`https://${nodeHost}:10000/`);
  let aDone = false;
  const aConverged = serve.converge(a, [{ service: "web", httpsPort: 10000 }], signal).then(() => { aDone = true; });
  await serve.converge(b, [{ service: "web", httpsPort: 10001 }], signal);
  assert.equal(aDone, false);
  assert.deepEqual(tailscale.entries(), { 10000: gateway.origin, 10001: gateway.origin });
  release();
  await aConverged;
});

test("a converge that failed partway converges on retry", async (t) => {
  const { gateway, tailscale, serve, signal } = await setup(t);
  const previews = [{ service: "web", httpsPort: 10000 }, { service: "api", httpsPort: 10001 }];
  tailscale.failOnce(`serve --bg --https=10001 ${gateway.origin}`);
  await assert.rejects(serve.converge(a, previews, signal), /injected failure/);
  assert.deepEqual(tailscale.entries(), { 10000: gateway.origin });
  await serve.converge(a, previews, signal);
  assert.deepEqual(tailscale.entries(), { 10000: gateway.origin, 10001: gateway.origin });
  assert.deepEqual([...gateway.routes()].sort(), [[10000, { pylonId: a, service: "web" }], [10001, { pylonId: a, service: "api" }]]);
});

test("urls answers from the status a converge read, a failed converge leaves it to read again, and a change made outside shows within servedMaxAgeMs", async (t) => {
  const { gateway, tailscale, serve, signal, statusReads } = await setup(t);
  const url = (port: number) => `https://${nodeHost}:${port}/`;
  await serve.converge(a, [{ service: "web", httpsPort: 10000 }], signal);
  const reads = statusReads();
  for (let i = 0; i < 3; i++) assert.deepEqual(await serve.urls(signal), new Map([[10000, url(10000)]]));
  assert.equal(statusReads(), reads, "no call reads the status the converge read");

  tailscale.failOnce(`serve --bg --https=10001 ${gateway.origin}`);
  await assert.rejects(serve.converge(a, [{ service: "web", httpsPort: 10000 }, { service: "api", httpsPort: 10001 }], signal), /injected failure/);
  assert.deepEqual(await serve.urls(signal), new Map([[10000, url(10000)]]));
  assert.equal(statusReads(), reads + 2, "the failed converge's own read, then urls reads the status again");
  await serve.urls(signal);
  assert.equal(statusReads(), reads + 2, "and keeps it");

  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await tailscale.cli(["serve", "--https=10000", "off"]);
  assert.deepEqual(await serve.urls(signal), new Map([[10000, url(10000)]]), "a change made outside the probe is not seen at once");
  t.mock.timers.tick(servedMaxAgeMs);
  assert.deepEqual(await serve.urls(signal), new Map(), "but is once the read is servedMaxAgeMs old");
  assert.equal(statusReads(), reads + 3);
});

test("a status urls read while a converge changed the serve config is not kept", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nexus-serve-overlap-"));
  t.after(() => rm(dir, { recursive: true }));
  const tailscale = fakeTailscale();
  let gate: Promise<void> | null = null;
  let statusReads = 0;
  const serve = await startPreviews({
    port: 0, origin: () => ({ unavailable: "unused" }), onHit: () => {},
    cli: async (args, signal) => {
      if (args.join(" ") === "serve status --json") statusReads++;
      // A status read made while the gate is up answers with the config as it was, after the gate falls.
      const answer = await tailscale.cli(args, signal);
      if (gate !== null && args.join(" ") === "serve status --json") await gate;
      return answer;
    },
    routesFile: join(dir, "routes.json"), get: viaGateway(() => serve.origin).get,
  });
  t.after(() => serve.close());
  const signal = AbortSignal.timeout(60_000);
  let open!: () => void;
  gate = new Promise((resolve) => { open = resolve; });
  const stale = serve.urls(signal);
  gate = null;
  await serve.converge(a, [{ service: "web", httpsPort: 10000 }], signal);
  open();
  assert.deepEqual(await stale, new Map(), "the read began before the converge");
  const reads = statusReads;
  assert.deepEqual([...(await serve.urls(signal)).keys()], [10000], "the converge's own read is what urls keeps");
  assert.equal(statusReads, reads);
});

test("every converge writes the route table, a missing file reads as empty, and a malformed one is refused", async (t) => {
  const { serve, signal, routesFile } = await setup(t);
  assert.deepEqual(await readRoutes(routesFile), new Map());
  await serve.converge(a, [{ service: "web", httpsPort: 10000 }], signal);
  await serve.converge(b, [{ service: "api", httpsPort: 10001 }], signal);
  assert.deepEqual(await readRoutes(routesFile), new Map([[10000, { pylonId: a, service: "web" }], [10001, { pylonId: b, service: "api" }]]));
  await serve.converge(a, [], signal);
  assert.deepEqual(await readRoutes(routesFile), new Map([[10001, { pylonId: b, service: "api" }]]));
  await writeFile(routesFile, JSON.stringify({ 10001: "pylon-b" }));
  await assert.rejects(readRoutes(routesFile), /is not a list/);
});

test("the routes file is a JSON list of { httpsPort, pylonId, service }, with no temporary file beside it", async (t) => {
  const { serve, signal, routesFile } = await setup(t);
  await serve.converge(a, [{ service: "web", httpsPort: 10000 }, { service: "api", httpsPort: 10001 }], signal);
  assert.deepEqual(JSON.parse(await readFile(routesFile, "utf8")), [{ httpsPort: 10000, pylonId: a, service: "web" }, { httpsPort: 10001, pylonId: a, service: "api" }]);
  assert.deepEqual(await readdir(dirname(routesFile)), ["routes.json"]);
});

test("the routes file is readable by its owner only, whatever the umask", async (t) => {
  const { serve, signal, routesFile } = await setup(t);
  const umask = process.umask(0o022);
  t.after(() => process.umask(umask));
  await serve.converge(a, [{ service: "web", httpsPort: 10000 }], signal);
  assert.equal((await stat(routesFile)).mode & 0o777, 0o600);
});

test("withdraw stops routing a service's port at once, and the next converge of any pylon removes its entry", async (t) => {
  const { gateway, tailscale, warm, serve, signal, routesFile } = await setup(t);
  await serve.converge(a, [{ service: "web", httpsPort: 10000 }, { service: "port-6006", httpsPort: 10001 }], signal);
  const unlinked = `https://${nodeHost}:10001/`;
  assert.equal(await warm.get(unlinked, {}, signal), 503, "a routed port whose pylon has no origin gets the waking answer");

  await serve.withdraw(a, "port-6006");
  assert.equal(await warm.get(unlinked, {}, signal), 404);
  assert.deepEqual(await readRoutes(routesFile), new Map([[10000, { pylonId: a, service: "web" }]]));
  assert.deepEqual(tailscale.entries(), { 10000: gateway.origin, 10001: gateway.origin });
  const before = tailscale.changes.length;
  await serve.withdraw(a, "port-6006");
  assert.equal(tailscale.changes.length, before);

  await serve.converge(b, [{ service: "web", httpsPort: 10002 }], signal);
  assert.deepEqual(tailscale.entries(), { 10000: gateway.origin, 10002: gateway.origin });
});

test("a spawn that carries a released port another pylon now holds fails, and leaves that pylon's route and entry alone", async (t) => {
  const { gateway, tailscale, warm, serve, signal } = await setup(t);
  const stale = [{ service: "web", httpsPort: 10000 }, { service: "port-6006", httpsPort: 10001 }];
  await serve.converge(a, stale, signal);
  await serve.withdraw(a, "port-6006");
  await serve.converge(b, [{ service: "web", httpsPort: 10001 }], signal);

  await assert.rejects(serve.converge(a, stale, signal), (err) => err instanceof JobFailure && err.code === "backend" && /10001 routes to pylon-b/.test(err.message));
  await serve.converge(a, [{ service: "web", httpsPort: 10000 }], signal);
  assert.deepEqual(gateway.routes().get(10001), { pylonId: b, service: "web" });
  assert.deepEqual(tailscale.entries(), { 10000: gateway.origin, 10001: gateway.origin });
  assert.equal(await warm.get(`https://${nodeHost}:10001/`, { "x-nexus-warm": "pylon-b/web" }, signal), 204);
});

test("two pylons that each want the port the other still routes drop their own first, so both converge on retry", async (t) => {
  const { gateway, tailscale, serve, signal } = await setup(t);
  await serve.converge(a, [{ service: "web", httpsPort: 10001 }], signal);
  await serve.converge(b, [{ service: "web", httpsPort: 10002 }], signal);

  await assert.rejects(serve.converge(a, [{ service: "web", httpsPort: 10002 }], signal), (err) => err instanceof JobFailure && err.code === "backend");
  assert.deepEqual(tailscale.entries(), { 10002: gateway.origin }, "a's own obsolete entry went before its converge failed");
  await serve.converge(b, [{ service: "web", httpsPort: 10001 }], signal);
  await serve.converge(a, [{ service: "web", httpsPort: 10002 }], signal);
  assert.deepEqual([gateway.routes().get(10001), gateway.routes().get(10002)], [{ pylonId: b, service: "web" }, { pylonId: a, service: "web" }]);
});

test("a withdraw whose write failed writes the table when it is asked again", async (t) => {
  const { serve, signal, routesFile } = await setup(t);
  await serve.converge(a, [{ service: "web", httpsPort: 10000 }, { service: "port-6006", httpsPort: 10001 }], signal);
  // A directory with a file in it where the table goes makes the write's rename fail.
  await rm(routesFile);
  await mkdir(join(routesFile, "held"), { recursive: true });
  await assert.rejects(serve.withdraw(a, "port-6006"), { code: "EISDIR" });
  await rm(routesFile, { recursive: true });
  await serve.withdraw(a, "port-6006");
  assert.deepEqual(await readRoutes(routesFile), new Map([[10000, { pylonId: a, service: "web" }]]));
});

test("an existing Unix target blocks an operator's preview additions and removals", async (t) => {
  const initial = JSON.stringify({
    TCP: { 443: { HTTPS: true }, 10200: { HTTPS: true } },
    Web: {
      [`${nodeHost}:443`]: { Handlers: { "/": { Proxy: "unix:/run/nexus-control/dashboard.sock" } } },
      [`${nodeHost}:10200`]: { Handlers: { "/": { Proxy: "GATEWAY" } } },
    },
  });
  const { tailscale, serve, signal } = await setup(t, async (origin) => initial.replace("GATEWAY", origin));
  const before = tailscale.entries();
  await assert.rejects(serve.converge(a, [{ service: "web", httpsPort: 10200 }, { service: "api", httpsPort: 10201 }], signal), /must be root/);
  await assert.rejects(serve.converge(a, [], signal), /must be root/);
  assert.deepEqual(tailscale.entries(), before);
});

test("after a clean converge, converging a pylon with no previews skips tailscale until a withdraw dirties the state", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nexus-serve-skip-"));
  t.after(() => rm(dir, { recursive: true }));
  let cliCalls = 0;
  let tailscale: ReturnType<typeof fakeTailscale> | undefined;
  const serve = await startPreviews({
    port: 0, origin: () => ({ unavailable: "unused" }), onHit: () => {},
    cli: (args, signal) => { cliCalls++; return tailscale!.cli(args, signal); },
    routesFile: join(dir, "routes.json"),
    get: viaGateway(() => serve.origin).get,
  });
  t.after(() => serve.close());
  tailscale = fakeTailscale();
  const signal = AbortSignal.timeout(60_000);

  // First converge sweeps stale entries.
  await serve.converge(a, [], signal);
  assert.equal(cliCalls, 1);
  // Subsequent empty converges for pylons without routes invoke no tailscale CLI.
  await serve.converge(b, [], signal);
  assert.equal(cliCalls, 1);

  // Adding and withdrawing marks the state dirty, so the next empty converge sweeps it.
  await serve.converge(a, [{ service: "web", httpsPort: 10000 }], signal);
  await serve.withdraw(a, "web");
  const beforeSweep = cliCalls;
  await serve.converge(b, [], signal);
  assert.ok(cliCalls > beforeSweep);
  assert.deepEqual(tailscale.entries(), {});
});
