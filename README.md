# Nexus

Nexus runs coding agents in microVMs on your own Linux machines. The control plane owns conversations and the registry; each thread has a pylon holding its checkout and tools.

## Quickstart

You need:

- a Linux machine that boots with systemd, such as Debian 12 or Ubuntu 24.04, with hardware virtualization (`/dev/kvm`), at least 8 GiB of memory, and SSH as a sudoer;
- [Tailscale](https://tailscale.com) on that machine and on your Mac, in one tailnet, with MagicDNS and HTTPS certificates turned on in its admin console;
- git and Node 26 on the Mac;
- the agents' credentials: a ChatGPT subscription or an OpenAI API key, a Claude token from `claude setup-token` or an Anthropic API key, and a GitHub token.

On the Linux machine, over SSH:

```sh
sudo apt-get update && sudo apt-get install -y git
git clone https://github.com/ramtinJ95/nexus.git && cd nexus
git checkout "$(git tag --merged origin/main --sort=-v:refname | grep -Ex 'v[0-9]+(\.[0-9]+)*' | head -n 1)" && sudo deploy/install.sh --admit <your Mac's tailnet name>
```

The checkout is the newest release, the highest `v` tag on `main`. Later, `nexus deploy latest --wait` moves the install to the next release, as [Deploy a release](deploy/README.md#deploy-a-merged-commit) describes.

A pylon boots with the image's baked dotfiles layer. To give pylons your own, add `--dotfiles <git URL>` to the first install, naming a repository whose `main` branch every pylon pulls on boot and whose executable `install` at the root, if it has one, then runs as `user`. The installer checks the URL with `git ls-remote` and refuses one it cannot reach.

The first run checks every prerequisite, prints the command that fixes each one it misses, and changes nothing. Run those, then run the installer again. It installs the control plane, asks for each credential, and ends with a list of what is left. Do the Linux machine's part of that list, Docker for image builds among it, before you build the first image below.

On the Mac:

```sh
git clone https://github.com/ramtinJ95/nexus.git && cd nexus
git checkout "$(git tag --merged origin/main --sort=-v:refname | grep -Ex 'v[0-9]+(\.[0-9]+)*' | head -n 1)" && deploy/mac/install
export PATH="$HOME/.local/bin:$PATH"   # and add this line to ~/.zprofile
nexus connect <the Linux machine's full MagicDNS name>
nexus image build --wait && nexus image rollout <the image ID it printed> --wait
```

To check it works, `nexus connect` should say this Mac may start and message threads. Then start a thread and wait for its answer, or open the dashboard at `https://<the Linux machine's full MagicDNS name>:7443/`:

```sh
nexus project add hello --scratch
nexus start --project hello --message "Say hello" --watch
```

[Install on a new machine](deploy/README.md#install-on-a-new-machine) has the detail, adding more machines among it. [The CLI's contract](docs/cli.md) lists every command. [docs/verification/fresh-install](https://github.com/ramtinJ95/nexus/tree/2c88196d10cd9108d655a05153efa7f72dfdf394/docs/verification/fresh-install) runs this install on two fresh Debian machines with Tailscale faked. A run in a real tailnet is still a step done by hand.

## Shared installs

Nexus also supports a shared install for a team on one tailnet, switched on by installing with `--person <tailnet login>=admin` instead of `--admit <device>`. Without `people` in `control.json`, the install stays single-person and admits devices as above.

On a shared install, callers are identified by their Tailscale user login with an `admin` or `engineer` role, and each thread belongs to the person who started it. Teammates can read each other's threads without waking their pylons, while only the owner may message, attach, or request a review, and an admin may abort, archive, or delete any thread. Threads run only pylon agents (Claude Code or Codex) on each person's own stored credentials (`nexus login`) and synced setup (`nexus setup sync`), over HTTPS with a network-edge GitHub guard that refuses merges, approvals, and pushes to the default branch. Nexus never merges or lands pull requests on a shared install; engineers merge on GitHub. Each person has a cap on running pylons (default two), and starts that do not fit wait in line rather than failing.

Shared installs are covered by unit tests, a local two-person verification stack with Docker pylons, and a single-person rehearsal on a Linux host with VM pylons. Live multi-person acceptance on a shared host with multiple real users, a tagged tailnet node, and live ChatGPT and GitHub App sign-ins has not yet run.

See [A shared install](deploy/README.md#a-shared-install) and [Each person's own tokens](deploy/README.md#each-persons-own-tokens) in the deploy guide for setup and operation.

## Documentation

- [How Nexus works](https://ramtinj95.github.io/nexus/), a guided tour of its parts and of what one request does on its way through them ([source](docs/tour/README.md))
- [Design](docs/design.md)
- [Data model](docs/data-model.md)
- [Mac CLI and client JSON contract](docs/cli.md)
- [Deployment](deploy/README.md)

## Attention and notifications

Thread lists and `nexus show --json` share the control plane's `attention`, `lastReplyAt` and `seenAt`. Mark a reply read from any client with `nexus seen <thread>`, or unread with `nexus seen <thread> --unread`; neither wakes its pylon.

The dashboard marks only rendered replies seen and shows attention in its sidebar and table. Its home page has two columns: Needs you, a line for everything that waits on the person that opens in place to its card and the action on it, and the work in flight by phase. The sidebar counts Needs you, and the Cluster page shows every node. No browser tab's title or icon counts it. New failures and parked tasks notify immediately; replies wait two seconds in case work resumes. A focused dashboard offers an Open toast for another thread, and a notice opens the card for what the thread waits on. Background system notifications need HTTPS and permission enabled by a click, and one tab raises each, only while no tab has focus. Use the [HTTPS dashboard setup](deploy/README.md#https-dashboard) for system notifications on the tailnet. The plain HTTP listener remains available to existing clients.

## Pull request watch

When a thread pushes an origin branch on its project's GitHub repository, the control plane links its open PRs automatically. `nexus show` and the dashboard's Pylon outputs show the title, URL, state, checks and review state. GitHub reads never wake a pylon.

About every two minutes, Nexus checks for failed checks, recovery, new reviews/comments and merge conflicts. It batches feedback into an explicitly automated conversation message and deliberately wakes the agent, without recording human activity. Watching pauses for archived threads and ends for deleted threads, terminal PRs or ten consecutive comment-only wakes. Cursors survive restart and archive, and a closed PR rediscovered as open resumes without replaying old feedback or resetting the wake cap. Reviews and comments are forwarded only from GitHub owners, members and collaborators (`author_association`); PR authors must meet the same rule. Other feedback is ignored and cannot exhaust the wake cap.

Configure the optional control-plane `github.tokenFile` as described in the deploy guide. Without it, the UI and CLI show that PR watching is off. The token remains on the control plane and is never sent to a pylon.

## Checks

With Node 26 or newer:

```sh
npm ci
npm run typecheck
npm test
```

To run one test file, give it to Node, as in `node --test src/deploy/setup.test.ts`. `npm test` builds the dashboard's client first, so run `npm run build` once before a file whose tests serve the dashboard. `.node-version` and `.nvmrc` name the Node that mise and nvm install.

A pylon of this project runs `npm ci` itself on boot. `.nexus/setup` and `.nexus/resume` install the packages whenever `node_modules/` records no install, or records one of another `package.json` or `package-lock.json`, since `npm ci` installs from both and refuses a `package.json` its lockfile is out of step with. They install into `.nexus-install/`, move the packages in use aside, and rename the new ones in, so packages that already work stay in place while the install runs. Between those two moves there is no `node_modules/`, so a command that resolves packages at that instant, such as an import, `tsc` or `npm ci`, can fail and needs a retry, and a process started before the swap can load later modules from the new tree. If an `npm ci` of the agent's own made `node_modules/` meanwhile, the install keeps that one. A fresh boot finishes setup before the pylon runs, and setup tries the install three times and fails when it cannot install, so the pylon shows a setup failure that can be retried, and no template is built without packages. A wake or a template boot waits at most 10 s for resume, so an install that takes longer can still run when the agent's first command does. A failed install there does not fail the boot and leaves `node_modules/` as it was. It prints `The npm packages are not installed: run npm ci.` to the pylon's boot log, and the next wake tries again. If the packages in use cannot be moved back, it prints a line that names `.nexus-install/old`, keeps it, and installs nothing until they are back.

The control plane serves the dashboard's client from `dist/dashboard`, bundled from `src/control/dashboard/client.js` by `build.ts`, and does not start without it. `npm test` builds it first. To run the control plane from a checkout, run `npm run build` after `npm ci` and after each change to the client.

`npm run demo` serves the dashboard over made-up data on `http://127.0.0.1:8080/`, or the port in `PORT`, to see a change to its pages with realistic threads, reviews, items and nodes. `dev/demo/main.ts` starts the API the tests start, with the test kit's fake harness, whois and probes, over a fresh registry that `dev/demo/fixtures.ts` seeds and `dev/demo/talk.ts` gives conversations. It reaches no GitHub, deployer or tailnet, and the control plane has no code path for it.

The unit suite must pass on a loaded machine, as the review loop's checks run it. A test does not race a fixed sleep or a short deadline. It steps the code's timers with `node:test`'s mock timers, or waits for a signal that the work happened, and a wait for a real condition gives up only after 60 s, to end a hang. `npm test` fails any test still running after 10 minutes, so a hang names its test instead of stalling the suite.

`npm test` runs every `src/**/*.test.{ts,js}` file but the slice tests, `src/checks/slice/slice.test.ts`, `src/checks/slice/template-slice.test.ts` and `src/control/harness/slice.test.ts`. Live slice checks need a suitable VM host and are separate from the unit suite.
