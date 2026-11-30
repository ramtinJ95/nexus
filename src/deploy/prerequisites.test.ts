import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { ports } from "../node-base/node-layout.ts";

const root = resolve(import.meta.dirname, "../..");

interface Machine {
  uid: number;
  kernel: string;
  systemd: boolean;
  node: string;
  /** What a node in the units' PATH that does not start prints. */
  nodeRefusal?: string;
  /** The commands in the units' PATH. */
  commands: string[];
  /** The group of /dev/kvm, or missing. */
  kvm: string;
  arch: string;
  manager: "apt" | "dnf" | "other";
  /** What `tailscale status --json` prints, or null when it fails. */
  status: object | null;
  tailscaled: string[];
  controlConfig: boolean;
  memoryKib: number;
  /** What free_space prints for each path the installer fills, its free KiB and its mount point. */
  free: Record<string, string>;
  /** Whether ss is there to say who listens on a port. */
  ss: boolean;
  /** The unit or command listening on each port that is taken. */
  listeners: Partial<Record<number, string>>;
  /** The home of each user that exists. */
  homes: Record<string, string>;
  /** What /opt/nexus holds. */
  prefixEntries: string[];
  /** The roles installed, which deploy/install.sh finds in /opt/nexus/deployer/roles. */
  roles: string[];
  /** What `systemctl is-active` says of each unit, "unknown" for one it does not list. */
  units: Record<string, string>;
  /** Whether systemd runs firewalld. It filters only with firewall-cmd in `commands`. */
  firewalld: boolean;
  /** What firewall-cmd answers, or null when it cannot read the rules. */
  firewall: Firewall | null;
}

/** firewalld's rules: the zone tailscale0 was put in, if any, as it runs and as saved, the default zone, each zone as it runs and as saved, and each service's ports. */
interface Firewall {
  interfaceZone: string | null;
  savedInterfaceZone: string | null;
  defaultZone: string;
  runtime: Record<string, Zone>;
  permanent: Record<string, Zone>;
  services: Record<string, string[]>;
  /** The destination a service is limited to, for the services that have one. */
  destinations?: Record<string, string>;
}

interface Zone { target: string; services: string[]; ports: string[]; protocols?: string[] }

const fedoraServer: Zone = { target: "default", services: ["cockpit", "dhcpv6-client", "ssh"], ports: [] };

/** Fedora Server 44 as installed: tailscale0 in no zone, so the default zone FedoraServer applies to it. */
const fedora: Firewall = {
  interfaceZone: null, savedInterfaceZone: null, defaultZone: "FedoraServer",
  runtime: { FedoraServer: fedoraServer, trusted: { target: "ACCEPT", services: [], ports: [] } },
  permanent: { FedoraServer: fedoraServer, trusted: { target: "ACCEPT", services: [], ports: [] } },
  services: { ssh: ["22/tcp"], cockpit: ["9090/tcp"], "dhcpv6-client": ["546/udp"] },
};

/** firewall-cmd as a function, which bash finds before any command on PATH, answering in firewall-cmd's own format. */
function firewallCmd(f: Firewall | null): string {
  if (f === null) return `firewall-cmd() { echo "Authorization failed." >&2; return 1; }`;
  const listAll = (name: string, z: Zone) => [name, `  target: ${z.target}`, "  icmp-block-inversion: no", "  interfaces: ", "  sources: ",
    `  services: ${z.services.join(" ")}`, `  ports: ${z.ports.join(" ")}`, `  protocols: ${(z.protocols ?? []).join(" ")}`, "  forward: yes", "  masquerade: no",
    "  forward-ports: ", "  source-ports: ", "  icmp-blocks: ", "  rich rules: "].join("\n");
  const zones = (mode: string, zs: Record<string, Zone>) => Object.entries(zs).map(([name, z]) => `"${mode}--zone=${name} --list-all") printf '%b\\n' '${listAll(name, z)}' ;;`);
  const services = Object.entries(f.services).map(([name, ports]) => `"--info-service=${name}"|"--permanent --info-service=${name}") printf '%b\\n' '${name}\n  ports: ${ports.join(" ")}\n  protocols: \n  source-ports: \n  modules: \n  destination: ${f.destinations?.[name] ?? ""}\n  includes: \n  helpers: ' ;;`);
  return `firewall-cmd() {
  case "$*" in
    --get-zone-of-interface=tailscale0) ${f.interfaceZone === null ? "echo no zone; return 2" : `echo ${f.interfaceZone}`} ;;
    "--permanent --get-zone-of-interface=tailscale0") ${f.savedInterfaceZone === null ? "echo no zone; return 2" : `echo ${f.savedInterfaceZone}`} ;;
    --get-default-zone) echo ${f.defaultZone} ;;
    ${[...zones("", f.runtime), ...zones("--permanent ", f.permanent), ...services].join("\n    ")}
    *) echo "firewall-cmd stand-in has no answer for: $*" >&2; return 1 ;;
  esac
}`;
}

const running = {
  BackendState: "Running",
  Self: { ID: "nFirebat1CNTRL", HostName: "firebat", DNSName: "firebat.tail1234.ts.net.", TailscaleIPs: ["100.64.0.2", "fd7a:115c:a1e0::2"] },
  CurrentTailnet: { Name: "person@example.com", MagicDNSSuffix: "tail1234.ts.net", MagicDNSEnabled: true },
  CertDomains: ["firebat.tail1234.ts.net"],
};

const gib = 1024 * 1024;

const complete: Machine = {
  uid: 0, kernel: "Linux", systemd: true, node: "26", arch: "x86_64", manager: "apt", kvm: "kvm",
  commands: ["qemu-system-x86_64", "qemu-img", "tailscale", "git", "npm"],
  status: running, tailscaled: ["TS_PERMIT_CERT_UID=nexus-control"], controlConfig: false,
  memoryKib: 16 * gib, ss: true, free: { "/var/lib/nexus": `${200 * gib} /`, "/opt/nexus": `${200 * gib} /` }, listeners: {}, homes: {}, prefixEntries: [],
  roles: [], units: {}, firewalld: false, firewall: fedora,
};

const fresh: Machine = {
  ...complete,
  uid: 1000, node: "none", kvm: "missing", commands: [], status: null, tailscaled: [],
};

/** Each fact function of deploy/install.sh, answering as `m` does. */
function stubs(m: Machine): string {
  const status = m.status === null ? "return 1" : `cat <<'JSON'\n${JSON.stringify(m.status, null, "\t")}\nJSON`;
  return `
uid() { echo ${m.uid}; }
kernel() { echo ${m.kernel}; }
systemd_booted() { ${m.systemd}; }
node_major() { echo ${m.node}; }
in_service_path() { case " ${m.commands.join(" ")} " in *" $1 "*) return 0 ;; esac; return 1; }
node_refusal() { echo '${m.nodeRefusal ?? ""}'; }
kvm_device() { ${m.kvm !== "missing"}; }
kvm_device_group() { echo ${m.kvm}; }
machine() { echo ${m.arch}; }
package_manager() { echo ${m.manager}; }
tailscale_status() {
${status}
}
tailscaled_environment() { printf '%s\\n' ${m.tailscaled.map((line) => `'${line}'`).join(" ")}; }
control_config_exists() { ${m.controlConfig}; }
memory_kib() { echo ${m.memoryKib}; }
free_space() { case $1 in ${Object.entries(m.free).map(([path, free]) => `'${path}') echo '${free}' ;;`).join(" ")} esac; }
ports_readable() { ${m.ss}; }
port_listener() { case $1 in ${Object.entries(m.listeners).map(([port, unit]) => `${port}) echo '${unit}' ;;`).join(" ")} *) ;; esac; }
user_home() { case $1 in ${Object.entries(m.homes).map(([user, home]) => `${user}) echo '${home}' ;;`).join(" ")} *) ;; esac; }
prefix_entries() { printf '%s\\n' ${m.prefixEntries.map((entry) => `'${entry}'`).join(" ")} | grep . || true; }
installed_roles() { printf '%s\\n' ${m.roles.map((role) => `'${role}'`).join(" ")} | grep . || true; }
unit_state() { case $1 in ${Object.entries(m.units).map(([unit, state]) => `${unit}) echo ${state} ;;`).join(" ")} *) echo unknown ;; esac; }
firewalld_running() { ${m.firewalld}; }
${firewallCmd(m.firewall)}
`;
}

function bash(script: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    execFile("bash", ["-c", script, "install", root], (err, stdout, stderr) => {
      done({ code: err === null ? 0 : (err.code as number), stdout, stderr });
    });
  });
}

/** The misses check_prerequisites records for the machine, each a sentence and its fix. */
async function misses(m: Machine, role: "control" | "node"): Promise<string[]> {
  const run = await bash(`. "$1/deploy/install.sh"; ${stubs(m)} check_prerequisites ${role} 'sudo deploy/install.sh'; printf '%s\\0' "\${misses[@]}"`);
  assert.equal(run.code, 0, run.stderr);
  return run.stdout.split("\0").filter((entry) => entry !== "");
}

test("a complete machine misses nothing, for the control plane and for a node", async () => {
  assert.deepEqual(await misses(complete, "control"), [], "a first control install needs no dotfiles repository");
  assert.deepEqual(await misses({ ...complete, controlConfig: true }, "control"), []);
  assert.deepEqual(await misses({ ...complete, tailscaled: [] }, "node"), []);
});

test("a fresh machine reports every miss at once, each with its fix", async () => {
  const found = await misses(fresh, "control");
  assert.deepEqual(found.map((entry) => entry.split("\n")[0]), [
    "- The installer changes the system, so it runs as root.",
    "- Node 26 or newer must be in /usr/local/bin:/usr/bin, found none.",
    "- git must be in /usr/local/bin:/usr/bin. The deployer fetches each release with it.",
    "- Pylons are QEMU VMs, and qemu-system-x86_64 or qemu-img is not in /usr/local/bin:/usr/bin.",
    "- /dev/kvm is missing, so QEMU cannot run pylons with KVM.",
    "- Tailscale is not installed in /usr/local/bin:/usr/bin. Nexus reaches its nodes and callers over the tailnet.",
    "- tailscaled does not let nexus-control fetch the dashboard's certificate. Restarting tailscaled drops tailnet connections for a moment.",
  ]);
  const fixes = found.join("\n");
  for (const fix of [
    "    sudo deploy/install.sh\n",
    "curl -fsSL https://deb.nodesource.com/setup_26.x | sudo bash - && sudo apt-get install -y nodejs",
    "sudo apt-get install -y git",
    "sudo apt-get install -y qemu-system-x86 qemu-utils",
    "sudo modprobe kvm_intel || sudo modprobe kvm_amd",
    "curl -fsSL https://tailscale.com/install.sh | sh",
    "printf '[Service]\\nEnvironment=TS_PERMIT_CERT_UID=nexus-control\\n' | sudo tee /etc/systemd/system/tailscaled.service.d/nexus-cert.conf >/dev/null",
  ]) assert.ok(fixes.includes(fix), fix);
});

test("a node needs no certificate drop-in", async () => {
  const found = await misses(fresh, "node");
  assert.ok(!found.some((entry) => /nexus-control|dotfiles/.test(entry)), found.join("\n"));
});

test("a machine that is not a systemd Linux is told so, and its memory that cannot be read is a miss, not a stop", async () => {
  const run = await bash(`. "$1/deploy/install.sh"; ${stubs({ ...complete, kernel: "Darwin" })}
memory_kib() { return 1; }
check_prerequisites node 'sudo deploy/install.sh'; printf '%s\\0' "\${misses[@]}"`);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.stdout.split("\0").filter((entry) => entry !== "").map((entry) => entry.split("\n")[0]), [
    "- Nexus runs as systemd services, and this machine is not a Linux booted with systemd.",
    "- Nexus needs at least 8 GiB of memory, and this machine has 0 MiB.",
  ]);
  for (const m of [{ ...complete, systemd: false }, { ...complete, kernel: "Darwin" }]) {
    assert.match((await misses(m, "node")).join("\n"), /^- Nexus runs as systemd services, and this machine is not a Linux booted with systemd\./);
  }
});

test("Node older than 26 is a miss, and the fix fits the package manager", async () => {
  assert.equal((await misses({ ...complete, node: "22", manager: "dnf" }, "node")).join("\n"), "- Node 26 or newer must be in /usr/local/bin:/usr/bin, found 22.\n    Install Node 26 from https://nodejs.org/en/download into /usr/local.", "Fedora's own nodejs owns /usr/bin/node, so Node 26 goes beside it in /usr/local");
  assert.match((await misses({ ...complete, node: "20", manager: "other" }, "node")).join("\n"), /https:\/\/nodejs\.org\/en\/download/);
});

test("a node that is there and does not start is named with what it printed, not as missing", async () => {
  const refusal = "node: error while loading shared libraries: libatomic.so.1: cannot open shared object file: No such file or directory";
  const found = (await misses({ ...complete, node: "none", nodeRefusal: refusal, manager: "dnf", commands: [...complete.commands, "node"] }, "node")).join("\n");
  assert.equal(found, `- The node in /usr/local/bin:/usr/bin does not start: ${refusal}\n    If it names libatomic.so.1, install the library: sudo dnf install -y libatomic. Otherwise install Node 26 again.`);
});

test("pylon images are x86_64, so another architecture is a miss, and either QEMU binary missing is a miss", async () => {
  const arm = { ...complete, arch: "aarch64" };
  assert.deepEqual(await misses(arm, "node"), ["- Pylons run x86_64 images under KVM, and this machine is aarch64.\n    Install on an x86_64 Linux machine."]);
  assert.match((await misses({ ...complete, commands: ["qemu-img", "tailscale"] }, "node")).join("\n"), /qemu-system-x86_64 or qemu-img[^\n]*\n {4}sudo apt-get install -y qemu-system-x86 qemu-utils/);
  const dnf = (await misses({ ...complete, manager: "dnf", commands: ["qemu-system-x86_64", "tailscale"] }, "node")).join("\n");
  assert.match(dnf, /qemu-system-x86_64 or qemu-img[^\n]*\n {4}sudo dnf install -y qemu-system-x86-core qemu-img(\n|$)/, "Fedora's package that holds qemu-system-x86_64 is qemu-system-x86-core");
});

test("/dev/kvm outside the kvm group is a miss of its own", async () => {
  assert.deepEqual(await misses({ ...complete, kvm: "root" }, "node"), [
    "- /dev/kvm does not belong to the kvm group, which the probe's user joins to run QEMU.\n    sudo groupadd --system --force kvm && sudo udevadm trigger --name-match=kvm",
  ]);
});

test("a logged-out tailscale is one miss, and the tailnet's settings are checked only once it runs", async () => {
  for (const status of [null, { ...running, BackendState: "NeedsLogin", CurrentTailnet: null, CertDomains: null }]) {
    assert.deepEqual(await misses({ ...complete, status }, "node"), [
      "- Tailscale is not running and logged in.\n    sudo systemctl enable --now tailscaled && sudo tailscale up",
    ]);
  }
});

test("a tailscale status that fails is not running, whatever it printed", async () => {
  const run = await bash(`. "$1/deploy/install.sh"; ${stubs(complete)}
tailscale_status() { echo '${JSON.stringify(running)}'; return 1; }
check_prerequisites node '' 'sudo deploy/install.sh'; printf '%s\\0' "\${misses[@]}"`);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.stdout.split("\0").filter((entry) => entry !== "").map((entry) => entry.split("\n")[0]), ["- Tailscale is not running and logged in."]);
});

test("MagicDNS and HTTPS certificates turned off are both reported", async () => {
  const status = { ...running, CurrentTailnet: { ...running.CurrentTailnet, MagicDNSEnabled: false }, CertDomains: null };
  assert.deepEqual(await misses({ ...complete, status }, "node"), [
    "- MagicDNS is off. Nodes and preview URLs are named by MagicDNS.\n    Turn on MagicDNS at https://login.tailscale.com/admin/dns",
    "- HTTPS certificates are off. Previews and the dashboard are served over HTTPS.\n    Turn on HTTPS Certificates at https://login.tailscale.com/admin/dns",
  ]);
  assert.equal((await misses({ ...complete, status: { ...running, CertDomains: [] } }, "node")).length, 1);
});

/** A machine some other software got to first, with too little memory and disk, on a tailnet set up wrong, and no Node yet. */
const crowded: Machine = {
  ...complete,
  node: "none", commands: ["qemu-system-x86_64", "qemu-img", "tailscale"],
  memoryKib: 4 * gib, free: { "/var/lib/nexus": `${5 * gib} /`, "/opt/nexus": `${5 * gib} /` },
  listeners: { 7470: "nexus-repository.service" }, homes: { nexus: "/opt/sonatype-work" }, prefixEntries: ["bin", "etc"],
  status: { ...running, CurrentTailnet: { ...running.CurrentTailnet, MagicDNSEnabled: false }, CertDomains: null, Self: { ...running.Self, KeyExpiry: "2027-05-01T00:00:00Z" } },
};

test("a first run without Node lists every miss at once, the tailnet's settings among them", async () => {
  assert.deepEqual((await misses(crowded, "control")).map((entry) => entry.split("\n")[0]), [
    "- Nexus needs at least 8 GiB of memory, and this machine has 4096 MiB.",
    "- Node 26 or newer must be in /usr/local/bin:/usr/bin, found none.",
    "- git must be in /usr/local/bin:/usr/bin. The deployer fetches each release with it.",
    "- Nexus needs at least 20 GiB free on /, which holds /var/lib/nexus, and it has 5 GiB.",
    "- Port 7470 is taken by nexus-repository.service, and Nexus's nexus-control.service listens on it.",
    "- A user nexus exists with home /opt/sonatype-work, so other software made it, and Nexus would run as it.",
    "- /opt/nexus holds files and no releases directory, so other software put them there.",
    "- MagicDNS is off. Nodes and preview URLs are named by MagicDNS.",
    "- HTTPS certificates are off. Previews and the dashboard are served over HTTPS.",
  ]);
  const run = await bash(`. "$1/deploy/install.sh"; ${stubs(crowded)}
node() { echo "node $*" >&2; }
main --admit macbook`);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /^Warnings:\n- This machine's Tailscale key expires at 2027-05-01T00:00:00Z\. Then it leaves the tailnet, and Nexus loses it until someone logs it in again\.\n {4}Turn off key expiry for this machine at https:\/\/login\.tailscale\.com\/admin\/machines\n/);
  assert.match(run.stderr, /\nThis machine is missing 9 prerequisite\(s\)\. Nothing was changed\./, "the key expiry is a warning, not a miss");
  for (const fix of ["sudo apt-get install -y git", "sudo ss -ltnp 'sport = :7470' names the process", "sudo userdel nexus", "sudo mv /opt/nexus /opt/nexus.other"]) assert.ok(run.stderr.includes(fix), fix);
});

test("a key that expires warns, and the install goes on", async () => {
  const run = await bash(`. "$1/deploy/install.sh"; ${stubs({ ...complete, status: { ...running, Self: { ...running.Self, KeyExpiry: "2027-05-01T00:00:00Z" } } })} ${steps}
main --admit macbook`);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stderr, /^Warnings:\n- This machine's Tailscale key expires at 2027-05-01T00:00:00Z\./);
  assert.match(run.stderr, /\nnode \.\/src\/deploy\/setup\.ts install --package-manager apt --admit macbook\n$/);
});

test("npm missing is a miss of its own only once Node 26 is there, since the Node fix brings it", async () => {
  assert.deepEqual((await misses({ ...complete, commands: complete.commands.filter((c) => c !== "npm") }, "node")).map((entry) => entry.split("\n")[0]), ["- npm must be in /usr/local/bin:/usr/bin, since each release is built with npm ci. Node 26 came without it."]);
  assert.ok(!(await misses({ ...complete, node: "none", commands: complete.commands.filter((c) => c !== "npm") }, "node")).some((entry) => entry.includes("npm must")));
});

test("memory a little under 8 GiB, as an 8 GiB machine reports, is enough", async () => {
  assert.deepEqual(await misses({ ...complete, memoryKib: 7_900_000 }, "node"), []);
  assert.equal((await misses({ ...complete, memoryKib: 7 * gib }, "node")).length, 1);
});

test("each filesystem short of 20 GiB is one miss, however many of Nexus's paths it holds", async () => {
  assert.equal((await misses({ ...complete, free: { "/var/lib/nexus": `${19 * gib} /`, "/opt/nexus": `${19 * gib} /` } }, "node")).length, 1);
  assert.deepEqual((await misses({ ...complete, free: { "/var/lib/nexus": `${19 * gib} /var`, "/opt/nexus": `${3 * gib} /` } }, "node")).map((entry) => entry.split("\n")[0]), [
    "- Nexus needs at least 20 GiB free on /var, which holds /var/lib/nexus, and it has 19 GiB.",
    "- Nexus needs at least 20 GiB free on /, which holds /opt/nexus, and it has 3 GiB.",
  ]);
});

test("each of Nexus's ports another process holds is a miss, and Nexus's own units on them are not", async () => {
  const taken = Object.fromEntries(Object.values(ports).map((port) => [port, "caddy"]));
  assert.deepEqual((await misses({ ...complete, listeners: taken }, "control")).map((entry) => entry.match(/^- Port (\d+) is taken by caddy/)?.[1]), Object.values(ports).map(String));
  assert.deepEqual((await misses({ ...complete, listeners: taken }, "node")).map((entry) => entry.match(/^- Port (\d+) is taken by caddy/)?.[1]), [ports.probe, ports.gateway].map(String), "a node runs no control plane, so its ports are free to use");
  const blind = await bash(`. "$1/deploy/install.sh"; ${stubs({ ...complete, ss: false, listeners: taken })} ${steps}
main --check`);
  assert.equal(blind.code, 0, blind.stderr);
  assert.match(blind.stderr, /^Warnings:\n- ss is missing, so ports 7470 7443 7480 7481 were not checked\./, "without ss the ports are a warning, not a silent pass");
  const own = { [ports.control]: "nexus-control.service", [ports.dashboard]: "nexus-control.service", [ports.probe]: "nexus-probe.service", [ports.gateway]: "nexus-probe.service" };
  assert.deepEqual(await misses({ ...complete, listeners: own }, "control"), [], "a rerun on an installed machine");
});

test("Nexus's own users and prefix are no miss, so a rerun passes", async () => {
  assert.deepEqual(await misses({ ...complete, homes: { nexus: "/var/lib/nexus", "nexus-control": "/var/lib/nexus-control" }, prefixEntries: ["current", "deployer", "releases"] }, "control"), []);
  assert.match((await misses({ ...complete, homes: { "nexus-control": "/home/nexus-control" } }, "control")).join("\n"), /^- A user nexus-control exists with home \/home\/nexus-control/);
});

test("the installer stops before changing anything when a prerequisite is missing", async () => {
  const run = await bash(`. "$1/deploy/install.sh"; ${stubs(fresh)}
node() { echo "node $*" >&2; }
bash() { echo "bash $*" >&2; }
main --admit macbook`);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /^This machine is missing 7 prerequisite\(s\)\. Nothing was changed\. Fix each, then rerun:\n- The installer changes the system/);
  assert.match(run.stderr, /\n {4}sudo deploy\/install\.sh --admit macbook\n/);
  assert.doesNotMatch(run.stderr, /^(node|bash) /m);
});

/** Stand-ins for what main runs, each saying on stderr what it ran. */
const steps = `
node() { echo "node \${*//$repo/.}" >&2; }
`;
const ran = (stderr: string) => stderr.trim().split("\n");

test("a complete machine hands every argument to setup.ts install, with the package manager it found", async () => {
  const run = await bash(`. "$1/deploy/install.sh"; ${stubs(complete)} ${steps}
main --admit macbook --dotfiles https://github.com/example/dotfiles.git`);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(ran(run.stderr), ["node ./src/deploy/setup.ts install --package-manager apt --admit macbook --dotfiles https://github.com/example/dotfiles.git"]);
  const node = await bash(`. "$1/deploy/install.sh"; ${stubs({ ...complete, manager: "dnf", tailscaled: [] })} ${steps}
main --node firebat --non-interactive`);
  assert.equal(node.code, 0, node.stderr);
  assert.deepEqual(ran(node.stderr), ["node ./src/deploy/setup.ts install --package-manager dnf --node firebat --non-interactive"], "a node needs no certificate drop-in");
});

test("the prerequisites read the role from the arguments, in either form parseArgs takes", async () => {
  for (const args of ["--dotfiles https://github.com/example/dotfiles.git", "--dotfiles=https://github.com/example/dotfiles.git", "--node=firebat"]) {
    const run = await bash(`. "$1/deploy/install.sh"; ${stubs(complete)} ${steps}
main ${args}`);
    assert.equal(run.code, 0, run.stderr);
  }
  const join = await bash(`. "$1/deploy/install.sh"; ${stubs({ ...complete, tailscaled: [] })} ${steps}
main --join tok3n`);
  assert.equal(join.code, 0, join.stderr);
  assert.deepEqual(ran(join.stderr), ["node ./src/deploy/setup.ts install --package-manager apt --join tok3n"], "a join is a node's, so setup.ts says it needs --node");
  const run = await bash(`. "$1/deploy/install.sh"; ${stubs(complete)} ${steps}
main --admit macbook`);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(ran(run.stderr), ["node ./src/deploy/setup.ts install --package-manager apt --admit macbook"], "a first control install without --dotfiles reaches setup.ts");
});

test("only root on a machine with a control plane mints a join token, from the control plane's release", async (t) => {
  const prefix = await mkdtemp(join(tmpdir(), "nexus-mint-"));
  t.after(() => rm(prefix, { recursive: true, force: true }));
  const mint = (m: Machine, more = "") => bash(`. "$1/deploy/install.sh"; ${stubs(m)} prefix=${prefix}
node() { echo "node \${*//"$prefix"/<prefix>}" >&2; }
main --join-token ${more}`);
  const older = await mint({ ...complete, controlConfig: true });
  assert.notEqual(older.code, 0);
  assert.match(older.stderr, /the control plane here is older than join tokens/);
  await mkdir(join(prefix, "control-current/src/control"), { recursive: true });
  await writeFile(join(prefix, "control-current/src/control/join-token.ts"), "");
  const minted = await mint({ ...complete, controlConfig: true });
  assert.equal(minted.code, 0, minted.stderr);
  assert.equal(minted.stderr.trim(), "node <prefix>/control-current/src/control/join-token.ts /etc/nexus/control.json");
  for (const [m, refusal] of [[{ ...complete, controlConfig: true, uid: 1000 }, /only root on the control plane's machine mints a join token/], [complete, /this machine runs no control plane/]] as const) {
    const refused = await mint(m);
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, refusal);
    assert.doesNotMatch(refused.stderr, /^node /m);
  }
  assert.match((await mint({ ...complete, controlConfig: true }, "--node firebat")).stderr, /--join-token takes no other argument/);
});

test("--rotate hands the kind to setup.ts rotate as root, with no prerequisite check, and refuses anyone else", async () => {
  const run = await bash(`. "$1/deploy/install.sh"; ${stubs(fresh)} uid() { echo 0; } ${steps}
main --rotate github --non-interactive`);
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(ran(run.stderr), ["node ./src/deploy/setup.ts rotate github --non-interactive"], "a machine that misses prerequisites still rotates");
  const user = await bash(`. "$1/deploy/install.sh"; ${stubs(complete)} uid() { echo 1000; } ${steps}
main --rotate claude`);
  assert.notEqual(user.code, 0);
  assert.match(user.stderr, /only root replaces a stored credential: sudo deploy\/install\.sh --rotate claude/);
  const bare = await bash(`. "$1/deploy/install.sh"; ${stubs(complete)} ${steps}
main --rotate`);
  assert.match(bare.stderr, /--rotate names what to replace, claude or github/);
  const late = await bash(`. "$1/deploy/install.sh"; ${stubs(complete)} ${steps}
main --non-interactive --rotate github`);
  assert.notEqual(late.code, 0);
  assert.match(late.stderr, /--rotate comes first: sudo deploy\/install\.sh --rotate claude\|github/);
  assert.doesNotMatch(user.stderr + bare.stderr + late.stderr, /^node /m);
});

test("--check on a fresh machine lists the misses and runs nothing", async () => {
  const run = await bash(`. "$1/deploy/install.sh"; ${stubs(fresh)} ${steps}
installed_check() { echo "installed_check" >&2; }
main --check`);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /^This machine has 7 problem\(s\)\. --check changed nothing\. Fix each, then check again:\n- The installer changes the system/);
  assert.match(run.stderr, /\n {4}sudo deploy\/install\.sh --check\n/);
  assert.doesNotMatch(run.stderr, /^(node|installed_check)/m);
  const ready = await bash(`. "$1/deploy/install.sh"; ${stubs(complete)} ${steps}
main --check`);
  assert.equal(ready.code, 0, ready.stderr);
  assert.equal(ready.stdout, [
    "Every prerequisite holds. Nexus is not installed here yet. --check changed nothing.",
    "Install it for yourself with sudo deploy/install.sh --admit <your Mac's tailnet name>, or as a shared install with sudo deploy/install.sh --person <your tailnet login>=admin --release-branch multiplayer.",
    "",
  ].join("\n"));
  assert.equal(ready.stderr, "");
});

const installed: Machine = {
  ...complete,
  roles: ["control", "probe"],
  homes: { nexus: "/var/lib/nexus", "nexus-control": "/var/lib/nexus-control" }, prefixEntries: ["control-current", "current", "deployer", "releases"],
  listeners: { [ports.control]: "nexus-control.service", [ports.dashboard]: "nexus-control.service", [ports.probe]: "nexus-probe.service", [ports.gateway]: "nexus-probe.service" },
  units: Object.fromEntries(["nexus-control.service", "nexus-probe.service", "nexus-backup.timer", "nexus-deployer.timer", "nexus-deployer.path"].map((unit) => [unit, "active"])),
};

test("--check on an installed machine adds its units and what installed.ts finds, and changes nothing", async () => {
  const healthy = await bash(`. "$1/deploy/install.sh"; ${stubs(installed)} ${steps}
installed_check() { echo "installed_check \${*//$repo/.}" >&2; }
main --check`);
  assert.equal(healthy.code, 0, healthy.stderr);
  assert.equal(healthy.stdout, [
    "Every prerequisite holds, and the installed control probe role(s) run as they should. --check changed nothing.",
    "On a shared install, add a person or change one's role or pylon cap with sudo deploy/install.sh --person <tailnet login>=engineer[:<cap>], and take one out with --remove-person <tailnet login>.",
    "",
  ].join("\n"));
  const units = { ...installed.units, "nexus-control.service": "inactive", "nexus-backup.service": "failed", "nexus-deployer.service": "inactive" };
  const run = await bash(`. "$1/deploy/install.sh"; ${stubs({ ...installed, units })} ${steps}
installed_check() { printf -- '- /opt/nexus/current runs %s, and the desired release is %s.\\n    nexus release says where the deploy stands\\0' "$(printf 'a%.0s' {1..40})" "$(printf 'b%.0s' {1..40})"; printf -- '- /etc/nexus/probe.json: invalid.\\n    Correct it\\0'; }
main --check`);
  assert.equal(run.code, 1);
  assert.deepEqual(run.stderr.split("\n").filter((line) => line.startsWith("- ")), [
    "- nexus-control.service is inactive, and should be running.",
    "- nexus-backup.service failed its last run.",
    `- /opt/nexus/current runs ${"a".repeat(40)}, and the desired release is ${"b".repeat(40)}.`,
    "- /etc/nexus/probe.json: invalid.",
  ]);
  assert.match(run.stderr, /^This machine has 4 problem\(s\)\. --check changed nothing\./);
  assert.match(run.stderr, /\n {4}sudo systemctl start nexus-control\.service, and journalctl -u nexus-control\.service -n 50 says why it stopped\n/);
  assert.doesNotMatch(run.stderr, /^node /m, "--check never reaches setup.ts install");
});

test("--check on an installed node checks the node's units and needs no certificate drop-in", async () => {
  const run = await bash(`. "$1/deploy/install.sh"; ${stubs({ ...installed, roles: ["probe"], tailscaled: [], units: { "nexus-probe.service": "active", "nexus-deployer.timer": "active", "nexus-deployer.path": "active", "nexus-backup.service": "failed" } })} ${steps}
installed_check() { :; }
main --check`);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /the installed probe role\(s\) run as they should/);
});

test("--check runs src/deploy/installed.ts on the prefix and config directory, and says how to see why when it fails", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nexus-check-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "opt/deployer/roles"), { recursive: true });
  await writeFile(join(dir, "opt/deployer/roles/probe"), "");
  await mkdir(join(dir, "etc"));
  const run = await bash(`. "$1/deploy/install.sh"; ${stubs({ ...installed, roles: ["probe"], free: { ...installed.free, [`${dir}/opt`]: `${200 * gib} /` } })} prefix=${dir}/opt etc=${dir}/etc
main --check --node firebat`);
  assert.equal(run.code, 1);
  assert.deepEqual(run.stderr.split("\n").filter((line) => line.startsWith("- ")), [
    `- ${dir}/opt/current is missing, so the probe has no release.`,
    `- ${dir}/etc/control-plane.json is missing. deploy/install.sh writes it, and so does deploy/set-control-plane.sh.`,
    `- ${dir}/etc/deployer.json is missing. deploy/install.sh writes it.`,
  ]);
  const broken = await bash(`. "$1/deploy/install.sh"; ${stubs({ ...installed, node: "none", units: { ...installed.units, "nexus-probe.service": "failed" } })}
installed_check() { echo "node: command not found" >&2; return 127; }
main --check`);
  assert.equal(broken.code, 1);
  assert.deepEqual(broken.stderr.split("\n").filter((line) => line.startsWith("- ")), [
    "- Node 26 or newer must be in /usr/local/bin:/usr/bin, found none.",
    "- nexus-probe.service is failed, and should be running.",
    "- src/deploy/installed.ts could not check the install's links and configs.",
  ], "the misses found before it stay");
  assert.match(broken.stderr, /\n {4}See what it says: sudo node .*\/src\/deploy\/installed\.ts \/opt\/nexus \/etc\/nexus\n$/);
});

test("every listener on a port is named, so a foreign one beside Nexus's own is a miss", async (t) => {
  const proc = await mkdtemp(join(tmpdir(), "nexus-proc-"));
  t.after(() => rm(proc, { recursive: true, force: true }));
  await mkdir(join(proc, "11"));
  await writeFile(join(proc, "11/cgroup"), "0::/system.slice/nexus-control.service\n");
  await mkdir(join(proc, "22"));
  await writeFile(join(proc, "22/comm"), "caddy\n");
  const ss = `ss() { case "$*" in *":${ports.control}"*) printf '%s\\n' 'LISTEN 0 511 100.64.0.2:${ports.control} 0.0.0.0:* users:(("node",pid=11,fd=20))' 'LISTEN 0 511 [::1]:${ports.control} [::]:* users:(("caddy",pid=22,fd=7))' ;; esac; }`;
  const run = await bash(`. "$1/deploy/install.sh"; real=$(declare -f port_listener); ${stubs(complete)} eval "$real"; proc=${proc}; ${ss}
port_listener ${ports.control}; echo --; check_prerequisites control 'sudo deploy/install.sh'; printf '%s\\0' "\${misses[@]}"`);
  assert.equal(run.code, 0, run.stderr);
  const [listed, found] = run.stdout.split("--\n");
  assert.equal(listed, "nexus-control.service\ncaddy\n");
  assert.deepEqual(found!.split("\0").filter((entry) => entry !== "").map((entry) => entry.split("\n")[0]), [`- Port ${ports.control} is taken by caddy, and Nexus's nexus-control.service listens on it.`]);
});

test("a rerun on an installed machine with too little disk or memory warns and goes on, so recovery still works", async () => {
  const low = { ...installed, memoryKib: 4 * gib, free: { "/var/lib/nexus": `${5 * gib} /`, "/opt/nexus": `${5 * gib} /` } };
  assert.deepEqual(await misses(low, "control"), []);
  const run = await bash(`. "$1/deploy/install.sh"; ${stubs(low)} ${steps}
main --upgrade`);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stderr, /^Warnings:\n- Nexus needs at least 8 GiB of memory[^]*\n- Nexus needs at least 20 GiB free on \/[^]*\nnode \.\/src\/deploy\/setup\.ts install --package-manager apt --upgrade\n$/);
});

test("--check without root checks no installed file, since only root can read them", async () => {
  const run = await bash(`. "$1/deploy/install.sh"; ${stubs({ ...installed, uid: 1000 })}
installed_check() { echo installed_check >&2; }
main --check`);
  assert.equal(run.code, 1);
  assert.deepEqual(run.stderr.split("\n").filter((line) => line.startsWith("- ")), ["- The installer changes the system, so it runs as root."]);
});

test("a disk df cannot read is a miss that names the path", async () => {
  const run = await bash(`. "$1/deploy/install.sh"; df() { return 1; }; free_space /nonexistent/nexus`);
  assert.equal(run.stdout, "0 /\n");
});

/** The misses and the warnings check_prerequisites records for the machine. */
async function findings(m: Machine, role: "control" | "node"): Promise<{ misses: string[]; warnings: string[] }> {
  const run = await bash(`. "$1/deploy/install.sh"; ${stubs(m)} check_prerequisites ${role} 'sudo deploy/install.sh --check'; printf '%s\\0' "\${misses[@]}"; printf '\\1\\0'; printf '%s\\0' "\${warnings[@]}"`);
  assert.equal(run.code, 0, run.stderr);
  const [misses = "", warnings = ""] = run.stdout.split("\x01\0");
  const entries = (part: string) => part.split("\0").filter((entry) => entry !== "");
  return { misses: entries(misses), warnings: entries(warnings) };
}

const fedoraMachine: Machine = { ...complete, manager: "dnf", commands: [...complete.commands, "firewall-cmd"], firewalld: true };

test("firewalld that keeps the tailnet from Nexus's ports is a miss, and its fix only adds those ports to the zone tailscale0 gets", async () => {
  const closed = (ports: string) => `- firewalld does not let TCP ${ports} in on tailscale0, as it runs or as saved for the next reload, so other machines on the tailnet are refused there. Adding the ports to tailscale0's zone leaves the zone's other rules as they are.`;
  assert.deepEqual(await findings(fedoraMachine, "control"), { warnings: [], misses: [
    `${closed("7470 7443 7480")}\n` +
    "    sudo firewall-cmd --zone=FedoraServer --add-port=7470/tcp --add-port=7443/tcp --add-port=7480/tcp\n" +
    "    sudo firewall-cmd --permanent --zone=FedoraServer --add-port=7470/tcp --add-port=7443/tcp --add-port=7480/tcp",
  ] });
  assert.deepEqual((await findings(fedoraMachine, "node")).misses, [
    `${closed("7480")}\n` +
    "    sudo firewall-cmd --zone=FedoraServer --add-port=7480/tcp\n" +
    "    sudo firewall-cmd --permanent --zone=FedoraServer --add-port=7480/tcp",
  ], "a node's own preview gateway listens on 127.0.0.1, so only its probe needs the tailnet");
  const internal = { ...fedora, interfaceZone: "internal", savedInterfaceZone: "internal", runtime: { internal: fedoraServer }, permanent: { internal: fedoraServer } };
  assert.deepEqual((await findings({ ...fedoraMachine, firewall: internal }, "node")).misses, [
    `${closed("7480")}\n    sudo firewall-cmd --zone=internal --add-port=7480/tcp\n    sudo firewall-cmd --permanent --zone=internal --add-port=7480/tcp`,
  ], "the zone tailscale0 was put in, not the default");
  const nexus = ["7470/tcp", "7443/tcp", "7480/tcp"];
  const saved = { ...fedora, permanent: { FedoraServer: { ...fedoraServer, ports: nexus } } };
  assert.deepEqual((await findings({ ...fedoraMachine, firewall: saved }, "control")).misses, [
    `${closed("7470 7443 7480")}\n    sudo firewall-cmd --zone=FedoraServer --add-port=7470/tcp --add-port=7443/tcp --add-port=7480/tcp`,
  ], "saved rules that no reload has applied yet leave the ports closed now");
  const now = { ...fedora, runtime: { FedoraServer: { ...fedoraServer, ports: ["7470/tcp", "7480/tcp"] } } };
  assert.deepEqual((await findings({ ...fedoraMachine, firewall: now }, "control")).misses, [
    `${closed("7470 7443 7480")}\n    sudo firewall-cmd --zone=FedoraServer --add-port=7443/tcp\n    sudo firewall-cmd --permanent --zone=FedoraServer --add-port=7470/tcp --add-port=7443/tcp --add-port=7480/tcp`,
  ], "rules only in the running firewall close again on the next reload, and each fix adds only what its rules lack");
  const movedForNow = { ...fedora, interfaceZone: "trusted" };
  assert.deepEqual((await findings({ ...fedoraMachine, firewall: movedForNow }, "node")).misses, [
    `${closed("7480")}\n    sudo firewall-cmd --permanent --zone=FedoraServer --add-port=7480/tcp`,
  ], "tailscale0 put in trusted only as it runs goes back to the default zone on a reload");
  const udp = { ...fedora, runtime: { FedoraServer: { ...fedoraServer, ports: ["7480/udp"] } }, permanent: { FedoraServer: { ...fedoraServer, ports: ["7480/udp"] } } };
  assert.equal((await findings({ ...fedoraMachine, firewall: udp }, "node")).misses.length, 1, "UDP is not TCP");
  const elsewhere = { ...fedora, runtime: { FedoraServer: { ...fedoraServer, services: ["nexus"] } }, permanent: { FedoraServer: { ...fedoraServer, services: ["nexus"] } },
    services: { ...fedora.services, nexus: ["7480/tcp"] }, destinations: { nexus: "ipv4:192.0.2.1" } };
  assert.deepEqual((await findings({ ...fedoraMachine, firewall: elsewhere }, "node")).misses, [
    `${closed("7480")}\n    sudo firewall-cmd --zone=FedoraServer --add-port=7480/tcp\n    sudo firewall-cmd --permanent --zone=FedoraServer --add-port=7480/tcp`,
  ], "a service limited to another destination does not open the tailnet address");
});

test("firewalld that lets the tailnet in to Nexus's ports, by port, range, service or the zone's target, is no miss", async () => {
  const both = (z: Zone) => ({ runtime: { FedoraServer: z }, permanent: { FedoraServer: z } });
  for (const firewall of [
    { ...fedora, ...both({ ...fedoraServer, ports: ["7470/tcp", "7443/tcp", "7480/tcp"] }) },
    { ...fedora, ...both({ ...fedoraServer, ports: ["7400-7499/tcp"] }) },
    { ...fedora, ...both({ ...fedoraServer, services: ["ssh", "nexus"] }), services: { ...fedora.services, nexus: ["7470/tcp", "7443/tcp", "7480-7481/tcp"] } },
    { ...fedora, ...both({ ...fedoraServer, protocols: ["icmp", "tcp"] }) },
    { ...fedora, interfaceZone: "trusted", savedInterfaceZone: "trusted" },
  ]) assert.deepEqual(await findings({ ...fedoraMachine, firewall }, "control"), { misses: [], warnings: [] }, JSON.stringify(firewall));
});

test("firewalld stopped, or no firewall-cmd at all, is no miss", async () => {
  assert.deepEqual(await findings({ ...fedoraMachine, firewalld: false }, "control"), { misses: [], warnings: [] });
  assert.deepEqual(await findings({ ...fedoraMachine, commands: complete.commands }, "control"), { misses: [], warnings: [] });
});

test("without root firewalld's rules are not read, and the ports are a warning that says so, never a pass", async () => {
  const open = { ...fedora, interfaceZone: "trusted", savedInterfaceZone: "trusted" };
  const user = await findings({ ...fedoraMachine, uid: 1000, firewall: open }, "control");
  assert.deepEqual(user.warnings, ["- firewalld runs here, and only root can read its rules, so whether tailscale0 lets in TCP 7470 7443 7480 was not checked.\n    sudo deploy/install.sh --check"]);
  assert.ok(!user.misses.some((entry) => entry.includes("firewalld")), user.misses.join("\n"));
  const run = await bash(`. "$1/deploy/install.sh"; ${stubs({ ...fedoraMachine, uid: 1000 })} ${steps}
main --check`);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /^Warnings:\n- firewalld runs here, and only root can read its rules,/);
  assert.match(run.stderr, /\nThis machine has 1 problem\(s\)\.[^\n]*\n- The installer changes the system, so it runs as root\./);
  const unreadable = await findings({ ...fedoraMachine, firewall: null }, "node");
  assert.deepEqual(unreadable.misses, []);
  assert.match(unreadable.warnings.join("\n"), /^- firewalld runs here, and its rules for tailscale0 could not be read, so TCP 7480 was not checked\./);
});

test("a closed firewall stops a first install and warns on a rerun of an installed machine, which the rerun cannot fix", async () => {
  const first = await bash(`. "$1/deploy/install.sh"; ${stubs(fedoraMachine)} ${steps}
main --admit macbook`);
  assert.equal(first.code, 1);
  assert.match(first.stderr, /^This machine is missing 1 prerequisite\(s\)\. Nothing was changed\. Fix each, then rerun:\n- firewalld does not let TCP 7470 7443 7480 in on tailscale0,/);
  assert.doesNotMatch(first.stderr, /^node /m);
  const rerun = await bash(`. "$1/deploy/install.sh"; ${stubs({ ...fedoraMachine, prefixEntries: ["releases"] })} ${steps}
main --admit macbook`);
  assert.equal(rerun.code, 0, rerun.stderr);
  assert.match(rerun.stderr, /^Warnings:\n- firewalld does not let TCP 7470 7443 7480 in on tailscale0,[^\n]*\n {4}sudo firewall-cmd --zone=FedoraServer --add-port=7470\/tcp/);
  assert.match(rerun.stderr, /\nnode \.\/src\/deploy\/setup\.ts install --package-manager dnf --admit macbook\n$/);
});
