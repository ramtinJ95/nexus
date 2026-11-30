---
name: verify-nexus
description: Drive a local Nexus stack (control plane, probe, Docker pylons) through its real user surfaces, the Mac `nexus` CLI and the control plane's web dashboard, and capture proof. Use when you need to show a Nexus change works end to end, such as starting a thread, messaging its agent, archiving and waking its pylon, or deleting it, rather than only passing unit tests.
---

# Verify Nexus

Nexus runs coding agents in microVMs called pylons. A thread is one pi-durable conversation plus one pylon. People use it through the Mac `nexus` CLI (`src/cli/nexus.ts`, contract in `docs/cli.md`) and the dashboard that the control plane serves at `/`. Both sit on the JSON API, whose core is `src/control/api/server.ts`, with one route module per feature under `src/control/api/`. The other surfaces are not mapped here: the in-pylon `nexus` CLI (`images/pylon/nexus`), the probe's HTTP API, and `POST /v1/images`, which records an image built elsewhere. `nexus image build`, `rollout` and `rollback` need a caller in `deployers`, and the stack lists none, so `stack.ts` seeds its Docker image as current in the registry before the control plane starts.

This skill never drives the home-lab deployment on `rj-firebat` and `infra-testbench`. That deployment is the user's real instance. It also sits on the home tailnet, which this machine reaches only through ts-home. Every recipe here runs against a local stack that the skill starts and stops itself.

## The local stack

`scripts/verify-nexus up` starts one process, `scripts/stack.ts`. It uses the same wiring as `src/checks/control/thread-on-node.ts`:

- The real control plane comes from `startControlPlane`: the registry, the reconcile loop, the pi-durable harness, the API and the dashboard. It listens on `http://127.0.0.1:7470`.
- A real probe comes from `startProbe`, on `127.0.0.1:7480`, with the Docker backend (`src/backends/docker-backend.ts`). Each pylon is a container named `pylon-<thread>`, built from an image the stack builds: Node 24, git, Herdr Core, the pi-env daemon, the in-pylon CLI and a one-commit bare repository at `/srv/verify.git`. Each pylon's first boot clones it into `/home/user/workspace/repo` and records `refs/nexus/base` at its commit, as a pylon-vm does. The image also holds a second bare repository at `runs/<run>/template.git`, at the same absolute path as on this machine. Its `main` has a `.nexus/setup` that runs `scripts/install.sh`. Its branch `alice/wip` changes only that script, which then leaves `alice-wrote-this` in the checkout, and its branch `setup-change` changes `.nexus/setup`. The repository is what `state.json` names as `templateRepo`, a `file://` URL. The control plane reads a project's `.nexus/setup` only from an `https://` or `file://` remote it can reach, so a thread of `spoon` always boots fresh, and only a project that names `templateRepo` can boot from a template.
- Only the production boundaries are replaced:
  - tailscaled's whois is a fake LocalAPI socket. It answers with the real LocalAPI's shapes from `src/test-support/people.ts`, which holds two people and one node. `alice` (`alice@example.com`, node `nALICE`) and `bob` (`bob@example.com`, node `nBOB`) each have a device with a user. The node (`nNEXUSNODE`) has the tag `tag:nexus-node` and no user. Port 7480 is the node, which is the probe. A connection through bob's port, `127.0.0.1:7471`, is bob, and one through the node's port, `127.0.0.1:7472`, is the node, which the API does not allow, so it reaches only `GET /v1/whoami`. Every other caller is alice. The API allows both people, so the CLI and the dashboard may start and message threads as either. The first time whois names an identity, `stack.log` gets a line such as `whois: answered nBOB as bob@example.com` or `whois: answered nNEXUSNODE as tags tag:nexus-node`, and the control plane's log gets one such as `api: caller nBOB is user bob@example.com` or `api: caller nNEXUSNODE is no user, tags tag:nexus-node` the first time the API admits a caller. The probe's whois names every caller as the control plane.
  - The model is scripted (`src/control/harness/test-fixture.ts`). A message `bash: <command>` makes exactly one bash tool call in the pylon, then the answer `scripted answer after toolResult`. A message `stream: <n>` gets the answer `word0 word1 ...` of n words, written one word every 20 ms, so it streams as a real model's does. Any other message gets `scripted answer after user`.
  - `tailscale serve` is `src/probe/fake-tailscale.ts`, so the Mac's work tailnet is never touched.
- Seed data, created through the API: image `img-0000000000aa` made current, node `verify-node`, and project `spoon` (`/srv/verify.git` on `main`, 1 CPU, 3 GiB, 1 GiB disk).
- With `NEXUS_VERIFY_THREADS=<n>` set for `up`, the registry also starts with n archived threads of `spoon`, started in turn by alice and bob, and `spoon` is written to the registry with them rather than added through the API. Reconcile boots none of them. `scripts/mp-probe.ts api` uses it.
- With `NEXUS_VERIFY_PEOPLE=1` set for `up`, control.json names `people` in place of `callers`: `alice@example.com` is an admin and `bob@example.com` an engineer, each admitted by login. The control plane's log then names each thread's owner as the login that started it, and `nexus show --json` reads it as `.thread.owner`. Without it the install is solo and the operator owns every thread. A shared install starts a person's thread only with `--claude`, so its threads cannot run a turn here, since the stack's image has no Claude Code and its model is the harness's. `scripts/mp-probe.ts` takes the variable through to `up` too, and its starts then name Claude Code.
- With `NEXUS_VERIFY_REVIEWS=1` set for `up`, the control plane runs its review loop and PR watch against a GitHub stand-in (`scripts/github-stand-in.ts`) instead of GitHub. Project `spoon` then names `https://github.com/verify/spoon.git`, which the control plane and each pylon read as a local repository with a branch `review-me` one commit past `main`. The stand-in serves one open pull request, `verify/spoon#1` from `review-me`, which a branch any pylon pushes links. It answers only the reads a review makes, throws with the call's name for any other, and refuses a merge or an approval. Without it the stack has no GitHub client and runs no review loop.
- With `NEXUS_VERIFY_HOLDS=1` set for `up`, each pylon that is not stopped holds the memory its boot asked for in the node's `committedMemoryGiB`, as a VM pylon does. Docker's own backend reserves nothing, so without it the node never runs short of memory and no start or wake waits for room. The node's memory is its host's, so a script sizes its pylons from `nexus nodes --json`.

Isolation: one stack per machine. The control plane reaches probes only on port 7480, and containers keep the bridge port they booted with, so all six ports are fixed: 7470 API as alice, 7471 API as bob, 7472 API as the node, 7480 probe, 7481 preview gateway, 7482 in-pylon CLI bridge. `up` refuses to start while any of them is taken or a previous run was not cleaned up. Never drive a stack this skill did not start. If `doctor` fails on a stack you did not start, stop and report it rather than killing it.

All state lives under `<repo>/.verify/nexus/`, which `.gitignore` ignores. A run's scratch state is in `runs/<run>/`, including `stack.log`, the registry and the harness storage. The fake tailscaled socket is in a `/tmp/nexus-verify-*` directory instead, which `socket-dir` names, because a socket path in a long worktree path would pass macOS's 104-byte limit. `down` removes it. A run's evidence is in `evidence/<run>/`. `current` names the run that is up.

## Launch

Prerequisites: Docker Desktop running, Node 26 or newer, `npm ci` and `npm run build` done in the repo, and network access for the first image build, which pulls `node:24-bookworm-slim` and installs Herdr Core from releases.herdr.dev. The Claude Code sandbox blocks both the Docker socket and local port binding. If a command fails with `permission denied ... docker.sock` or `listen EPERM`, the sandbox stopped it. Hand the run to a worker outside the sandbox, or ask the user to run it with `!`.

```sh
V=.claude/skills/verify-nexus/scripts/verify-nexus   # from the repo root
$V up
```

`up` prints `verify-nexus: ready. API and dashboard at http://127.0.0.1:7470, evidence in <dir>` once the stack is usable. By then the image is built, the probe and the control plane are listening, the seed data is in, and `verify-node` reports `online`. It waits up to 15 minutes, because the first image build is slow. Later builds reuse Docker's layer cache. If the stack dies first, `up` prints the tail of `stack.log` and exits 1. Run `$V down` before trying again.

## Doctor

```sh
$V doctor
```

This is read-only. Each check prints one `ok` or `FAIL` line, and the exit code is 1 when any check fails. A `pylons of this run:` line and any `note` lines are information, not checks. It checks:

- the run's `state.json` exists;
- the recorded pid is still this run's `stack.ts`;
- the stack's pid holds each of the five ports;
- the stack was started from the checkout's current `HEAD`, with a note if the tree was dirty;
- Docker answers and holds the run's pylon image;
- `nexus nodes --json` through the API shows `verify-node` online;
- `GET /v1/whoami` through 7470 names `nALICE`, through 7471 names `nBOB`, and through 7472 names `nNEXUSNODE`.

It also lists the run's pylon containers. Run it before driving, and again whenever a result looks wrong. After you change code under `src/`, the running stack is stale. Run `$V down` and `$V up` again: doctor's revision line only catches new commits, not uncommitted edits.

## Drive

Every driver records evidence. Each call writes `NN-<step>.cmd`, `.stdout`, `.stderr` and `.exit` into the run's evidence directory. Then it echoes stdout and stderr and exits with the command's own exit code. The one exception is `$V browser`: playwright-cli exits 0 when an action fails, so a step whose output reports `### Error` exits 1 and records 1. Give each step a short, unique name.

- **Mac CLI**, which is the primary surface. `$V cli <step> -- <nexus args>` runs `node src/cli/nexus.ts` as alice, with `NEXUS_URL=http://127.0.0.1:7470` and `NEXUS_SOCKS=none`, which is the documented direct mode. `$V cli <step> --as bob -- <nexus args>` runs it as bob, with `NEXUS_URL=http://127.0.0.1:7471`. `--tty` after `--as` runs it on a pty, for a command that needs a terminal such as `attach`, and records the pty's one stream as the step's stdout. The recorded `.cmd` names the person in `NEXUS_VERIFY_AS`. Add `--json` for assertions. Stdout is then one JSON value, and on failure stderr is `{"error","kind","status","code"}`. Exit codes follow `docs/cli.md`: 0 for ok, 1 failed, 2 unreachable, 3 refused, 4 not-found, 5 conflict, 64 invalid.

  ```sh
  $V cli start -- start --project spoon --title "Proof thread" --json
  $V cli show -- show th-0123456789ab --json
  $V cli threads-bob --as bob -- threads --json
  ```

- **Dashboard.** `$V browser <step> -- <playwright-cli args>` runs the global `playwright-cli` in the browser session `nexus-verify-<run>`, from the evidence directory, so a relative `--filename` saves into it. Open the session first with `$V browser open -- open http://127.0.0.1:7470/`. Targets are Playwright selectors. Prefer the dashboard's stable handles: `#start-dialog`, `#start-title`, `#start-hint`, `#project-dialog`, `#project-id`, `#project-repo`, `#prompt-text`, `#send`, `#archive`, `#unarchive`, `#delete`, `#filter`, `#changes-base`, `#changes-reload`, and `role=link[name="<thread title>"]`. The thread page's inspector shows one tab at a time and remembers it, so select one with `click 'label.seg-tab:has(input[value="changes"])'`, or `previews` or `pylon`, before asserting on it. Take `snapshot` before clicking by ref. The page polls every 5 s, so wait for the state you need rather than sleeping a fixed time.

  ```sh
  $V browser home -- open http://127.0.0.1:7470/
  $V browser home-shot -- screenshot --filename dashboard-home.png
  ```

- **Inside a pylon**, to check side effects only. `$V pylon <step> <thread> -- <cmd...>` runs `docker exec` in `pylon-<thread>`, in `/home/user/workspace/repo`. Use it to confirm what an agent's tool call left on disk. It is not a user path. Never use it to cause the behavior you are proving.

The feature map in [`features/README.md`](features/README.md) holds the recipes. Read it before driving, and follow the matching feature file.

## Evidence

Evidence goes to `.verify/nexus/evidence/<run>/`. `$V evidence` prints the directory. It holds every recorded step, `stack-state.json`, which names the run, the revision, the ports and the seed, and, after `down`, `stack.log`.

Proof standards:

- Exercise the user's path: the CLI or the dashboard. Don't write to the registry, call the backend, or `docker exec` to make something happen. `$V pylon` only observes.
- Capture both the action and the resulting state, such as the `send` reply plus the conversation entry it produced, or a click plus a later snapshot of the page. A final screen alone is not proof.
- Verify side effects alongside what's visible. A tool call's file is on the pylon's disk. A paused pylon has no container and does have a checkpoint image (`docker images --filter label=nexus.verify=<run>`). A deleted thread's container and checkpoints are gone.
- Mocks stand only at the boundaries listed above: whois, the model and `tailscale serve`. A behavior that depends on what those fakes replace, such as real model output, a real tailnet's users and tags, ts-home's SOCKS proxy, tailnet identity, a real MagicDNS preview URL or Gondolin's network policy, is not proven by this stack. Say so in your report rather than claiming it.
- Report each entry point you drove. An entry point you skipped is unverified, even if a sibling entry point passed.

Evidence is never committed. The pull request carries it:

- The description says what was driven and what it showed: the key commands with their output, the entry points covered, and what could not be checked live.
- Longer logs and screenshots go in a comment on the pull request.
- The reviewer reads only the description, up to 8,000 characters, so anything the review depends on goes there.

## Cleanup

```sh
$V down
```

`down` stops only this run's stack. It checks that the pid still runs `stack.ts` for this run before it sends SIGTERM, and it uses SIGKILL only if SIGTERM fails for 30 s. Then it:

- closes the run's browser session;
- removes the containers and images labelled `nexus.verify=<run>`: pylons, checkpoints, templates and the pylon image;
- deletes the run's socket directory under `/tmp` and `runs/<run>/`.

It keeps `evidence/<run>/` and copies `stack.log` into it first. It never kills by process name, and it leaves the `node:24-bookworm-slim` base image cached. Run it after every attempt, including failed ones, so the next `up` finds its ports free.

## Helpers

- `scripts/verify-nexus` is the entry point for everything above. Run it with no arguments for usage.
- `scripts/new-project-shots.ts` drives the dashboard's New project flow against its own throwaway control plane with no projects, which the seeded stack cannot show, and asserts each step before its screenshot. Run it with `node .claude/skills/verify-nexus/scripts/new-project-shots.ts`. It needs port 7490 free, local port binding and `playwright-cli`, but not Docker.
- `scripts/live-check` is Nexus's live check: `up`, one thread started, its agent given a tool call and its answer read, its changes read, archived, woken with its disk and deleted through the CLI, then `down`. It exits 0 only if every step held. It needs Docker and `jq`. `.nexus/verify` runs it, and in a verify pylon it first starts the image's Docker and imports the pylon's own root filesystem as the base of the stack's pylon image, which `NEXUS_VERIFY_BASE` names to `stack.ts`, since a verify pylon's allowlist reaches neither Docker Hub nor herdr.dev. A pylon has no `lsof`, so `doctor` there notes that it does not check the ports' holders.
- `scripts/people-check` is the live box of the plan's `mp-02`: `up` with `NEXUS_VERIFY_PEOPLE=1`, alice and bob's roles read from `whoami`, a thread alice starts read as alice's by bob's `nexus show`, and the node's `POST /v1/threads` refused with 403, then `down`. Run it after `.nexus/verify` has started Docker and set `NEXUS_VERIFY_BASE`.
- `scripts/owner-check` is the live box of the plan's `mp-03`: `up` with `NEXUS_VERIFY_PEOPLE=1`, alice and bob signed in with made-up tokens, bob's `nexus send`, `nexus attach` and `nexus archive` on a Claude worker of alice's each refused with a 403 that names alice, the thread still active, alice's own send passing access to her pylon, where it fails because the stack's image has no Claude Code, and alice, an admin, archiving a thread of bob's, then `down`. Run it as `people-check` is run.
- `scripts/show-owner-check` is the live box of the plan's `mp-06`: `up` with `NEXUS_VERIFY_PEOPLE=1`, alice and bob signed in with made-up tokens and each starting a thread, bob's `nexus threads` listing only his own with an Owner column and `--everyone` listing both, alice's listing only hers, the home page bob is served opening on Mine with alice's row and line marked `data-theirs`, her thread's page saying `Started by alice@example.com`, and `nexus usage` offering the owner breakdown, then `down`. Where `playwright-cli` runs, it screenshots bob's home page under Mine and under Everyone into the evidence directory. Run it as `people-check` is run.
- `scripts/reads-check` is the live box of the plan's `mp-04`: `up` with `NEXUS_VERIFY_PEOPLE=1`, alice signed in with made-up tokens, a thread of alice's that publishes port 8001 as a preview and is left idle until its pylon pauses, about 20 minutes, then for 60 s the requests the dashboard's thread page makes as bob, every 5 s: the page, its visit, the changes, the diff and the files, and a preview hit as bob and one with no login, sent to the gateway on 7481 with the `tailscale-user-login` header as `tailscale serve` would. It passes when the page counts no visit, the visit is refused with 403 and each read with a 409 that says only alice wakes the pylon, each hit gets the waking page's 503, the pylon is still paused with no container and its `lastHumanActivityAt` unmoved, and alice's own preview hit and then her own read each move it and wake the pylon, then `down`. It sends the page's requests with curl, so it needs no `playwright-cli`, and it does not prove a browser's dashboard. Run it as `people-check` is run.
- `scripts/logins-check` is the live box of the plan's `mp-08`: `up` with `NEXUS_VERIFY_PEOPLE=1`, a made-up token piped into alice's `nexus login claude`, `nexus logins` read as alice and as bob, the store file's mode and owner, the node's `PUT /v1/logins/claude` refused with 403, and no output, log or evidence of the run holding the token, then `down`. Run it as `people-check` is run.
- `scripts/owner-logins-check` is the live scenario of the plan's `mp-09`, on Docker and not a VM node: `up` with `NEXUS_VERIFY_PEOPLE=1`, bob's start before he signs in refused naming his logins, alice and bob each signed in to Claude and GitHub with made-up tokens and each starting a thread, the probe's `holds <name> for <pylon>, sha256 <hex>` lines in `stack.log` read for each pylon's own values, and a commit in each pylon read for its owner's GitHub identity, then `down`. With people, the stack stands in for GitHub's `GET /user`: a token `ghp_verify<login>0…` belongs to that login, named with a capital, at `<1000 × the login's length>+<login>@users.noreply.github.com`. Run it as `people-check` is run.
- `scripts/own-check` is the live scenario of the plan's `mp-11`, on Docker and not a VM node: `up` with `NEXUS_VERIFY_PEOPLE=1`, alice and bob each signed in with made-up tokens, alice adding the host `mcp.alice.example` and the secret `MCP_TOKEN` for it with a made-up value, each starting a thread, the `PYLON.md` each pylon booted with read through `nexus exec` for her host and secret in hers alone, the probe's `holds MCP_TOKEN for <pylon>` line in `stack.log` read for her pylon alone, bob's `nexus people` exiting 3, bob's `nexus own` empty, alice's `nexus people --json` listing her host and `MCP_TOKEN`, and no output or log holding the value, then `down`. Run it as `people-check` is run.
- `scripts/setup-check` is what the Docker stack shows of the plan's `mp-19`: `up` with `NEXUS_VERIFY_PEOPLE=1`, alice and bob signed in with made-up tokens, alice's `nexus setup sync` from a home of her own whose `CLAUDE.md` holds a distinctive line, whose `settings.json` holds hooks and whose `.credentials.json` is unreadable, her setup file read for mode 600, each starting a thread, her pylon's `~/.claude/CLAUDE.md` read through `nexus exec` for the pylon guide's import and then her line, bob's for neither her line nor her staged files, her rules and settings read with her hooks left out, the `own setup: applied` line of each container's log read for her pylon alone, bob's `nexus setup show` empty and his read of hers exiting 3, and no output or log but her own pylon's read holding the line, then `down`. Claude Code's loaded memory, which the box names, needs a real Claude login and an image with Claude Code. Run it as `people-check` is run.
- `scripts/bundle-check` is the live box of the plan's `mp-20`: `up` with `NEXUS_VERIFY_PEOPLE=1`, alice and bob signed in with made-up tokens, alice's `nexus setup sync` from a scratch home whose Claude Code has one plugin the stack's image lacks, `hello-bundle@alice-verify`, with a `hooks/hooks.json`, and one skill, her sync read for a bundle ID and `brings hooks`, her bundle's archive in the control plane's store read for mode 600, each starting a thread, the `own setup: unpacked bundle` line of each container's log read for her pylon alone, each pylon's `installed_plugins.json`, `known_marketplaces.json` and `settings.json` read for her plugin in hers alone, her skill in place in hers alone, her `settings.json` keeping the hooks of the image's own copy, and Claude Code copied into both containers, whose `claude plugin list --json` as user lists her plugin installed and enabled in her pylon and not in bob's, then `down`. It takes Claude Code from the machine that runs it, `NEXUS_VERIFY_CLAUDE` or `claude` on `PATH` resolved to its real file, exits non-zero saying so without one, and downloads none. The stack's image is not changed, and has neither the image's marketplaces nor Nexus's hooks, so the hooks step shows only that her bundle added none to `settings.json`. Run it as `people-check` is run.
- `scripts/template-check` is the live box of the plan's `mp-18`: `up` with `NEXUS_VERIFY_PEOPLE=1`, project `ladle` added on `templateRepo`, alice's start on `alice/wip` asking for a template, which is built at `main`'s head, then bob's start on `main` booted from it, and bob's checkout read for `alice-wrote-this`, which alice's own checkout holds, then `down`. It names its own run, so it never stops a stack it did not start. Run it as `people-check` is run.
- `scripts/pylon-agents-check` is the refusal half of the plan's `mp-16` live box: `up` with `NEXUS_VERIFY_PEOPLE=1`, alice signed in with made-up tokens, her `nexus start` with no agent, with `--message` and with `--plan` each refused with a 403 whose code is `pylon-agents-only` and whose message names Claude Code, her `--claude` start made with no harness conversation, and the dashboard's start dialog read for Claude Code alone, then `down`. The other half, a turn on her own token, needs a real Claude token and an image with Claude Code. Run it as `people-check` is run.
- `scripts/cap-check` is the live box of the plan's `mp-22`: `up` with `NEXUS_VERIFY_PEOPLE=1`, alice signs in to Claude and GitHub with made-up tokens and starts three threads, her third is held with her cap and her two running threads in `nexus show`, and it boots once she archives one, then `down`. Run it as `people-check` is run.
- `scripts/line-check` is the live box of the plan's `mp-23`: `up` with `NEXUS_VERIFY_PEOPLE=1` and `NEXUS_VERIFY_HOLDS=1`, alice and bob signed in with made-up tokens, pylons sized from the node's memory so two fit and three do not, alice running two and starting a third, which her cap holds, then bob's start held with the memory it is short and alice's two pylons named as holding the room, in `nexus show` and on his thread's dashboard page. Once alice archives one, bob's boots while her third waits on for memory and her other pylon keeps running, and hers boots once bob archives his, then `down`. Run it as `people-check` is run.
- `scripts/review-line-check` is the live box of the plan's `mp-26`: `up` with `NEXUS_VERIFY_PEOPLE=1`, `NEXUS_VERIFY_HOLDS=1` and `NEXUS_VERIFY_REVIEWS=1`, alice and bob signed in with made-up tokens, spoon's pylons sized from the node's memory so two fit and three do not, alice's builder pushing a branch that links the stand-in's pull request and bob running one thread. Alice's `nexus review` makes a reviewer that is held, and its `nexus show` says it waits for memory and names her builder and bob's thread as holding the room. Once bob archives his, the reviewer boots with no step by hand while the review is still reviewing, then `down`. Run it as `people-check` is run.
- `scripts/review-line-check cap` is the live box of the plan's `mp-28`: the same `up` and logins, spoon's pylons at 3 GiB so memory never holds them, and alice running her builder and a second thread, which fill her cap of two. Once her `nexus review` makes its reviewer and check, her `nexus show` of the builder and of the check thread give the cap's reason, naming both of her threads. Once she archives the second thread, the reviewer or the check boots with no step by hand, whichever the planner ticks first. If the reviewer does, the check names her builder and reviewer as holding the cap. The review is not handed to her, then `down`. Run it as `people-check` is run.
- `scripts/cap-order-check` is the live box of the plan's `mp-32`: `up` with `NEXUS_VERIFY_PEOPLE=1` and `NEXUS_VERIFY_CAP=1`, which gives alice a cap of one, alice signed in with made-up tokens, running thread A and then starting B and C, each held for her cap. Once she archives A, B boots and C still waits, naming B as holding her place, then `down`. Thread IDs are random, so the old order by ID passes one run in two: run it three times. Run it as `people-check` is run.
- `scripts/https-git-check` is what the Docker stack can show of the plan's `mp-10`: `up` with `NEXUS_VERIFY_PEOPLE=1`, alice's `nexus project add` refused with 400 for an `scp`-style and an `ssh://` URL, with HTTPS named as the fix and no project left, then her add of the same repository over HTTPS read back, then `down`. The push from a VM pylon that the box names needs a VM node. Run it as `people-check` is run.
- `scripts/mp-probe.ts`, at the repo root, is the multiplayer arc's perf probe. `api` and `boot` start this stack themselves, refuse to run while one is up, and take it down after. `boot` adds the project `ladle` on `templateRepo`, builds its template and times a thread that boots from it. `fresh-boot` does the same and then times a thread on `setup-change`, which boots fresh, to `running`.
- `scripts/stack.ts` is the stack process. `up` starts it, so don't run it by hand. To typecheck it after editing, run `npx tsc -p .claude/skills/verify-nexus/scripts/tsconfig.json`.
