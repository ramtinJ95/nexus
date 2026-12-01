#!/usr/bin/env bash
# Installs or upgrades the Nexus control plane on this machine from the checkout this script is in. deploy/install.sh
# runs it after writing /etc/nexus/control.json, and the deployer runs it with NEXUS_PREPARE=1 from each release it
# installs, by this name. Once the control plane runs a release, it installs nothing and only starts that release on
# the config, unless --upgrade. An install refuses a registry newer than this checkout's
# migrations.
#
# Safe to rerun. The release becomes /opt/nexus/releases/<content hash> (see deploy/release.sh), and
# /opt/nexus/control-current points at the newest, apart from the probe's /opt/nexus/current.
#
# The control plane restarts only when its release, unit file or config differs from what it was last started with
# (/opt/nexus/control-active-release). It refuses to start before its harness is signed in, so until then the unit
# is installed and enabled but left stopped.
set -euo pipefail

repo="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=deploy/release.sh
. "$repo/deploy/release.sh"
[ "$(id -u)" = 0 ] || fail "run as root: sudo deploy/install.sh"

if [ "${NEXUS_PREPARE:-0}" = 1 ]; then prepare_control "$repo"; exit 0; fi
take_deployer_lock
if ! keeps_release "$prefix/control-current" "$repo" "${1:-}"; then
  check_registry "$repo"
  prepare_control "$repo"
  link_release "$prefix/control-current"
fi

ensure_probe_key_perms "$etc/control-probe-key" nexus-control
control_configs=("$etc/control.json")
[ -f "$etc/control-probe-key" ] && control_configs+=("$etc/control-probe-key")
# A credentials file that is not JSON also leaves the unit stopped, and says why on stderr.
if PATH=$service_path node "$repo/src/deploy/setup.ts" signed-in "$etc/control.json"; then
  start_unit nexus-control.service "$prefix/control-active-release" "${control_configs[@]}"
else
  echo "nexus-control.service is installed and waits for the harness's ChatGPT login"
fi
