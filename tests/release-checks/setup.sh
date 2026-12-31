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
# What else Playwright lists for WebKit on a bare machine, such as a Claude cloud
# box: more libraries, its sound plugins, and what it opens https pages with.
WEBKIT_PACKAGES="$WEBKIT_PACKAGES
  dictionaries-common emacsen-common glib-networking glib-networking-common
  glib-networking-services gsettings-desktop-schemas gstreamer1.0-libav
  gstreamer1.0-plugins-bad gstreamer1.0-plugins-base gstreamer1.0-plugins-good
  hunspell-en-us libaa1 libaspell15 libavtp0 libcdparanoia0 libdca0
  libdirectfb-1.7-7t64 libdv4t64 libdvdnav4 libdvdread8t64 libenchant-2-2
  libevdev2 libevent-2.1-7t64 libfaad2 libfluidsynth3 libfreeaptx0
  libgraphene-1.0-0 libgssdp-1.6-0 libgstreamer-gl1.0-0
  libgstreamer-plugins-good1.0-0 libgtk-4-1 libgtk-4-common libgudev-1.0-0
  libgupnp-1.6-0 libgupnp-igd-1.6-0 libinstpatch-1.0-2 libjson-glib-1.0-0
  libjson-glib-1.0-common liblc3-1 libldacbt-enc2 liblrdf0 libltc11
  libmanette-0.2-0 libmfx1 libmjpegutils-2.1-0t64 libmodplug1 libmpcdec6
  libmpeg2encpp-2.1-0t64 libmplex2-2.1-0t64 libneon27t64 libopenh264-7
  libopenni2-0 libpipewire-0.3-0t64 libproxy1v5 libqrencode4 libsbc1
  libsecret-1-0 libsecret-common libshout3 libsoundtouch1 libsoup-3.0-0
  libsoup-3.0-common libspa-0.2-modules libspandsp2t64 libsrtp2-1 libtag1v5
  libtag1v5-vanilla libv4l-0t64 libv4lconvert0t64 libvisual-0.4-0
  libvo-aacenc0 libvo-amrwbenc0 libwavpack1 libwayland-server0
  libwebrtc-audio-processing1 libwildmidi2 libxcb-xkb1 libzbar0t64 libzxing3
  session-migration timgm6mb-soundfont"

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
  # A cloud box has its own patched glib, which no server offers; take Ubuntu's.
  case "$(dpkg-query -W -f '${Version}' libglib2.0-0t64 2>/dev/null)" in
    *anthropic*) WEBKIT_PACKAGES="${WEBKIT_PACKAGES/libglib2.0-0t64/libglib2.0-0t64/noble-updates}" ;;
  esac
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
  # Only the https module: the proxy modules beside it stop WebKit loading pages.
  mkdir -p tools/libs/https
  ln -sf "$ROOT/tools/libs/usr/lib/x86_64-linux-gnu/gio/modules/libgiognutls.so" tools/libs/https/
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
