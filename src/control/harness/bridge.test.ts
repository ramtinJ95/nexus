import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { newProbeKey, writeProbeKeyFile } from "../../node-base/probe-key.ts";
import type { NodeName, PylonId, TailnetNodeId } from "../../foundation/ids.ts";
import { nodeSecrets } from "../../probe/config.ts";
import { startProbe } from "../../probe/server.ts";
import { processStream } from "../../backends/process-stream.ts";
import { tempDir } from "../../test-support/kit.ts";
import type { VmBackend } from "../../backends/backend.ts";
import type { BridgeTarget } from "./bridge.ts";

const bridgePath = fileURLToPath(new URL("./bridge.ts", import.meta.url));
const node = "test-node" as NodeName;
const controlPlane = "nCONTROL" as TailnetNodeId;
const probeNodeId = "nPROBE" as TailnetNodeId;
const pylonId = "pylon-bridge-key" as PylonId;

async function startFakeTailscaled(t: import("node:test").TestContext, socketPath: string, answerNodeId: TailnetNodeId) {
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/localapi/v0/whois")) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ Node: { StableID: answerNodeId } }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
}

function runBridge(target: BridgeTarget, stdinText: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bridgePath, JSON.stringify(target), pylonId, "serve", "--token", "deadbeef"], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdinText);
  });
}

test("bridge.ts reads probeKeyFile by path to authenticate against a keyed probe and fails without or with a world-readable key", async (t) => {
  const dir = await tempDir("nexus-bridge-key-", t);
  const tailscaled = join(dir, "tailscaled.sock");
  await startFakeTailscaled(t, tailscaled, probeNodeId);

  const probeKey = newProbeKey();
  const keyFile = join(dir, "control-probe-key");
  await writeProbeKeyFile(keyFile, probeKey);

  const backend = {
    storage: dir,
    gitSsh: false,
    eventJournal: null,
    artifacts: { list: async () => [], has: async () => false, manifest: async () => null, export: async () => { throw new Error("unused"); }, import: async () => {}, drop: async () => {}, bytes: async () => null },
    list: async () => [{ pylonId, vm: "running" as const, holds: { cpus: 1, memoryGiB: 1, diskGiB: 1 } }],
    state: async (id: PylonId) => id === pylonId ? "running" as const : "absent" as const,
    ensureRunning: async () => {},
    ensurePaused: async () => {},
    ensureDeleted: async () => {},
    buildTemplate: async () => {},
    buildImage: async () => {},
    updateSecret: async () => [],
    processes: async () => [],
    guest: () => ({
      exec: async () => ({ exitCode: 0, output: "" }),
      stream: async (_argv: readonly string[], log: (text: string) => void) => processStream("cat", [], log),
      previewOrigin: async () => null,
    }),
  } as unknown as VmBackend;

  const probe = await startProbe({
    node,
    host: "127.0.0.1",
    port: 0,
    auth: { controlPlane, controlPlaneKey: probeKey, peers: [] },
    whois: async () => controlPlane,
    backend,
    secrets: nodeSecrets({ value: () => undefined, names: () => [] }),
  });
  t.after(() => probe.close());

  const baseTarget: BridgeTarget = { node, host: "127.0.0.1", port: probe.port, nodeId: probeNodeId, tailscaled };

  // Without probeKeyFile, probe refuses the bridge's stream upgrade with 403.
  const withoutKey = await runBridge(baseTarget, "ping");
  assert.equal(withoutKey.code, 1);
  assert.match(withoutKey.stderr, /refused this caller/);

  // With probeKeyFile, bridge reads the key file and streams cleanly.
  const withKey = await runBridge({ ...baseTarget, probeKeyFile: keyFile }, "hello-through-keyed-bridge");
  assert.equal(withKey.code, 0, withKey.stderr);
  assert.equal(withKey.stdout, "hello-through-keyed-bridge");

  // With a world-readable key file, bridge refuses before connecting.
  const leaky = join(dir, "leaky-key");
  await writeFile(leaky, `${probeKey}\n`, { mode: 0o644 });
  await chmod(leaky, 0o644);
  const refused = await runBridge({ ...baseTarget, probeKeyFile: leaky }, "ping");
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /chmod o-rwx/);
});
