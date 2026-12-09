/**
 * The LiveSpec a pylon should run with, rendered from its records: its preview ports and the overlay that tells
 * the agent about its pylon. The API renders it when a thread starts and the loop renders it again on every pass,
 * so a new preview port reaches the pylon, PUBLIC_URL and PYLON.md included, through the next spawn.
 */
import { loginHosts } from "./project.ts";
import type { Project } from "../contract/projects.ts";
import { renderOverlay } from "./overlay.ts";
import type { LiveSpec } from "../protocol/spawn.ts";
import type { StoredPylon } from "./thread-store.ts";
import type { Preview } from "../contract/threads.ts";
import { pylonInfoFile, type PylonInfo } from "../../images/pylon/nexus-contract.ts";

/**
 * The seat that a pylon's start wrote to its pylon.json, which every later render carries, so the seat stays as the
 * thread started. A pylon started without one has none.
 */
export function seatOf(live: LiveSpec): PylonInfo["claude"] {
  const info = live.overlay.find((file) => file.path === pylonInfoFile);
  return info === undefined ? undefined : (JSON.parse(info.content) as PylonInfo).claude;
}

export function pylonLive(pylon: Pick<StoredPylon, "pylonId" | "thread" | "node" | "boot">, project: Project, previews: readonly Preview[], claude: PylonInfo["claude"], guide: string | undefined): LiveSpec {
  return {
    previews: previews.map(({ service, httpsPort }) => ({ service, httpsPort })),
    overlay: renderOverlay({
      pylonId: pylon.pylonId,
      threadId: pylon.thread,
      project: project.id,
      node: pylon.node,
      allowedHosts: pylon.boot.network.allowedHosts,
      previews: previews.map(({ service, url }) => ({ service, url })),
      logins: project.logins.filter((login) => loginHosts[login].every((host) => pylon.boot.network.allowedHosts.includes(host))),
      dotfiles: pylon.boot.dotfiles,
      repo: pylon.boot.repo,
      secrets: pylon.boot.network.secrets,
      gitIdentity: pylon.boot.gitIdentity,
      reviewsBuilders: project.autoReview != null,
      ownerSetup: pylon.boot.ownerSetup,
      claude,
      guide,
    }),
  };
}
