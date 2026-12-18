# Deploy Nexus on the home-lab nodes

Each node runs a probe, which runs the pylon VMs. One machine, `rj-firebat`, also runs the control plane: the registry, the reconcile loop, the agent harness and the API. The first install is `sudo deploy/install.sh` from a checkout, as [Install on a new machine](#install-on-a-new-machine) describes. After it, `nexus deploy` requests upgrades without sudo or SSH. The installer stays safe to rerun for recovery.

Upgrade the control plane before the probes. `nexus deploy` does this on its own. Every snapshot carries the probe's contract, and the control plane refuses a snapshot below `minProbeContract` in `src/protocol/observations.ts`, logging `<node>: observe failed: <node> runs a probe of contract N (or of no contract), older than the M this control plane reads`. Until the probe sends a snapshot the control plane reads, the control plane sends it no command, so a session open, a session close or a message to Claude is refused as for a pylon that is not running, having reached nothing, and the CLI and the dashboard wait out the refusal where they wait for a paused pylon. The node still shows online for 30 s after its link went down, and then offline, and its pylons keep running. A release raises `minProbeContract` only after every probe runs one that sends it, so a deploy in this order never meets such a probe. Contracts 2 and 3 are the exceptions: 2 renamed a session's `herdrPane` to `terminal`, and 3 renamed the commands that send to and interrupt a worker, as [the changelog's 0.102.0](../docs/changelog.md#01020) says, so each raised both at once, and a deploy meets such a probe in the seconds between the control plane's upgrade and the probe's. A probe refuses a spawn from a control plane older than itself, while an older probe still runs projects that clone a repository for an upgraded control plane. A boot that needs a secret the control plane hands over, such as `NEXUS_CHATGPT_TOKEN`, goes only to a probe whose snapshot says it takes that secret from the control plane. A probe from before the secret would look for it in its own secret file and fail the thread for good. So in the seconds between the control plane's upgrade and the probe's, such a boot waits, and it goes ahead on the upgraded probe's first snapshot. A probe from before scratch projects cannot start one, so create scratch projects only after every probe is upgraded. A probe that reports a session its last wake failed to bring back, in no terminal, stops a control plane from before session states from storing any observation from that node until the control plane is upgraded too.

## Install on a new machine

The installer sets Nexus up on your own machines, for a person or a team starting from nothing. An existing install, such as the home lab's, needs no migration: it keeps running, and `nexus deploy` keeps upgrading it.

On a Linux machine that boots with systemd, from a checkout of this repository:

```sh
git clone https://github.com/ramtinJ95/nexus.git && cd nexus
git checkout "$(git tag --merged origin/main --sort=-v:refname | grep -Ex 'v[0-9]+(\.[0-9]+)*' | head -n 1)" && sudo deploy/install.sh --admit <your Mac's tailnet name> [--dotfiles <dotfiles git URL>]
```

The checkout command picks the newest release, the tag `nexus deploy latest` follows, as [Deploy a merged commit](#deploy-a-merged-commit) describes.

This installs the control plane, a probe and the deployer on one machine, for you alone. For a shared install, name people instead of devices, as [A shared install](#a-shared-install) describes. On each further machine, install only a probe and the deployer, and name the control plane's machine and a join token minted there, as [Add a node](#add-a-node) describes:

```sh
sudo deploy/install.sh --join <token> --node <control plane's tailnet name>
```

A tailnet name is a device's MagicDNS name, short (`macbook`) or full (`macbook.tail1234.ts.net`), as `tailscale status` lists it.

The installer checks every prerequisite first. It reports each one that is missing, with the command that fixes it, and stops before it changes anything:

- a Linux booted with systemd, and root;
- an x86_64 machine with at least 8 GiB of memory, read from `MemTotal`, which may be up to 512 MiB under 8 GiB for what the firmware and kernel keep;
- Node 26 or newer in `/usr/local/bin` or `/usr/bin`, the units' `PATH`, with its npm, which builds each release, and git, which the deployer fetches releases with;
- QEMU, `qemu-system-<arch>` and `qemu-img`, because pylons are QEMU VMs;
- `/dev/kvm`, owned by the `kvm` group;
- 20 GiB free on each filesystem that holds `/var/lib/nexus` or `/opt/nexus`, the mark under which `nexus nodes` calls a disk low;
- ports 7480 and 7481 free, and on the control plane's machine 7470 and 7443 too, or held by Nexus's own `nexus-probe` and `nexus-control`, as `ss` names every listener on each. A machine without `ss` gets a warning that the ports were not checked;
- when firewalld runs, TCP 7480 let in by the zone that applies to `tailscale0`, and on the control plane's machine 7470 and 7443 too. Those are the ports other machines call on the tailnet address: laptops and nodes call the control plane's 7470 and 7443, and the control plane and the peer probes that copy images call each probe's 7480. The preview gateway's 7481 listens on `127.0.0.1`, so it needs no rule. See [A host firewall](#a-host-firewall);
- no `nexus` or `nexus-control` user with another home than Nexus gives it, and no `/opt/nexus` with files but no `releases` directory, as other software of the same name leaves;
- tailscale, installed, running and logged in;
- MagicDNS and HTTPS certificates turned on for the tailnet. The installer reads them from `tailscale status --json` in the shell, so a machine without Node has them checked on the first run too;
- on the control plane's machine, tailscaled started with `TS_PERMIT_CERT_UID=nexus-control`, so the control plane can fetch the dashboard's certificate (see [HTTPS dashboard](#https-dashboard)).

On a machine that already holds `/opt/nexus/releases`, too little memory or disk, or a firewall that closes Nexus's ports, is a warning, not a miss, so a rerun or `--upgrade` that recovers the install still runs. A node key that expires is a warning, not a miss. The installer names when it expires and goes on, since the machine works until then. When it expires the machine leaves the tailnet until someone logs it in again, so turn key expiry off for the machine in Tailscale's admin console.

`sudo deploy/install.sh --check` runs the same checks and changes nothing, even when every prerequisite holds. On an installed machine it also checks the install: each unit of the installed roles running, or for `nexus-deployer.service` and `nexus-backup.service` not failed; each of `current`, `control-current` and `deployer-current` naming a release in `/opt/nexus/releases` that holds the desired release the control plane names, as the deployer reads it; `control-plane.json` and `deployer.json`; and `control.json`, `probe.json` and `secrets.env`, each parsed by the installed release that reads it. It lists every problem with its fix and exits 1, or says that everything holds and exits 0. Without root it checks only the prerequisites, since the install's files are root's. An installed machine without the control role is checked as a node. `src/deploy/installed.ts` makes the install's checks, and loads from the checkout before `npm ci`.

`--dotfiles` is optional. Without it, control.json names no dotfiles repository and every pylon keeps the layer the image bakes. With it, the installer runs `git ls-remote` first on the branch control.json names for it, `main` in a new control.json, and writes nothing when git cannot reach it. A rerun with the URL control.json holds checks it again, so once the git SSH key is on GitHub, rerunning with the same `--dotfiles` checks an SSH URL. A rerun with another URL checks nothing and says control.json keeps its own. The config write the installer makes after the credentials step leaves `--dotfiles` out, so it never checks with a key GitHub does not know yet. It checks an HTTPS URL without credentials, so give a private repository's SSH URL. It checks an SSH URL with the machine's git SSH key, which the credentials step makes, so on a first install it says the URL is not checked yet. Unchecked, a wrong URL shows as a failed pull in the pylon boot's log. A probe from before optional dotfiles cannot boot a pylon without them, so take `dotfiles` out of an existing control.json only after every probe is upgraded.

`--release-branch <branch>` is optional too. It names the branch of Nexus's repository the install releases from, and an install without it releases from `main`. The installer writes it as `releaseBranch` to `control.json`, where the control plane resolves `nexus deploy main` to that branch's tip, and to `deployer.json`, where the root deployer refuses a release that is not an ancestor of it. Give the same branch on every machine, `--join` nodes included, because each node's deployer reads only its own `deployer.json`. A node that names another branch refuses every release, and `nexus deploy --wait` shows its reason. A rerun keeps the branch the files hold, so edit both files to change it. A control plane from before `releaseBranch` refuses a `control.json` that has it, and a deployer from before it ignores the key and follows `main`, so name the branch only on a machine whose releases all have it, such as a fresh install from a checkout of that branch.

The install releases from the repository it was cloned from. A new `control.json` and a new `deployer.json` name the checkout's `origin` as `releaseRepository`, so the control plane resolves `nexus deploy main` against that repository, the root deployer fetches releases from it, and a pull request of it is the kind that deploys when it lands. A fork installed from a clone of the fork deploys from itself. The deployer fetches as root with no credentials, so `origin` must be a public repository's GitHub HTTPS URL, such as `https://github.com/<owner>/nexus.git`, and a run that writes a new file refuses any other. Clone every machine of an install from the same repository, because each node's deployer reads only its own `deployer.json`. A rerun keeps what the files hold, and adds the key to neither file when it already exists, so to move an existing install to another repository, edit `releaseRepository` in both files. Without the key, an install releases from `https://github.com/ramtinJ95/nexus.git`.

`releaseRepository` is one-way. A control plane from before it refuses a `control.json` that has it and will not start, and a deployer from before it ignores the key and fetches from Nexus's own repository. Set it by hand only once every machine runs a release that has it, and remove it from both files before a rollback to a release from before it. The installer names it in a new file only, such as a fresh install or a node's first `--join`, so join a node to a control plane whose release has the key. A fork cannot roll back past it and keep deploying from itself, since the releases from before it know only Nexus's own repository.

Then `src/deploy/setup.ts` writes the configs from `tailscale status --json`:

| File | What the installer puts in it |
| --- | --- |
| `/etc/nexus/control.json` | This machine as `self`, the first of `nodes` and `imageBuildNode`; its tailnet IP, short and full MagicDNS names in `listen`; its full name as `https.hostname`; the `--admit` devices as `callers` and `deployers`, or the `--person` logins as `people`; this machine's deploy key digest in `deployKeys`; and `probeKeyFile` pointing at `/etc/nexus/control-probe-key`. |
| `/etc/nexus/control-plane.json` | The control plane this machine follows: its stable tailnet node ID as `tailnetNodeId`, and its API's URL as `url`. The probe admits the control plane's calls by that ID (and the shared probe key when configured), and the deployer asks that URL for the desired release after checking that ID. Root, mode 0644. See [The control plane's identity](#the-control-planes-identity). |
| `/etc/nexus/probe.json` | This machine's name and tailnet IP, previews on gateway port 7481, and `probeKeyFile` pointing at `/etc/nexus/probe-key` once present. `gitSsh` is added once `/etc/nexus/git_ed25519` exists. |
| `/etc/nexus/control-probe-key` / `/etc/nexus/probe-key` | The shared bearer key between the control plane and every probe (`root:nexus-control` mode 0640 for `control-probe-key`, `root:nexus` mode 0640 for `probe-key`), preventing ordinary local accounts on the control plane's machine from calling the probe as the control plane. Joining nodes receive `probe-key` automatically from `POST /v1/join`. Workers that joined before this key existed can re-join with a fresh `--join-token`; nodes added with `--add-node` only need `/etc/nexus/probe-key` copied and `sudo deploy/install.sh --node <control>` rerun (which adds `probeKeyFile` and fixes ownership). There is no automated rotation command yet (replace the files on the control plane and each node and restart). Peer-probe artifact fetch routes remain authorized by tailnet node ID alone, and the `nexus` service user on the control machine can read `probe-key`. |
| `/etc/nexus/deployer.json` | The deployer's token and timeouts. Root, mode 0600. Only the token's SHA-256 digest leaves this file. |

Then it installs the release and the units with `deploy/install-control.sh`, `deploy/install-probe.sh` and `deploy/install-deployer.sh`, and starts the probe and the deployer's timer. It starts the control plane too. Until its harness is signed in, the control plane runs with the Nexus agent off, as [Sign the harness in](#sign-the-harness-in) describes.

### A host firewall

The installer checks firewalld only. It reads no `ufw` and no nftables or iptables rules of anyone else's, so on a machine with another firewall, let in the ports above for the tailnet yourself.

The control plane and the probe listen on the machine's tailnet address, so firewalld's rules for `tailscale0` decide who reaches them. `tailscale0` gets the zone it was put in, or else the default zone. On Fedora Server that is `FedoraServer`, which lets in SSH and not Nexus's ports, so laptops and nodes are refused while the machine reaches itself. The installer reads that zone as firewalld runs it and as it is saved for the next reload, each with the zone `tailscale0` gets then: its target, its ports and protocols, and its services' ports and protocols. It counts a port open only when both let it in. It does not read rich rules, a zone bound to the tailnet's sources, which takes precedence over the interface's, a service's `includes`, or a zone that NetworkManager keeps for `tailscale0` in its connection profile, and it counts a service limited to a destination as opening nothing. With any of these the result can be wrong either way. A zone bound by source outranks the interface's zone, and a rich rule can reject what a port lets in, so either can refuse a port the check reads as open. The others can make it report closed a port that is open. So review the suggested rule's scope before adding it. A port added to the zone is open to everything the zone applies to, which can be wider than a service limited to a destination allowed. It checks the interface named `tailscale0`, so a tailscaled started with another `--tun` name is not checked right.

When a port is closed, the fix adds it to that zone, at once, in the saved rules, or both, as each lacks it. Nothing else in the zone changes, and neither does any other service the machine's other users keep behind it:

```sh
sudo firewall-cmd --zone=FedoraServer --add-port=7470/tcp --add-port=7443/tcp --add-port=7480/tcp
sudo firewall-cmd --permanent --zone=FedoraServer --add-port=7470/tcp --add-port=7443/tcp --add-port=7480/tcp
```

On a node it is `--add-port=7480/tcp` alone. The installer names the zone it found and only the ports that are closed. It changes no firewall itself.

Only root can read firewalld's rules on Fedora, so `deploy/install.sh --check` without root warns that the ports were not checked, and it never reports them open.

### Node 26 on Fedora

Fedora 44 ships Node 20, 22 and 24. Their packages own `/usr/bin/node` and `/usr/bin/npm`. NodeSource's package ships the same paths, and nobody has shown that it installs beside them. So on a `dnf` machine the installer names nodejs.org's archive: install Node 26 under `/usr/local`, with `node`, `npm` and `npx` in `/usr/local/bin`. That directory comes first in the units' `PATH`, Fedora's own Node stays in `/usr/bin` for whatever else uses it, and `dnf` does not update the archive. Check the archive against the `SHASUMS256.txt` published beside it before you unpack it. The archive's `node` needs `libatomic`, which Fedora Server 44 does not install, so run `sudo dnf install -y libatomic` too. Without it `node` does not start, and the installer's check prints the loader's message.

Fedora's QEMU package is `qemu-system-x86-core`, which holds `qemu-system-x86_64`, and `qemu-img`.

### The agents' credentials

Next the installer asks for each credential the machine lacks, over SSH, and keeps it where Nexus keeps it. One credential of each kind serves every thread of the install. Every prompt can be skipped, and a rerun asks again for what is still missing.

| Credential | What the installer asks | Where it goes |
| --- | --- | --- |
| The harness's login, on the control plane's machine | Sign in with ChatGPT, an OpenAI API key, or skip. ChatGPT runs `src/control/login.ts` as `nexus-control`, as [Sign the harness in](#sign-the-harness-in) describes | `harness.credentials` in `control.json`, `/var/lib/nexus-control/harness-credentials.json` by default, `nexus-control`, mode 0600 |
| A Claude token, from `claude setup-token`, or an Anthropic API key | Pasted with the input hidden | `CLAUDE_CODE_OAUTH_TOKEN`, or `ANTHROPIC_API_KEY` for a key that starts `sk-ant-api`, in `/etc/nexus/secrets.env` |
| A GitHub token, as [GitHub access](#github-access-for-a-projects-agents) describes | Pasted with the input hidden | `GH_TOKEN` in `/etc/nexus/secrets.env` |
| The control plane's GitHub token, on its machine | Whether to give it the GitHub token in `secrets.env`, for the [PR watch](#control-plane-github-pr-watch) and the review loop, on every run while `control.json` names no `github.tokenFile` | `/etc/nexus/github-token`, `root:nexus-control`, mode 0640, then named as `github.tokenFile` in `control.json` under the deployer's lock |
| A git SSH key | Whether to make one | `/etc/nexus/git_ed25519`, made on the machine, as [Clone over SSH](#clone-over-ssh) describes |

Each further machine, installed with `--node`, asks for its own Claude token, GitHub token and git key, and copies nothing from the control plane's machine. A credential that is already in place is left as it is: the installer never asks for it, never rewrites or moves it, and never changes its mode or owner, and it says what it left alone. Only `--rotate`, as [Replace a token](#replace-a-token) describes, replaces one. Where `control.json` names its own `harness.credentials` or `github.tokenFile`, or `probe.json` its own `secretsFile` or `gitSsh` key, the installer looks there rather than at the paths above. A failed ChatGPT login offers the choice again. Then it restarts the probe if it runs and `secrets.env` changed, installs the probe again with `gitSsh` once it made a git key, and installs the control plane again once the harness is signed in, which restarts it with the Nexus agent on. A skipped login says what turns off, and on a run that writes `control.json` for the first time it seats Claude Code as builder and reviewer, with no second reviewer. An existing `control.json` keeps its `roles`.

The installer asks GitHub about the GitHub token before it keeps it, with one `GET https://api.github.com/user`. It refuses a token GitHub answers 401, as a mistyped, expired or revoked one gets, and at a terminal asks again. Otherwise it prints the account GitHub names and the expiry GitHub's `github-authentication-token-expiration` header gives, or that the token has none. A token GitHub accepts may still lack a permission, which this does not check. When GitHub cannot be reached or answers anything else, the installer warns and keeps the token. It prints no token.

Without a terminal, or with `--non-interactive`, the installer never prompts. It reads each answer from a variable, or from the file that the variable's name with `_FILE` appended names, and skips what is not given. A value that is not a token fails the run.

| Variable | Answer |
| --- | --- |
| `NEXUS_HARNESS_LOGIN` | `api-key`, the default without a terminal, or `skip`. Sign in with ChatGPT needs a person in a terminal |
| `NEXUS_OPENAI_API_KEY` | The harness's OpenAI API key |
| `NEXUS_CLAUDE_TOKEN` | The Claude token or Anthropic API key |
| `NEXUS_GH_TOKEN` | The GitHub token. One GitHub answers 401 fails the run |
| `NEXUS_GITHUB_WATCH` | `yes` or `no`. The default is `yes` for a GitHub token the run was given, and `no` for one already in `secrets.env` |
| `NEXUS_GIT_KEY` | `yes`, the default, or `no` |

```sh
sudo env NEXUS_CLAUDE_TOKEN_FILE=/root/claude-token NEXUS_GH_TOKEN_FILE=/root/gh-token deploy/install.sh --node <control> --non-interactive
```

#### Replace a token

`sudo deploy/install.sh --rotate claude` or `--rotate github` replaces the Claude or GitHub token this machine keeps. It asks for the new one with the input hidden, checks it as an install does, and without a terminal, or with `--non-interactive`, reads `NEXUS_CLAUDE_TOKEN` or `NEXUS_GH_TOKEN`, or the file the name with `_FILE` names. Enter, or no variable, changes nothing.

- `claude` replaces the `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` line in `secrets.env`. It refuses a token of a kind the file does not hold, such as an Anthropic API key where it holds `CLAUDE_CODE_OAUTH_TOKEN`, because the projects grant the name.
- `github` replaces the `GH_TOKEN` line in `secrets.env`. On the control plane's machine it also replaces the file `github.tokenFile` names when that held the same token, or when `secrets.env` has no `GH_TOKEN`. A token file that holds another token, such as a wider classic token for landings, is left alone and named.

The installer writes the new file beside the old one, opened without following a link, as `root:nexus` mode 0640 for `secrets.env` and `root:nexus-control` mode 0640 for the token file, and renames it over the old one. Every other line of `secrets.env` stays byte for byte, and a `secrets.env` or token file that changed while the installer asked, as by another rotation, is refused, and neither file is written. Then it restarts the probe, and the control plane when the token file changed, each only if it runs. A restart that fails is named with its command, and the run fails after it tries the other one. A control-plane restart ends each busy pylon's harness bridge, so tool calls running then report interrupted, and a rotation on the control plane's machine suits a quiet moment. A machine that holds no such token is refused, since an install asks for one. The installer then lists what still holds the old value:

- Each running pylon granted the secret. The probe reads `secrets.env` when it starts and hands a pylon its secrets only in its boot spec, and the pylon's controller, which a probe restart leaves running, keeps them in memory. So a running pylon keeps the old value until it boots again, on a wake after a pause or after `nexus archive` and `nexus unarchive`. A pylon booted after the restart gets the new one. If the old token is revoked first, the running pylons' requests with it fail until then.
- Every other node, which keeps its own copy. `nexus nodes` lists them. Run `--rotate` on each.
- On a node, the control plane's `github.tokenFile`, which only `--rotate github` on the control plane's machine replaces.
- GitHub itself, which accepts the old GitHub token until it is revoked at https://github.com/settings/tokens.

The deployer never runs this step. `nexus deploy` runs only the role installers, in preparation mode, which read no input and leave every credential alone.

#### Each person's own tokens

A person stores their own Claude token and GitHub token on the control plane with the `nexus` CLI. The installer never asks for these. The Claude token is the one `claude setup-token` prints. Copy it, then:

```sh
pbpaste | nexus login claude
pbpaste | nexus login github
nexus logins
nexus logout github
```

`nexus login` reads the token from stdin and refuses a terminal, so the token never shows on screen. `nexus logins` says which kinds are set, and no route or command prints a stored token. Each person's tokens are one file in `people/` beside `harness-credentials.json`, `/var/lib/nexus-control/people/` by default, mode 0600 and owned by `nexus-control`. On an install without `people` in `control.json`, the one person is `operator`, whatever device they call from. Only a person may call these routes, never a node, a pylon or the control plane's own machine, and a person reaches only their own file. The scheduled backup copies `people/` alongside the rest of the control plane's state.

A person's GitHub token is either a GitHub App OAuth login (preferred on a shared install) or a fine-grained personal access token.

#### GitHub App on a shared install

With a GitHub App configured in `/etc/nexus/control.json`, engineers sign in once in a browser and no long-lived personal access token is stored:

```json
"github": {
  "appId": "123456",
  "clientId": "Iv23li...",
  "installationId": 98765432,
  "privateKeyFile": "/etc/nexus/github-app.pem"
}
```

Put the App's PEM private key at `/etc/nexus/github-app.pem` owned by `root:nexus-control`, mode `0640`. Register the App with:

- **Device flow:** enabled.
- **Expire user authorization tokens:** enabled (8-hour user tokens with rotating refresh tokens).
- **Webhook:** disabled.
- **Repository permissions:** Contents (read and write), Pull requests (read and write), Metadata (read), Checks (read), and Commit statuses (read). Checks and Commit statuses are required by the PR watch and review loop. Do not request Workflows, Administration, Actions, Secrets, Members, or any organisation permissions.

With `github` configured as an App (shared installs with `people` only):

- The control plane requests 1-hour installation tokens scoped to read access (`contents: read`, `metadata: read`, `checks: read`, `statuses: read`) plus `pull_requests: write` for applying labels — never `contents: write`, so the control plane's API calls cannot push or merge. Because a single App also grants `contents: write` for engineers' user tokens, the PEM key itself could mint wider tokens if read (protect `/etc/nexus/github-app.pem` and backups accordingly; key-level separation would require a second read-only App).
- Each engineer runs `nexus login github` in a terminal, opens the verification URL in a browser, and enters the one-time code. The control plane stores their rotating refresh token, renews each 8-hour access token within 10 minutes of expiry, and pushes the fresh token live to that person's running pylons (and clears them on logout or permanent refresh failure). If a refresh is permanently refused, `nexus logins` marks `github` as broken until they run `nexus login github` again.

#### Fine-grained personal access tokens (without a GitHub App)

Without a GitHub App in `control.json`, a person's GitHub token is a fine-grained token for the repositories their projects use, with these repository permissions and no others:

- Contents: read and write.
- Pull requests: read and write.
- Metadata: read, which GitHub adds.

It must not hold Workflows or Administration. A token with Workflows can push a workflow file, and that workflow then runs on GitHub, past the network guard that refuses merges and approvals at the pylon's edge. Administration can change branch protection and merge rules.

`nexus login github` asks GitHub whose token it is, with one `GET https://api.github.com/user` from the control plane, and keeps that account's git identity beside the token: its name, or its login when it has none, and its public address, or else its `<id>+<login>@users.noreply.github.com` address. A token GitHub refuses is not stored, and neither is one GitHub cannot be asked about, which the command says to try again.

On an install with `people`, every pylon boots with its owner's Claude token as `CLAUDE_CODE_OAUTH_TOKEN` and their GitHub token as `GH_TOKEN`, read when the thread starts, and commits as their GitHub identity. A start whose owner lacks either login is refused and names it. A pylon never falls back to a node's `secrets.env` or a project's grant of `GH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`, and a project's git identity and `control.json`'s `gitIdentity` are not used. A static token changed later reaches the person's new threads at once and existing pylons once their node's probe restarts, while GitHub App and ChatGPT tokens push live to running pylons on sign-in, renewal, broken refresh, and logout.

#### Each person's ChatGPT login, for Codex

On an install with `people`, a person signs in to ChatGPT once, and their Codex sessions run on their own subscription:

```sh
nexus login chatgpt
```

It prints a URL. Open it in a browser and approve. The browser then lands on an address that starts with `http://127.0.0.1:1455/auth/callback` and fails to load, because that port is the control plane's. Paste the whole address back into the command. The control plane runs pi-ai's Sign in with ChatGPT, exchanges the code with OpenAI, and stores the access and refresh tokens in the person's own file, with a device ID of their own that each sign-in sends OpenAI. The refresh token never leaves the control plane.

One sign-in is pending on the install at a time, because OpenAI returns every one to that one port. It ends ten minutes after it starts, once its address is pasted, or when the same person starts another. Another person's start meanwhile is refused and told when the first ends. A paste is refused when it does not start with the callback address, when its `state` is not the pending sign-in's, or when it holds no code, and the sign-in stays pending. A paste from anyone but the person who started it, a second paste, and a paste after the deadline are refused as no sign-in pending. An `error` in the address ends the sign-in.

The control plane refreshes each person's token once it has ten minutes left, in a pass every minute, and hands the new one to every pylon of theirs, running or stopped, until a snapshot shows it in use. Every write of the file syncs it and its directory, so a power loss cannot bring back a refresh token OpenAI already rotated. When OpenAI refuses a refresh with a 4xx, such as `invalid_grant` after a revoke, the login is broken: `nexus logins` shows `broken since <time>, as OpenAI refused to refresh it with <status>`, the person's pylons hold a placeholder that OpenAI refuses as a key in place of the token, so Codex answers `401 Incorrect API key provided`, and a new Codex session is refused and names `nexus login chatgpt`. Signing in again ends it. A refresh that fails for any other reason, such as a timeout or a 5xx, is tried again at the next pass. `nexus logout chatgpt` removes the tokens, keeps the device ID, and hands the pylons the placeholder.

Every pylon started on a shared install carries the grant, so a sign-in after a thread's start reaches its pylon too, and a person without a ChatGPT login starts Claude threads as before. A pylon started before this release has no such grant, and a Codex session in it is refused. pi stays off on a shared install: no pi session opens there, and pi is not signed in. The image installs the Codex CLI at the version `images/pylon/pins.json` pins, with its own sandbox off, since the pylon is the sandbox. On a one-person install Codex runs on the harness's ChatGPT login, as pi does, in a pylon whose project has the `chatgpt` login, and a Codex session in any other pylon is refused and names that login.

The installer ends with what is left and the command for each, in the order to do them. First come the rest of the setup: admitting your Mac or joining the node, the `nexus` CLI on the Mac with `deploy/mac/install` and `nexus connect`, and Docker with buildx for image builds and the probe's access to it. Next comes a rerun for any credential that was skipped. Last comes the first image, which needs the control plane running. A rerun lists only what is still missing, and says `Nothing is left to do.` once that is nothing. The control plane's machine lists the CLI until it holds an image, since the first image is built from the Mac with it, and a node's list leaves the CLI out, as the control plane's names it.

### Rerun to upgrade, admit or recover

Every run checks the prerequisites. A rerun keeps each existing config and secret. It adds only what is missing, such as a new `--admit` device, and says what it left alone, such as a `listen.host` that differs from this machine's address. It never replaces the deployer's token. On the control plane's machine it refreshes what follows from that token and the control plane's address: this machine's digest in `deployKeys`, and `tailnetNodeId` and `url` in `control-plane.json`. A service restarts only when its release, unit file or config changed. The installer then waits up to 60 s, as the deployer does, until systemd calls the unit active and it answers `/v1/health` on its listen address with its release's commit, so a service that crashes after starting fails the run with its journal's tail.

A rerun installs no release over one a role already runs, such as one `nexus deploy` installed at `/opt/nexus/control-current` or `/opt/nexus/current`. Such a rerun, such as `--admit <device>` from the install-day checkout, writes the configs, gives the credentials, and starts the release the link points at again on them. It moves neither link, installs no release and no unit file, and prints which commit runs and which the checkout holds, such as `control-current runs <commit>, and this checkout holds <commit>`. This holds for a checkout at the running commit too, since the deployer names its release by the commit and a checkout's release is named by its content, so installing it would build a second copy and restart the role without a drain. A role with no link yet is installed as on a first install.

Each role installer reads its link under the deployer's lock, so a deploy that lands during a rerun is kept too. To install the checkout's release over the one a role runs, rerun with `--upgrade`. This path has none of the deployer's drain, backup or rollback, so use it for recovery, when `nexus deploy` cannot reach a control plane that answers. An install of the control plane refuses, after the configs are written and before its link moves, when the registry's schema version is newer than the migrations the checkout's `src/control/schema.ts` applies, or `harness.sqlite`'s is newer than the `harnessSchema` it states, since that control plane would refuse to start, as [A failed deploy past a registry or harness migration](#a-failed-deploy-past-a-registry-or-harness-migration) describes. A release cut from a checkout with uncommitted changes records no commit in its `release-commit`, so the deployer installs the desired commit over it on its next poll rather than report it healthy at `HEAD`.

### A shared install

`--person <tailnet login>=<role>` names a person, with the role `admin` or `engineer`, and `:<cap>` after the role sets how many pylons they may run at once, two when it is left out. The login is the one `tailscale whois` prints for the person's device, such as `alice@example.com`. A first install for a team names its first admin:

```sh
sudo deploy/install.sh --person <your tailnet login>=admin
```

Its `control.json` has `people` and no `callers` or `deployers`, so the control plane is shared from its first start. Grow it from the same machine, one rerun for each change:

```sh
sudo deploy/install.sh --person bob@example.com=engineer        # adds bob
sudo deploy/install.sh --person bob@example.com=engineer:3      # lets bob run three pylons
sudo deploy/install.sh --person bob@example.com=admin           # makes bob an admin, and keeps the cap
sudo deploy/install.sh --remove-person bob@example.com          # takes bob out
```

A rerun changes only the people it names and keeps the rest of `people` as it is, a cap included, and it restarts the control plane, which reads `people` when it starts, so the change applies once the rerun ends. The installer refuses, before it changes anything, a run that names a person and `--admit`, a run that would leave no admin, and a person named on an install for one person whose `callers` or `deployers` admit a device, since those devices would lose their access. To make such an install shared anyway, take `callers` and `deployers` out of `control.json` by hand, then rerun with `--person`. An install whose `callers` and `deployers` are empty becomes shared with no hand edit.

`--remove-person` also deletes the person's stored logins, their file in `/var/lib/nexus-control/people/`. It stops the control plane first, so that one still running on the old `people` cannot write the file again, and the rerun then starts it on the new `people`. From the restart on they get 403 for every call. When it starts, the control plane archives each of their open threads, including the reviewer, check and verify threads it started for them, and their pylons stop. It hands each of those pylons a placeholder in place of every value of theirs, which takes the values out of a pylon still running, and then tells the probe to forget them. A probe older than this release cannot forget, so it holds only the placeholders. A pylon of theirs that failed while it ran is retried, as `nexus retry` does, so that it pauses. No pylon of theirs is woken again to read its token usage, so the usage of each such thread's last turns is recorded unread, and its disk goes at the end of its hold, 24 hours after the archive for a thread they started and 1 hour after it for a reviewer, check or verify thread. `nexus show` of such a thread says its owner left `people`, and nobody may wake, message, review or unarchive it. An admin can still read and delete it. Add the person back with `--person` and they own their threads again. They unarchive them, and each boots on the logins they store after their return. Revoke their Claude and GitHub tokens at Anthropic and GitHub too, which Nexus cannot do.

### Uninstall

`sudo deploy/uninstall.sh` from a checkout prints what it would remove and changes nothing. `--yes` removes it. Stopping the probe leaves every pylon's controller running, by design (`KillMode=process` in `nexus-probe.service`), so the uninstall refuses while one runs, and changes nothing. Delete the machine's threads first, or pass `--stop-pylons`. A controller saves its VM's disk on SIGTERM, as a pause does, only once it listens on its `control.sock`, so `--stop-pylons` waits for each controller still booting, then sends each SIGTERM and waits for them to stop, within 180 s in all. A controller that starts after the check stops the run unless `--stop-pylons` was given. In this order, it:

1. Stops, disables and removes the 7 units: `nexus-deployer.path`, `.timer` and `.service` first, so the deployer starts nothing again, then `nexus-backup.timer` and `.service`, `nexus-control.service` and `nexus-probe.service`.
2. Stops the pylons' controllers, with `--stop-pylons`.
3. Removes each `tailscale serve` entry whose only handler proxies `/` to the probe's preview gateway, the `previews.gatewayPort` in `/etc/nexus/probe.json`, and leaves every other entry. It unsets tailscaled's operator when that is `nexus`. It reads the entries only once the units and the controllers have stopped, so an entry the probe adds while it stops goes too.
4. Removes `/etc/systemd/system/tailscaled.service.d/nexus-cert.conf`. tailscaled keeps letting `nexus-control` fetch certificates until it next restarts, which the uninstall leaves to you, since a restart drops tailnet connections for a moment.
5. Removes `/opt/nexus`, the users and groups `nexus` and `nexus-control`, and with them `nexus`'s membership of `kvm` and `docker`, then `/etc/nexus`, `/var/lib/nexus`, `/var/lib/nexus-control` and `/var/lib/nexus-backup`.

`--keep-state` keeps `/etc/nexus`, the three state directories and the two users. The state's files carry the users' numeric IDs, so a reinstall finds its registry, credentials and pylon disks as they were. The backups in `/var/backups/nexus` go only with `--remove-backups`. Their owners are numeric too, as [Restore a backup](#restore-a-backup) says, so a restore suits a reinstall that kept the users.

A tailscaled that does not answer leaves the serve entries, the operator and `/etc/nexus`, whose `probe.json` names the gateway, and the rest goes. A rerun once it answers removes them. The uninstall is safe to rerun, and removes only what is still there. It ends with what remains of Nexus, such as the backups. Node, QEMU, Docker and Tailscale stay installed, and the machine stays on the tailnet. Pylons of the `docker` backend, which only local development uses, are containers the uninstall does not look for.

### Add a node

Mint a join token on the control plane's machine:

```sh
sudo deploy/install.sh --join-token
```

It prints the command to run on the new machine, from a checkout, which joins one machine within the hour:

```sh
sudo deploy/install.sh --join <token> --node <control>
```

That run checks the prerequisites, writes `control-plane.json`, `probe.json` and `deployer.json` and installs a probe and the deployer, as `--node` does. Then it sends the token and its deployer's key digest to the control plane's `POST /v1/join`, after checking the control plane's tailnet identity with tailscaled, and only then asks for the node's own credentials. The control plane records the node as tailscaled's whois names the caller, its stable node ID and MagicDNS name, never as the request says. It keeps the node and its digest in the registry and follows its probe without a restart. Every probe learns its peers from the control plane within a minute, so no node needs a `--peer` rerun.

Only root on the control plane's machine can mint a token, because the token's digest goes straight into the registry, which only the control plane's user can write. The join route is the only route besides `/v1/whoami` that a machine the control plane does not know may call. A used, expired or unknown token is refused, and so are the control plane's machine, a device in `callers` and a node `control.json` names, and the refusal records nothing. A node that joined may join again with a new token, which replaces its deploy key, for instance after its `deployer.json` was lost.

### The control plane's identity

Each machine names its control plane in one file, `/etc/nexus/control-plane.json`:

```json
{ "tailnetNodeId": "nAbCdEf1CNTRL", "url": "http://rj-firebat.tail1234.ts.net:7470/" }
```

The probe reads it at start and admits the control plane's calls from that tailnet node only. The deployer reads it on every poll, asks `url` for the desired release, and checks with tailscaled that `url` is that node before it sends its token. Neither keeps a copy, so pointing a machine at another control plane changes this file and nothing else. The deployer refuses the file unless root owns it and only root may write it, because it decides whom the root deployer trusts, and an upgrade that finds such a file fails its install rather than leaving the deployer to fail every poll. The control plane itself does not read it: on its own machine the file names the control plane's own `self`.

To point a machine at another control plane, run as root from a checkout or a release:

```sh
sudo deploy/set-control-plane.sh <tailnet node ID> <url>
```

It takes the deployer's lock, writes the file atomically, and restarts the probe whenever this machine has its unit, enabled or not, starting it if a failed restart left it down, which then refuses the old control plane's calls. The deployer reads the file on its next poll. A failed restart puts the file back, so it always names the control plane the running probe trusts, and a rerun finishes the change. A rerun that names what the file already holds changes nothing and restarts nothing. It moves no control plane: the machine must already be a node the new control plane knows, with its deploy key.

Before this file, the identity sat in `probe.json` as `auth.controlPlane` and in `deployer.json` as `controlUrl` and `controlNodeId`. Both nodes were moved to the file and those keys removed on 2026-11-09, so the probe now refuses a `probe.json` that still has `auth.controlPlane`, and nothing reads or writes the `deployer.json` keys. A machine still on that form needs its `control-plane.json` written by hand, or a rerun of `deploy/install.sh`, and the old keys removed.

Nodes in `control.json` stay as they are. At each start the control plane follows those nodes and every node that joined, and reads `deployKeys`, `callers` and `deployers` from the file as before. `auth.peers` in `probe.json` holds until the control plane puts its list, and a probe from before join tokens keeps it. The older way also still works: `sudo deploy/install.sh --add-node <name>=<digest>` on the control plane's machine edits `control.json` and restarts the control plane, and probe-only nodes then need `--peer` reruns. Removing a node, joined or listed, is not built.

## Deploy a merged commit

From an allowed Mac or other tailnet caller:

```sh
nexus deploy latest --wait
nexus deploy main --wait
nexus deploy <full-40-character-commit> --json
nexus release
nexus release --json
```

`latest` is resolved by the control plane to the commit of the newest release tag on the release branch, in the repository `releaseRepository` names. A release tag is `v` and numbers, such as `v1.10.0`. The newest is the highest version, compared number by number, so `v1.10.0` is newer than `v1.9.0`. A tag on a commit that is not on the release branch is no release, and neither is a tag such as `v1.1.0-rc.1`. An annotated tag resolves to the commit it tags. The control plane reads the tags with `git ls-remote` and fetches the branch's commits, without their files, to check each tag is on it. With no release tag on the branch it refuses the deploy, and the CLI exits 4 with `<repository> has no release tag on <branch>`. It never falls back to the branch's tip. So an install from a release moves from one tag to the next. After the deploy, move the Mac's CLI to the same release in its checkout with `git fetch origin && git checkout "$(git tag --merged origin/main --sort=-v:refname | grep -Ex 'v[0-9]+(\.[0-9]+)*' | head -n 1)" && deploy/mac/install`. The operator cuts a release by pushing a `v` tag on a commit of the release branch.

`main` is resolved by the control plane to the current tip on GitHub of the release branch, `releaseBranch` in `control.json`, which is `main` unless `--release-branch` named another, in the repository `releaseRepository` names. The registry records the full commit, authenticated caller and request time. Each root deployer independently fetches the release branch its own `deployer.json` names, `main` by default, from the repository it names, and verifies the commit is an ancestor before building it. A requested unmerged commit is recorded but fails at the node without changing the running release. The dashboard's node list shows the desired release and each reported component.

`--wait` waits up to 30 minutes for healthy reports from every configured node's probe and the control node's control plane, tolerating connection failures while control restarts. A rollback or failure ends the wait with the reason. An offline node remains pending. The control plane alone judges a report stale: its release view shows a report 90 seconds old or older as pending, by its own clock, so a Mac or node whose clock runs ahead still sees a fresh report as healthy. A failure before the link switch leaves the running release as it was, so the worker tries the same request again. That covers a `git fetch` or `npm ci` that fails or times out, a drain refusal, a failed backup and a lost call to the control plane. It reports `pending`, with a reason that names the try, the error and when the next try runs. The wait is 1 minute after the first failure and doubles after each, and the fifth failure reports `failed`. A failure past the switch, a rollback or a failed rollback, and a release the registry refuses fail at once. A failed request is quarantined locally rather than retried every poll. Running `nexus deploy <commit>` again makes a new request, which clears the quarantine for that commit and starts its count again. Requesting a different merged commit works too. A poll stops at the desired request, before it checks health or drains control, when either of two records holds a failure there. Each record names the request by the desired release's `requestedAt`. The report, `/opt/nexus/<role>-deploy-report.json`, holds every failure the worker reported, and the count and time of the next try. The journal, `<role>-deploy.json`, holds only installs that switched the link. A record from before `requestedAt` counts as made for the request desired when the worker reads it. A rolled-back install stays quarantined by its journal, and reports `rolled-back` again with the journal's reason. Manual recovery is preferable to deploying a rollback again without fixing its cause. `nexus deploy --wait` counts a failure only when the control plane received it after the request, so a new request for a failed commit waits for its own reports.

### Upgrading an existing single-person install

Existing single-person installs without `people` in `control.json` keep running as single-person installs after upgrading to a release with shared-install support. Treat the upgrade as one-way:

1. **Plan for a migrating deploy, and verify a backup beforehand.** This release adds a second migration list (`arcMigrations` in `src/control/schema.ts`, tracked in the `arc_schema` table) and appends entry 61 to the main `migrations` list, raising `PRAGMA user_version` from 60 to 61. The deployer from `main` reads `user_version` and the release's main migration count (`src/deploy/worker.ts`, `src/deploy/plan.ts`), so it treats this upgrade as a migrating deploy and runs `nexus-backup.service` before switching links. As a precaution, run and verify a backup on the control plane's machine before deploying, as [Scheduled backup](#scheduled-backup) describes:

   ```sh
   sudo systemctl start nexus-backup
   sudo node /opt/nexus/control-current/src/control/backup.ts check
   ```

   If the new release fails its health check after it has migrated the registry, the deployer refuses to roll back and leaves `control-current` on the new release, as [A failed deploy past a registry or harness migration](#a-failed-deploy-past-a-registry-or-harness-migration) describes. If it fails before migrating the registry, the deployer rolls back as usual. Once the registry is migrated, a control plane from before this release refuses to open it because schema version 61 is newer than its 60 (`src/control/db.ts`); going back requires restoring the backup taken before the upgrade, as [Restore a backup](#restore-a-backup) describes. Backups taken after the upgrade record `people` and `setups` folders in `manifest.json`, which an older release's manifest parser refuses, so keep the pre-upgrade backup until you are sure you will stay forward. Installs already on `multiplayer` apply entry 61 as a no-op.

2. **Deploy, then rebuild and roll out the pylon image.** The pylon image recipe (`images/pylon/`) changes in this release, including updated pins, added tooling, and a default `images/pylon/agent-setup/manifest.json` that bakes no Claude Code plugins or skills. After `nexus deploy main --wait` reports healthy (and after adding `agentSetupFile` below, if you use one), rebuild and roll out the image:

   ```sh
   nexus image build --wait
   nexus image rollout <image ID> --wait
   ```

3. **Migrate setup that was previously hard-coded in the repository.** Two personal settings moved out of the source tree:

   - **Claude worker first-prompt prefix:** no default skill prefix is hard-coded. Set your own for each harness with `nexus setup sync --prompt-prefix claude-code=/<skill>` (which also syncs your Claude and Codex config files, Antigravity's answers to its first-run screens, plugins, and skills to new pylons; pass `--prompt-prefix ""` to clear them). See [`setup sync`](../docs/cli.md#commands) and [Event stream and Claude workers](../docs/cli.md#event-stream-and-claude-workers).
   - **External agent-setup image manifest:** `images/pylon/agent-setup/manifest.json` in the repository bakes no Claude Code plugins or skills, and bakes the pi packages, extensions, shepherdr profiles and default model of the operator's dotfiles at one commit (see [Build the pylon image](#build-the-pylon-image)). If your install bakes a different pi setup, or none, capture an external manifest and point `agentSetupFile` in `/etc/nexus/control.json` at it, following the required order in [Build the pylon image](#build-the-pylon-image): deploy this release first while `agentSetupFile` is still absent from `control.json`, then add `agentSetupFile`, restart `nexus-control`, and build and roll out the image. Adding `agentSetupFile` before deploying prevents the older control plane from starting.

### The deployer's identity

`deploy/install.sh` installs the root `nexus-deployer.service`, its 15-second timer and `nexus-deployer.path` on every machine, records the machine's roles, and puts the SHA-256 digest of the deployer's token in the control plane's `deployKeys`. On the control plane's machine it does this itself. A node's digest arrives with its join, or with `--add-node`. The plaintext token remains only in that node's root-owned, mode-0600 `deployer.json`; never put it in a project's secrets or a pylon. To read a node's digest again, run as root `node --input-type=module -e 'import{readFileSync}from"node:fs";import{createHash}from"node:crypto";console.log(createHash("sha256").update(JSON.parse(readFileSync("/etc/nexus/deployer.json")).token).digest("hex"))'`.

Only the `deployers` in control.json, which `--admit` sets, may change the release. `deployers` missing or empty disables release changes. Never list an infrastructure node as a deployer: the API rejects every configured node and `self` even if listed, and the installer refuses to admit one. The `url` in `control-plane.json` names the control plane's tailnet IP on its own machine and its MagicDNS name on port 7470 elsewhere; that name must be in the control plane's `listen.hostnames`. The worker verifies the endpoint with tailscaled **before sending its token**. Check `nexus release` for fresh reports from every role.

A shared install names its people in place of `callers` and `deployers`: `"people": { "alice@example.com": "admin", "bob@example.com": "engineer" }`, each key the person's tailnet login as `tailscale whois` prints it. The control plane then admits a caller by the login whois names for its device, never by its node ID, and an admin holds what a deployer holds. A tagged device, `self` and every node are never a person, whatever user owns them. A control.json with `people` and either `callers` or `deployers` fails to load, and it must name at least one admin. Each thread records its owner: the person who started it, or on an install without `people` the operator, who owns every thread there. The installer writes `people`, as [A shared install](#a-shared-install) describes, and `--admit` does not apply to it.

On a shared install a pylon booted with its owner's logins has a GitHub guard at its network edge, `src/pylon-vm/github-guard.ts`. Its agent can read, push a branch, open, edit and close pull requests, comment, review with a comment or a change request, file issues and set existing labels. Everything else to `api.github.com`, `github.com` or another `*.github.com` host gets 403, with a body that names `nexus-github-guard` and the reason: a merge, an approving review in any form, a push to the project's default branch, and any route or GraphQL mutation the guard's one allow-list table does not name. It decides by host and request, never by which token the request carries. Each refusal is a line `nexus-github-guard refused <method> <host><path>: <reason>` in the pylon's `controller.log` on its node. A pylon started before Nexus carried its project's default branch in the boot refuses every push, and a new thread gets the guard whole. A solo install's pylons have no guard.

The deployer also starts as soon as the node's probe writes `/var/lib/nexus/deployer-wake`, which `nexus-deployer.path` watches. The control plane asks every probe to write it when the desired release changes and when the control role reports healthy at it, which each probe role waits for, so a deploy does not wait for the next tick of each timer. The probe passes on nothing but the wake: the deployer reads and checks the desired release itself, as on a tick. A start while the deployer runs joins that run, and the timer stays the fallback. A node whose deployer was installed before the path unit has only the timer until `deploy/install.sh` runs on it again.

Node polling goes directly to the control plane, not through a probe. This keeps root credentials out of the probe and reuses the existing mutual tailnet identity check. Node routes additionally require the root-only token, so pylon egress through its host cannot forge health reports or drain control. Node credentials cannot set a release. The in-pylon CLI bridge accepts only its closed operation schema; it cannot forward an arbitrary API route. Tests cover the bridge, a pylon presenting its host's allowed/deployer identity, spoofed forwarding headers, missing node tokens, and the wrong control endpoint. Do not run an unauthenticated proxy on an allowed deployer: tailnet identity authorizes that machine, not individual programs on it.

### Order, drain, rollback and recovery

The pure planner in `src/deploy/plan.ts` upgrades control before probes. A machine with both roles reads the release view once per poll, and again when control posts a report the view would show differently, a new commit or a change in health, so its probe plans from control's new report in the same poll. A probe reads the view again after preparation, and switches links only while control's report there is healthy on the desired release. If readiness is lost or cannot be read, it returns to `waiting-for-control` and retries on the next poll without restarting or quarantining the release. Before upgrading control, its worker acquires a persistent 120-second drain lease, renewing it every 20 seconds during preparation. The API blocks start, send and retry while leased. A shared harness gate also blocks PR-watch submissions, counts submissions already entering, and lets their pending messages retry later. Idle is checked against committed harness live and queue documents, including parked runs, not the asynchronously updated registry activity flag. After the build, a final idle check seals the drain before the link moves: this hold does not expire until the worker reports success or finishes rollback. This prevents recovery after a hung worker from restarting over a turn that entered after lease expiry. Idle is checked again immediately before restart. An unsealed preparation lease expires if the worker dies; the fixed worker clears a sealed hold after recovery. If neither worker can run, the person must recover the service and use the [manual drain escape hatch](#manual-drain-escape-hatch) below.

`drainTimeoutMs` defaults to 300000 (maximum 600000), and one poll waits for idle no longer than `drainYieldMs` in `src/deploy/worker.ts`, 60 seconds. A turn still running or queued then fails nothing: the worker reports `waiting-for-idle`, keeps the drain and waits again on its next poll; the turn is **not** cut off. The harness resumes after restart, but `src/control/harness/slice.test.ts` shows that an in-flight tool is interrupted rather than replayed. That is why a wait for idle never forces a restart.

The supervisor serializes both roles and manual installers with one root-owned lock. Git lives in `/opt/nexus/deployer/repo`, not a person's checkout. Build uses `deploy/release.sh`, producing `/opt/nexus/releases/<full commit>` with the dashboard client bundled into it and the whole image recipe, `images/pylon/`, which `nexus image build` reads from the release the control plane runs. Preparing a release already ran `npm ci` on the node, so the node reaches the npm registry as before. It now also installs the dev dependencies, esbuild's platform package among them, builds the client and prunes them, and any of these failing stops the release before it is published. Then the normal role installer performs its upgrade steps in preparation mode: no config or secret replacement, no independent link switch or restart. Control uses `control-current`; probe uses `current`. An atomic transaction records the old link before switching. The worker saves the service unit too, restarts, and requires both an active unit and the local API's `/v1/health` answering with the candidate process's commit. `healthTimeoutMs` defaults to 60000 and is bounded to 1000–60000; HTTP response bodies and service commands have deadlines.

On failure, or recovery of an interrupted transaction, it restores the old link and service unit, restarts, checks the old service's health, and reports `rolled-back` with the journal tail. Failed rollback is reported as `failed`, not success. The on-disk journal uses atomic rename for process-interruption recovery; it is not a filesystem/power-loss guarantee. Database and harness data are not reverted automatically, since that would discard accepted user work. A rollback past a registry migration cannot work at all, so the deployer refuses it, and one past a migration of `harness.sqlite` alone works only once the deployer puts `harness.sqlite` back from the backup it took after the drain sealed, as the next section says.

### A failed deploy past a registry or harness migration

The control plane refuses to open a registry ahead of it in any migration list it knows (`src/control/db.ts`). Every migration raises its list's version, so a release from before a migration in a list it knows cannot start on the registry after it. Releases from before the `arc_schema` list existed read only `user_version`, and the release that introduced the arc list also raised `user_version` so those older releases refuse the migrated registry too (see [Upgrading an existing single-person install](#upgrading-an-existing-single-person-install)). pi-durable, the harness's storage, does the same to `harness.sqlite`: it migrates the version in the file's `durable_schema` table as the control plane opens it, and refuses a version newer than its own, so a release with an older pi-durable cannot start on `harness.sqlite` once a newer one opened it. Moving the link back after such a deploy fails would only crash-loop the previous release: its control plane exits on start, and systemd starts it again every 5 seconds.

The control role's deployer now compares the registry's versions and `harness.sqlite`'s, each read through a read-only connection, with each release's `src/control/schema.ts`: its migration lists, and `harnessSchema`, the pi-durable schema version its code opens. A release whose `schema.ts` has no `harnessSchema` counts as version 2, that of pi-durable 1.4.0, which every such release pinned. `src/control/schema.test.ts` fails while `harnessSchema` differs from the installed pi-durable's, so an upgrade of pi-durable that migrates `harness.sqlite` says so in `schema.ts`. A `harness.sqlite` pi-durable has not made yet counts as version 0.

- A release that migrates the registry or `harness.sqlite` gets a backup first. Once the drain is sealed, so no turn starts or receives a message, the deployer runs `nexus-backup.service`, the [scheduled backup](#scheduled-backup)'s unit, and waits for a run that began after the seal. It names the backup in the journal, `/opt/nexus/control-deploy.json`, as `backup`. A backup that fails, or takes longer than 240 seconds, stops the install before the link moves, and the request is tried again as above. The 240 seconds keep a migrating deploy inside the 900 seconds `supervise-deployer.sh` gives one poll, alongside the build, up to 60 seconds of drain and up to 60 seconds of health check. A control plane whose backup takes longer cannot take a migrating release automatically: run `sudo systemctl start nexus-backup` yourself, then install the release with `deploy/install.sh --upgrade` from its checkout.
- When that release then fails its health check, the deployer stops it, so no migration still running or restart by systemd can change the registry or `harness.sqlite`, and reads their versions. If the previous release cannot open the registry, or the versions cannot be read, the deployer starts the failed release again and does not move the link back; a start that fails is added to the reason. Control stays on the migrated release, the only one that can open the registry, and the deployer reports `failed` with the journal tail, then `not rolled back:`, the versions, and the backup's name. It releases the drain, so a control plane that answers takes work again. The release is quarantined like any failed one.
- When the previous release can open the registry but not `harness.sqlite`, the deployer puts `harness.sqlite` alone back from the backup, with the previous release's own `src/control/backup.ts restore <backup> harness.sqlite`, since that needs the release's `node_modules`, which the worker runs without. Then it rolls back as usual and reports `rolled-back`. The report's reason and `journalctl -u nexus-deployer` both say what it put back and where the replaced file went. If the worker stops after the restore and before it reports, the next poll's recovery finds `harness.sqlite` already back and names no kept file. Look for `harness.sqlite.replaced-*` beside `harness.sqlite` then. This is the one case where it reverts data. The reverted file lacks what control wrote to `harness.sqlite` from the backup to the restore, a window that spans activation, the restart and the health check, and the registry keeps everything. The restore keeps the replaced file beside the live one as `harness.sqlite.replaced-<UTC time>`, with its `-wal` and `-shm` under the same name, so that copy still holds what control wrote in the window. The restore gives each file a second name with a hard link before it replaces anything. If one link fails, the restore removes the links it made, replaces nothing, and fails, and the deployer stays on the failed release as described below. The restore never deletes a kept file. Remove one yourself once you no longer need what it holds. Only a release from this change on keeps the file, because the deployer runs the previous release's `backup.ts`. An older release that has the one-file restore still replaces `harness.sqlite` without a copy, and the reason of a rollback to it names no kept file. The deployer locks the drain before the backup, and the lock holds whatever its lease says until the worker releases it once the install or its recovery has settled. So no turn starts or receives a message in the window, even when an interrupted install leaves it open until the next poll recovers it. The lock limits what can be written, not how long the window lasts. An install with no backup, as one a worker from before this check left unfinished, or a restore that fails, stays on the failed release as above, and the reason names the backup and the restore's error.
- A release older than the registry or `harness.sqlite`, such as the previous release a landing rolls back to, is refused after its build and before the link moves or anything restarts, and reports `failed` with the versions. A landing then says the rollback failed too, with that reason, and hands the fleet to the person.

The failed release may answer, or it may crash-loop or never bind, which is likelier after a migration. When it answers, `nexus deploy --wait`, `nexus release` and a landing show the reason. When it does not, nothing does: the worker can post its report only to the control plane it failed to start, `nexus deploy --wait` waits out its 30 minutes and times out showing `installing`, and the reason is only on the control node, in `sudo jq -r .reason /opt/nexus/control-deploy-report.json`, with the backup in `sudo jq -r .backup /opt/nexus/control-deploy.json` and the crash in `journalctl -u nexus-control`.

The person picks one of two ways on after a refused rollback. Deploying a fixed commit, which needs a control plane that answers, since `nexus deploy` goes through it, keeps everything the control plane recorded since the migration, and its own rollback goes to the migrated release, which can start. With a control plane that does not answer, install the fixed commit by hand with `deploy/install.sh --upgrade` from its checkout, or restore. Restoring the backup goes back to the previous release, and the control plane loses everything recorded after the backup: threads, messages, reviews, and the conversations in the harness's storage. The restore keeps the registry and `harness.sqlite` it replaces, as [Restore a backup](#restore-a-backup) says, but no release reads those copies. The drain held from the backup through activation, the restart and the failed health check, so no turn started in that window, and what is lost is what control did in it, and whatever it took in after the deployer released the drain. To restore, on the control node, with the backup and the previous release the report names:

```sh
sudo systemctl stop nexus-deployer.timer nexus-deployer.path nexus-deployer.service nexus-backup.timer nexus-backup.service nexus-control.service
sudo node /opt/nexus/control-current/src/control/backup.ts restore <backup>
sudo ln -sfn releases/<previous commit> /opt/nexus/control-current
sudo install -o root -g root -m 0644 /opt/nexus/releases/<previous commit>/deploy/nexus-control.service /etc/systemd/system/nexus-control.service
sudo systemctl daemon-reload
# A refused rollback's report would hold the previous commit back as failed.
sudo rm -f /opt/nexus/control-deploy-report.json
sudo systemctl start nexus-control.service nexus-deployer.timer nexus-deployer.path nexus-backup.timer
nexus deploy <previous commit> --wait
```

When only `harness.sqlite` kept the previous release from starting, as when the deployer's own restore of it failed, putting back that file alone keeps the registry as it is: run `sudo node /opt/nexus/releases/<previous commit>/src/control/backup.ts restore <backup> harness.sqlite` in place of the second line.

The backup counts among the 28 the scheduled backup keeps, so it is gone after a week of runs every 6 hours, or sooner when other backups were started by hand or by deploys. A registry the control plane has not made yet takes no backup and refuses no release, whatever `harness.sqlite` holds. A release from before `src/control/schema.ts`, which came on 2026-10-30, cannot say which migrations it applies, so on an existing registry the deployer refuses to install it and refuses to roll back to it; install such a commit by hand.

GitHub reports this repository as **public**. HTTPS fetches need no credentials. Child commands receive a minimal environment with no inherited `GH_TOKEN`, root deployer token, npm config or git user config. If the repository becomes private, do not put credentials in its URL or run builds with GH_TOKEN: fetch-only credential support must be added before automatic upgrades will work.

### Manual drain escape hatch

Run these on the **control node**, as the person, not from a pylon. Clearing a hold allows new turns: never clear it while a deployer could still switch or roll back control. Run each step separately and stop on any error.

1. Stop automatic deployment, including an already-running worker, then inspect the persisted hold. This read works even when the control API is down and does not load or migrate the registry through release code:

   ```sh
   sudo systemctl stop nexus-deployer.timer nexus-deployer.path nexus-deployer.service
   sudo -u nexus-control env PATH=/usr/local/bin:/usr/bin node --input-type=module <<'JS'
   import { readFileSync } from 'node:fs';
   import { DatabaseSync } from 'node:sqlite';
   const config = JSON.parse(readFileSync('/etc/nexus/control.json', 'utf8'));
   const db = new DatabaseSync(config.db, { readOnly: true });
   const row = db.prepare("SELECT value FROM settings WHERE key = 'deploy-drain'").get();
   console.log(JSON.stringify(row ? JSON.parse(row.value) : null, null, 2));
   db.close();
   JS
   sudo sh -c 'if [ -f /opt/nexus/control-deploy.json ]; then cat /opt/nexus/control-deploy.json; fi'
   ```

   `null` means no hold. Otherwise `commit` identifies its release, `expiresAt` is epoch milliseconds, and `locked: true` means it will not expire. If the local transaction is still `installing`, **do not clear the hold or delete the transaction**. Restore a working bootstrap/worker and finish its recovery first: an unfinished rollback could otherwise restart control over a new turn. The clear command below refuses that case.

2. Confirm control's code link and service unit have been recovered to a known-good release and no further restart/rollback is pending. If control is running, use `nexus threads --json` from an allowed client to check `agentTurnRunning` and wait for any active turns to finish; do not stop a running turn just to clear a hold. Stop control before editing its registry, so it cannot race the edit or admit work midway through recovery:

   ```sh
   sudo systemctl stop nexus-control.service
   ```

3. Clear only the drain setting under the deployment lock. This verifies that control, the worker and its timer are stopped and that no install transaction needs recovery, then writes as the registry's service user, not root. It prints the previous hold for the recovery record:

   ```sh
   sudo flock -x /opt/nexus/deployer/lock bash -s <<'SH'
   set -euo pipefail
   for unit in nexus-deployer.timer nexus-deployer.path nexus-deployer.service nexus-control.service; do
     case "$(systemctl show --property=ActiveState --value "$unit")" in
       inactive|failed) ;;
       *) echo "Refusing: $unit is not stopped" >&2; exit 1 ;;
     esac
   done
   /usr/bin/env PATH=/usr/local/bin:/usr/bin node --input-type=module <<'JS'
   import { readFileSync } from 'node:fs';
   let transaction = null;
   try { transaction = JSON.parse(readFileSync('/opt/nexus/control-deploy.json', 'utf8')); }
   catch (error) { if (error.code !== 'ENOENT') throw error; }
   if (transaction?.state === 'installing') throw new Error('Finish deployment recovery before clearing the drain');
   JS
   /usr/sbin/runuser -u nexus-control -- env PATH=/usr/local/bin:/usr/bin node --input-type=module <<'JS'
   import { readFileSync } from 'node:fs';
   import { DatabaseSync } from 'node:sqlite';
   const config = JSON.parse(readFileSync('/etc/nexus/control.json', 'utf8'));
   const db = new DatabaseSync(config.db);
   db.exec('BEGIN IMMEDIATE');
   const row = db.prepare("SELECT value FROM settings WHERE key = 'deploy-drain'").get();
   console.log('Previous hold:', row?.value ?? 'null');
   db.prepare("UPDATE settings SET value = 'null' WHERE key = 'deploy-drain'").run();
   db.exec('COMMIT');
   db.close();
   JS
   SH
   ```

4. Start control and check it before allowing deployment again:

   ```sh
   sudo systemctl start nexus-control.service
   sudo systemctl is-active nexus-control.service
   ```

   From an allowed client, check `nexus release` and normal API access. Leave the deployer timer and path stopped until the worker is repaired and the desired release is the one you intend to run; then use `sudo systemctl start nexus-deployer.timer nexus-deployer.path`. Clearing a hold does **not** cancel the desired release or remove a failed-commit quarantine. Restarting the timer without addressing the original problem may acquire another hold.

### Old releases go once the person agrees

Each release stays under `/opt/nexus/releases` after the links move on, because a pylon's controller keeps running the release it started from. On a node with the probe role, each poll the deployer reports the node's releases to the control plane's `POST /v1/deployer/releases`: each release's name, commit and the bytes it takes, which it reads once and keeps in `/opt/nexus/deployer/release-bytes.json`, the release each link names, the release each role's last install replaced, from its journal, and the releases a process runs from, from `/proc`. The control plane answers with the ones nothing keeps, as the design's cleanup describes, and it keeps the release before each role's current one for a rollback. The deployer checks each again under its lock, skips one a link or a process took up since, renames the rest to `.deleting.<name>` and removes them, and reports what each delete did. A crash midway leaves only a `.deleting.` directory, which the next delete removes. A bootstrap worker from before cleanup reports nothing, so its node's releases are never deleted.

### The deployer upgrading itself

`/opt/nexus/deployer/supervise.sh` and `deployer/bootstrap` are fixed recovery copies, refreshed only by the person's manual installer. The bootstrap holds only the worker's runtime sources that `install-deployer.sh` lists, `src/deploy/*.ts` and `src/node-base/*.ts` without their tests, `src/protocol/deploy.ts` and `src/foundation/exec.ts`, with no `node_modules`, so the worker imports nothing else at runtime; `src/deploy/worker.test.ts` loads it from such a copy. A rerun also removes test files an earlier install left there. Once a release passes service health, its worker must also complete `--check` (load its code and authenticate a read of desired state) before `deployer-current` selects it. Subsequent polls run that candidate worker under a 15-minute deadline. A crash, a load failure or a hang causes the fixed supervisor to reject that worker and immediately run the bootstrap worker, which recovers unfinished transactions before contacting control. The rejected worker is not promoted again; a later healthy commit can supply a fixed worker. A poll whose call to the control plane fails, because control is unreachable, restarting or refusing the call, exits 75 instead of 1, and the supervisor keeps the worker and waits for the next poll, since the bootstrap would fail the same way. A supervisor from before that change rejects on 75 too, so a node keeps its candidate worker through a control plane outage only once `sudo deploy/install.sh` has refreshed the supervisor. Each report names the worker that sent it, `bootstrap` or the release commit it was promoted from, and `nexus release` shows it as `(worker …)` after the state. The timer runs a single oneshot unit, and the shared lock also protects manual invocations. The systemd unit allows time for both the candidate and fallback.

This does not make arbitrary merged root code safe: merged release code and npm lifecycle scripts are trusted. The fixed supervisor protects against broken workers, not a release deliberately deleting its recovery copy.

`deploy/install.sh` remains the bootstrapping and recovery path. Before repairing a deployment manually, stop `nexus-deployer.timer`, `nexus-deployer.path` and `nexus-deployer.service` (stopping a timer alone does not stop its running service), rerun the installer with `--upgrade` from a known-good checkout, then start the timer and the path again. It preserves configs and secrets, and the manual path retains content-hash release directories. The pylon test environment cannot run node systemd, tailscaled or real VM hosts: rollback, polling and supervisor recovery are tested with temporary files, local HTTP/git servers and fake service commands. The actual one-time node installation and service restart must be verified by the person after merge.

## The probe

`deploy/install.sh` writes `/etc/nexus/probe.json`, and installs `/etc/nexus/secrets.env` from `secrets.example.env` on the first run. Later runs never overwrite secrets.env or change its owner or mode, except `--rotate`, which [replaces a token](#replace-a-token) and restarts the probe. Restart the probe yourself after you edit it: `sudo systemctl restart nexus-probe`.

The probe runs as the system user `nexus`. These are its paths:

| Path | What it holds |
| --- | --- |
| `/etc/nexus/probe.json` | The config. `src/probe/config.ts` parses it. |
| `/etc/nexus/control-plane.json` | The control plane the probe admits, as [The control plane's identity](#the-control-planes-identity) describes. |
| `/etc/nexus/secrets.env` | Secret values, `NAME=value` per line. Mode 0640, owner `root:nexus`. |
| `/var/lib/nexus/pylons` | Pylon instances, their disks and checkpoints, and each instance's `controller.log`, which its controller rotates at 10 MiB into `controller.log.1` and `controller.log.2`. |
| `/var/lib/nexus/artifacts` | Images and templates, one directory per ID, which `backend.artifacts` in `probe.json` names. |
| `/var/lib/nexus/preview-routes.json` | Which pylon each published preview port belongs to. Mode 0600. |
| `/var/lib/nexus/shutdown.json` | The pylons the node's last shutdown found running, which the next boot wakes, and why a pause did not finish. Mode 0600. `shutdownFile` in `probe.json` moves it. |
| `/var/lib/nexus/deployer-wake` | The time of the control plane's last ask to start the node's deployer, which `nexus-deployer.path` watches. `deployerWakeFile` in `probe.json` moves it, and the path unit must then name the same file. |
| `/opt/nexus/current` | The release the probe runs. |

Images and templates the node no longer needs are deleted from `/var/lib/nexus/artifacts` on their own, as the design's cleanup describes: the control plane sends the probe `POST /v1/cleanup`, and the probe deletes each unless a pylon, a template or a create in progress still needs it. `GET /v1/cleanup` gives the bytes each one takes.

The probe reports the free space of each filesystem that holds one of these paths, `/var/lib/nexus` with its Docker and Gondolin caches, `/var/lib/nexus-control` and `/opt/nexus/releases`. `nexus nodes` marks a node with a filesystem under 10% or 20 GiB free, whichever is larger, and `nexus node <name>` lists each one. No start, wake or template build goes to a node whose pylons' filesystem would keep less than max(10 GiB, 5%) free after the pylon's disk, as the design's placement describes.

### A shutdown or reboot pauses the pylons

A clean `sudo reboot` or `sudo poweroff` of a node pauses its running pylons first, as an archive does, so each keeps its disk, services and sessions. systemd stops `nexus-probe` with SIGTERM. The probe asks `systemctl is-system-running`, and only when that prints `stopping` does it refuse new jobs and pause every running pylon. It writes them to `/var/lib/nexus/shutdown.json` before the first pause. The probe of the next boot reports them, and the control plane wakes each one whose thread is not archived. Restarting the probe alone, with `sudo systemctl restart nexus-probe` or a deploy, still leaves every pylon running.

The unit's `TimeoutStopSec=180` bounds the wait, and the probe gives the pauses 150 s of it. A pylon whose pause fails or runs out of time comes back failed, and `nexus show` gives the reason the shutdown recorded. Retry it with `nexus retry-pylon`. The journal lists each pylon the stop paused, with its time:

```sh
journalctl -b -1 -u nexus-probe | grep -E 'SIGTERM|paused in|not paused'
```

A power cut pauses nothing, as before. A crash in the middle of a shutdown leaves the file in place, so a pylon whose pause had not finished comes back failed, and one that had paused wakes as after a clean reboot.

A node whose encrypted root waits for its unlock over SSH, such as `infra-testbench`, does nothing special. Its pylons stay paused until someone unlocks it, and wake once its probe reports in.

The next deploy installs the new unit file, as it does every release, so this needs no step by hand.

### Debug a pylon's guest commands

Gondolin's host side logs what it does with a pylon's guest when `GONDOLIN_DEBUG` is set. The probe passes its own `GONDOLIN_DEBUG` to each controller it starts, and the lines land in that instance's `controller.log`. The value is a comma-separated list of flags, or `all`:

| Flag | What it logs |
| --- | --- |
| `exec` | `exec start` when an exec is sent to the guest, after any wait behind a file operation, and `exec done` with its exit code when the guest answers. Nothing while an exec waits, and nothing for file operations. |
| `protocol` | Every frame the host receives from the guest (`virtio rx t=... id=...`), file_read_done, file_write_done, file_delete_done and exec_response among them, every request the host takes from its callers (`client rx type=...`), and the guest's serial console (`[qemu] stdout: ...`). The pylon image sends sandboxd's stdout and stderr to `/dev/null`, so the console shows only the guest kernel's and init's messages, not sandboxd's log. |
| `vfs` | Operations on the host's virtio-fs mounts. |
| `net` | The host's network stack for the guest. |

For a guest that stops answering, as in #415, use `exec,protocol`: it still logs every exec and file operation on the host side, so the frames tell a stuck file operation from a stuck exec, and the console shows any guest kernel problem. Set it in a drop-in and restart the probe:

```sh
sudo mkdir -p /etc/systemd/system/nexus-probe.service.d
printf '[Service]\nEnvironment=GONDOLIN_DEBUG=exec,protocol\n' | sudo tee /etc/systemd/system/nexus-probe.service.d/gondolin-debug.conf >/dev/null
sudo systemctl daemon-reload
sudo systemctl restart nexus-probe
```

Only controllers started after the restart log. A running pylon keeps its old controller until its next boot, such as a wake after a pause. `protocol` logs a line per output frame, so a chatty command fills the log fast, and the controller's rotation at 10 MiB keeps only the most recent ~30 MiB per instance in `controller.log`, `controller.log.1` and `controller.log.2`. Copy `controller.log*` off the node soon after a stall. To turn it off, remove the drop-in, run `sudo systemctl daemon-reload` and restart the probe. Controllers started while it was on keep logging until their pylon's next boot.

### GitHub access for a project's agents

A project that grants `GH_TOKEN` to `api.github.com` and `github.com`, as `nexus project add --secret GH_TOKEN:api.github.com,github.com` and the dashboard's GitHub access do, lets its agents create GitHub repositories with `gh` and push to them over HTTPS. This is how a scratch project's work is kept. The installer asks for the token on every machine. To add it by hand on a node that runs the project's threads, append it to `/etc/nexus/secrets.env` and restart the probe:

```sh
echo 'GH_TOKEN=github_pat_...' | sudo tee -a /etc/nexus/secrets.env
sudo systemctl restart nexus-probe
```

Use a fine-grained personal access token whose repository access is all repositories, because the repositories it pushes to do not exist yet, with two repository permissions: Administration read and write, to create repositories, and Contents read and write, to push. The token never enters a pylon. The pylon's `GH_TOKEN` is a placeholder that Gondolin swaps for the value only in requests to the granted hosts. A pylon whose project grants `GH_TOKEN` fails to boot with `secret-missing` on a node that lacks it. The pylon image ships `gh` as git's credential helper for github.com.

### Previews need the probe to be the tailscale operator

A preview is a `tailscale serve --https=<port>` entry that the probe adds and removes. Only root and the operator user may change serve entries, so the installer runs `tailscale set --operator=nexus` on every run. tailscaled has a single operator, so this takes operator rights from any other user on the node. Run `tailscale` commands that change serve or prefs with `sudo` afterwards.

The installer turns previews on with the `previews` block of `probe.json`:

```json
"previews": { "gatewayPort": 7481 }
```

`gatewayPort` is the loopback port that every preview entry proxies to. Keep it fixed, because the probe recognizes its own serve entries by that port. Without the block, the probe publishes no previews, and a spawn that assigns one fails.

With the block, the probe reads the node's MagicDNS name from `tailscale status --json` at startup, and each preview's `PUBLIC_URL` is `https://<that name>:<port>`. The probe refuses to start when the tailnet has MagicDNS turned off, which the installer checks first.

### Clone over SSH

To let pylons clone and push SSH remotes, give the node a git key. The installer offers to make one when `/etc/nexus/git_ed25519` is missing. It writes github.com's host keys to `/etc/nexus/git_known_hosts` only after checking each against [GitHub's published fingerprints](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints), makes the key, adds it to the backend in `probe.json`, and prints the public key with the address of GitHub's page for adding it, https://github.com/settings/ssh/new. By hand, the same is:

```sh
sudo ssh-keygen -t ed25519 -N '' -C nexus@<node> -f /etc/nexus/git_ed25519
sudo chown nexus:nexus /etc/nexus/git_ed25519 && sudo chmod 0400 /etc/nexus/git_ed25519
ssh-keyscan github.com | sudo tee /etc/nexus/git_known_hosts >/dev/null
sudo deploy/install.sh    # with --node <control> on a probe-only node
```

```json
"gitSsh": { "privateKeyFile": "/etc/nexus/git_ed25519", "knownHostsFile": "/etc/nexus/git_known_hosts" }
```

Add `/etc/nexus/git_ed25519.pub` to the GitHub account the pylons push as. The key is readable by `nexus` only and never enters a pylon. Without `gitSsh`, the node boots only pylons whose repository and dotfiles URLs are HTTPS.

### Attach goes through the control plane

`nexus attach <thread>` reaches the pylon's Herdr Core through the control plane's attach route, and the control plane runs Core's client on a pty in the pylon through the node's probe (see `docs/cli.md`). The node needs nothing for it, and nobody needs ssh access to the node. Attach once ran ssh to the node and a helper, `nexus-attach`, through a sudo rule for the group `nexus-attach`. Earlier installers removed the helper, the rule and the group on every run, so neither node has them. On a machine that never ran one, remove them by hand: `sudo rm -f /usr/local/bin/nexus-attach /etc/sudoers.d/nexus-attach && sudo groupdel nexus-attach`.

Upgrade the control plane before the CLI. An older control plane has no attach route, and `nexus attach` says to upgrade it. Any probe works, old or new.

## The control plane

`deploy/install.sh` without `--node` installs the control plane and writes `/etc/nexus/control.json`. It starts `nexus-control.service` whether or not the harness is signed in. Without a login the Nexus agent is off, as [Sign the harness in](#sign-the-harness-in) describes.

The control plane runs as the system user `nexus-control`, apart from the probe's `nexus`, because it holds the model login. These are its paths:

| Path | What it holds |
| --- | --- |
| `/etc/nexus/control.json` | The config. `src/control/config.ts` parses it. |
| `/var/lib/nexus-control/registry.db` | The registry. It also keeps each node's health samples for 31 days: about 6 MB per node read once a minute, and 9 MB for one whose page was open all month. |
| `/var/lib/nexus-control/harness.sqlite` | The harness: every thread's conversation. |
| `/var/lib/nexus-control/harness-credentials.json` | The harness's model login and installation ID. Mode 0600. |
| `/opt/nexus/control-current` | The release the control plane runs, apart from the probe's link. |
| `/var/backups/nexus` | The scheduled backups, as [Scheduled backup](#scheduled-backup) describes. Root, mode 0700. |
| `/var/lib/nexus-backup/status.json` | What the last backup run found, which `nexus doctor` reads, as [Scheduled backup](#scheduled-backup) describes. Root's, mode 0644, and it holds no credentials. |

`control.json` names every node's probe, the tailnet nodes that may call the API (`callers`), the common dotfiles layer every new pylon pulls (`dotfiles`, optional: without it pylons keep the image's baked layer), the model new threads start with (`harness.model`), and the https ports previews are allocated from on each node (`previewPorts`, 10200 to 10999 when omitted). A node's `tailnetHost` is its MagicDNS name, such as `infra-testbench.example.ts.net`, because preview URLs name it and its `tailscale serve` certificate is for that name. Each machine's `control-plane.json` must name the control plane's own stable node ID, `self.tailnetNodeId`. The control plane's machine must also be one of its nodes, with a probe: the release view lists the control role under the node whose ID is `self`, and only that node's deployer, authenticated by its deploy key like any node's, may report the control plane's health or drain it. `"resumeAfterUsageLimit": true` makes the control plane type a continue into each Claude worker that stopped on its usage limit, three minutes after the limit resets, as [the CLI's usage-limit stops](../docs/cli.md#usage-limit-stops) describe. It is off when omitted.

`roles` is optional and sets the install's reviewer seats. It takes `reviewer`, which is `{ "agent": "nexus" }`, `{ "agent": "claude-code" }` with an optional `model` and `effort`, which is `high` when the seat names none, or `{ "rule": "other-family" }`, and `secondReviewer`, which is a `claude-code` seat or `null` for none. A shared install runs one reviewer, so with `people` its `secondReviewer` must be `null` or absent. A shared install's Nexus agent runs no person's work, so with `people` its `reviewer` must be a `claude-code` seat or absent. A project's seats, which `nexus project edit --reviewer-agent` sets, win over these, and these win over the install mode's defaults. The builder's seat comes from the start. Without `roles` the defaults apply, which are the behaviour from before it, so leave it out unless you want other seats. `roles` is one-way: a control plane from before it refuses a `control.json` that has it and will not start. Set it only after deploying a release that has it, and remove it before a rollback to a release from before it.

### HTTPS dashboard

The control plane terminates TLS itself at `https://<full control-node MagicDNS name>:7443/`, on the same tailnet address as `listen.host`. Port 7443 avoids privileged port binding or capabilities for `nexus-control`; preview allocation reserves it. The plain HTTP API on 7470 remains unchanged. There is **no dashboard Serve entry**: neither the installer nor the control plane changes the probe's Serve configuration.

The installer checks the three things this needs before it changes anything, and prints the fix for each that is missing:

1. MagicDNS and HTTPS certificates turned on in the tailnet, at https://login.tailscale.com/admin/dns. Use a Tailscale version supporting the LocalAPI cert endpoint with `type=pair`, `min_validity` and `TS_PERMIT_CERT_UID` (see source references below).
2. The control-plane service user's **cert-only** LocalAPI access, a tailscaled drop-in that tailscaled was restarted with:

   ```ini
   [Service]
   Environment=TS_PERMIT_CERT_UID=nexus-control
   ```

   Restarting tailscaled briefly affects tailnet connections. The setting accepts a username or numeric UID and lets that user fetch certificates for names this node can obtain; it grants neither Serve write access nor general operator rights. The probe stays the sole operator (`nexus`). Do not grant either service sudo access and do not transfer operator rights to control.
3. `"https": { "hostname": "<full MagicDNS name>" }` in `/etc/nexus/control.json`, with that name in `listen.hostnames`, which the installer writes. Keep `listen.host` bound to the control node's tailnet IP. An existing config without `https` gains it on the next run. Ensure TCP 7443 is available and allowed by any tailnet grants and host firewall. HTTP starts first and stays available even if certificate access is denied, issuance times out or HTTPS cannot bind. HTTPS starts independently once a certificate arrives and its port can bind; there is no automatic redirect to HTTP.

4. Open `https://<full control-node MagicDNS name>:7443/` from a node in `callers`. Enable notifications with the dashboard's permission button; permission belongs to this HTTPS origin, not the old HTTP URL. Verify conversation streaming and terminal attach, and trigger a notification with the dashboard in the background. An unlisted node must receive 403 even if owned by the same Tailscale user. Also publish and withdraw a preview on the control node to verify that the probe still works as an operator without sudo.

After starting HTTP, control fetches the certificate/key pair over tailscaled's Unix socket in the background and refreshes it every 12 hours after a success, requesting at least seven days of remaining validity. Tailscaled handles issuance, its cache and renewal. Nexus validates the hostname, validity dates and key pair before installing a new TLS context without restarting or interrupting existing connections. The private key is held in process memory, not written to Nexus files or logs. Renewal requests have a 60-second deadline and a 128-KiB response limit. Every startup or renewal failure logs its error and retry delay, retaining any previously installed certificate. Attempts are serialized, with exponential backoff from one second to a maximum of 60 seconds between failures; success resets the backoff. HTTPS failures never stop the HTTP API. Persistent failures must be repaired before expiry; after expiry browsers reject new connections rather than bypass TLS validation. Watch `journalctl -u nexus-control` for startup/renewal failures. `GET /v1/health` on HTTP remains 200 and includes `https: { status, error, nextAttemptAt }` alongside the release commit and `version`, the version of the API contract, which the Mac CLI checks against the oldest it reads. Status is `disabled` without HTTPS config, `waiting` until HTTPS starts, `ready` after a successful installation, or `degraded` when renewal failed but the previous TLS context remains installed. `error` is the latest failure (cleared on success); `nextAttemptAt` is the next scheduled attempt in epoch milliseconds, or null while fetching/disabled. Health is readable by an admitted tailnet caller, or via the existing same-address local health check. For example, from an allowed client:

```sh
curl -fsS http://rj-firebat:7470/v1/health
```

A healthy HTTP deployment report does not mean HTTPS is ready; check this state when enabling notifications.

Both HTTP and HTTPS authorize the **actual TCP peer** with tailscaled whois. All `X-Forwarded-*` and `Tailscale-User-*` headers are ignored for identity on both listeners. Stable-node-ID `callers`, self, `deployers`, infrastructure-node exclusion and root-token reporting rules are unchanged. WebSocket origins must match the real HTTPS host and port, so preview origins cannot attach. Do not put a proxy in front of either listener: an allowed proxy's identity would be the caller.

#### Why not Serve for the dashboard?

A Unix-socket Serve target requires local-admin rights for **every later write of the whole Serve config**, including the probe's unrelated preview adds and removals. Operator status alone is insufficient. The original private-socket design therefore blocked previews on the control node. A loopback TCP proxy would avoid that rule but let local users forge identity headers. Direct TLS avoids both problems and does not create, sweep or modify any Serve entry. Previews retain their loopback gateway and default 10200–10999 allocation range.

If the earlier, unmerged private-socket version was manually tried, remove `serveSocket` from control.json and have the person remove **only its confirmed dashboard entry** with `sudo tailscale serve --https=443 off` before using this version. Never run `serve reset`, which would also remove previews. No such migration or live check was performed from this pylon.

Source references at the reviewed upstream revision: [certificate endpoint](https://github.com/tailscale/tailscale/blob/b71e0f30a781894c9508d2903e939c5ca1a1361a/ipn/localapi/cert.go), [cert-only user permission](https://github.com/tailscale/tailscale/blob/b71e0f30a781894c9508d2903e939c5ca1a1361a/ipn/ipnserver/server.go) (`CanFetchCerts`), and [Serve local-admin requirement](https://github.com/tailscale/tailscale/blob/b71e0f30a781894c9508d2903e939c5ca1a1361a/ipn/localapi/serve.go). Tests use a fake LocalAPI and locally generated certificates; real tailscaled issuance/renewal, cert-only permission, preview operations and browser notifications cannot be verified from the development pylon and need the person's post-merge checks above.

Probes and root deployers keep using `http://<control>:7470`. Tailnet transport is already encrypted; these clients do not need a browser secure context, and retaining their direct path avoids changing endpoint identity checks or depending on certificate provisioning. The Mac CLI, and the mod and pi-nexus, which shell out to it, use the URL `nexus connect` saved, which tries this HTTPS port first and then 7470, as [docs/cli.md](../docs/cli.md#connecting-a-device) describes.

### Sign the harness in

The installer offers this login when the harness has none, and restarts the control plane once it succeeds. Without it, the control plane runs with the Nexus agent off: a Nexus agent thread, a planning thread and a failure judgment are refused, and so are pi and Codex sessions, which sign in with its ChatGPT token. Each refusal says why, `nexus connect` and `nexus doctor` say it is off, and Claude Code workers and reviewers run on the Claude token. To sign in again by hand, use the commands below. The harness has its own ChatGPT login, kept apart from any interactive pi on the machine. A ChatGPT login reaches only the models ChatGPT offers through Codex, such as `gpt-6-astra`, so `harness.model` in `control.json` must name one of them. The control plane refuses to start with any other model, such as `gpt-5.5`, and its error in `journalctl -u nexus-control` lists the models the login offers. Only one process may hold the credentials file, so stop the control plane first:

```sh
sudo systemctl stop nexus-control
sudo -u nexus-control env PATH=/usr/local/bin:/usr/bin node /opt/nexus/control-current/src/control/login.ts /etc/nexus/control.json
sudo systemctl start nexus-control
```

The login prints a URL to open in your browser. The browser's last step goes to port 1455 on `rj-firebat`, so on your laptop that page fails to load. Paste the address it ended on into the prompt. Alternatively, forward the port first with `ssh -L 1455:127.0.0.1:1455 rj-firebat`. pi-ai's Sign in with ChatGPT, which the harness uses, offers no device code, unlike its older Codex login.

### pi's ChatGPT logins in pylons

A project with the `chatgpt` login gives the pi in each new pylon two of the install's logins, so nobody signs pi in per thread:

- The harness's ChatGPT login, as above, for pi's `openai` provider and for Codex. OpenAI takes its token at `api.openai.com` only. A harness on an API key hands out nothing, and a pylon's pi then answers 401.
- The install's Codex login, for pi's `openai-codex` provider and the Codex tools, which call `chatgpt.com`. That host refuses the harness's token, so this is a second Sign in with ChatGPT, through pi-ai's Codex client, which the control plane keeps in `harness-credentials.json` under `openai-codex` and refreshes as it does the first.

Sign the install in to Codex from your laptop, without root and with the control plane running:

```sh
nexus login chatgpt-codex
```

It prints a URL to approve. The browser then lands on `http://localhost:1455/auth/callback?...`, which fails to load, so paste that whole address into the prompt. `nexus logins` shows `chatgpt-codex` as set or not set, and `nexus logout chatgpt-codex` removes it. If the login's token expires and its refresh fails, the control plane hands pylons the signed-out stand-in, so they still start, logs it once, and `nexus logins` says it is broken until `nexus login chatgpt-codex` signs it in again. Only a one-person install has this login, as pi is off on a shared one.

For each project whose pylons should have them, allow the login. `--login` replaces the list, so name every login the project keeps:

```sh
nexus project edit <project> --login claude --login chatgpt
```

That grants `NEXUS_CHATGPT_TOKEN` for `api.openai.com` and `NEXUS_CHATGPT_CODEX_TOKEN` for `chatgpt.com`, and adds `auth.openai.com`, `chatgpt.com` and `api.openai.com` to the allowlist. Threads started after the edit get them. An existing thread keeps the grants it booted with, even across an archive and an unarchive. A project may not grant either token itself, and a node's `secrets.env` may not set them.

A thread with the login boots only on a probe that holds both tokens from the control plane. A probe that just started gets them within a second or so of its first snapshot, and the start is accepted meanwhile. On a probe from before a token, its pylon waits until that probe is upgraded. While the install has no Codex login, the control plane hands `nexus-chatgpt-codex-not-signed-in` in its place, so pylons still start.

In the pylon, pi's `openai` provider is signed in on every boot. Its `openai-codex` provider is signed in only when the boot finds the Codex login: the guest's Codex placeholder is shaped as a ChatGPT JWT whose account claim is a second placeholder, and the node swaps both for the real token and account on `chatgpt.com` alone. There it lets the login reach only `/backend-api/codex/` and the three usage and credit routes under `/backend-api/wham/` that the Codex tools call, and refuses it elsewhere with a 403 from `nexus-chatgpt-guard`. Without the Codex login, the boot leaves `openai-codex` out of `~/.pi/agent/auth.json` and prints `nexus login chatgpt-codex`. A sign-in reaches a running pylon's token at once, and its pi at the pylon's next boot. A thread started before this release has no Codex grant, so its `openai-codex` stays signed out until it is started again. Each boot rewrites Nexus's entries of `~/.pi/agent/auth.json`, so a `/login` to OpenAI inside a pylon lasts only until the next wake.

What each place holds:

- The control plane holds both logins' access and refresh tokens in `harness-credentials.json`. It refreshes each when less than 10 minutes remain and sends the access tokens to every probe every 60 seconds over the tailnet, and at once to a probe that reports it has none. It asks tailscaled who answered on the connection before it sends any byte, so a node that took over a probe's name gets nothing. `journalctl -u nexus-control` names a probe it could not reach, never a token.
- Each probe holds the current access tokens in memory, and so does the controller of each running pylon. Root on a node can read them there, as it can read `secrets.env`, and use them until they expire. Neither process writes them to disk or to a log, and they never reach the registry, the events or the observation.
- A pylon holds only placeholders, which change on every boot. Its agents can spend the ChatGPT subscription through `api.openai.com` and the Codex routes of `chatgpt.com`, but cannot read the tokens.

### Antigravity's Google login

A one-person install can hold one Sign in with Google for Antigravity, as it holds the harness's ChatGPT login. The control plane signs in with `agy`'s own OAuth client, keeps the login, refreshes it, and hands its access token to every probe as `NEXUS_ANTIGRAVITY_TOKEN`. A pylon granted it reaches `daily-cloudcode-pa.googleapis.com`, `aicode.googleapis.com`, `www.googleapis.com` and `play.googleapis.com` through a placeholder, so the login never enters a pylon. Only the control plane calls Google's token endpoint, `oauth2.googleapis.com`, so its machine must reach it. A shared install has no such login, and `nexus login antigravity` there says why.

The client's ID and secret ship in `agy`'s public binary and are not in this repository. Read both from your own `agy`:

- The client ID is the `client_id` of the link that `agy acp --login` prints.
- The client secret is the one `agy` sends with its refresh. The command that reads it from the binary is in [the W0 spike's notes](https://github.com/ramtinJ95/nexus/blob/f68a8d34d31d15d6a02a417527ef031bdd29d199/interrogate/acp-worker/README.md#3-sign-in-and-refresh-without-agy).

A new `agy` release may change both. A wrong pair shows as Google's `invalid_client` when `nexus login antigravity` exchanges its code.

`antigravityClientFile` is a key that a control plane from before this release refuses, so deploy this release first, and remove the key before a rollback past it. Then write the file with mode 0600, owned by `nexus-control`, and name it in `control.json`:

```sh
sudo install -o nexus-control -g nexus-control -m 0600 /dev/null /etc/nexus/antigravity-client.json
sudoedit /etc/nexus/antigravity-client.json   # {"clientId": "<client ID>", "clientSecret": "<client secret>"}
# add "antigravityClientFile": "/etc/nexus/antigravity-client.json" to /etc/nexus/control.json
sudo systemctl restart nexus-control
nexus login antigravity
```

The control plane refuses a client file that others can read, or that holds anything but those two strings. It reads the file at each sign-in and refresh, so a new pair needs no restart. `nexus login antigravity` prints Google's sign-in link. Open it, sign in, and paste the code that `https://antigravity.google/oauth-callback` shows.

What each place holds:

- The control plane holds the refresh and access tokens in `antigravity-login.json` beside `harness.credentials`, mode 0600. The scheduled backup does not copy it, so after a restore sign in again. The control plane refreshes the access token when less than 10 minutes remain, and hands it to every probe every 60 seconds and at once to a probe that reports it has none. A refresh that Google refuses with `invalid_grant`, as after a revocation, signs the login out: nothing refreshes it again, and `nexus doctor`'s `antigravity-login` check fails until `nexus login antigravity` signs in again. A refresh that fails for any other reason, such as a timeout, is tried again at the next pass. No log line, error or answer holds a token or what Google answered beyond its status and error code.
- Each probe holds the current access token in memory, as it holds the ChatGPT one, and a node's `secrets.env` may not set `NEXUS_ANTIGRAVITY_TOKEN`. A project may grant it only to the four hosts above, so the token goes nowhere else.
- A pylon's boot login writes `~/.gemini/antigravity-cli/antigravity-oauth-token`, mode 0600, with the placeholder as its access token, an expiry in 2100 and no refresh token, so `agy` never refreshes it.
- A pylon's Antigravity session opens on `agy`'s first-run screens, a colour scheme and then Google's terms, and Herdr Core reports it `blocked` until someone answers them. Nexus never answers them for anyone. `nexus setup sync`, run on a machine where the person answered them, carries their answers in `~/.gemini/antigravity-cli/cache/onboarding.json` to each pylon they start afterwards. The ACP worker, `antigravity acp`, shows no such screen.

### Scheduled backup

The control role installs `nexus-backup.timer`, which runs `nexus-backup.service` as root every 6 hours, at a random time in the 10 minutes after 00:00, 06:00, 12:00 and 18:00 in the machine's time zone, and on the next boot after a missed run. The control plane's unit wants the timer, so the start that follows a deploy starts it too. Each run writes one directory, `/var/backups/nexus/<UTC time>`, such as `2026-10-31T00-23-41Z`, on the control plane's machine only. It holds credentials, so `/var/backups/nexus` and each backup are `root:root`, mode 0700, and every file in them is mode 0600. A `/var/backups/nexus` that is a link or not root's is refused. A backup holds:

| File in the backup | Copied from | How |
| --- | --- | --- |
| `registry.db` | `db` in `control.json`, `/var/lib/nexus-control/registry.db` | SQLite's `VACUUM INTO` from a read-only connection, so the copy is one consistent snapshot of the live database |
| `harness.sqlite` | `harness.storage`, `/var/lib/nexus-control/harness.sqlite` | the same |
| `harness-credentials.json` | `harness.credentials`, `/var/lib/nexus-control/harness-credentials.json` | its bytes as they are |
| `github-token` / `github-app-key` | `github.tokenFile` or `github.privateKeyFile`, only when it lies outside `/etc/nexus` | its bytes as they are |
| `people/<path>` | every file under `people` beside `harness.credentials`, `/var/lib/nexus-control/people`, at any depth: each person's logins, hosts and secrets in `<person>.json` | its bytes as they are, the whole folder at one moment |
| `setups/<path>` | every file under `setups` beside it, `/var/lib/nexus-control/setups`: each person's synced setup in `<person>.json` and their bundle in `<person>.bundles/<id>.json.gz` | the same |
| `etc/<path>` | every file under `/etc/nexus`: `control.json`, `control-plane.json`, `control-probe-key`, `probe.json`, `probe-key`, `deployer.json` with the deployer's token, `secrets.env`, `github-token`, `github-app.pem`, `git_ed25519`, `git_known_hosts` | its bytes as they are |

After the copies, the run checks each copied database with `PRAGMA integrity_check`, and then writes `manifest.json` last: each file's source path, size, SHA-256, and the source's mode and owner. A directory without a manifest is incomplete, and nothing counts it as a backup. Only once the new backup verifies does the run delete older ones, keeping the newest 28, along with any incomplete directory a crashed run left. A run that fails removes its own directory, leaves the earlier backups as they were, and fails the unit, so `systemctl status nexus-backup` and `journalctl -u nexus-backup` say why. A missing source fails the run, so a control plane that has not started yet, with no registry, has no backup. So does a source that is a link or not a regular file. A service user owns most sources and could swap one for a link to a file only root may read, so each is opened without following a link and read from that open file, and SQLite must hold the same file it was opened as. Copies and their SHA-256 are streamed, so a database past 2 GiB is backed up like any other.

The control plane writes `people` and `setups` while the backup runs, always by writing `<file>.<uuid>.partial` and renaming it over the file, so each file the backup opens is one whole version. A `.partial` is a write in progress and is not copied. The backup walks each folder through its open directories, never following a link, walks it again after copying it, and copies it again when any file was replaced, added or removed meanwhile, so a setup never names a bundle the backup does not hold. A folder that changes during each of three copies fails the run. A folder that is missing is recorded as missing, so an install without it backs up as before. The manifest records each folder's mode and owner, or that it was missing.

The unit is sandboxed. It writes only `/var/backups/nexus`, `/var/lib/nexus-backup`, and `/var/lib/nexus-control`, where a read-only SQLite connection leaves each database's `-wal` and `-shm`. It has no network, no `/home`, its own `/tmp` and no devices beyond the basic ones, and it keeps two capabilities: `CAP_DAC_OVERRIDE` to read the control plane's files and write those beside its databases, and `CAP_CHOWN` to give them to the database's owner, without which the control plane could not open its own registry after a backup of it stopped.

After each run, success or failure, the backup writes `/var/lib/nexus-backup/status.json`, which `nexus doctor` and the health passes read, every 5 minutes, since `nexus-control` may not read `/var/backups/nexus`. The control plane also reads it every minute for when the newest verified backup began, since an archived pylon's disk goes only after a backup that began after its token usage was read. It holds only the run's time, whether it succeeded, and the newest complete backup's name, whether it verified and when it was made, such as `{"ranAt":"2026-11-01T00:23:41.000Z","succeeded":true,"newest":{"name":"2026-11-01T00-23-41Z","verified":true,"createdAt":"2026-11-01T00:23:41.000Z"}}`. It holds no path's content, no credential and no error's text, so it is mode 0644, in a directory only root writes, mode 0755, and a directory there that is a link or not root's is refused. A status that cannot be written is logged, and the run still exits by its backup's result, so the unit never fails a good backup over its status. After a failed run it verifies the newest backup that remains. A backup that stops verifying between runs shows in `nexus doctor` only after the next run, and at once in the check below.

To see the newest complete backup, how old it is and whether it still verifies now, run the check. It prints one JSON line and exits 1 when there is no complete backup or the newest does not verify:

```sh
sudo node /opt/nexus/control-current/src/control/backup.ts check
```

To run a backup now, `sudo systemctl start nexus-backup`.

### Restore a backup

A restore puts every file of a chosen backup back where the manifest says it came from, with its recorded mode and owner, and replaces each database whole, removing its stale `-wal` and `-shm` first. It writes every file beside its target before it replaces any, so a restore that fails there changes nothing. It then keeps each database it replaces, the registry and `harness.sqlite`, under a second name beside it, `<database>.replaced-<UTC time>`, with its `-wal`, `-shm` and `-journal` under that name plus the same suffix. The copy opens in SQLite with what the control plane recorded after the backup. Each name is a hard link, so it costs no space beyond what the replaced file already holds. A link never replaces an existing name. If one link fails, the restore removes the links it made and fails before it replaces anything. The restore prints the kept names, and never deletes them. Other files, such as `harness-credentials.json` and the files under `/etc/nexus`, are replaced without a copy, as are the `people` and `setups` folders. Files that are not in the backup stay as they are, except under `people` and `setups`, which a restore makes exactly what the backup holds, so a person added since the backup keeps no tokens. It writes each folder whole beside the live one as `.people.restore-<uuid>`, with the folder's recorded mode and owner on it and every folder in it, renames the live one aside as `.people.old-<uuid>`, renames the copy in, and removes the old one. A folder the backup records as missing is removed. The control plane's user owns the directory these folders are in, so it could rename what the restore makes there or put a link in its place. The restore therefore makes the staged folder root's alone and refuses it unless the directory it opens is that one, root's and empty, writes into it only through that open directory, and removes an old folder only after taking each directory in it for root, without following a link. A restore that crashes between the two renames leaves no folder, and one that crashes later leaves the old folder aside. Run the same restore again: it first removes every staged or set-aside folder an earlier restore left, then puts the folder back. A restore that fails while it stages removes what it staged and changes nothing. A backup taken before backups held these folders has no record of them, and a restore cannot tell an empty folder from one never copied, so it leaves both as they are and says so. It still removes what an earlier restore that crashed left beside them. It refuses a backup that does not verify, and refuses to run while the control plane, the deployer or the backup runs, in their services or their timers, because the deployer can restart the control plane and a backup can prune the one being restored. Naming a file after the backup, such as `restore <backup> harness.sqlite`, puts back that file alone the same way and leaves every other as it is. That refuses only while the control plane runs, since the deployer uses it after a failed deploy, and refuses a file under `people` or `setups`, which go back only whole:

```sh
sudo systemctl stop nexus-deployer.timer nexus-deployer.path nexus-deployer.service nexus-backup.timer nexus-backup.service nexus-control.service
sudo ls /var/backups/nexus
sudo node /opt/nexus/control-current/src/control/backup.ts restore 2026-10-31T00-23-41Z
sudo systemctl start nexus-control.service
sudo systemctl start nexus-deployer.timer nexus-deployer.path nexus-backup.timer
```

The registry and the conversations come back as they were at the backup, so the control plane no longer has what it recorded after the backup. The kept copies still hold it, for you to read with `sqlite3` or to restore by hand. A restored `/etc/nexus/probe.json` or `secrets.env` takes effect once the probe restarts. Owners are numeric, so a restore suits the machine the backup was taken on.

## Build the pylon image

The repository's `images/pylon/agent-setup/manifest.json` bakes no Claude Code plugins or skills, so each person delivers their own at pylon boot with `nexus setup sync`, without rebuilding the image. It does bake the pi packages, extensions, shepherdr profiles and default model of the operator's dotfiles at one commit, because `nexus setup sync` carries none of pi's setup. An install that wants a clean pi, or another one, builds from an external manifest as below.

Items that must be installed at image-build time — pi packages (which install from npm on Linux during `docker build`), pi extensions (which depend on those packages and are smoke-tested offline at build time), pi-shepherdr profiles (which depend on the shepherdr pi package), and pi's default provider, model and thinking level — can be baked into an install's image through an external manifest file outside the repository.

The capture reads the pi part from the pi layer of the public dotfiles repo, `common-config/common-dotfiles/pi/.pi/agent`, at the commit `--commit` names, and the Claude Code plugins and skills from `~/.claude`, or with `--keep-claude` from the current manifest. A pi package written with no version ships as the newest release npm had when that commit was made, so a rerun picks the same one. To capture a manifest without committing it to the repository, pass `--out <path>` (`--dry-run` and `--leave-out <kind>:<name>` work alongside it):

```sh
node src/image/agent-setup.ts --dotfiles https://github.com/<you>/dotfiles --commit <sha> --out /path/to/agent-setup.json --dry-run
node src/image/agent-setup.ts --dotfiles https://github.com/<you>/dotfiles --commit <sha> --out /path/to/agent-setup.json
```

The capture also takes pi-shepherdr's agent profiles from the layer's `shepherdr/profiles/`. A profile whose `prompt` or `prepare` names a file outside its directory, whose `pi_args` names a path on this Mac, whose `prepare` file, or a module it imports, imports anything but `node:` modules and files in its directory, or that holds a link leading anywhere but a file in its directory cannot ship either. The image build copies a link from the dotfiles checkout, not what it reaches on this Mac.

The capture prints what ships and what it leaves out. When something cannot ship, such as a Claude Code skill not committed at that dotfiles commit, a pi package pinned to a version range, or a plugin older than its marketplace, it writes nothing and says how to fix each problem. `docs/contracts/usage.md` describes it.

The capture leaves the Claude Code and pi pins in `images/pylon/pins.json` alone. When it reads `~/.claude` on a machine that runs another Claude Code version, its notes say so, and moving a pin is a separate commit that edits `pins.json`.

To use an external manifest, follow this order (required on an existing install running a release from before `agentSetupFile` existed):

1. Stage the manifest file on the control plane's machine where `nexus-control` can read it — for example `/etc/nexus/agent-setup.json`, owned by `root:nexus-control` with mode `0640`.
2. Deploy a release that supports `agentSetupFile` (`nexus deploy main --wait`) while `agentSetupFile` is still absent from `/etc/nexus/control.json`.
3. Add `"agentSetupFile": "/etc/nexus/agent-setup.json"` to `/etc/nexus/control.json` and restart `nexus-control` (`sudo systemctl restart nexus-control`).
4. Build and roll out the image from a Mac in the control plane's `deployers`:

```sh
nexus image build --wait
nexus image rollout <image ID> --wait
```

Do not add `agentSetupFile` to `/etc/nexus/control.json` before deploying a release that supports it: on an older release, the strict config parser rejects the unknown key (`Unrecognized key: "agentSetupFile"`) and `nexus-control` refuses to start, which also takes away the API that `nexus deploy` needs. If that happens, remove `agentSetupFile` from `/etc/nexus/control.json`, run `sudo systemctl start nexus-control`, deploy a release that supports the field with `nexus deploy main --wait`, and then add `agentSetupFile` back and restart `nexus-control`.

After `nexus-control` is running with `agentSetupFile` configured, `nexus image build` reads the file on each build, so later manifest updates need no release deploy or control-plane restart (deploy with `nexus deploy main --wait` only when `images/pylon/` or `pins.json` changes). If `agentSetupFile` is set and the file is missing, unreadable, or invalid, `nexus image build` refuses with a message naming the file before any build job starts; it never falls back to the repository's manifest. When `agentSetupFile` is absent, `nexus image build` uses the repository's `images/pylon/agent-setup/manifest.json`, with the operator's pi setup described above.

An external manifest keeps a setup out of the public repository, not confidential inside the cluster: its content is baked into the image at `/opt/nexus/agent-setup/manifest.json` — so every node that holds the image and every pylon booted from it can read the sources it names — and a build failure's log can show its path, package names, and repository URLs; a file under `/etc/nexus` is covered by the scheduled backup, and a file elsewhere is not.

`nexus image build` reads `images/pylon/` from the control plane's release (replacing `agent-setup/manifest.json` with `agentSetupFile` when configured) and sends a `build-image` job to the probe on the image build node, `imageBuildNode` in `control.json`. Without the key, the control plane builds on its own node, which is the entry of `nodes` that `self` names. A `control.json` without the key must list `self` in `nodes`, or the control plane does not start. An install whose `control.json` lacks the key built on `infra-testbench` before, and now builds on its control node. To build on another node, set the key. The probe builds with Docker, smoke-boots the result, and publishes it into its store, `/var/lib/nexus/artifacts`. The control plane then reads the image's manifest from the probe and records it, with the release it came from. The command prints the image ID at once, and `--wait` follows the build until it is recorded, about 8 minutes on `infra-testbench`. A recipe that did not change is the image already recorded, and the command reports it as built at once. A build changes nothing that pylons use.

`nexus image rollout <image>` copies the image to every other online node with a checksum-verified `fetch-artifact` job, and makes it current only once every online node reports holding it, so `--node auto` never meets a current image that a node lacks. A node that cannot fetch it stops the rollout, the error names the node and the probe's reason, and the current image stays as it was. A node that is offline when the rollout begins is skipped, and the control plane sends it the image once it is back online, as it does to a node that joins. Three failed fetches in a row stop it, `nexus doctor`'s `image` check and `nexus image list` say so, and `nexus image rollout <current>` tries again. Copies between the nodes run at about 22 Mbit/s, so a rollout takes minutes. `--wait` follows it like `nexus deploy --wait` and survives a control plane restart.

The image that was current stays recorded, and the nodes keep it. `nexus image rollback` makes it current again, through the same rollout, so it checks that every online node still holds it. A second rollback goes forward again. `nexus image list` and `nexus image current` show every recorded image, the nodes that hold it, the release it was built from, when it was built, and which image is current and which is previous.

Only callers in `deployers` may build, roll out or roll back, as with `nexus deploy`. Under [the merge policy](../docs/merge-policy.md), a pylon image rebuild always needs the person, so an agent never runs these commands. The commands exist so the person runs one line instead of a runbook.

Running and paused pylons keep the image they booted from, because their disks are overlays on its root filesystem, and nothing removes an image from a node. Only a pylon that boots fresh, from a new thread, uses the new current image. Archive and unarchive does not move a pylon to the new image, because the wake resumes its own disk.

### Override a tool's pins

`imagePins` in `/etc/nexus/control.json` replaces pins of `images/pylon/pins.json` in each image build, so an install moves to a newer Claude Code without a commit to the repository:

```json
"imagePins": { "claudeCode": "2.2.0" }
```

Each tool's pins form a group, such as a version and the digests that check its download, which `pinGroups` in `src/protocol/images.ts` lists, and an override of one pin of a group must give every pin of it. Codex's group is `codex`, `codexSha256` and `codexLinuxX64Sha256`, so overriding `codex` and `codexSha256` alone makes `nexus-control` refuse to start and name `codexLinuxX64Sha256`. The overridden pins change the image ID, and the build's smoke boot checks the installed versions against them, as it does against `pins.json`. `nexus doctor`'s `image-pins` check names each override. When `claudeCode` is one of them, it also says that the release's transcript parser was written against the Claude Code in its `pins.json`, so check token usage and activity after you roll out an image with another.

`imagePins` follows the same order as `agentSetupFile`: deploy a release that supports it first, then add it and restart `nexus-control`, then build and roll out the image. Remove it before a rollback to a release from before it, or `nexus-control` refuses to start.

### Choose which Claude models pylons deny

Each pylon image installs Claude Code managed settings as root's `/etc/claude-code/managed-settings.json`. `claudeManagedSettingsFile` in `/etc/nexus/control.json` names the file the image takes in place of the repository's `images/pylon/claude-managed-settings.json`:

```json
"claudeManagedSettingsFile": "/etc/nexus/claude-managed-settings.json"
```

Claude Code denies a model its managed settings deny without an error, and runs another in its place. So a start of a Claude worker, `nexus start --claude` or `nexus item add --claude`, whose model, its `--model` or else `claude-opus-5-5`, the file's `deniedModels` names is refused with the file's path. An entry denies a model whose ID, with or without a leading `claude-`, starts with the entry and goes on with `-`, `[` or nothing, in any case, so `fable` denies `fable`, `Fable[1m]` and `claude-fable-5-2`. Without the key, the repository's file applies, which is `{}`, so pylons deny no model and a start refuses none. A file that allows only Opus, Sonnet and Haiku, and denies Fable, holds:

```json
{"availableModels": ["opus", "sonnet", "haiku"], "deniedModels": ["fable"], "enforceAvailableModels": true}
```

`availableModels` with `enforceAvailableModels` is an allowlist that Claude Code enforces in the pylon. A start checks only `deniedModels`. Releases before the repository's file became `{}` shipped the file above, so an install that wants to keep it sets the key to a copy before it deploys this release. Every Claude launch in a reviewer's pylon writes its seat's model to `~/.claude/settings.json`. Any other pylon keeps the model its owner synced, unless the image's managed settings deny it.

`nexus-control` reads the file when it starts. It refuses to start when the file is missing, is not JSON, or holds a `deniedModels` that is not a list of names. After you edit the file, restart `nexus-control`, then build and roll out the image. Until the new image is current, a start refuses by the new file while pylons run the old one. `nexus doctor`'s `claude-models` check warns while the current image was not built from the control plane's recipe, which holds the file. The key follows the same order as `agentSetupFile`: deploy a release that supports it first, then add it and restart `nexus-control`, then build and roll out the image. Remove it before a rollback to a release from before it, or `nexus-control` refuses to start.

### Add a harness

`harnesses` in `/etc/nexus/control.json` adds agent programs beside the built-in ones, the keys of `harnesses` in `src/protocol/harnesses.ts`, each under an ID of lowercase letters, digits and hyphens that no built-in has:

```json
"harnesses": {
  "node-repl": {
    "label": "Node REPL",
    "session": { "command": "node" },
    "install": { "kind": "none" }
  }
}
```

A definition takes the fields of a built-in one in `src/protocol/harnesses.ts` that are data. `install` is `none` for a program the image already has, `npm` with a `version` and the tarball's `sha256`, or `archive` with an https `url`, its `sha256` and the `bin` inside it. `signIn` names the grants whose variables sign the agent in, and a `login` of `claude`, `chatgpt` or `antigravity` when one of those flows signs it in. `shared` defaults to false, which keeps the harness from people on a shared install. Nexus reads a terminal's harness from the name of the program in its foreground, so with `"command": "node"` a terminal that runs `node` can read as that harness. Give `command` a name that only the agent runs, not a general tool such as `node` or `python`. What is code stays a built-in's, so `nexus-control` refuses to start on a definition with a `recipe` or a `pin` install, an npm install with no digest, another `login`, `"prompt": true`, a `terminal` worker or no `session`.

`session.sessionEnv` names the variable the agent sets in the commands it runs, which holds the ID of the session that runs them, as `CLAUDE_CODE_SESSION_ID` does for Claude Code. `session.markEnv` names a variable the agent sets in every command it runs, whether or not it names its session there, as `PI_CODING_AGENT` does for Pi. A command that sees the mark and not `session.sessionEnv` makes `nexus handoff` refuse, rather than take another agent's session variable for this agent's. `nexus-control` refuses to start on a mark that is the definition's own `session.sessionEnv`, another definition's `session.sessionEnv` or `session.markEnv`, or `AI_AGENT`, which Claude Code and Pi each set and Codex passes on from the agent that started it. `conversation` says where a handoff finds that session's conversation on a person's machine: `store.path`, the folder under the home that holds it, `store.env`, the variable that moves that folder when the agent has one, and `files`, at least one path under the store with `{id}` where the session's ID goes, `*` for one path segment, and a `snapshot` of `lines`, for a file the agent appends lines to, or `sqlite`, for a SQLite database. A handed-off conversation continues in a thread's worker that finds its session by that variable, so `nexus-control` refuses to start on a `conversation` with no `worker` or no `session.sessionEnv`, and on a store or file path that is absolute or holds `..`, or a file path without `{id}`. `nexus config show` prints each harness's `conversation`:

```json
"acme": {
  "label": "Acme",
  "session": { "command": "acme", "sessionEnv": "ACME_SESSION_ID" },
  "install": { "kind": "none" },
  "worker": { "driver": "acp", "argv": ["acme", "acp"] },
  "conversation": { "store": { "path": ".acme", "env": "ACME_HOME" }, "files": [{ "path": "sessions/*/{id}.jsonl", "snapshot": "lines" }] }
}
```

The image installs each definition, so the image ID changes: restart `nexus-control`, then build and roll out the image. A thread's pylon runs the definitions set when the thread started, so `nexus session open <thread> --harness node-repl` works in a thread started after the restart. `nexus doctor`'s `harnesses` check warns while the current image is not the one this control plane's recipe builds with them, and lists the hosts each definition's sign-in adds to egress. A definition's hosts widen egress with no pull request, so no review holds them, and a shared install needs its own rule for who may add one before it uses `harnesses`.

`harnesses` follows the same order as `imagePins`: deploy a release that supports it first, and remove it before a rollback to a release from before it.

### Docker access for the image build node's probe

The build runs inside the probe, as the system user `nexus`, which has only the `kvm` group. The Docker step needs the Docker daemon, and membership of the `docker` group is equivalent to root on that node, so a compromised probe would control the node. This is the person's decision. To allow builds, run once on the image build node:

```sh
sudo usermod --append --groups docker nexus
sudo systemctl restart nexus-probe
```

Without it, `nexus image build` fails with Docker's permission error in its reason. The build also reaches GitHub and npm, and keeps Docker and Gondolin caches under `/var/lib/nexus`, the probe user's home. It packs the guest's initramfs with `cpio` and `lz4`. Fedora Server 44 lacks `lz4`, so run `sudo dnf install -y lz4` there, or the build fails with `lz4: command not found`.

### Build by hand

`bash images/pylon/build.sh` on the image build node still builds and smoke-boots the recipe of a checkout into `~/nexus-spikes/images/<image ID>` and prints its manifest. Use it to debug a build. An image built this way is not in the probe's store and not recorded, so roll out only images that `nexus image build` recorded.

## Run a first thread

These steps check a fresh install with the real model. Run them on the control plane's machine, as a caller the API allows: the machine itself, `self.tailnetNodeId`. Set these first:

```sh
IP=<listen.host from control.json>
A="http://$IP:7470/v1"
```

1. Sign the harness in, as the previous section describes, then start the control plane with `sudo systemctl start nexus-control`. `journalctl -u nexus-control -n 20` shows `nexus control plane: API on ...` and no `harness` errors.
2. From a Mac in `deployers`, build the image and make it current, as [Build the pylon image](#build-the-pylon-image) describes. The control plane's own machine cannot, because `deployers` never includes it:

   ```sh
   nexus image build --wait
   nexus image rollout <image ID it printed> --wait
   ```

3. Create a project and start a thread:

   ```sh
   curl -sS -H content-type:application/json -d '{"id":"spoon","repoUrl":"https://github.com/octocat/Spoon-Knife.git","defaultBranch":"main","defaultNode":"infra-testbench","resources":{"cpus":2,"memoryGiB":4,"diskGiB":10},"allowedHosts":[],"secrets":[],"logins":[],"preSetup":null}' $A/projects
   T=$(curl -sS -H content-type:application/json -d '{"project":"spoon","title":"first thread"}' $A/threads | jq -r .id)
   ```

   Repeat `curl -sS $A/threads/$T | jq .pylon.actualState` until it prints `"running"`. A fresh boot clones and runs setup, which takes a few minutes.
4. Prompt the agent and read its answer:

   ```sh
   curl -sS -H content-type:application/json -d '{"text":"Use the bash tool to run: uname -s; pwd; ls. Then report the output.","requestId":"msg:first-1"}' $A/threads/$T/messages
   curl -sS $A/threads/$T/conversation | jq '.entries[] | select(.kind=="pi.tool-result")'
   ```

   The tool result contains `Linux`, `/home/user/workspace/repo` and `README.md`. When the answer is done, `curl -sS $A/threads/$T | jq .thread.agentTurnRunning` prints `false`.
5. To remove the thread and its pylon, run `curl -sS -X DELETE -H content-type:application/json $A/threads/$T`.

### Control-plane GitHub PR watch

This optional reader uses the approved classic GitHub token already held as `GH_TOKEN` on rj-firebat. It needs access to the project's private repositories, pull requests, checks, commit statuses and contents (the classic token's `repo` scope). The node's grant to agents is unchanged. Do not grant the control-plane user access to the whole node secrets file.

The installer offers to write the GitHub token it asks for to this file and to name it in `control.json`, when `control.json` names no token file yet. By hand, install a separate file containing **only the token**, not `GH_TOKEN=` or shell quotes, owned by `root:nexus-control` with mode 0640. For example, on the node, an administrator can copy the existing single-line value without displaying it or putting it in shell history:

```sh
sudo install -o root -g nexus-control -m 0640 /dev/null /etc/nexus/github-token
sudo python3 - <<'PY'
from pathlib import Path
values = [line.removeprefix('GH_TOKEN=') for line in Path('/etc/nexus/secrets.env').read_text().splitlines() if line.startswith('GH_TOKEN=')]
if len(values) != 1 or not values[0] or not all(c.isalnum() or c == '_' for c in values[0]):
    raise SystemExit('Expected exactly one unquoted GH_TOKEN value; install the token file manually instead')
Path('/etc/nexus/github-token').write_text(values[0] + '\n')
PY
```

Add `"github": { "tokenFile": "/etc/nexus/github-token" }` to `/etc/nexus/control.json`, then restart the control plane during your normal deployment window. `sudo deploy/install.sh --rotate github` replaces the file and restarts the control plane when it holds the same token as `GH_TOKEN`, as [Replace a token](#replace-a-token) describes. Otherwise rotation requires replacing the file and restarting. `nexus doctor`'s `github-token` check warns 14 days before this token expires and fails once GitHub refuses it. It cannot read the `GH_TOKEN` copy in each node's `/etc/nexus/secrets.env`, so renew that copy at the same time. Never put the value in JSON, logs or a pylon. A configured unreadable/empty/malformed file fails startup rather than silently disabling watching. With `github` omitted, watching is off and `nexus show` and the dashboard say so once per detail view.

Discovery watches `origin/` branch outputs for projects with a github.com repository. It does not infer a scratch project's published repository or another remote's identity. Network/authentication failures remain visible as a PR-watch error on the thread detail and are retried. The watcher stops a thread after ten consecutive comment-only wakes; archive/unarchive preserves that stop and all cursors. There is no reset command in this version.

### The review loop and landing

The review loop (`nexus review`) uses the same token file and is off without it. A review that stops at approval only reads, as the PR watch does. A landing (`nexus review --land` or `nexus land`) also merges, with `PUT /repos/<repo>/pulls/<n>/merge`, which needs write access to the repository's contents and pull requests. A classic token with the `repo` scope, as described above, has it. A fine-grained or otherwise read-only token does not, and a landing then holds for the person with GitHub's answer instead of merging. Widening the token is a credential change, which the [merge policy](../docs/merge-policy.md) reserves for the person: install the wider token in `/etc/nexus/github-token` as above and restart the control plane. Merges then appear on GitHub as the token's owner.

Landing a Nexus pull request deploys it, so the caller who asks for the landing must be in `deployers`, as for `nexus deploy`. The control plane then sets the desired release itself, recorded as requested by `nexus review <id>`, and rolls back to the previous desired release if the fleet does not report healthy within 30 minutes, then waits for the rollback to report healthy before saying so. A deploy that migrated the registry is not rolled back, as [A failed deploy past a registry or harness migration](#a-failed-deploy-past-a-registry-or-harness-migration) says, so its landing hands the fleet to the person. `.nexus/check` runs in a short-lived check thread of the same project, and Nexus's own runs `npm ci`, so a project whose reviews land needs `registry.npmjs.org` among its allowed hosts.

### A Claude worker's shepherdr reviewer

A Claude worker has a shepherdr `reviewer` check its diff before each pull request when the install's `guideFile` tells it to in PYLON.md, as the operator's does. Without `guideFile`, PYLON.md asks for no review. The reviewer is pi, so it runs only in a pylon whose project has the `chatgpt` login, as [pi's ChatGPT logins in pylons](#pis-chatgpt-logins-in-pylons) describes. Nobody signs in per thread. Without the login, Claude says the review was skipped and why. Your `reviewer` profile names `openai-codex/gpt-6-astra`, and the image installs it as written, on the `openai-codex` provider, which runs on the install's Codex login, `nexus login chatgpt-codex`. Without that login the reviewer cannot run, and Claude says the review was skipped.

Once, after the change that ships shepherdr merges, on the Mac:

1. Commit the profiles to the dotfiles repo. If `git status` in that repo lists `common-config/common-dotfiles/pi/.pi/agent/shepherdr/` as untracked, `~/.pi/agent` already links into the repo, so add only its `profiles` directory. Otherwise move the profiles into the repo and restow:

	```sh
	cd <the dotfiles repo>
	mkdir -p common-config/common-dotfiles/pi/.pi/agent/shepherdr
	mv ~/.pi/agent/shepherdr/profiles common-config/common-dotfiles/pi/.pi/agent/shepherdr/
	scripts/dotfiles restow mac
	git add common-config/common-dotfiles/pi/.pi/agent/shepherdr/profiles
	git commit -m "chore(pi): track the shepherdr profiles" && git push
	```

	Leave `~/.pi/agent/shepherdr/.profiles-initialized` out. It is pi-shepherdr's own marker, and the image writes its own.
2. Capture, deploy, build and roll out the image, as [Build the pylon image](#build-the-pylon-image) says. The dry run should list `shepherdr@claude-mods` among the Claude plugins and count the profiles in its `pi` line.

`guideFile` in `/etc/nexus/control.json` names a Markdown file whose text every pylon's PYLON.md shows after its `## Logins` section, so instructions such as how to review a diff before a pull request live with the install instead of in the release:

```json
"guideFile": "/etc/nexus/pylon-guide.md"
```

Open the file with its own `## ` heading. Without one, its text runs on inside PYLON.md's `## Logins` section. `nexus-control` reads the file on startup, so an edit to it needs a `nexus-control` restart, and it refuses to start when the file holds no text. An install without `guideFile` gets no such text, so its PYLON.md says nothing about reviewing a diff and names no reviewer tool. The key is one-way, because the control plane refuses a `control.json` key it does not know. Deploy a release that supports `guideFile` first, then add it and restart `nexus-control`. Remove it before a rollback to a release from before it, or `nexus-control` refuses to start.

## Git identity and editable projects

Set the optional top-level `gitIdentity` in `control.json` to the person's own commit name and email. There is no separate agent account. For example (placeholder values):

```json
"gitIdentity": { "name": "Example Person", "email": "person@example.com" }
```

The control plane reads this on startup. Every subsequent pylon boot, including an existing thread's checkpoint wake, sets both values globally for `user` after the common dotfiles install. All checkouts and agents inherit them unless they have their own local git overrides. A project's `gitIdentity` overrides the default; `nexus project edit <id> --git-name "Example Person" --git-email person@example.com` sets it, and `--clear-git-identity` returns to inheritance. If neither is configured, Nexus leaves git unchanged, including an old identity on disk. PYLON.md names the configured identity or tells agents not to invent one. Do not put tokens or other secrets in this setting or the guide.

Project edits can also replace logins, hosts and secret grants. To use Claude Code with a long-lived token, provision `CLAUDE_CODE_OAUTH_TOKEN` in the node's protected secrets file, grant it explicitly to `api.anthropic.com`, and include `claude` among the project's logins. See [project edit](../docs/cli.md#project-editing) for replacement-list examples. Existing running and paused pylons retain their original network/grants; archive/unarchive uses the saved boot network and does not update grants. Start a new thread to apply them. `nexus show` warns when grants differ. No deployment or live configuration changes are performed by project editing.
