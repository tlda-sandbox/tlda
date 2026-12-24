#!/usr/bin/env bash
# Install the baseline Lean/Lake for cloud shells. Elan still selects project pins.
set -euo pipefail

toolchain=leanprover/lean4:v4.36.0
export ELAN_HOME="${ELAN_HOME:-$HOME/.elan}"
elan="$ELAN_HOME/bin/elan"

if [[ ${1:-} != --check && ! -x $elan ]]; then
  installer=$(mktemp)
  trap 'rm -f -- "$installer"' EXIT
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    --connect-timeout 20 --max-time 120 --output "$installer" https://elan.lean-lang.org/elan-init.sh
  sh "$installer" -y --default-toolchain none --no-modify-path
fi

if [[ ${1:-} != --check ]]; then
  "$elan" toolchain install "$toolchain"
  "$elan" default "$toolchain"
fi

# Elan's explicit run uses the installed pin unless given --install.
"$elan" run "$toolchain" lean --version
"$elan" run "$toolchain" lake --version

if [[ ${1:-} != --check ]]; then
  scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
  cache_tools="$ELAN_HOME/tlda"
  cache_python="$cache_tools/venv/bin/python3"
  python3 -m venv "$cache_tools/venv"
  "$cache_python" -m pip --disable-pip-version-check --no-cache-dir install \
    'boto3==1.34.46' 'botocore==1.34.46'
  "$cache_python" -c 'import boto3, botocore'
  mkdir -p "$cache_tools/bin"
  (
    wrapper=$(mktemp "$cache_tools/bin/lake.XXXXXX")
    trap 'rm -f -- "$wrapper"' EXIT
    printf '#!/bin/bash\nexport ELAN_HOME=%q TLDA_REAL_LAKE=%q TLDA_LEAN_CACHE_REQUIRED=1\nexec %q %q "$@"\n' \
      "$ELAN_HOME" "$ELAN_HOME/bin/lake" "$cache_python" "$scripts/lean-cache.py" > "$wrapper"
    chmod 0755 "$wrapper"
    mv -f -- "$wrapper" "$cache_tools/bin/lake"
  )
fi
