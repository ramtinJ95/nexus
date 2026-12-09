/**
 * Probe contract, probe-to-probe artifact copies. GET /v1/artifacts/{id} answers with the manifest in a header and the
 * archive as the body.
 *
 * The wire encoding is private to this module. The probe answers through `artifactResponse`, and reads through
 * `fetchArtifact`, `sentManifest` and `parseArtifactManifest`. The control plane puts a bundle with `artifactHeaders`.
 *
 * An image's or a template's archive is a sparse tar of a disk, mostly zeros and text, so a fetching probe asks for it
 * zstd-compressed, and a probe that knows zstd sends it so, at level 1, which keeps up with a fast network. A bundle is
 * gzip already and always goes as it is. A probe from before zstd neither asks nor answers with it, and either side of a
 * copy then sends and reads the archive as it was. The sha256 is always of the archive, never of what the wire carried.
 */
import { request, type IncomingHttpHeaders } from "node:http";
import { pipeline, type Readable } from "node:stream";
import { constants as zlibConstants, createZstdCompress, createZstdDecompress } from "node:zlib";
import { z } from "zod";
import { pinsSchema, type ArtifactManifest, type BundleManifest, type HashedManifest, type ImageManifest, type TemplateManifest } from "./images.ts";
import { asSent, named, nonEmpty, parse } from "../foundation/parse.ts";
import { isBundleId, isImageId, isTemplateId, type NodeName, type PortableArtifactId, type ProjectId, type TailnetNodeId } from "../foundation/ids.ts";
import { bundleId, imageId, sha256, templateId } from "./fields.ts";
import { probeError, ProbeHttpError, text, verifyPeer, type Whois } from "./http.ts";
import { probeRoutes } from "./routes.ts";
import { routePath } from "../util/route-path.ts";

const manifestHeader = "x-nexus-manifest";
/** A copy that sends nothing for this long has broken off. tar can be slow to start on a large sparse file. */
const artifactIdleMs = 60_000;

/** The headers ahead of an archive: the probe's answer to GET /v1/artifacts/{id}, and the control plane's PUT /v1/bundles/{bundle}. */
export function artifactHeaders(manifest: HashedManifest): Record<string, string> {
  return { "content-type": "application/octet-stream", [manifestHeader]: Buffer.from(JSON.stringify(manifest)).toString("base64url") };
}

/** Whether an Accept-Encoding header takes zstd: named, or as `*`, with no q of 0. */
function acceptsZstd(header: string | undefined): boolean {
  return (header ?? "").split(",").some((part) => {
    const [coding, ...params] = part.split(";").map((p) => p.trim().toLowerCase());
    const q = params.find((p) => p.startsWith("q="));
    return (coding === "zstd" || coding === "*") && (q === undefined || Number(q.slice(2)) > 0);
  });
}

/**
 * The probe's answer to GET /v1/artifacts/{id}: its headers and its body, the archive zstd-compressed when the request
 * takes zstd and the artifact is no bundle. An archive that fails destroys the body with its error, and a body destroyed
 * first, as when the peer goes, destroys the archive.
 */
export function artifactResponse(asked: IncomingHttpHeaders, manifest: HashedManifest, archive: Readable): { headers: Record<string, string>; body: Readable } {
  const headers = artifactHeaders(manifest);
  if (isBundleId(manifest.id) || !acceptsZstd(asked["accept-encoding"])) return { headers, body: archive };
  const compressed = pipeline(archive, createZstdCompress({ params: { [zlibConstants.ZSTD_c_compressionLevel]: 1 } }), () => undefined);
  return { headers: { ...headers, "content-encoding": "zstd" }, body: compressed };
}

/** The probe's side of PUT /v1/bundles/{bundle}: the manifest its header carries. Throws when it carries none it reads. */
export function sentManifest(headers: IncomingHttpHeaders): ArtifactManifest {
  const header = headers[manifestHeader];
  if (typeof header !== "string") throw new Error(`the request has no ${manifestHeader} header`);
  return parseArtifactManifest(JSON.parse(Buffer.from(header, "base64url").toString("utf8")));
}

/** A peer's copy of an artifact, or why the peer refused it: it holds another sha256 under that ID. */
export type ArtifactCopy = { manifest: HashedManifest; stream: Readable } | { refused: string };

/**
 * fetch-artifact's side: GET /v1/artifacts/{id}?sha256= from a peer probe, which whois must name as one of
 * `peers`. A peer that holds other bytes under the ID refuses before it sends any. The stream is unverified:
 * ArtifactStore.import checks it against the manifest's sha256 before anything uses it.
 */
export function fetchArtifact(peer: { host: string; port: number }, artifact: PortableArtifactId, sha256: string, check: { whois: Whois; peers: readonly TailnetNodeId[] }, signal: AbortSignal): Promise<ArtifactCopy> {
  const path = `${routePath(probeRoutes.fetchArtifact, { artifact })}?sha256=${encodeURIComponent(sha256)}`;
  const where = `${peer.host}:${peer.port}`;
  return new Promise((resolve, reject) => {
    const headers = isBundleId(artifact) ? {} : { "accept-encoding": "zstd" };
    const req = request({ host: peer.host, port: peer.port, method: probeRoutes.fetchArtifact.method, path, headers, agent: false, timeout: artifactIdleMs, signal }, (res) => {
      verifyPeer(res.socket, check.whois, (id) => check.peers.includes(id), `${where}: the connection closed before whois`, (id) => `${where} is tailnet node ${id ?? "unknown"}, which is not a configured peer`).then(() => {
        if (res.statusCode === 409) return text(res).then((refused) => resolve({ refused }), reject);
        if (res.statusCode !== 200) return text(res).then((body) => reject(new ProbeHttpError(`${where}: GET ${path}: HTTP ${res.statusCode}: ${body}`, res.statusCode ?? 0)), reject);
        let manifest: ArtifactManifest;
        try {
          manifest = sentManifest(res.headers);
          if (manifest.sha256 === undefined) throw new Error(`the manifest of ${manifest.id} names no sha256`);
        } catch (err) {
          res.destroy();
          return reject(new Error(`${where}: GET ${path} sent no readable manifest: ${(err as Error).message}`));
        }
        const encoding = res.headers["content-encoding"];
        if (encoding === undefined || encoding === "identity") return resolve({ manifest: manifest as HashedManifest, stream: res });
        if (encoding !== "zstd") {
          res.destroy();
          return reject(new Error(`${where}: GET ${path} sent the archive as ${encoding}, which this probe does not read`));
        }
        // The response breaking off destroys the archive with its error, and a reader that gives up destroys the response.
        resolve({ manifest: manifest as HashedManifest, stream: pipeline(res, createZstdDecompress(), () => undefined) });
      }, (err: Error) => {
        res.destroy();
        reject(err);
      });
    });
    req.on("timeout", () => req.destroy(new Error(`${where} sent nothing for ${artifactIdleMs} ms`)));
    req.on("error", (err) => reject(signal.aborted ? err : probeError("unreachable", `${where}: ${err.message}`)));
    req.end();
  });
}

const imageManifestSchema = z.looseObject({
  id: imageId, gondolinBuildId: nonEmpty, pins: pinsSchema, builtOn: named<NodeName>(), builtAt: nonEmpty, sha256,
}) satisfies z.ZodType<ImageManifest>;
const templateManifestSchema = z.looseObject({
  id: templateId, key: z.looseObject({ project: named<ProjectId>(), image: imageId, setupHash: nonEmpty }), commit: nonEmpty, builtAt: nonEmpty, sha256: sha256.exactOptional(),
}) satisfies z.ZodType<TemplateManifest>;

const bundleManifestSchema = z.looseObject({
  id: bundleId, sha256, bytes: z.number().int().nonnegative(), builtAt: nonEmpty,
}) satisfies z.ZodType<BundleManifest>;

/** A manifest from a peer's header, from an artifact directory, or from the control plane's put of a bundle. */
export function parseArtifactManifest(value: unknown): ArtifactManifest {
  const { id } = parse(z.looseObject({ id: nonEmpty }), value, "manifest");
  if (isImageId(id)) return parse(asSent(imageManifestSchema), value, "manifest");
  if (isTemplateId(id)) return parse(asSent(templateManifestSchema), value, "manifest");
  if (isBundleId(id)) return parse(asSent(bundleManifestSchema), value, "manifest");
  throw new Error(`manifest.id: ${id} is not an image, template or bundle ID`);
}
