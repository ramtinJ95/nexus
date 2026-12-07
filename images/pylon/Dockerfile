# The base pylon image's root filesystem. buildImage (src/image/build.ts) passes the versions in pins.json as
# build args, then gondolin build turns the result into the guest rootfs with Alpine's kernel and initramfs.
# PATH and NODE_EXTRA_CA_CERTS live in gondolin.json's env, because only Gondolin's env reaches sandboxd's
# execs as well as login shells. Logins and secrets are never in the image.
ARG DEBIAN_DIGEST
FROM debian:bookworm-slim@${DEBIAN_DIGEST}

# openssh-server is for vm.enableSsh (S2) and stays disabled. Its host keys are removed so that every pylon
# gets its own from enableSsh's ssh-keygen -A. openssh-client is for git over Gondolin's SSH proxy, and the
# boot path adds its config under the stock ssh_config's Include of /etc/ssh/ssh_config.d. procps gives
# enableSsh's script `ps`, e2fsprogs gives Gondolin resize2fs for rootfs growth, and ripgrep and fd are
# installed because pi's own download of them cannot pass the allowlist. jq is for agents that filter gh's
# --json output. xz-utils unpacks Node, and Node 26's binary links libatomic. tini is PID 1
# (rootfs-init-extra.sh), because sandboxd, which Gondolin's /init would exec there, does not reap the orphans it
# adopts. kmod is for nexus-kvm, which loads the KVM modules only in a pylon that asks for nested virtualization.
# docker.io is for Nexus's own .nexus/verify, whose local stack runs its pylons as containers in a verify pylon.
# Nothing starts its daemon in any other pylon.
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      bash coreutils util-linux ca-certificates git python3 openssh-server openssh-client sudo curl \
      procps e2fsprogs ripgrep fd-find xz-utils libatomic1 tini kmod jq docker.io gcc libc6-dev \
 && rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_* \
 && ln -s /usr/bin/fdfind /usr/local/bin/fd

# Playwright's Debian 12 Chromium runtime (nativeDeps.ts), for every project's browser tests and captures.
# Projects install the browser with their own Playwright version; a shared Chromium binary would mismatch it.
# Download hosts remain project grants, including storage.googleapis.com for Chrome for Testing downloads.
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      libasound2 libatk-bridge2.0-0 libatk1.0-0 libatspi2.0-0 libcairo2 libcups2 libdbus-1-3 \
      libdrm2 libgbm1 libglib2.0-0 libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 \
      libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
      fonts-liberation fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/*

RUN useradd --create-home --uid 1000 --shell /bin/bash user \
 && echo 'user ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/user \
 && chmod 0440 /etc/sudoers.d/user \
 && install -d -o user -g user /home/user/workspace

ARG NODE_VERSION
ARG NODE_SHA256
RUN cd /tmp \
 && curl -fsSLO "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
 && echo "${NODE_SHA256}  node-v${NODE_VERSION}-linux-x64.tar.xz" | sha256sum -c - \
 && tar -xJf "node-v${NODE_VERSION}-linux-x64.tar.xz" -C /usr/local --strip-components=1 --no-same-owner \
 && rm "node-v${NODE_VERSION}-linux-x64.tar.xz"

# The pi-env daemon the harness runs tools through, baked instead of uploaded over SSH at each start. It is a
# static binary, so only its pinned version and checksum matter.
ARG PI_ENV_VERSION
ARG PI_ENV_SHA256
RUN cd /tmp \
 && curl -fsSLo pi-env.tgz "https://registry.npmjs.org/@earendil-works/pi-env/-/pi-env-${PI_ENV_VERSION}.tgz" \
 && tar -xzf pi-env.tgz package/bin/pi-env-linux-x64/pi-env \
 && echo "${PI_ENV_SHA256}  package/bin/pi-env-linux-x64/pi-env" | sha256sum -c - \
 && install -D -o root -g root -m 0755 package/bin/pi-env-linux-x64/pi-env /usr/local/libexec/nexus/pi-env \
 && rm -r pi-env.tgz package

# Herdr Core, which every session runs in, from its release tarball, checked like Node. hc is the name its
# installer links and its help uses.
ARG HERDR_CORE_VERSION
ARG HERDR_CORE_SHA256
RUN cd /tmp \
 && curl -fsSLo herdr-core.tgz "https://releases.herdr.dev/core/${HERDR_CORE_VERSION}/herdr-core-linux-x86_64.tar.gz" \
 && echo "${HERDR_CORE_SHA256}  herdr-core.tgz" | sha256sum -c - \
 && tar -xzf herdr-core.tgz herdr-core \
 && install -m 0755 herdr-core /usr/local/bin/herdr-core \
 && ln -s herdr-core /usr/local/bin/hc \
 && rm herdr-core.tgz herdr-core

# gh from its release tarball, checked like Node. git asks gh for github.com credentials, and gh reads GH_TOKEN
# when git asks, so the placeholder that Gondolin mints on each boot is never stored. The helper lives in
# /etc/gitconfig, which no dotfiles layer replaces. push.negotiate makes a push first find the commits the
# remote shares, as a fetch does. Without it a checkout that has not fetched since the remote's main moved can
# hold none of the tips the remote advertises, and then sends the branch's whole history, which GitHub refuses with 413.
ARG GH_VERSION
ARG GH_SHA256
RUN cd /tmp \
 && curl -fsSLo gh.tgz "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_amd64.tar.gz" \
 && echo "${GH_SHA256}  gh.tgz" | sha256sum -c - \
 && tar -xzf gh.tgz \
 && install -m 0755 "gh_${GH_VERSION}_linux_amd64/bin/gh" /usr/local/bin/gh \
 && rm -r gh.tgz "gh_${GH_VERSION}_linux_amd64" \
 && git config --system credential.https://github.com.helper '!/usr/local/bin/gh auth git-credential' \
 && git config --system push.negotiate true

# Neovim for the review-pane mod, which needs 0.10 or later where bookworm ships 0.7. Its release tarball is
# checked and unpacked into /usr/local like Node's, so nvim finds its runtime at ../share/nvim/runtime from its binary.
ARG NEOVIM_VERSION
ARG NEOVIM_SHA256
RUN cd /tmp \
 && curl -fsSLo nvim.tgz "https://github.com/neovim/neovim/releases/download/v${NEOVIM_VERSION}/nvim-linux-x86_64.tar.gz" \
 && echo "${NEOVIM_SHA256}  nvim.tgz" | sha256sum -c - \
 && tar -xzf nvim.tgz -C /usr/local --strip-components=1 --no-same-owner \
 && rm nvim.tgz

# Codex is 429 MB unpacked, so it comes before the two pins that move most, whose bump then takes it from Docker's cache.
# Its two npm tarballs, the wrapper and the Linux binary npm would take as its optional dependency, are checked against
# their pins and unpacked by hand. The wrapper runs the binary from vendor/ beside it, so npm fetches nothing.
ARG CODEX_VERSION
ARG CODEX_SHA256
ARG CODEX_LINUX_X64_SHA256
RUN curl -fsSLo codex.tgz "https://registry.npmjs.org/@openai/codex/-/codex-${CODEX_VERSION}.tgz" \
 && echo "${CODEX_SHA256}  codex.tgz" | sha256sum -c - \
 && mkdir -p /usr/local/lib/node_modules/@openai/codex \
 && tar -xzf codex.tgz -C /usr/local/lib/node_modules/@openai/codex --strip-components=1 --no-same-owner \
 && rm codex.tgz
RUN curl -fsSLo codex-linux.tgz "https://registry.npmjs.org/@openai/codex/-/codex-${CODEX_VERSION}-linux-x64.tgz" \
 && echo "${CODEX_LINUX_X64_SHA256}  codex-linux.tgz" | sha256sum -c - \
 && tar -xzf codex-linux.tgz -C /usr/local/lib/node_modules/@openai/codex --strip-components=1 --no-same-owner package/vendor \
 && ln -s ../lib/node_modules/@openai/codex/bin/codex.js /usr/local/bin/codex \
 && rm codex-linux.tgz
# codex-acp, the ACP server a Codex worker runs. --omit=optional leaves out the Codex binary its own @openai/codex
# would take, 429 MB, since the worker's CODEX_PATH runs the Codex above (src/protocol/harnesses.ts). npm ignores
# --omit with --global, so it goes into a folder of its own, and only codex-acp is linked onto PATH.
ARG CODEX_ACP_VERSION
RUN npm install --prefix /opt/nexus/codex-acp --omit=optional "@agentclientprotocol/codex-acp@${CODEX_ACP_VERSION}" \
 && ln -s /opt/nexus/codex-acp/node_modules/@agentclientprotocol/codex-acp/dist/index.js /usr/local/bin/codex-acp \
 && npm cache clean --force

# Go toolchain (go, gofmt) from its official release tarball, checked like Node. Symlinks in /usr/local/bin keep go
# and gofmt on every default PATH as well as gondolin.json's PATH.
ARG GO_VERSION
ARG GO_SHA256
RUN cd /tmp \
 && curl -fsSLO "https://go.dev/dl/go${GO_VERSION}.linux-amd64.tar.gz" \
 && echo "${GO_SHA256}  go${GO_VERSION}.linux-amd64.tar.gz" | sha256sum -c - \
 && tar -xzf "go${GO_VERSION}.linux-amd64.tar.gz" -C /usr/local --no-same-owner \
 && ln -sf /usr/local/go/bin/go /usr/local/bin/go \
 && ln -sf /usr/local/go/bin/gofmt /usr/local/bin/gofmt \
 && rm "go${GO_VERSION}.linux-amd64.tar.gz"

# Task runner (go-task) from its release tarball, checked like gh.
ARG TASK_VERSION
ARG TASK_SHA256
RUN cd /tmp \
 && curl -fsSLo task.tgz "https://github.com/go-task/task/releases/download/v${TASK_VERSION}/task_linux_amd64.tar.gz" \
 && echo "${TASK_SHA256}  task.tgz" | sha256sum -c - \
 && tar -xzf task.tgz task \
 && install -m 0755 task /usr/local/bin/task \
 && rm task.tgz task

# Helper to start the image's dockerd on demand inside a pylon VM (loads the Alpine .ko.gz modules and starts
# dockerd --iptables=false, waiting until `docker info` succeeds). Nothing runs it unless a project or agent asks.
RUN printf '%s\n' \
  '#!/bin/sh' \
  'set -eu' \
  'if docker info >/dev/null 2>&1; then exit 0; fi' \
  'scratch=$(mktemp -d)' \
  'trap '\''rm -rf "$scratch"'\'' EXIT' \
  'for module in overlay bridge veth; do' \
  '  for path in $(modprobe --show-depends "$module" | awk '\''$1 == "insmod" { print $2 }'\''); do' \
  '    name=$(basename "$path" .ko.gz | tr - _)' \
  '    if [ -d "/sys/module/$name" ]; then continue; fi' \
  '    zcat "$path" > "$scratch/$name.ko"' \
  '    sudo insmod "$scratch/$name.ko"' \
  '  done' \
  'done' \
  '[ -e /sys/fs/cgroup/cgroup.controllers ] || sudo mount -t cgroup2 none /sys/fs/cgroup' \
  'log="${NEXUS_DOCKERD_LOG:-/tmp/nexus-dockerd.log}"' \
  'grp="$(id -gn)"' \
  'sudo sh -c "nohup dockerd --group '\''$grp'\'' --iptables=false --init-path /usr/bin/tini-static >'\''$log'\'' 2>&1 </dev/null &"' \
  'i=0' \
  'until docker info >/dev/null 2>&1; do' \
  '  [ "$i" -lt 30 ] || { tail -20 "$log" >&2; echo "dockerd did not answer within 60 s. Its log is $log." >&2; exit 1; }' \
  '  sleep 2' \
  '  i=$((i + 1))' \
  'done' \
  > /usr/local/bin/nexus-dockerd \
 && chmod 0755 /usr/local/bin/nexus-dockerd

# pnpm before Claude Code and pi so bumps of either reuse this layer.
ARG PNPM_VERSION
RUN npm install --global "pnpm@${PNPM_VERSION}" \
 && npm cache clean --force

# Every harness definition's npm and archive install (src/protocol/harnesses.ts), which loadImageRecipe renders into
# harness-install.sh with the pins. Claude Code and pi are the pins that move most, so they come after the downloads
# above, which a bump of either then takes from Docker's cache.
COPY harness-install.sh /tmp/harness-install.sh
RUN sh /tmp/harness-install.sh \
 && rm /tmp/harness-install.sh \
 && npm cache clean --force

# COPY keeps each file's mode, which the recipe carries from git.
COPY nexus /usr/local/bin/nexus
COPY nexus-claude-hook /usr/local/bin/nexus-claude-hook
COPY nexus-claude-hook.mjs /usr/local/bin/nexus-claude-hook.mjs
COPY nexus-ask.ts /usr/local/bin/nexus-ask.ts
COPY nexus-contract.ts /usr/local/bin/nexus-contract.ts
COPY nexus-heartbeat.ts /usr/local/bin/nexus-heartbeat.ts
COPY nexus-outbox.ts /usr/local/bin/nexus-outbox.ts
COPY nexus-turn.ts /usr/local/bin/nexus-turn.ts
COPY nexus-acp-bridge.mjs /usr/local/bin/nexus-acp-bridge.mjs
COPY nexus-pi-acp.mjs /usr/local/bin/nexus-pi-acp.mjs
COPY nexus-kvm /usr/local/libexec/nexus/nexus-kvm
COPY checkout-files.py /usr/local/lib/nexus/checkout-files.py
# Root's, so that Claude Code running as user cannot edit it. It keeps every model Claude Code selects, for the
# main session, subagents, skills and hooks, to Opus, Sonnet and Haiku, never Fable.
COPY claude-managed-settings.json /etc/claude-code/managed-settings.json
# The common dotfiles layer as a git repository, which the boot path clones into ~/.nexus/dotfiles and then
# updates by fetch. It is owned by user because git refuses to clone a local repository another user owns.
# The recipe carries files, not git objects, so its one commit names the upstream commit instead of being it,
# with a fixed author and date so that the same files give the same commit.
ARG DOTFILES_COMMIT
COPY --chown=user:user dotfiles/ /opt/nexus/dotfiles/

USER user
WORKDIR /home/user
RUN cd /opt/nexus/dotfiles \
 && git init -q -b main \
 && git add -A \
 && GIT_AUTHOR_DATE=2000-01-01T00:00:00Z GIT_COMMITTER_DATE=2000-01-01T00:00:00Z \
    git -c user.name=nexus -c user.email=nexus@pylon commit -q -m "dotfiles common layer at ${DOTFILES_COMMIT}"
# This Mac's Claude Code plugins, skills, pi packages and pi extensions, which src/image/agent-setup.ts captured into
# agent-setup/manifest.json. The installer fetches and installs what the manifest pins, then merges Nexus's
# Claude hooks into the settings.json that the plugin installs wrote. It fails the build on any difference from
# the manifest. It writes into pi's and Claude Code's config directories before either has run and made them.
COPY --chown=user:user agent-setup/ /opt/nexus/agent-setup/
RUN mkdir -p /home/user/.pi/agent/extensions /home/user/.claude /home/user/.agents/skills \
 && node /opt/nexus/agent-setup/install.ts \
 && npm cache clean --force
# The overlay writes ~/.nexus/PYLON.md on every spawn. Claude Code imports it, and pi, which has no import, reads
# it through the link. A dotfiles layer that installs either file must keep this.
RUN printf '@~/.nexus/PYLON.md\n' > /home/user/.claude/CLAUDE.md \
 && ln -s /home/user/.nexus/PYLON.md /home/user/.pi/agent/AGENTS.md
# Without `notes = false`, Herdr Core types notes to parent agents and <hc> tags into messages on its own.
RUN mkdir -p /home/user/.config/herdr-core \
 && printf 'notes = false\n' > /home/user/.config/herdr-core/config.toml
