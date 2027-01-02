#!/bin/sh
# Class server on the office iMac.
#   sh setup.sh --check     look only, no password, changes nothing
#   sudo sh setup.sh        set it up (safe to run again; finished steps are skipped)
#   sudo sh setup.sh --new-key   new admin key, and remove the agents' copy (the day real people start)
#   sudo sh setup.sh --undo remove everything this script made
# Each step is checked before the next; it stops at the first refusal, and running
# it again carries on from there. It downloads nothing and does not touch tlda.
set -u
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
HERE=$(cd "$(dirname "$0")" && pwd)
# The other files must be the ones this script was made with, checked before any of them is read.
# (The copy of this script installed in $INSTALLED belongs to root, and needs no check.)
SUMS=__SUMS__
INSTALLED=/usr/local/tlda-class
if [ "$HERE" != "$INSTALLED" ]; then
  (cd "$HERE" && printf '%s  SHA256SUMS\n' "$SUMS" | shasum -a 256 -c - >/dev/null 2>&1 && shasum -a 256 -c SHA256SUMS >/dev/null 2>&1) ||
    { echo "STOPPED: these are not the files the agents put here. Nothing was done."; exit 1; }
fi
. "$HERE/class.conf"
cd /   # the checked copy is readable by root only; commands run as the class account must not start there

say()  { printf '%s\n' "$*"; }
STEP="before the first step"
step() { STEP="step $1 of 7, $2"; say ""; say "Step $1 of 7: $2"; }
stop() { say ""; say "STOPPED at $STEP: $*"; say "Running it again carries on from here. Send this window's last lines to the agents."; exit 1; }
tlda_up() { [ -n "${REHEARSAL:-}" ] || curl -fsS -m 20 "$TLDA_URL" >/dev/null 2>&1; }
ok()   { say "  ok: $*"; }

have_user()   { id "$CLASS_USER" >/dev/null 2>&1; }
have_volume() { diskutil info "$VOLUME_NAME" >/dev/null 2>&1; }
mounted()     { mount | grep -q " on $VOLUME "; }
ts()          { "$TS_CLI" --socket="$TS_DIR/ts.sock" "$@"; }

check() {
  say "Checking (nothing is changed)."
  bad=0
  no() { say "  NOT OK: $*"; bad=1; }
  [ "$(uname -s)" = Darwin ] && ok "macOS $(sw_vers -productVersion)" || no "this is not a Mac"
  who=${SUDO_USER:-$(id -un)}
  id -Gn "$who" | tr ' ' '\n' | grep -qx admin && ok "$who is an administrator" || no "$who is not an administrator"
  [ -n "${REHEARSAL:-}" ] || { fdesetup status | grep -q "FileVault is On" && ok "disk encryption is on" || no "disk encryption is off"; }
  tlda_up && ok "tlda answers" || no "tlda does not answer at $TLDA_URL"
  free=$(df -k /System/Volumes/Data | awk 'NR==2{print int($4*1024/1000000000)}')
  have_volume && ok "class disk already exists" || {
    [ "$free" -ge $((RESERVE_GB + KEEP_FREE_GB)) ] && ok "$free GB free" || no "$free GB free; need $((RESERVE_GB + KEEP_FREE_GB))"; }
  ok "the programs and scripts are as they were put there"
  [ -f "$DROP/release.tar.gz" ] && [ -f "$DROP/release.sha256" ] && ok "server release is in place" || say "  note: no server release yet in $DROP (setup still works; the server starts when one arrives)"
  if ! have_user && lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then no "something else is using port $PORT"; else ok "port $PORT"; fi
  app=/Applications/Tailscale.app/Contents/MacOS/Tailscale
  if [ -x "$app" ] && [ ! -S "$TS_DIR/ts.sock" ] && "$app" status 2>/dev/null | awk '{print $2}' | grep -qx "$TS_NAME"; then
    no "a machine called '$TS_NAME' is already on the tailnet"; else ok "the name '$TS_NAME' is free"; fi
  return $bad
}

daemon() { # label user program [extra plist keys]
  plist=/Library/LaunchDaemons/$1.plist
  { printf '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n'
    printf '<key>Label</key><string>%s</string>\n' "$1"
    [ "$2" = root ] || printf '<key>UserName</key><string>%s</string>\n' "$2"
    printf '<key>ProgramArguments</key><array><string>/bin/sh</string><string>%s</string></array>\n' "$3"
    printf '%s\n' "$4"
    printf '</dict></plist>\n'; } > "$plist.new" || return 1
  install -m 644 -o root -g wheel "$plist.new" "$plist" && rm -f "$plist.new" || return 1
  launchctl bootout "system/$1" >/dev/null 2>&1
  sleep 1
  launchctl bootstrap system "$plist"
}

setup() {
  [ "$(id -u)" = 0 ] || stop "run it with sudo:  sudo sh $0"
  check || stop "the checks above did not all pass"

  step 1 "a separate account for the class server"
  have_user || sysadminctl -addUser "$CLASS_USER" -fullName "Class server" -home "/Users/$CLASS_USER" >/dev/null 2>&1
  have_user || stop "macOS would not create the account (over SSH it sometimes refuses; try Terminal through Screen Sharing)"
  id -Gn "$CLASS_USER" | tr ' ' '\n' | grep -qx admin && stop "the new account came out as an administrator"
  dscl . -create "/Users/$CLASS_USER" Password '*' && dscl . -create "/Users/$CLASS_USER" UserShell /usr/bin/false || stop "could not close the account to logins"
  dscl . -create "/Users/$CLASS_USER" IsHidden 1
  ok "account $CLASS_USER"

  step 2 "an encrypted disk for the class"
  if ! have_volume; then
    pass=$(openssl rand -hex 32)
    printf 'add-generic-password -a %s -s tlda-class-volume -w %s -T /usr/bin/security /Library/Keychains/System.keychain\n' "$VOLUME_NAME" "$pass" | security -i >/dev/null 2>&1
    [ "$(security find-generic-password -a "$VOLUME_NAME" -s tlda-class-volume -w /Library/Keychains/System.keychain 2>/dev/null)" = "$pass" ] || stop "could not save the disk's key"
    container=$(diskutil info / | awk '/APFS Container:/{print $3}')
    printf '%s' "$pass" | diskutil apfs addVolume "$container" APFS "$VOLUME_NAME" -reserve "${RESERVE_GB}g" -quota "${QUOTA_GB}g" -stdinpassphrase >/dev/null || stop "could not create the disk"
    pass=
  fi
  mounted || security find-generic-password -a "$VOLUME_NAME" -s tlda-class-volume -w /Library/Keychains/System.keychain | diskutil apfs unlockVolume "$VOLUME_NAME" -stdinpassphrase >/dev/null
  mounted || stop "the class disk did not mount"
  diskutil info "$VOLUME_NAME" | grep -q "FileVault: *Yes" || stop "the class disk is not encrypted"
  diskutil enableOwnership "$VOLUME" >/dev/null 2>&1
  ok "disk $VOLUME"

  step 3 "folders, settings and the server's key"
  own="-o $CLASS_USER -g staff"
  for d in "$CLASS_ROOT" "$CLASS_ROOT/app" "$CLASS_ROOT/config" "$CLASS_ROOT/$TERM_NAME" "$CLASS_ROOT/$TERM_NAME/files" \
           "$CLASS_ROOT/$TERM_NAME/rooms" "$CLASS_ROOT/$TERM_NAME/logs" "$CLASS_ROOT/$TERM_NAME/backups" "$TS_DIR"; do
    install -d -m 700 $own "$d" || stop "could not make $d"
  done
  [ -f "$CLASS_ROOT/config/server.yaml" ] || { umask 077; printf 'tokenGating: true\n' > "$CLASS_ROOT/config/server.yaml"; }
  [ -f "$CLASS_ROOT/config/token" ] || { umask 077; openssl rand -hex 32 > "$CLASS_ROOT/config/token"; }
  [ -f "$CLASS_ROOT/$TERM_NAME/backup-roots.json" ] || printf '[]\n' > "$CLASS_ROOT/$TERM_NAME/backup-roots.json"
  chown -R "$CLASS_USER:staff" "$CLASS_ROOT"
  if [ "$OPS_TOKEN_COPY" = yes ] && [ -n "${SUDO_USER:-}" ] && [ ! -f "$CLASS_ROOT/config/key-private" ]; then
    home=$(dscl . -read "/Users/$SUDO_USER" NFSHomeDirectory | awk '{print $2}')
    install -d -m 700 -o "$SUDO_USER" "$home/.config/tlda"
    install -m 600 -o "$SUDO_USER" "$CLASS_ROOT/config/token" "$home/.config/tlda/class-server.token" || stop "could not copy the server's key for setup"
  fi
  install -d -m 755 $own "$STATUS"
  install -d -m 755 -o "${SUDO_USER:-root}" "$DROP"
  ok "folders"

  step 4 "start at every restart: disk, server, nightly copy, updates"
  install -d -m 755 -o root -g wheel "$LIB" "$LIB/bin" "$LIB/node"
  install -m 755 -o root -g wheel "$HERE/bin/tailscaled" "$HERE/bin/tailscale" "$LIB/bin/" || stop "could not install Tailscale"
  tar -xzf "$HERE/node.tar.gz" -C "$LIB/node" --strip-components 1 && chown -R root:wheel "$LIB/node" || stop "could not install Node"
  "$NODE" --version | grep -q '^v24\.' && "$TS_CLI" version >/dev/null 2>&1 || stop "the installed programs do not run on this Mac"
  install -m 644 -o root -g wheel "$HERE/setup.sh" "$LIB/setup.sh" || stop "could not install setup.sh"
  for f in class.conf unlock.sh run-server.sh backup.sh restore-check.sh update.sh pages.sh tailscaled.sh release.pub; do
    install -m 644 -o root -g wheel "$HERE/$f" "$LIB/$f" || stop "could not install $f"
  done
  daemon com.tlda.class.unlock    root          "$LIB/unlock.sh"     '<key>RunAtLoad</key><true/>' || stop "could not start the disk job"
  daemon com.tlda.class.tailscale "$CLASS_USER" "$LIB/tailscaled.sh" '<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>' || stop "could not start Tailscale"
  daemon com.tlda.class.server    "$CLASS_USER" "$LIB/run-server.sh" '<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>20</integer>' || stop "could not start the server job"
  daemon com.tlda.class.backup    "$CLASS_USER" "$LIB/backup.sh"     '<key>StartCalendarInterval</key><dict><key>Hour</key><integer>3</integer><key>Minute</key><integer>0</integer></dict>' || stop "could not set up the nightly copy"
  daemon com.tlda.class.update    "$CLASS_USER" "$LIB/update.sh"     "<key>RunAtLoad</key><true/><key>StartInterval</key><integer>600</integer><key>WatchPaths</key><array><string>$DROP</string></array>" || stop "could not set up updates"
  ok "jobs installed"

  step 5 "put the server on Tailscale as '$TS_NAME' (tap the link it prints)"
  if [ -z "${REHEARSAL:-}" ]; then
  n=0; until [ -S "$TS_DIR/ts.sock" ] || [ $n -ge 20 ]; do sleep 1; n=$((n+1)); done
  [ -S "$TS_DIR/ts.sock" ] || stop "Tailscale did not start"
  ts up --hostname="$TS_NAME" --accept-dns=false --timeout=10m || stop "the sign-in was not finished"
  ts status >/dev/null 2>&1 || stop "Tailscale is not connected"
  ok "signed in"
  ts funnel --bg --https=443 "http://127.0.0.1:$PORT" || stop "public access (Funnel) was not turned on; tap the link above if there is one, then run this again"
  ok "public address on"
  else say "  rehearsal: Tailscale skipped"; fi

  step 6 "is it answering?"
  if [ ! -f "$DROP/release.tar.gz" ]; then say "  no server release has been sent yet; the server starts when one arrives"
  else
    n=0; until curl -fsS -m 5 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1 || [ $n -ge 36 ]; do sleep 5; n=$((n+1)); done
    [ $n -lt 36 ] || stop "the class server did not start"
    ok "the class server answers on this machine"
  fi

  step 7 "one backup now, and restore it"
  if [ -f "$CLASS_ROOT/$TERM_NAME/classroom.db" ]; then
    sudo -u "$CLASS_USER" /bin/sh "$LIB/backup.sh" || stop "the backup failed"
    sudo -u "$CLASS_USER" /bin/sh "$LIB/restore-check.sh" || stop "the backup did not restore"
    ok "backed up and restored"
  else say "  no class database yet, so nothing to back up"; fi

  tlda_up && ok "tlda still answers" || stop "tlda stopped answering; tell the agents at once"
  say ""
  if [ -n "${REHEARSAL:-}" ]; then say "Rehearsal finished."; else
    url="https://$(ts status --json | awk -F'"' '/"DNSName"/{print $4; exit}' | sed 's/\.$//')"
    if [ ! -f "$DROP/release.tar.gz" ]; then say "Set up. The address will be $url"
    elif curl -fsS -m 30 "$url/api/health" >/dev/null 2>&1; then say "UP: $url"
    else stop "$url does not answer yet"; fi
  fi
  say "To start over (only before any real student): sudo sh $LIB/setup.sh --undo"
}

undo() {
  [ "$(id -u)" = 0 ] || stop "run it with sudo:  sudo sh $0 --undo"
  STEP="checking for real students"
  if have_volume; then
    /bin/sh "$HERE/unlock.sh" >/dev/null 2>&1; mounted || stop "the class disk cannot be opened, so I cannot check for students; nothing removed"
    [ ! -f "$CLASS_ROOT/config/key-private" ] || stop "real people have started (the admin key was replaced). --undo is only for before that. Nothing removed."
    db=$CLASS_ROOT/$TERM_NAME/classroom.db
    if [ -f "$db" ]; then
      real=$(sqlite3 "$db" "select count(*) from students where course_id not like 'zz-%'") || stop "the class database cannot be read; nothing removed"
      [ "$real" = 0 ] || stop "$real students are in a real course. --undo is only for starting over before anyone signs up. Nothing removed."
    fi
  fi
  STEP="removing"
  say "This removes the class server, its account and its disk. No real student is in it."
  printf 'Type  delete  to go on: '; read -r a; [ "$a" = delete ] || stop "not confirmed"
  [ -S "$TS_DIR/ts.sock" ] && ts logout >/dev/null 2>&1
  for l in update backup server tailscale unlock; do
    launchctl bootout "system/com.tlda.class.$l" >/dev/null 2>&1; rm -f "/Library/LaunchDaemons/com.tlda.class.$l.plist"
  done
  sleep 2
  # A job that was busy can take a moment to let go of the disk.
  n=0; while have_volume; do diskutil apfs deleteVolume "$VOLUME_NAME" >/dev/null 2>&1 && break; n=$((n+1)); [ $n -lt 12 ] || stop "could not delete the class disk; run --undo again"; pkill -U "$CLASS_USER" 2>/dev/null; sleep 5; done
  security delete-generic-password -a "$VOLUME_NAME" -s tlda-class-volume /Library/Keychains/System.keychain >/dev/null 2>&1
  if have_user; then sysadminctl -deleteUser "$CLASS_USER" >/dev/null 2>&1; have_user && stop "could not delete the account"; fi
  rm -rf "$LIB" "$STATUS"
  [ -n "${SUDO_USER:-}" ] && rm -f "$(dscl . -read "/Users/$SUDO_USER" NFSHomeDirectory | awk '{print $2}')/.config/tlda/class-server.token"
  say "Removed. The machine '$TS_NAME' can also be deleted on the Tailscale admin page."
}

newkey() {
  [ "$(id -u)" = 0 ] || stop "run it with sudo:  sudo sh $0 --new-key"
  STEP="replacing the keys"
  /bin/sh "$HERE/unlock.sh" >/dev/null 2>&1; mounted || stop "the class disk cannot be opened"
  db=$CLASS_ROOT/$TERM_NAME/classroom.db
  [ -f "$db" ] || stop "there is no class database yet; nothing changed"
  asclass() { sudo -u "$CLASS_USER" sqlite3 -bail -cmd '.timeout 10000' "$db" "$1"; }
  # Afterwards the instructor signs in by passkey only, so every real course needs one that works.
  real=$(asclass "select distinct course_id from instructors where active=1 and course_id not like 'zz-%' order by 1") || stop "the class database cannot be read; nothing changed"
  [ -n "$real" ] || stop "the real courses have not been made yet; nothing changed. Tell the agents."
  without=$(asclass "select i.course_id from instructors i where i.active=1 and i.course_id not like 'zz-%' group by i.course_id having sum(exists(select 1 from classroom_passkeys p where p.course_id=i.course_id and p.principal_type='instructor' and p.principal_id=i.id and p.revoked_at is null))=0") || stop "the class database cannot be read; nothing changed"
  [ -z "$without" ] || stop "no instructor passkey yet for: $(echo $without). Nothing changed. Tell the agents."
  say "After this you get in with your passkey only. Courses: $(echo $real)"
  printf 'Have you signed in with your passkey to each of them? Type  yes  to go on: '; read -r a; [ "$a" = yes ] || stop "not confirmed; nothing changed"
  # The marker goes first: from here --undo refuses and no key is copied for the agents again.
  touch "$CLASS_ROOT/config/key-private" && [ -f "$CLASS_ROOT/config/key-private" ] || stop "could not record that real people have started; nothing changed"
  (umask 077; openssl rand -hex 32 > "$CLASS_ROOT/config/token.new") && chown "$CLASS_USER:staff" "$CLASS_ROOT/config/token.new" && mv -f "$CLASS_ROOT/config/token.new" "$CLASS_ROOT/config/token" || stop "could not write the new key"
  if [ -n "${SUDO_USER:-}" ]; then
    home=$(dscl . -read "/Users/$SUDO_USER" NFSHomeDirectory | awk '{print $2}')
    [ -n "$home" ] && [ -d "$home" ] || stop "could not find $SUDO_USER's folder, so the agents' copy of the key was not removed"
    copy=$home/.config/tlda/class-server.token
    rm -f "$copy"; [ ! -e "$copy" ] || stop "could not remove the agents' copy of the key"
  fi
  # The instructor credentials, browser sessions and unused sign-in links the agents made stop working, all at once.
  now="strftime('%Y-%m-%dT%H:%M:%fZ','now')"
  asclass "begin immediate;
    update instructors set token_hash=lower(hex(randomblob(32)));
    update instructor_browser_sessions set revoked_at=$now where revoked_at is null;
    update instructor_browser_handoffs set expires_at=$now where redeemed_at is null;
    commit;" || stop "could not replace the instructor credentials; run this again"
  launchctl kickstart -k system/com.tlda.class.server >/dev/null 2>&1 || stop "the server did not restart"
  say "New admin key and instructor credentials in place, and the agents' copy is gone. Sign in with your passkey."
}

case "${1:-}" in
  --new-key) newkey ;;
  --check) check; r=$?; [ $r = 0 ] && say "All checks passed." || say "Some checks did not pass."; exit $r ;;
  --undo)  undo ;;
  '')      setup ;;
  *)       say "use: sh $0 [--check | --undo | --new-key]"; exit 2 ;;
esac
