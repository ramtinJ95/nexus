import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { connect, createServer as createNetServer, type AddressInfo } from "node:net";
import { deadPort } from "./test-support/kit.ts";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { parseTailscaleStatus, selfDnsName, tailscaleCli } from "./tailscale.ts";
import { localApiStatus, localApiWhois, localApiWhoisCaller, localApiWhoisNode, PeerRefused, tailnetNodeIdPattern, verifyPeer } from "./node-base/tailscaled.ts";
import { tailnetDevices } from "./deploy/setup.ts";
import { tailnetNodeIdSchema } from "./protocol/fields.ts";
import { isProbeError, verifyPeer as protocolVerifyPeer, type Whois } from "./protocol/http.ts";
import type { TailnetNodeId } from "./foundation/ids.ts";
import { tailnet } from "./test-support/people.ts";

// A stand-in for tailscaled's LocalAPI on a Unix socket. The real daemon is never contacted.
test("localApiWhois asks LocalAPI whois for ip:port and returns the stable node ID", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nexus-whois-"));
  const socketPath = join(dir, "tailscaled.sock");
  const seen: { path: string | undefined; host: string | undefined }[] = [];
  const server = createServer((req, res) => {
    seen.push({ path: req.url, host: req.headers.host });
    const addr = new URL(req.url!, "http://x").searchParams.get("addr");
    if (addr === "100.64.0.7:41641") return res.end(JSON.stringify({ Node: { ID: 7, StableID: "nStable7CNTRL", Name: "rj-firebat.example.ts.net." } }));
    if (addr === "[fd7a:115c:a1e0::7]:80") return res.end(JSON.stringify({ Node: { StableID: "nStable7v6" } }));
    if (addr === "100.64.0.9:1") return res.writeHead(500).end("boom");
    if (addr === "100.64.0.10:1") return res.end("not json");
    if (addr === "100.64.0.11:1") return res.end("x".repeat((1 << 20) + 1));
    res.writeHead(404).end("no match for IP:port");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true });
  });

  const whois = localApiWhois(socketPath);
  assert.equal(await whois("100.64.0.7", 41641), "nStable7CNTRL");
  assert.equal(await whois("::ffff:100.64.0.7", 41641), "nStable7CNTRL");
  assert.equal(await whois("fd7a:115c:a1e0::7", 80), "nStable7v6");
  assert.equal(await whois("100.64.0.8", 5), null);
  await assert.rejects(whois("100.64.0.9", 1), /HTTP 500: boom/);
  await assert.rejects(whois("100.64.0.10", 1), /tailscaled whois 100\.64\.0\.10:1: .*JSON/);
  await assert.rejects(whois("100.64.0.11", 1), { message: "tailscaled whois 100.64.0.11:1 response too large" });
  assert.deepEqual(seen[0], { path: "/localapi/v0/whois?addr=100.64.0.7%3A41641", host: "local-tailscaled.sock" });

  const whoisNode = localApiWhoisNode(socketPath);
  assert.deepEqual(await whoisNode("100.64.0.7", 41641), { id: "nStable7CNTRL", host: "rj-firebat.example.ts.net", user: null, tags: [] }, "the MagicDNS name, without its root dot");
  assert.equal(await whoisNode("100.64.0.8", 5), null);
  await assert.rejects(whoisNode("fd7a:115c:a1e0::7", 80), /response has no Node\.Name/);
});

test("LocalAPI calls share kept-alive connections to tailscaled's socket, and one tailscaled closed is replaced", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nexus-whois-"));
  const socketPath = join(dir, "tailscaled.sock");
  const opened = new Set<object>();
  let dropNext = false;
  const server = createServer((req, res) => {
    opened.add(req.socket);
    // As tailscaled restarting would: the connection the client kept goes away just as it is reused.
    if (dropNext) { dropNext = false; return void req.socket.destroy(); }
    res.end(JSON.stringify({ Node: { StableID: "nStable7CNTRL" } }));
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(socketPath, resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true });
  });
  const whois = localApiWhois(socketPath);
  for (let i = 0; i < 5; i++) assert.equal(await whois("100.64.0.7", 41641), "nStable7CNTRL");
  assert.equal(opened.size, 1, "five whois calls, one connection");
  dropNext = true;
  assert.equal(await whois("100.64.0.7", 41641), "nStable7CNTRL", "a GET on a dropped connection goes again on a new one");
  assert.equal(opened.size, 2);
});

test("the API's whois keeps a person's device's login, and a tagged device's tags and no user", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nexus-whois-"));
  const socketPath = join(dir, "tailscaled.sock");
  const byAddr: Record<string, unknown> = {
    "100.64.0.1:1": tailnet.alice,
    "100.64.0.3:1": tailnet.node,
    "100.64.0.4:1": { Node: { StableID: "nBARE" } },
    "100.64.0.5:1": { Node: { StableID: "nODD", Tags: [] }, UserProfile: { LoginName: "" } },
  };
  const server = createServer((req, res) => {
    const answer = byAddr[new URL(req.url!, "http://x").searchParams.get("addr")!];
    if (answer === undefined) return res.writeHead(404).end("no match for IP:port");
    res.end(JSON.stringify(answer));
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(socketPath, resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true });
  });

  const whois = localApiWhoisCaller(socketPath);
  assert.deepEqual(await whois("100.64.0.1", 1), { id: "nALICE", user: "alice@example.com", tags: [] }, "a person's device yields its owner's login");
  assert.deepEqual(await whois("100.64.0.3", 1), { id: "nNEXUSNODE", user: null, tags: ["tag:nexus-node"] }, "a tagged device yields its tags and not tailscaled's placeholder user");
  assert.deepEqual(await whois("100.64.0.4", 1), { id: "nBARE", user: null, tags: [] }, "an answer without a user profile yields neither");
  assert.deepEqual(await whois("100.64.0.5", 1), { id: "nODD", user: null, tags: [] }, "an empty login is no user");
  assert.equal(await whois("100.64.0.9", 1), null);
  const node = await localApiWhoisNode(socketPath)("100.64.0.3", 1);
  assert.deepEqual(node, { id: "nNEXUSNODE", host: "nexus-node.tail.ts.net", user: null, tags: ["tag:nexus-node"] }, "the join's whois keeps the same");
});

test("LocalAPI certificates use cert-only access, request renewal, and reject invalid replies", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nexus-cert-"));
  t.after(() => rm(dir, { recursive: true }));
  const { testCertificate } = await import("./test-support/test-certificate.ts");
  const { localApiCertificate } = await import("./node-base/tailscaled.ts");
  const certificate = await testCertificate(dir);
  let status = 200;
  let body = certificate.key + certificate.cert;
  let seen = "";
  const socketPath = join(dir, "tailscaled.sock");
  const server = createServer((req, res) => {
    assert.equal(req.headers.host, "local-tailscaled.sock");
    seen = req.url!;
    res.writeHead(status).end(body);
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  assert.deepEqual(await localApiCertificate("dashboard.example.ts.net", socketPath), {
    key: certificate.key.trim(), cert: certificate.cert.trim(),
  });
  assert.equal(seen, "/localapi/v0/cert/dashboard.example.ts.net?type=pair&min_validity=168h");
  await assert.rejects(localApiCertificate("wrong.example.ts.net", socketPath), /hostname/);
  status = 403;
  body = "private error details";
  await assert.rejects(localApiCertificate("dashboard.example.ts.net", socketPath), { message: "tailscaled certificate: HTTP 403" });
  status = 200;
  await assert.rejects(localApiCertificate("dashboard.example.ts.net", socketPath), /pair/);
  body = "x".repeat(129 * 1024);
  await assert.rejects(localApiCertificate("dashboard.example.ts.net", socketPath), /too large/);
});

test("verifyPeer asks whois once a connecting socket connects, and refuses a socket that closed first or a node the caller does not accept", async (t) => {
  const server = createNetServer((socket) => socket.end()).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const asked: [string, number][] = [];
  const whois: Whois = async (address, remotePort) => { asked.push([address, remotePort]); return "nPeer" as TailnetNodeId; };

  const connecting = connect(port, "127.0.0.1");
  assert.equal(connecting.connecting, true);
  await verifyPeer(connecting, whois, (id) => id === "nPeer");
  assert.deepEqual(asked, [["127.0.0.1", port]], "whois got the address the socket connected to");
  connecting.destroy();

  const refused = await verifyPeer(connect(port, "127.0.0.1"), whois, () => false).then(() => assert.fail("accepted"), (err: unknown) => err);
  assert.ok(refused instanceof PeerRefused);
  assert.deepEqual(refused.peer, { address: "127.0.0.1", port, id: "nPeer" });
  assert.equal(refused.message, `127.0.0.1:${port} is tailnet node nPeer`);
  await assert.rejects(verifyPeer(connect(port, "127.0.0.1"), async () => null, () => true), { peer: { address: "127.0.0.1", port, id: null }, message: `127.0.0.1:${port} is tailnet node unknown` });
  await assert.rejects(verifyPeer(connect(port, "127.0.0.1"), async () => { throw new Error("tailscaled is down"); }, () => true), { message: "tailscaled is down" });

  const unconnected = connect(await deadPort(t), "127.0.0.1").on("error", () => undefined);
  asked.length = 0;
  await assert.rejects(verifyPeer(unconnected, whois, () => true), { peer: null, message: "the connection closed before whois" });
  assert.deepEqual(asked, [], "whois is not asked about a socket with no peer");
});

test("tailnetNodeIdPattern, which the bootstrap deployer checks with, accepts what protocol's tailnetNodeIdSchema accepts", () => {
  for (const id of ["nAbCdEf1CNTRL", "n1", "n", "AbCdEf1CNTRL", "nAb-Cd", " nAbCd", "nAbCd\n", ""]) {
    assert.equal(tailnetNodeIdPattern.test(id), tailnetNodeIdSchema.safeParse(id).success, JSON.stringify(id));
  }
});

test("node-base/tailscaled.ts and protocol/http.ts verifyPeer agree on every outcome over a table of inputs", async (t) => {
  const server = createNetServer((socket) => socket.end()).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const closedPort = await deadPort(t);

  type Outcome = "accepted" | "closed" | "refused" | "whois-error";
  const classifyNodeBase = async (fn: () => Promise<void>): Promise<Outcome> => {
    try { await fn(); return "accepted"; }
    catch (err) {
      if (err instanceof PeerRefused) return err.peer === null ? "closed" : "refused";
      return "whois-error";
    }
  };
  const classifyProtocol = async (fn: () => Promise<void>): Promise<Outcome> => {
    try { await fn(); return "accepted"; }
    catch (err) {
      if (isProbeError(err)) return err.code === "unreachable" ? "closed" : "refused";
      return "whois-error";
    }
  };

  const cases: readonly { name: string; targetPort: number; waitConnected?: boolean; whois: Whois; accepts: (id: TailnetNodeId) => boolean; expected: Outcome }[] = [
    { name: "accepted connecting socket", targetPort: port, whois: async () => "nPeer" as TailnetNodeId, accepts: (id) => id === "nPeer", expected: "accepted" },
    { name: "accepted connected socket", targetPort: port, waitConnected: true, whois: async () => "nPeer" as TailnetNodeId, accepts: (id) => id === "nPeer", expected: "accepted" },
    { name: "refused peer id", targetPort: port, whois: async () => "nOther" as TailnetNodeId, accepts: (id) => id === "nPeer", expected: "refused" },
    { name: "null whois peer", targetPort: port, whois: async () => null, accepts: () => true, expected: "refused" },
    { name: "closed before whois", targetPort: closedPort, whois: async () => "nPeer" as TailnetNodeId, accepts: () => true, expected: "closed" },
    { name: "whois error", targetPort: port, whois: async () => { throw new Error("tailscaled down"); }, accepts: () => true, expected: "whois-error" },
  ];

  const openSocket = async (targetPort: number, waitConnected?: boolean) => {
    const sock = connect(targetPort, "127.0.0.1").on("error", () => undefined);
    if (waitConnected) await once(sock, "connect");
    return sock;
  };

  for (const c of cases) {
    const s1 = await openSocket(c.targetPort, c.waitConnected);
    const s2 = await openSocket(c.targetPort, c.waitConnected);
    try {
      const nb = await classifyNodeBase(() => verifyPeer(s1, c.whois, c.accepts));
      const pr = await classifyProtocol(() => protocolVerifyPeer(s2, c.whois, c.accepts, "closed", () => "refused"));
      assert.equal(nb, c.expected, `node-base: ${c.name}`);
      assert.equal(pr, c.expected, `protocol: ${c.name}`);
      assert.equal(nb, pr, `parity: ${c.name}`);
    } finally {
      s1.destroy();
      s2.destroy();
    }
  }
});

test("tailscaleCli resolves with stdout as printed, and a failure names the command and its stderr, or else Node's reason", async (t) => {
  const bin = await mkdtemp(join(tmpdir(), "nexus-tailscale-bin-"));
  t.after(() => rm(bin, { recursive: true }));
  await writeFile(join(bin, "tailscale"), [
    "#!/bin/sh",
    'case "$1" in',
    "  ok) printf '  {\"TCP\":{}}\\n\\n' ;;",
    "  said) printf '\\n  no such serve config  \\n' >&2; exit 1 ;;",
    "  quiet) exit 2 ;;",
    "  slow) exec sleep 30 ;;",
    "esac",
  ].join("\n"), { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => { process.env.PATH = path; });
  const cli = tailscaleCli();
  const signal = AbortSignal.timeout(60_000);

  assert.equal(await cli(["ok", "--json"], signal), '  {"TCP":{}}\n\n');
  await assert.rejects(cli(["said", "--https=443", "off"], signal), { message: "tailscale said --https=443 off: no such serve config" });
  await assert.rejects(cli(["quiet", "status"], signal), (err: Error) => err.message.startsWith("tailscale quiet status: Command failed: tailscale quiet status"));
  const abort = new AbortController();
  const slow = cli(["slow"], abort.signal);
  abort.abort();
  await assert.rejects(slow, { message: /^tailscale slow: .*aborted/ });
});

test("the node's tailnet name comes from tailscale status without its trailing dot", () => {
  assert.equal(selfDnsName(parseTailscaleStatus(JSON.stringify({ Version: "1.90.0", Self: { ID: "n1", DNSName: "infra-testbench.example.ts.net." } }))), "infra-testbench.example.ts.net");
  assert.throws(() => selfDnsName(parseTailscaleStatus(JSON.stringify({ Self: { DNSName: "" } }))), /no MagicDNS name/);
  assert.throws(() => selfDnsName(parseTailscaleStatus(JSON.stringify({ BackendState: "Stopped" }))), /no Self\.DNSName/);
  assert.throws(() => selfDnsName(parseTailscaleStatus(JSON.stringify({ Self: { DNSName: "." } }))), /no MagicDNS name/);
});

// What setup.ts's parseTailnet, probe/config.ts's parseSelfDnsName and on-node-kit.ts's Self.ID
// schema each read from these fixtures on main at dfc39f4, before one parser replaced the four. Null is a throw.
const recorded = new Map<string, { devices: string[] | null; dnsName: string | null; id: string | null }>([
  ["certificates-off", { devices: ["nFirebat1CNTRL rj-firebat rj-firebat.tail1234.ts.net 100.64.0.2", "nBench1CNTRL infra-testbench infra-testbench.tail1234.ts.net 100.64.0.3"], dnsName: "rj-firebat.tail1234.ts.net", id: "nFirebat1CNTRL" }],
  ["ipv6-only", { devices: null, dnsName: "rj-firebat.tail1234.ts.net", id: "nFirebat1CNTRL" }],
  ["magicdns-off", { devices: ["nFirebat1CNTRL rj-firebat rj-firebat.tail1234.ts.net 100.64.0.2"], dnsName: "rj-firebat.tail1234.ts.net", id: "nFirebat1CNTRL" }],
  ["needs-login", { devices: null, dnsName: null, id: null }],
  ["running", { devices: ["nFirebat1CNTRL rj-firebat rj-firebat.tail1234.ts.net 100.64.0.2", "nBench1CNTRL infra-testbench infra-testbench.tail1234.ts.net 100.64.0.3", "nMac1CNTRL ramtins-macbook-pro ramtins-macbook-pro.tail1234.ts.net 100.64.0.4"], dnsName: "rj-firebat.tail1234.ts.net", id: "nFirebat1CNTRL" }],
  ["stopped", { devices: ["nFirebat1CNTRL rj-firebat rj-firebat.tail1234.ts.net 100.64.0.2"], dnsName: "rj-firebat.tail1234.ts.net", id: "nFirebat1CNTRL" }],

]);

/** What deploy/install.sh's tailnet_settings, which runs before Node may exist, reads from `tailscale status --json`. */
function installSettings(json: string) {
  const lines = execFileSync("bash", ["-c", '. "$1/deploy/install.sh"; tailnet_settings', "install", resolve(import.meta.dirname, "..")], { input: json, encoding: "utf8" }).split("\n");
  const expiry = lines.find((line) => line.startsWith("keyexpiry "))?.slice("keyexpiry ".length);
  return {
    running: lines.includes("backend Running"),
    magicDns: lines.includes("magicdns true"),
    certificates: lines.some((line) => line.startsWith("certdomain ")),
    keyExpiry: expiry === undefined ? null : new Date(expiry).toISOString(),
  };
}

test("every reader of tailscale status reads the recorded fixtures as its own parser did", async () => {
  for (const [name, want] of recorded) {
    const json = await readFile(new URL(`fixtures/tailscale-status/${name}.json`, import.meta.url), "utf8");
    const status = parseTailscaleStatus(json);
    assert.deepEqual(installSettings(json), {
      running: status.running, magicDns: status.magicDns, certificates: status.certificates,
      keyExpiry: status.self?.keyExpiry ?? null,
    }, `${name}: install.sh reads the settings parseTailscaleStatus does`);
    if (want.devices === null) assert.throws(() => tailnetDevices(status), /gives this machine no ID, MagicDNS name and IPv4 address/, name);
    else {
      const { self, peers } = tailnetDevices(status);
      assert.deepEqual([self, ...peers].map((d) => `${d.id} ${d.name} ${d.host} ${d.ip}`), want.devices, `${name}: setup's devices`);
    }
    if (want.dnsName === null) assert.throws(() => selfDnsName(status), /no MagicDNS name/, name);
    else assert.equal(selfDnsName(status), want.dnsName, `${name}: the probe's preview host`);
    if (want.id === null) assert.throws(() => tailnetNodeIdSchema.parse(status.self?.id ?? ""), /must be a Tailscale stable node ID/, name);
    else assert.equal(tailnetNodeIdSchema.parse(status.self?.id ?? ""), want.id, `${name}: the node check's self`);
  }
});

test("install.sh reads text that is not JSON as a tailscale that is not running", () => {
  for (const text of ["", "null", "tailscaled is not running"]) assert.equal(installSettings(text).running, false, JSON.stringify(text));
});

test("each device's key expiry is read from tailscaled's status over LocalAPI, and is null where key expiry is off", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nexus-status-"));
  const socketPath = join(dir, "tailscaled.sock");
  let status = 200;
  const server = createServer((req, res) => {
    assert.deepEqual([req.url, req.headers.host], ["/localapi/v0/status", "local-tailscaled.sock"]);
    res.writeHead(status).end(JSON.stringify({
      BackendState: "Running",
      Self: { ID: "nCONTROL", DNSName: "rj-firebat.example.ts.net.", TailscaleIPs: ["100.64.0.1"], KeyExpiry: "2027-05-01T12:00:00Z" },
      Peer: { "nodekey:a": { ID: "nPEER", DNSName: "infra-testbench.example.ts.net.", TailscaleIPs: ["100.64.0.2"] } },
    }));
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true });
  });
  const parsed = parseTailscaleStatus(await localApiStatus(socketPath));
  assert.equal(parsed.self?.keyExpiry, "2027-05-01T12:00:00.000Z");
  assert.deepEqual(parsed.peers.map((p) => [p.id, p.keyExpiry]), [["nPEER", null]]);
  status = 403;
  await assert.rejects(localApiStatus(socketPath), { message: "tailscaled status: HTTP 403" });
});
