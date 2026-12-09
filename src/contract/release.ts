/** It imports only route.ts at run time, so a browser can bundle it. */
import type { z } from "zod";
import type { ImageId, JobId, NodeName, TailnetNodeId } from "../foundation/ids.ts";
import type { DrainReply, ReleaseView } from "../protocol/deploy.ts";
import type { ImageManifest } from "../protocol/images.ts";
import type { deploySchema, drainSchema, imageSchema, releasesSchema, reportSchema, rolloutSchema } from "./release-parse.ts";
import { route } from "./route.ts";

/**
 * An image's manifest and `release`, the full commit of the control plane release whose recipe built it. Null when that is
 * unknown, as for a build from a dev checkout or an image recorded through POST /v1/images.
 */
export type RecordedImage = ImageManifest & { release: string | null };

/** One node's part of an image operation. */
export interface ImageStep {
  node: NodeName;
  /**
   * done: the node's observation lists the image. skipped: the node was offline when the rollout began, so the control
   * plane sends it the image once it is back online, as an ImageFetch.
   */
  state: "pending" | "running" | "done" | "failed" | "skipped";
  /** The job last sent for this step, saved before it is sent, so a restarted control plane asks the probe about it. */
  job: { id: JobId; notAfter: string } | null;
  /** Why it failed or was skipped, or "recorded already" for a build that needed no job. */
  reason: string | null;
}

export type Outcome = { state: "running" } | { state: "done"; finishedAt: number } | { state: "failed"; finishedAt: number; reason: string };

/**
 * A build has one step, on the image build node, and keeps the release whose recipe it sent, which a control plane
 * deployed while it runs must not record in its place. A rollout has one step per registry node.
 */
export type ImageOperation = ({ kind: "build"; release: string | null } | { kind: "rollout" }) & {
  /** `img-` and 12 hex as `nexus image build` makes it. POST /v1/images takes `img-` and 1 to 40 lowercase letters or digits. */
  image: ImageId;
  /** The caller's stable tailnet node ID. */
  requestedBy: TailnetNodeId;
  /** Unix milliseconds. */
  requestedAt: number;
  steps: readonly ImageStep[];
} & Outcome;

/** The current image's copy to one online node that lacks it, which the image worker sends outside a rollout. */
export interface ImageFetch {
  node: NodeName;
  image: ImageId;
  /**
   * waiting: no job runs (before the first send, in the backoff after a failure, or while no other online node holds the
   * image). running: a fetch-artifact job was accepted. failed: maxImageFetches jobs in a row failed, or the probe
   * refused the job as invalid, so none is sent again until a rollout begins or the node goes offline and comes back.
   */
  state: "waiting" | "running" | "failed";
  /** The job last sent, saved before it is sent, so a restarted control plane asks the probe about it. */
  job: { id: JobId; notAfter: string } | null;
  /** Failed jobs in a row. */
  failures: number;
  /** Unix ms of the last failure, which the backoff counts from, or null. */
  failedAt: number | null;
  /** The last failure's reason, or why no job can be sent now, or null. */
  reason: string | null;
}

/** A recorded image, and the registry nodes whose last observation lists it, online or not. */
export type ImageEntry = RecordedImage & { nodes: NodeName[] };
/**
 * `previous` is the image current before the last rollout, which rollback makes current again. `images` are newest
 * build first, and `operation` is the running operation, or the last one. `fetches` are the copies of the current image
 * the control plane sends outside a rollout, one per online node that lacks it.
 */
export interface ImagesView { current: ImageId | null; previous: ImageId | null; images: ImageEntry[]; operation: ImageOperation | null; fetches: ImageFetch[] }

/** How long a deploy has to report every service healthy: `nexus deploy --wait` waits so long, and a landing then rolls back. */
export const deployWaitMs = 30 * 60_000;

export interface ImagesCurrent { current: ImageEntry | null; previous: ImageEntry | null }

export const releaseRoutes = {
  release: route<ReleaseView>()("GET", "/v1/release"),
  deploy: route<ReleaseView, z.input<typeof deploySchema>>()("PUT", "/v1/release"),
  deployerRelease: route<ReleaseView>()("GET", "/v1/deployer/release"),
  report: route<{ ok: true }, z.input<typeof reportSchema>>()("POST", "/v1/deployer/report"),
  /** `delete` names the releases the deployer may delete. */
  releases: route<{ delete: string[] }, z.input<typeof releasesSchema>>()("POST", "/v1/deployer/releases"),
  drain: route<DrainReply, z.input<typeof drainSchema>>()("POST", "/v1/deployer/drain"),
} as const;

export const imageRoutes = {
  list: route<ImagesView>()("GET", "/v1/images"),
  record: route<ImageManifest, z.input<typeof imageSchema>>()("POST", "/v1/images"),
  current: route<ImagesCurrent>()("GET", "/v1/images/current"),
  build: route<ImageOperation>()("POST", "/v1/images/build"),
  rollout: route<ImageOperation, z.input<typeof rolloutSchema>>()("POST", "/v1/images/rollout"),
  rollback: route<ImageOperation>()("POST", "/v1/images/rollback"),
} as const;
