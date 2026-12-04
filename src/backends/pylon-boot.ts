/**
 * The pylon boot policy, for every backend: what each boot runs before setup or resume, the setup a new disk runs
 * once, and the resume each boot from a disk runs. The pylon VM backend hands these commands to its instance's
 * controller (src/pylon-vm/runtime.ts), which runs each as root, and the Docker double runs them in its container.
 */
import { shellQuote as q } from "../shell.ts";
import { asUser, coreStartMs, ensureCore, hookFailsBoot } from "../guest-contract.ts";
import { JobFailure } from "../protocol/jobs.ts";
import type { PylonId } from "../ids.ts";
import { ownerBoot, type BootInputs, type CloneRepo, type OverlayFile, type RepoInit } from "../protocol/spawn.ts";
import type { TemplateBuildInputs } from "../protocol/images.ts";
import { agentKinds, sessionHarnessSchema, type SessionHarness } from "../protocol/agent-kinds.ts";
import { launchers } from "../probe/guest/launchers.ts";
import { ownerOnlyNames } from "../protocol/secret-grants.ts";
import { bundleParts, needsOwnerSetupKeep, ownerSetupHook, ownerSetupKeep } from "./owner-setup.ts";
import type { ArtifactDirectory } from "../image/artifacts.ts";
import { bakedDotfilesDir, checkoutDir, dotfilesDir, home, workspaceDir } from "../../images/pylon/nexus-contract.ts";

/** A login shell as `user`, in `cwd`, as one command string. Both backends run boot commands, and the fork its guest commands, as root. */
export const asUserIn = (script: string, cwd: string) => asUser(`cd ${q(cwd)} && ${script}`).map(q).join(" ");

/**
 * Every boot, as user, before setup or resume. A failed or slow pull keeps what the disk has, which is the
 * image's baked copy until a pull succeeds. A boot without a dotfiles repository pulls nothing and keeps it too. Then the layer's install runs.
 * Each step's outcome (pull, install) is one `dotfiles:` line in the pylon's log, and none fails the boot. The remote is asked
 * for the ref's commit first, and a disk already at it fetches nothing: on 2026-11-30 a fetch that brought nothing took 2.5 to 3.7 s
 * of a boot, and the question 0.5 s. Any other answer, as none, several refs or a tag's own object, fetches. Both have their own
 * limits, so the fork's 120 s hook deadline never cuts off what follows them.
 */
function dotfilesPull(dotfiles: BootInputs["dotfiles"]): string {
  const at = `$(git -C ${dotfilesDir} rev-parse --short HEAD 2>/dev/null || echo nothing)`;
  const pull = dotfiles === undefined ? [`echo 'dotfiles: no repository is set, keeping' "${at}"`] : [
    `if test "$(timeout 10 git ls-remote ${q(dotfiles.repo)} ${q(dotfiles.ref)} 2>/dev/null | cut -f1)" = "$(git -C ${dotfilesDir} rev-parse HEAD 2>/dev/null || echo nothing)"`,
    `then echo ${q(`dotfiles: ${dotfiles.repo} ${dotfiles.ref} is still at`)} "${at}"`,
    `elif timeout 60 git -C ${dotfilesDir} fetch --quiet --depth 1 ${q(dotfiles.repo)} ${q(dotfiles.ref)} && git -C ${dotfilesDir} checkout --quiet --detach FETCH_HEAD`,
    `then echo ${q(`dotfiles: pulled ${dotfiles.repo} ${dotfiles.ref} at`)} "${at}"`,
    `else echo ${q(`dotfiles: the pull of ${dotfiles.repo} ${dotfiles.ref} failed, keeping`)} "${at}"`,
    "fi",
  ];
  return asUserIn([
    `test -d ${dotfilesDir}/.git || git clone --quiet ${bakedDotfilesDir} ${dotfilesDir} || git init --quiet ${dotfilesDir}`,
    ...pull,
    `if ! test -x ${dotfilesDir}/install; then echo 'dotfiles: no install script'`,
    `elif (cd ${dotfilesDir} && ./install); then echo 'dotfiles: installed'`,
    `else echo "dotfiles: install exited $?"; fi`,
  ].join("\n"), home);
}

/** Starts Herdr Core, which every session runs in, once the login environment it hands its terminals is settled. One `herdr-core:` line. */
const coreStart = `if ${ensureCore}; then echo 'herdr-core: running'; else echo 'herdr-core: did not start within ${coreStartMs / 1000} s'; fi`;

/**
 * Steps that run one after another in one login shell as user, each in a subshell of its own. A step that exits
 * hookFailsBoot ends the hook at once with that exit, after the line that says why, as a hook of its own would fail the
 * boot. Any other failure is one line and the next step runs, also under a login profile that sets errexit, and the
 * hook exits with the last such failure's code.
 */
function inOrder(steps: readonly { what: string; script: string }[]): string {
  return asUserIn(["set +e", "rc=0", ...steps.map(({ what, script }) =>
    `(${script}\n); s=$?; if test $s -eq ${hookFailsBoot}; then exit $s; elif test $s -ne 0; then echo ${q(`${what}: exited`)} "$s"; rc=$s; fi`), "exit $rc"].join("\n"), home);
}

/**
 * Every boot's hooks, in order. A copy of the image's own settings and plugin records is kept before the dotfiles pull,
 * when the owner synced a settings.json or a bundle, and the owner's setup follows the pull, so theirs wins over the
 * layer's. The agents' logins follow both, whose files may replace theirs, then the git identity, and the core starts
 * last, so its terminals get what they set. Those steps after the pull are one hook, the last, which spares the boot a
 * guest command and a login shell for each, and none of which a template boot's checkout reads, so the controller runs
 * that checkout beside it (src/pylon-vm/runtime.ts).
 */
export function bootHooks(boot: Pick<BootInputs, "dotfiles" | "gitIdentity" | "network" | "ownerSetup">): string[] {
  const granted = (harness: SessionHarness) =>
    agentKinds[harness].signIn?.grants.some((grant) => boot.network.secrets.some((s) => s.name === grant.name && (s.owner !== true || agentKinds[harness].shared))) ?? false;
  // On a shared install only the owner's own secrets fill `${NAME}` references; on a solo install, where every grant is
  // the project's (none marked `owner`), project grants satisfy them too. Login grants (`ownerOnlyNames`) never do.
  const shared = ownerBoot(boot);
  const ownSecrets = boot.network.secrets.flatMap((grant) => (!shared || grant.owner === true) && !ownerOnlyNames.includes(grant.name) ? [grant.name] : []);
  const owner = boot.ownerSetup;
  return [
    ...owner !== undefined && needsOwnerSetupKeep(owner) ? [asUserIn(ownerSetupKeep(), home)] : [],
    dotfilesPull(boot.dotfiles),
    inOrder([
      ...owner === undefined ? [] : [{ what: "own setup", script: ownerSetupHook(owner, ownSecrets) }],
      ...sessionHarnessSchema.options.flatMap((harness) => {
        const login = launchers[harness]?.login;
        return login !== undefined && granted(harness) ? [{ what: `${harness} login`, script: login }] : [];
      }),
      ...boot.gitIdentity === undefined ? [] : [{ what: "git identity", script: `git config --global user.name ${q(boot.gitIdentity.name)} && git config --global user.email ${q(boot.gitIdentity.email)}` }],
      { what: "herdr-core", script: coreStart },
    ]),
  ];
}

/**
 * The parts of the owner's bundle that a boot writes before its hooks, from the node's artifact store `store`, which
 * `where` names. A first boot (`first`) on a node that lacks the bundle fails, naming it. Any other boot on such a node
 * is handed none, and its hook applies the copy the pylon's disk unpacked.
 */
export async function ownerBundleParts(boot: Pick<BootInputs, "ownerSetup">, store: Pick<ArtifactDirectory, "readBundle"> | null, first: boolean, where: string): Promise<OverlayFile[]> {
  const bundle = boot.ownerSetup?.bundle;
  if (bundle === undefined) return [];
  const archive = store === null ? null : await store.readBundle(bundle.id);
  if (archive !== null) return bundleParts(bundle.id, archive);
  if (first) throw new JobFailure("artifact-missing", `bundle ${bundle.id} of ${boot.ownerSetup!.person} is not in ${where}`);
  return [];
}

/**
 * Records what the pylon booted at as refs/nexus/base, which the Changes view diffs against (checkout-files.ts): the
 * commit it checked out, or the empty tree of an empty repository, which has no commit.
 */
const recordBase = (repo: string, object: string) => `git -C ${q(repo)} update-ref refs/nexus/base ${object}`;

/**
 * Runs as root from the workspace once, on a fresh disk or in a template build. 20-minute limit.
 * A clone fetches and checks out. An empty repository is only initialized, so a scratch pylon fetches nothing.
 */
function setupCommands(repo: RepoInit, preSetup: string | null): string[] {
  return [
    `chown user:user ${q(workspaceDir)}`,
    asUserIn(repoInitCommand(repo), workspaceDir),
    ...(preSetup === null ? [] : [asUserIn(`bash -c ${q(preSetup)}`, checkoutDir)]),
    asUserIn("if test -e .nexus/setup; then ./.nexus/setup; fi", checkoutDir),
  ];
}

/** Makes the pylon's checkout at `dir` on its first boot. Tests run it to make a checkout as a pylon does. */
export function repoInitCommand(repo: RepoInit, dir = checkoutDir): string {
  switch (repo.kind) {
    case "clone": {
      const [git, commit] = [`git -C ${q(dir)}`, q(repo.checkout.commit)];
      return `git init --quiet ${q(dir)} && ${git} remote add origin ${q(repo.url)} && ${fetchBranch(git, repo.checkout.branch)}`
        + ` && { ${git} cat-file -e ${commit}^{commit} 2>/dev/null || ${git} fetch --quiet origin ${commit}; }`
        + ` && ${git} checkout --quiet -B ${q(repo.checkout.branch)} ${commit} && ${recordBase(dir, "HEAD")}`;
    }
    case "empty": return `git init --quiet --initial-branch=${q(repo.branch)} ${q(dir)} && ${recordBase(dir, `"$(git -C ${q(dir)} hash-object -t tree -w /dev/null)"`)}`;
  }
}

/**
 * A pylon's checkout fetches its own branch, and its commit when no fetched branch has it, never every branch: on
 * 2026-11-13 a repository's media branch of several GiB filled a fresh pylon's 10 GiB disk during its fetch. The remote
 * keeps git's own fetch refspec, so a push records its remote-tracking branch and `git fetch origin <branch>` brings any
 * other. A branch the remote no longer has leaves only the commit to fetch.
 */
const fetchBranch = (git: string, branch: string) =>
  `{ ${git} fetch --quiet origin ${q(branch)} || echo ${q(`setup: no fetch of ${branch} from origin, so only its commit is fetched`)}; }`;

/** What a template boot's checkout exits with when the remote it fetched does not have its commit, which no retry changes. */
export const commitMissing = 66;

/**
 * The setup of a pylon booted from a template, run once: the template's clone moves to the pylon's remote and commit.
 * A commit no branch has is fetched by itself, and one the remote says it does not have, as after a force-push took it
 * off the branch, exits `commitMissing`. Any other failed fetch may pass. Tests run it in `dir` to check out as a pylon does.
 */
export function templateCheckout({ url, checkout }: CloneRepo, dir = checkoutDir): string {
  const [commit, git] = [q(checkout.commit), `git -C ${q(dir)}`];
  const tracking = q(`refs/remotes/origin/${checkout.branch}^{commit}`);
  return [
    `templateCommit=$(${git} rev-parse HEAD)`,
    `${git} remote set-url origin ${q(url)}`,
    // Skip the network fetch when the template already has this branch's tracking ref at the target commit.
    `{ test "$(${git} rev-parse --verify --quiet ${tracking})" = ${commit} || ${fetchBranch(git, checkout.branch)}; }`,
    `{ ${git} cat-file -e ${commit}^{commit} 2>/dev/null || fetched=$(${git} fetch --quiet origin ${commit} 2>&1) || { echo "$fetched"; case $fetched in *"not our ref"*|*"unadvertised object"*) echo ${q(`${checkout.commit} is not on ${url}`)}; exit ${commitMissing};; esac; exit 1; }; }`,
    `${git} checkout --quiet -B ${q(checkout.branch)} ${commit} && ${recordBase(dir, "HEAD")}`,
    `checkoutCommit=$(${git} rev-parse HEAD)`,
    `if test "$templateCommit" != "$checkoutCommit" && ! test -e ${q(`${dir}/.nexus/resume`)}; then echo "setup: template checkout $templateCommit -> $checkoutCommit; no .nexus/resume: dependencies may be stale. Refresh dependencies for this commit before running tests."; fi`,
  ].join(" && ");
}

/**
 * The setup a boot's new disk runs once, as root from the workspace. `retry` marks a template boot's, which is only
 * Nexus's checkout and fails for reasons that pass, such as a fetch during an outage.
 */
export function diskSetup(boot: BootInputs & { source: { kind: "fresh" | "template" } }): { commands: string[]; retry: boolean } {
  switch (boot.source.kind) {
    case "fresh": return { commands: setupCommands(boot.repo, boot.source.preSetup), retry: false };
    case "template":
      if (boot.repo.kind === "empty") throw new JobFailure("invalid", `${boot.pylonId} boots from template ${boot.source.template}, but its project is scratch, which has no template`);
      return { commands: [asUserIn(templateCheckout(boot.repo), checkoutDir)], retry: true };
  }
}

export const templateSetup = ({ repo, preSetup }: Pick<TemplateBuildInputs, "repo" | "preSetup">) =>
  setupCommands({ kind: "clone", url: repo.url, checkout: { branch: repo.branch, commit: repo.commit } }, preSetup);

/** Every boot from a disk runs it, each wake and a template boot after its checkout, as root from the workspace. */
export const resumeCommands: readonly string[] = [asUserIn("if test -e .nexus/resume; then ./.nexus/resume; fi", checkoutDir)];

/**
 * What a boot fails with when its setup, which exited `exitCode` if known, failed on a disk that holds nothing of the
 * user's, which its backend therefore removed. A template boot's checkout (`retry`) boots from the template again on
 * the job's retry, unless its commit is missing from the remote. A fresh boot's failure stays final, and a human retry
 * boots the pylon fresh.
 */
export function setupRemoved(pylonId: PylonId, retry: boolean, startupError: string, logTail: string, exitCode?: number): JobFailure {
  if (retry && exitCode === commitMissing) return new JobFailure("setup-failed", `${pylonId}: ${startupError}. Its commit is not on its remote, so it was removed, and no retry can check it out`, logTail);
  if (!retry) return new JobFailure("setup-failed", `${pylonId}: ${startupError}. Its instance had no checkpoint, so it was removed, and a retry boots the pylon fresh`, logTail);
  return new JobFailure("backend", `${pylonId} could not check out its commit on its template's disk, so it was removed and boots from the template again: ${startupError}`, logTail);
}
