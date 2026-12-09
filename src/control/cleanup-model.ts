/**
 * What a node could delete: the templates and images garbage() picks that no pylon on the node boots from. Pure, so the
 * cleanup pass and its check before each batch read one rule. Releases are the deployer's, which releaseKeeps decides,
 * and bundles nothing names go by bundleDrops.
 */
import { isBundleId, isImageId, isTemplateId, type ArtifactId, type BundleId, type ImageId, type NodeName, type PylonId, type TemplateId } from "../foundation/ids.ts";
import { garbage, templateMaxAgeMs, type TemplateRecord } from "./templates.ts";

/** What the registry knows of a node when the pass looks at it. */
export interface NodeFacts {
  /** The images and templates its last observation lists, or null while it is offline. */
  held: readonly ArtifactId[] | null;
  templates: readonly TemplateRecord[];
  current: ImageId | null;
  previous: ImageId | null;
  /** The image of the latest image build or rollout, which a rollout copies to the nodes before it becomes current. */
  operated: ImageId | null;
  /**
   * What the node's pylons boot from: the image of each its observation lists, whose disk is an overlay on it, and the
   * image and first boot's template of each pylon of an open thread it does not list yet, such as a start's.
   */
  boots: readonly { pylon: PylonId; image: ImageId; template: TemplateId | null }[];
}

/** A pylon on the node that boots from the artifact, as a start that picked up a template does until it boots. */
function bootedBy(facts: NodeFacts, id: ArtifactId): string | null {
  const boot = facts.boots.find((b) => b.image === id || b.template === id);
  return boot === undefined ? null : `pylon ${boot.pylon} boots from it`;
}

/**
 * Images and templates garbage() picks, keeping the previous image a rollback rolls out again, less the image of the
 * latest build or rollout and any a pylon on the node boots from. None while the node is offline or no image is current.
 * Templates come before images, so an image goes after its templates.
 */
export function cleanupCandidates(node: NodeName, facts: NodeFacts, now: number): (TemplateId | ImageId)[] {
  if (facts.held === null || facts.current === null) return [];
  const artifacts = garbage(facts.held, facts.templates, { imageBuildNode: node, current: facts.current, previous: facts.previous }, now)
    .filter((id) => id !== facts.operated && bootedBy(facts, id) === null);
  return [...artifacts.filter(isTemplateId), ...artifacts.filter(isImageId)];
}

/**
 * Why a candidate stays, read again just before its batch goes to the probe: a pylon boots from it, or garbage() would
 * keep it now. One the node no longer lists is judged as if it did, since an observation can lag a copy that brought it
 * back. Null when it is still a candidate.
 */
export function artifactKept(node: NodeName, facts: NodeFacts, id: ImageId | TemplateId, now: number): string | null {
  const booted = bootedBy(facts, id);
  if (booted !== null) return booted;
  const held = facts.held === null || facts.held.includes(id) ? facts.held : [...facts.held, id];
  if (cleanupCandidates(node, { ...facts, held }, now).includes(id)) return null;
  if (id === facts.current) return "it is the current image";
  if (id === facts.previous) return "it is the previous image, which a rollback rolls out again";
  if (id === facts.operated) return "the latest image build or rollout is of it";
  const record = facts.templates.find((t) => t.id === id);
  if (record?.state === "building") return "a template build runs on it";
  if (record?.state === "ready" && now - record.builtAt < templateMaxAgeMs) return "it is under 72 hours old";
  if (record?.state === "ready") return "it is its project's newest ready template";
  return isImageId(id) ? "a template or a template build on the node needs it" : "Nexus keeps it now";
}

/**
 * What keeps a node's bundles. `named`: the bundles the pylons of threads not deleted name, on any node, since a moved
 * pylon copies its bundle from a node that holds it. `current`: each person's current bundle.
 */
interface BundleFacts { named: ReadonlySet<BundleId>; current: ReadonlySet<BundleId> }

/**
 * The bundles a node holds that nothing keeps, which the pass drops: nothing is lost, because a start puts its owner's
 * current bundle again.
 */
export const bundleDrops = (held: readonly ArtifactId[], facts: BundleFacts): BundleId[] =>
  held.filter((id): id is BundleId => isBundleId(id) && !facts.named.has(id) && !facts.current.has(id));

export function bytesText(bytes: number): string {
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = -1;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return unit < 0 ? `${bytes} bytes` : `${value.toFixed(1)} ${units[unit]}`;
}
