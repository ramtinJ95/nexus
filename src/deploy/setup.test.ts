import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { promisify } from "node:util";
import { arcMigrations, harnessSchema, migrations } from "../control/schema.ts";
import { tempDir } from "../test-support/kit.ts";
import { parseConfig } from "../control/config.ts";
import { loginStore } from "../control/logins.ts";
import { peopleOf } from "../control/people.ts";
import type { Person } from "../foundation/ids.ts";
import { parseProbeConfig } from "../probe/config.ts";
import { parseControlPlane } from "./control-plane.ts";
import { parseTailscaleStatus } from "../tailscale.ts";
import { defaultHarnessModel } from "../protocol/models.ts";
import type { FollowUp } from "./credentials.ts";
import { checkDotfiles, dotfilesStep, forgetLogins, JoinRefusedError, stopControl, withoutDotfiles, formatLeft, holdsImage, install, left, paths, parseFlags, report, tailnetDevices, setup, type Existing, type Facts, type FileWrite, type InstallSteps, type Json, type Setup } from "./setup.ts";

const status = JSON.stringify({
  Version: "1.90.0",
  BackendState: "Running",
  Self: {
    ID: "nSelf1CNTRL", HostName: "rj-firebat", DNSName: "rj-firebat.tail1234.ts.net.",
    TailscaleIPs: ["100.64.0.2", "fd7a:115c:a1e0::2"], OS: "linux", Online: true,
  },
  Peer: {
    "nodekey:aaa": {
      ID: "nBench1CNTRL", HostName: "infra-testbench", DNSName: "infra-testbench.tail1234.ts.net.",
      TailscaleIPs: ["100.64.0.3", "fd7a:115c:a1e0::3"], OS: "linux", Online: true,
    },
    "nodekey:bbb": {
      ID: "nMac1CNTRL", HostName: "Ramtins-MacBook-Pro", DNSName: "ramtins-macbook-pro.tail1234.ts.net.",
      TailscaleIPs: ["100.64.0.4", "fd7a:115c:a1e0::4"], OS: "macOS", Online: true,
    },
  },
});
const tailnet = tailnetDevices(parseTailscaleStatus(status));
const token = "c".repeat(64);
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const dotfiles = "https://github.com/example/dotfiles.git";
const fresh: Existing = { gitKey: false };

function run(args: readonly string[], existing: Existing = fresh, net = tailnet): Setup {
  return setup(net, parseFlags(["write", ...args]).flags, existing, token);
}
function files(result: Setup): Map<string, FileWrite> {
  assert.ok(result.ok, `expected no errors, got ${result.ok ? "" : result.errors.join("; ")}`);
  return new Map(result.files.map((f) => [f.path, f]));
}
function value(written: Map<string, FileWrite>, path: string): Record<string, any> {
  const f = written.get(path);
  assert.ok(f, `${path} is written`);
  return f.value as Record<string, any>;
}
function onDisk(written: Map<string, FileWrite>): Existing {
  return { gitKey: false, ...Object.fromEntries([...written.values()].map((f) => [{ [paths.control]: "control", [paths.controlPlane]: "controlPlane", [paths.probe]: "probe", [paths.deployer]: "deployer" }[f.path]!, f.value])) };
}

test("the tailnet is read from tailscale status, with the first label, the host without its dot and the IPv4 address", () => {
  assert.deepEqual(tailnet.self, { id: "nSelf1CNTRL", name: "rj-firebat", host: "rj-firebat.tail1234.ts.net", ip: "100.64.0.2" });
  assert.deepEqual(tailnet.peers.map((p) => p.name).sort(), ["infra-testbench", "ramtins-macbook-pro"]);
});

test("a fresh control install writes configs the control plane and probe accept, all for this machine", () => {
  const written = files(run(["--admit", "Ramtins-MacBook-Pro", "--dotfiles", dotfiles]));
  assert.deepEqual([...written.values()].map((f) => [f.path, f.mode, f.state]), [
    [paths.control, 0o644, "new"], [paths.controlPlane, 0o644, "new"], [paths.probe, 0o644, "new"], [paths.deployer, 0o600, "new"],
  ]);
  assert.deepEqual(parseControlPlane(value(written, paths.controlPlane)), { tailnetNodeId: "nSelf1CNTRL", url: "http://100.64.0.2:7470/" });
  const control = parseConfig(JSON.stringify(value(written, paths.control)));
  const probe = parseProbeConfig(JSON.stringify(value(written, paths.probe)));
  const deployer = value(written, paths.deployer);
  assert.deepEqual(control.callers, ["nMac1CNTRL"]);
  assert.deepEqual(control.deployers, ["nMac1CNTRL"]);
  assert.deepEqual(control.deployKeys, { nSelf1CNTRL: sha256(deployer.token) });
  assert.equal(control.https?.hostname, "rj-firebat.tail1234.ts.net");
  assert.deepEqual(control.listen, { host: "100.64.0.2", port: 7470, hostnames: ["rj-firebat", "rj-firebat.tail1234.ts.net", "100.64.0.2"] });
  assert.deepEqual(control.nodes, [{ name: "rj-firebat", tailnetHost: "rj-firebat.tail1234.ts.net", tailnetNodeId: "nSelf1CNTRL" }]);
  assert.equal(control.imageBuildNode, "rj-firebat");
  assert.deepEqual(control.dotfiles, { repo: dotfiles, ref: "main" });
  assert.equal(probe.node, "rj-firebat");
  assert.deepEqual(probe.listen, { host: "100.64.0.2", port: 7480 });
  assert.deepEqual(probe.auth, { peers: [] });
  assert.equal("gitSsh" in probe.backend, false);
  assert.deepEqual(deployer, { token, drainTimeoutMs: 300000, healthTimeoutMs: 60000 });
});

const nodeTailnet = tailnetDevices(parseTailscaleStatus(status.replaceAll("rj-firebat", "x-self").replaceAll("infra-testbench", "rj-firebat")));

test("--release-branch names the branch in control.json and deployer.json, and an install without it names none", () => {
  const written = files(run(["--admit", "Ramtins-MacBook-Pro", "--release-branch", "multiplayer"]));
  assert.equal(parseConfig(JSON.stringify(value(written, paths.control))).releaseBranch, "multiplayer");
  assert.equal(value(written, paths.deployer).releaseBranch, "multiplayer");
  const node = files(run(["--node", "rj-firebat", "--release-branch", "multiplayer"], fresh, nodeTailnet));
  assert.equal(node.has(paths.control), false);
  assert.equal(value(node, paths.deployer).releaseBranch, "multiplayer", "a joined node's deployer names the branch too");
  const plain = files(run(["--admit", "Ramtins-MacBook-Pro"]));
  assert.equal("releaseBranch" in value(plain, paths.control), false);
  assert.equal(parseConfig(JSON.stringify(value(plain, paths.control))).releaseBranch, "main");
  const refused = run(["--release-branch=-x"]);
  assert.equal(refused.ok, false);
});

test("a new install names its checkout's origin as releaseRepository in control.json and deployer.json, and a rerun adds it to neither", () => {
  const fork = "https://github.com/someone/nexus.git";
  const written = files(run(["--admit", "Ramtins-MacBook-Pro"], { ...fresh, origin: fork }));
  assert.equal(parseConfig(JSON.stringify(value(written, paths.control))).releaseRepository, fork);
  assert.equal(value(written, paths.deployer).releaseRepository, fork);
  const node = files(run(["--node", "rj-firebat"], { ...fresh, origin: fork }, nodeTailnet));
  assert.equal(value(node, paths.deployer).releaseRepository, fork, "a joined node's deployer names it too");
  const before = files(run(["--admit", "Ramtins-MacBook-Pro"]));
  assert.equal(parseConfig(JSON.stringify(value(before, paths.control))).releaseRepository, "https://github.com/ramtinJ95/nexus.git", "a control.json without the key releases from Nexus's own repository");
  const rerun = files(run(["--admit", "Ramtins-MacBook-Pro"], { ...onDisk(before), origin: fork }));
  assert.equal("releaseRepository" in value(rerun, paths.control), false, "a release from before the key would refuse to start on it");
  assert.equal("releaseRepository" in value(rerun, paths.deployer), false);
  for (const origin of ["git@github.com:someone/nexus.git", "https://gitlab.com/someone/nexus.git", "https://token@github.com/someone/nexus.git", "/srv/nexus.git"]) {
    const refused = run(["--admit", "Ramtins-MacBook-Pro"], { ...fresh, origin });
    assert.ok(!refused.ok && refused.errors.some((e) => e.includes(`origin is ${origin}`)), origin);
    assert.equal(run(["--admit", "Ramtins-MacBook-Pro"], { ...onDisk(before), origin }).ok, true, "a rerun writes no origin, so it checks none");
  }
});

test("a node rerun keeps a control plane URL the person set, since the remote port is not this machine's to know", () => {
  const first = onDisk(files(run(["--node", "rj-firebat"], fresh, nodeTailnet)));
  const controlPlane = { ...(first.controlPlane as Record<string, Json>), url: "http://rj-firebat.tail1234.ts.net:7471/" };
  const written = files(run(["--node", "rj-firebat"], { ...first, controlPlane }, nodeTailnet));
  assert.equal(value(written, paths.controlPlane).url, "http://rj-firebat.tail1234.ts.net:7471/");
  assert.equal(written.get(paths.controlPlane)!.state, "unchanged");
});

test("a deployer.json that lacks a token gains one, and the report never prints it", () => {
  const first = onDisk(files(run(["--dotfiles", dotfiles])));
  const { token: _, ...deployer } = first.deployer as Record<string, Json>;
  const result = run([], { ...first, deployer });
  assert.equal(value(files(result), paths.deployer).token, token);
  const text = report(result.ok ? result.files : []);
  assert.match(text, /added a new deployer token/);
  assert.doesNotMatch(text, /kept the existing deployer token/, "a token this run added is not also kept");
  assert.doesNotMatch(text, /c{64}/);
});

test("a fresh node install points its probe and deployer at the control machine and writes no control.json", () => {
  const written = files(run(["--node", "rj-firebat"], fresh, tailnetDevices(parseTailscaleStatus(status.replaceAll("rj-firebat", "x-self").replaceAll("infra-testbench", "rj-firebat")))));
  assert.equal(written.has(paths.control), false);
  const probe = parseProbeConfig(JSON.stringify(value(written, paths.probe)));
  assert.equal(probe.node, "x-self");
  assert.deepEqual(probe.auth, { peers: ["nBench1CNTRL"] });
  assert.deepEqual(value(written, paths.controlPlane), { tailnetNodeId: "nBench1CNTRL", url: "http://rj-firebat.tail1234.ts.net:7470/" });
  assert.deepEqual(value(written, paths.deployer), { token, drainTimeoutMs: 300000, healthTimeoutMs: 60000 });
});

test("a rerun keeps the token and every value the person changed, adds what is new, refreshes what follows from the deployer, and says what it left alone", () => {
  const first = onDisk(files(run(["--dotfiles", dotfiles])));
  const control = first.control as Record<string, any>;
  const existing: Existing = {
    ...first,
    control: { ...control, listen: { ...control.listen, port: 7471 }, gitIdentity: { name: "A Person", email: "a@example.com" } },
    deployer: { ...(first.deployer as Record<string, Json>), token: "d".repeat(64) },
  };
  const result = run(["--admit", "ramtins-macbook-pro", "--dotfiles", "https://github.com/example/other.git"], existing);
  const written = files(result);
  const merged = parseConfig(JSON.stringify(value(written, paths.control)));
  assert.equal(merged.listen.port, 7471);
  assert.deepEqual(merged.gitIdentity, { name: "A Person", email: "a@example.com" });
  assert.equal(merged.dotfiles?.repo, dotfiles);
  assert.deepEqual(merged.callers, ["nMac1CNTRL"]);
  assert.deepEqual(merged.deployers, ["nMac1CNTRL"]);
  assert.equal(value(written, paths.deployer).token, "d".repeat(64));
  assert.equal(value(written, paths.controlPlane).url, "http://100.64.0.2:7471/", "the node follows the control plane's port");
  assert.equal((merged.deployKeys as Record<string, string>).nSelf1CNTRL, sha256("d".repeat(64)), "the digest follows the token on disk");
  assert.deepEqual([...written.values()].map((f) => f.state), ["updated", "updated", "unchanged", "unchanged"]);
  const text = report(result.ok ? result.files : []);
  assert.match(text, /^updated \/etc\/nexus\/control\.json$/m);
  assert.match(text, /added callers "nMac1CNTRL"/);
  assert.match(text, /left listen\.port alone: it is 7471, and this run would write 7470/);
  assert.match(text, /left dotfiles\.repo alone/);
  assert.match(text, /replaced url "http:\/\/100\.64\.0\.2:7470\/" with "http:\/\/100\.64\.0\.2:7471\/"/);
  assert.match(text, /kept the existing deployer token/);
  assert.match(text, new RegExp(`replaced deployKeys\\.nSelf1CNTRL "${sha256(token)}" with "${sha256("d".repeat(64))}"`));
  assert.doesNotMatch(text, /d{64}|c{64}/, "the report never shows a token");

  const again = files(run([], onDisk(written)));
  assert.deepEqual([...again.values()].map((f) => f.state), ["unchanged", "unchanged", "unchanged", "unchanged"]);
});

test("a rerun over a config without imageBuildNode leaves image builds on the control plane's own node", () => {
  const first = onDisk(files(run(["--dotfiles", dotfiles])));
  const { imageBuildNode: _, ...control } = first.control as Record<string, Json>;
  const written = files(run([], { ...first, control }));
  assert.equal(parseConfig(JSON.stringify(value(written, paths.control))).imageBuildNode, "rj-firebat");
  assert.equal(written.get(paths.control)!.state, "unchanged");
});

test("a rerun over a shared install's control.json keeps it free of callers and deployers, so it still loads, and refuses --admit", () => {
  const { callers: _, deployers: __, ...control } = onDisk(files(run(["--admit", "ramtins-macbook-pro"]))).control as Record<string, Json>;
  const shared = { ...onDisk(files(run(["--admit", "ramtins-macbook-pro"]))), control: { ...control, people: { "alice@example.com": "admin" } } };
  const written = files(run([], shared));
  const rerun = value(written, paths.control);
  assert.equal(rerun.callers, undefined);
  assert.equal(rerun.deployers, undefined);
  assert.deepEqual(parseConfig(JSON.stringify(rerun)).people, { "alice@example.com": "admin" });
  assert.match(errors(run(["--admit", "ramtins-macbook-pro"], shared)).join("\n"), /--admit writes callers and deployers, which a control.json with people refuses/);
});

const alice = "alice@example.com";
const bob = "bob@example.com";
const shared = (args: readonly string[], existing: Existing = fresh) => files(run(args, existing));
const peopleIn = (written: Map<string, FileWrite>) => parseConfig(JSON.stringify(value(written, paths.control))).people;
const said = (written: Map<string, FileWrite>) => report([...written.values()]);

test("a first install that names one admin is shared from its first start: people holds that login, and control.json has no callers or deployers", () => {
  const written = shared(["--person", `${alice}=admin`, "--release-branch", "multiplayer"]);
  const control = value(written, paths.control);
  assert.equal("callers" in control, false);
  assert.equal("deployers" in control, false);
  assert.deepEqual(peopleIn(written), { [alice]: "admin" });
  assert.equal(parseConfig(JSON.stringify(control)).releaseBranch, "multiplayer");
  assert.equal(value(written, paths.deployer).releaseBranch, "multiplayer");
  assert.deepEqual(peopleOf(parseConfig(JSON.stringify(control)).people), { shared: true, roles: new Map([[alice, "admin"]]), pylonCaps: new Map([[alice, 2]]) });
});

test("a rerun adds a person, or changes one's role or cap, and leaves the others and their caps as they are", () => {
  const first = onDisk(shared(["--person", `${alice}=admin:3`]));
  const added = shared(["--person", `${bob}=engineer`], first);
  assert.deepEqual(peopleIn(added), { [alice]: { role: "admin", pylonCap: 3 }, [bob]: "engineer" });
  assert.match(said(added), /added people\.bob@example\.com "engineer"/);
  const capped = shared(["--person", `${bob}=engineer:1`], onDisk(added));
  assert.deepEqual(peopleIn(capped), { [alice]: { role: "admin", pylonCap: 3 }, [bob]: { role: "engineer", pylonCap: 1 } });
  const promoted = shared(["--person", `${bob}=admin`], onDisk(capped));
  assert.deepEqual(peopleIn(promoted), { [alice]: { role: "admin", pylonCap: 3 }, [bob]: { role: "admin", pylonCap: 1 } }, "a role change without a cap keeps the cap on disk");
  assert.match(said(promoted), /set people\.bob@example\.com to \{"role":"admin","pylonCap":1\}, from \{"role":"engineer","pylonCap":1\}/);
  const again = shared(["--person", `${bob}=admin`], onDisk(promoted));
  assert.deepEqual([...again.values()].map((f) => f.state), ["unchanged", "unchanged", "unchanged", "unchanged"], "the same run twice changes nothing");
  const plain = shared([], onDisk(promoted));
  assert.deepEqual(peopleIn(plain), peopleIn(promoted), "a rerun that names nobody keeps people");
});

test("a person and --admit in one run are refused, with nothing written", () => {
  const both = run(["--person", `${alice}=admin`, "--admit", "ramtins-macbook-pro"]);
  assert.equal(both.ok, false);
  assert.match(errors(both).join("\n"), /--person and --remove-person write people, and --admit writes callers and deployers/);
  const rerun = run(["--person", `${bob}=engineer`, "--admit", "ramtins-macbook-pro"], onDisk(shared(["--person", `${alice}=admin`])));
  assert.equal(rerun.ok, false);
});

test("a run that names no person writes the control.json it wrote before people, byte for byte", () => {
  const control = value(files(run(["--admit", "ramtins-macbook-pro"])), paths.control);
  assert.equal(JSON.stringify(control), JSON.stringify({
    https: { hostname: "rj-firebat.tail1234.ts.net" },
    db: "/var/lib/nexus-control/registry.db",
    listen: { host: "100.64.0.2", port: 7470, hostnames: ["rj-firebat", "rj-firebat.tail1234.ts.net", "100.64.0.2"] },
    self: { tailnetNodeId: "nSelf1CNTRL" },
    nodes: [{ name: "rj-firebat", tailnetHost: "rj-firebat.tail1234.ts.net", tailnetNodeId: "nSelf1CNTRL" }],
    imageBuildNode: "rj-firebat",
    callers: ["nMac1CNTRL"],
    deployers: ["nMac1CNTRL"],
    deployKeys: { nSelf1CNTRL: sha256(token) },
    probeKeyFile: "/etc/nexus/control-probe-key",
    harness: { storage: "/var/lib/nexus-control/harness.sqlite", credentials: "/var/lib/nexus-control/harness-credentials.json", model: defaultHarnessModel },
  }));
});

test("a one-person install that admits a device refuses a person and says why, and one that admits none yet becomes shared", () => {
  const solo = onDisk(files(run(["--admit", "ramtins-macbook-pro"])));
  const refused = errors(run(["--person", `${alice}=admin`], solo)).join("\n");
  assert.match(refused, /is a one-person install, whose callers and deployers admit nMac1CNTRL\. A person would make it shared: those devices would lose their access/);
  assert.match(refused, /take callers and deployers out of \/etc\/nexus\/control\.json by hand, then rerun with --person/);
  const empty = shared(["--person", `${alice}=admin`], onDisk(files(run([]))));
  const control = value(empty, paths.control);
  assert.equal("callers" in control, false);
  assert.deepEqual(peopleIn(empty), { [alice]: "admin" });
  assert.match(said(empty), /removed callers, which was \[\]/);
});

test("a run that would leave no admin is refused", () => {
  assert.match(errors(run(["--person", `${alice}=engineer`])).join("\n"), /would leave \/etc\/nexus\/control\.json with no admin/);
  const both = onDisk(shared(["--person", `${alice}=admin`, "--person", `${bob}=engineer`]));
  assert.equal(run(["--person", `${alice}=engineer`], both).ok, false, "demoting the only admin");
  assert.equal(run(["--remove-person", alice], both).ok, false, "removing the only admin");
  assert.deepEqual(peopleIn(shared(["--person", `${bob}=admin`, "--remove-person", alice], both)), { [bob]: "admin" }, "handing over to a new admin in one run");
});

test("--remove-person takes the person out of people, keeps the rest, and a second run is a no-op", () => {
  const both = onDisk(shared(["--person", `${alice}=admin`, "--person", `${bob}=engineer:1`]));
  const removed = shared(["--remove-person", bob], both);
  assert.deepEqual(peopleIn(removed), { [alice]: "admin" });
  assert.match(said(removed), /removed people\.bob@example\.com, which was \{"role":"engineer","pylonCap":1\}/);
  assert.deepEqual([...shared(["--remove-person", bob], onDisk(removed)).values()].map((f) => f.state), ["unchanged", "unchanged", "unchanged", "unchanged"]);
  assert.match(errors(run(["--remove-person", bob], onDisk(files(run(["--admit", "ramtins-macbook-pro"]))))).join("\n"), /is a one-person install/);
  assert.match(errors(run(["--remove-person", bob])).join("\n"), /no install yet/);
  for (const malformed of ["bob", "", "bob @example.com"]) {
    assert.match(errors(run(["--remove-person", malformed], both)).join("\n"), /not a tailnet login/, `--remove-person ${JSON.stringify(malformed)}`);
  }
});

test("forgetLogins deletes the file the control plane keeps a person's nexus logins in, and leaves everyone else's", async (t) => {
  const store = await tempDir("nexus-logins-", t);
  const logins = loginStore(store);
  await logins.set(bob as Person, { kind: "claude", token: "sk-ant-oat01-bob" });
  await logins.set(alice as Person, { kind: "claude", token: "sk-ant-oat01-alice" });
  assert.equal(await forgetLogins(store, bob), `deleted ${bob}'s stored logins, ${join(store, "bob%40example.com.json")}`);
  assert.equal((await logins.kinds(bob as Person)).claude, false);
  assert.equal((await logins.kinds(alice as Person)).claude, true);
  assert.equal(await forgetLogins(store, bob), `${bob} has no stored logins`);
});

test("--person carries the login's @ through parseFlags, and a malformed one is refused with the form", () => {
  assert.deepEqual(parseFlags(["write", `--person=${alice}=engineer:3`, "--person", `${bob}=admin`, "--remove-person", "carol@example.com"]).flags, {
    ...parseFlags(["write"]).flags, person: [`${alice}=engineer:3`, `${bob}=admin`], removePerson: ["carol@example.com"],
  });
  const said = (raw: string) => errors(run(["--person", raw])).join("\n");
  assert.match(said("alice=admin"), /alice is not a tailnet login/);
  assert.match(said(alice), /give <tailnet login>=admin or <tailnet login>=engineer/);
  assert.match(said(`${alice}=owner`), /give <tailnet login>=admin/);
  assert.match(said(`${alice}=admin:0`), /:<cap> after the role/);
  assert.match(said(`${alice}=admin:2:3`), /:<cap> after the role/);
  assert.match(said(`${alice}=admin:${2 ** 53}`), /:<cap> after the role/, "a cap peopleSchema's z.int() refuses");
  assert.match(errors(run(["--person", `${alice}=admin`, "--person", `${alice}=engineer`])).join("\n"), /named more than once/);
  assert.match(errors(run(["--person", `${alice}=admin`, "--remove-person", alice])).join("\n"), /give one/);
  assert.match(errors(run(["--node", "rj-firebat", "--person", `${alice}=admin`], fresh, nodeTailnet)).join("\n"), /--person and --remove-person are for the control machine/);
});

test("--add-node adds the node, its deploy key and the probe peer, once", () => {
  const digest = "b".repeat(64);
  const first = onDisk(files(run(["--dotfiles", dotfiles])));
  const written = files(run(["--add-node", `infra-testbench=${digest}`], first));
  const control = parseConfig(JSON.stringify(value(written, paths.control)));
  assert.deepEqual(control.nodes.map((n) => n.tailnetNodeId), ["nSelf1CNTRL", "nBench1CNTRL"]);
  assert.equal((control.deployKeys as Record<string, string>).nBench1CNTRL, digest);
  assert.equal((control.deployKeys as Record<string, string>).nSelf1CNTRL, sha256(token));
  assert.deepEqual(parseProbeConfig(JSON.stringify(value(written, paths.probe))).auth.peers, ["nBench1CNTRL"]);
  const again = files(run(["--add-node", `infra-testbench=${digest}`], onDisk(written)));
  assert.deepEqual(value(again, paths.control).nodes, value(written, paths.control).nodes);
  assert.deepEqual([...again.values()].map((f) => f.state), ["unchanged", "unchanged", "unchanged", "unchanged"]);
});

test("a git key on disk adds gitSsh to an existing probe.json", () => {
  const first = onDisk(files(run(["--dotfiles", dotfiles])));
  const written = files(run([], { ...first, gitKey: true }));
  assert.equal(written.get(paths.probe)?.state, "updated");
  assert.deepEqual(parseProbeConfig(JSON.stringify(value(written, paths.probe))).backend, {
    kind: "pylon-vm", stateRoot: "/var/lib/nexus/pylons", artifacts: "/var/lib/nexus/artifacts",
    gitSsh: { privateKeyFile: "/etc/nexus/git_ed25519", knownHostsFile: "/etc/nexus/git_known_hosts" },
  });
});

function errors(result: Setup): readonly string[] {
  assert.equal(result.ok, false, "nothing is written");
  return result.ok ? [] : result.errors;
}

test("every control-role mistake is reported together", () => {
  const existing: Existing = {
    gitKey: false,
    control: { nodes: [{ name: "infra-testbench", tailnetHost: "infra-testbench.tail1234.ts.net", tailnetNodeId: "nBench1CNTRL" }] },
  };
  const found = errors(run(["--admit", "rj-firebat", "--admit", "infra-testbench", "--admit", "nosuch", "--add-node", "ramtins-macbook-pro=xyz", "--peer", "ghost"], existing));
  assert.equal(found.length, 5);
  assert.match(found.join("\n"), /--admit rj-firebat: that is this machine/);
  assert.match(found.join("\n"), /--admit infra-testbench: that is a node/);
  assert.match(found.join("\n"), /--admit nosuch: tailscale knows no such device\. It knows infra-testbench, ramtins-macbook-pro, rj-firebat/);
  assert.match(found.join("\n"), /--add-node ramtins-macbook-pro=xyz: give <device>=<digest>/);
  assert.match(found.join("\n"), /--peer ghost: tailscale knows no such device/);
});

test("a first control install without --dotfiles writes a control.json without dotfiles, whose pylons keep the image's baked layer", () => {
  const control = parseConfig(JSON.stringify(value(files(run([])), paths.control)));
  assert.equal(control.dotfiles, undefined);
});

test("--dotfiles is checked with git ls-remote, as a pylon would pull it", async (t) => {
  const dir = await tempDir("nexus-dotfiles-", t);
  const repo = join(dir, "dotfiles");
  const git = (...args: string[]) => promisify(execFile)("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
  await git("init", "--quiet", "--initial-branch=main", repo);
  await git("-C", repo, "commit", "--quiet", "--allow-empty", "-m", "layer");
  const key = { key: join(dir, "git_ed25519"), knownHosts: join(dir, "git_known_hosts") };
  assert.deepEqual(await checkDotfiles(repo, "main", key), { kind: "reachable" });
  assert.deepEqual(await checkDotfiles(repo, "trunk", key), { kind: "refused", reason: "the repository has no branch trunk, which pylons pull" });
  const missing = await checkDotfiles(join(dir, "typo"), "main", key);
  assert.ok(missing.kind === "refused", "a URL git cannot reach is refused");
  assert.match(missing.reason, /^git ls-remote failed: .*does not appear to be a git repository/);
  const before = await checkDotfiles("git@github.com:example/dotfiles.git", "main", null);
  assert.equal(before.kind, "unchecked", "an SSH URL waits for the git SSH key the credentials step makes");

  const rewrite = join(dir, "gitconfig");
  const url = "https://example.invalid/dotfiles.git";
  await writeFile(rewrite, `[url "${repo}"]\n\tinsteadOf = ${url}\n`);
  const global = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = rewrite;
  t.after(() => { if (global === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = global; });
  assert.equal((await git("ls-remote", url)).stdout === "", false, "this machine's git config reaches the URL");
  assert.equal((await checkDotfiles(url, "main", null)).kind, "refused", "the check reaches it as a pylon would, without this machine's git config");

  const checkout = join(dir, "checkout");
  await git("init", "--quiet", checkout);
  await git("-C", checkout, "config", `url.${repo}.insteadOf`, url);
  const cwd = process.cwd();
  process.chdir(checkout);
  t.after(() => process.chdir(cwd));
  delete process.env.GIT_CONFIG_GLOBAL;
  assert.equal((await git("ls-remote", url)).stdout === "", false, "the checkout's own git config reaches the URL");
  assert.equal((await checkDotfiles(url, "main", null)).kind, "refused", "the installer's checkout lends the check none of its config");
  const ran = join(dir, "ran");
  assert.equal((await checkDotfiles(`--upload-pack=touch ${ran}`, "main", key)).kind, "refused");
  assert.equal(existsSync(ran), false, "a URL starting with a dash is a repository, not an option");
});

test("a write checks the --dotfiles URL control.json holds, with the git SSH key probe.json names once it exists, and a rerun after the key checks it again", async (t) => {
  const ssh = "git@github.com:example/dotfiles.git";
  const first = files(run(["--dotfiles", ssh]));
  assert.deepEqual(dotfilesStep(ssh, [...first.values()]), { kind: "check", url: ssh, ref: "main", ssh: null }, "before the credentials step makes the key");
  assert.equal((await checkDotfiles(ssh, "main", null)).kind, "unchecked");
  const rerun = [...files(run(["--dotfiles", ssh], { ...onDisk(first), gitKey: true })).values()];
  assert.deepEqual(dotfilesStep(ssh, rerun), { kind: "check", url: ssh, ref: "main", ssh: { key: paths.gitKey, knownHosts: paths.gitKnownHosts } }, "the rerun the unchecked message names checks it with the key");
  assert.deepEqual(dotfilesStep(undefined, rerun), { kind: "none" }, "the write after the credentials step, which install runs without --dotfiles, checks nothing");
  assert.deepEqual(dotfilesStep("https://github.com/example/other.git", rerun), { kind: "kept", held: ssh }, "a URL control.json does not take is not checked");
  const onTrunk = { ...onDisk(first), control: { ...(onDisk(first).control as Record<string, Json>), dotfiles: { repo: ssh, ref: "trunk" } } };
  assert.deepEqual(dotfilesStep(ssh, [...files(run(["--dotfiles", ssh], onTrunk)).values()]), { kind: "check", url: ssh, ref: "trunk", ssh: null }, "a rerun checks the branch control.json keeps, not main");

  const dir = await tempDir("nexus-dotfiles-ssh-", t);
  const key = { key: join(dir, "git_ed25519"), knownHosts: join(dir, "git_known_hosts") };
  const typo = await checkDotfiles("ssh://git@127.0.0.1:1/example/typo.git", "main", key);
  assert.ok(typo.kind === "refused", "an SSH URL the key cannot reach is refused on the rerun");
  assert.match(typo.reason, /^git ls-remote failed: .*ssh: connect to host 127\.0\.0\.1 port 1/);
  assert.doesNotMatch(typo.reason, /private/, "the HTTPS hint is for HTTPS URLs");
});

test("the config write after the credentials step drops --dotfiles in either form, and keeps what follows --", () => {
  assert.deepEqual(withoutDotfiles(["--admit", "mac", "--dotfiles", dotfiles, "--upgrade"]), ["--admit", "mac", "--upgrade"]);
  assert.deepEqual(withoutDotfiles([`--dotfiles=${dotfiles}`, "--", "--dotfiles", "x"]), ["--", "--dotfiles", "x"]);
});

test("a node cannot become a control plane by accident", () => {
  assert.match(errors(run(["--join", "token", "--dotfiles", dotfiles])).join("\n"), /--join needs --node <the control plane's tailnet name>/);
  const nodeControlPlane: Existing = { gitKey: false, controlPlane: { tailnetNodeId: "nBench1CNTRL", url: "http://infra-testbench.tail1234.ts.net:7470/" } };
  assert.match(errors(run(["--dotfiles", dotfiles], nodeControlPlane)).join("\n"), /already a node of the control plane infra-testbench\. Pass --node infra-testbench/);
});

test("control-only flags and this machine as --node are refused for a node install", () => {
  const found = errors(run(["--node", "rj-firebat", "--admit", "ramtins-macbook-pro", "--add-node", `infra-testbench=${"b".repeat(64)}`, "--dotfiles", dotfiles]));
  assert.equal(found.length, 4);
  assert.match(found.join("\n"), /--node rj-firebat: that is this machine/);
  assert.match(found.join("\n"), /--admit is for the control machine/);
  assert.match(found.join("\n"), /--add-node is for the control machine/);
  assert.match(found.join("\n"), /--dotfiles is for the control machine/);
});

test("--admit takes the tailnet node ID that nexus connect prints, as well as a name", () => {
  const written = files(run(["--admit", "nMac1CNTRL", "--dotfiles", dotfiles]));
  assert.deepEqual(parseConfig(JSON.stringify(value(written, paths.control))).callers, ["nMac1CNTRL"]);
});

test("--github-watch names the control plane's token file in the control.json on disk, keeps whatever else is there, and never replaces one it names", () => {
  const first = onDisk(files(run(["--dotfiles", dotfiles])));
  const admitted = { ...first, control: { ...(first.control as Record<string, Json>), callers: ["nMac1CNTRL"] } };
  const written = files(run(["--github-watch"], admitted));
  const control = parseConfig(JSON.stringify(value(written, paths.control)));
  assert.deepEqual(control.github, { tokenFile: "/etc/nexus/github-token" });
  assert.deepEqual(control.callers, ["nMac1CNTRL"], "a caller another run admitted meanwhile stays");
  const named = { ...first, control: { ...(first.control as Record<string, Json>), github: { tokenFile: "/srv/token" } } };
  assert.deepEqual(value(files(run(["--github-watch"], named)), paths.control).github, { tokenFile: "/srv/token" });
  const appConfig = { appId: "123", clientId: "Iv23liTest", installationId: 42, privateKeyFile: "/etc/nexus/github-app.pem" };
  const withApp = { ...first, control: { ...(first.control as Record<string, Json>), github: appConfig } };
  assert.deepEqual(value(files(run(["--github-watch"], withApp)), paths.control).github, appConfig, "--github-watch never mixes tokenFile into an existing GitHub App block");
  assert.match(errors(run(["--node", "rj-firebat", "--github-watch"])).join("\n"), /--github-watch is for the control machine/);
});

test("--claude-roles seats Claude Code as builder and reviewer with no second reviewer, which the control plane takes, and keeps roles control.json names", () => {
  const first = onDisk(files(run(["--dotfiles", dotfiles])));
  assert.equal(value(files(run([], first)), paths.control).roles, undefined, "a write without the flag seats nothing");
  const control = parseConfig(JSON.stringify(value(files(run(["--claude-roles"], first)), paths.control)));
  assert.deepEqual(control.roles, { builder: { agent: "claude-code" }, reviewer: { agent: "claude-code" }, secondReviewer: null });
  const seated = { ...first, control: { ...(first.control as Record<string, Json>), roles: { reviewer: { rule: "other-family" } } } };
  assert.deepEqual(value(files(run(["--claude-roles"], seated)), paths.control).roles, { reviewer: { rule: "other-family" } });
  assert.match(errors(run(["--node", "rj-firebat", "--claude-roles"])).join("\n"), /--claude-roles is for the control machine/);
});

test("a name two devices share is ambiguous, and the full MagicDNS name picks one", () => {
  const shared = tailnetDevices(parseTailscaleStatus(JSON.stringify({
    ...JSON.parse(status),
    Peer: { ...JSON.parse(status).Peer, "nodekey:ccc": { ID: "nOther1CNTRL", DNSName: "infra-testbench.other.ts.net.", TailscaleIPs: ["100.64.0.9"] } },
  })));
  assert.match(errors(run(["--peer", "Infra-Testbench", "--dotfiles", dotfiles], fresh, shared)).join("\n"), /more than one device has that name: infra-testbench\.tail1234\.ts\.net, infra-testbench\.other\.ts\.net/);
  const written = files(run(["--peer", "infra-testbench.other.ts.net", "--dotfiles", dotfiles], fresh, shared));
  assert.deepEqual(value(written, paths.probe).auth.peers, ["nOther1CNTRL"]);
});

const freshControl: Facts = {
  self: tailnet.self, secretNames: [], gitKey: false,
  role: "control", admitted: false, docker: { kind: "missing" }, dockerGroup: false, image: false,
};

test("a fresh control machine is left every step: setup, then the agents' credentials, then the first image", () => {
  const items = left(freshControl);
  const runs = items.map((item) => item.run);
  assert.deepEqual(items.map((item) => item.stage), ["setup", "setup", "setup", "setup", "credentials", "image"]);
  const credentials = items.find((item) => item.stage === "credentials")!;
  assert.deepEqual(credentials.run, ["sudo deploy/install.sh"]);
  assert.doesNotMatch(credentials.say, /harness/, "the control plane starts with no harness login, its Nexus agent off");
  for (const missing of [/a Claude token, which `claude setup-token` prints/, /a GitHub token, fine-grained for all repositories with Administration and Contents read and write/, /a git SSH key/]) {
    assert.match(credentials.say, missing);
  }
  const all = runs.flat().join("\n");
  assert.match(all, /--admit <your Mac's tailnet name>/);
  assert.doesNotMatch(all, /secrets\.env|ssh-keygen|login\.ts/, "nothing left is a credential file to edit by hand");
  assert.match(all, /usermod --append --groups docker nexus/);
  assert.match(all, /nexus image rollout <image ID it printed> --wait/);
  const cli = runs.findIndex((run) => run.includes("deploy/mac/install"));
  assert.deepEqual(runs[cli], ["deploy/mac/install", "nexus connect rj-firebat.tail1234.ts.net"]);
  assert.ok(runs.every((run, i) => i > cli || !run.some((command) => command.startsWith("nexus image"))), "no nexus command before the CLI is set up");
  assert.ok(runs.findIndex((run) => run.some((command) => command.startsWith("nexus image"))) > cli);
});

test("the credentials item names only what is missing, and an Anthropic API key counts as the Claude token", () => {
  const say = (facts: Partial<Facts>) => left({ ...freshControl, ...facts } as Facts).find((item) => item.stage === "credentials")?.say ?? "";
  const partly = say({ secretNames: ["ANTHROPIC_API_KEY"], gitKey: true });
  assert.match(partly, /a GitHub token/);
  assert.doesNotMatch(partly, /harness|Claude|SSH/);
  assert.equal(say({ secretNames: ["ANTHROPIC_API_KEY", "GH_TOKEN"], gitKey: true }), "");
});

test("a host without Docker is told to install Docker with buildx and start it, before joining its group", () => {
  const commands = left(freshControl).flatMap((item) => item.run);
  const install = commands.indexOf("curl -fsSL https://get.docker.com | sudo sh");
  assert.ok(install >= 0);
  assert.equal(commands[install + 1], "sudo systemctl enable --now docker");
  assert.ok(commands.findIndex((command) => command.includes("usermod --append --groups docker nexus")) > install);
  const ready = left({ ...freshControl, docker: { kind: "ready" } }).flatMap((item) => item.run);
  assert.ok(!ready.some((command) => /get\.docker\.com|buildx/.test(command)));
});

test("a Docker without buildx is told the buildx package of its own package manager and source", () => {
  const cases = [
    ["apt", "docker", "sudo apt-get install -y docker-buildx-plugin"],
    ["apt", "distribution", "sudo apt-get install -y docker-buildx"],
    ["dnf", "docker", "sudo dnf install -y docker-buildx-plugin"],
    ["dnf", "distribution", "sudo dnf install -y docker-buildx"],
  ] as const;
  for (const [manager, from, command] of cases) {
    const commands: readonly string[] = left({ ...freshControl, docker: { kind: "no-buildx", manager, from } }).flatMap((item) => item.run);
    assert.ok(commands.includes(command), `${manager} ${from}`);
    assert.ok(!commands.some((c) => c.includes("get.docker.com") || (c.includes("buildx") && c !== command)), `${manager} ${from} gets one buildx command`);
  }
  const other = left({ ...freshControl, docker: { kind: "no-buildx", manager: "other", from: "distribution" } });
  const item = other.find((i) => i.say.includes("buildx plugin"))!;
  assert.deepEqual(item.run, []);
  assert.match(item.say, /https:\/\/docs\.docker\.com\/go\/buildx\//);
});

test("the credentials are printed under their own heading as the next step, and the image after them", () => {
  const text = formatLeft(left(freshControl));
  assert.match(text, /^What is left:\n1\. /);
  assert.match(text, /\n\nNext, give the agents their credentials, on this machine:\n5\. Rerun the installer in a terminal/);
  assert.match(text, /\n\nThen, with the control plane running:\n6\. Build the first pylon image/);
  assert.doesNotMatch(formatLeft(left({ ...freshControl, secretNames: ["CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN"], gitKey: true })), /credentials/);
});

test("a finished control machine is left nothing, and one with every step done but the image is left the Mac CLI and the image", () => {
  const done: Facts = { ...freshControl, secretNames: ["CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN"], gitKey: true, admitted: true, docker: { kind: "ready" }, dockerGroup: true, image: true };
  assert.deepEqual(left(done), []);
  assert.equal(formatLeft(left(done)), "Nothing is left to do.");
  const items = left({ ...done, image: false });
  assert.deepEqual(items.map((item) => item.run[0]), ["deploy/mac/install", "nexus image build --wait"]);
});

test("a node is told how to join the control plane, unless this run joined it", () => {
  const control = tailnet.peers.find((p) => p.name === "infra-testbench")!;
  const items = left({ self: tailnet.self, secretNames: ["CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN"], gitKey: false, role: "node", control, joined: false });
  const all = items.flatMap((i) => i.run).join("\n");
  assert.match(all, /^sudo deploy\/install\.sh --join-token$/m);
  assert.match(all, /^sudo deploy\/install\.sh --join <token> --node infra-testbench$/m);
  assert.doesNotMatch(all, /--add-node|--peer/, "no digest to paste and no other node to rerun");
  assert.match(all, /^sudo deploy\/install\.sh --node infra-testbench$/m, "the git key is made by a rerun of the node install");
  assert.doesNotMatch(all, /deploy\/mac\/install|nexus connect/, "the Mac CLI is the control plane's step");
  assert.equal(formatLeft(items).split("\n")[0], "What is left:");
  const joined = left({ self: tailnet.self, secretNames: [], gitKey: true, role: "node", control, joined: true }).flatMap((i) => i.run).join("\n");
  assert.doesNotMatch(joined, /--join/);
  assert.deepEqual(left({ self: tailnet.self, secretNames: ["CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN"], gitKey: true, role: "node", control, joined: true }), [], "a joined node with its credentials is left nothing");
});

test("a store holds an image only once an image ID is in it, not a crashed fill's partial", async () => {
  const store = await mkdtemp(join(tmpdir(), "nexus-store-"));
  assert.equal(await holdsImage(join(store, "missing")), false);
  assert.equal(await holdsImage(store), false);
  await mkdir(join(store, "img-0123456789ab.partial"));
  await mkdir(join(store, "tpl-0123456789ab"));
  assert.equal(await holdsImage(store), false);
  await mkdir(join(store, "img-0123456789ab"));
  assert.equal(await holdsImage(store), true);
});

const repo = resolve(import.meta.dirname, "../..");

/**
 * Runs install with stand-ins for what it runs, each recorded as it ran. The credentials step adds `next` to the
 * follow-ups. `refuse` names the step that fails: a config write with exit code 2, the join, or the credentials.
 */
async function installing(args: readonly string[], next: readonly FollowUp[] = [], refuse?: "write" | "join" | "credentials"): Promise<{ code: number | Error; ran: string[]; said: string[] }> {
  const ran: string[] = [];
  const said: string[] = [];
  const steps: InstallSteps = {
    async run(program, rest) {
      ran.push([program, ...rest].join(" ").replace(process.execPath, "node").replaceAll(repo, "."));
      return refuse === "write" && rest.includes("write") ? 2 : 0;
    },
    async join(token) {
      ran.push(`join ${token}`);
      if (refuse === "join") throw new JoinRefusedError("the control plane at http://100.64.0.2:7470/ did not take the join: the token is spent");
    },
    async credentials(found) {
      ran.push("credentials");
      for (const step of next) found.add(step);
      if (refuse === "credentials") throw new Error("NEXUS_GH_TOKEN: a GitHub token is letters, digits and underscores");
    },
    async forget(logins) {
      ran.push(`forget ${logins.join(" ")}`);
    },
    async left() {
      ran.push("left");
    },
  };
  const { error, log } = console;
  console.error = (line: string) => said.push(line);
  console.log = () => {};
  try {
    return { code: await install(parseFlags(["install", ...args]).flags, args, steps).catch((err: Error) => err), ran, said };
  } finally {
    Object.assign(console, { error, log });
  }
}
const lockDir = "install -d -o root -g root -m 0700 /opt/nexus/deployer";
const write = (args: string) => `flock -x /opt/nexus/deployer/lock node ./src/deploy/setup.ts write ${args}`.trimEnd();

test("install writes the configs under the deployer's lock, runs each role's installer, gives the agents their credentials, then says what is left", async () => {
  const args = ["--admit", "macbook", "--dotfiles", dotfiles];
  assert.deepEqual(await installing(args), {
    code: 0, said: [],
    ran: [lockDir, write(args.join(" ")), "bash ./deploy/install-control.sh", "bash ./deploy/install-probe.sh", "bash ./deploy/install-deployer.sh control probe", "credentials", "left"],
  });
  assert.deepEqual((await installing(["--node", "firebat", "--non-interactive"])).ran, [
    lockDir, write("--node firebat --non-interactive"), "bash ./deploy/install-probe.sh", "bash ./deploy/install-deployer.sh probe", "credentials", "left",
  ]);
});

test("after the credentials, a new git key rewrites the configs and reinstalls the probe, a new secret restarts the probe if it runs, and a signed-in harness installs the control plane again", async () => {
  const after = async (next: readonly FollowUp[]) => {
    const { code, ran } = await installing(["--dotfiles", dotfiles], next);
    assert.equal(code, 0);
    return ran.slice(ran.indexOf("credentials") + 1, -1);
  };
  assert.deepEqual(await after(["config", "probe", "control"]), [lockDir, write(""), "bash ./deploy/install-probe.sh", "bash ./deploy/install-control.sh"], "the write after the credentials step leaves --dotfiles out, so it never checks a URL with a key GitHub does not know yet");
  assert.deepEqual(await after(["watch", "probe", "control"]), [
    lockDir, write("--github-watch"), "systemctl try-restart nexus-probe.service", "bash ./deploy/install-control.sh",
  ], "control.json gains github.tokenFile under the deployer's lock, from the file as it is then");
  assert.deepEqual(await after(["config", "watch"]), [lockDir, write("--github-watch"), "bash ./deploy/install-probe.sh"], "one config write does both");
  assert.deepEqual(await after(["roles", "control"]), [lockDir, write("--claude-roles"), "bash ./deploy/install-control.sh"], "a skipped harness login on a new install seats Claude Code, and the control plane starts again on it");
  assert.deepEqual(await after(["probe"]), ["systemctl try-restart nexus-probe.service"]);
  assert.deepEqual(await after([]), [], "a run that changed no credential restarts nothing");
});

test("a failed credentials step still restarts what its writes need, then stops before it says what is left", async () => {
  const { code, ran, said } = await installing(["--node", "firebat"], ["probe"], "credentials");
  assert.match(String(code), /the credentials step failed, after the restarts its writes needed/);
  assert.equal(ran.at(-1), "systemctl try-restart nexus-probe.service");
  assert.deepEqual(said, ["install: NEXUS_GH_TOKEN: a GitHub token is letters, digits and underscores"]);
});

test("a join runs after the role installers and before the credentials, and a refused one stops the run", async () => {
  const args = ["--join", "tok3n", "--node", "firebat"];
  assert.deepEqual((await installing(args)).ran, [
    lockDir, write(args.join(" ")), "bash ./deploy/install-probe.sh", "bash ./deploy/install-deployer.sh probe", "join tok3n", "credentials", "left",
  ]);
  const refused = await installing(args, [], "join");
  assert.match(String(refused.code), /the configs are written and the probe runs, but the control plane did not take the join/);
  assert.deepEqual(refused.said, ["install: the control plane at http://100.64.0.2:7470/ did not take the join: the token is spent"]);
  assert.ok(!refused.ran.includes("credentials"), refused.ran.join("\n"));
});

test("--remove-person stops the control plane and deletes the person's stored logins before the control installer starts it on the new people", async () => {
  const args = ["--remove-person", bob];
  assert.deepEqual((await installing(args)).ran.slice(0, 4), [lockDir, write(args.join(" ")), `forget ${bob}`, "bash ./deploy/install-control.sh"]);
  assert.ok(!(await installing(["--person", `${bob}=engineer`])).ran.some((line) => line.startsWith("forget")));
  const refused = await installing(["--remove-person", "bob"], [], "write");
  assert.deepEqual(refused.ran, [lockDir, write("--remove-person bob")], "a refused write stops before the stop, the delete and the role installers");
});

test("the control plane counts as stopped only when systemd says so, and a failed stop or query throws, so no login is deleted", async () => {
  const systemctl = (stop: () => Promise<string>, state: () => Promise<string>) => (args: readonly string[]) => args[0] === "stop" ? stop() : state();
  const ok = async () => "";
  const refused = async () => { throw new Error("Failed to connect to bus"); };
  await stopControl(systemctl(ok, async () => "inactive\n"));
  await stopControl(systemctl(ok, async () => "failed\n"));
  await assert.rejects(stopControl(systemctl(ok, async () => "deactivating\n")), /is deactivating after a stop/);
  await assert.rejects(stopControl(systemctl(refused, async () => "inactive\n")), /Failed to connect to bus/);
  await assert.rejects(stopControl(systemctl(ok, refused)), /Failed to connect to bus/);
});

test("a config write that refuses, such as --join without --node, stops install before anything else runs, with its exit code", async () => {
  assert.match(errors(run(["--join", "tok3n", "--dotfiles", dotfiles])).join("\n"), /--join needs --node/);
  assert.deepEqual(await installing(["--join", "tok3n"], [], "write"), { code: 2, said: [], ran: [lockDir, write("--join tok3n")] });
});

test("install.sh names the package manager it found, and parseFlags refuses one it does not know", () => {
  assert.equal(parseFlags(["install", "--package-manager", "dnf"]).flags.packageManager, "dnf");
  assert.throws(() => parseFlags(["install", "--package-manager", "pacman"]), /--package-manager pacman: give apt, dnf, other/);
});

test("install refuses --github-watch, which names a token file only the credentials step writes, --claude-roles, which follows a skipped login, and a second --package-manager", async () => {
  assert.match(String((await installing(["--github-watch", "--dotfiles", dotfiles])).code), /--github-watch is for setup\.ts write/);
  assert.match(String((await installing(["--claude-roles"])).code), /--claude-roles is for setup\.ts write/);
  assert.match(String((await installing(["--package-manager", "apt", "--dotfiles", dotfiles, "--package-manager", "other"])).code), /--package-manager is install\.sh's/);
  assert.deepEqual((await installing(["--github-watch"])).ran, [], "nothing runs");
});

test("the watch's config write names --github-watch where parseFlags reads it, even after arguments that end with --", async () => {
  const { ran } = await installing(["--dotfiles", dotfiles, "--"], ["watch"]);
  const rewrite = ran.filter((line) => line.includes(" write ")).at(-1)!;
  assert.equal(parseFlags(rewrite.slice(rewrite.indexOf(" write ") + 1).split(" ")).flags.githubWatch, true, rewrite);
});

test("--upgrade reaches each role's installer, which installs this checkout's release over the one a role runs, and never the deployer's", async () => {
  const args = ["--upgrade", "--admit", "macbook"];
  assert.deepEqual((await installing(args, ["control"])).ran.filter((line) => line.startsWith("bash")), [
    "bash ./deploy/install-control.sh --upgrade", "bash ./deploy/install-probe.sh --upgrade", "bash ./deploy/install-deployer.sh control probe", "bash ./deploy/install-control.sh --upgrade",
  ]);
  assert.equal(parseFlags(["install", "--admit", "macbook"]).flags.upgrade, false);
});

test("setup.ts registry refuses a registry newer than this checkout's migrations in either list, and passes one it migrates, its own and none", async (t) => {
  const dir = await tempDir("nexus-registry-", t);
  const config = join(dir, "control.json");
  const db = join(dir, "registry.db");
  await writeFile(config, JSON.stringify({ db, harness: { storage: join(dir, "harness.sqlite") } }));
  const check = () => new Promise<{ code: number; stderr: string }>((done) => {
    execFile(process.execPath, [join(repo, "src/deploy/setup.ts"), "registry", config], (err, _stdout, stderr) => done({ code: err === null ? 0 : err.code as number, stderr }));
  });
  assert.deepEqual(await check(), { code: 0, stderr: "" }, "no registry yet");
  const at = (version: number, arc?: number) => {
    const registry = new DatabaseSync(db);
    registry.exec(`PRAGMA user_version = ${version}; DROP TABLE IF EXISTS arc_schema`);
    if (arc !== undefined) registry.exec(`CREATE TABLE arc_schema (one INTEGER PRIMARY KEY CHECK (one = 1), version INTEGER NOT NULL) STRICT; INSERT INTO arc_schema VALUES (1, ${arc})`);
    registry.close();
  };
  const applies = `${migrations.length} registry migrations and ${arcMigrations.length} of the arc's`;
  for (const [version, arc] of [[migrations.length - 1], [migrations.length], [migrations.length, arcMigrations.length - 1], [migrations.length, arcMigrations.length]] as const) {
    at(version, arc);
    assert.deepEqual(await check(), { code: 0, stderr: "" }, `a registry at ${version}, arc ${arc ?? "none"}`);
  }
  at(migrations.length + 1);
  assert.deepEqual(await check(), {
    code: 1,
    stderr: `install: the registry is at schema version ${migrations.length + 1}, newer than the ${applies} this checkout applies, so its control plane would refuse to start. Install from a newer checkout, or deploy one with nexus deploy\n`,
  });
  at(migrations.length, arcMigrations.length + 1);
  assert.deepEqual(await check(), {
    code: 1,
    stderr: `install: the registry is at schema version ${migrations.length} and arc schema version ${arcMigrations.length + 1}, newer than the ${applies} this checkout applies, so its control plane would refuse to start. Install from a newer checkout, or deploy one with nexus deploy\n`,
  }, "a registry ahead in the arc's list alone");
});

test("setup.ts registry refuses harness.sqlite newer than this checkout's pi-durable, naming its version, and passes one it migrates or matches", async (t) => {
  const dir = await tempDir("nexus-harness-", t);
  const config = join(dir, "control.json");
  const storage = join(dir, "harness.sqlite");
  await writeFile(config, JSON.stringify({ db: join(dir, "registry.db"), harness: { storage } }));
  const registry = new DatabaseSync(join(dir, "registry.db"));
  registry.exec(`PRAGMA user_version = ${migrations.length}`);
  registry.close();
  const check = () => new Promise<{ code: number; stderr: string }>((done) => {
    execFile(process.execPath, [join(repo, "src/deploy/setup.ts"), "registry", config], (err, _stdout, stderr) => done({ code: err === null ? 0 : err.code as number, stderr }));
  });
  const at = (version: number) => {
    const harness = new DatabaseSync(storage);
    harness.exec("CREATE TABLE IF NOT EXISTS durable_schema (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), version INTEGER NOT NULL) STRICT");
    harness.exec(`INSERT INTO durable_schema VALUES (1, ${version}) ON CONFLICT DO UPDATE SET version = excluded.version`);
    harness.close();
  };
  assert.deepEqual(await check(), { code: 0, stderr: "" }, "no harness.sqlite yet");
  for (const version of [harnessSchema - 1, harnessSchema]) {
    at(version);
    assert.deepEqual(await check(), { code: 0, stderr: "" }, `harness.sqlite at ${version}`);
  }
  at(harnessSchema + 1);
  assert.deepEqual(await check(), {
    code: 1,
    stderr: `install: harness.sqlite is at schema version ${harnessSchema + 1}, newer than the ${harnessSchema} harness.sqlite migrations this checkout applies, so its control plane would refuse to start. Install from a newer checkout, or deploy one with nexus deploy\n`,
  });
});

test("control installs wire probeKeyFile on control.json and probe.json; worker installs wire it once probe-key exists", () => {
  const controlWritten = files(run(["--admit", "Ramtins-MacBook-Pro"]));
  assert.equal(parseConfig(JSON.stringify(value(controlWritten, paths.control))).probeKeyFile, paths.controlProbeKey);
  assert.equal(parseProbeConfig(JSON.stringify(value(controlWritten, paths.probe))).probeKeyFile, paths.probeKey);

  const workerBeforeJoin = files(run(["--node", "rj-firebat"], { gitKey: false, probeKey: false }, nodeTailnet));
  assert.equal(parseProbeConfig(JSON.stringify(value(workerBeforeJoin, paths.probe))).probeKeyFile, undefined);

  const workerAfterJoin = files(run(["--node", "rj-firebat"], { gitKey: false, probeKey: true }, nodeTailnet));
  assert.equal(parseProbeConfig(JSON.stringify(value(workerAfterJoin, paths.probe))).probeKeyFile, paths.probeKey);

  // Kept releases older than probeKeyFile must not receive the unknown key on a rerun without --upgrade.
  const keptOldControl = files(run(["--admit", "Ramtins-MacBook-Pro"], { gitKey: false, probeKeySupported: { control: false, probe: false } }));
  assert.equal("probeKeyFile" in value(keptOldControl, paths.control), false);
  assert.equal("probeKeyFile" in value(keptOldControl, paths.probe), false);

  // Mixed-release control machine (probe new, control old) must not enforce probeKeyFile on probe before control can send it.
  const mixedControlOld = files(run(["--admit", "Ramtins-MacBook-Pro"], { gitKey: false, probeKeySupported: { control: false, probe: true } }));
  assert.equal("probeKeyFile" in value(mixedControlOld, paths.control), false);
  assert.equal("probeKeyFile" in value(mixedControlOld, paths.probe), false);

  const keptOldWorker = files(run(["--node", "rj-firebat"], { gitKey: false, probeKey: true, probeKeySupported: { control: false, probe: false } }, nodeTailnet));
  assert.equal("probeKeyFile" in value(keptOldWorker, paths.probe), false);
});

test("install rewrites probe config and reruns the probe installer when join writes a new probe key", async () => {
  const ran: string[] = [];
  const { flags } = parseFlags(["install", "--node", "rj-firebat", "--join", "tok123", "--non-interactive"]);
  const code = await install(flags, ["--node", "rj-firebat", "--join", "tok123", "--non-interactive"], {
    async run(program, args) { ran.push([program, ...args].join(" ")); return 0; },
    async join() { ran.push("join"); return true; },
    async forget() {},
    async credentials() {},
    async left() {},
  });
  assert.equal(code, 0);
  const joinIndex = ran.indexOf("join");
  assert.ok(joinIndex >= 0);
  const afterJoin = ran.slice(joinIndex + 1);
  assert.ok(afterJoin.some((line) => line.includes("setup.ts write")), `expected config rewrite after join, got ${afterJoin.join("; ")}`);
  assert.ok(afterJoin.some((line) => line.endsWith("deploy/install-probe.sh")), `expected probe installer rerun after join, got ${afterJoin.join("; ")}`);
});
