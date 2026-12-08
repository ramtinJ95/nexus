/**
 * The Docker test double's host bridge, standing in for the pylon VM's (src/pylon-vm/host-bridge.ts) so a test
 * can run the in-pylon `nexus` CLI end to end. Docker Desktop proxies every container's connection to the host,
 * so a caller cannot be told apart by its address. Each container instead gets an unguessable token in the path
 * of its NEXUS_API, kept in a label so a probe restart loses nothing, and the probe names the pylon from the
 * running container that carries the token.
 */
import { randomBytes } from "node:crypto";
import { docker, label, labelFilters } from "./docker-cli.ts";
import { listenHostBridge, type HostBridge } from "../host-bridge.ts";
import type { PylonId } from "../foundation/ids.ts";
import { bridgeRequestPath } from "../../images/pylon/nexus-contract.ts";

/** `docker run` arguments for a new container: its token, its NEXUS_API, and the host name NEXUS_API uses. */
export function dockerBridgeRunArgs(port: number): string[] {
  const token = randomBytes(16).toString("hex");
  return [
    "--label", `${label.bridgeToken}=${token}`,
    "--env", `NEXUS_API=http://host.docker.internal:${port}/${token}`,
    "--add-host", "host.docker.internal:host-gateway",
  ];
}

/**
 * Listens on `port` for the containers created with dockerBridgeRunArgs(port). Docker Desktop reaches the Mac's
 * loopback as host.docker.internal. On Linux that name is the bridge gateway, which loopback does not answer, so
 * the listener takes every address there and the token is all that guards it. `labels` scopes the lookup as
 * DockerBackendOptions.labels does.
 */
export function dockerHostBridge(port: number, labels: Readonly<Record<string, string>> = {}): HostBridge {
  const scope = labelFilters(labels);
  return listenHostBridge({ host: process.platform === "darwin" ? "127.0.0.1" : "0.0.0.0", port }, async (req) => {
    const [, token, path] = /^\/([0-9a-f]{32})(\/.*)$/.exec(req.url ?? "") ?? [];
    if (token === undefined || path !== bridgeRequestPath) return null;
    const stdout = await docker(["ps", "--filter", `label=${label.bridgeToken}=${token}`, ...scope, "--format", `{{.Label "${label.pylon}"}}`]);
    const pylons = stdout.split("\n").filter((line) => line !== "");
    return pylons.length === 1 ? pylons[0] as PylonId : null;
  });
}
