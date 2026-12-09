/**
 * The pylon boot policy, for every backend: what each boot runs before setup or resume, the setup a new disk runs
 * once, and the resume each boot from a disk runs. The pylon VM backend hands these commands to its instance's
 * controller (src/pylon-vm/runtime.ts), which runs each as root, and the Docker double runs them in its container.
 */
import { shellQuote as q } from "../foundation/shell.ts";
import { asUser, coreStartMs, ensureCore, hookFailsBoot, type GuestCommand, type GuestStep } from "../guest-contract.ts";
import { JobFailure } from "../protocol/jobs.ts";
import type { PylonId } from "../foundation/ids.ts";
import { ownerBoot, type BootInputs, type CloneRepo, type OverlayFile, type RepoInit } from "../protocol/spawn.ts";
import type { TemplateBuildInputs } from "../protocol/images.ts";
import { harnesses, harnessIds, harnessLoginCommand, signInGranted } from "../protocol/harnesses.ts";
import { ownerOnlyNames } from "../protocol/secret-grants.ts";
import { bundleParts, needsOwnerSetupKeep, ownerSetupHook, ownerSetupKeep } from "./owner-setup.ts";
import type { ArtifactDirectory } from "../image/artifacts.ts";
import { bakedDotfilesDir, checkoutDir, dotfilesDir, home, workspaceDir } from "../../images/pylon/nexus-contract.ts";

/** A login shell as `user`, in `cwd`, as one command string, for the Docker backend's container execs. */
export const asUserIn = (script: string, cwd: string) => asUser(`cd ${q(cwd)} && ${script}`).map(q).join(" ");

/** A structured guest command as `user` in `cwd`, for the pylon-vm controller's direct privilege drop. */
const asUserCmd = (script: string, cwd: string): GuestCommand => ({ user: "user", script, cwd });

/** Formats a structured guest command as a root shell command string, for the Docker backend. */
export function toShellCommand(step: GuestStep): string {
  if (typeof step === "string") return step;
  if (step.user === "user") return asUserIn(step.script, step.cwd ?? home);
  if (step.user !== undefined) {
    const body = step.cwd === undefined ? step.script : `cd ${q(step.cwd)} && ${step.script}`;
    return ["runuser", "-l", step.user, "-c", body].map(q).join(" ");
  }
  return step.cwd === undefined ? step.script : `cd ${q(step.cwd)} && ${step.script}`;
}

/**
 * Every boot, as user, before setup or resume. A failed or slow pull keeps what the disk has, which is the
 * image's baked copy until a pull succeeds. A boot without a dotfiles repository pulls nothing and keeps it too. Then the layer's install runs.
 * Each step's outcome (pull, install) is one `dotfiles:` line in the pylon's log, and none fails the boot. The remote is asked
 * for the ref's commit first, and a disk already at it fetches nothing: on 2026-11-30 a fetch that brought nothing took 2.5 to 3.7 s
 * of a boot, and the question 0.5 s. Any other answer, as none, several refs or a tag's own object, fetches. Both have their own
 * limits, so the fork's 120 s hook deadline never cuts off what follows them.
 */
function dotfilesPull(dotfiles: BootInputs["dotfiles"]): GuestCommand {
  const at = `$(git -C ${dotfilesDir} rev-parse --short HEAD 2>/dev/null || echo nothing)`;
  const pull = dotfiles === undefined ? [`echo 'dotfiles: no repository is set, keeping' "${at}"`] : [
    `if test "$(timeout 10 git ls-remote ${q(dotfiles.repo)} ${q(dotfiles.ref)} 2>/dev/null | cut -f1)" = "$(git -C ${dotfilesDir} rev-parse HEAD 2>/dev/null || echo nothing)"`,
    `then echo ${q(`dotfiles: ${dotfiles.repo} ${dotfiles.ref} is still at`)} "${at}"`,
    `elif timeout 60 git -C ${dotfilesDir} fetch --quiet --depth 1 ${q(dotfiles.repo)} ${q(dotfiles.ref)} && git -C ${dotfilesDir} checkout --quiet --detach FETCH_HEAD`,
    `then echo ${q(`dotfiles: pulled ${dotfiles.repo} ${dotfiles.ref} at`)} "${at}"`,
    `else echo ${q(`dotfiles: the pull of ${dotfiles.repo} ${dotfiles.ref} failed, keeping`)} "${at}"`,
    "fi",
  ];
  return asUserCmd([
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
function inOrder(steps: readonly { what: string; script: string }[]): GuestCommand {
  return asUserCmd(["set +e", "rc=0", ...steps.map(({ what, script }) =>
    `(${script}\n); s=$?; if test $s -eq ${hookFailsBoot}; then exit $s; elif test $s -ne 0; then echo ${q(`${what}: exited`)} "$s"; rc=$s; fi`), "exit $rc"].join("\n"), home);
}

/**
 * Every boot's hooks, split explicitly into `beforeSetupHooks` (must complete before setup) and `besideSetupHooks`
 * (may run concurrently with a retryable template checkout). A copy of the image's own settings and plugin records is
 * kept before the dotfiles pull when the owner synced a settings.json or a bundle, and the owner's setup follows the
 * pull, so theirs wins over the layer's. The agents' logins follow both, then the git identity, and the core starts
 * last, so its terminals get what they set.
 */
export function bootHookSpecs(boot: Pick<BootInputs, "dotfiles" | "gitIdentity" | "network" | "ownerSetup">): {
  beforeSetupHooks: GuestCommand[];
  besideSetupHooks: GuestCommand[];
} {
  // On a shared install only the owner's own secrets fill `${NAME}` references; on a solo install, where every grant is
  // the project's (none marked `owner`), project grants satisfy them too. Login grants (`ownerOnlyNames`) never do.
  const shared = ownerBoot(boot);
  const ownSecrets = boot.network.secrets.flatMap((grant) => (!shared || grant.owner === true) && !ownerOnlyNames.includes(grant.name) ? [grant.name] : []);
  const owner = boot.ownerSetup;
  return {
    beforeSetupHooks: [
      ...owner !== undefined && needsOwnerSetupKeep(owner) ? [asUserCmd(ownerSetupKeep(), home)] : [],
      dotfilesPull(boot.dotfiles),
    ],
    besideSetupHooks: [
      inOrder([
        ...owner === undefined ? [] : [{ what: "own setup", script: ownerSetupHook(owner, ownSecrets) }],
        ...harnessIds.flatMap((harness) => {
          const login = harnessLoginCommand(harness);
          return login !== undefined && signInGranted(harnesses[harness], boot.network.secrets) ? [{ what: `${harness} login`, script: login }] : [];
        }),
        ...boot.gitIdentity === undefined ? [] : [{ what: "git identity", script: `git config --global user.name ${q(boot.gitIdentity.name)} && git config --global user.email ${q(boot.gitIdentity.email)}` }],
        { what: "herdr-core", script: coreStart },
      ]),
    ],
  };
}

/** All boot hooks formatted as root shell strings, in order, for the Docker backend. */
export function bootHooks(boot: Pick<BootInputs, "dotfiles" | "gitIdentity" | "network" | "ownerSetup">): string[] {
  const { beforeSetupHooks, besideSetupHooks } = bootHookSpecs(boot);
  return [...beforeSetupHooks, ...besideSetupHooks].map(toShellCommand);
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
 * Structured setup steps run once on a fresh disk or in a template build. 20-minute limit.
 * A clone fetches and checks out. An empty repository is only initialized, so a scratch pylon fetches nothing.
 */
function setupCommandSpecs(repo: RepoInit, preSetup: string | null): GuestCommand[] {
  return [
    { script: `chown user:user ${q(workspaceDir)}` },
    asUserCmd(repoInitCommand(repo), workspaceDir),
    ...(preSetup === null ? [] : [asUserCmd(`bash -c ${q(preSetup)}`, checkoutDir)]),
    asUserCmd("if test -e .nexus/setup; then ./.nexus/setup; fi", checkoutDir),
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
 * Structured setup steps a boot's new disk runs once. `retry` marks a template boot's, which is only
 * Nexus's checkout and fails for reasons that pass, such as a fetch during an outage.
 */
export function diskSetupSpecs(boot: BootInputs & { source: { kind: "fresh" | "template" } }): { commands: GuestCommand[]; retry: boolean } {
  switch (boot.source.kind) {
    case "fresh": return { commands: setupCommandSpecs(boot.repo, boot.source.preSetup), retry: false };
    case "template":
      if (boot.repo.kind === "empty") throw new JobFailure("invalid", `${boot.pylonId} boots from template ${boot.source.template}, but its project is scratch, which has no template`);
      return { commands: [asUserCmd(templateCheckout(boot.repo), checkoutDir)], retry: true };
  }
}

export function diskSetup(boot: BootInputs & { source: { kind: "fresh" | "template" } }): { commands: string[]; retry: boolean } {
  const spec = diskSetupSpecs(boot);
  return { commands: spec.commands.map(toShellCommand), retry: spec.retry };
}

export const templateSetupSpecs = ({ repo, preSetup }: Pick<TemplateBuildInputs, "repo" | "preSetup">): GuestCommand[] =>
  setupCommandSpecs({ kind: "clone", url: repo.url, checkout: { branch: repo.branch, commit: repo.commit } }, preSetup);

export const templateSetup = (inputs: Pick<TemplateBuildInputs, "repo" | "preSetup">): string[] =>
  templateSetupSpecs(inputs).map(toShellCommand);

/** Structured resume commands run on every boot from a disk (each wake and a template boot after its checkout). */
export const resumeCommandSpecs: readonly GuestCommand[] = [asUserCmd("if test -e .nexus/resume; then ./.nexus/resume; fi", checkoutDir)];

/** Every boot from a disk runs it, each wake and a template boot after its checkout, as root from the workspace (Docker). */
export const resumeCommands: readonly string[] = resumeCommandSpecs.map(toShellCommand);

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
