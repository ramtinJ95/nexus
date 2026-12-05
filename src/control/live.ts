/**
 * The LiveSpec a pylon should run with, rendered from its records: its preview ports and the overlay that tells
 * the agent about its pylon. The API renders it when a thread starts and the loop renders it again on every pass,
 * so a new preview port reaches the pylon, PUBLIC_URL and PYLON.md included, through the next spawn.
 */
import { loginHosts, type Project } from "./project.ts";
import { renderOverlay } from "./overlay.ts";
import type { LiveSpec } from "../protocol/spawn.ts";
import type { Preview, StoredPylon } from "./thread-store.ts";

export function pylonLive(pylon: Pick<StoredPylon, "pylonId" | "thread" | "node" | "boot">, project: Project, previews: readonly Preview[], guide: string | undefined): LiveSpec {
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
      guide,
    }),
  };
}
