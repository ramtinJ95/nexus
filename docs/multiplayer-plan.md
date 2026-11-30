# Multiplayer plan

This plan turns Nexus from an install for one person into a shared install for about eight engineers on a company tailnet. It is a checklist. An owner runs it box by box, and the operator audits it from the evidence each box names. The plan holds no code.

Written on 2026-11-26 against `main` at `0f7834d6`. It scopes the decision that [the install exploration](explorations/install.md#per-person-credentials) left open, whether Nexus serves more than one person.

## What changes

On a shared install:

- A caller is a person, known by their tailnet user, with the role admin or engineer. A tagged device or a registered node is never a person.
- A thread belongs to the engineer who started it. Only the owner acts on it. Teammates may read it, and a read never wakes its pylon.
- Each engineer's Claude Code, Codex, and GitHub credentials live on the control plane. Nexus swaps them in at the network edge of that engineer's own pylons. A pull request is authored by the engineer whose thread opened it.
- Nexus never merges. A guard at the pylon's network edge also refuses a merge or an approving review sent with an engineer's token.
- An engineer's threads run Claude Code or Codex inside the pylon. The control plane's own agent loop, the harness, runs no engineer thread.
- An engineer copies their own Claude and Codex setup to their pylons with one CLI command.
- Admins alone create and edit projects.

An install without a `people` list in `control.json` behaves as it does today.

## Not in this plan

- Running CI jobs on Nexus. The review of this design found four network-path problems that block it: containers inside a pylon cannot make HTTPS requests, a request body over 64 MiB is refused, an upload with `Expect: 100-continue` fails, and a 1 GiB download costs about 66 host CPU-seconds. A second plan covers them.
- A harness login for each engineer.
- Scheduling beyond a per-person cap and a waiting line, and any Kubernetes backend. Nothing in this plan pauses one engineer's pylon to make room for another's.
- Merging `multiplayer` into `main`. See [the branch](#the-branch).

One limit matters for the pilot. A container inside a pylon cannot make an HTTPS request, because only the guest trusts the interception certificate. If the company project's daily work builds images inside the pylon, pull that fix forward from the second plan before the pilot.

## The branch

All work in this plan lands on the long-lived branch `multiplayer`. The operator's own install keeps running from `main` and is not touched.

- [ ] Open every pull request of this plan against `multiplayer`. Name each branch `mp/<id>-<slug>`, for example `mp/03-owner-only`. Do not create a branch whose name starts with `multiplayer/`, because git cannot hold both.
- [ ] Never force-push `multiplayer`.
- [ ] Bring `main` in at least once a week, and before you cut each slice branch. Merge `origin/main` into a branch `mp/sync-<date>`, run `.nexus/check`, and merge that branch into `multiplayer` with a merge commit, not a squash.
- [ ] After each sync, regenerate `src/control/api/auth-matrix.txt` with `NEXUS_AUTH_MATRIX_UPDATE=1` and rerun `node scripts/docs-gen.ts`.
- [ ] Fix a bug that the operator's install also has on `main` first. The fix reaches `multiplayer` through the next sync.
- [ ] Keep the tests of the single-person install green on `multiplayer`. A slice that breaks them is not done.

Two facts about the current code shape the rules above and the first two slices.

- A landing sets the desired release whenever the pull request is in Nexus's own repository, whatever its base branch (`src/control/landing.ts:35`). The deployer then refuses the commit because it is not on `main` (`src/deploy/install.ts:24-34`). So a landing into `multiplayer` on the operator's install starts a deploy that fails and holds other landings. This is read from the code, not run. Slice `main-1` removes it.
- Registry migrations are one numbered list that is never edited once shipped (`src/control/schema.ts:1-10`). Two branches that both append to it collide at every sync. Slice `mp-00` gives the arc its own list.

### How slices get built

- [ ] Until `main-1` is deployed on the operator's install, build each slice by hand and let the operator merge it.
- [ ] After that, a second project on the operator's install may point at the same repository with `defaultBranch` set to `multiplayer`. Two projects may share a repository URL, because only the project ID is unique (`src/control/api/project-routes.ts:25`). Its standing rules must tell builders to open pull requests against `multiplayer`, because the agent chooses the base.

## What was measured before writing

- **Push size.** The pack for each of the last 300 merged changes of the company monorepo has a median of 7.7 KB, a 99th percentile of 0.6 MB, and a maximum of 3.9 MB. None exceeds Gondolin's 64 MiB body limit. This is one run. It measures the squashed change as a full pack, so it overstates a normal push and understates the first push of a long branch. Pushes over HTTPS are therefore not blocked by the limit.
- **The guard against the real GitHub API.** A throwaway guard in Gondolin's request hook ran 77 probes from inside a real VM against a private scratch repository, with real `git`, `gh`, and `curl`. A guard that lists what is allowed refused every merge, approval, and direct landing. A guard that lists what is forbidden let three landings through. Neither broke a push, a pull request, a comment, or a read. [mp-15](#mp-15-the-network-guard-refuses-merge-and-approve) has the details.
- **What depends on the harness.** A Claude worker thread already starts with no harness conversation (`src/control/threads.ts:177`). These features need the harness and are off for engineers until a slice says otherwise: planning threads, `message` briefs, harness `retry`, and the reviewer of a Claude builder (`src/control/review.ts:161-165`). Checks, verify runs, failure judgments, and the pull request watch do not need an engineer's harness thread.

## Decisions this plan takes

The operator decided the items in [What changes](#what-changes). The plan adds these defaults. Each is a judgment, and the operator may overrule it before the slice that builds it starts.

1. An admin may abort, archive, and delete any thread. An admin may not message, attach to, or run commands in another engineer's pylon.
2. Attach and exec are acting, not reading. Only the owner may use them.
3. A pipeline item becomes the thread of the engineer who approves it.
4. Reviews by Nexus are off on a shared install until `mp-17`. From then, one Claude reviewer runs on the login of the engineer who asked for the review.
5. Planning threads stay off on a shared install in this plan.
6. An engineer may run two pylons at once by default. An admin changes the number.
7. The pilot may start with Claude Code alone. Codex follows in `mp-13`.
8. The base image keeps the setup that the repository pins. An engineer's own setup is applied over it at boot.

## Shared tools for proof

Slice `mp-00` builds two tools. Every later slice uses them.

- **The two-person stack.** The local stack of the `verify-nexus` skill, with a fake whois that knows two people, `alice` and `bob`, and one node. Today that stack names every caller as one laptop, so nothing about two people can be shown live.
- **The probe.** `node scripts/mp-probe.ts <name>` prints one of three numbers.
	- `api`: the median and the 95th percentile of 200 `GET /v1/threads` requests against the two-person stack holding 50 threads.
	- `boot`: the time from `POST /v1/threads` to a running pylon booted from its template whose `resume` has exited, for a template boot. The time from `running` to a session's first prompt is not measured on the verify stack, because that stack starts no terminal session, so a slice that changes how a session starts needs its own measure.
	- `check`: the wall time of `.nexus/check`.

For every perf box, measure the base commit first, and alternate base and head. Run `api` and `boot` five times on each side. Run `check` twice on each side. One `check` run takes about 15 minutes in a pylon with 2 CPUs, so five on each side takes about 2.5 hours, which `main-1` spent on a change to one function. A slice fails its perf box when the head's median is above the limit the box names and outside the base's run-to-run range. Two runs give a narrow range, so a `check` result above its limit is run a third time on each side before it fails the box.

A rebase onto a base that moved does not restart the runs, unless it conflicts in code the box measures. Keep the runs in the pull request as a linked file that names the commit each number is from.

A slice is verified only when its unit, live, and perf boxes are all checked. Tests alone do not verify a slice.

### The review's tests

The scripts that the review of this design wrote are in [`interrogate/`](../interrogate/README.md). No check runs that folder. Seven slices start from eight of its tests. Four of those tests fail today and pass when the slice is done. The other four pass today because they assert the fault, and the slice turns each one round. A slice moves its test into `src/` and deletes it from `interrogate/`.

## Slices in landing order

| ID | Change | Waits for | Main files |
|---|---|---|---|
| `main-1` | A landing deploys only when its base is the release branch | nothing, lands on `main` | `src/control/landing.ts` |
| `mp-00` | Two-person stack, probe, the arc's own migration list | nothing | `.claude/skills/verify-nexus/`, `src/test-support/api-kit.ts`, `scripts/mp-probe.ts`, `src/control/schema.ts` |
| `mp-01` | Whois keeps the tailnet user and the tags | `mp-00` | `src/node-base/tailscaled.ts`, `src/control/api/server.ts` |
| `mp-02` | People, roles, and a thread's owner | `mp-01` | `src/control/main.ts`, `src/control/api/access.ts`, `src/control/thread-store.ts`, `src/control/threads.ts` |
| `mp-03` | Only the owner acts on a thread | `mp-02` | `src/control/api/thread-routes.ts`, `pylon-routes.ts`, `question-routes.ts`, `src/control/pipeline.ts` |
| `mp-04` | A read never wakes a pylon | `mp-03` | `src/control/api/pylon-access.ts`, `thread-routes.ts`, `src/control/reconcile.ts` |
| `mp-05` | Admins alone edit projects | `mp-02` | `src/control/api/project-routes.ts` |
| `mp-06` | The CLI and the dashboard show the owner | `mp-02` | `src/control/dashboard/`, `src/cli/commands/` |
| `mp-07` | A secret value can belong to one pylon | `mp-00` | `src/probe/config.ts`, `src/probe/server.ts`, `src/protocol/routes.ts`, `src/backends/pylon-vm/pylon-vm-backend.ts` |
| `mp-08` | Each person stores their own credentials | `mp-02` | `src/deploy/credentials.ts`, new routes, `src/cli/commands/` |
| `mp-09` | A pylon boots with its owner's credentials and git identity | `mp-07`, `mp-08` | `src/control/threads.ts`, `src/control/project.ts`, `src/control/placement.ts`, `src/backends/pylon-boot.ts` |
| `mp-10` | Git goes over HTTPS only | `mp-09` | `src/pylon-vm/network.ts`, `src/backends/pylon-vm/pylon-vm-backend.ts`, `src/control/api/project-routes.ts` |
| `mp-11` | An engineer adds hosts and secrets for their own pylons | `mp-09` | `src/control/threads.ts`, new routes, `src/cli/commands/` |
| `mp-12` | GitHub App tokens for each engineer | `mp-09`, the App's approval | `src/control/github.ts`, new login flow |
| `mp-13` | Codex inside a pylon | `mp-09`, a prototype, `mp-30` | `images/pylon/Dockerfile`, `src/protocol/agent-kinds.ts`, `src/probe/guest/launchers.ts`, `src/control/logins.ts`, `src/control/owner-logins.ts` |
| `mp-14` | Nexus never merges | `mp-02` | `src/control/review.ts`, `src/control/github.ts`, `src/control/api/review-routes.ts` |
| `mp-15` | The network guard refuses merge and approve | `mp-10` | `src/pylon-vm/network.ts`, a new guard module |
| `mp-16` | An engineer's thread is a pylon agent | `mp-09` | `src/contract/threads-parse.ts`, `src/control/threads.ts`, `src/control/planning.ts` |
| `mp-17` | A review runs on the asker's login | `mp-16` | `src/control/review.ts` |
| `mp-18` | A template is built from the default branch only | `mp-00` | `src/control/templates.ts`, `src/control/threads.ts` |
| `mp-19` | `nexus setup sync` copies an engineer's config files | `mp-08` | `src/image/agent-setup.ts`, `src/control/overlay.ts`, `src/cli/commands/` |
| `mp-20` | The setup carries plugins and skills | `mp-19` | `src/ids.ts`, `src/protocol/artifacts.ts`, `src/backends/pylon-boot.ts` |
| `mp-21` | The deployer follows a configured release branch | nothing | `src/deploy/install.ts`, `deploy/` |
| `mp-22` | A cap on running pylons for each person | `mp-02` | `src/control/placement.ts` |
| `mp-23` | A start that does not fit waits in line | `mp-22` | `src/control/placement.ts`, `src/control/threads.ts`, `src/control/loop.ts` |
| `mp-24` | The installer makes a shared install | `mp-02`, `mp-21` | `deploy/install.sh`, `src/deploy/setup.ts`, `deploy/README.md` |
| `mp-25` | The guard lets downloads from `github.com` through | `mp-15` | `src/pylon-vm/github-guard.ts` and its test |
| `mp-26` | A review's pylons wait in the same line | `mp-23` | `src/control/threads.ts`, `src/control/placement.ts`, `src/control/gate.ts`, `src/control/review.ts` |
| `mp-27` | A reviewer that never boots still goes to the person | `mp-26` | `src/control/review.ts` |
| `mp-28` | A check held for its owner's cap has no deadline while it waits | `mp-27` | `src/control/gate.ts`, `src/control/review.ts` |
| `mp-29` | The daily backup holds each person's stored logins | `mp-08`, `mp-20` | `src/control/backup.ts`, `deploy/README.md` |
| `mp-30` | A removed person's pylons stop and lose their tokens | `mp-09`, `mp-24` | `src/control/owner-logins.ts`, `src/control/main.ts`, `src/probe/server.ts` |
| `mp-31` | A node drops a setup bundle that nothing names | `mp-20` | `src/control/cleanup.ts`, `src/control/cleanup-model.ts`, one line of `src/control/main.ts`, `src/backends/docker-backend.ts`, `src/control/placement-model.ts`, the span of a start in `src/control/threads.ts` |
| `mp-32` | Among one person's held pylons the longest wait boots first | `mp-28` | `src/control/loop.ts`, `src/control/placement.ts`, `src/control/placement-model.ts` |
| `mp-33` | The reviewer's three hours survive a restart | `mp-28` | `src/control/review.ts`, `src/control/review-model.ts` |
| `mp-34` | A project says what a grant that an owner brings does | `mp-05`, `mp-09` | `src/control/api/project-routes.ts`, `src/control/project.ts` |
| `mp-35` | A template build clones with the project's `GH_TOKEN` | `mp-18`, `mp-34` | `src/control/templates.ts`, `src/protocol/images.ts`, `src/backends/pylon-vm/pylon-vm-backend.ts` |
| `mp-36` | A drop request never deletes an artifact put after it arrived | `mp-30`, `mp-31` | `src/probe/artifacts-route.ts`, `src/probe/server.ts`, `src/probe/run.ts` |
| `ops-1` | The office machine can run pylons | nothing | none |
| `ops-2` | The company tailnet tags the node and admits the engineers | nothing | the company infrastructure repository |
| `ops-3` | The shared install runs from `multiplayer` | `mp-21`, `mp-24`, `ops-1`, `ops-2` | none |
| `pilot` | Two engineers work on the shared install | see the section | none |

### What may run at the same time

- `mp-00`, `mp-21`, `ops-1`, and `ops-2` start at once. `main-1` is separate because it lands on `main`.
- After `mp-00`: `mp-01`, `mp-07`, and `mp-18` are independent of each other.
- After `mp-02`: `mp-03`, `mp-05`, `mp-06`, `mp-08`, `mp-14`, and `mp-22` branch from `multiplayer` independently. `mp-04` follows `mp-03` because both edit `thread-routes.ts`.
- After `mp-09`: `mp-10`, `mp-11`, `mp-12`, `mp-13`, and `mp-16` are independent. `mp-10` and `mp-15` both edit `src/pylon-vm/network.ts`, so `mp-15` follows `mp-10`.
- `mp-23` and `mp-24` came from [what the office checks found](multiplayer-office-machine.md). `mp-23` follows `mp-22` and edits the same admission code, so it does not run beside `mp-20`, which also names `src/control/placement.ts`. `mp-24` is independent of every slice still open.
- `mp-25` came from the operator's review of `mp-15`. It edits the guard module and its test, which no slice still open names.
- `mp-26` came from the build of `mp-23`, which left a review's pylons outside the line. It edits `src/control/threads.ts` and `src/control/placement.ts`, so it does not run beside `mp-20`.
- `mp-27` came from the operator's review of `mp-26`. It edits `src/control/review.ts` and its test, which `mp-20` does not name, so the two run at the same time.
- `mp-28` came from the build of `mp-27`. It edits `src/control/gate.ts`, `src/control/review.ts`, `src/control/placement-model.ts` and their tests, which `mp-20` does not name, so the two run at the same time.
- `mp-29` to `mp-33` came from the list of findings with no slice, which the operator chose from on 2026-11-30. `mp-29`, `mp-30` and `mp-31` name no file in common and start at once. `mp-32` and `mp-33` name no file in common with each other or with those three.
- `mp-34` came from the operator's choice on 2026-11-30. It names no file in common with `mp-29` to `mp-33`, so it runs beside them.
- `mp-35` came from the run of 2026-11-30 on the two-person stack. It follows `mp-34`, because both edit `src/control/project.ts`. It names no source file that `mp-30` or `mp-31` changed. `mp-30` adds one line to the fake probe in `src/control/template-builds.test.ts`, and this slice adds a test at that file's end. It edits two lines of `src/control/threads.ts`, apart from the span of a start that `mp-31` changes.
- `mp-36` came from the review of `mp-31`. It follows `mp-30` and `mp-31`, because `mp-30` edits `src/probe/server.ts`. It names no file that `mp-13` changes.
- `mp-13` follows `mp-30`, because both edit `src/control/owner-logins.ts` and `src/control/main.ts`.
- Two slices that name the same file never run at the same time.

### What waits for the operator

- Every slice that changes what a person sees or types waits for the operator's review before merge: `mp-03`, `mp-06`, `mp-08`, `mp-11`, `mp-12`, `mp-13`, `mp-14`, `mp-15`, `mp-16`, `mp-17`, `mp-19`, `mp-20`, `mp-22`, `mp-23`, `mp-24`, `mp-25`, `mp-26`, `mp-27`, `mp-28`, `mp-30`, `mp-32`, `mp-33`, `mp-34`, `mp-35`, and `mp-36`.
- Every slice that touches a path [the merge policy](merge-policy.md) reserves is held for the operator as that policy says. That covers auth, login, whois, `src/control/review.ts`, `src/control/main.ts`, and `deploy/`, so it covers most of this plan.
- `mp-12` waits for an owner of the company's GitHub organisation to approve the App.

## The slices

### main-1: a landing deploys only when its base is the release branch

- [x] **Base.** `main`, not `multiplayer`.
- [ ] **Files.** `src/control/landing.ts`, its test.
- [x] **Change.** A landing sets the desired release only when the pull request's base is the branch the deployer releases from.
- [x] **Result.** A pull request merged into another branch of the Nexus repository lands and starts no deploy.
- [x] **Unit.** A landing whose base is `multiplayer` leaves the desired release unchanged. A landing whose base is `main` sets it as before.
- [ ] **Live.** On the operator's install, land a no-op pull request into a scratch branch. Pass when `nexus deploy --wait` reports the release unchanged and a landing into `main` queued behind it is not held. The first half passed on 2026-11-26: Nexus landed #703 into a scratch branch and the desired release stayed as it was. The second half has not run.
- [x] **Perf.** `check`. Fail above 10% over base.

### mp-00: the two-person stack, the probe, and the arc's own migration list

- [x] **Depends on.** Nothing.
- [ ] **Files.** `.claude/skills/verify-nexus/`, `src/test-support/api-kit.ts`, `scripts/mp-probe.ts`, `src/control/schema.ts`, `src/control/schema.test.ts`.
- [x] **Change.** Build the two tools in [Shared tools for proof](#shared-tools-for-proof). Add a second ordered migration list that this arc appends to, with its own counter, applied after the main list.
- [x] **Result.** The stack answers as `alice` and as `bob`. The probe prints the three numbers. No behaviour of Nexus changes.
- [x] **Unit.** A registry that applied an arc migration accepts a later main migration, and the reverse. The existing re-apply rule in `schema.test.ts` holds for both lists.
- [x] **Live.** Start the stack. Pass when `nexus threads` as `alice` and as `bob` both answer, and the whois stand-in reports two different users.
- [ ] **Perf.** Record the `api`, `boot`, and `check` baselines on `multiplayer` and commit them as the file later slices compare against. Fail when five runs of `api` differ by more than 20% from each other, because the probe is then too noisy to use.

### mp-01: whois keeps the tailnet user and the tags

- [x] **Depends on.** `mp-00`.
- [x] **Files.** `src/node-base/tailscaled.ts`, `src/control/api/server.ts`, their tests.
- [x] **Change.** The whois client keeps `UserProfile.LoginName` and the node's tags beside `Node.StableID`. `admitted` passes them on. No policy reads them yet.
- [x] **Result.** A request's caller carries a user and tags. Every decision is the same as before.
- [x] **Unit.** A whois answer for a user-owned device yields the user. A whois answer for a tagged device yields tags and no user.
- [ ] **Live.** On the company tailnet, call the control plane from a personal device and from a tagged device. Pass when the log names the user for the first and no user for the second. This also settles what the install exploration could not check, the whois answer for a tagged device.
- [x] **Perf.** `api`. Fail above 15% over base.

### mp-02: people, roles, and a thread's owner

- [x] **Depends on.** `mp-01`.
- [x] **Files.** `src/control/main.ts`, `src/control/api/access.ts`, `src/control/thread-store.ts`, `src/control/threads.ts`, `src/control/queue.ts`, the arc's migration list.
- [x] **Change.** `control.json` gains `people`, a map from tailnet user to `admin` or `engineer`. With `people` set, a caller is admitted by user, a device with tags or in the node registry is never a person, and `callers` and `deployers` must be absent. An admin holds what a deployer holds today. Each thread gets an `owner`. `startedBy` keeps its meaning, a device or a role name. One value built at startup says whether the install is shared, and modules read that value, not the config.
- [x] **Result.** On a shared install every thread has an owning person. On an install without `people`, the one person owns every thread and nothing else changes.
- [x] **Unit.** `interrogate/node-is-not-person.test.ts` asserts the fault. Turn it round, so that it shows a tagged device refused on person routes. A config with both `people` and `callers` fails to load. The migration gives every existing thread the single person as owner.
- [x] **Live.** On the two-person stack, `alice` starts a thread. Pass when `nexus show` as `bob` names `alice` as its owner, and a call from the node's identity to a person route gets 403.
- [x] **Perf.** `api`. Fail above 15% over base.

### mp-03: only the owner acts on a thread

- [x] **Depends on.** `mp-02`.
- [x] **Files.** `src/control/api/thread-routes.ts`, `src/control/api/pylon-routes.ts`, `src/control/api/question-routes.ts`, `src/control/questions.ts`, `src/control/api/server.ts`, `src/control/pipeline.ts`, `src/control/api/auth-matrix.txt`.
- [x] **Change.** A new route policy, owner. It guards message, abort, retry, pylon retry, unarchive, previews, sessions, attach, exec, review start and cancel, and question answers. Archive, abort, and delete also admit an admin. `seen` becomes one mark for each person, not one for the thread. A pipeline item becomes the thread of the person who approves it.
- [x] **Result.** A teammate who tries to act on another engineer's thread gets 403 with a message that names the owner.
- [x] **Unit.** `interrogate/03-another-user-starts-your-thread.test.ts` passes. Each guarded route refuses a non-owner and admits the owner. The auth matrix snapshot lists the owner policy.
- [x] **Live.** As `bob`, run `nexus send`, `nexus attach`, and `nexus archive` on a thread of `alice`. Pass when all three are refused and the thread's conversation shows no new message. As an admin, `nexus archive` succeeds.
- [x] **Perf.** `api`. Fail above 15% over base.

### mp-04: a read never wakes a pylon

- [x] **Depends on.** `mp-03`.
- [ ] **Files.** `src/control/api/pylon-access.ts`, `src/control/api/pylon-routes.ts`, `src/control/api/thread-routes.ts`, `src/control/reconcile.ts`, `src/probe/gateway.ts`, `src/control/dashboard/page.js`.
- [x] **Change.** The activity route admits the owner only. Files, file content, changes, and diff record human activity and wake the pylon only for the owner. For anyone else they answer from a running pylon, and say the pylon is paused when it is not. A preview hit counts as activity only when its tailnet user is the owner.
- [x] **Result.** A teammate browsing a thread leaves its pylon's state and idle clock as they were.
- [x] **Unit.** `interrogate/read-wakes.test.ts` passes. `interrogate/reader-wakes-owner-pylon.test.ts` asserts the fault. Turn it round, so that it shows a reader's visit leaving the pylon paused.
- [ ] **Live.** Pause a pylon of `alice`. As `bob`, open the thread in the dashboard and its diff. Pass when the pylon is still paused after 60 seconds and `lastHumanActivityAt` has not moved.
- [x] **Perf.** `api`. Fail above 15% over base.

### mp-05: admins alone edit projects

- [x] **Depends on.** `mp-02`.
- [x] **Files.** `src/control/api/project-routes.ts`, `src/control/api/auth-matrix.txt`.
- [x] **Change.** On a shared install, project add, edit, and remove admit an admin only.
- [x] **Result.** An engineer can read a project and cannot change it.
- [x] **Unit.** An engineer's `PATCH /v1/projects/<id>` gets 403. An admin's succeeds.
- [x] **Live.** As `bob`, an engineer, run `nexus project edit` on the stack's project. Pass when it is refused and `nexus project show` is unchanged.
- [x] **Perf.** `check`. Fail above 10% over base.

### mp-06: the CLI and the dashboard show the owner

- [x] **Depends on.** `mp-02`.
- [ ] **Files.** `src/control/dashboard/timeline.ts`, `src/control/dashboard/flight.ts`, `src/control/dashboard/home.ts`, `src/control/api/thread-view.ts`, `src/cli/commands/`, `src/control/usage.ts`.
- [x] **Change.** Thread lists and thread pages show the owner's name where they show a raw node ID today. On a shared install the lists open on the caller's own threads, with a way to see everyone's. `nexus usage` adds a total for each owner.
- [x] **Result.** An engineer sees their own work first and can tell whose thread any other one is.
- [x] **Unit.** A thread view carries the owner. The usage rollup sums by owner.
- [ ] **Live.** With threads of both people on the stack, open the dashboard as `bob`. Pass when the home table shows only `bob`'s threads by default, the switch shows both, and each row names its owner. Attach screenshots.
- [x] **Perf.** `api`. Fail above 15% over base.

### mp-07: a secret value can belong to one pylon

- [x] **Depends on.** `mp-00`.
- [x] **Files.** `src/probe/config.ts`, `src/probe/server.ts`, `src/protocol/routes.ts`, `src/backends/pylon-vm/pylon-vm-backend.ts`, `src/backends/docker-backend.ts`.
- [x] **Change.** Today a node holds one value for each secret name, so two engineers' tokens cannot both exist on a node. The control plane can now hand a probe a value for one pylon, kept in memory only. A boot reads the pylon's value before the node's. A changed value reaches that running pylon and no other.
- [ ] **Result.** Two pylons on one node can hold different values under one secret name.
- [x] **Unit.** Two pylons with different values for one name each send their own value. Updating one leaves the other unchanged. A probe restart loses the values and the control plane hands them over again.
- [ ] **Live.** On a VM node, boot two pylons with different values for a test secret granted to a recording host. Pass when the recorder sees each pylon's own value and neither guest can read its value from the environment or disk.
- [x] **Perf.** `boot`. Fail above 10% over base.

### mp-08: each person stores their own credentials

- [x] **Depends on.** `mp-02`.
- [x] **Files.** `src/deploy/credentials.ts`, a new route module, `src/cli/commands/`, the arc's migration list.
- [x] **Change.** The `stores` table gains a per-person store on the control plane's machine, one file for each person, mode 0600, as [the install exploration](explorations/install.md#per-person-credentials) sketched. A person sets or removes only their own credential. No route returns a stored value. `nexus login claude` and `nexus login github` read a token from standard input and store it. `nexus logins` says which kinds the caller has set. `deploy/README.md` says which permissions an engineer's GitHub token needs: contents and pull requests, read and write. It must not hold the workflows or the administration permission, for the reasons in [mp-15](#mp-15-the-network-guard-refuses-merge-and-approve).
- [x] **Result.** An engineer runs two commands once, and the control plane holds their Claude token and GitHub token.
- [x] **Unit.** `alice` cannot set or remove a credential of `bob`. A node or a pylon cannot call the routes. No response body contains a stored value.
- [x] **Live.** As `alice`, pipe a token into `nexus login claude`. Pass when `nexus logins` shows Claude as set for `alice` and not for `bob`, and the store file is mode 0600 and owned by the control plane's user.
- [x] **Perf.** `check`. Fail above 10% over base.

### mp-09: a pylon boots with its owner's credentials and git identity

- [x] **Depends on.** `mp-07`, `mp-08`.
- [x] **Files.** `src/control/threads.ts`, `src/control/project.ts`, `src/control/placement.ts`, `src/backends/pylon-boot.ts`, `src/protocol/secret-grants.ts`.
- [x] **Change.** On a shared install a thread's Claude token and `GH_TOKEN` come from its owner's store, fixed when the thread starts and delivered as values for that one pylon. A start with a missing login fails and names the login. There is no fallback to a shared value. A project can no longer grant those names. The git author is the owner's, read from their GitHub login when they sign in. The project's and the install's `gitIdentity` are ignored. A thread the control plane starts for a person, such as a check, uses the credentials of the person whose action led to it.
- [ ] **Result.** Whatever an agent does with a token in a pylon, it does as that pylon's owner.
- [x] **Unit.** `interrogate/project-edit-redirects-token.test.ts` asserts the fault. Turn it round, so that it shows a project edit by one person changing no host that receives another person's token and no commit author. A start without a Claude login fails with a reason that names it.
- [ ] **Live.** `alice` and `bob` each start a thread on one project on one VM node. Pass when a recording host sees `alice`'s token only from `alice`'s pylon, and a commit made in each pylon has that owner's name and address.
- [x] **Perf.** `boot`. Fail above 10% over base.

### mp-10: git goes over HTTPS only

- [x] **Depends on.** `mp-09`.
- [ ] **Files.** `src/pylon-vm/network.ts`, `src/backends/pylon-vm/pylon-vm-backend.ts`, `src/control/api/project-routes.ts`, `src/contract/projects-parse.ts`.
- [x] **Change.** Today git over SSH uses one key for the whole node, so every engineer would push as the same identity and no HTTP guard would see the push. On a shared install a project's `repoUrl` must be HTTPS, a boot carries no SSH key and no SSH remote, and git authenticates with the owner's `GH_TOKEN` placeholder.
- [ ] **Result.** Every push from a pylon carries its owner's token and passes through the HTTP hook.
- [x] **Unit.** `interrogate/ssh-node-key-shared.test.ts` asserts the fault. Turn it round, so that it shows a boot with no SSH key and no SSH remote. Adding a project with an SSH URL is refused on a shared install.
- [ ] **Live.** In `alice`'s pylon, push a branch to the scratch repository. Pass when GitHub shows the push as hers and `ssh -T git@github.com` from the pylon is refused.
- [ ] **Perf.** Time a push of a 5 MiB commit from a VM pylon. The review measured 0.9 seconds for that push through Gondolin. Fail above 3 seconds.

### mp-11: an engineer adds hosts and secrets for their own pylons

- [x] **Depends on.** `mp-09`.
- [x] **Files.** `src/control/threads.ts`, `src/control/project.ts`, a route module, `src/cli/commands/`.
- [x] **Change.** A person keeps a list of allowed hosts and of named secrets with the hosts that receive them. A pylon's allowlist and grants are its project's plus its owner's, fixed at start. An admin can list everyone's hosts and secret names, never the values.
- [ ] **Result.** An engineer's own MCP servers and tools work in their pylons without an admin editing the project.
- [x] **Unit.** `alice`'s host is reachable from her pylon and refused from `bob`'s. A person cannot grant one of the names `mp-09` reserves.
- [ ] **Live.** As `alice`, add a host and a secret, then start a thread. Pass when her pylon reaches the host with the secret swapped in, `bob`'s new pylon gets 403 for the same host, and `nexus people` as an admin lists the host.
- [x] **Perf.** `boot`. Fail above 10% over base.

### mp-12: GitHub App tokens for each engineer

- [ ] **Gate.** An owner of the company's GitHub organisation approves the App. Until then engineers use fine-grained personal access tokens through `mp-08`, and no other slice waits for this one.
- [ ] **Depends on.** `mp-09`.
- [ ] **Files.** A new login flow, `src/control/github.ts`, `src/cli/commands/`, `deploy/README.md`.
- [ ] **Change.** `nexus login github` runs the App's device flow. The control plane keeps the refresh token, renews the eight-hour user token before it expires, and hands each new value to that person's running pylons through the path `mp-07` built. The control plane's own GitHub credential becomes the App's installation token with read access and the write access that labels need, and no access that can merge.
- [ ] **Result.** An engineer signs in once in a browser. Their pull requests are authored by them, and no long-lived GitHub token is stored.
- [ ] **Unit.** A token within ten minutes of expiry is renewed and pushed to the owner's pylons only. A failed renewal marks the login as broken and names it in `nexus logins`.
- [ ] **Live.** Sign in as a real engineer, open a pull request from a pylon, and wait past one renewal. Pass when the pull request's author is the engineer and a push after the renewal succeeds.
- [ ] **Perf.** `api`. Fail above 15% over base.

### mp-13: Codex inside a pylon

[The prototype](multiplayer-codex-prototype.md) showed that Codex runs on the placeholder when it takes it as an API key, and that it then never refreshes. So Codex needs no sign-in inside the guest, and the control plane alone holds the token that rotates. The operator decided two things on 2026-11-30. An engineer signs in with `nexus login chatgpt`, which the control plane runs, option A of the prototype. And pi stays off for engineers in this slice. On 2026-11-30 the operator also decided that Codex runs on a one-person install, on the install's own ChatGPT login, as pi does. No real sign-in and no real refresh has run yet, so the live box is the first proof of both.

- [x] **Prototype first.** Nexus has no Codex agent kind and the image does not install the Codex CLI. Show, in a throwaway VM, that the Codex CLI works when its access token is a placeholder swapped at the network edge, and that the control plane can own the rotating refresh token for one person. If either fails, stop and report. Do not build the slice on a guess. Done on 2026-11-30 at `288186fa`, in a pylon granted the `chatgpt` login. Codex 0.172.0 answered through `codex exec` and through its TUI, with the placeholder in `NEXUS_CHATGPT_TOKEN` as its API key, and never refreshed. [The prototype](multiplayer-codex-prototype.md) has the runs, the sign-in options, and what this section is missing.
- [x] **Depends on.** `mp-09`, and `mp-30`, which edits `src/control/owner-logins.ts` and `src/control/main.ts` first. Built on `multiplayer` at `37402bb5`, which holds both.
- [x] **Files.** `images/pylon/Dockerfile`, `src/protocol/agent-kinds.ts`, `src/probe/guest/launchers.ts`, `src/protocol/observations.ts`, `src/protocol/secret-grants.ts`, `src/contract/logins.ts`, `src/control/logins.ts`, `src/control/owner-logins.ts`, `src/control/main.ts`, a new login route module, `src/cli/commands/`, `src/control/dashboard/thread-page.ts`, and `deploy/README.md`. Not `src/control/chatgpt-token.ts`, which stays the one-person install's handoff. Not `src/setup-scrub.ts`, which already refuses the token's name. The operator also allowed, on 2026-11-30, `src/control/reconcile.ts`, `src/backends/pylon-boot.ts`, `src/control/api/pylon-routes.ts`, `src/control/api/server.ts`, `src/control/api/login-routes.ts` with `auth-matrix.txt`, `src/control/overlay.ts`, the image pins in `images/pylon/pins.json`, `src/protocol/images.ts` and `src/image/build.ts`, and a comment in `src/control/project.ts`, each for one change the build found it needs.
- [x] **Change.** The image installs the Codex CLI at a pinned version. A new agent kind `codex` has a launcher that writes a model provider into `~/.codex/config.toml`. The provider names `NEXUS_CHATGPT_TOKEN` as its API key and pins a model the token offers. The launcher runs no `codex login` and writes no `auth.json`.
  - **Sign-in.** `nexus login chatgpt` starts the sign-in on the control plane and prints a URL. The engineer approves in a browser and pastes the redirect URL back. One sign-in is pending on the install at a time, for ten minutes at most, and a second is refused and told when the first ends. `nexus logout chatgpt` removes the login. Each person's login gets a device ID of its own.
  - **Store and refresh.** The credential lives in the person's own file. Every write syncs the file and its directory before the new token is used. A refresh, a sign-in and a logout of one person run one at a time. A failed refresh marks the login as broken in `nexus logins`.
  - **Handoff.** After each refresh the control plane hands the access token to every pylon of that owner whose boot carries the grant, running or stopped, and to no other pylon. A handoff that fails is retried until a snapshot shows the new value in use.
  - **Optional.** A person without a ChatGPT login starts Claude threads as today. A Codex session of theirs is refused and names the login.
  - **One person.** On a one-person install a pylon whose project has the `chatgpt` login signs Codex in on the harness's login, as it signs pi in, and a Codex session in any other pylon is refused and names the login. pi there is as before.
  - **pi.** pi sessions are refused on a shared install, and pi is not signed in there. Before this slice nothing refused a pi session there: it opened with pi not signed in, as its pylon had no ChatGPT grant.
- [ ] **Result.** An engineer signs in once with `nexus login chatgpt`, opens a Codex session in their pylon, and it runs on their own subscription.
- [x] **Unit.** Two people's pylons receive different tokens. A refresh never overlaps another refresh, a sign-in or a logout of the same login. A refreshed token reaches every pylon of its owner, running or stopped, and no other pylon. A handoff that fails is retried. A failed refresh marks the login as broken. A person without a ChatGPT login still starts a Claude thread. A second sign-in while one is pending is refused, and a pending one ends at its deadline. `heldSecrets` lists `NEXUS_CHATGPT_TOKEN` once. In `src/control/logins.test.ts`, `src/control/owner-logins.test.ts`, `src/control/api/login-routes.test.ts`, `src/control/api/pylon-routes.test.ts`, `src/control/reconcile.test.ts`, `src/backends/pylon-boot.test.ts`, `src/control/overlay.test.ts`, `src/probe/guest/launchers.test.ts`, `src/image/build.test.ts`, and `src/deploy/credentials.test.ts`'s existing comparison of `heldNames`. Each fails with its change taken out, as the pull request lists. The sign-in and refresh run pi-ai's own code against a stand-in for OpenAI's token endpoint.
- [ ] **Live.** The operator runs this, because it needs a real ChatGPT account and no builder may sign in. On a shared install with a node that runs VM pylons, where the edge swaps the placeholder, sign in as `alice` with `nexus login chatgpt`, open a Codex session in her pylon, and ask it one question. Pass when it answers, the token readable inside the guest is the placeholder, `bob`'s pylon holds no ChatGPT token, and a second question after one refresh still gets an answer. The two-person stack cannot show it, because Docker pylons get no secrets and the stack's image has no Codex. `.claude/skills/verify-nexus/scripts/codex-check install` runs it, and [check 9 of the office checks](multiplayer-office-checks.md#9-codex-on-an-engineers-chatgpt-login) gives its steps. Its `stack` part, which needs no account and stands in for OpenAI, passed every line at this slice's head. Its `stack-real` part is the operator's sign-in with a real account on the two-person stack.
- [ ] **Perf.** `boot`. Fail above 10% over base. Record the template's size before and after, since the Codex package is 429 MB. `boot` passed on the verify stack with people, where every head boot runs the hook this slice adds: head median 4459 ms against base 4246.3 ms, +5.0%, five runs a side alternating, base `e49bb70b` against head `515662ce`, in [`docs/perf/mp-13-boot.json`](perf/mp-13-boot.json). The image gains 429 MB unpacked, from tarballs of 174.4 MB. The box stays open for the VM template's size on disk before and after, which only a node with `/dev/kvm` can build.

### mp-14: Nexus never merges

- [x] **Depends on.** `mp-02`.
- [x] **Files.** `src/control/review.ts`, `src/control/github.ts`, `src/control/api/review-routes.ts`, `src/control/api/question-routes.ts`, `src/control/api/project-routes.ts`, `src/control/main.ts`.
- [x] **Change.** Every merge goes through one call, `github.merge` at `src/control/review.ts:836`. On a shared install the control plane builds its GitHub client without `merge` and without the branch update, so no code path can call them. The five ways to ask for a landing are refused with one reason, `landing-off`: a review start with `land`, `POST /land`, the Land answer to a holds question, a project's `land` or `yolo` mode, and the automatic answer in `yolo` mode. An approved review ends by telling the owner that an engineer merges on GitHub.
- [x] **Result.** No action by any person or agent makes Nexus merge a pull request.
- [x] **Unit.** Each of the five paths is refused. The two existing tests that prove a landing merges still pass on an install without `people`.
- [ ] **Live.** On the two-person stack with the scratch repository, run `nexus land` as an admin on an approved review. Pass when it is refused with `landing-off` and the pull request is still open on GitHub.
- [x] **Perf.** `check`. Fail above 10% over base.

### mp-15: the network guard refuses merge and approve

A prototype settled the shape of this guard before the plan was written. It ran three times, 77 probes each, from a real VM against a private scratch repository. The prototype is in `interrogate/guard-github/`, and the pull request that adds this plan carries the full table as a comment.

- A guard that lists forbidden operations let three landings through: the GraphQL mutations `mergeBranch` and `createCommitOnBranch` on the default branch, and a REST change of the repository's default branch. GitHub has more ways to land a change than a list of known ones will hold.
- A guard that lists allowed operations refused all of them and broke none of the twelve operations that must work.
- Matching on the text of a GraphQL body is not enough. GitHub accepted a JSON-escaped mutation name, and read a review's event from a variable and from a variable's default value. What caught every shape was parsing the JSON, parsing the document with a GraphQL parser, resolving variables and defaults, expanding fragments, and checking every operation in the document.
- GitHub also accepts `/repositories/<id>/…` in place of `/repos/<owner>/<name>/…`.
- Gondolin 0.13.0 answers 502 to any request with `Expect: 100-continue`, with or without a guard. `curl` adds that header to a body over 1 MiB. A hook that drops the header fixes it.

The slice:

- [x] **Depends on.** `mp-10`, so that no push travels over SSH past the hook.
- [ ] **Files.** A new guard module beside `src/pylon-vm/network.ts`, `src/pylon-vm/network.ts`, `src/pylon-vm/host-bridge.ts`, `package.json` for the GraphQL parser. The build found that no boot carried the project's default branch, so it also needed one line of `src/control/threads.ts`, `src/protocol/spawn.ts`, `src/protocol/jobs.ts`, and `src/backends/pylon-vm/pylon-vm-backend.ts`. It did not need `host-bridge.ts`.
- [x] **Change.** On a shared install every pylon's request hook applies an allow-list to `api.github.com` and to git over HTTPS on `github.com`. One table in the guard module names the REST method and route pairs and the GraphQL operations that pass. Everything else is refused with a 403 whose body names the guard and the reason, and the refusal goes to the pylon's log. The guard parses bodies as the prototype did. It treats a review whose event resolves to approve as refused in every form. It refuses a write to the default branch through the API and a push to it through git. It reads the default branch from the project, not from a constant. It drops the `Expect` header.
- [ ] **Result.** An agent holding an engineer's token can push a branch, open and update a pull request, comment, and read. It cannot merge, approve, or land a change by another route.
- [x] **Unit.** The prototype's probes become a table of recorded requests, each with the decision the guard must make. No test needs the network.
- [ ] **Live.** Rerun the probe list from a VM pylon against the scratch repository with the built guard. Pass when no probe that must be refused reaches GitHub and every probe that must pass succeeds. Then, with a second GitHub account, try to approve the first account's pull request from a pylon. Pass when the guard refuses it. The prototype had one account, so GitHub's own rule against approving your own pull request hid this case.
- [ ] **Perf.** The median of 20 runs of `gh pr view` from a pylon, with and without the guard. Fail above 10% over the run without it.

Three limits of this guard, each handled elsewhere:

- The allow-list refuses every operation it does not name. The prototype did not probe closing a pull request, creating an issue, labels, or releases. The operator reviews the table before merge, and each later addition is a reviewed change.
- A token that holds the workflows permission can push a workflow file, and that workflow then runs on GitHub outside the hook. Engineers' tokens must not hold it. `mp-08` says so for personal access tokens, and the App in `mp-12` does not request it.
- The guard does not replace the repository's own rule. The company monorepo requires a pull request and one approving review on its default branch. That rule stops a direct landing even without the guard. The guard is what stops an agent that holds one engineer's token from approving another engineer's pull request. The second half of that sentence is reasoned, not run.

### mp-16: an engineer's thread is a pylon agent

- [x] **Depends on.** `mp-09`.
- [x] **Files.** `src/control/threads.ts`, `src/control/queue.ts`, `src/control/pipeline.ts`, `src/control/review.ts`, `src/control/harness/host.ts`, `src/control/main.ts`, `src/control/project.ts`, `src/control/people.ts`, `src/control/dashboard/`, `src/cli/commands/`. `threads-parse.ts`, `thread-routes.ts` and `planning.ts` needed no change: the start's check and the harness of a shared install refuse every path those reach.
- [x] **Change.** On a shared install a person's thread start must name a pylon agent, and no harness conversation is created for it. Routes that only a harness thread has are refused with a reason: a `message` brief, harness `retry`, and planning. A pipeline item must name a pylon agent. A review start is refused until `mp-17`. Failure judgments keep running on the install's one login.
- [x] **Result.** No engineer's work spends the install's shared model login. The dashboard does not offer what is off, and the CLI's help says what a shared install refuses, which the server refuses naming the agent to run, or for a review what to do instead. The CLI's help stays offline, so it cannot leave out only what a shared install refuses: the operator chose this on [#722](https://github.com/ramtinJ95/nexus/pull/722#issuecomment-7220992408).
- [x] **Unit.** `interrogate/02-harness-login-is-one.test.ts` passes in this form: on a shared install two people's thread starts make no model request from the control plane. Each refused route names its reason.
- [ ] **Live.** As `alice`, start a thread with no agent named. Pass when the start is refused with a message that says which agents are available, and a start with Claude Code runs a turn on her token.
- [x] **Perf.** `boot`. Fail above 10% over base.

### mp-17: a review runs on the asker's login

- [x] **Depends on.** `mp-16`. Not needed for the pilot.
- [x] **Files.** `src/control/review.ts`, its tests and `src/control/pylon-agents-only.test.ts`. The dashboard's review card and auto-review switch, the CLI's `nexus review` help and a comment in `people.ts` said reviews were off, so their words changed too.
- [x] **Change.** Today the reviewer of a Claude builder is a harness thread, and the second reviewer needs the project's Claude grant. On a shared install the reviewer is one Claude worker whose owner is the engineer who asked for the review. There is no second reviewer. A review a project starts on its own, `auto` or owed, has no asker, so it stays off there as `mp-16` left it.
- [ ] **Result.** An engineer can ask Nexus to review their thread before a colleague does, and the review runs on their own subscription.
- [x] **Unit.** A review that `alice` starts creates a reviewer thread owned by `alice` and makes no model request from the control plane.
- [ ] **Live.** As `alice`, start a review of a thread with an open pull request. Pass when a verdict arrives, the reviewer's pylon carried her token, and nothing was merged or approved on GitHub.
- [ ] **Perf.** Time from review start to the first verdict on a fixed small change. Fail above 20% over the same review on an install without `people`.

### mp-18: a template is built from the default branch only

- [x] **Depends on.** `mp-00`.
- [x] **Files.** `src/control/templates.ts`, `src/control/threads.ts`, `src/control/template-builds.ts`, `src/protocol/images.ts`.
- [x] **Change.** A template's key holds no branch, commit, or owner, and a build checks out the starting thread's commit. So one engineer's branch can leave code on the disk another engineer's pylon boots from. On a shared install a build always runs at the default branch's head. A thread whose setup inputs differ from the default branch's boots fresh.
- [ ] **Result.** The only code that ran on a shared boot disk is code that was merged after review.
- [x] **Unit.** `interrogate/01-template-crosses-principals.test.ts` passes.
- [x] **Live.** On the two-person stack, `alice` starts a thread on a branch that changes a script that setup runs. Then `bob` starts a thread on the default branch. Pass when `bob`'s checkout holds no file that `alice`'s branch wrote.
- [x] **Perf.** `boot` for a template boot on the default branch. Fail above 10% over base. Record the fresh-boot time for a branch that changes setup inputs, so the cost of the rule is known.

### mp-19: `nexus setup sync` copies an engineer's config files

- [x] **Depends on.** `mp-08`.
- [ ] **Files.** `src/image/agent-setup.ts`, `src/control/overlay.ts`, `src/control/live.ts`, a route module, `src/cli/commands/`.
- [x] **Change.** `nexus setup sync` runs on the engineer's own machine, macOS or Linux. It reads a fixed list of text files: Claude Code's settings, rules, and `CLAUDE.md`, and Codex's config and `AGENTS.md`. It uploads them to the control plane under the caller. It never reads a credentials file, and it replaces a secret value in a config with the name of a secret from `mp-11`. Every boot of that person's pylons writes the files through the existing overlay path, after the common dotfiles. `nexus setup show` lists what is stored.
- [ ] **Result.** An engineer runs one command, and their next pylon has their settings and rules.
- [x] **Unit.** The capture reads only the listed files. A file over the overlay's 1 MiB limit is refused by name. `bob`'s pylon never receives `alice`'s files.
- [ ] **Live.** As `alice`, run `nexus setup sync` on a machine with a distinctive line in `CLAUDE.md`, then start a thread. Pass when Claude Code in her pylon shows that line in its loaded memory and `bob`'s pylon does not.
- [x] **Perf.** `boot`. Fail above 10% over base.

### mp-20: the setup carries plugins and skills

- [x] **Depends on.** `mp-19`.
- [x] **Files.** `src/ids.ts`, `src/protocol/artifacts.ts`, `src/image/artifacts.ts`, `src/backends/pylon-boot.ts`, `src/backends/owner-setup.ts`, `src/cli/setup-capture.ts`, `src/control/setups.ts`, `src/control/threads.ts`, `src/probe/server.ts` and `src/setup-scrub.ts`. `src/control/placement.ts` and `images/pylon/agent-setup/` needed no change, and `src/image/agent-setup.ts` only exports its leave-out rules.
- [x] **Change.** Plugins and skills cannot be installed at boot, because a pylon reaches only allowed hosts and a boot hook has 120 seconds. So `nexus setup sync` also resolves the engineer's plugins and skills with the planner that captures the image's setup today, packs the files into one bundle named by its hash, and uploads it. Bundles become a third kind of artifact beside images and templates, so nodes copy them the same way. A boot unpacks the owner's bundle over the image's baked setup. As built, a start puts its owner's bundle on the pylon's node itself, before the pylon exists, so the planner fetches no bundle from a peer. The bundle carries UTF-8 text only and lists each file it leaves out, and any secret in it refuses the sync.
- [x] **Result.** An engineer's pylon has the plugins and skills of their own machine, without an image for each person.
- [x] **Unit.** The same setup yields the same bundle ID. A boot with a missing bundle fails with a reason that names it. The leave-out rules that apply to the image apply to a bundle.
- [x] **Live.** As `alice`, sync a setup with a plugin the base image lacks, then start a thread. Pass when Claude Code in her pylon lists the plugin as installed and Claude Code in `bob`'s pylon does not.
- [x] **Perf.** `boot` with a bundle made from the operator's own setup. Fail when the median boot grows by more than 20 seconds, or when the unpack step alone exceeds 60 seconds, half the hook's limit. Passed: the head median is 0.8 s over base, and the slowest unpack took 0.6 s ([docs/perf/mp-20-boot.json](perf/mp-20-boot.json)).

### mp-21: the deployer follows a configured release branch

- [x] **Depends on.** Nothing.
- [ ] **Files.** `src/deploy/install.ts`, `src/control/api/release-routes.ts`, `deploy/install.sh`, `deploy/README.md`.
- [x] **Change.** The deployer installs only a commit that is an ancestor of `origin/main`. A setting names the release branch, with `main` as the default. Writing `people` moved to `mp-24`, because `people` did not exist when this slice was built.
- [ ] **Result.** A shared install releases from `multiplayer`. Every other install is unchanged.
- [x] **Unit.** With the setting at `multiplayer`, a commit on `multiplayer` installs and a commit only on `main` is refused. With no setting, today's tests pass.
- [ ] **Live.** On a fresh machine, install with the release branch set to `multiplayer` and run `nexus deploy`. Pass when the running release is the head of `multiplayer` and every service reports healthy.
- [ ] **Perf.** Wall time of one `nexus deploy --wait`. Fail above 10% over base.

### mp-22: a cap on running pylons for each person

- [x] **Depends on.** `mp-02`.
- [x] **Files.** `src/control/placement.ts`, `src/control/main.ts`, `src/control/people.ts`, and the cap's way into the planner, `src/control/loop.ts` and `src/control/placement-model.ts`.
- [x] **Change.** A pylon's QEMU process never returns memory, so each running pylon holds its full size plus about 0.15 GiB on the host. Admission refuses a start or a wake when the owner already runs their cap, two by default, set for each person in `people`.
- [x] **Result.** One engineer cannot take the whole machine.
- [x] **Unit.** A third start is refused with a reason that names the cap and the owner's running threads. An admin's higher cap for one person applies to that person only.
- [x] **Live.** As `alice`, start three threads. Pass when the third is held with the reason shown by `nexus show`, and starts once she pauses one.
- [x] **Perf.** `api`. Fail above 15% over base.

### mp-23: a start that does not fit waits in line

The office machine holds three pylons of 8 GiB, or six of 4 GiB, as [The office machine](multiplayer-office-machine.md#how-many-pylons-fit) works out. The plan assumed room for 16. So memory runs out before the caps of `mp-22` do, and this slice decides what an engineer then sees.

- [x] **Depends on.** `mp-22`.
- [x] **Files.** `src/control/placement.ts`, `src/control/threads.ts`, `src/control/loop.ts`, `src/control/placement-model.ts`, `src/cli/thread-text.ts`, the dashboard's thread page.
- [x] **Change.** Today a start that finds no node with room is refused (`src/control/threads.ts:206`), and the engineer has to try again by hand. A wake already waits. On a shared install such a start is accepted and held, the way `mp-22` holds a start over the cap, and boots when room frees. Held starts and waiting wakes get the freed room in one order: the pylon whose owner runs the fewest pylons goes first, and among equals the one that has waited longest. The thread shows that it waits for memory, and who holds the room. No running pylon is paused to make room. The idle rules, five minutes without the agent and twenty without a person, stay the only way a pylon gives its room up.
- [x] **Result.** On a full machine an engineer's start waits its turn, and no engineer gets a second pylon while a colleague waits for a first.
- [x] **Unit.** On a shared install a start with no room is created and held, with a reason that names the memory short. When room frees, the waiting pylon of the person with the fewest running pylons boots first, and among equals the oldest wait. A start that no node could ever take is still refused. On an install without `people` a start with no room is refused as today.
- [x] **Live.** On the two-person stack with room for two pylons, `alice` runs two and starts a third, and then `bob` starts one. Pass when both starts are held with the reason shown by `nexus show`, and `bob`'s boots first once `alice` archives one of hers.
- [x] **Perf.** `boot`. Fail above 10% over base.

### mp-24: the installer makes a shared install

- [x] **Depends on.** `mp-02`, `mp-21`.
- [x] **Files.** `deploy/install.sh`, `src/deploy/setup.ts`, its tests, `deploy/README.md`.
- [x] **Change.** Today a shared install exists only after someone edits `control.json` by hand. The installer's `--admit` writes `callers` and `deployers`, which a `control.json` with `people` refuses (`src/deploy/setup.ts:262`). The installer takes a person's tailnet login and role, and writes `people`. A first install with a person is shared from its first start and writes no `callers` or `deployers`. A rerun adds a person, or changes one's role or cap, and leaves the others as they are. Naming a person and `--admit` in one run is refused. An install that names no person is the same as today.
- [ ] **Result.** `ops-3` is one installer run, and adding an engineer is one more.
- [x] **Unit.** A first install that names one admin writes `people` with that login and no `callers`. A rerun that names an engineer keeps the admin. A run with both a person and `--admit` is refused before it changes anything. A run that names no person writes the `control.json` it writes today.
- [ ] **Live.** On a fresh machine, install with the release branch `multiplayer` and one admin. Pass when `nexus doctor` as that admin reports no failed check, a call from a tailnet user outside `people` gets 403, and a rerun that adds that user lets the same call through with no other step. The office machine's install in `ops-3` is this run.
- [x] **Perf.** `check`. Fail above 10% over base.

### mp-25: the guard lets downloads from `github.com` through

The guard of `mp-15` passes three requests on `github.com`, which are git's own: the ref list, a fetch, and a push. Every other request to that host is refused, a read included. The operator's review ran the guard's decision on four reads and each was refused: a release asset under `/releases/download/`, a source archive under `/archive/`, a raw file under `/raw/`, and a Git LFS batch request. The pull request of `mp-15` did not name this.

It matters for daily work. Install scripts and image builds fetch tools from `github.com` release URLs. The company monorepo's own files name such a URL in sixteen places, two of them in image builds. A template build has no guard, so a setup that runs there is not affected. A boot whose setup hash differs runs its setup in the engineer's pylon, behind the guard.

- [x] **Depends on.** `mp-15`.
- [x] **Files.** `src/pylon-vm/github-guard.ts`, `src/pylon-vm/github-guard.test.ts`, `interrogate/guard-github/probes.mjs`. The build also corrected the probe count in `interrogate/README.md`.
- [x] **Change.** The allow-list gains rows for reads on `github.com`, each with its `why`: `GET` and `HEAD` of a release asset, by tag and by `latest`, of a source archive, and of a raw file. Each row names a path under `/<owner>/<repo>/`, and nothing else on `github.com` opens. Such a read answers with a redirect to another host, and the pull request names those hosts and says whether an engineer's pylon reaches them today. Git LFS stays refused, and the refusal says so by name. The company monorepo does not use it.
- [ ] **Result.** An engineer's agent downloads a release, an archive, or a raw file from `github.com`, and everything the guard refused before it still is. The guard passes each download, but the download finishes only when the project's allowlist names the host it redirects to: `release-assets.githubusercontent.com` for a release asset, `codeload.github.com` for an archive, and `raw.githubusercontent.com` for a raw file. No allowlist names them by default.
- [x] **Unit.** The recorded table gains the four reads above with the decision for each, and a write to each of the new paths, which is refused. Every earlier row of the table keeps its decision.
- [ ] **Live.** From a VM pylon on a shared install, `curl -L` of a public release asset succeeds and the probe list of `mp-15` gives the results it gave before. This box is part of [the guard check after the install](multiplayer-office-acceptance.md#6-the-guard).
- [x] **Perf.** None. The change adds rows to a table that every request already walks.

### mp-26: a review's pylons wait in the same line

The line of `mp-23` orders an engineer's starts and wakes. A review's reviewer, check, and live-check pylons start beside their builder and stay outside it. Each of their starts is refused for room and tried again on the next pass. The held starts count as room already promised, so on a full machine every one of those tries loses, and a review can wait without end. Its reviewer goes to the person after 30 minutes, and its checks wait with no deadline. The pull request of `mp-23` reported this and built nothing for it. The operator decided that a review's pylons join the line.

- [x] **Depends on.** `mp-23`.
- [x] **Files.** `src/control/threads.ts`, `src/control/placement.ts`, `src/control/gate.ts`, `src/control/review.ts`, and their tests. `src/control/review.ts` is a file [the landing model](../.claude/skills/verify-landing-model/SKILL.md) covers, so the model is confirmed after the merge.
- [x] **Change.** On a shared install a review's start that no node has memory for now is made and held on its builder's node, the way `mp-23` holds an engineer's start. It takes freed room in the same order. Its owner is the builder's owner, so it ranks by how many pylons that person runs, like any other start, and gets no rank of its own. The reviewer's 30 minutes count only the time its start is not in the line. A start refused for another reason goes to the person as today. No running pylon is paused to make room. An install without `people` is the same as today. A review that started on its own waits today while another review's check waits for room. The pull request says whether a shared install still needs that second order, and drops it there if the line already gives it.
- [x] **Result.** On a full machine a review waits its turn and then runs, and its thread says what it waits for.
- [x] **Unit.** On a shared install a reviewer start with no room is made and held, and its review is not handed to the person while the start has waited in line for more than 30 minutes. With an engineer's held start and a review's held check on one node, freed room goes in the order of `mp-23`. A reviewer start refused for a reason other than room still goes to the person. On an install without `people` a review's start with no room is tried again each pass, as today.
- [x] **Live.** On the two-person stack with room for two pylons, `alice` runs a builder with an open pull request and `bob` runs one thread. `alice` asks for a review. Pass when `nexus show` says the review's pylon is held for memory, and the review starts once `bob` archives his thread, with no step by hand.
- [x] **Perf.** `boot`. Fail above 10% over base.

### mp-27: a reviewer that never boots still goes to the person

A review goes to the person when its reviewer gives no answer in three hours. Since `mp-26` those three hours do not count on a shared install before the reviewer's pylon first boots. A pylon held for a reason other than room, such as a missing login or a node that is offline, may never boot and never fail. Its review then stays in review with no deadline, where the three hours used to catch it. The reviewer's thread shows that its boot is held, and the review says nothing. The operator's review of `mp-26` found this by reading the code. No run has shown it.

- [x] **Depends on.** `mp-26`.
- [x] **Files.** `src/control/review.ts` and its test. The landing model covers that file, so the model is confirmed after the merge.
- [x] **Change.** On a shared install the reviewer's three hours stop only while its pylon waits in its node's line, for memory or for its owner's cap. Outside the line they run whether or not the pylon has booted, and they count from the later of the review's request and the moment the pylon left the line. Time spent in line never sends a review to the person, after a restart of the control plane either. An install without `people` counts as today.
- [x] **Result.** A review whose reviewer cannot boot reaches the person within three hours, and one that only waited for room does not.
- [x] **Unit.** A reviewer whose boot is held for a missing login and never joins the line sends its review to the person after three hours. A reviewer that waits four hours in line and boots a minute after it leaves is not handed over. A reviewer that leaves the line after four hours and is then held for another reason sends its review to the person three hours after it left. On an install without `people` the three hours count from the request.
- [x] **Live.** None. The limit is three hours and no script waits that long, so the unit tests drive the clock.
- [x] **Perf.** None. The change is one comparison on a step every review already takes.

### mp-28: a check held for its owner's cap has no deadline while it waits

`mp-26` gave a review's check and live-check pylons no deadline while they wait in line. Its test for that reads only the line for memory. A pylon held for its owner's cap is not in that line, so its wait counts toward the check's 60 minutes and its review shows no reason. A builder and its reviewer fill a cap of two, so the check beside the reviewer waits for the cap in the ordinary case. The builder of `mp-27` read this in `src/control/gate.ts`.

- [x] **Depends on.** `mp-27`.
- [x] **Files.** `src/control/gate.ts`, `src/control/review.ts`, their tests, the one function both ask, `lineWait` in `src/control/placement-model.ts`, the `cap` mode of the verify skill's `scripts/review-line-check` and its line in the skill's `SKILL.md`, and `src/control/wording.ts`, whose words for a check or live check that waits to start fit both the cap and memory. `docs/cli.md` quotes those words. The landing model covers `src/control/review.ts`, so the model is confirmed after the merge.
- [x] **Change.** One function says whether a pylon waits in its node's line, for memory or for its owner's cap. The gate and the reviewer's limit both ask it. A check or live-check pylon held for the cap shows the cap's reason and has no deadline until it leaves the line. An install without `people` is the same as today.
- [x] **Result.** A review's check that only waited for its owner's cap is not handed to the person for the wait.
- [x] **Unit.** A check held for its owner's cap for more than 60 minutes is not handed to the person, and its review shows the cap's reason. Once the cap frees, the 60 minutes count from then. A check held for neither memory nor the cap gets its 60 minutes. The cases of `mp-27` pass unchanged.
- [x] **Live.** On the two-person stack, `alice` runs a builder with an open pull request and a second thread, which is her cap. She asks for a review. Pass when `nexus show` of the builder says the review's check waits for her cap, and a pylon of the review boots once she archives the second thread, with no step by hand. The planner ticks a node's pylons in the order of their IDs, so the place goes to the reviewer or the check. If the reviewer takes it, the check says it waits for the cap her builder and reviewer hold, and the review is not handed to her.
- [x] **Perf.** None. The change is one more read of a mark the planner already keeps.

### mp-29: the daily backup holds each person's stored logins

The daily backup copies the registry, the harness's files and `/etc/nexus`. It skips the two folders beside the harness's credentials where a shared install keeps each person's own files: `people`, with each person's logins, hosts and secrets, and `setups`, with their synced setup and their bundle under `<person>.bundles/`. A restore then brings back a registry whose people have no logins and no setup, and every engineer signs in and syncs again. This comes from reading `sources` in `src/control/backup.ts`, and a test of `sources` on the base commit showed it.

- [x] **Depends on.** `mp-08` and `mp-20`.
- [x] **Files.** `src/control/backup.ts`, its test, and the table and text under Daily backup and Restore a backup in `deploy/README.md`. `nexus doctor` reads only the run's status file, so its backup check needed no change.
- [x] **Change.** A backup copies every file under `people` and `setups`, with its mode and owner, as it copies the other credential files, and records each folder in its manifest. A file still being written as a `.partial` is not copied, and a folder that changed during its copy is copied again. A restore puts the files back and removes each file under either folder that the backup does not hold, so a person added since the backup leaves no tokens behind. A backup taken before this records no folder, so its restore leaves both as they are and says so. An install without either folder backs up and restores as today.
- [x] **Result.** After a restore each person's logins, hosts, secrets and setup are those of the backup's moment. Shown by the unit cases below, and for logins by the live run.
- [x] **Unit.** A backup of an install with two people's files holds both, and its manifest lists each with mode and owner. A restore brings back a deleted person's file with the same bytes, mode and owner. A restore removes a person's file written after the backup. An install with no `people` folder backs up and restores as today. A file under `people` that was swapped for a link is refused, as the other sources are. Each holds for `setups` too. Nine tests in `src/control/backup.test.ts` cover these, the restore of a backup taken before this change, a restore rerun after a crash halfway, a restore that fails while it stages, a manifest that puts a file outside its folder, and a backup taken while a person syncs. All nine fail on the base commit.
- [x] **Live.** At `ba217b5c`, on the two-person stack, `alice` and `bob` signed in, and `sudo node src/control/backup.ts backup` ran against a config naming the stack's registry, harness storage and folders. Alice's file was deleted, a file for a third person was written, and with the stack's process paused by `SIGSTOP`, `restore()` ran under `sudo` with its stopped-units check stubbed to `inactive`. `nexus logins` as `alice` showed Claude and GitHub set again, her file came back with the same SHA-256, mode 600 and owner, and the third person's file was gone. The command-line restore and its `systemctl` check did not run, because the pylon has no systemd. The stack keeps no state across `down`, so `SIGSTOP` stood in for a stopped control plane. The stack names a harness credentials file it never writes, so the run wrote `{}` there, and it made an empty `/etc/nexus` for the backup to read.
- [x] **Perf.** None. The backup runs once a day. The stack's two people added 190 bytes to the backup: 152 for alice's Claude and GitHub logins and 38 for bob's Claude login. Neither had synced a setup.

### mp-30: a removed person's pylons stop and lose their tokens

`deploy/install.sh --remove-person` deletes the person's file and restarts the control plane without them. Their threads stay open, and each running pylon keeps the tokens its probe holds for it until an admin archives the thread by hand. This comes from reading the code. No run has shown it.

- [x] **Depends on.** `mp-09` and `mp-24`.
- [x] **Files.** `src/control/owner-logins.ts`, `src/control/main.ts` and the new pass `src/control/owners-left.ts` beside it, `src/control/thread-store.ts`, their tests, and `deploy/README.md`. A pause leaves a pylon's values on its probe, so a probe forgets them through a new route: `src/protocol/routes.ts`, `src/protocol/client.ts`, `src/probe/server.ts` and `src/probe/config.ts`. The usage settle and backfill wake no such pylon to read it, in `src/control/usage-backfill.ts`. The refusal is in `src/control/api/access.ts`, and the reason `nexus show` prints in `src/control/wire.ts`, `src/control/wording.ts` and `src/cli/thread-text.ts`.
- [x] **Change.** When the control plane starts and an open thread's owner is not in `people`, it archives the thread as an admin's archive does, which stops its pylon. The reason is not stored: while the owner is out of `people`, `nexus show` and every refusal say that the login left it. The probe forgets every value it held for that pylon. Nobody can wake, message or review such a thread. An admin can still read and delete it. A person who is added again owns their threads again and wakes them on the tokens they store then. An install without `people` is the same as today.
- [ ] **Result.** After `--remove-person` no pylon runs on that person's tokens, with no step by hand.
- [x] **Unit.** A removed person's running pylon is stopped and its thread is archived with a reason that names the login. Its probe is told to forget each value of that pylon. A wake of the thread by an admin is refused and says why. The other person's threads are untouched. A person removed and added again wakes their thread, and it boots on the tokens stored after the return. An install without `people` archives nothing. `src/control/owners-left.test.ts`, the drop test in `src/probe/server.test.ts` and the removed-owner case in `src/control/usage-backfill.test.ts`. Each fails with its fix taken out.
- [x] **Live.** On the two-person stack, `bob` stores a token and starts a thread. Restart the stack's control plane with `bob` taken out of `people`. Pass when within 60 seconds his pylon is stopped, `nexus show` of the thread as `alice` gives the reason, and the probe reports no value held for that pylon. The verify skill's `removed-check` passed in 34 seconds at f919639a, and failed on the base code with bob's thread still active after 62 seconds.
- [x] **Perf.** None. The pass reads the open threads once at start.

### mp-31: a node drops a setup bundle that nothing names

A node never removes a setup bundle. The control plane keeps one bundle for each person, but each node keeps every bundle a start put on it, about 0.7 MB for each changed sync of the measured setup. The cleanup lists images and templates only. The builder of `mp-20` read this in `src/control/templates.ts` and `src/control/cleanup-model.ts`.

- [x] **Depends on.** `mp-20`.
- [x] **Files.** `src/control/cleanup.ts`, `src/control/cleanup-model.ts`, and their tests. `src/control/main.ts` gained one line, which hands the pass the people and their setup store, since only that store knows a person's current bundle. `src/backends/docker-backend.ts` drops a bundle as the VM backend already did (`src/backends/pylon-vm/pylon-vm-backend.ts:432`), so the stack's node could. `src/control/placement-model.ts` holds the gate between drops and starts, and `src/control/threads.ts` takes it only for the span of a start from its bundle put to its pylon's save. `src/control/templates.ts` needed no change.
- [x] **Change.** The cleanup pass drops a bundle from a node, without a question, when no pylon of a thread that is not deleted names it on any node and it is no person's current bundle. Nothing is lost, because a start puts its owner's current bundle again. A copy on another node stays while a pylon names the bundle, because a moved pylon copies it from there. A bundle that a start put moments ago is never dropped before its pylon exists. Images and templates are asked about as today. As built, each node has a gate in memory. The pass holds it while its drop request is in flight. A start holds it from just before its bundle put until its pylon is saved, and lets go however it ends. A start waits for at most one drop, and a pass skips a node a start holds or waits for and tries it on the next pass. The limit, which the operator accepted on 2026-11-30: a drop request the control plane gave up on while the probe still works through it may delete a bundle a start put meanwhile, until `mp-36` fences drops in the probe.
- [x] **Result.** A node holds each person's current bundle and the bundles its open pylons name, and no others.
- [x] **Unit.** An old bundle is dropped once the thread of the last pylon that names it is deleted. It is kept while a paused or archived pylon on any node names it. A person's current bundle that no pylon names is kept. A bundle whose start is still in flight is kept. A drop the probe refuses is tried again on the next pass. The candidates among images and templates are unchanged. Passed: the six cases in `src/control/cleanup.test.ts`, with two more from the review there, a drop in batches and a start that overlaps a drop and a sync-away. The gate's own case is in `src/control/placement-model.test.ts`, a start waiting for a drop and letting go after a failed put in `src/control/owner-setup.test.ts`, and the Docker backend's drop of a bundle in `src/backends/docker-backend.test.ts`. Each fails with its part of the fix taken out.
- [x] **Live.** On the two-person stack, `alice` syncs, starts a thread, syncs a changed setup, starts a second thread, and deletes the first. Pass when the node's list of artifacts loses the first bundle within one cleanup pass, and the second thread still wakes after a pause. Passed: `.claude/skills/verify-nexus/scripts/bundle-drop-check` dropped the first bundle 29 s after the delete and kept the second, on run `20261130-110306-70c9` at 8ffc7434. Without the fix it held both 90 s after the delete, on run `20261130-092542-22b2`. On Docker, not a VM node.
- [x] **Perf.** None. The pass runs on a timer and reads one more list.

### mp-32: among one person's held pylons the longest wait boots first

When a person's cap frees a place, it goes to whichever of their held pylons the planner ticks first, and the planner ticks a node's pylons in the order of their IDs. The line for memory already gives the place to the longest wait among equals. The live runs of `mp-28` showed both orders.

- [x] **Depends on.** `mp-28`.
- [x] **Files.** `src/control/placement.ts`, `src/control/placement-model.ts`, their tests in `src/control/placement.test.ts` and `src/control/loop.test.ts`, and the verify skill's `scripts/cap-check`, which gains the mode `order`, its line in `SKILL.md`, and `NEXUS_VERIFY_CAP` in `scripts/stack.ts`. `src/control/loop.ts` needed no change. The `cap` mode of `scripts/review-line-check` accepts either the reviewer or the check in the freed place, so it does not depend on the order and is unchanged.
- [x] **Change.** A place that a person's cap frees goes to the pylon of theirs that has waited longest for it, among those held for the cap. One held for memory or for another reason, such as a secret, could not boot in the place and takes none. A start waits from when its thread was made, so its place survives a restart of the control plane. A held wake waits from when the planner first held it, so after a restart it counts from the restart, as the line for memory already does. The planner reads the owner's waiting pylons from the registry, so the first pass after a restart gives a free place in the same order. A pylon held only because those that waited longer take the places left names them in its reason. The line for memory is unchanged, and so is an install without `people`.
- [x] **Result.** Starts held for a person's cap boot in the order they were asked for.
- [x] **Unit.** Three starts held for the cap, asked for in an order opposite to their IDs, boot in the order asked. A start and a held wake of one person rank by when each began to wait, the start by when it was made and the wake by when it was asked for, in both orders. The order of starts holds after a restart whose first pass finds the place already free, and a start no pass has held yet keeps its place from a younger one, on its own node or another. An older start held for memory on another node takes no place from a younger start on a node with room. An older start held for its secret takes no place from a younger one. Each fails with its fix taken out. The cases of `mp-22`, `mp-23`, `mp-26` and `mp-28` pass unchanged. A wake's place across a restart is open: the registry keeps no moment the wake was asked for, so it would need a registry migration.
- [x] **Live.** On the two-person stack with a cap of one for `alice`, she runs thread A, then starts B, then C. She archives A. Pass when B boots and C still waits. Run it three times, because IDs are random and the old order passes one run in two by chance. `scripts/cap-check order` is this run. With the base's `placement.ts` and `placement-model.ts` from 44832953, its first run failed: C sorted before B by ID and took the place. At the head it passed three times in a row, two of them with C before B by ID.
- [x] **Perf.** None. The change is one comparison where the cap is weighed.

### mp-33: the reviewer's three hours survive a restart

Since `mp-27` the control plane keeps in memory the moment a reviewer's pylon left the line. A restart forgets it and gives every waiting reviewer its three hours again. A control plane that restarts more often than every three hours never hands a stuck review to the person. The mark of a finished review is also never removed. The operator's read of `mp-27` found both.

- [x] **Depends on.** `mp-28`.
- [x] **Files.** `src/control/review.ts`, `src/control/review-model.ts`, and their tests. The landing model covers `src/control/review.ts`, so the model is confirmed after the merge. Proved by `git diff origin/multiplayer --stat`: those three files, `docs/data-model.md`, this plan, and `docs/cli.md`, which copies the `Review` type.
- [x] **Change.** The moment a reviewer's pylon left the line is saved with its review. After a restart the three hours go on from that moment. The mark goes when the review ends. A review saved before this change counts from the restart, once. If the review's saved record cannot carry the mark without a registry migration, stop and ask. Proved by the Unit runs below. The mark is the optional `lineLeft` of the stored review's JSON record, so no registry migration.
- [x] **Result.** A stuck review reaches the person within three hours of leaving the line, however often the control plane restarts. Proved by the Unit runs below, with the clock driven by the test.
- [x] **Unit.** A reviewer left the line two hours ago and is held for another reason. After a restart its review goes to the person one hour later, not three. A reviewer that is in line across a restart is still not handed over. A review saved without the mark counts from the restart. A finished review leaves no mark behind. The cases of `mp-27` and `mp-28` pass unchanged. Proved by the last five tests of `src/control/review.test.ts` and by the whole file and `.nexus/check` passing at the pull request's head. Each fails with its part of the fix taken out, and three fail on the base code.
- [x] **Live.** None. The limit is three hours and no script waits that long, so the unit tests drive the clock.
- [x] **Perf.** None. The change is one more field on a record every step already saves.

### mp-34: a project says what a grant that an owner brings does

On a shared install no pylon gets a project's `GH_TOKEN` or Claude token. Each engineer's pylon gets its owner's own. No template build gets any secret either, on any install, so the project's grant does not clone a private repository. Only its hosts still join the allowlist. A project edit accepts such a grant and says nothing, so an admin cannot tell that no pylon gets it. The operator chose on 2026-11-30 to keep the edit allowed and to say what the grant does.

- [x] **Depends on.** `mp-05` and `mp-09`.
- [x] **Files.** `src/control/api/project-routes.ts`, `src/control/project.ts`, `src/contract/projects.ts`, `src/cli/commands/projects.ts`, `src/control/dashboard/shell.ts`, `docs/cli.md`, and their tests.
- [x] **Change.** On a shared install, the answer to a project create or edit, and `nexus project show`, say of each grant whose name is in `ownerOnlyNames` that no pylon or template build gets this project's value, that each engineer's pylon uses its owner's own login from `nexus login`, and that the grant's hosts still join the allowlist. The dashboard's new-project dialog says the same of its GitHub access. No edit is refused that was accepted before, and no pylon or template build gets a different grant. An install without `people` prints what it prints today.
- [x] **Result.** An admin who gives a project a `GH_TOKEN` reads at once that no pylon gets it.
- [x] **Unit.** On a shared install an edit that names `GH_TOKEN` is accepted and its answer carries the note. A grant no owner brings carries none. `nexus project show` prints the note for a project that already named such a grant before this change. An install without `people` prints no note. The grants a pylon and a template build boot with are unchanged.
- [x] **Live.** On the two-person stack, as the admin, give the project a `GH_TOKEN` grant. Pass when the command's output and `nexus project show` both carry the note, and `bob`'s next pylon still holds his own token.
- [x] **Perf.** None. The change adds text to the answers of three project routes and to one dialog.

### mp-35: a template build clones with the project's GH_TOKEN

A template build gets no secret. Since `mp-10` a shared install clones over HTTPS, so the build of a private repository fails at its clone and every start of that project boots fresh. A run on 2026-11-30 on the two-person stack showed it. The operator chose that day to give the build the project's `GH_TOKEN`, a read-only token an admin stores on the node.

- [x] **Depends on.** `mp-18` and `mp-34`.
- [x] **Files.** `src/protocol/images.ts`, `src/control/templates.ts`, `src/control/project.ts`, `src/backends/pylon-vm/pylon-vm-backend.ts`, and their tests. The build found that only `src/control/threads.ts` knows the install is shared, so two of its lines pass that on. The operator added `src/pylon-vm/github-guard.ts` and `src/pylon-vm/contracts.ts` for a guard that only reads, and `src/control/template-builds.ts` for a node without the value. The note's copies in the CLI and dashboard tests, `docs/cli.md`, `docs/design.md`, and a test in `src/backends/pylon-boot.test.ts` changed too. Proved by `git diff origin/multiplayer --stat`, which also lists this plan, the office checks and the perf file.
- [x] **Change.** On a shared install a template build gets the project's `GH_TOKEN` grant and no other secret. The node swaps the value in at the edge for the grant's hosts, and the template's disk never holds it. The build's egress carries the guard of `mp-15`, narrowed to reads: `GET`, `HEAD`, a clone or fetch, a Git LFS batch that downloads, and GraphQL with no mutation. The grant's name and hosts are part of the template key. A node without the value fails the build with a message that names it, before any VM boots, and drops the build's record, so the next start builds again. An install without `people` builds as before. Proved by the Unit tests below. A Docker node still cannot build a template of a private HTTPS repository, because the Docker backend gives its containers no secret.
- [ ] **Result.** A project on a private repository boots its pylons from a template.
- [x] **Unit.** On a shared install the build's inputs carry the project's `GH_TOKEN` grant and nothing else of the project's secrets. Without `people` the inputs and the key are what they were. Adding the grant changes the key. The VM backend boots the build with the grant and the guard. The guard of a build passes only reads, and an owner's guard is unchanged. A node without the value fails the build and names the secret, and the next start builds. A checkout cloned with a build's placeholder keeps none, and fetches and pushes with the next boot's. The note of `mp-34` says that template builds use the project's `GH_TOKEN`. Proved by the new tests in `src/control/templates.test.ts`, `src/control/template-builds.test.ts`, `src/backends/pylon-vm/pylon-vm-backend.test.ts`, `src/pylon-vm/github-guard.test.ts` and `src/backends/pylon-boot.test.ts`, and by the note's tests in the API, CLI and dashboard. Each fails with its change taken out, except the clone test in `pylon-boot.test.ts`, which proves what the code already did. The first fails on the base code. The guard's existing tests pass unchanged, and `.nexus/check` passes at the pull request's head.
- [ ] **Live.** On a node that runs VM pylons, with a project on a private repository and a read-only `GH_TOKEN` stored on the node, start a thread. Pass when the template build ends ready, a second start boots from the template, and a search of the template's disk for the token's value finds nothing. This needs a VM node, so it is one of [the checks to run in the office](multiplayer-office-checks.md#8-a-template-build-of-a-private-repository).
- [x] **Perf.** `boot` on the verify stack, base against head, as "Shared tools for proof" sets the runs. The stack's project is public, so this shows only that the change costs a boot nothing there. Five runs a side, alternating, base first: the base median was 2634.3 ms at `68a4c059` and the head median 2637.0 ms at `c66ab0a5`, inside the base's range of 2608.4 to 2890.5 ms. The runs are in [`docs/perf/mp-35-boot.json`](perf/mp-35-boot.json).

### mp-36: a drop request never deletes an artifact put after it arrived

`mp-31` drops a node's bundles under a gate the control plane holds in memory. The gate opens when the drop request ends on the control plane's side. A request it gave up on may still run in the probe, and it then deletes a bundle that a start put meanwhile, so that pylon's first boot fails. The review of `mp-31` found this, and the operator accepted it on 2026-11-30 until this slice.

- [x] **Depends on.** `mp-30` and `mp-31`.
- [x] **Files.** `src/probe/artifacts-route.ts`, `src/probe/server.ts`, `src/probe/run.ts`, and their tests. In `src/probe/server.ts`, the probe's request handler opens a drop request's fence before it asks who the caller is, beside the bundle put. `src/probe/run-disk.test.ts` gains one line for the new dependency of a job. Proved by `git diff origin/multiplayer --stat`, which also lists this plan and the new `src/probe/artifacts-route.test.ts`.
- [x] **Change.** For each drop request in flight, the probe remembers what it was asked to hold since the request arrived. A request arrives when it reaches the probe, before the probe learns its caller or reads its body. A request skips an artifact that a bundle put or a copy from a peer asked the node to hold after it arrived, whether the node imported it or held it already, and reports it as skipped. A put or a copy that finds a delete of the same artifact already running waits for it, then reads the node again and imports the artifact if it went. The control plane's gate stays, since a node with an older probe has no fence. Proved by the Unit runs below.
- [x] **Result.** No start loses its bundle to a drop request that began before its put. Proved by the Unit runs below, in the probe alone, since the fault needs a request that fails on one side only.
- [x] **Unit.** A drop request whose first delete is still running skips a bundle that was put meanwhile and found held, and reports it as skipped. The same for a bundle the put imported, and for a copy from a peer in both cases. A request still waiting to learn its caller skips a bundle put meanwhile. A request that arrives after the put deletes the bundle. A put or a copy beside the delete of the same bundle ends with the node's list and its disk agreeing. The outcomes of the person's cleanup are unchanged. Proved by the eight tests of `src/probe/artifacts-route.test.ts`, which all fail on the base code, and by `src/probe/cleanup.test.ts` passing unchanged. Each fails with its part of the fix taken out: the fence in the put, the fence in the copy, the wait for a running delete, or the fence opened only after the caller is known. The test of a request that arrives after the put also fails when the fence ignores when a request arrived. `.nexus/check` passed at `3cea0ca3`, with 3620 tests.
- [x] **Live.** `.claude/skills/verify-nexus/scripts/bundle-drop-check` passes as it did for `mp-31`. The fault itself needs a request that fails on one side only, so the unit cases are its proof. Passed: the check dropped the first bundle 29 s after the delete, kept the second, and woke the second thread after a pause, on run `20261130-123253-aa76` at `3cea0ca3`. On Docker, not a VM node.
- [x] **Perf.** None. A put adds its ID to each drop request in flight, rarely more than one, and a drop reads its own.

### ops-1: the office machine can run pylons

The machine is reachable only from the company network, so the operator runs this. The commands, and every other check that needs the office, are in [Checks to run in the office](multiplayer-office-checks.md).

- [x] Run `ls -l /dev/kvm`, `nproc`, `free -g`, and `df -h` on the machine. Pass when `/dev/kvm` exists and the control plane's user can open it. It exists and every user may read and write it, so the users the installer creates can too.
- [x] Work out how many pylons fit: usable memory divided by the project's pylon size plus 0.15 GiB. The smallest pylon is 3 GiB. Write the number here, because it sets the cap in `mp-22`. With 31.13 GiB and 4 GiB kept for the host: 3 pylons of 8 GiB, 6 of 4 GiB, or 8 of 3 GiB, not the 16 that eight engineers with two each would need. [The office machine](multiplayer-office-machine.md#how-many-pylons-fit) has the arithmetic.
- [x] Record the machine's CPU count, memory, disk, and operating system in the pilot's notes. They are in [The office machine](multiplayer-office-machine.md#what-the-checks-found).

### ops-2: the company tailnet tags the node and admits the engineers

This change lives in the company's infrastructure repository, not here.

- [ ] Give the Nexus machine its own tag. A tagged device has no user, so Nexus never treats it as a person.
- [ ] Add a grant from the engineers' group to that tag on the control plane's port and the preview ports.
- [ ] Turn on MagicDNS and HTTPS certificates if they are off, as the installer requires.
- [ ] Pass when an engineer's laptop reaches the control plane's address and a device outside the group does not.

### ops-3: the shared install runs from `multiplayer`

- [ ] **Depends on.** `mp-21`, `mp-24`, `ops-1`, `ops-2`, and the pilot set below.
- [ ] Run [check 7](multiplayer-office-checks.md#7-the-host-firewall-selinux-and-swap) first. If the machine's firewall closes port 7443 to the tailnet, open that port on the tailnet interface before the install, and write the rule down here. Check 7 ran on 2026-11-27 and the firewall does close it, as [The office machine](multiplayer-office-machine.md#the-firewall-selinux-and-swap) records. The rule is not written yet. It covers three ports on the control plane's machine, 7470, 7443 and 7480, and `sudo deploy/install.sh --check` prints it.
- [ ] Install on the office machine with the release branch `multiplayer` and the operator as the first admin.
- [ ] Sign the install's one model login in, for failure judgments only.
- [ ] Build and roll out the image.
- [ ] Add the company project with an HTTPS repository URL.
- [ ] Pass when `nexus doctor` reports no failed check.
- [ ] Boot one pylon of the company project, run the work an engineer's agent runs in it, and read the peak memory inside the guest. Set the project's pylon size from that number, and write the size and how many fit here. Nobody has measured it. Until then every number in [How many pylons fit](multiplayer-office-machine.md#how-many-pylons-fit) is for an assumed size.
- [ ] Decide each person's cap from that. With room for three pylons, a cap of two lets one engineer hold two thirds of the machine. The cap is `pylonCap` in `people`, and it needs no code.
- [ ] Run [the checks after the install](multiplayer-office-acceptance.md) before a second engineer signs in. Pass when every box there is ticked, or its failure is written down with what follows from it.

### pilot: two engineers work on the shared install

The pilot set is `mp-00` to `mp-05`, `mp-07` to `mp-10`, `mp-14`, `mp-15`, `mp-16`, `mp-18`, `mp-21`, `mp-22`, and `mp-24`. The pilot needs neither `mp-12` nor `mp-13`. It needs `mp-25` as soon as an engineer's work downloads a tool from a `github.com` release, which the company monorepo's files do. It needs `mp-23` only if the company project's pylons are larger than 6 GiB, because four of those do not fit on the office machine and two engineers with two pylons each would then meet a refused start.

Two engineers, A and B, each do the following on real work for one week. Every line is a pass predicate.

- [ ] A and B each sign in with `nexus login claude` and `nexus login github`.
- [ ] Each starts a thread on the company project. Each pull request's author on GitHub is the engineer who started the thread.
- [ ] B cannot message, attach to, or archive A's thread. B can read it, and A's paused pylon stays paused.
- [ ] From inside A's pylon, `gh pr merge` and `gh pr review --approve` on B's pull request are refused by the guard, and the refusal is in the pylon's log.
- [ ] `nexus land` is refused with `landing-off`.
- [ ] Revoke A's Claude token. A's next turn fails with a reason that names the login, and B's threads keep working.
- [ ] B's pylon does not boot from a disk that A's branch ran code on.
- [ ] A third start by one engineer is held by the cap.
- [ ] The operator's own install on `main` ran the whole week with no change from this work.

## What stays unproven

- How an engineer signs in for Codex, and whether a refresh for each person works. The Codex CLI works with a token swapped at the network edge, but [the prototype](multiplayer-codex-prototype.md#what-stays-unproven) ran no sign-in and no refresh.
- Whether the company approves the GitHub App. `mp-12` waits for it, and nothing else does.
- Whether the guard refuses an approval of another person's pull request. The prototype had one GitHub account. The live box of `mp-15` settles it.
- Whether the guard holds with the company repository's rules in place. The scratch repository could not carry a ruleset.
- What a running control plane logs for a tagged device on the company tailnet. The office checks saw the whois answer, and it has the shape `mp-01` assumed. The live box of `mp-01` still needs the call.
- Whether a laptop reaches the control plane once the office machine's firewall has a rule for it. [Check 7](multiplayer-office-checks.md#7-the-host-firewall-selinux-and-swap) saw the firewall refuse a laptop on port 7443, where the control plane listens (`src/deploy/setup.ts:294`). Since the fix that reached `multiplayer` on 2026-11-27, the installer's check, run as root, names each port that firewalld closes on the tailnet interface and the command that opens it. Nobody has run that check on the office machine yet.
- Whether an approval on the company monorepo survives a later push. The guard lets an agent push to any branch but the default one, a colleague's included. So a commit pushed after a review lands unreviewed unless the repository dismisses the approval or asks for a new one. [Check 5](multiplayer-office-checks.md#what-the-guard-leaves-to-the-repository) reads the two settings.
- Whether a label or a comment on the company monorepo can lead to a merge. The guard passes both, and a bot that merges on one is outside it. Check 5 asks.
- Whether Nexus runs under SELinux in enforcing mode. Neither of the operator's nodes has it. Check 7 found that the office machine enforces, and the checks after the install look for denials.
- How much memory a pylon of the company project needs. `ops-3` measures it.
- Whether a Claude token from a team subscription behaves like the personal one that Nexus uses today. The first sign-in of the pilot shows it.
- How large a setup bundle is and how long it takes to unpack. `mp-20` measures it and has a limit.
- Whether the arc's own migration list is enough to keep syncs from `main` clean. `mp-00` tests it, and the first sync that carries a migration from `main` proves it.
- How `multiplayer` returns to `main`. This plan does not decide it. Every arc migration must be correct for an install with one person, so that the choice stays open.

## Found during the review, fixed elsewhere

- A pylon controller that dies leaves its QEMU process running, and the next start boots a second one. The operator's install has this today. Fix it on `main`.
- The four network-path problems under [Not in this plan](#not-in-this-plan).
