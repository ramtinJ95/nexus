/**
 * The control plane decides what gets built, where, and which node fetches what. Probes only build, serve,
 * fetch and drop on command.
 */
import { z } from "zod";
import { sha256 } from "./fields.ts";
import { canonicalSha256 } from "../foundation/canonical-sha256.ts";
import { compare } from "../util/compare.ts";
import type { BundleId, ImageId, NodeName, ProjectId, TemplateId } from "../foundation/ids.ts";

/**
 * Lives in this repo under images/pylon/ and is sent inline in the build-image job:
 * - Dockerfile, in layer order:
 *   1. debian:bookworm-slim pinned by digest (glibc, which Amp's image contract also requires).
 *   2. apt: bash, coreutils, util-linux, ca-certificates, git, python3, openssh-server (S2: enableSsh
 *      needs a real sshd), openssh-client (git over Gondolin's SSH proxy), sudo, curl. The service is installed but not enabled. Also procps (enableSsh's
 *      script runs ps), e2fsprogs (rootfs growth runs resize2fs), ripgrep and fd (pi cannot download them
 *      through the allowlist), xz-utils for the Node tarball, libatomic1, which Node 26's binary links, tini,
 *      which rootfs-init-extra.sh makes PID 1 because sandboxd does not reap the orphans it adopts, and kmod for
 *      nexus-kvm.
 *   3. `user`, UID 1000, passwordless sudo, /home/user/workspace.
 *   4. Node from the checksum-verified official tarball into /usr/local.
 *   5. Each harness definition's npm or archive install (src/protocol/harnesses.ts), which is Claude Code and pi,
 *      Herdr Core as /usr/local/bin/herdr-core and `hc` from its checksum-verified release tarball, which every
 *      session runs in,
 *      the pi-env daemon at /usr/local/libexec/nexus/pi-env, the in-pylon `nexus` CLI,
 *      nexus-kvm at /usr/local/libexec/nexus/nexus-kvm, claude-managed-settings.json as root's
 *      /etc/claude-code/managed-settings.json, which allows Claude Code Opus, Sonnet and Haiku, denies Fable, and holds
 *      the Default model to the allowed ones, and
 *      the fallback copy of the common dotfiles layer as a git repository at /opt/nexus/dotfiles, owned by
 *      user, which boots clone and then fetch.
 *      `gondolin build` itself installs the `sandboxssh` helper that pi-sandbox's shell needs.
 *   6. gh from its checksum-verified release tarball, set in /etc/gitconfig as git's credential helper for
 *      https://github.com, so a GH_TOKEN grant pushes over HTTPS, and Neovim from its checksum-verified release
 *      tarball into /usr/local.
 *   7. The agent setup in agent-setup/manifest.json (images/pylon/agent-setup/manifest.ts), installed as user by
 *      agent-setup/install.ts, then Nexus's Claude hooks, then ~/.claude/CLAUDE.md importing ~/.nexus/PYLON.md and
 *      ~/.pi/agent/AGENTS.md linking to it.
 * - gondolin.json: distro alpine for the kernel and initramfs, and env with PATH including /usr/local/bin
 *   (Gondolin's exec PATH lacks it, S1), NODE_EXTRA_CA_CERTS=/run/gondolin/ca-certificates.crt (the mitm
 *   CA is unreadable to user, S2), and PI_OFFLINE and CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL,
 *   since pi's update checks and Claude Code's official marketplace cannot pass the allowlist. Gondolin sources that env before sandboxd starts and from /etc/profile.d,
 *   so execs and login shells both see it. buildImage adds oci.image = the Docker build, and postBuild.copy
 *   of the kernel module seed into /lib/modules (the S1 workaround), and init.rootfsInitExtra.
 * - rootfs-init-extra.sh: run as root by Gondolin's /init before sandboxd. It sets the hostname pylon and
 *   writes /etc/hostname and /etc/hosts, because Gondolin sets no hostname and sudo warns without one. It then
 *   execs tini as PID 1 with sandboxd as its child, so every orphan in the guest is reaped, and ignores SIGPIPE
 *   first, which sandboxd does not handle and as PID 1 never received. Both processes discard stdout and stderr
 *   to /dev/null: a lost serial UART interrupt can block a console write forever and stall every guest command.
 *   stdin is unchanged. sandboxd logs no longer appear with GONDOLIN_DEBUG=protocol.
 * - nexus-kvm: run as root by the pylon-vm controller on every boot of a pylon whose boot spec asks for
 *   nestedVirtualization (src/pylon-vm/runtime.ts). It loads kvm_intel or kvm_amd for the guest's CPU, with kvm and
 *   irqbypass, and overlay, and opens /dev/kvm to user, or fails the boot with the reason. An ordinary pylon never runs it.
 * - pins.json: ImageRecipe.pins. The files recipePaths in src/image/recipe.ts names are ImageRecipe.files, each with the mode
 *   git gives it, 0755 when executable and 0644 otherwise, because Docker's COPY keeps a file's mode. harness-install.sh
 *   joins them, rendered from the harness definitions with the pins.
 * Logins and secrets are never in the image.
 */
export interface ImageRecipe {
  files: readonly { path: string; mode: 0o644 | 0o755; content: string }[];
  pins: {
    debianDigest: string;
    node: string; // "26.13.0"
    nodeSha256: string; // of node-v<node>-linux-x64.tar.xz, from that release's SHASUMS256.txt
    claudeCode: string;
    pi: string;
    codex?: string; // "0.172.0", the Codex CLI. An image built before the pin has none, nor its digests
    codexSha256?: string; // of @openai/codex's npm tarball, the wrapper that runs the platform's binary
    codexLinuxX64Sha256?: string; // of @openai/codex's <codex>-linux-x64 npm tarball, which holds that binary
    codexAcp?: string; // "2.13.0", @agentclientprotocol/codex-acp, a Codex worker's ACP server. An image built before the pin has none
    herdr?: string; // "0.9.5", Herdr before Core. Only an image built before Herdr left the image has it
    herdrSha256?: string; // of herdr-linux-x86_64, that release asset's digest on GitHub. An image built before the pin, or after Herdr left, has none
    herdrCore?: string; // "0.1.20", which every session runs in. An image built before the pin has none, nor its digest
    herdrCoreSha256?: string; // of herdr-core-linux-x86_64.tar.gz, from that release's manifest.json
    piEnv: string; // the pi-env daemon, which must speak the protocol of the harness's pi-env client (1)
    piEnvSha256: string; // of package/bin/pi-env-linux-x64/pi-env in that npm tarball
    gondolin: string; // "0.13.0". The module seed workaround is tied to it
    alpineKernel: string; // "6.18.58-0-virt". The seed must match exactly
    dotfilesCommon: string; // commit of the baked fallback layer
    gh: string; // "2.103.3", the GitHub CLI release
    ghSha256: string; // of gh_<gh>_linux_amd64.tar.gz, from that release's checksums file
    neovim: string; // "0.12.6". The review-pane Claude Code mod needs 0.10 or later, and bookworm ships 0.7
    neovimSha256: string; // of nvim-linux-x86_64.tar.gz, that release asset's digest on GitHub
    go?: string; // "1.27.4", Go toolchain (go, gofmt). An image built before the pin has none
    goSha256?: string; // of go<go>.linux-amd64.tar.gz, from go.dev/dl
    task?: string; // "3.54.0", go-task runner. An image built before the pin has none
    taskSha256?: string; // of task_linux_amd64.tar.gz, from that release's task_checksums.txt
    pnpm?: string; // "12.3.4", pnpm package manager. An image built before the pin has none
  };
}

const semver = z.string().regex(/^\d+\.\d+\.\d+$/);
const hexSha256 = sha256;

/** ImageRecipe.pins wherever pins arrive: pins.json, a build-image job's recipe, POST /v1/images, and an image's manifest. */
export const pinsSchema = z.strictObject({
  debianDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  node: semver,
  nodeSha256: hexSha256,
  claudeCode: z.string().min(1),
  pi: z.string().min(1),
  codex: semver.exactOptional(),
  codexSha256: hexSha256.exactOptional(),
  codexLinuxX64Sha256: hexSha256.exactOptional(),
  codexAcp: semver.exactOptional(),
  herdr: z.string().min(1).exactOptional(),
  herdrSha256: hexSha256.exactOptional(),
  herdrCore: semver.exactOptional(),
  herdrCoreSha256: hexSha256.exactOptional(),
  piEnv: z.string().min(1),
  piEnvSha256: hexSha256,
  gondolin: z.string().min(1),
  alpineKernel: z.string().min(1),
  dotfilesCommon: z.string().min(1),
  gh: semver,
  ghSha256: hexSha256,
  neovim: semver,
  neovimSha256: hexSha256,
  go: semver.exactOptional(),
  goSha256: hexSha256.exactOptional(),
  task: semver.exactOptional(),
  taskSha256: hexSha256.exactOptional(),
  pnpm: semver.exactOptional(),
}) satisfies z.ZodType<ImageRecipe["pins"]>;

/** The pins of a recipe to build: an image built before a tool was pinned may lack it, a build may not, and no build installs Herdr 0.9.5. */
export const buildPinsSchema = pinsSchema.omit({ herdr: true, herdrSha256: true }).extend({
  herdrCore: semver,
  herdrCoreSha256: hexSha256,
  codex: semver,
  codexSha256: hexSha256,
  codexLinuxX64Sha256: hexSha256,
  codexAcp: semver,
  go: semver,
  goSha256: hexSha256,
  task: semver,
  taskSha256: hexSha256,
  pnpm: semver,
});
export type BuildPins = z.infer<typeof buildPinsSchema>;

/** Each tool's pins, which an override in imagePins gives all of or none of. */
export const pinGroups = {
  debian: ["debianDigest"],
  node: ["node", "nodeSha256"],
  claudeCode: ["claudeCode"],
  pi: ["pi"],
  codex: ["codex", "codexSha256", "codexLinuxX64Sha256"],
  codexAcp: ["codexAcp"],
  herdrCore: ["herdrCore", "herdrCoreSha256"],
  piEnv: ["piEnv", "piEnvSha256"],
  gondolin: ["gondolin", "alpineKernel"],
  dotfilesCommon: ["dotfilesCommon"],
  gh: ["gh", "ghSha256"],
  neovim: ["neovim", "neovimSha256"],
  go: ["go", "goSha256"],
  task: ["task", "taskSha256"],
  pnpm: ["pnpm"],
} as const satisfies Record<string, readonly (keyof BuildPins)[]>;

/** control.json's imagePins, merged over images/pylon/pins.json when the control plane loads the recipe to build. */
export const imagePinsSchema = buildPinsSchema.partial().superRefine((pins, ctx) => {
  for (const [tool, group] of Object.entries(pinGroups)) {
    const missing = group.filter((pin) => pins[pin] === undefined);
    if (missing.length > 0 && missing.length < group.length) {
      ctx.addIssue({ code: "custom", message: `overriding ${tool} needs every pin of its group, ${group.join(", ")}, so it also needs ${missing.join(", ")}` });
    }
  }
});
export type ImagePins = z.infer<typeof imagePinsSchema>;

/** File order does not change the ID. Two files at one path are a broken recipe and throw. */
export function imageIdOf(recipe: ImageRecipe): ImageId {
  const files = [...recipe.files].sort((a, b) => compare(a.path, b.path));
  const duplicate = files.find((file, i) => i > 0 && files[i - 1]!.path === file.path);
  if (duplicate !== undefined) throw new Error(`the image recipe has two files at ${duplicate.path}`);
  return `img-${canonicalSha256({ files, pins: recipe.pins }).slice(0, 12)}`;
}

export interface ImageManifest {
  id: ImageId;
  gondolinBuildId: string;
  pins: ImageRecipe["pins"];
  builtOn: NodeName;
  /** ISO 8601. */
  builtAt: string;
  sha256: string; // of the sparse archive peers fetch, artifactArchive in src/image/artifacts.ts
}

/**
 * A template is keyed on what changes setup's result. Unlike Amp, editing .nexus/setup produces a new
 * key, because with one user the edit is the moment the change should take effect. Like Amp, a template
 * is reused for at most 72 hours, which bounds drift in whatever setup fetched (lockfile changes do not
 * change the key). Records are matched by key. The same key built twice gives two IDs, so a node's bytes
 * under one ID never change.
 */
export interface TemplateKey {
  project: ProjectId;
  image: ImageId;
  setupHash: string;
}

export interface PylonResources { cpus: number; memoryGiB: number; diskGiB: number }

export interface TemplateBuildInputs {
  key: TemplateKey;
  repo: { url: string; branch: string; commit: string };
  preSetup: string | null;
  allowedHosts: readonly string[];
  resources: PylonResources;
  /**
   * Only on a shared install whose project grants GH_TOKEN: the build sends the node's value to these hosts, behind a
   * GitHub guard that only reads, so a private repository clones. A build without it gets no secret, as in Amp. An older
   * probe ignores it and boots the build with no secret and no guard, so its clone fails as before.
   */
  github?: { hosts: readonly string[]; defaultBranch: string };
}

/**
 * template.json in a template's artifact directory, written when its build publishes. The control plane's
 * ready TemplateRecord is its copy, and sha256 is what fetch-artifact verifies a copy against.
 */
export interface TemplateManifest {
  id: TemplateId;
  key: TemplateKey;
  commit: string; // the checkout setup ran on. A pylon booted from the template checks out its own commit
  builtAt: string;
  /**
   * Of the archive peers fetch, artifactArchive in src/image/artifacts.ts. A build publishes none: a template boots only
   * on the node that built it, so hashing its whole disk would only delay its first start. Its first export adds it.
   */
  sha256?: string;
}
/**
 * bundle.json in a bundle's artifact directory, beside bundle.json.gz, the gzipped SetupBundle a pylon's boot unpacks.
 * It names no person, so two people with the same setup share the bytes on a node.
 */
export interface BundleManifest {
  id: BundleId;
  sha256: string; // of bundle.json.gz
  bytes: number; // of bundle.json.gz
  builtAt: string;
}
export type ArtifactManifest = ImageManifest | TemplateManifest | BundleManifest;
/** What a peer sends ahead of an artifact's archive, which always names the sha256 the archive hashes to. */
export type HashedManifest = ArtifactManifest & { sha256: string };
