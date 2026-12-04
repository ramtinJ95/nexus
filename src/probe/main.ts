/**
 * The probe entrypoint: `node src/probe/main.ts [config]`, run by deploy/nexus-probe.service. The config
 * path defaults to the node's probe.json.
 *
 * SIGTERM or SIGINT closes the server and aborts running jobs, which the next job converges from. It never
 * stops a pylon: each VM runs under a detached controller in its own session (launch in
 * src/pylon-vm/client.ts), with its own log file for stdio, so nothing the probe does on exit reaches it.
 * Under systemd, KillMode=process keeps the stop signal from reaching the rest of the unit's cgroup.
 * The exception is a shutdown or reboot of the node, which ends every VM with the rest of the system: the probe
 * pauses each running pylon first, and the next boot's probe marks them for a wake (shutdown.ts).
 * A second signal during the close kills the probe at once.
 */
import { join } from "node:path";
import { createDockerBackend } from "../backends/docker-backend.ts";
import { createPylonVmBackend } from "../backends/pylon-vm/pylon-vm-backend.ts";
import { selfDnsName, tailscaleCli, tailscaleStatus } from "../tailscale.ts";
import { localApiWhois } from "../node-base/tailscaled.ts";
import { readControlPlane } from "../deploy/control-plane.ts";
import { readProbeKey } from "../node-base/probe-key.ts";
import { nodeSecrets, probeAuth, readProbeConfig, readSecretsFile, type ProbeConfig } from "./config.ts";
import { startProbe } from "./server.ts";
import { closeProbe } from "./shutdown.ts";
import { configFiles, prefix, releasesDir, stateDirs } from "../node-base/node-layout.ts";

const config = await readProbeConfig(process.argv[2] ?? configFiles.probe);
const control = await readControlPlane();
const controlPlaneKey = config.probeKeyFile === undefined ? undefined : await readProbeKey(config.probeKeyFile);
// One source, so the probe's pre-boot check, the VMs and the control plane's handoffs see the same values.
const secrets = nodeSecrets(await readSecretsFile(config.secretsFile));
// `tailscale serve` as the probe's user needs `tailscale set --operator=nexus`, which deploy/install-probe.sh runs.
const tailscale = tailscaleCli();
// Read from tailscale rather than configured, so a preview URL always names the node the probe runs on.
const previewHost = config.previews === undefined ? {} : { previewHost: selfDnsName(await tailscaleStatus(tailscale)) };
const warmDaemons = process.env.NEXUS_WARM_DAEMONS === undefined ? 1 : Math.max(0, Number.parseInt(process.env.NEXUS_WARM_DAEMONS, 10) || 0);
const standbyVms = process.env.NEXUS_STANDBY_VMS === undefined ? 2 : Math.max(0, Number.parseInt(process.env.NEXUS_STANDBY_VMS, 10) || 0);
function pylonVm({ gitSsh, ...backend }: Extract<ProbeConfig["backend"], { kind: "pylon-vm" }>) {
  return createPylonVmBackend({ ...backend, secrets, warmDaemons, standbyVms, ...previewHost, ...(gitSsh === undefined ? {} : { gitSsh }) });
}
function docker({ artifacts, ...backend }: Extract<ProbeConfig["backend"], { kind: "docker" }>) {
  return createDockerBackend({ ...backend, ...previewHost, ...(artifacts === undefined ? {} : { artifacts }) });
}
const probe = await startProbe({
  node: config.node,
  host: config.listen.host,
  port: config.listen.port,
  auth: probeAuth(config, control, controlPlaneKey),
  whois: localApiWhois(),
  backend: config.backend.kind === "pylon-vm" ? pylonVm(config.backend) : docker(config.backend),
  secrets,
  shutdownFile: config.shutdownFile,
  deployerWakeFile: config.deployerWakeFile,
  ...(config.previews === undefined ? {} : { previews: { ...config.previews, tailscale } }),
  // The probe user's home holds the Docker and Gondolin caches of image builds.
  watched: [...config.backend.artifacts === undefined ? [] : [config.backend.artifacts], stateDirs.probe, stateDirs.control, join(prefix, releasesDir)],
});
console.log(`probe ${config.node} listening on ${config.listen.host}:${probe.port} as boot ${probe.bootId}, ${config.backend.kind} backend, trusting control plane ${control.tailnetNodeId}`);

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    // Exits once closed rather than when the event loop drains: an aborted job can leave a backend CLI
    // call or poll running, and the next start converges from wherever it got to.
    closeProbe(probe, signal).then(() => process.exit(0), (err: unknown) => {
      console.error(err);
      process.exit(1);
    });
  });
}
