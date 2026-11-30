/**
 * The cleanup pass: for each node, what it could delete (cleanup-model.ts), asked as one question once that set holds
 * an item the node's last question did not, so neither the same set nor a smaller one is asked again, whether the
 * person kept it or not, and at most once a day unless a filesystem of the node is low (cleanupDue). Once the person answers Delete, the node's probe deletes the images and templates, which this
 * pass sends it, and the node's deployer the releases, which it asks for when it next reports them (`releases`). Each
 * item is read again before its delete, and one now in use stays, with why, in the answered question. A setup bundle
 * nothing keeps is dropped without a question (bundleDrops), and one the probe refuses or a failed drop is sent again
 * on the next pass.
 */
import { isBundleId, type BundleId, type NodeName, type Person, type PortableArtifactId } from "../ids.ts";
import type { ProbeClient } from "../protocol/client.ts";
import { maxDrops, type ArtifactUsage, type DeleteOutcome } from "../protocol/cleanup.ts";
import { releaseKeeps, type ReleaseInventory } from "../deploy/release-cleanup.ts";
import { singleFlight } from "../single-flight.ts";
import { lowDisk } from "../disk-space.ts";
import type { Registry } from "./registry.ts";
import type { CleanupQuestion } from "./questions.ts";
import type { People } from "./people.ts";
import { artifactKept, bundleDrops, bytesText, cleanupCandidates, cleanupDue, cleanupQuestion, grew, itemKey, undeleted, type CleanupItem, type NodeFacts } from "./cleanup-model.ts";
import { isOpenStatus } from "./reconcile.ts";

type CleanupRegistry = Pick<Registry, "questions" | "images" | "nodes" | "projects" | "threads" | "releases" | "placement">;

export const cleanupEveryMs = 60_000;

export function cleanupPass({ registry, probes, people, setups, log, now = Date.now }: {
  registry: CleanupRegistry; probes: ReadonlyMap<NodeName, Pick<ProbeClient, "artifactUsage" | "dropArtifacts" | "putBundle">>;
  people: People;
  setups: { stored(person: Person): Promise<{ bundle: { id: BundleId } | null }>; frozen(person: Person): Promise<{ bundle: { id: BundleId; sha256: string; archive: Buffer } | null }> }; log: (message: string) => void; now?: () => number;
}) {
  function factsOf(node: NodeName): NodeFacts {
    const record = registry.nodes.node(node);
    return {
      held: record?.state === "online" ? record.observation?.artifacts ?? null : null,
      templates: registry.projects.projects({ removed: true }).flatMap((p) => registry.images.templates(p.id)).filter((t) => (t.state === "ready" ? t.builtOn : t.on) === node),
      current: registry.images.currentImage(),
      previous: registry.images.previousImage(),
      operated: registry.images.imageOperation()?.image ?? null,
      boots: registry.threads.pylonsWithThreadsOn(node).flatMap(({ pylon, thread }) => {
        const listed = record?.observation?.pylons.some((p) => p.pylonId === pylon.pylonId) ?? false;
        const starting = !listed && isOpenStatus(thread.status);
        if (!listed && !starting) return [];
        return [{ pylon: pylon.pylonId, image: pylon.boot.image, template: starting && pylon.firstBoot.kind === "template" ? pylon.firstBoot.template : null }];
      }),
      releases: registry.releases.releaseInventory(node),
    };
  }

  async function usageOn(node: NodeName): Promise<ArtifactUsage> {
    const probe = probes.get(node);
    return probe === undefined ? { artifacts: [] } : probe.artifactUsage();
  }

  async function ask(node: NodeName) {
    const facts = factsOf(node);
    // An offline node's images and templates are unknown, and a question without them would be asked again with them.
    if (facts.held === null) return;
    const asked = registry.questions.nodeQuestions(node);
    const low = registry.nodes.node(node)?.capacity?.disks?.some(lowDisk) ?? false;
    if (!cleanupDue(asked, low, now())) return;
    const deleting = new Set(asked.flatMap((q) => undeleted(q).map(itemKey)));
    const candidates = cleanupCandidates(node, facts, now()).filter((c) => !deleting.has(itemKey(c)));
    if (!grew(candidates, asked)) return;
    const usage = candidates.some((c) => c.kind !== "release") ? await usageOn(node) : { artifacts: [] };
    // An artifact the probe does not size is outside its artifact directory, such as a Docker image a node configures.
    const items = candidates.flatMap((c): CleanupItem[] => {
      const bytes = c.kind === "release" ? facts.releases!.releases.find((r) => r.name === c.name)!.bytes : usage.artifacts.find((a) => a.id === c.id)?.bytes;
      return bytes === undefined ? [] : [{ ...c, bytes }];
    });
    if (!grew(items, asked)) return;
    const question = registry.questions.askQuestion(cleanupQuestion(node, items, now()));
    log(`${node}: asked ${question.id}, whether to delete ${items.length} items that take ${bytesText(items.reduce((sum, i) => sum + i.bytes, 0))}`);
  }

  /**
   * Sends the probe the images and templates the person agreed to delete that nothing uses now, a batch at a time, each
   * checked again just before its batch, and records what each delete did. One the node no longer lists goes too, so
   * the probe reports it gone and removes what a delete a crash cut short left of it.
   */
  async function deleteArtifacts(node: NodeName, q: CleanupQuestion) {
    const probe = probes.get(node);
    if (probe === undefined) return;
    const ids = undeleted(q).flatMap((i) => i.kind === "release" ? [] : [i.id]);
    for (let at = 0; at < ids.length; at += maxDrops) {
      const facts = factsOf(node);
      if (facts.held === null) return;
      const settled: Record<string, DeleteOutcome> = {};
      const drop: PortableArtifactId[] = [];
      for (const id of ids.slice(at, at + maxDrops)) {
        const kept = artifactKept(node, facts, id, now());
        if (kept !== null) settled[id] = { state: "skipped", reason: kept };
        else drop.push(id);
      }
      if (Object.keys(settled).length > 0) registry.questions.recordCleanup(q.id, settled);
      if (drop.length === 0) continue;
      const { outcomes } = await probe.dropArtifacts(drop);
      registry.questions.recordCleanup(q.id, outcomes);
      log(`${node}: ${q.id}: ${drop.map((id) => `${id} ${outcomes[id]?.state ?? "unreported"}`).join(", ")}`);
    }
  }

  const persons = (): Person[] => people.shared ? [...people.roles.keys()] : [];
  const currentBundles = async () => new Set((await Promise.all(persons().map(async (p) => (await setups.stored(p)).bundle?.id))).filter((id) => id !== undefined));
  const namedBundles = () => new Set<BundleId>(registry.nodes.nodes().flatMap(({ name }) => registry.threads.pylonsWithStatusOn(name)
    .flatMap(({ pylon, status }) => status === "deleted" || pylon.boot.ownerSetup?.bundle === undefined ? [] : [pylon.boot.ownerSetup.bundle.id])));
  /** By node, the bundles a drop may have removed, from before its request until a put back or until none is current. */
  const unsure = new Map<NodeName, Set<BundleId>>();
  const heldOn = (node: NodeName) => {
    const record = registry.nodes.node(node);
    return record?.state === "online" ? record.observation?.artifacts ?? null : null;
  };

  /**
   * Drops the node's bundles that nothing keeps, a batch at a time. Before each batch the people's current bundles are
   * read first, and everything else in the same turn as the batch is sent, so a start that reserves its node after that
   * read is seen. A sync during the drop may make a dropped bundle current again, and a start of it may have put it
   * meanwhile, so each bundle a drop may have removed is put back, on this pass or a later one, while it is current.
   */
  async function dropBundles(node: NodeName) {
    const probe = probes.get(node);
    if (probe === undefined || !people.shared) return;
    await putBack(node, probe);
    const listed = heldOn(node)?.filter(isBundleId) ?? [];
    for (let at = 0; at < listed.length; at += maxDrops) {
      const current = await currentBundles();
      if (heldOn(node) === null) return;
      const drop = bundleDrops(listed.slice(at, at + maxDrops), { named: namedBundles(), current, starting: registry.placement.reserved(node).length > 0 });
      if (drop.length === 0) continue;
      const dropping = unsure.get(node) ?? new Set<BundleId>();
      unsure.set(node, dropping);
      for (const id of drop) dropping.add(id);
      const { outcomes } = await probe.dropArtifacts(drop);
      for (const id of drop) if (outcomes[id]?.state !== "deleted") dropping.delete(id);
      const told = drop.flatMap((id) => {
        const outcome = outcomes[id];
        if (outcome?.state === "gone") return [];
        return [`${id} ${outcome === undefined ? "unreported" : outcome.state === "skipped" ? `skipped: ${outcome.reason}` : "deleted"}`];
      });
      if (told.length > 0) log(`${node}: bundles nothing names: ${told.join(", ")}`);
      await putBack(node, probe);
    }
  }

  /** Puts back each bundle a drop may have removed from the node that is someone's current bundle, and forgets the rest. */
  async function putBack(node: NodeName, probe: Pick<ProbeClient, "putBundle">) {
    const dropped = unsure.get(node);
    if (dropped === undefined || dropped.size === 0) return;
    for (const person of persons()) {
      const { bundle } = await setups.frozen(person);
      if (bundle === null || !dropped.has(bundle.id)) continue;
      await probe.putBundle({ id: bundle.id, sha256: bundle.sha256, bytes: bundle.archive.length, builtAt: new Date(now()).toISOString() }, bundle.archive);
      dropped.delete(bundle.id);
      log(`${node}: put back bundle ${bundle.id} of ${person}, which a sync made current while it was dropped`);
    }
    const current = await currentBundles();
    for (const id of dropped) if (!current.has(id)) dropped.delete(id);
  }

  async function pass() {
    for (const { name } of registry.nodes.nodes()) {
      try {
        for (const q of registry.questions.nodeQuestions(name)) await deleteArtifacts(name, q);
        await ask(name);
      } catch (err) {
        log(`${name}: cleanup: ${(err as Error).message}`);
      }
      try {
        await dropBundles(name);
      } catch (err) {
        log(`${name}: dropping bundles nothing names: ${(err as Error).message}`);
      }
    }
  }
  const passes = singleFlight(pass);

  return {
    poll: passes.rerun,
    close: passes.settled,
    /**
     * The node's deployer reports the releases it holds, and what its last deletes did. Stores the releases, records
     * each delete's outcome, and answers the releases the person agreed to delete that nothing keeps now. One gone from
     * the node since is gone, and one a link or a process now keeps is skipped, with why.
     */
    releases(node: NodeName, inventory: ReleaseInventory, outcomes: Readonly<Record<string, DeleteOutcome>> = {}): string[] {
      registry.releases.saveReleaseInventory(node, inventory);
      const keeps = releaseKeeps(inventory);
      const wanted = new Set<string>();
      for (const q of registry.questions.nodeQuestions(node)) {
        const settled: Record<string, DeleteOutcome> = {};
        for (const item of undeleted(q)) {
          if (item.kind !== "release") continue;
          const kept = keeps.get(item.name);
          const reported = outcomes[item.name];
          if (reported !== undefined) settled[itemKey(item)] = reported;
          else if (!inventory.releases.some((r) => r.name === item.name)) settled[itemKey(item)] = { state: "gone" };
          else if (kept !== undefined) settled[itemKey(item)] = { state: "skipped", reason: kept };
          else wanted.add(item.name);
        }
        if (Object.keys(settled).length > 0) registry.questions.recordCleanup(q.id, settled);
      }
      return [...wanted];
    },
  };
}

export type CleanupPass = ReturnType<typeof cleanupPass>;
