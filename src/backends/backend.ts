/**
 * Probe contract, node side: the VM backend that the probe's job runner (src/probe/run.ts) drives.
 *
 * The backend is an in-process TypeScript interface, not an Amp-style dispatch program. Amp's provider
 * only needs spawn, pause and delete because the orb dials out to Amp for tools, terminals and portals.
 * A Nexus pylon cannot dial out (Gondolin blocks everything but allowed HTTP, TLS and SSH), so the probe
 * carries exec, terminal streams, services and previews itself. Those are long-lived byte streams and
 * per-call results, which a one-process-per-job program with env-var parameters cannot express.
 * pi-sandbox already gives the crash-surviving process boundary a dispatch program would buy: each
 * instance has a detached controller that outlives the probe. The job shape stays Amp's, so an Amp
 * dispatch script can still back the lifecycle half later.
 *
 * The backend speaks its own types. Wire types from src/protocol/ stop at src/probe/run.ts's runJob and runCommand.
 */
import type { Readable } from "node:stream";
import type { CheckpointId, ImageId, NodeName, PortableArtifactId, PylonId, TemplateId } from "../foundation/ids.ts";
import type { BrokenCause, GuestNotAnswering, PausedSession, ServiceFact } from "../protocol/observations.ts";
import type { ByteStream } from "../protocol/streams.ts";
import type { BootInputs, LiveSpec, OverlayFile } from "../protocol/spawn.ts";
import type { HarnessDefinitions } from "../protocol/harnesses.ts";
import type { ServiceDecl, ServiceName } from "../services-file.ts";
import type { ArtifactManifest, HashedManifest, ImageRecipe, TemplateBuildInputs } from "../protocol/images.ts";
import type { ImportOptions } from "../image/artifacts.ts";
import type { HostBridge } from "../host-bridge.ts";
export type { SecretSource } from "../node-base/secrets-env.ts";

/** Appends one line to the pylon's log: the controller log of a pylon VM, the container log under Docker. */
export type PylonLog = (line: string) => Promise<void>;

/**
 * Where a backend keeps whether a disk's sessions are still to be relaunched, and what its last pause recorded. Each
 * backend sets the mark itself, when its storage needs it: before a boot from an existing disk at the latest.
 */
export interface RelaunchMark {
  pending(): Promise<boolean>;
  clear(): Promise<void>;
  lastRecorded(): Promise<readonly PausedSession[] | null>;
}

/**
 * Probe-owned session hooks passed to ensurePaused so the backend only stops and checkpoints the VM while the probe
 * records live sessions or recovers them from an already-stopped disk.
 */
export interface PauseSessions {
  record(guest: Guest, log: PylonLog, mark: RelaunchMark): Promise<readonly PausedSession[] | null>;
  fromStoppedFile?(content: string): readonly PausedSession[];
}

export interface VmBackend {
  /** Boot from `boot.source` unless already running, then apply `live`. Converges from any partial state. */
  ensureRunning(boot: BootInputs, live: LiveSpec, signal: AbortSignal): Promise<void>;
  /**
   * Stop services, close terminals, checkpoint the disk, stop the VM. Already stopped: no-op.
   * When `sessions` is given, records the running guest's sessions before stopping; retry bounds that read to 3 seconds
   * so an unresponsive guest cannot prevent stopping its controller. A disk with a failed setup is never checkpointed:
   * a VM with no checkpoint is removed, and one with a checkpoint is refused.
   */
  ensurePaused(pylonId: PylonId, checkpoint: CheckpointId, signal: AbortSignal, retry?: boolean, sessions?: PauseSessions): Promise<void>;
  /**
   * The backend's durable relaunch mark and pylon log, so the probe's job runner can relaunch sessions after
   * ensureRunning. Optional for backends and test doubles that do not persist sessions across wakes.
   */
  sessionWake?(pylonId: PylonId): { log: PylonLog; mark: RelaunchMark };
  /** Remove the VM, its disk and its logs. Already absent: no-op. */
  ensureDeleted(pylonId: PylonId, signal: AbortSignal): Promise<void>;
  /** Boot the image, clone, preSetup, `.nexus/setup` as user, stop, publish. A setup failure publishes nothing. Published already: no-op. */
  buildTemplate(template: TemplateId, inputs: TemplateBuildInputs, signal: AbortSignal): Promise<void>;
  /** buildImage in src/image/build.ts, into the artifact store under `image`, which must be the recipe's ID. Built already: no-op. */
  buildImage(image: ImageId, recipe: ImageRecipe, node: NodeName, signal: AbortSignal): Promise<void>;
  /** Cheap, with no guest exec. The probe layers guest facts (git, sessions, previews) on top. */
  list(): Promise<readonly BackendPylon[]>;
  /** One pylon's VM state, as list() would report it. Cheaper than list(): it reads only that pylon, and no more than its state. */
  state(pylonId: PylonId): Promise<BackendPylon["vm"] | "absent">;
  /** Rejects with not-running unless the pylon is running. */
  guest(pylonId: PylonId): Guest;
  readonly artifacts: ArtifactStore;
  /**
   * Swap in a secret's current value, as the backend's SecretSource gives it for each pylon, on every running pylon whose
   * boot granted it, or on `only` alone. Best effort per pylon: it returns the pylons it could not reach and why. A
   * pylon booting meanwhile starts with whatever value it was given.
   */
  updateSecret(name: string, only: PylonId | null, signal?: AbortSignal): Promise<readonly { pylonId: PylonId; reason: string }[]>;
  /** Whether the node has a git SSH key, so a pylon can clone over SSH. */
  readonly gitSsh: boolean;
  /** Whether a pylon whose boot asks for nested virtualization gets KVM of its own here. */
  readonly nestedVirtualization: boolean;
  /** The SQLite file the probe journals its pylons' events in. Null: the journal is in memory, and a restart loses it. */
  readonly eventJournal: string | null;
  /** Its end of NEXUS_API, which the in-pylon `nexus` CLI calls. Null: those calls go unanswered. */
  readonly hostBridge: HostBridge | null;
  /** The directory it keeps pylon disks in, whose filesystem's free space the node reports. Null: it keeps none, so health reports `/` and refuses no boot for disk. */
  readonly storage: string | null;
  /** The process each running pylon runs under on the host, or null from a backend that cannot name them. */
  processes(): Promise<readonly { pylonId: PylonId; pid: number }[] | null>;
  /** Optional cleanup hook called when the probe closes (e.g. closing idle pre-warmed controller daemons). */
  close?(): Promise<void> | void;
}

interface BackendPylonBase {
  pylonId: PylonId;
  checkpoint: CheckpointId | null; // the checkpoint the current disk was last written as
  image: ImageId; // the image the disk is an overlay on. Observations report it as bootedFrom.image
  /**
   * What the pylon reserves on its node: CPUs and memory while its VM is up, and its disk for as long as it exists,
   * paused or not. Absent from a backend that reserves nothing, such as Docker's.
   */
  holds?: Pick<BootInputs["resources"], "cpus" | "memoryGiB" | "diskGiB">;
}

export type BackendVm =
  | { vm: "running"; bootedAt: string; notAnswering?: GuestNotAnswering }
  /**
   * `sessions` is what its last pause recorded, which the backend keeps beside the checkpoint because the checkpoint
   * cannot be read while paused. Null when that pause recorded none.
   */
  | { vm: "stopped"; sessions: readonly PausedSession[] | null }
  /** `unknown` when the backend cannot tell why. `logTail` is from a backend that keeps a log of the VM's controller: that log's last lines, as read. */
  | { vm: "broken"; detail: string; cause: BrokenCause | "unknown"; logTail?: string }
  | { vm: "booting" | "stopping" | "deleting" };

export type BackendPylon = BackendPylonBase & BackendVm;

/** Every call runs as `user`. */
export interface Guest {
  exec(argv: readonly string[], opts: { cwd: string; timeoutMs: number }): Promise<{ exitCode: number | null; output: string; truncated: boolean }>;
  /**
   * Optional low-latency direct execution path (e.g. Gondolin's built-in sandboxd RPC as `user` with a bounded sink
   * and timeout watchdog) bypassing GuestProcesses worker/polling overhead for read-only probe fact reads.
   */
  directExec?(argv: readonly string[], opts: { timeoutMs: number }): Promise<{ exitCode: number | null; output: string; truncated: boolean }>;
  /** Starts the process on a raw pipe. Its stream carries stdout only, and its stderr goes to `log`. `signal` aborts a start whose caller has gone. */
  stream(argv: readonly string[], log: (text: string) => void, signal?: AbortSignal): Promise<ByteStream>;
  writeFiles(files: readonly OverlayFile[]): Promise<void>;
  /** `list` starts and stops nothing. */
  services(op: "ensure" | "list" | "restart" | "stop" | "logs", name?: string, lines?: number): Promise<{ services: readonly ServiceFact[]; logs?: string }>;
  /** Start an ad hoc service. Rejects a name .nexus/services.yaml declares. Returns the service's facts. */
  startService(name: ServiceName, decl: ServiceDecl): Promise<readonly ServiceFact[]>;
  /** Supervise a port that is already listening. Returns the service name it was registered under. */
  linkPort(port: number, title?: string): Promise<string>;
  /**
   * Stop previewing a port linkPort linked. A port not linked is left as it is. Returns why it refused, for a port a
   * service's preview owns, or null.
   */
  unlinkPort(port: number): Promise<string | null>;
  /**
   * The origin that the probe's preview gateway forwards to, or why the pylon cannot serve it now, such as when it is
   * paused. It throws only on a fault, such as a status it cannot read.
   */
  previewOrigin(service: string): PreviewOrigin | { unavailable: string };
  /**
   * The harness definitions control.json added that the pylon's boot carried, which its backend keeps from its first
   * spawn on, so a pause or a probe restart still knows them. A guest without it, as a test's, runs the built-ins only.
   */
  harnesses?(): Promise<HarnessDefinitions>;
}

export type PreviewOrigin = `http://127.0.0.1:${number}`;

/**
 * Immutable directories under /var/lib/nexus/artifacts/<id>/ with a manifest, at the same path on every
 * node, because checkpoints and templates are qcow2 overlays whose backing file is the image's rootfs, so a
 * template's backing file resolves after a copy. Gondolin also rebases a disk whose image moved when it boots it
 * (S7). Only images and templates move between nodes (src/image/artifacts.ts). A checkpoint holds the pylon's
 * Claude and pi logins and stays in its pylon's instance on its own node.
 */
export interface ArtifactStore {
  /** The images and templates this node holds. The probe adds its stopped pylons' checkpoints. */
  list(): Promise<readonly PortableArtifactId[]>;
  has(id: PortableArtifactId): Promise<boolean>;
  manifest(id: PortableArtifactId): Promise<ArtifactManifest | null>;
  /** The sparse archive a peer's GET /v1/artifacts/{id} streams, and the manifest whose sha256 it hashes to. */
  export(id: PortableArtifactId): Promise<{ manifest: HashedManifest; stream: Readable }>;
  /** Stage the whole stream in <id>.partial, verify it against manifest.sha256, which it must name, then rename it in. A crash leaves only a .partial, which the next import removes. */
  import(manifest: ArtifactManifest, stream: Readable, signal: AbortSignal, options?: ImportOptions): Promise<void>;
  /** Refuses while a VM, template or checkpoint on this node still depends on it. Checkpoints are not droppable. */
  drop(id: PortableArtifactId): Promise<void>;
  /** The bytes its files take on disk, or null for one this backend holds none of or never drops. */
  bytes(id: PortableArtifactId): Promise<number | null>;
}
