/**
 * Probe contract, observations. Facts only. The control plane turns them into records.
 *
 * The wire encoding (newline-delimited JSON events on GET /v1/observe) is private to this module. Callers see the
 * domain types below. The control plane reads through `parseProbeEvent`, and the probe writes through `encodeProbeEvent`.
 */
import { z } from "zod";
import { harnessIdSchema } from "./agent-kinds.ts";
import { harnesses, type HarnessId } from "./harnesses.ts";
import { asSent, parse, parseJson, unchecked } from "../foundation/parse.ts";
import type { ArtifactId, CheckpointId, ImageId, LiveHash, NodeName, PylonId } from "../foundation/ids.ts";
import { pylonIdField, pylonIdSchema, sha256 } from "./fields.ts";
import { jobStatusSchema, type JobStatus } from "./jobs.ts";
import { eventIdPattern, maxEventMessageLength, maxSessionLength, sessionKinds } from "../../images/pylon/nexus-contract.ts";

export const pylonEventSchema = z.strictObject({
  kind: z.enum(sessionKinds),
  at: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  session: z.string().min(1).max(maxSessionLength).optional(),
  message: z.string().max(maxEventMessageLength).optional(),
  id: z.string().regex(eventIdPattern).optional(),
  /** On a turn's start, the SHA-256 of its prompt without Claude's paste tags. An image from before sends none. */
  promptSha256: sha256.optional(),
});
export type PylonEvent = z.infer<typeof pylonEventSchema>;
export interface ReportedEvent { sequence: number; pylon: PylonId; event: PylonEvent; time: number }

export interface NodeObservation {
  events: readonly ReportedEvent[];
  node: NodeName;
  observedAt: string;
  /** A new value after every probe restart. It tells the control plane that in-memory job results are gone. */
  probeBootId: string;
  capacity: NodeCapacity;
  /**
   * On pylon-vm, its checkpoints are those of the stopped pylons in `pylons`, taken from the same list. A pylon that
   * stops while the snapshot is read shows as stopped, with its checkpoint, in the next one.
   */
  artifacts: readonly ArtifactId[];
  /**
   * Running jobs, plus results from the last 10 minutes. Read before `pylons`, so `pylons` shows the result of
   * every job listed here as finished. The planner relies on that: a job event can arrive before the snapshot
   * that shows its result, and planning against the older snapshot would send the job again.
   */
  jobs: readonly JobStatus[];
  /** A pylon absent from this list does not exist on the node. A listed pylon the registry does not know is an orphan: shown, never deleted. */
  pylons: readonly PylonObservation[];
  /**
   * The https ports the probe's gateway routes, each to a pylon's service. A paused pylon keeps its routes. The
   * control plane gives none of these ports to another preview, whether or not the registry holds it.
   */
  previewRoutes: readonly PreviewRouteFact[];
  /** What the node can give a pylon: the names of the secrets in its secret file, and whether it has a git SSH key. */
  grants: { secrets: readonly string[]; gitSsh: boolean };
  /**
   * True from a probe whose backend can give a pylon KVM of its own: pylon-vm, on a host whose KVM module lets guests
   * nest. Only such a node takes a pylon whose boot asks for nested virtualization, such as a verify pylon.
   */
  nestedVirtualization?: true;
  /**
   * True from a probe that starts a Claude session with a first prompt longer than its command line takes, by a file the
   * session is told to read (probe/guest/sessions.ts), and sends a message too long to type the same way. An older probe
   * refuses either.
   */
  longPrompts?: true;
  /**
   * True from a probe that boots a grant marked `owner` with the pylon's own value only, never its secret file's. An
   * older probe would fall back to the file, so a shared install starts no pylon on its node.
   */
  ownerGrants?: true;
  /**
   * True from a probe that accepts `initialSession` on a `spawn` job and kicks off the prompted Claude launch as soon as
   * the VM is running, overlapping it with snapshot publication and the control plane's follow-up `open-session` command.
   */
  initialLaunch?: true;
  /**
   * True from a probe whose prompted launch continues a transcript put in the pylon before it, when its `open-session`
   * says the history is imported. An older probe would take that transcript for a prompt already sent and start nothing.
   */
  importedHistory?: true;
  /** The heldSecrets this probe takes from the control plane. */
  heldSecrets: readonly string[];
}

/**
 * What a node has, and what its pylons reserve of it. A VM that is up holds its CPUs and memory, and every pylon holds
 * its disk size until it is deleted, so a paused pylon counts toward `committedDiskGiB` only. `disks`: each filesystem
 * Nexus writes to, absent from a probe older than the field.
 */
export interface NodeCapacity { cpus: number; committedCpus: number; memoryGiB: number; committedMemoryGiB: number; diskFreeGiB: number; committedDiskGiB: number; disks?: readonly DiskFact[] }
/** A filesystem, once, with the paths Nexus writes to on it. `pylons`: it holds the pylons' disks and their overlays. */
export interface DiskFact { paths: readonly string[]; totalGiB: number; freeGiB: number; pylons?: true }

export interface PreviewRouteFact { httpsPort: number; pylonId: PylonId; service: string }

/**
 * `wakeAfterBoot` on a stopped or broken pylon: the node's last shutdown or reboot found it running and paused it, or
 * began to, and no spawn or delete of it has succeeded since. The control plane takes it as new activity, so the
 * pylon wakes as if the node had never gone down.
 */
export type PylonObservation =
  | { pylonId: PylonId; phase: "booting" | "stopping" | "deleting" }
  /**
   * `sessions`: what the wake brings back, as the pause recorded it. Null when the pause recorded nothing, such as with
   * no Herdr Core running, or the pylon stopped without a pause. The wake then
   * relaunches what an earlier record holds, which only the checkpoint knows.
   */
  | { pylonId: PylonId; phase: "stopped"; checkpoint: CheckpointId | null; sessions: readonly PausedSession[] | null; wakeAfterBoot?: true }
  /**
   * The backend reports it interrupted or failed. `logTail`: the last lines of its controller's log, within
   * logTailBounds, with what looks like a secret redacted on the node. Empty when the backend keeps no such log.
   */
  | { pylonId: PylonId; phase: "broken"; detail: string; cause: BrokenCause | "unknown"; logTail: string; wakeAfterBoot?: true }
  | ({ pylonId: PylonId; phase: "running" } & RunningFacts);

/**
 * How much of a controller's log a broken pylon's or a failed job's `logTail` carries. The node reads at most this,
 * and the control plane records at most this.
 */
export const logTailBounds = { lines: 60, chars: 8_192 } as const;

/**
 * Why a pylon is broken. `setup`: its VM runs with a setup that failed on this boot, and it has no completed checkpoint.
 * Only the running disk holds the failure, and a pause removes the VM, so the next boot runs setup again.
 * `saved-setup`: its VM booted from a disk that already held a failed setup, or has a completed checkpoint a pause
 * would save the failure onto, so every boot of that disk would fail the same way. `services`: its VM runs, but a
 * declared service did not start. `controller`: the VM stopped outside a completed pause, and its disk is its last
 * checkpoint.
 */
export const brokenCauses = ["setup", "saved-setup", "services", "controller"] as const;
export type BrokenCause = typeof brokenCauses[number];
/** `unknown`: a backend that cannot tell why, or a cause this control plane does not know, from a probe newer than it. */
const reportedCauses: readonly unknown[] = [...brokenCauses, "unknown"];

export interface RunningFacts {
  liveHash: LiveHash | null; // null until the probe has applied a LiveSpec since its own start or its last withdrawn preview route
  bootedAt: string;
  bootedFrom: { image: ImageId; checkpoint: CheckpointId | null };
  services: readonly ServiceFact[] | null; // null when the supervisor could not be read
  /** TCP ports the guest listens on that a preview can reach, whether or not one does. Null when they could not be read. */
  listening: readonly ListeningFact[] | null;
  /** Listed once the probe has published the preview and warmed its URL. */
  previews: readonly { service: string; httpsPort: number }[];
  sessions: readonly SessionFact[] | null; // null when the core could not be read. No core running is an empty list
  git: GitFacts | null; // null until the first poll, or when the checkout is missing
  declaredOutputs: readonly DeclaredOutput[];
  /** The terminals viewing the pylon's Herdr Core, such as `nexus attach` or Core's picker, counted as human presence. */
  attachedClients: number;
  /** Set while the pylon's guest gives no answer to its guest commands. Absent while it answers, and from a probe that predates it. */
  notAnswering?: GuestNotAnswering;
}
/** Since when the guest's last guest commands, `timeouts` of them in a row and at least 3, got no answer. */
export interface GuestNotAnswering { since: string; timeouts: number }

/**
 * Maximum lengths of a preview's title and description. The pylon API refuses anything longer (or containing C0/C1
 * control characters), and the control plane strips control characters and cuts longer text read from an observation so
 * a verbose services file never costs a pylon its observation.
 */
export const maxPreviewTitleLength = 80;
export const maxPreviewDescriptionLength = 240;
/** C0, DEL and C1 control characters, refused in preview text on input and stripped from observations. */
export const previewControlChars = /[\u0000-\u001f\u007f-\u009f]/;
const stripPreviewControls = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "");

/**
 * `unrouted` says why a preview's port has no route into the pylon while it has none, such as a pylon VM relay port
 * that something else holds (src/pylon-vm/relay.ts). `title` and `description` come from the service's declaration or
 * a linked port's title. A probe or controller from before any of these sends none.
 */
export interface ServiceFact { name: string; state: "starting" | "ready" | "failed" | "stopped"; port: number; declared: boolean; wantsPreview: boolean; unrouted?: string; title?: string; description?: string }
export interface ListeningFact { port: number }
/**
 * A Core terminal's status. `unknown` is a terminal whose program has reported none, which every plain shell is. The
 * probe reads Core's `done` as `idle`, so it no longer reports `done`, which a control plane may still hold from an
 * older probe.
 */
export type TerminalStatus = "working" | "idle" | "blocked" | "done" | "unknown";
/**
 * A session in a running pylon. `id` names it: the address of its Herdr Core terminal, or for a session the last wake
 * left in no terminal the address it was recorded at (sessions.ts). `failed` is one the last wake did not bring back,
 * which the next wake tries again: `message` says why, and `terminal` is the terminal it left behind, such as a
 * Claude whose launch stalled, or null. `status` is Core's for the terminal, unknown with none: a control plane older
 * than session states stores one for every session. It cannot store a session in no terminal, so the control plane is
 * upgraded before the probes (deploy/README.md).
 */
export type SessionFact =
  | {
    id: string; state: "running"; terminal: string; harness: HarnessId; harnessSessionId: string | null; status: TerminalStatus;
    /**
     * The session's title: its terminal's `nexus.title` label, or for a terminal opened by hand its name or its
     * harness's label. A probe from before titles were reported sends none.
     */
    title?: string;
  }
  | { id: string; state: "failed"; terminal: string | null; harness: HarnessId; harnessSessionId: string | null; status: TerminalStatus; title: string; message: string };
/** What tells sessions apart. `title` is null where it is not known, as from a probe before titles were reported. */
export interface SessionIdentity { harness: HarnessId; harnessSessionId: string | null; title: string | null }
const pausedSessionSchema = z.strictObject({
  id: z.string(), terminal: z.string().nullable(), harness: harnessIdSchema, harnessSessionId: z.string().nullable(), title: z.string(),
});
/** A session a stopped pylon's wake brings back, under the `id` it had while the pylon ran. */
export type PausedSession = z.infer<typeof pausedSessionSchema>;
/**
 * What a backend keeps beside a checkpoint: the pylon VM's sidecar file, a Docker checkpoint's sessions label. A probe
 * of contract 1 kept a session's terminal as `herdrPane`, which a node still holds beside a checkpoint from before, so
 * that name reads as `terminal`.
 */
export const pausedSessionsSchema = z.array(z.preprocess(
  (v) => typeof v === "object" && v !== null && "herdrPane" in v && !("terminal" in v) ? (({ herdrPane, ...rest }) => ({ ...rest, terminal: herdrPane }))(v) : v,
  pausedSessionSchema,
)).readonly();
export interface GitFacts { head: string; branch: string | null; dirty: boolean; branches: readonly { name: string; head: string; pushedAs: string | null }[] }
/** How long the probe reuses a pylon's git read, so a snapshot holds the branches pushed that long before it was taken. */
export const gitPollMs = 60_000;
export type DeclaredOutput =
  | { id: string; kind: "file"; path: string; title: string | null; sha256: string }
  /** base is HEAD's commit, or the empty tree's ID while the repository has no commit. The diff applies to base. */
  | { id: string; kind: "diff"; base: string; sha256: string; title: string | null };

export type ProbeEvent =
  | { type: "session-event"; report: ReportedEvent }
  | { type: "snapshot"; observation: NodeObservation } // on connect, then every 60 s as anti-entropy
  | { type: "pylon"; pylon: PylonObservation }
  | { type: "job"; status: JobStatus }
  /** A preview was requested. A paused pylon keeps its previews, so its browser gets a self-refreshing "waking" page while the control plane decides. */
  | { type: "preview-hit"; pylonId: PylonId; service: string; at: string; login: string | null };

/** The secrets whose values the control plane holds and hands to every probe, which no node's secret file may set. */
export const heldSecrets: readonly string[] = [...new Set(Object.values(harnesses).flatMap((kind) => kind.signIn?.held ? kind.signIn.grants.map((grant) => grant.name) : []))];

/**
 * The probe-to-control contract this probe speaks, sent with every snapshot. The control plane refuses a snapshot below
 * `minProbeContract`, and reads every field from one at or above it as sent. A probe that starts sending something the
 * control plane will rely on raises `probeContract`. Once every probe runs it, `minProbeContract` follows, and the code
 * that read older probes goes. Contract 2 names a session's terminal `terminal`, where 1 named it `herdrPane`, so it
 * raised both at once. Contract 3 takes `send-worker`, `send-worker-outcome` and `interrupt-worker`, which 2 took under
 * Claude's name, so it raised both at once too.
 */
export const probeContract = 3;
export const minProbeContract = 3;

/** A snapshot from a probe below `minProbeContract`, which this control plane would read wrong. */
export class OlderProbe extends Error {}

/** One line of the observe stream, newline included. */
export function encodeProbeEvent(event: ProbeEvent): string {
  return JSON.stringify(event.type === "snapshot" ? { ...event, contract: probeContract } : event) + "\n";
}

const reportedEventSchema = z.strictObject({
  sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  pylon: pylonIdSchema.pipe(z.custom<PylonId>()),
  event: pylonEventSchema,
  time: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
}) satisfies z.ZodType<ReportedEvent>;

const pylonSchema = z.discriminatedUnion("phase", [
  z.looseObject({ pylonId: pylonIdField, phase: z.enum(["booting", "stopping", "deleting"]) }),
  z.looseObject({
    pylonId: pylonIdField, phase: z.literal("stopped"), checkpoint: unchecked<CheckpointId | null>(), sessions: unchecked<readonly PausedSession[] | null>(),
    wakeAfterBoot: unchecked<true>(),
  }),
  z.looseObject({ pylonId: pylonIdField, phase: z.literal("broken"), detail: unchecked<string>(), cause: unchecked<BrokenCause | "unknown">(), logTail: unchecked<string>(), wakeAfterBoot: unchecked<true>() }),
  z.looseObject({
    pylonId: pylonIdField, phase: z.literal("running"), liveHash: unchecked<LiveHash | null>(), bootedAt: unchecked<string>(),
    bootedFrom: unchecked<RunningFacts["bootedFrom"]>(), services: unchecked<RunningFacts["services"]>(), listening: unchecked<RunningFacts["listening"]>(),
    previews: unchecked<RunningFacts["previews"]>(), sessions: unchecked<RunningFacts["sessions"]>(), git: unchecked<GitFacts | null>(),
    declaredOutputs: unchecked<readonly DeclaredOutput[]>(), attachedClients: unchecked<number>(), notAnswering: unchecked<GuestNotAnswering>().exactOptional(),
  }),
]) satisfies z.ZodType<PylonObservation>;

/** The most reports a snapshot carries, so the probe's journal keeps no more than this. */
export const maxSnapshotEvents = 100;

const observationSchema = z.looseObject({
  node: unchecked<NodeName>(), observedAt: unchecked<string>(), probeBootId: unchecked<string>(),
  events: z.array(reportedEventSchema).max(maxSnapshotEvents),
  capacity: unchecked<NodeCapacity>(),
  artifacts: z.array(unchecked<ArtifactId>()),
  jobs: z.array(jobStatusSchema),
  pylons: z.array(pylonSchema),
  previewRoutes: z.array(unchecked<PreviewRouteFact>()),
  grants: unchecked<NodeObservation["grants"]>(),
  nestedVirtualization: unchecked<true>(),
  longPrompts: unchecked<true>(),
  ownerGrants: unchecked<true>(),
  initialLaunch: unchecked<true>(),
  importedHistory: unchecked<true>(),
  heldSecrets: unchecked<readonly string[]>(),
}) satisfies z.ZodType<NodeObservation>;

const probeEventSchema = z.discriminatedUnion("type", [
  z.looseObject({ type: z.literal("snapshot"), contract: unchecked<unknown>(), observation: unchecked<unknown>() }),
  z.looseObject({ type: z.literal("session-event"), report: reportedEventSchema }),
  z.looseObject({ type: z.literal("pylon"), pylon: pylonSchema }),
  z.looseObject({ type: z.literal("job"), status: jobStatusSchema }),
  z.looseObject({ type: z.literal("preview-hit"), pylonId: pylonIdField, service: unchecked<string>(), at: unchecked<string>(), login: unchecked<string | null>() }),
]);

export function parseProbeEvent(frame: string): ProbeEvent {
  const event = parseJson(asSent(probeEventSchema), frame, "event");
  switch (event.type) {
    case "snapshot": {
      const { contract } = event;
      if (!(typeof contract === "number" && contract >= minProbeContract)) {
        const node = (event.observation as { node?: unknown } | null)?.node;
        throw new OlderProbe(`${typeof node === "string" ? node : "the node"} runs a probe of ${typeof contract === "number" ? `contract ${contract}` : "no contract"}, older than the ${minProbeContract} this control plane reads. Upgrade it with nexus deploy`);
      }
      const observation = parse(asSent(observationSchema), event.observation, "event.observation");
      return { type: "snapshot", observation: { ...observation, pylons: observation.pylons.map(normalizePylon) } };
    }
    case "pylon": return { type: "pylon", pylon: normalizePylon(event.pylon) };
    default: return event;
  }
}

function normalizePylon(p: PylonObservation): PylonObservation {
  if (p.phase === "broken" && !reportedCauses.includes(p.cause)) return { ...p, cause: "unknown" };
  if (p.phase !== "running" || !Array.isArray(p.services)) return p;
  const clean = (value: unknown, max: number): string | undefined => {
    if (typeof value !== "string") return undefined;
    const cleaned = stripPreviewControls(value).slice(0, max);
    return cleaned.length > 0 ? cleaned : undefined;
  };
  let changed = false;
  const services = p.services.map((s) => {
    const title = clean(s.title, maxPreviewTitleLength);
    const description = clean(s.description, maxPreviewDescriptionLength);
    if (title === s.title && description === s.description && !("title" in s && title === undefined) && !("description" in s && description === undefined)) return s;
    changed = true;
    const { title: _t, description: _d, ...rest } = s;
    return { ...rest, ...(title === undefined ? {} : { title }), ...(description === undefined ? {} : { description }) };
  });
  return changed ? { ...p, services } : p;
}
