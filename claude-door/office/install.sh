#!/bin/sh
# Installs or updates the office end on a Mac. Starts nothing.
#   sudo claude-door/office/install.sh [folder]
# The folder holds what can be prepared beforehand: door.env, box_host_key.pub
# and upstream_token. The two that nobody else should have seen are made or
# asked for here: the key for the line, and the token that edits the address.
set -eu
[ "$(uname)" = Darwin ] && [ "$(id -u)" = 0 ] || { echo "install: run this on a Mac, with sudo" >&2; exit 1; }
[ "$(uname -m)" = arm64 ] || { echo "install: only Apple silicon is supported" >&2; exit 1; }
source=$(cd "$(dirname "$0")/../.." && pwd)
# The one step where code becomes the system's. A checkout is open to whatever
# runs as the everyday user, so it has to come from a reviewed commit, fetched by
# root into a folder of root's own (docs/claude-door.md has the line).
# (GitHub's archives let the group write; that is fine for wheel, which is root.)
at=$source
while [ "$at" != / ]; do
  [ -z "$(find "$at" -maxdepth 0 \( ! -user root -o -perm -002 -o -perm -020 ! -group wheel \))" ] || { echo "install: not from $source: $at can be changed without the administrator password. Use the line in docs/claude-door.md, which fetches a reviewed commit." >&2; exit 1; }
  at=$(dirname "$at")
done
changed=$(find "$source/claude-door" "$source/server/lib/classroom-webauthn.mjs" \( ! -user root -o -perm -002 -o -perm -020 ! -group wheel -o -type l \) | head -1)
[ -z "$changed" ] || { echo "install: not from $source: $changed can be changed without the administrator password" >&2; exit 1; }
. "$source/claude-door/office/settings.sh"
umask 022
NODE=24.24.0 NODE_SHA=a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14
LEGO=4.25.2 LEGO_SHA=a7c349928985906812ac0a31d0751866709c35b8fc5de7ac5570572173e602a7

# One hidden user per part. None can log in, and none belongs to an admin group.
taken() { { dscl . -list /Users UniqueID; dscl . -list /Groups PrimaryGroupID; } | awk '{print $2}' | grep -qx "$1"; }
for part in door line certificate; do
  user=$(user_of $part)
  if ! dscl . -read "/Users/$user" >/dev/null 2>&1; then
    id=400; while taken $id; do id=$((id + 1)); done
    dscl . -create "/Groups/$user" PrimaryGroupID $id
    dscl . -create "/Users/$user" UniqueID $id
    dscl . -create "/Users/$user" PrimaryGroupID $id
    dscl . -create "/Users/$user" UserShell /usr/bin/false
    dscl . -create "/Users/$user" NFSHomeDirectory /var/empty
    dscl . -create "/Users/$user" IsHidden 1
  fi
done

# The programs come from their makers and are checked against the sums above.
# Nothing is taken from Homebrew or the checkout's node_modules, which the
# everyday user can change.
build=$(mktemp -d /private/var/root/claude-door.XXXXXX)
trap 'rm -rf "${build:?}"' EXIT
new=$build/app
mkdir -p "$new/bin" "$new/claude-door/office" "$new/server/lib" "$build/get"
fetch() {
  curl -fsSL "$1" -o "$build/file"
  echo "$2  $build/file" | shasum -a 256 -c - >/dev/null || { echo "install: $1 did not match its checksum" >&2; exit 1; }
  tar -xzf "$build/file" -C "$build/get"
}
fetch "https://nodejs.org/dist/v$NODE/node-v$NODE-darwin-arm64.tar.gz" $NODE_SHA
fetch "https://github.com/go-acme/lego/releases/download/v$LEGO/lego_v${LEGO}_darwin_arm64.tar.gz" $LEGO_SHA
cp "$build/get/node-v$NODE-darwin-arm64/bin/node" "$build/get/lego" "$new/bin/"
cp "$source"/claude-door/*.mjs "$source/claude-door/package.json" "$source/claude-door/package-lock.json" "$new/claude-door/"
cp "$source"/claude-door/office/*.sh "$source"/claude-door/office/*.sb "$new/claude-door/office/"
cp "$source/server/lib/classroom-webauthn.mjs" "$new/server/lib/"
(cd "$new/claude-door" && HOME="$build" PATH="$new/bin:$PATH" "$new/bin/node" "$build/get/node-v$NODE-darwin-arm64/lib/node_modules/npm/bin/npm-cli.js" ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error --no-update-notifier >/dev/null)
chown -R root:wheel "$new"; chmod -R go-w "$new"; chmod -R a+rX "$new"; chmod 755 "$new"/bin/* "$new"/claude-door/office/*.sh
mkdir -p "$ROOT"
[ ! -d "$ROOT/app" ] || mv "$ROOT/app" "$build/previous"
mv "$new" "$ROOT/app"
# Kept here, not in /usr/local/bin: on many Macs the everyday user can change
# that folder, and would then choose what runs with the administrator password.
ln -sfn app/claude-door/office/door.sh "$ROOT/door"

mkdir -p "$ROOT/etc" "$ROOT/data" "$ROOT/line" "$ROOT/certificates" "$ROOT/log"
chown root:wheel "$ROOT" "$ROOT/etc" "$ROOT/log"; chmod 755 "$ROOT" "$ROOT/etc"; chmod 700 "$ROOT/log"
chown _claudedoor:_claudedoor "$ROOT/data"; chown _claudeline:_claudeline "$ROOT/line"; chmod 700 "$ROOT/data" "$ROOT/line"
chown _claudecert:_claudedoor "$ROOT/certificates"; chmod 750 "$ROOT/certificates"
for file in door.env box_host_key.pub upstream_token; do
  [ -z "${1:-}" ] || [ ! -s "$1/$file" ] || cp "$1/$file" "$ROOT/etc/$file"
done
[ -s "$ROOT/etc/line_key" ] || ssh-keygen -q -t ed25519 -N '' -C '' -f "$ROOT/etc/line_key"
if [ ! -s "$ROOT/etc/dns_token" ] && [ -t 0 ]; then
  trap 'stty echo; rm -rf "${build:?}"' EXIT
  trap 'exit 130' INT TERM HUP
  # Hidden before it is asked for, so a quick paste is hidden too.
  stty -echo
  printf 'Paste the Cloudflare token and press Return (it will not be shown): '
  IFS= read -r token; stty echo; echo
  (umask 077; printf '%s' "$token" > "$ROOT/etc/dns_token")
fi
own() { [ ! -e "$ROOT/etc/$1" ] || { chown "$2" "$ROOT/etc/$1"; chmod "$3" "$ROOT/etc/$1"; }; }
own door.env root:wheel 644; own upstream_token root:_claudedoor 640; own line_key _claudeline:_claudeline 400; own box_host_key.pub root:wheel 644; own dns_token root:_claudecert 640

for part in door line certificate; do
  plist=/Library/LaunchDaemons/com.tlda.claude-door.$part.plist
  cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.tlda.claude-door.$part</string>
  <key>ProgramArguments</key><array><string>$ROOT/app/claude-door/office/part.sh</string><string>$part</string></array>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>5</integer>
  <key>StandardOutPath</key><string>$ROOT/log/$part.log</string><key>StandardErrorPath</key><string>$ROOT/log/$part.log</string>
</dict></plist>
PLIST
  chown root:wheel "$plist"; chmod 644 "$plist"
  # New, or cut: it opens with `door start`, not with the next restart.
  launchctl print "system/com.tlda.claude-door.$part" >/dev/null 2>&1 || launchctl disable "system/com.tlda.claude-door.$part"
done
missing=; for file in door.env upstream_token line_key box_host_key.pub dns_token; do [ -s "$ROOT/etc/$file" ] || missing="$missing $file"; done
echo "Installed.${missing:+ Still needed in $ROOT/etc, then run this again:$missing}"
[ ! -s "$ROOT/etc/line_key.pub" ] || echo "For the box, LINE_PUBLIC_KEY: $(cat "$ROOT/etc/line_key.pub")"
echo "Next: sudo $ROOT/door start"
