/**
 * The cleanup pass: every minute, each online node deletes what nothing needs (cleanup-model.ts), and nobody is asked.
 * The node's probe deletes the images and templates, which this pass sends it a batch at a time, each read again just
 * before its batch, and the node's deployer the releases nothing keeps, which it is told each time it reports them
 * (`releases`). Each delete is recorded with the space it freed (cleanup-store.ts). One that came into use is skipped
 * and logged, and one already gone reports `gone`, so the pass keeps no memory of what it sent: the next one reads the
 * node again. A setup bundle nothing keeps is dropped the same way (bundleDrops), and only logged.
 */
import { isBundleId, isImageId, type BundleId, type ImageId, type NodeName, type Person, type TemplateId } from "../foundation/ids.ts";
import type { ProbeClient } from "../protocol/client.ts";
import { maxDrops, type DeleteOutcome } from "../protocol/cleanup.ts";
import { releaseKeeps } from "../deploy/release-cleanup.ts";
import type { ReleaseInventory } from "../protocol/deploy.ts";
import { singleFlight } from "../util/single-flight.ts";
import type { Registry } from "./registry.ts";
import { solo, type People } from "./people.ts";
import { installPolicy, type InstallPolicy } from "./install-policy.ts";
import { artifactKept, bundleDrops, bytesText, cleanupCandidates, type NodeFacts } from "./cleanup-model.ts";
import type { Deleted } from "./cleanup-store.ts";
import { isOpenStatus } from "./reconcile.ts";

type CleanupRegistry = Pick<Registry, "cleanup" | "images" | "nodes" | "projects" | "threads" | "releases" | "bundles">;

export const cleanupEveryMs = 60_000;

const outcomeText = (outcome: DeleteOutcome | undefined) => outcome === undefined ? "unreported"
  : outcome.state === "deleted" ? `deleted, ${bytesText(outcome.bytes)}` : outcome.state === "gone" ? "gone" : `skipped: ${outcome.reason}`;

export function cleanupPass({ registry, probes, people, policy = installPolicy(people ?? solo), setups, log, now = Date.now }: {
  registry: CleanupRegistry; probes: ReadonlyMap<NodeName, Pick<ProbeClient, "artifactUsage" | "dropArtifacts">>;
  people?: People; policy?: InstallPolicy; setups: { stored(person: Person): Promise<{ bundle: { id: BundleId } | null }> }; log: (message: string) => void; now?: () => number;
}) {
  const heldOn = (node: NodeName) => {
    const record = registry.nodes.node(node);
    return record?.state === "online" ? record.observation?.artifacts ?? null : null;
  };

  function factsOf(node: NodeName): NodeFacts {
    const record = registry.nodes.node(node);
    return {
      held: heldOn(node),
      templates: registry.projects.projects({ removed: true }).flatMap((p) => registry.images.templates(p.id)).filter((t) => (t.state === "ready" ? t.builtOn : t.on) === node),
      current: registry.images.currentImage(),
      previous: registry.images.previousImage(),
      operated: registry.images.imageOperation()?.image ?? null,
      boots: registry.threads.pylonsWithStatusOn(node).flatMap(({ pylon, status }) => {
        const listed = record?.observation?.pylons.some((p) => p.pylonId === pylon.pylonId) ?? false;
        const starting = !listed && isOpenStatus(status);
        if (!listed && !starting) return [];
        return [{ pylon: pylon.pylonId, image: pylon.boot.image, template: starting && pylon.firstBoot.kind === "template" ? pylon.firstBoot.template : null }];
      }),
    };
  }

  /** Each node's skips its last finished pass logged, by item, so one that lasts, as of an image an orphaned pylon boots from, is logged once. */
  const loggedSkips = new Map<NodeName, ReadonlyMap<string, string>>();

  /**
   * Sends the probe the node's images and templates that nothing needs, a batch at a time, each checked again just
   * before its batch, and records what each delete freed. Only what the probe sizes is sent: one outside its artifact
   * directory, such as a Docker image a node configures, is not its to delete, and one it no longer lists is gone.
   */
  async function deleteArtifacts(node: NodeName) {
    const probe = probes.get(node);
    if (probe === undefined) return;
    // An offline node's images and templates are unknown, so it has none.
    const candidates = cleanupCandidates(node, factsOf(node), now());
    if (candidates.length === 0) return;
    const sized = new Set((await probe.artifactUsage()).artifacts.map((a) => a.id));
    const ids = candidates.filter((id) => sized.has(id));
    const skips = new Map<string, string>();
    for (let at = 0; at < ids.length; at += maxDrops) {
      const facts = factsOf(node);
      if (facts.held === null) return;
      const drop: (ImageId | TemplateId)[] = [];
      for (const id of ids.slice(at, at + maxDrops)) {
        const kept = artifactKept(node, facts, id, now());
        if (kept === null) drop.push(id);
        else skips.set(id, kept);
      }
      if (drop.length === 0) continue;
      const { outcomes } = await probe.dropArtifacts(drop);
      const deleted: Deleted[] = [];
      const told: string[] = [];
      for (const id of drop) {
        const outcome = outcomes[id];
        if (outcome?.state === "skipped") skips.set(id, outcome.reason);
        else told.push(`${id} ${outcomeText(outcome)}`);
        if (outcome?.state === "deleted") deleted.push({ kind: isImageId(id) ? "image" : "template", item: id, bytes: outcome.bytes });
      }
      registry.cleanup.recordDeletes(node, now(), deleted);
      if (told.length > 0) log(`${node}: cleanup: ${told.join(", ")}`);
    }
    const before = loggedSkips.get(node);
    const fresh = [...skips].filter(([id, why]) => before?.get(id) !== why);
    if (fresh.length > 0) log(`${node}: cleanup kept ${fresh.map(([id, why]) => `${id}: ${why}`).join("; ")}`);
    loggedSkips.set(node, skips);
  }

  const currentBundles = async (persons: Iterable<Person>) => new Set((await Promise.all([...persons].map(async (p) => (await setups.stored(p)).bundle?.id))).filter((id) => id !== undefined));
  /** The people's current bundles, read once a pass for every node and batch, or null outside a pass. */
  let current: Promise<ReadonlySet<BundleId>> | null = null;
  const namedBundles = () => new Set<BundleId>(registry.nodes.nodes().flatMap(({ name }) => registry.threads.pylonsWithStatusOn(name)
    .flatMap(({ pylon, status }) => status === "deleted" || pylon.boot.ownerSetup?.bundle === undefined ? [] : [pylon.boot.ownerSetup.bundle.id])));

  /**
   * Drops the node's bundles that nothing keeps, a batch at a time. Each batch is chosen and sent under the node's
   * bundle gate, so no start puts a bundle while a drop reads named bundles or runs, and a start that put one holds the
   * gate until its pylon names it. A node whose gate a start holds or waits for is tried again next pass. The people's
   * current bundles are read once a pass, as the first batch to need them asks: a bundle a start put is kept by its
   * pylon naming it, which each batch reads afresh, so current ones only spare a later start the upload.
   */
  async function dropBundles(node: NodeName) {
    const probe = probes.get(node);
    if (probe === undefined) return;
    const listed = heldOn(node)?.filter(isBundleId) ?? [];
    for (let at = 0; at < listed.length; at += maxDrops) {
      const release = registry.bundles.drop(node);
      if (release === null) return;
      try {
        current ??= currentBundles(policy.bundleOwners());
        const kept = await current;
        if (heldOn(node) === null) return;
        const drop = bundleDrops(listed.slice(at, at + maxDrops), { named: namedBundles(), current: kept });
        if (drop.length === 0) continue;
        const { outcomes } = await probe.dropArtifacts(drop);
        const told = drop.flatMap((id) => {
          const outcome = outcomes[id];
          if (outcome?.state === "gone") return [];
          return [`${id} ${outcome === undefined ? "unreported" : outcome.state === "skipped" ? `skipped: ${outcome.reason}` : "deleted"}`];
        });
        if (told.length > 0) log(`${node}: bundles nothing names: ${told.join(", ")}`);
      } finally {
        release();
      }
    }
  }

  /** One node's cleanup. Each step catches its own failure, so a node's error ends neither its next step nor another node's. */
  async function passOn(name: NodeName) {
    try {
      await deleteArtifacts(name);
    } catch (err) {
      log(`${name}: cleanup: ${(err as Error).message}`);
    }
    try {
      await dropBundles(name);
    } catch (err) {
      log(`${name}: dropping bundles nothing names: ${(err as Error).message}`);
    }
  }

  /** Every node at once, so a slow probe holds up only its own node's cleanup. */
  async function pass() {
    current = null;
    try {
      await Promise.allSettled(registry.nodes.nodes().map(({ name }) => passOn(name)));
    } finally {
      current = null;
    }
  }
  const passes = singleFlight(pass);

  return {
    poll: passes.rerun,
    close: passes.settled,
    /**
     * The node's deployer reports the releases it holds, and what its last deletes did. Stores the releases, records
     * each delete, and answers the releases nothing keeps (releaseKeeps), which the deployer checks again before each
     * delete.
     */
    releases(node: NodeName, inventory: ReleaseInventory, outcomes: Readonly<Record<string, DeleteOutcome>> = {}): string[] {
      registry.releases.saveReleaseInventory(node, inventory);
      const reported = Object.entries(outcomes);
      registry.cleanup.recordDeletes(node, now(), reported.flatMap(([name, o]) => o.state === "deleted" ? [{ kind: "release" as const, item: name, bytes: o.bytes }] : []));
      if (reported.length > 0) log(`${node}: cleanup: ${reported.map(([name, o]) => `release ${name} ${outcomeText(o)}`).join(", ")}`);
      const keeps = releaseKeeps(inventory);
      return inventory.releases.flatMap((r) => keeps.has(r.name) ? [] : [r.name]);
    },
  };
}

export type CleanupPass = ReturnType<typeof cleanupPass>;
