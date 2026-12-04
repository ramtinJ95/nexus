/**
 * The node's images, templates and bundles as a cleanup sees them: what each one takes on disk, and deleting the ones the
 * person or the control plane's pass named, unless the node was asked to hold one again after the request arrived.
 */
import type { VmBackend } from "../backends/backend.ts";
import { boundedMap } from "../bounded-map.ts";
import { isImageId, type PortableArtifactId } from "../ids.ts";
import type { ArtifactUsage, DeleteOutcome } from "../protocol/cleanup.ts";

/** How many artifacts one drop request deletes at once. Each delete is mostly a rename and a recursive remove. */
export const dropsAtOnce = 4;

export function artifactCleanup(artifacts: VmBackend["artifacts"], log: (message: string) => void) {
  // An artifact never changes once published, so its size is read once.
  const artifactBytes = new Map<PortableArtifactId, number>();
  // What each cleanup delete freed, so a resent delete whose first reply was lost, as to a timeout, still reports it,
  // and each delete in flight, which a resend that arrives meanwhile waits for.
  const deleted = new Map<PortableArtifactId, number>();
  const deleting = new Map<PortableArtifactId, Promise<DeleteOutcome>>();
  // For each drop request in flight, what a put or a copy from a peer asked this node to hold since the request arrived.
  // The control plane may have given up on such a request, as to a timeout, and put a bundle of it again for a start.
  const heldSince = new Set<Set<PortableArtifactId>>();

  async function sizeOf(id: PortableArtifactId): Promise<number | null> {
    const known = artifactBytes.get(id);
    if (known !== undefined) return known;
    const bytes = await artifacts.bytes(id);
    if (bytes !== null) artifactBytes.set(id, bytes);
    return bytes;
  }

  async function dropOnce(id: PortableArtifactId): Promise<DeleteOutcome> {
    const run = (async (): Promise<DeleteOutcome> => {
      // Read as the delete starts, since another request may have deleted it while this one waited for a turn.
      // Whether the node holds it is whether it lists it, which its observation reported, and what the person was asked about.
      if (!(await artifacts.has(id))) {
        // A delete a crash cut short left what it set aside, which the backend's drop of an absent artifact removes.
        await artifacts.drop(id).catch(() => undefined);
        const freed = deleted.get(id);
        return freed === undefined ? { state: "gone" } : { state: "deleted", bytes: freed };
      }
      const bytes = await sizeOf(id) ?? 0;
      try {
        await artifacts.drop(id);
      } catch (err) {
        return { state: "skipped", reason: (err as Error).message };
      }
      artifactBytes.delete(id);
      deleted.set(id, bytes);
      log(`artifact ${id}: deleted by the person's cleanup, freeing ${bytes} bytes`);
      return { state: "deleted", bytes };
    })();
    deleting.set(id, run);
    try { return await run; } finally { deleting.delete(id); }
  }

  return {
    /** GET /v1/cleanup. */
    async usage(): Promise<ArtifactUsage> {
      const sized = await Promise.all((await artifacts.list()).map(async (id) => ({ id, bytes: await sizeOf(id) })));
      return { artifacts: sized.filter((a): a is { id: PortableArtifactId; bytes: number } => a.bytes !== null) };
    },
    /**
     * POST /v1/cleanup, from the moment the request reaches the probe, before its caller is known or its body read. The
     * control plane may give up on it in either wait. `end` runs once the request is answered or fails.
     */
    arrived() {
      const held = new Set<PortableArtifactId>();
      heldSince.add(held);
      return {
        /**
         * The backend refuses an artifact a pylon, a template or a create still needs, which leaves it skipped with the
         * refusal. One the node was asked to hold after the request arrived is skipped too.
         */
        async drop(ids: readonly PortableArtifactId[]): Promise<Record<string, DeleteOutcome>> {
          const distinct = [...new Set(ids)];
          const outcomes = new Map<PortableArtifactId, DeleteOutcome>();
          // The backend refuses an image while a template over it is held, so every other artifact goes before any image.
          for (const phase of [distinct.filter((id) => !isImageId(id)), distinct.filter(isImageId)]) {
            const done = await boundedMap(phase, dropsAtOnce, (id): Promise<DeleteOutcome> => held.has(id)
              ? Promise.resolve({ state: "skipped", reason: `${id} was put on this node again after the request to delete it arrived` })
              : deleting.get(id) ?? dropOnce(id));
            phase.forEach((id, i) => outcomes.set(id, done[i]!));
          }
          return Object.fromEntries(distinct.map((id) => [id, outcomes.get(id)!]));
        },
        end: () => void heldSince.delete(held),
      };
    },
    /**
     * A bundle put or a copy from a peer asks the node to hold `id`, whether it holds it already or not. No drop request
     * in flight deletes it after this. A delete of it already running ends first, so the caller then reads the node again
     * and imports it if it went, rather than answer for a copy that is about to go.
     */
    async hold(id: PortableArtifactId): Promise<void> {
      for (const held of heldSince) held.add(id);
      await deleting.get(id);
    },
  };
}
