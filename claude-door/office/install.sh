#!/bin/sh
# Installs or updates the door on a Mac. Starts nothing.
#   sudo claude-door/office/install.sh [folder]
# The folder holds what is prepared beforehand: door.env and upstream_token.
# Nothing the everyday user can set or write may choose what root runs here.
export HOME=/var/root PATH=/usr/bin:/bin:/usr/sbin:/sbin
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
CLOUDFLARED=2026.12.2 CLOUDFLARED_SHA=9a01239dc2fbdb1af4b7ea7230db612069ae2e6a2ca4466ee70e18b04b7156e3

build=$(mktemp -d /private/var/root/claude-door.XXXXXX)
trap 'rm -rf "${build:?}"' EXIT
# The folder belongs to the everyday user, so its files are read as that user:
# a link in it then leads to nothing that user could not read already. Neither
# file is put in place before its contents have been checked.
if [ -n "${1:-}" ]; then
  owner=$(stat -f %u "$1")
  [ "$owner" != 0 ] || { echo "install: $1 has to belong to the everyday user" >&2; exit 1; }
  for file in door.env upstream_token; do (umask 077; sudo -n -u "#$owner" cat "$1/$file" > "$build/$file") || exit 1; done
  (settings "$build/door.env") || exit 1
  LC_ALL=C grep -Eqx '[a-f0-9]{64}' "$build/upstream_token" && [ "$(wc -c < "$build/upstream_token")" -le 65 ] || { echo "install: $1/upstream_token is not the connector's token" >&2; exit 1; }
  for app in gemini muse; do
    file=upstream_token_$app
    sudo -n -u "#$owner" test -e "$1/$file" || continue
    (umask 077; sudo -n -u "#$owner" cat "$1/$file" > "$build/$file") || exit 1
    LC_ALL=C grep -Eqx '[a-f0-9]{64}' "$build/$file" && [ "$(wc -c < "$build/$file")" -le 65 ] || { echo "install: $1/$file is not a 64-hex connector token" >&2; exit 1; }
    for other in upstream_token upstream_token_gemini; do
      [ "$other" = "$file" ] || [ ! -e "$build/$other" ] || ! cmp -s "$build/$other" "$build/$file" || { echo "install: $1/$file must differ from $other" >&2; exit 1; }
    done
  done
fi
# The programs come from their makers and are checked against the sums above.
# Nothing is taken from Homebrew or the checkout's node_modules, which the
# everyday user can change.
new=$build/app
mkdir -p "$new/bin" "$new/claude-door/office" "$new/server/lib" "$build/get"
fetch() {
  curl -q -fsSL "$1" -o "$build/file"
  echo "$2  $build/file" | shasum -a 256 -c - >/dev/null || { echo "install: $1 did not match its checksum" >&2; exit 1; }
  tar -xzf "$build/file" -C "$build/get"
}
fetch "https://nodejs.org/dist/v$NODE/node-v$NODE-darwin-arm64.tar.gz" $NODE_SHA
fetch "https://github.com/cloudflare/cloudflared/releases/download/$CLOUDFLARED/cloudflared-darwin-arm64.tgz" $CLOUDFLARED_SHA
cp "$build/get/node-v$NODE-darwin-arm64/bin/node" "$build/get/cloudflared" "$new/bin/"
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

# From here on `door remove` undoes whatever has been done.
# One hidden user per part. None can log in, and none belongs to an admin group.
taken() { { dscl . -list /Users UniqueID; dscl . -list /Groups PrimaryGroupID; } | awk '{print $2}' | grep -qx "$1"; }
for part in door tunnel; do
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

mkdir -p "$ROOT/etc" "$ROOT/data" "$ROOT/log"
chown root:wheel "$ROOT" "$ROOT/etc" "$ROOT/log"; chmod 755 "$ROOT" "$ROOT/etc"; chmod 700 "$ROOT/log"
chown _claudedoor:_claudedoor "$ROOT/data"; chmod 700 "$ROOT/data"
[ -z "${1:-}" ] || cp "$build/door.env" "$build/upstream_token" "$ROOT/etc/"
for app in gemini muse; do [ ! -f "$build/upstream_token_$app" ] || cp "$build/upstream_token_$app" "$ROOT/etc/"; done
own() { [ ! -e "$ROOT/etc/$1" ] || { chown "$2" "$ROOT/etc/$1"; chmod "$3" "$ROOT/etc/$1"; }; }
own door.env root:wheel 644; own upstream_token root:_claudedoor 640
own upstream_token_gemini root:_claudedoor 640; own upstream_token_muse root:_claudedoor 640; own gemini_client_secret root:_claudedoor 640; own gemini_redirect root:_claudedoor 640

for part in door tunnel; do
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
missing=; for file in door.env upstream_token; do [ -s "$ROOT/etc/$file" ] || missing="$missing $file"; done
[ -z "$missing" ] || { echo "Installed, but still needed in $ROOT/etc:$missing. Then run this again." >&2; exit 1; }
settings "$ROOT/etc/door.env"
echo "Installed, with these settings. Stop here if one of them is not yours:"
echo "  web address:      $DOOR_NAME"
[ -z "$GEMINI_NAME" ] || echo "  Gemini address:   $GEMINI_NAME"
[ -z "$MUSE_NAME" ] || echo "  Muse address:     $MUSE_NAME"
echo "  sign-in page:     $PRIVATE_URL, for $OWNER_LOGIN only"
echo "  tlda's entrance:  $FRONT_DOOR_ADDRESS port $FRONT_DOOR_PORT"
