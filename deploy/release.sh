# shellcheck shell=bash
# Shared by deploy/install.sh and the role installers it runs, deploy/install-control.sh and deploy/install-probe.sh,
# which source it as root.
#
# Each distinct source tree becomes /opt/nexus/releases/<content hash>, root-owned. A release is never changed
# in place, and nothing here removes one, because a pylon controller keeps running the release it started from
# after the probe moves on. The deployer removes one only once the person agrees and nothing runs it
# (src/deploy/release-cleanup.ts). Each service has its own link to the release it runs, so installing one never
# moves the other.

prefix=/opt/nexus
etc=/etc/nexus
unit_dir=/etc/systemd/system
service_path=/usr/local/bin:/usr/bin
# How long start_unit waits for a unit to answer its health check, as the deployer's healthTimeoutMs does.
health_timeout_ms=60000

fail() { echo "$(basename "$0" .sh): $*" >&2; exit 1; }

node_major() {
  PATH=$service_path node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo none
}

# The commit the checkout at $1 holds, or nothing when its tree has changes, since a release cut from it is then named
# only by its content.
checkout_commit() {
  [ -z "$(git -C "$1" status --porcelain 2>/dev/null)" ] || return 0
  git -C "$1" rev-parse HEAD 2>/dev/null || true
}

# Keeps the release the link $1 runs and points $release at it, and names the commit the checkout at $2 holds, unless
# there is no release yet or $3 is --upgrade. A rerun then only configures, even from a checkout at the running commit,
# whose release the deployer named by that commit and the checkout would name by its content. Callers hold the
# deployer's lock, so the link cannot move after this reads it.
keeps_release() {
  local link=$1 target running checkout
  [ "${3:-}" != --upgrade ] || return 1
  target=$(readlink "$link") || return 1
  running=$(tr -d '[:space:]' < "$link/release-commit" 2>/dev/null || true)
  checkout=$(checkout_commit "$2")
  release=$(basename "$target")
  echo "$(basename "$link") runs ${running:-release $release, which records no commit}, and this checkout holds ${checkout:-uncommitted changes or no commit git can read}. This run changes the config and keeps that release. nexus deploy installs another, or --upgrade installs this checkout's"
}

# Installs the checkout at $1 as a release, unless an identical one exists, and sets $release to its hash.
install_release() {
  local repo=$1
  # Callers run this without errexit, so every step up to the publish checks its own failure, and pipefail, kept
  # to this function, makes a pipeline fail when any part of it does. A failure exits, and the EXIT trap removes
  # the staging directory, which leaves no release directory for a retry to take as installed.
  local -
  set -o pipefail
  install -d -o root -g root -m 0755 "$prefix" "$prefix/releases" || fail "could not make $prefix/releases"
  # A staging directory left by an interrupted run holds nothing a later run needs.
  rm -rf "$prefix"/releases/.staging.* || fail "could not remove old staging directories"
  staging=$(mktemp -d "$prefix/releases/.staging.XXXXXX") || fail "could not make a staging directory"
  trap 'rm -rf "$staging"' EXIT
  # src/release.test.ts fails when src imports a file outside this list. images/pylon goes whole, and loadImageRecipe reads the recipe files src/image/recipe.ts names in it.
  tar -C "$repo" -cf - package.json package-lock.json tsconfig.json src deploy images/pylon | tar -C "$staging" --no-same-owner -xf - \
    || fail "could not copy $repo into the release"
  release=$(cd "$staging" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -c1-12) || fail "could not hash the release"
  if [ -n "${NEXUS_COMMIT:-}" ]; then
    [[ "$NEXUS_COMMIT" =~ ^[0-9a-f]{40}$ ]] || fail "NEXUS_COMMIT must be a full commit"
    release=$NEXUS_COMMIT
  fi
  if [ -d "$prefix/releases/$release" ]; then
    echo "release $release is already installed"
  else
    # The dashboard's client is bundled from its sources and their dev dependencies, which go once it is built.
    (cd "$staging" && PATH=$service_path npm ci --no-audit --no-fund) || fail "npm ci failed for release $release"
    (cd "$staging" && PATH=$service_path npm run build) || fail "the dashboard build failed for release $release"
    (cd "$staging" && PATH=$service_path npm prune --omit=dev --no-audit --no-fund) || fail "npm prune failed for release $release"
    printf '%s\n' "${NEXUS_COMMIT:-$(checkout_commit "$repo")}" > "$staging/release-commit" || fail "could not record the release's commit"
    chown -R root:root "$staging" && chmod -R u+rwX,go+rX,go-w "$staging" || fail "could not make release $release root-owned"
    mv "$staging" "$prefix/releases/$release" || fail "could not publish release $release"
    echo "installed release $release"
  fi
}

# Points the link $1 (such as /opt/nexus/current) at $release, atomically.
link_release() {
  local link=$1
  if [ "$(readlink "$link" || true)" != "releases/$release" ]; then
    ln -sfn "releases/$release" "$link.new"
    mv -T "$link.new" "$link"
  fi
}

# Holds the deployer's lock on fd 9 until the script exits. The deployer's supervisor and every installer take it, so
# no two of them change releases at once.
take_deployer_lock() {
  install -d -o root -g root -m 0700 "$prefix/deployer"
  exec 9>"$prefix/deployer/lock"
  flock -x 9
}

# Fails the upgrade on a control-plane.json the deployer would refuse on every poll.
check_control_plane() { PATH=$service_path node "$1/src/deploy/control-plane.ts" check "$etc"; }

# Fails a manual install, before it changes the release, when the registry is newer than the migrations of the
# checkout at $1, whose control plane would refuse to start on it. The deployer makes the same check itself.
check_registry() { PATH=$service_path node "$1/src/deploy/setup.ts" registry "$etc/control.json"; }

# Sets root:<group> mode 0640 on a regular probe-key file when present, refusing symlinks.
ensure_probe_key_perms() {
  local file=$1 group=$2
  if [ -L "$file" ]; then fail "$file is a symlink. Refusing to touch it as root"; fi
  if [ -f "$file" ]; then
    chown "root:$group" "$file"
    chmod 0640 "$file"
  fi
}

# The control plane's upgrade steps from the checkout at $1, which neither switch its link nor start it. The deployer
# runs them alone, as `NEXUS_PREPARE=1 install-control.sh`.
prepare_control() {
  make_state nexus-control /var/lib/nexus-control
  install -d -o root -g root -m 0755 "$etc"
  ensure_probe_key_perms "$etc/control-probe-key" nexus-control
  check_control_plane "$1"
  install_release "$1"
  install_unit "$1/deploy/nexus-control.service" nexus-control.service
  # systemd 259 builds the backup unit's sandbox before the unit's own mkdir runs, and the sandbox refuses a folder
  # that is not there. Fedora has no /var/backups, so the unit failed there until the folder was made here.
  install -d -o root -g root -m 0700 /var/backups/nexus
  install_unit "$1/deploy/nexus-backup.service" nexus-backup.service
  install_unit "$1/deploy/nexus-backup.timer" nexus-backup.timer
}

# The probe's upgrade steps from the checkout at $1, which neither switch its link nor start it. The deployer runs them
# alone, as `NEXUS_PREPARE=1 install-probe.sh`.
prepare_probe() {
  make_state nexus /var/lib/nexus pylons artifacts
  usermod --append --groups kvm nexus
  # Previews are `tailscale serve` entries, which only root and the operator may change. tailscaled has one
  # operator, so this replaces any other user's operator rights.
  tailscale set --operator=nexus
  install -d -o root -g root -m 0755 "$etc"
  ensure_probe_key_perms "$etc/probe-key" nexus
  check_control_plane "$1"
  install_release "$1"
  [ -e "$etc/secrets.env" ] || install -o root -g nexus -m 0640 "$1/deploy/secrets.example.env" "$etc/secrets.env"
  install_unit "$1/deploy/nexus-probe.service" nexus-probe.service
}

install_unit() {
  local source=$1 unit=$unit_dir/$2
  if ! cmp -s "$source" "$unit"; then
    install -o root -g root -m 0644 "$source" "$unit"
    systemctl daemon-reload
  fi
  systemctl enable "$2"
}

# Starts the unit $1, restarting it when $release, its unit file or one of its config files, $3 onwards, differs from
# what the file $2 says it was last started with, then waits until the unit answers /v1/health on the listen address of
# $3 with $release's commit, as the deployer does. The file is written only once the unit is healthy, so a run that died
# between the link swap and the restart leaves it stale, and the next run still restarts. The checkout's setup.ts does
# the check, since a kept release may predate it.
start_unit() {
  local unit=$1 active_file=$2 config active
  shift 2
  active="$release $(sha256sum < "$unit_dir/$unit" | cut -c1-12)"
  for config in "$@"; do active+=" $(sha256sum < "$config" | cut -c1-12)"; done
  if [ "$(cat "$active_file" 2>/dev/null || true)" != "$active" ]; then
    systemctl restart "$unit"
  else
    systemctl start "$unit"
  fi
  if ! PATH=$service_path node "$repo/src/deploy/setup.ts" healthy "$unit" "$1" "$prefix/releases/$release" "$health_timeout_ms"; then
    journalctl -u "$unit" -n 20 --no-pager
    fail "$unit is not healthy"
  fi
  printf '%s\n' "$active" > "$active_file.new"
  mv -T "$active_file.new" "$active_file"
  echo "$unit is running release $release"
}

# Makes the system user $1 with home $2, the service's state directory. Everything under it belongs to the
# user, who can swap any entry in it for a symlink, so root touches only the directory itself, which sits in
# root-owned /var/lib. Any subdirectories, $3 onwards, are made as the user.
make_state() {
  local user=$1 state=$2 dir
  shift 2
  if ! id "$user" >/dev/null 2>&1; then
    useradd --system --user-group --home-dir "$state" --no-create-home --shell "$(command -v nologin)" "$user"
  fi
  for dir in "$state" "${@/#/$state/}"; do
    if [ -L "$dir" ] || { [ -e "$dir" ] && [ ! -d "$dir" ]; }; then fail "$dir is a symlink or not a directory. Refusing to touch it as root"; fi
  done
  [ -d "$state" ] || mkdir -m 0700 "$state"
  chown -h "$user:$user" "$state"
  chmod 0700 "$state"
  if [ $# -gt 0 ]; then
    runuser -u "$user" -- mkdir -p -m 0700 "${@/#/$state/}"
    runuser -u "$user" -- chmod 0700 "${@/#/$state/}"
  fi
}
