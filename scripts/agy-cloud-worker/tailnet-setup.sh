#!/usr/bin/env bash
# Start the AGY workspace's private outbound proxy using its project environment.
set +x
set -euo pipefail
umask 077

unset auth_key
auth_key=${TS_AUTHKEY:-}
unset TS_AUTHKEY
state_dir="${XDG_STATE_HOME:-$HOME/.local/state}/tlda-agy"
socket="$state_dir/tailscaled.sock"
proxy=127.0.0.1:1055
version=1.106.6
bin="$state_dir/tailscale-$version"

fail() {
  printf 'AGY Tailscale at %s: %s\n' "$(date -u +%FT%TZ)" "$1" >&2
  exit 1
}

[[ $# == 0 || ($# == 1 && $1 == --install-only) ]] || fail 'expected no argument or --install-only'
[[ $(uname -s):$(uname -m) == Linux:x86_64 ]] || fail 'the saved setup requires a Linux x86_64 workspace'
mkdir -p -- "$state_dir"
exec 9>"$state_dir/tailnet.lock"
flock -w 90 9 || fail 'the workspace startup lock stayed busy for 90 seconds'

if [[ ! -x $bin/tailscale || ! -x $bin/tailscaled ]]; then
  work=$(mktemp -d "$state_dir/.download.XXXXXX")
  trap 'rm -rf -- "$work"' EXIT
  archive="tailscale_${version}_amd64"
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    --connect-timeout 20 --max-time 120 --output "$work/$archive.tgz" \
    "https://pkgs.tailscale.com/stable/$archive.tgz"
  printf '%s  %s\n' c5913f5e0ffe507759df6bdc318c6668b808dd798dd48ccdb085403c3b702eb7 "$work/$archive.tgz" |
    sha256sum --check --status || fail "the Tailscale $version archive failed its pinned SHA-256 check"
  tar -xzf "$work/$archive.tgz" -C "$work" "$archive/tailscale" "$archive/tailscaled"
  install -d -m 700 "$bin"
  install -m 700 "$work/$archive/tailscale" "$work/$archive/tailscaled" "$bin"
fi

if [[ ${1:-} == --install-only ]]; then exit 0; fi

get_status() { "$bin/tailscale" --socket="$socket" status --json 2>/dev/null; }
running() { grep -Eq '^  "BackendState": "Running",?$' <<< "$1"; }

if ! status=$(get_status); then
  nohup setsid "$bin/tailscaled" --tun=userspace-networking --socket="$socket" \
    --state="$state_dir/tailscaled.state" --socks5-server="$proxy" --outbound-http-proxy-listen="$proxy" \
    </dev/null >/dev/null 2>&1 9>&- &
  for ((attempt = 0; attempt < 30; attempt++)); do
    if status=$(get_status); then break; fi
    sleep 0.5
  done
  [[ -n $status ]] || fail 'the userspace daemon did not answer its private socket within 15 seconds'
fi

if ! running "$status"; then
  [[ -n $auth_key ]] || fail 'the project Environment did not supply TS_AUTHKEY for enrollment'
  # Keep the protected value off the command line and discard auth output.
  code=0
  printf '%s\n' "$auth_key" | "$bin/tailscale" --socket="$socket" up --auth-key=file:/dev/stdin \
    --accept-dns=false --accept-routes=false --shields-up --timeout=45s >/dev/null 2>&1 || code=$?
  unset auth_key
  (( code == 0 )) || fail "tailscale up exited $code during workspace enrollment"
  status=$(get_status) && running "$status" || fail 'tailscale up returned before the daemon reached Running'
fi
