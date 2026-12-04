# Multiplayer arc: handoff to the office machine

This page is for the machine that reaches the office machine, where the pilot runs. It lists, in order, what has to be done there, and then where the rest of the arc stands. [The plan](multiplayer-plan.md) stays the source for what each slice is. The three office pages hold the commands and the facts in full, and this page links to them instead of repeating them.

This repository is public. Keep every output from the office in a private note, and write no machine, person or company name into a file here.

## Where the arc stands on 2026-12-01

| What | State |
| --- | --- |
| `multiplayer` | Contains the rehearsal fixes (`#764`), start-time fix (`#766`), `main` synced through `0090722f` (`#765`, `#767`, `#768`–`#773`), a clean base pylon image (`#776`), Claude slash commands + Codex skills + Stow symlinks in `nexus setup sync` (`#777`, `#779`), and direct Claude prompts without `/poteto-mode` on shared installs (`#778`) |
| Slices merged | 36 of 37: `mp-00` to `mp-11` and `mp-13` to `mp-36` |
| The pilot set | Every slice of it is merged |
| Building now | Nothing |
| Not started | `mp-12`, which waits for the organisation owner |
| The plan's boxes | 217 of 294 ticked. `ops-2`, `ops-3` and the pilot are at 0 of 23 |
| Rehearsed | On 2026-11-30 and 2026-12-01, as a real install with VM pylons and one person. Not on the office machine |

The code for the pilot is done. Nothing has run on the office machine yet. A rehearsal on 2026-11-30 installed `multiplayer` on a machine like it and ran the checks that one person can run, and the next section has what it showed. Of the 36 merged slices, 17 have an open Live box. The rehearsal ticked none of them, because the plan asks for the office machine or a second person in most.

## What the rehearsal of 2026-11-30 showed

The rehearsal ran on a virtual machine on the operator's own computer and own tailnet: Fedora Server 44 with SELinux enforcing and firewalld, 8 CPUs, 14 GiB, and KVM inside it, so its pylons were real VM pylons. It followed steps 1 to 3 and 6 to 9 of this page with one person, the operator as admin, and a private scratch repository. The node joined the tailnet without a tag. The install's one model login was a made-up API key, so no failure judgment could run.

Before it, every check script of the two-person stack ran against the head of `multiplayer` on Docker pylons, which nobody had done for the merged whole.

### What held

- **Steps 1 to 3.** The firewall check named the zone of `tailscale0` and exactly the ports 7470, 7443 and 7480, and passed after its two printed lines. Docker added a zone of its own for `docker0` and left the default zone alone. Under SELinux, systemd ran the Node from `/usr/local` after `restorecon`. The whole rehearsal logged no SELinux denial.
- **Step 6.** `--person <login>=admin --release-branch multiplayer` installed without a question in its non-interactive form, and `nexus doctor` reported no failed check. `--person` added an engineer with a cap, `--remove-person` removed them, and each restarted the control plane with `systemctl`. Removing the only admin was refused.
- **A pylon acts as its owner.** `gh api user` named the operator, the token variables held placeholders, a commit carried the operator's name and address, the remote was HTTPS, and SSH to GitHub failed. A pull request opened from the pylon had the operator as its author.
- **The guard.** Of 84 probes from inside a VM pylon, none reached a merge, an approval or a move of the default branch. `gh pr review --approve` and `gh pr merge` on a pull request were refused, with the refusals in the pylon's log. Five downloads from `github.com` releases returned 200 once the project's hosts held the three redirect hosts of step 8.
- **No landing.** `nexus land` was refused with the message that an engineer merges on GitHub.
- **Pylon agents only.** A start without an agent was refused and named Claude Code. A start without stored logins was refused and named both login commands.
- **The cap.** With a cap of two, a third start was held, its reason named the two running threads, and it booted 14 s after one of them was archived.
- **A person's own host and secret.** A new pylon reached the host with the secret swapped in at the edge, an older pylon did not, and `nexus own` and `nexus people` listed names and no value.
- **A template of a private repository,** which is check 8. The build cloned with the node's `GH_TOKEN`, the next start came from the template, and the template's disk held no copy of the token.
- **A review on a shared install,** which is the box of `mp-17`. The reviewer was a Claude worker owned by the builder's owner, and no second reviewer started.
- **The setup sync** of `mp-19` and `mp-20`. A pylon started after `nexus setup sync` held the config files, 23 skills and the enabled plugins, and no credential.
- **The backup and its restore** of `mp-29`, with `systemctl`. The restore printed `restored` for the files, `people` and `setups`, the logins were as before, a host added after the backup was gone, and a new pylon booted.
- **The two-person stack.** Of 24 runs of its check scripts, 19 passed the first time. Four more passed once the script, or the machine it ran on, was put right: `logins-check`, `bundle-check`, `review-line-check` and `reads-check`. The last one is named under [What it could not show](#what-it-could-not-show).

### What it found, fixed in the same pull request as this section

- **No image could be built.** Gondolin's Alpine now installs kernel 6.18.65, and `images/pylon/pins.json` pinned 6.18.58, so `nexus image build` stopped at its kernel step on `multiplayer` and on `main`. The pin is moved. With it the image built in 140 s, and pylons of 3 GiB and 4 GiB booted on that kernel.
- **The nightly backup never ran on Fedora.** `/var/backups` does not exist there, and the unit made its folder too late for systemd 259, which builds the unit's sandbox first and failed with `226/NAMESPACE`. The installer now makes `/var/backups/nexus`. On an install from before this fix, run `sudo mkdir -p -m 0700 /var/backups/nexus` once.
- **Two packages Fedora Server lacks.** Node from the archive needs `libatomic`, and the image build needs `lz4`. Step 1 now names both. The installer's check used to say it found no Node when Node was there and could not load. It now prints the loader's message.
- **`nexus exec` reads no profile.** It runs its line with `sh -c`, and a pylon gets its tokens from its profile. So a check that reads a token through `nexus exec` saw none, and `gh` said it was not logged in. The commands on the two office pages now run inside `bash -lc`.
- **Three check scripts were out of date.** `logins-check` and `reads-check` had not followed `mp-13` and `mp-16`, and `codex-check install` called a command that does not exist and read the token without a login shell. `reads-check` also waited 20 minutes for a pylon to pause. The stack now takes `NEXUS_VERIFY_IDLE=<seconds>`, and the check runs in under four minutes.

### What it found, not fixed

- **The local account finding of step 7 is real.** On the rehearsal machine an ordinary account got 200 from the probe, then ran a command inside the operator's pylon, with the pylon's token placeholders in its environment. Inside the guard, that account can act at GitHub as the pylon's owner and spend their Claude subscription. The same account read the list of threads from the control plane. Step 7 has what follows for tomorrow.
- **A review with a cap of two waits about ten minutes.** The builder's pylon and the reviewer's fill the cap, so the review's check pylon was held until the builder's pylon paused for idleness. A cap of three lets the three run together. Step 8 has the decision.
- **For the first minute after an install,** `deploy/install.sh --check` says `nexus-deployer.service` failed its last run. The deployer's first run came before the control plane listened. It clears at the next run of the timer.
- **A failed image build leaves its `.partial` folder** under the node's artifacts until an image of the same name is built again. Nexus's cleanup never lists it. One of 1.7 GiB sat on the operator's node for five weeks.

### How long a pylon takes to start

Each number below is from the rehearsal machine (Fedora Server 44 with KVM inside KVM, 2 CPU / 3 GiB pylons, minimal setup script). The office machine runs KVM directly and has no external dotfiles repository, so starts and wakes there should be faster still.

| Case | Before (`2026-11-30`) | After (`main` sync `#768`–`#773` + clean base image `#776`) |
| --- | --- | --- |
| A start from a template (warm standby hit) | 21.0 to 22.4 s, median 21.4 s | **3.5 to 3.8 s** to `running` (including unpacking a 730 KB gzipped setup bundle), **~11.3 to 11.5 s** to first reply |
| A start from a template (cold standby miss) | 21.0 to 22.4 s | **6.7 to 7.4 s** to `running`, **14.5 to 15.4 s** to first reply |
| A wake of an archived pylon | 17.1 to 17.8 s | **10.1 s** to `running` on nested KVM with the rebuilt image (cached CA trust in `images/pylon/rootfs-init.sh`) |

The final 2026-12-01 rehearsal on the Fedora 44 VM also built and rolled out the clean base image (`#776`), verified zero leaked operator plugins/skills/`pi` packages and all 8 Nexus hooks intact, confirmed direct Claude prompts without `/poteto-mode` (`#778`), and unpacked a full GNU Stow developer bundle (`#777`, `#779`) inside a live VM pylon with `0` SELinux AVCs and `nexus doctor` clean (`0 failed, 0 warned, 14 ok`).

On bare-metal KVM with the newly built image (Gondolin `0.14.0` + cached CA trust), a template start with a real repository reached Claude interactive in **6.7 to 7.6 s** (`first-reply` **9.1 to 9.7 s**, including an external dotfiles fetch that a shared install skips) and an archived wake reached interactive in **6.0 s**.

**Standby pool defaults to keep in mind at the office (Step 8):** the probe now keeps up to `NEXUS_STANDBY_VMS=2` air-gapped warm-standby template VMs (20-minute idle TTL, skipped automatically when host `MemAvailable < 2 GiB`, plus `NEXUS_WARM_DAEMONS=1` pre-warmed controller). Standby VMs carry zero secrets or network allowlists until claimed (`mutableNetworkOptions` swaps in the thread's allowlist, secrets, and GitHub guard atomically on claim). When testing memory sizing and the per-person cap in step 8, check whether standby slots should stay at `2`, drop to `1`, or be set to `0` via `NEXUS_STANDBY_VMS` on the probe unit.

The company repository's clone and setup script are the unknown. A template skips both. A fresh boot pays both in full, and by the design of `mp-18` every branch but the default one boots fresh. Step 8 times both on the office machine.

### What it could not show

- **A second person.** Nobody but the operator was on the rehearsal install. Whether B is kept out of A's thread, and whether each of two pylons gets its owner's logins, ran on the two-person stack only, with Docker pylons and made-up identities. Whether A's agent can approve B's pull request has run nowhere, because every run so far had one GitHub account.
- **A tagged node.** The rehearsal node was a device of the admin's own login. `ops-2` gives the office machine a tag.
- **The company repository,** its size, its setup script and its branch rules. The scratch repository has no branch rule.
- **A ChatGPT sign-in.** The harness login and `nexus login chatgpt` both need a sign-in in a browser, and no token on the rehearsal machine stands for either. Check 9 and every failure judgment are open.
- **The push limit of 3 s.** A push of 5 MiB took 4.8 to 5.4 s from the pylon and 3.0 to 3.3 s from the rehearsal machine outside any pylon, whose own network is slow. So the pylon's path cost about 1.9 s there, and the box needs the office's network.
- **One check script of the two-person stack.** `show-owner-check` passed every assertion and then failed at its screenshot, because the `playwright-cli` on that machine takes no session name.

## What tomorrow needs that only the office has

Everything below waits for something the rehearsal machine did not have. The steps after this section put them in order.

| What | What it needs | Step |
| --- | --- | --- |
| The software, the firewall rule and the SELinux check | `sudo` on the office machine | 1 to 3 |
| The node's tag, the engineers' grant, MagicDNS and certificates | A merged change to the company tailnet's policy | 4 |
| The policy for fine-grained tokens, and one real token | An owner of the organisation, or their settings page | 5 |
| The branch rules, the bypass lists and the rule for approval after a push | Read access to the company repository's settings | 5 |
| The approval of the GitHub App, which is all `mp-12` waits for | An owner of the organisation | 5 |
| A Claude token from the team subscription | A laptop signed in to that subscription | 5 |
| The install and the image | The office machine, and a browser for the harness sign-in | 6 |
| The local account check | An ordinary account on the office machine | 7 |
| The pylon size, the start times and the cap | The company repository in a pylon on the office machine | 8 |
| The checks with two people | A second engineer with a laptop on the tailnet | 9 |
| Codex on a ChatGPT login, which is check 9 | A real ChatGPT account and a browser | 9 |
| The pilot | Two engineers and a week | 10 |

## What the late slices change on the office machine

Twelve slices merged after the steps below were first written, and each changes what the office machine does:

- `mp-19` gives each engineer `nexus setup sync`. It copies their Claude Code and Codex config files (including `~/.claude/rules/**/*.md` and `~/.claude/commands/**/*.md`), without credentials, into every pylon they start afterwards. A pylon keeps the files of its start for life. The engineer's own hooks are left out. The sync prints which keys it left out.
- `mp-20` makes the same sync carry the Claude Code plugins the engineer enabled, the skills in `~/.claude/skills`, and the Codex skills in `~/.codex/skills` and `~/.agents/skills` (including GNU Stow–style symlinked skill files, `#779`), as one bundle of text files of at most 16 MiB and 4096 files. The base pylon image on `multiplayer` ships clean (only Nexus's own Claude hooks baked into `~/.claude/settings.json`, `#776`), and shared installs send Claude prompts directly without prepending `/poteto-mode` (`#778`), so every engineer starts from a blank slate and brings their own plugins, skills, and commands via `nexus setup sync`. A file that is not text is left out, and the sync prints its path. A plugin's own hooks run in the pylon. A start puts its owner's bundle on the node first, so a node whose probe is older than the control plane refuses the start until it is upgraded.
- `mp-26` holds a review's reviewer and check pylons in the same line as every other start. A review on a full machine waits its turn, ranked by its builder's owner.
- `mp-23` holds a start that does not fit and boots it when room frees, which may be hours later. It adds a registry migration. A control plane from before it refuses the migrated registry, so going back past it means restoring the registry from before.
- `mp-29` puts `people` and `setups` into the daily backup, so a backup now holds every engineer's tokens. A restore makes both folders exactly what the backup holds, so a person added since the backup keeps no tokens. A release from before `mp-29` refuses a backup taken after it, until those age out after 7 days.
- `mp-32` gives a place that a person's cap frees to the pylon of theirs that waited longest. A start keeps its place across a restart of the control plane. A held wake counts from the restart.
- `mp-33` saves the moment a reviewer's pylon left the line with its review, so a restart no longer gives a waiting reviewer its three hours again.
- `mp-30` archives, at each start of the control plane, every open thread whose owner is no longer in `people`. Their pylons stop and the node forgets their tokens. `--remove-person` restarts the control plane, so it needs no step by hand. A login left out of `people` by mistake loses its open threads the same way. Add it back and unarchive them. Its stored logins stay, because only `--remove-person` deletes them.
- `mp-31` drops a setup bundle from a node, without a question, once no pylon names it and it is no person's current bundle. One case stayed open, which `mp-36` closes.
- `mp-36` closes that case in the node's probe. A drop request that the control plane gave up on may still run on the node. It now skips a bundle that a start put, or a move copied, after the request reached the probe. Before, it deleted the bundle and that pylon's first boot failed. A node with an older probe has no such fence, so upgrade every node's probe with the control plane.
- `mp-35` gives a template build on a shared install the project's `GH_TOKEN`, from the value the node holds, and no other secret. The build may read from GitHub and write nothing. A node that holds no value fails the build with a message that names the secret, and the next start builds again. A node with an older probe fails the build as before.
- `mp-13` lets each engineer sign in with `nexus login chatgpt` and run Codex in their own pylons on their own ChatGPT login. The control plane keeps the token that rotates and hands each pylon its owner's access token. Codex runs without its own approvals or sandbox, because the pylon is the sandbox, so the guard of `mp-15` is what holds it. A pi session is refused on a shared install. The image now holds Codex, so build and roll out the image again on an install from before it. A probe from before it signs pi in on the owner's grant and refuses a Codex session, so upgrade every node's probe with the control plane. No real sign-in and no real refresh has run. [Check 9](multiplayer-office-checks.md#9-codex-on-an-engineers-chatgpt-login) is its live box.

## What to do from the machine that reaches the office machine

Do the steps in this order. Each names the plan box it meets. Where the rehearsal ran a step, the step says what it saw.

Before you leave for the office, confirm `origin/multiplayer` is pulled cleanly (both the rehearsal fixes and the `main` performance sync through `0090722f` are merged). The image built in step 6 will automatically pick up Gondolin `0.14.0`, the `6.18.65-0-virt` kernel pin, and the cached CA trust in `images/pylon/rootfs-init.sh`.

### 1. Put the software on

The office machine lacks QEMU, Node 26 and Docker, as [The software the installer needs](multiplayer-office-machine.md#the-software-the-installer-needs) records. A script on the machine does the three installs and waits for someone with `sudo` to start it. By hand they are:

- QEMU: `sudo dnf install -y qemu-system-x86-core qemu-img`.
- Node 26 from the official archive under `/usr/local`, as [Node 26 on Fedora](../deploy/README.md#node-26-on-fedora) describes. Fedora's own Node stays in `/usr/bin`.
- Two packages that Fedora Server lacks: `sudo dnf install -y libatomic lz4`. Without `libatomic` the archive's Node does not start. Without `lz4` the image build of step 6 fails after four minutes with `lz4: command not found`. The rehearsal found both.
- Docker with buildx from Docker's own Fedora repository.

Then get the branch and run the installer's check as root:

```sh
git clone --branch multiplayer https://github.com/ramtinJ95/nexus.git && cd nexus
sudo deploy/install.sh --check
```

Pass when the check names nothing missing but the firewall ports of step 2. Docker adds firewall zones of its own, so the firewall facts on the office machine page are from before it.

### 2. Open three ports to the tailnet

The machine's firewall closes the control plane's ports to the tailnet. The check of step 1 prints one `firewall-cmd` line for each closed port, 7470, 7443 and 7480, in the zone that applies to `tailscale0`. Run those lines, then run the check again. [A host firewall](../deploy/README.md#a-host-firewall) has the rule.

- Run only the lines the check prints. Do not move `tailscale0` into another zone, because other people's services on that machine are reached over the tailnet too.
- The rehearsal ran this on Fedora Server 44. The check printed two lines for the zone `FedoraServer`, one for the running firewall and one for the saved one, and passed after them. The office machine's zone may differ. If the check prints nothing while a laptop is still refused, that is a finding to bring back.
- Write the rule you ran into the first box of [`ops-3`](multiplayer-plan.md#ops-3-the-shared-install-runs-from-multiplayer).

### 3. Check that systemd can run the new Node under SELinux

The machine enforces SELinux. This check looks for the most likely failure, files from an archive that systemd may not execute:

```sh
sudo restorecon -R /usr/local
sudo systemd-run --wait --pipe /usr/local/bin/node --version
```

Pass when it prints the Node version. A denial shows in `sudo ausearch --input-logs -m avc -ts recent` (include `--input-logs` over non-interactive SSH so `ausearch` does not wait on stdin). On the rehearsal machine it printed the version, and the install and every pylon after it ran with no denial. The office machine has other software and its own policy, so run it there too.

### 4. Change the company tailnet

This is [`ops-2`](multiplayer-plan.md#ops-2-the-company-tailnet-tags-the-node-and-admits-the-engineers), and the change lives in the company's infrastructure repository. Do it before the install, as the plan orders it.

- Give the office machine its own tag. A tagged device has no user, so Nexus never takes it for a person.
- Grant the engineers' group that tag on the control plane's ports and the preview ports.
- Turn on MagicDNS and HTTPS certificates if they are off. The installer stops without them.

Two facts are still missing for it: which group in the tailnet policy holds the engineers, and who merges a change to that policy.

The rehearsal node had no tag, so a tagged node is still unseen. After the join, `tailscale status` on the office machine has to show the tag and no user for it, and `sudo deploy/install.sh --check` has to hold. Pass the last box of `ops-2` from a laptop in the group and from a device outside it.

### 5. Settle the tokens

These are checks 5 and 6 of [the office checks](multiplayer-office-checks.md#5-github), and no one has run them.

- **GitHub.** Read the organisation's policy for fine-grained personal access tokens, and test one real token. The pilot runs on those until the App exists. Give the token no Workflows permission. The guard does not read what a push holds, so in the rehearsal a push of a workflow file passed the guard, and GitHub refused it only because the token lacked that scope.
- **The App.** Ask an owner of the organisation for the approval `mp-12` waits for. [The GitHub App](multiplayer-office-checks.md#the-github-app-which-an-owner-of-the-organisation-approves) has the description to bring to them: what it is for, the three repository permissions, what it does not ask for, and the one open point about the App's own token. Bring back the owner's answer and who registers the App. A builder can start `mp-12` on a yes.
- **Approval after a push.** Read the two settings under "What the guard leaves to the repository" on that page. The guard lets an agent push to any branch that is not the default one, a colleague's approved branch included. Turn on the rule that asks for approval of the most recent push before the pilot.
- **Bots.** Confirm that no automation on the company repository merges or approves on a label or a comment, since the guard lets labels and comments through.
- **Claude.** [Check 6](multiplayer-office-checks.md#6-a-claude-token-from-the-team-subscription): a token from the team subscription works for Claude Code.

### 6. Install

```sh
sudo deploy/install.sh --person <your tailnet login>=admin --release-branch multiplayer
```

[A shared install](../deploy/README.md#a-shared-install) describes the flags. The login is the one `tailscale whois` prints for your laptop.

- The installer asks for the install's one model login. On a shared install it serves failure judgments only. The control plane stays stopped until it is signed in, as [Sign the harness in](../deploy/README.md#sign-the-harness-in) says.
- An image build needs the probe's user in the `docker` group, which equals root on that machine. The installer does not add it. That is the operator's decision, and [the README](../deploy/README.md#docker-access-for-the-image-build-nodes-probe) has the two commands.
- Build and roll out the image, as [Build the pylon image](../deploy/README.md#build-the-pylon-image) describes. Without the group, `nexus image build` fails with Docker's permission error. In the rehearsal the build took 140 s.
- Run the backup once with `sudo systemctl start nexus-backup`. Pass when it exits 0 and `nexus doctor` says the backup is verified. It failed on Fedora before the rehearsal's fix.
- Pass when `nexus doctor` from your laptop reports no failed check.

What the rehearsal saw of this step:

- The `--person` path ran on a machine with systemd, as did a later `--upgrade`.
- For the first minute `sudo deploy/install.sh --check` said `nexus-deployer.service` failed its last run. It cleared by itself at the timer's next run.
- The harness login was a made-up API key there. The sign-in in a browser, and every failure judgment after it, is first seen at the office.

### 7. Test the local account finding before any engineer stores a token

The probe takes a caller for the control plane by the tailnet identity of the connection alone. On a one-machine install the control plane is that machine, so an account on it that connects from the machine's own tailnet address passes as the control plane. The office machine has other people's accounts.

The rehearsal reproduced it. An ordinary account on the rehearsal machine, with no access to any Nexus file, got 200 from the command below. It then posted a command to the probe, and the command ran inside the operator's pylon with the pylon's token placeholders in its environment. Through that pylon the account can do at GitHub what the guard allows, as the pylon's owner, and spend the owner's Claude subscription. The control plane also answered that account's read of the thread list with 200, because the node's own address may read. The account could not read a stored token or a file of the control plane. The tag of step 4 does not change this by a reading of the code, because the probe compares the node's id and not its user.

As an ordinary user on the office machine, not `root` and not a Nexus user:

```sh
curl -s -o /dev/null -w '%{http_code}\n' "http://$(tailscale ip -4):7480/v1/node-health"
```

A 403 means the office machine differs from the rehearsal machine. Bring back why. A 200 is what the rehearsal saw. Then decide before step 8, where the first token goes on the machine:

- Wait for a slice that adds a key to the calls between the control plane and the probe, and store no token until it has merged. No such slice is in the plan yet.
- Or go on with the operator's own tokens only, if every account on that machine belongs to someone the operator would let act as them at GitHub. A second person's tokens wait for the slice either way.

Write the choice into `ops-3`.

### 8. Add the project and size the pylons

- Add the company project with an HTTPS repository URL. An SSH URL is refused on a shared install.
- A template build of a private repository needs a read-only `GH_TOKEN` that the node holds and the project grants. [Check 8](multiplayer-office-checks.md#8-a-template-build-of-a-private-repository) has the commands and is the live box of `mp-35`. Without the grant the build's clone fails, every pylon of the project boots fresh, and `nexus show` says so. Time one fresh boot and bring the number back, because it is what a missing template costs each start.
- A project's own `GH_TOKEN` reaches no engineer's pylon. Template builds clone with it. The answers of `nexus project add` and `nexus project show` say so.
- If work in a pylon downloads a release from `github.com`, the project's hosts need the host GitHub redirects to: `release-assets.githubusercontent.com`, `codeload.github.com` or `raw.githubusercontent.com`. `mp-25` lets the request through the guard and adds no host. In the rehearsal five such downloads got 403 from the allowlist without the hosts and 200 with them, in a pylon started after the change.
- Store your own tokens with `nexus login claude` and `nexus login github`, as [Each person's own tokens](../deploy/README.md#each-persons-own-tokens) describes.
- Boot one pylon, run the work an engineer's agent runs in it, and read the peak memory inside the guest. Set the project's pylon size from it.
- Time the starts, because a slow start is what every engineer meets first. Run each line three times and bring the numbers back.

  ```sh
  time nexus start --project <project> --claude "Answer with the single word ok." --watch
  time nexus start --project <project> --branch <a pushed branch that is not the default> --claude "Answer with the single word ok." --watch
  ```

  The first run of the first line boots fresh and builds the template, so `nexus show <thread>` says how it booted. Later runs come from the template. The second line always boots fresh, with the clone and the setup script in full. The rehearsal's numbers (down to `3.5–3.8 s` `running` / `~11.3 s` first reply on a warm-standby template hit, and `23–29 s` fresh with a minimal setup script) are in [How long a pylon takes to start](#how-long-a-pylon-takes-to-start). If a fresh boot of the company repository takes minutes, that is the cost of every branch but the default one, and it is a finding to bring back.
- Decide the cap. The machine fits three pylons of 8 GiB or six of 4 GiB. A cap of two lets one engineer hold two thirds of a machine that fits three. `--person <login>=engineer:1` sets a cap of one. A review needs room too. With a cap of two the rehearsal's review waited about ten minutes for its check pylon, until the builder's pylon paused for idleness. With a cap of three the builder, the reviewer and the check run together. With a cap of one a review cannot run beside its builder.

Write the size, how many fit, the start times and the cap into `ops-3`.

### 9. Run the checks after the install

[The checks after the install](multiplayer-office-acceptance.md) are eleven checks with a second person, on a scratch repository and never on the company monorepo. They meet the open Live boxes of `mp-01`, `mp-04`, `mp-07`, `mp-09`, `mp-10`, `mp-11`, `mp-14`, `mp-15`, `mp-16`, `mp-21`, `mp-22`, `mp-24` and `mp-25`.

Add the second person with `sudo deploy/install.sh --person <their tailnet login>=engineer`, on the office machine.

The rehearsal ran checks 1, 3, 5, 6, 7, 8 and 11 of that page, and the parts of 4 and 10 that one person can run, on VM pylons. All held but the 3 s push limit, which it could not judge. Checks 2 and 9, and every box that names B, are first seen at the office. Every command there that reads a token now runs inside `bash -lc`, so copy the lines as they are.

Three things that page does not cover yet:

- **`mp-17`.** As the owner of a thread with an open pull request, run `nexus review <thread>`. Pass when the reviewer is a Claude worker you own, its pylon holds your Claude token, and no second reviewer starts. The rehearsal saw all three with one person. Bring back how long the review waits under the cap you chose in step 8.
- **`--remove-person`.** Add a third login, store a token as that person if you can, then remove it. Pass when `systemctl` stops and starts `nexus-control`, the person's file under `/var/lib/nexus-control/people/` is gone, and their next call gets 403. Since `mp-30`, pass also when their open threads are archived and none of their pylons runs after the restart, which is the open Result box of `mp-30`. The rehearsal ran the path with `systemctl` for a login that had stored nothing and owned no thread. The removal of a person with tokens and open threads is still unseen.
- **The restore of `mp-29`.** With two people's tokens stored and one synced setup, run `sudo systemctl start nexus-backup`, add a third person and store a token as them, then follow [Restore a backup](../deploy/README.md#restore-a-backup) with that backup. Pass when the command prints `restored` for `people` and `setups`, `nexus logins` shows the first two people's logins as before, and the third person's file is gone. The rehearsal ran the restore command with `systemctl` and one person, and it held. That a person added after the backup loses their file is still unseen.

### 10. The pilot

[The pilot](multiplayer-plan.md#pilot-two-engineers-work-on-the-shared-install) is two engineers for one week, with nine pass lines.

## What to bring back

For each step: the command, its output with names taken out, and whether it passed. [What to bring back](multiplayer-office-checks.md#what-to-bring-back) lists the outputs of the office checks. The useful form is a pull request against `multiplayer` that ticks the boxes of `ops-2` and `ops-3` and records the facts on [the office machine page](multiplayer-office-machine.md), as the earlier office results did.

Decisions to take there, because only the office shows the facts:

| Decision | Depends on |
| --- | --- |
| The project's pylon size | The peak memory of step 8 |
| The cap of pylons a person | The size, how many fit, and whether a review may wait ten minutes for its check |
| Whether a token goes on the machine before the probe has a key | Who else has an account on the machine, as step 7 describes |
| Whether the probe's user joins the `docker` group | Who else has an account on the machine |
| Whether `mp-23` joins the pilot set | It does when the pylons are larger than 6 GiB |

## What the rest of the arc waits for

| Slice | State | Note |
| --- | --- | --- |
| `mp-13`, Codex inside a pylon | Merged, its live box open | The live box needs a real ChatGPT account and a node that runs VM pylons. `.claude/skills/verify-nexus/scripts/codex-check stack-real` proves the sign-in alone on the two-person stack first, with a real account. Nothing there can bring a real refresh forward |
| `mp-12`, GitHub App tokens | Waits for the organisation owner | A rotated token reaches a running pylon only after its probe restarts. An App token lasts 8 hours, so this slice adds the push on change |

This page said until 2026-11-30 that a template build uses the project's grants and the node's key. That was wrong. Until `mp-35` a template build got no secret on any install, and on a one-person install it still gets none. A run on the two-person stack that day, with a private repository over HTTPS, showed the build fail at its clone after 4 s and the next start boot fresh. The stack's Docker pylons get no secrets either, so the run did not show a VM pylon's fresh boot cloning on its owner's token. That is still open for the office.

Found on the way, with no slice in the plan yet:

- A held wake's place under the cap does not survive a restart. The registry keeps no moment a wake was asked for, so keeping it needs a registry migration. The builder of `mp-32` found it, and the operator chose to build without one.
- The local account finding of step 7, which the rehearsal reproduced. Its fix is a key on the calls between the control plane and the probe.
- A review's check pylon waits under a cap of two until the builder's pylon pauses, as step 8 describes. Nothing lets a review's own pylons go over its owner's cap.
- A failed image build's `.partial` folder stays on the node until an image of the same name is built again, and the cleanup never lists it.
- After every archive the pylon boots once more for about 13 s to read its token usage, then stops. An unarchive during that time took 22 to 26 s in the rehearsal, against 17 s otherwise. This is how a one-person install behaves too.
- The guard refuses a request that `gh` sends to GitHub's telemetry host after each command. The command itself works, and the refusal shows in the pylon's log.
- `review-line-check` sizes its pylons from the host's memory and needs that memory free. It failed while another virtual machine held 14 GiB of a 30 GiB host, and passed once that one stopped. `show-owner-check` needs a `playwright-cli` that takes a session name.
- While a ChatGPT sign-in is pending, for ten minutes at most, the control plane listens on port 1455 of its own loopback address, which the sign-in library opens for the browser's return. Another account on that machine can reach the port. It would need the pending sign-in's state to do anything with it. This comes from reading the code of `mp-13`, and nobody has tried it.
- That any 4xx answer to a token refresh means the ChatGPT login is gone for good is a guess of the builder of `mp-13`. A login marked broken by mistake needs `nexus login chatgpt` again.
- The dashboard still offers a new pi session on a shared install, where `mp-13` refuses it with a message.
- A `drop-artifact` job may name a setup bundle, and the probe runs it as a plain delete without the fence of `mp-36`. Nothing in the control plane sends that job today. Whatever starts to send it for bundles has to fence it too. The builder of `mp-36` read it in `src/protocol/jobs.ts` and `src/probe/run.ts`.
- A template whose build failed is not built again while its key is unchanged. The failed record has no age limit, so every start of that project on that node boots fresh until the setup, the image or the project's `GH_TOKEN` grant changes. The builder of `mp-35` read it in `src/control/templates.ts` and `src/control/template-builds.ts`. The one exception since `mp-35` is a build that failed for a missing `GH_TOKEN` value.
- The guard of an engineer's pylon refuses every Git LFS request, and the hosts that serve LFS objects are on no allowlist. A repository that uses LFS would not work in a pylon on a shared install. The builder of `mp-35` read it, and no run has shown it.
- The `api` probe gives two different medians for a cause nobody has found, so an `api` perf box is weak proof.
- `nexus show` of a pylon that failed before its first boot prints "started Ns ago and not booted yet. It boots once it has room" beside the failure. The run of 2026-11-30 showed it.
- A project's Claude grant still decides whether a second reviewer may run on Claude, though no pylon gets the grant on a shared install. The builder of `mp-34` read it in `src/control/review.ts`, and no run has shown it.
- On an install of two or more nodes, a start on a node whose snapshot lags may submit one fetch of a setup bundle the node already holds. The probe answers at once. Nobody has measured the extra planner round.
- The second half of `main-1`'s live box has not run.

## How a slice goes from a brief to a merge

The builders run as threads in the project `nexus-mp` on the operator's own install, which follows `multiplayer`, reviews every pull request and never lands one. The scripts are in `scripts/mp/`.

1. Start a builder with a brief that names the slice, its branch `mp/<id>-<slug>`, the facts of merged slices it builds on, the files that slices in flight own, and a rule to stop and report instead of widening the slice. `start-when-room.sh` starts it only when a review's pylon still fits afterwards.
2. `watch.sh <thread>...` returns when a review ends, a builder stops to ask while no review runs, or a thread stops. `watch-turns.sh <thread>...` returns each time a builder ends a turn. Run both, and read the builder's last message each time one returns. A builder that asks while its review runs is seen by neither the review nor `watch.sh`, and the review then spends its rounds on one finding. That happened to both reviews of `mp-31`.
3. When the Nexus review approves a head, `trial.sh trial-<pr> <full head sha>` merges it onto `origin/multiplayer` in a worktree and runs the type check, the tests and the landing model. Run it once with no head on a new machine, because the tests that fail at the base differ by machine.
4. Read the pull request and the diff. For a rebased head, read the diff against the head approved before.
5. The operator says yes for each pull request. `merge.sh <pr> <full head sha> trial-<pr>` then squashes at exactly the tested head and compares the merged tree with the tested one. A sync of `main` takes `--merge`.
6. After a merge, check every other open pull request with `git merge-tree --write-tree origin/multiplayer <head>` and send a rebase note on a conflict. When the landing model exits 3, read that it still describes the code, run its check with `--confirm` on a branch, and open a pull request with the new `coverage.json`.

Rules that held throughout:

- A review has five rounds. Granting more is the person's word alone, with `nexus review <thread> --rounds <n>`.
- A thread may list a holds question that offers Land. Never answer it. A slice of this arc merges on GitHub, never with `nexus land`.
- Never archive or pause a thread of another project to make room.
- An assistant in a new session has none of the operator's earlier approvals. It asks again.
