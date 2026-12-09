/** It imports only route.ts at run time, so a browser can bundle it. */
import type { z } from "zod";
import type { NodeName, PylonId, TailnetNodeId, ThreadId } from "../foundation/ids.ts";
import type { NodeHealth } from "../protocol/client.ts";
import type { NodeCapacity } from "../protocol/observations.ts";
import type { Project } from "./projects.ts";
import type { BackfillPlanRow, UsageBackfill, UsageReport } from "./usage.ts";
import type { checksSeenSchema } from "./reports-parse.ts";
import { queryOf, route, type QueryCodec } from "./route.ts";

export const statuses = ["ok", "warn", "fail"] as const;
export type Status = (typeof statuses)[number];

export type NodeCheckName = "online" | "release" | "disk" | "pylons" | "tailnet-key" | "image";
export type ControlCheckName = "release" | "event-loop" | "backup" | "login" | "antigravity-login" | "github-token" | "certificate" | "archived-disks" | "unreviewed-prs" | "image-pins" | "claude-models" | "harnesses";

/** `text` is one line: what is wrong and what to do, or what was found when nothing is. */
export interface Verdict { status: Status; text: string }
/** A check of a node, or of the control plane where `node` is null. */
export type Check = Verdict & ({ node: NodeName; name: NodeCheckName } | { node: null; name: ControlCheckName });

export interface DoctorReport {
  /** The ISO time the checks ran. */
  at: string;
  /** The worst of the checks' statuses. */
  status: Status;
  checks: readonly Check[];
}
/**
 * A check's status changed, as two passes in a row confirmed it: `at` is the ISO time of the pass that confirmed it,
 * `from` what it was, and `text` what the pass that set `status` found, or "no longer checked". `seenAt` is when the
 * person saw the problem on the Health page, null for one not seen yet, and a problem that got better keeps its
 * predecessor's.
 */
export type HealthChange = Check & { id: number; at: string; from: Status; seenAt: string | null };

/** The health as `GET /v1/checks` serves it. */
export interface HealthView {
  /** When the latest pass ran, or null before this control plane's first. */
  at: string | null;
  /** That pass's checks, the control plane's first and then each node's, which may differ from what two passes confirmed. */
  checks: readonly Check[];
  /** For each check whose confirmed status is warn or fail, the change that made it so, oldest first. */
  problems: readonly HealthChange[];
  /** How many of those have no `seenAt`. */
  unseen: number;
}

/** One series of a node's health. A pylon's are keyed by the pylon and the thread it ran for, null for an orphan. */
export type Series =
  | { kind: "load1" | "load5" | "load15" | "cpus" | "memTotal" | "memAvailable" | "swapTotal" | "swapUsed" | "diskTotal" | "diskFree" }
  | { kind: "temp"; sensor: string }
  | { kind: "pylonCpu" | "pylonResident"; pylon: PylonId; thread: ThreadId | null }
  /** The pylons past `maxPylons` in a range, summed, which only the API serves. */
  | { kind: "otherPylonsCpu" | "otherPylonsResident" };

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

/**
 * How the registry keeps samples. `raw` keeps each sample. Each other tier keeps one bucket per series per `stepMs`,
 * which every sample in it adds to. Every tier holds the newest data, and each drops what is older than `keepMs`. Each
 * range of the node page's picker is served at a tier's own step, 15 min and 1 h raw, 6 h by the minute, 24 h by two
 * minutes, 7 d by 15 minutes and 30 d by the hour, so reading one regroups nothing.
 */
export const tiers = [
  { name: "raw", stepMs: 0, keepMs: 2 * hour },
  { name: "1m", stepMs: minute, keepMs: 7 * hour },
  { name: "2m", stepMs: 2 * minute, keepMs: 25 * hour },
  { name: "15m", stepMs: 15 * minute, keepMs: 8 * day },
  { name: "1h", stepMs: hour, keepMs: 31 * day },
] as const satisfies readonly { name: string; stepMs: number; keepMs: number }[];
export type Tier = typeof tiers[number];
export type TierName = Tier["name"];

/**
 * A series as the API serves it: its points in time order, each the time of its first sample, its bucket's min,
 * average of every sample and max, and `n` the samples in it. `key` is the series' kind, with `:<sensor>` for a
 * temperature and `:<pylon>:<thread>` for a pylon's. `label` is such as "1-minute load", the sensor, or a pylon's
 * thread title, else its ID.
 */
export interface MetricSeries { key: string; series: Series; label: string; t: number[]; min: number[]; avg: number[]; max: number[]; n: number[] }

/**
 * `GET /v1/nodes/<name>/metrics`: the node's series over `from` to `to`, in ms since the epoch. `sampledAt`: the newest
 * sample the points hold, null when none, so a reader that appends later samples counts none twice. `otherPylons`: the
 * pylons, as `<pylon>:<thread>`, summed into the other pylons' series. `tier` is the tier the range is served from,
 * `bucketMs` each point's width, a point starting at a multiple of it, and `series` are by key.
 */
export interface NodeMetrics { node: string; from: number; to: number; tier: TierName; bucketMs: number; sampledAt: number | null; series: MetricSeries[]; otherPylons: string[] }

export interface MemoryAdmission {
  /** The scheduler's ceiling, before rounding; negative means even a zero-sized start lacks headroom. */
  maxMemoryGiB: number;
  availableGiB: number | null;
  untouchedGiB: number | null;
  pendingGiB: number;
  reclaimableGiB: number;
  headroomGiB: number;
  sampledAt: number | null;
}
export interface MemoryShortfall { node: NodeName; missingGiB: number }
export interface PlacementReport {
  at: number;
  nodes: { node: NodeName; admitted: boolean; reason: string | null; memory: MemoryAdmission | null }[];
  best: NodeName | null;
  nearest: MemoryShortfall | null;
}

export interface Tally { pylons: number; cpus: number; memoryGiB: number }
/**
 * The pylons in a node's latest observation, by what they hold. One that is up, in any phase but stopped, or broken by
 * anything but a controller that exited, holds its CPUs and memory, and a paused one, stopped with its thread not
 * archived or deleted, needs them back to wake. A crashed one, broken because its controller exited or failed to boot
 * the VM, holds only its disk, and needs its CPUs and memory back for a retry. An archived one, paused or crashed with
 * its thread archived or deleted, holds only its disk and boots only once the thread is unarchived. An orphaned VM is
 * one the registry has not placed on the node, whose CPUs and memory the control plane does not know.
 */
export interface NodePylons { up: Tally; paused: Tally; archived: Tally; crashed: Tally; orphaned: readonly PylonId[]; stuck: readonly StuckPylon[] }

/**
 * A pylon in no tally because it has been booting, stopping or deleting at least `stuckAfterMs`, with what it holds.
 * `doing` is the phase the node shows it in, since `since`, or `deleting` when the node shows none. A delete counts from
 * `deleteAskedAt`, the thread's delete or its archived disk's, as pylon-vm shows a pylon it deletes in the phase it was in.
 */
export interface StuckPylon {
  pylonId: PylonId; thread: string; doing: "booting" | "stopping" | "deleting"; since: string; deleteAskedAt: string | null; cpus: number; memoryGiB: number;
}

/**
 * A node without its probe's latest observation, which thread detail already reports per pylon. `pylons` sorts the
 * observation's pylons by what they hold, and is null for a node never observed.
 */
export interface NodeSummary {
  name: NodeName;
  tailnetHost: string;
  tailnetNodeId: TailnetNodeId;
  state: "online" | "offline";
  /** As the probe reported it, which the API sends. Null for a node never observed. */
  capacity: NodeCapacity | null;
  observedAt: string | null;
  overcommitted: boolean;
  pylons: NodePylons | null;
}

/** Milliseconds since the epoch. `to` is now by default. */
export interface MetricsQuery { from: number; to?: number | undefined }
const metricsQuery: QueryCodec<MetricsQuery, URLSearchParams> = {
  encode: ({ from, to }) => queryOf([["from", String(from)], ["to", to === undefined ? undefined : String(to)]]),
  decode: (params) => params,
};

/** `since` is today, 7d, 30d, all or a date such as 2026-10-01, and `by` the breakdowns, comma-separated. */
export interface UsageQuery { since?: string | undefined; project?: string | undefined; thread?: string | undefined; by?: string | undefined }
const usageQuery: QueryCodec<UsageQuery, URLSearchParams> = {
  encode: ({ since, project, thread, by }) => queryOf([["since", since], ["project", project], ["thread", thread], ["by", by]]),
  decode: (params) => params,
};

/** The backfill's state, and the archived threads a start would read. */
export interface BackfillView { backfill: UsageBackfill; plan: BackfillPlanRow[] }

/** Auto-placement of this project's default-sized pylon, independent of its pinned default node. */
export interface ProjectPlacement extends PlacementReport {
  project: string;
  defaultNode: string;
  resources: Project["resources"];
}

export const nodeRoutes = {
  list: route<NodeSummary[]>()("GET", "/v1/nodes"),
  placement: route<ProjectPlacement>()("GET", "/v1/placement/{project}"),
  health: route<NodeHealth>()("GET", "/v1/nodes/{node}/health"),
  metrics: route<NodeMetrics>()("GET", "/v1/nodes/{node}/metrics", metricsQuery),
} as const;

export const usageRoutes = {
  report: route<UsageReport>()("GET", "/v1/usage", usageQuery),
  backfill: route<BackfillView>()("GET", "/v1/usage/backfill"),
  startBackfill: route<UsageBackfill>()("POST", "/v1/usage/backfill"),
  stopBackfill: route<UsageBackfill>()("DELETE", "/v1/usage/backfill"),
} as const;

export const doctorRoutes = {
  doctor: route<DoctorReport>()("GET", "/v1/doctor"),
  checks: route<HealthView>()("GET", "/v1/checks"),
  changes: route<HealthChange[]>()("GET", "/v1/checks/changes"),
  seen: route<null, z.input<typeof checksSeenSchema>>()("POST", "/v1/checks/seen"),
} as const;
