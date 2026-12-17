/**
 * The control plane renders everything the agent sees about its pylon (the overlay) from records and ships it in the
 * spawn job. The probe writes those files without reading them.
 */
import type { NodeName, ProjectId, PylonId } from "../foundation/ids.ts";
import type { ServiceName } from "../services-file.ts";
import { shellQuote } from "../foundation/shell.ts";
import { chatgptCodexTokenGrant, chatgptTokenGrant, codexLoginName, githubTokenGrant, type SecretGrant } from "../protocol/secret-grants.ts";
import type { GitIdentity, OverlayFile, OwnerSetup, RepoInit } from "../protocol/spawn.ts";
import type { HarnessLogin } from "../protocol/harnesses.ts";
import { block, noChangeAnswer } from "./prompts.ts";
import { checkoutDir, nexusApi, ownSetupDir, pylonGuideFile, pylonInfoFile, type PylonInfo } from "../../images/pylon/nexus-contract.ts";

export interface PylonOverlay {
  gitIdentity?: GitIdentity | undefined;
  pylonId: PylonId;
  threadId: string;
  project: ProjectId;
  node: NodeName;
  allowedHosts: readonly string[];
  previews: readonly { service: ServiceName; url: string }[]; // https://<node>.<tailnet>.ts.net:<port>/
  logins: readonly HarnessLogin[];
  /** The common dotfiles layer. Every boot pulls it before relaunching sessions. The image bakes a fallback copy, which a pylon without one keeps. */
  dotfiles?: { repo: string; ref: string } | undefined;
  /** The pylon's frozen BootInputs.repo, so the guide describes this checkout. */
  repo: RepoInit;
  /** Names and hosts, never values, so the guide can say what each token is for. From BootInputs.network.secrets. */
  secrets: readonly SecretGrant[];
  /** The project reviews its builders' pull requests on its own, so a builder whose task needs no change says so in a block Nexus reads. */
  reviewsBuilders: boolean;
  /** The owner's synced config files, which the overlay stages under ownSetupDir for the boot hook that puts them in place. */
  ownerSetup?: OwnerSetup | undefined;
  /** The text of control.json's guideFile. */
  guide?: string | undefined;
  /** The model and effort the seat of the pylon's Claude worker named, which every Claude launch in the pylon seeds. */
  claude?: PylonInfo["claude"] | undefined;
}

/**
 * Renders three files, and stages the owner's synced files under ownSetupDir:
 * - /etc/profile.d/nexus.sh: NEXUS_PYLON=1, NEXUS_PYLON_ID, NEXUS_THREAD_ID, NEXUS_PROJECT, NEXUS_NODE. NEXUS_API is the
 *   backend's: the in-pylon CLI defaults to the pylon VM's nexusApi, and the Docker double sets its own in the container.
 * - pylonInfoFile: the same facts for `nexus info --json`.
 * - pylonGuideFile: prose for the agent. It is in a pylon, where its repository came from and how to
 *   commit and publish from it, which hosts it can reach and that everything else is blocked, the names and hosts
 *   of its secrets, its preview URLs, that work survives sleep only on disk, how to declare
 *   outputs, that pi is signed in to ChatGPT when the pylon was granted the ChatGPT token, that other logins use
 *   the device-code flow (S5: the browser callback listens inside the guest), whether a pi agent it starts can run on
 *   pi's `openai` provider, the text of control.json's guideFile when it is set, and the shell pitfalls
 *   (`pkill -f` matching its own command, Claude Code refusing a leading `sleep`) that agents otherwise repeat. In a
 *   project that reviews its builders' pull requests on its own, it also shows the block a builder ends with when its
 *   task needs no change.
 *   The image imports this file from ~/.claude/CLAUDE.md and links it as ~/.pi/agent/AGENTS.md, so the
 *   overlay never edits dotfiles.
 */
export function renderOverlay(overlay: PylonOverlay): readonly OverlayFile[] {
  const env = {
    NEXUS_PYLON: "1",
    NEXUS_PYLON_ID: overlay.pylonId,
    NEXUS_THREAD_ID: overlay.threadId,
    NEXUS_PROJECT: overlay.project,
    NEXUS_NODE: overlay.node,
  };
  const info: PylonInfo = {
    pylonId: overlay.pylonId,
    threadId: overlay.threadId,
    project: overlay.project,
    node: overlay.node,
    api: nexusApi,
    allowedHosts: overlay.allowedHosts,
    previews: overlay.previews,
    logins: overlay.logins,
    ...overlay.dotfiles === undefined ? {} : { dotfiles: overlay.dotfiles },
    ...overlay.claude === undefined ? {} : { claude: overlay.claude },
  };
  return [
    { path: "/etc/profile.d/nexus.sh", mode: 0o644, owner: "root", content: Object.entries(env).map(([name, value]) => `export ${name}=${shellQuote(value)}\n`).join("") },
    { path: pylonInfoFile, mode: 0o644, owner: "user", content: JSON.stringify(info, null, 2) + "\n" },
    { path: pylonGuideFile, mode: 0o644, owner: "user", content: pylonGuide(overlay) },
    ...(overlay.ownerSetup?.files ?? []).map(({ path, content }) => ({ path: `${ownSetupDir}/files/${path}` as `/${string}`, mode: 0o644 as const, owner: "user" as const, content })),
  ];
}

function pylonGuide(o: PylonOverlay): string {
  const list = (items: readonly string[]): string => items.map((item) => `- ${item}\n`).join("");
  const previews = o.previews.length === 0
    ? "No previews are published yet. Nexus starts the services .nexus/services.yaml declares and publishes their previews on its own, `nexus services ensure --json` starts them now and prints the URLs, and `nexus preview <port>` publishes a port that is already listening.\n"
    : `Each preview is reachable from the human's tailnet devices:\n\n${list(o.previews.map((p) => `${p.service}: ${p.url}`))}`;
  // From the boot's grants, not the project's logins, as the boot hook that signs pi in reads them too.
  // An owner's grant is their own ChatGPT login, which signs in Codex alone, as pi is off on a shared install.
  const granted = o.secrets.find((grant) => grant.name === chatgptTokenGrant.name);
  const chatgpt = granted !== undefined && granted.owner !== true;
  const codex = granted?.owner === true;
  const codexGranted = o.secrets.some((grant) => grant.name === chatgptCodexTokenGrant.name);
  const piCodex = codexGranted
    ? `Its \`openai-codex\` provider, which the Codex tools also need, runs on the install's Codex login instead: \`${chatgptCodexTokenGrant.name}\`, swapped for its token only in requests to chatgpt.com, where it reaches only the Codex routes. ~/.pi/agent/auth.json has an \`openai-codex\` entry only while the install has that login, and the boot prints which. Without it, the human signs the install in with \`nexus login ${codexLoginName}\`, which reaches this pylon at its next boot.`
    : `This thread started without the install's Codex login, so pi's \`openai-codex\` provider and the Codex tools are not signed in. A thread started after the human signs the install in with \`nexus login ${codexLoginName}\` has them.`;
  const deviceCode = o.logins.filter((login) => !(granted !== undefined && login === "chatgpt"));
  const logins = [
    ...codex ? ["Codex runs on the ChatGPT login of this pylon's owner, which they sign in to with `nexus login chatgpt`. Its model provider sends `NEXUS_CHATGPT_TOKEN`, a placeholder that is swapped for their token only in requests to api.openai.com, and Nexus rewrites its part of ~/.codex/config.toml on every boot. If Codex answers `401 Incorrect API key provided`, the owner has no ChatGPT login that works, and `nexus logins` says why. pi is off on a shared install, so it is not signed in."] : [],
    ...chatgpt ? [`pi is already signed in to ChatGPT as its \`openai\` provider, so models such as \`openai/gpt-6-astra\` work without a login. ${piCodex} Nexus rewrites these entries of ~/.pi/agent/auth.json on every boot, and neither needs a \`/login\`.`, "Codex runs on the ChatGPT login. Its model provider sends `NEXUS_CHATGPT_TOKEN`, a placeholder that is swapped for the token only in requests to api.openai.com, and Nexus rewrites its part of ~/.codex/config.toml on every boot."] : [],
    ...deviceCode.length === 0 ? [] : [`This project ${granted !== undefined ? "also " : ""}allows these logins: ${deviceCode.join(", ")}. Sign in with the device-code flow, which shows a code to enter in a browser on another device. A browser-callback login fails, because its callback listens inside this pylon, where that browser cannot reach it.`],
  ].map((paragraph) => `${paragraph}\n`).join("\n") || "This project has no interactive logins.\n";
  const reviewLogin = chatgpt
    ? "A pi agent you start runs on the provider its profile names. pi's `openai` provider is signed in here, and its `openai-codex` provider only while the install has its Codex login. If the agent stops on a login or model error, say in your reply and in the pull request what was skipped and why, and go on with the work."
    : codex
    ? "pi is off on a shared install, so its `openai-codex` provider is not signed in and a pi agent you start on it stops with `Provider is not configured: openai-codex`. Say in your reply and in the pull request what was skipped and why, and go on with the work."
    : "This pylon was not granted the ChatGPT token, so pi is not signed in and a pi agent you start on its `openai-codex` provider stops with `Provider is not configured: openai-codex`. Say in your reply and in the pull request what was skipped and why, and go on with the work. The human can add the `chatgpt` login to the project, which reaches threads started after that.";
  const guideText = o.guide === undefined ? "" : `${o.guide.replace(/^\s*\n/, "").trimEnd()}\n\n`;
  const noChange = !o.reviewsBuilders ? "" : `## When the task needs no change

This project reviews its builders' pull requests on its own. If you check and find that your task needs no change, as when another thread already did it, open no pull request and end your final answer with this block. Nexus then archives this thread and starts the threads queued after it.

${block(noChangeAnswer, o.threadId)}

`;
  const secrets = o.secrets.length === 0 ? "" : `## Secrets

Login shells have these variables. Each holds a placeholder that is swapped for the real value only in requests to the hosts listed, and the placeholder changes on every boot, so never write one into a file, a git config or a remote URL.

${list(o.secrets.map((grant) => `${grant.name}: ${grant.hosts.join(", ")}`))}
`;
  return `# You are in a Nexus pylon

This machine is a pylon, a microVM that Nexus runs for one thread. You run as \`user\`, who has passwordless sudo.

- Thread: ${o.threadId}
- Project: ${o.project}
- Node: ${o.node}
- Pylon: ${o.pylonId}

\`nexus info --json\` prints these facts, and ${pylonInfoFile} holds them.

${repositorySection(o)}
## Network

Only these hosts are reachable. Every other host is blocked, so an HTTP request to it gets \`403 blocked by policy\`. Ask the human to add a host to the project if you need one.

${list(o.allowedHosts)}
${secrets}## Previews

${previews}
A browser reaches a preview over HTTPS, but the app gets plain HTTP, with the public address in \`Host\` and \`X-Forwarded-Proto: https\`. Nexus turns the app's redirects to its own \`http://\` address into \`https://\`, and has the browser load the page's \`http://\` links over HTTPS. That includes links to other ports on the same name, so a preview cannot link to a plain-HTTP port there. A dev server that checks \`Host\` refuses the address until you allow it, as Vite's \`server.allowedHosts: [".ts.net"]\` does.

## Sleep

Nexus pauses this pylon when the thread goes idle and wakes it on the next message, terminal attach or preview visit. A pause saves the disk and stops the VM, so only files on disk survive it. Processes, services and anything held in memory stop. On wake, Nexus runs .nexus/resume, starts the services again and relaunches the open sessions.

## Outputs

Nexus records pushed branches, an uncommitted working tree and ready previews as outputs on its own. Declare anything else:

\`\`\`sh
nexus output add file artifacts/screenshot.png --title "Checkout page"
nexus output add diff                      # snapshot the working tree as a diff output
nexus output list
\`\`\`

## Logins

${logins}
${reviewLogin}

${guideText}${noChange}## Shell

\`pkill -f\` and \`pgrep -f\` also match the shell that runs them, so \`pkill -f\` kills the command it is in. Stop a process by a PID you saved, or with a bracket pattern such as \`pkill -f '[s]tack.ts'\`, which cannot match its own text, in a command that names \`stack.ts\` nowhere else. Claude Code alone refuses a command that starts with a long \`sleep\`, so to wait there, loop on the condition (\`until <check>; do sleep 2; done\`) or run the command in the background.

## Services

Nexus starts each service .nexus/services.yaml declares, one you add within seconds and one with a preview once its URL is assigned. A running service keeps its command and env until \`nexus service restart\`.

\`\`\`sh
nexus services ensure --json               # start them now, wait for health and preview URLs
nexus service logs web --lines 200
nexus service restart web
nexus service start storybook --command "pnpm storybook --port \\$PORT" --preview
nexus preview 6006 --title Storybook       # publish a port that is already listening
nexus unpreview 6006                       # stop publishing it
\`\`\`
`;
}

/** Where the checkout came from, the configured git author, and how to publish with a GitHub grant. */
function repositorySection(o: PylonOverlay): string {
  const github = o.secrets.some((grant) => grant.name === githubTokenGrant.name);
  const author = o.gitIdentity
    ? `Nexus sets git's global identity for user to ${o.gitIdentity.name} <${o.gitIdentity.email}> on every boot. Commit as this person; there is no separate agent account.`
    : "Nexus has no git identity configured. Git is left unchanged. If a commit needs an identity, ask the human; do not invent an identity or infer one from a token.";
  const token = "`gh` reads GH_TOKEN, and git over HTTPS asks `gh` for it on each push, so never store the token: no `gh auth login`, no credential store. Use HTTPS remotes, because git over SSH reaches only the remotes this pylon booted with.";
  const push = "Nexus finds a pushed branch from the record git writes once the remote accepts the push, so push through a named remote such as `origin` and let the push finish. A push piped into `head` can die after GitHub takes it and before git writes the record, and then Nexus misses the branch and its pull request, so shorten the output with `tail` instead. If a push was cut short, push the same branch through `origin` again before any fetch, which records it; after a fetch, only a push that moves the branch records it.";
  let origin: string;
  let publish: string[];
  switch (o.repo.kind) {
    case "clone":
      origin = `${checkoutDir} is a clone of ${o.repo.url}, on branch ${o.repo.checkout.branch} from ${o.repo.checkout.commit}.`;
      publish = github ? [token, push] : [];
      break;
    case "empty":
      origin = `${checkoutDir} is a new repository on branch ${o.repo.branch} with no commits and no remote. Nothing in this pylon is kept when the thread is deleted, so publish anything worth keeping.`;
      publish = github ? [`${token} To publish this repository:

\`\`\`sh
git add -A && git commit -m "feat: first version"
gh repo create <owner>/<name> --private --source . --remote origin --push
git push                                   # every later push
\`\`\``, push]
        : [`This project has no GitHub token, and this pylon's secrets are fixed at thread creation. To publish from a pylon, ask the human for a project with GitHub access: \`nexus project add <id> --scratch --secret ${githubTokenGrant.name}:${githubTokenGrant.hosts.join(",")}\`.`];
      break;
  }
  return `## Repository\n\n${[origin, author, ...publish].join("\n\n")}\n`;
}
