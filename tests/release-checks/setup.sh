#!/usr/bin/env bash
# Puts everything the release checks need into one folder on the check machine:
# Node, the message broker, the two browsers, and the system libraries WebKit
# wants that the machine lacks. Needs no root. Everything stays inside $ROOT,
# so deleting that folder removes it, and running this again rebuilds it.
set -euo pipefail
ROOT="${1:?usage: setup.sh <folder>}"
NODE_VERSION=26.3.1
NATS_VERSION=2.15.2
PNPM_VERSION=10
LIVEKIT_VERSION=1.14.1
PLAYWRIGHT_VERSION=1.62.0
# Debian packages holding the libraries WebKit reports missing on Ubuntu 24.04.
WEBKIT_PACKAGES="libaom3 libavif16 libdav1d7 libdrm2 libgav1-1 libglib2.0-0t64
  libgstreamer-plugins-bad1.0-0 libnice10 librav1e0 libsharpyuv0 libsvtav1enc1d1
  libva2 libva-drm2 libvulkan1 libwayland-client0 libxcb1 libxkbcommon0
  libxkbcommon-x11-0 libyuv0"

mkdir -p "$ROOT"; chmod 700 "$ROOT"; cd "$ROOT"
mkdir -p tools home tmp
export HOME="$ROOT/home" TMPDIR="$ROOT/tmp" PLAYWRIGHT_BROWSERS_PATH="$ROOT/tools/browsers"

node_dir="node-v$NODE_VERSION-linux-x64"
if [ ! -x "tools/$node_dir/bin/node" ]; then
  curl -fsSL -o "tmp/$node_dir.tar.xz" "https://nodejs.org/dist/v$NODE_VERSION/$node_dir.tar.xz"
  curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" | grep " $node_dir.tar.xz\$" | (cd tmp && sha256sum -c - >/dev/null)
  tar xJf "tmp/$node_dir.tar.xz" -C tools && rm "tmp/$node_dir.tar.xz"
fi
ln -sfn "$node_dir" tools/node
export PATH="$ROOT/tools/node/bin:$ROOT/tools/bin:$PATH"
[ -x tools/node/bin/pnpm ] || npm install -g "pnpm@$PNPM_VERSION" >/dev/null

nats_dir="nats-server-v$NATS_VERSION-linux-amd64"
if [ ! -x tools/bin/nats-server ]; then
  base="https://github.com/nats-io/nats-server/releases/download/v$NATS_VERSION"
  curl -fsSL -o "tmp/$nats_dir.tar.gz" "$base/$nats_dir.tar.gz"
  curl -fsSL "$base/SHA256SUMS" | grep " $nats_dir.tar.gz\$" | (cd tmp && sha256sum -c - >/dev/null)
  mkdir -p tools/bin && tar xzf "tmp/$nats_dir.tar.gz" -C tmp
  mv "tmp/$nats_dir/nats-server" tools/bin/ && rm -rf "tmp/$nats_dir" "tmp/$nats_dir.tar.gz"
fi

livekit_file="livekit_${LIVEKIT_VERSION}_linux_amd64.tar.gz"
if [ ! -x tools/bin/livekit-server ]; then
  base="https://github.com/livekit/livekit/releases/download/v$LIVEKIT_VERSION"
  mkdir -p tmp/livekit
  curl -fsSL -o "tmp/$livekit_file" "$base/$livekit_file"
  curl -fsSL "$base/checksums.txt" | grep " $livekit_file\$" | (cd tmp && sha256sum -c - >/dev/null)
  tar xzf "tmp/$livekit_file" -C tmp/livekit
  mv tmp/livekit/livekit-server tools/bin/ && rm -rf "tmp/$livekit_file" tmp/livekit
fi

if [ ! -e "tools/browsers/.ready-$PLAYWRIGHT_VERSION" ]; then
  mkdir -p tools/playwright && cd tools/playwright
  [ -f package.json ] || echo '{"private":true,"type":"module"}' > package.json
  npm install --no-audit --no-fund "playwright@$PLAYWRIGHT_VERSION" >/dev/null
  npx playwright install chromium webkit >/dev/null
  cd "$ROOT" && touch "tools/browsers/.ready-$PLAYWRIGHT_VERSION"
fi

if [ ! -e tools/libs/.ready ]; then
  rm -rf tmp/debs tools/libs; mkdir -p tmp/debs tools/libs
  # shellcheck disable=SC2086
  (cd tmp/debs && apt-get download $WEBKIT_PACKAGES >/dev/null)
  for deb in tmp/debs/*.deb; do dpkg-deb -x "$deb" tools/libs; done
  rm -rf tmp/debs
  # WebKit's own launcher looks only in its bundled folder, so link them there.
  for bundled in tools/browsers/webkit-*/minibrowser-*/sys/lib; do
    for lib in "$ROOT"/tools/libs/usr/lib/x86_64-linux-gnu/lib*.so.*; do
      [ -e "$bundled/$(basename "$lib")" ] || ln -s "$lib" "$bundled/"
    done
  done
  touch tools/libs/.ready
fi
# What linking and building a paper needs that the machine lacks.
if [ ! -e tools/paper/.ready ]; then
  rm -rf tmp/debs tools/paper; mkdir -p tmp/debs tools/paper
  (cd tmp/debs && apt-get download latexmk git-filter-repo preview-latex-style >/dev/null)
  for deb in tmp/debs/*.deb; do dpkg-deb -x "$deb" tools/paper; done
  rm -rf tmp/debs
  paper="$ROOT/tools/paper/usr"
  printf '#!/bin/sh\nPYTHONPATH="%s" exec python3 -m git_filter_repo "$@"\n' "$paper/lib/python3/dist-packages" > tools/bin/git-filter-repo
  printf '#!/bin/sh\nexec "%s" "$@"\n' "$paper/bin/latexmk" > tools/bin/latexmk
  chmod +x tools/bin/git-filter-repo tools/bin/latexmk
  touch tools/paper/.ready
fi

echo "tools ready in $ROOT: node $(node --version), $(nats-server --version), playwright $PLAYWRIGHT_VERSION"
