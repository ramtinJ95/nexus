/**
 * The control plane's configuration file (`/etc/nexus/control.json`): schema, defaults and cross-field validation.
 */
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import type { NodeName } from "../foundation/ids.ts";
import { nodeNameSchema, tailnetNodeIdSchema } from "../protocol/fields.ts";
import { peopleSchema } from "./people.ts";
import { gitIdentitySchema } from "../protocol/spawn.ts";
import { builderSeatSchema, gitUrl, rolesLayerSchema, sharedSeatsWhy } from "../contract/projects-parse.ts";
import { defaultReleaseBranch, defaultReleaseRepository, digestPattern, releaseBranchPattern, releaseRepositoryPattern, tsNet } from "../protocol/deploy.ts";
import { imagePinsSchema } from "../protocol/images.ts";
import { harnessDefinitionsSchema } from "../protocol/agent-kinds.ts";
import { notWorker, withBuiltIns } from "../protocol/harnesses.ts";
import { controlPath, ports } from "../node-base/node-layout.ts";

const absolutePath = z.string().refine(isAbsolute, "must be an absolute path");
const port = z.int().min(1).max(65_535);

/** Clear of every port in the node layout. */
export const defaultPreviewPorts = { first: 10200, last: 10999 } as const;

const configSchema = z.strictObject({
  db: z.string().min(1).transform(controlPath),
  https: z.strictObject({ hostname: z.string().regex(tsNet) }).optional(),
  gitIdentity: gitIdentitySchema.optional(),
  github: z.union([
    z.strictObject({ tokenFile: absolutePath }),
    z.strictObject({
      appId: z.union([z.string().min(1), z.int().positive().transform(String)]),
      clientId: z.string().min(1),
      installationId: z.int().positive(),
      privateKeyFile: absolutePath,
    }),
  ]).optional(),
  listen: z.strictObject({
    host: z.string().min(1),
    port: z.int().min(0).max(65_535),
    /** Every name callers use for the API, such as the MagicDNS name, the full ts.net name and the tailnet IP. */
    hostnames: z.array(z.string().min(1)).min(1),
  }),
  /** The control plane's own tailnet node. The CLI on the same machine calls the API as this node. */
  self: z.strictObject({ tailnetNodeId: tailnetNodeIdSchema }),
  nodes: z.array(z.strictObject({
    name: nodeNameSchema,
    tailnetHost: z.string().min(1),
    tailnetNodeId: tailnetNodeIdSchema,
  })).min(1),
  /** Where `nexus image build` builds. Absent, the control plane's own node, the entry of `nodes` that `self` names. */
  imageBuildNode: nodeNameSchema.optional(),
  /** Other tailnet nodes, such as your laptop and phone, whose callers may use the API. Required without `people`, refused with it. */
  callers: z.array(tailnetNodeIdSchema).optional(),
  deployers: z.array(tailnetNodeIdSchema).optional(),
  /** Each person of a shared install by tailnet login, as admin or engineer. Absent, the install is solo. */
  people: peopleSchema.optional(),
  deployKeys: z.record(tailnetNodeIdSchema, z.string().regex(digestPattern)).optional(),
  /** Shared secret file (mode 0640, root:nexus-control) sent as a Bearer token on every call to each node's probe. */
  probeKeyFile: absolutePath.optional(),
  /** The branch `nexus deploy main` resolves, which each node's deployer.json must name too. */
  releaseBranch: z.string().regex(releaseBranchPattern).default(defaultReleaseBranch),
  releaseRepository: z.string().regex(releaseRepositoryPattern).default(defaultReleaseRepository),
  /** The common dotfiles layer every new pylon pulls on boot. Absent, pylons keep the image's baked layer. */
  dotfiles: z.strictObject({ repo: gitUrl, ref: z.string().min(1) }).optional(),
  harness: z.strictObject({
    /** pi-durable's storage, such as /var/lib/nexus-control/harness.sqlite. Only this process may open it. */
    storage: absolutePath,
    /** The model login and the device ID, such as /var/lib/nexus-control/harness-credentials.json. */
    credentials: absolutePath,
    /** The model new threads start with, such as { "provider": "openai", "modelId": "gpt-6-astra" }. */
    model: z.strictObject({ provider: z.string().min(1), modelId: z.string().min(1) }),
  }),
  tailscaledSocket: z.string().min(1).optional(),
  /** The https ports previews are published on. Each node gives a port to one pylon at a time. */
  previewPorts: z.strictObject({ first: port, last: port })
    .refine((range) => range.first <= range.last && !(range.first <= ports.dashboard && range.last >= ports.dashboard), `first must not be above last, and port ${ports.dashboard} is reserved for the dashboard`)
    .default(defaultPreviewPorts),
  /** Type "continue" into a Claude worker that stopped on its usage limit, once the limit resets. Off unless set. */
  resumeAfterUsageLimit: z.boolean().default(false),
  imagePins: imagePinsSchema.optional(),
  /** Harness definitions beside the built-ins, by ID, with data fields only. A thread's pylon runs those set at its start, once the image installs them. */
  harnesses: harnessDefinitionsSchema.optional(),
  /** External agent-setup manifest file read in place of images/pylon/agent-setup/manifest.json on image builds. */
  agentSetupFile: absolutePath.optional(),
  /** A Markdown file whose text takes the built-in "Review before a pull request" section's place in every pylon's PYLON.md. Read once on startup. */
  guideFile: absolutePath.optional(),
  /** Claude Code managed settings read in place of images/pylon/claude-managed-settings.json, by image builds and by a start's model check. */
  claudeManagedSettingsFile: absolutePath.optional(),
  /** The install's seats, over its mode's defaults and under each project's. Its builder seat is the agent a start of `default` runs. */
  roles: rolesLayerSchema.extend({ builder: builderSeatSchema.exactOptional() }).optional(),
  /** A file only its owner can read, with the client ID and secret of `agy`'s own OAuth client, for a one-person install's Sign in with Google for Antigravity. */
  antigravityClientFile: absolutePath.optional(),
});
export type ControlPlaneConfig = z.infer<typeof configSchema> & { imageBuildNode: NodeName };

export async function readConfig(path: string): Promise<ControlPlaneConfig> {
  try {
    return parseConfig(await readFile(path, "utf8"));
  } catch (err) {
    throw new Error(`${path}: ${(err as Error).message}`);
  }
}

export function parseConfig(text: string): ControlPlaneConfig {
  const result = configSchema.safeParse(JSON.parse(text));
  if (!result.success) throw new Error(`invalid control plane config:\n${z.prettifyError(result.error)}`);
  const names = result.data.nodes.map((n) => n.name);
  if (new Set(names).size !== names.length) throw new Error(`invalid control plane config: node names repeat: ${names.join(", ")}`);
  const imageBuildNode = result.data.imageBuildNode ?? result.data.nodes.find((n) => n.tailnetNodeId === result.data.self.tailnetNodeId)?.name;
  if (imageBuildNode === undefined) throw new Error("invalid control plane config: imageBuildNode is required when self is not one of the nodes");
  if (!names.includes(imageBuildNode)) throw new Error(`invalid control plane config: imageBuildNode ${imageBuildNode} is not one of the nodes`);
  if (result.data.https && !result.data.listen.hostnames.includes(result.data.https.hostname)) throw new Error("https.hostname must be in listen.hostnames");
  const { people, callers, deployers } = result.data;
  if (people === undefined && callers === undefined) throw new Error("invalid control plane config: callers is required without people");
  const devices = [...callers === undefined ? [] : ["callers"], ...deployers === undefined ? [] : ["deployers"]];
  if (people !== undefined && devices.length > 0) throw new Error(`invalid control plane config: people admits callers by tailnet login, so ${devices.join(" and ")} must be absent`);
  const seats = people === undefined ? null : sharedSeatsWhy(result.data.roles);
  if (seats !== null) throw new Error(`invalid control plane config: ${seats} with people`);
  for (const [role, seat] of Object.entries(result.data.roles ?? {})) {
    const agent = seat !== null && "agent" in seat && seat.agent !== "nexus" ? seat.agent : null;
    const why = agent === null ? null : notWorker(agent, withBuiltIns(result.data.harnesses));
    if (why !== null) throw new Error(`invalid control plane config: roles.${role}: ${why}`);
  }
  if (people === undefined && result.data.github !== undefined && "appId" in result.data.github) {
    throw new Error("invalid control plane config: github App configuration requires people (a shared install)");
  }
  return { ...result.data, imageBuildNode };
}
