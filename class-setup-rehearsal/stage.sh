#!/bin/sh
# Run by the agents on the iMac, without sudo: put everything setup.sh needs in one folder.
#   sh stage.sh <folder holding tailscaled and tailscale built for this Mac> [--new-key]
# With --new-key the pasted line runs setup and then replaces the admin key.
set -eu
here=$(cd "$(dirname "$0")" && pwd); ts=$1
out=/Users/Shared/class-setup
NODE_VERSION=v24.24.0
mkdir -p "$out/bin"
for f in setup.sh class.conf unlock.sh run-server.sh backup.sh restore-check.sh update.sh pages.sh tailscaled.sh release.pub; do cp "$here/$f" "$out/$f"; done
# The two Tailscale programs are our own build of tailscale.com@v1.98.5 (Go 1.26.3, CGO_ENABLED=0, darwin/arm64).
# Only those exact files are accepted on an Apple-silicon Mac.
if [ "$(uname -m)" = arm64 ]; then
  printf '%s  %s\n' cdcc433413e2f943fe22483882fadc7d1c485e5b7c4c41d095f0087037c9940e "$ts/tailscaled" \
    8ac8a4e611b9ec14e61c8d50f7a164f72e48f3043436886e927af7b21721ccff "$ts/tailscale" | shasum -a 256 -c - >/dev/null ||
    { echo "these are not the Tailscale programs we built" >&2; exit 1; }
fi
cp "$ts/tailscaled" "$ts/tailscale" "$out/bin/"
case $(uname -m) in arm64) arch=arm64 ;; *) arch=x64 ;; esac
n=node-$NODE_VERSION-darwin-$arch.tar.gz
curl -fsSLo "$out/node.tar.gz" "https://nodejs.org/dist/$NODE_VERSION/$n"
want=$(curl -fsS "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt" | awk -v n="$n" '$2==n{print $1}')
[ -n "$want" ] && [ "$(shasum -a 256 "$out/node.tar.gz" | awk '{print $1}')" = "$want" ] || { echo "Node download does not match its checksum" >&2; rm -f "$out/node.tar.gz"; exit 1; }
cd "$out"
shasum -a 256 class.conf unlock.sh run-server.sh backup.sh restore-check.sh update.sh pages.sh tailscaled.sh release.pub bin/tailscaled bin/tailscale node.tar.gz > SHA256SUMS
sums=$(shasum -a 256 SHA256SUMS | awk '{print $1}')
sed "s/^SUMS=__SUMS__\$/SUMS=$sums/" "$here/setup.sh" > setup.sh
echo "staged in $out"
run='sh ./setup.sh'; [ "${2:-}" != --new-key ] || run='sh ./setup.sh && sh ./setup.sh --new-key'
echo "The line to paste (it copies the files where only root can touch them, checks, then runs):"
printf "sudo sh -c 'd=\$(mktemp -d /var/root/class.XXXXXX) && cp -R %s/. \"\$d\" && cd \"\$d\" && { [ -z \"\$(find . -type l)\" ] || { echo STOPPED: a link among the setup files; false; }; } && echo \"%s  setup.sh\" | shasum -a 256 -c - && %s; r=\$?; rm -rf \"\$d\"; exit \$r'\n" "$out" "$(shasum -a 256 setup.sh | awk '{print $1}')" "$run" | tee "$out/paste-line.txt"
