#!/bin/sh
# Run by the agents on the iMac, without sudo: put everything setup.sh needs in one folder.
#   sh stage.sh <folder holding tailscaled and tailscale built for this Mac>
set -eu
here=$(cd "$(dirname "$0")" && pwd); ts=$1
out=/Users/Shared/class-setup
NODE_VERSION=v24.24.0
mkdir -p "$out/bin"
for f in setup.sh class.conf unlock.sh run-server.sh backup.sh restore-check.sh update.sh tailscaled.sh; do cp "$here/$f" "$out/$f"; done
cp "$ts/tailscaled" "$ts/tailscale" "$out/bin/"
case $(uname -m) in arm64) arch=arm64 ;; *) arch=x64 ;; esac
n=node-$NODE_VERSION-darwin-$arch.tar.gz
curl -fsSLo "$out/node.tar.gz" "https://nodejs.org/dist/$NODE_VERSION/$n"
want=$(curl -fsS "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt" | awk -v n="$n" '$2==n{print $1}')
[ -n "$want" ] && [ "$(shasum -a 256 "$out/node.tar.gz" | awk '{print $1}')" = "$want" ] || { echo "Node download does not match its checksum" >&2; rm -f "$out/node.tar.gz"; exit 1; }
cd "$out"
shasum -a 256 class.conf unlock.sh run-server.sh backup.sh restore-check.sh update.sh tailscaled.sh bin/tailscaled bin/tailscale node.tar.gz > SHA256SUMS
sums=$(shasum -a 256 SHA256SUMS | awk '{print $1}')
sed "s/^SUMS=__SUMS__\$/SUMS=$sums/" "$here/setup.sh" > setup.sh
echo "staged in $out"
echo "The line to paste (it copies the files where only root can touch them, checks, then runs):"
printf "sudo sh -c 'd=\$(mktemp -d /var/root/class.XXXXXX) && cp -R %s/. \"\$d\" && cd \"\$d\" && echo \"%s  setup.sh\" | shasum -a 256 -c - && sh ./setup.sh; rm -rf \"\$d\"'\n" "$out" "$(shasum -a 256 setup.sh | awk '{print $1}')" | tee "$out/paste-line.txt"
