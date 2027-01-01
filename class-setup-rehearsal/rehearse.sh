#!/bin/sh
# Rehearsal of setup.sh on a throwaway Mac. Made-up names only.
set -u
D=/Users/Shared/class-setup; . $D/class.conf
# Run setup the way Skip will: the line stage.sh prints (copy where only root can write, check, run).
setup() { h=$(shasum -a 256 $D/setup.sh | awk '{print $1}'); sudo REHEARSAL=1 sh -c 'd=$(mktemp -d /var/root/class.XXXXXX) && cp -R '"$D"'/. "$d" && cd "$d" && echo "'"$h"'  setup.sh" | shasum -a 256 -c - && sh ./setup.sh '"$*"'; r=$?; rm -rf "$d"; exit $r'; }
fail=0
ok() { echo "PASS: $*"; }
no() { echo "FAIL: $*"; fail=1; }
logs() { sudo sh -c "tail -20 $CLASS_ROOT/$TERM_NAME/logs/server.log" 2>/dev/null; cat $STATUS/*.txt 2>/dev/null; }
health() { curl -fsS -m 5 http://127.0.0.1:$PORT/api/health >/dev/null 2>&1; }
wait_up() { n=0; until health || [ $n -ge 40 ]; do sleep 5; n=$((n+1)); done; health; }
db() { sudo /usr/bin/sqlite3 $CLASS_ROOT/$TERM_NAME/classroom.db "$1"; }

setup --check && ok "check" || no "check"
id $CLASS_USER >/dev/null 2>&1 && no "--check made an account" || ok "--check changed nothing"
setup && ok "first run" || { no "first run"; logs; exit 1; }
wait_up && ok "server answers" || { no "server does not answer"; logs; }
grep -q ' ok: ' $STATUS/update.txt && ok "the signed release was installed" || { no "signed release"; cat $STATUS/update.txt; }
cp $DROP/release.tar.gz /tmp/rel.keep; cp $DROP/release.sha256 /tmp/sha.keep
printf x >> $DROP/release.tar.gz; shasum -a 256 $DROP/release.tar.gz | awk '{print $1}' > $DROP/release.sha256
(cd / && sudo -u $CLASS_USER sh $LIB/update.sh); grep -q 'REFUSED: the signature' $STATUS/update.txt && health && ok "a changed release is refused" || { no "a changed release was not refused"; cat $STATUS/update.txt; }
cp /tmp/rel.keep $DROP/release.tar.gz; cp /tmp/sha.keep $DROP/release.sha256
setup && ok "second run" || no "second run"
sudo -u nobody ls $CLASS_ROOT >/dev/null 2>&1 && no "another account can read the class folder" || ok "class folder closed to others"
ls $CLASS_ROOT >/dev/null 2>&1 && no "the login account can read the class folder" || ok "class folder closed to the login account"
cat $STATUS/update.txt $STATUS/backup.txt
sudo pkill -U $CLASS_USER -f classroom-server.mjs; sleep 5; wait_up && ok "server came back after being killed" || no "server did not come back"
# Starting with the machine cannot be shown here; reload the jobs as a boot would.
for l in server tailscale; do sudo launchctl bootout system/com.tlda.class.$l; done; sleep 3
for l in unlock tailscale server; do sudo launchctl bootstrap system /Library/LaunchDaemons/com.tlda.class.$l.plist 2>/dev/null; done
wait_up && ok "server came back after reloading the jobs" || no "server did not come back after reload"
# A locked disk is what a restart leaves behind: the unlock job must open it.
sudo launchctl bootout system/com.tlda.class.server; sudo launchctl bootout system/com.tlda.class.tailscale; sleep 3
sudo diskutil apfs lockVolume $VOLUME_NAME && ok "disk locked" || no "could not lock the disk"
sudo sh $LIB/unlock.sh && mount | grep -q " on $VOLUME " && ok "unlock job opened it with the saved key" || no "unlock failed"
for l in tailscale server; do sudo launchctl bootstrap system /Library/LaunchDaemons/com.tlda.class.$l.plist; done
wait_up && ok "server up after unlock" || { no "server down after unlock"; logs; }
cp $D/class.conf /tmp/class.conf.keep; echo '#changed' >> $D/class.conf; setup --check && no "a changed file was accepted" || ok "a changed file is refused"; cp /tmp/class.conf.keep $D/class.conf
db "insert into courses(id,title,preferred_name) values('zz-rehearsal','made up','Nobody'); insert into students(id,course_id,display_name,enrollment_token_hash) values('zz-rehearsal:a','zz-rehearsal','Made Up','x')" && ok "made-up student added" || { no "could not add a made-up student"; db .schema | grep -A8 'CREATE TABLE students'; }
db "insert into courses(id,title,preferred_name) values('realcourse','pretend real','Nobody'); insert into students(id,course_id,display_name,enrollment_token_hash) values('realcourse:b','realcourse','Pretend Real','y')" && ok "pretend-real student added" || no "could not add the pretend-real student"
echo delete | sudo sh $LIB/setup.sh --undo; sudo test -d $CLASS_ROOT && ok "undo refused with a student in a real course" || no "undo removed a real student"
db "delete from students where course_id='realcourse'; delete from courses where id='realcourse'"
db "insert into instructors(id,course_id,display_name,token_hash) values('zz-rehearsal:i','zz-rehearsal','Made Up','oldhash')" && ok "made-up instructor added" || no "could not add an instructor"
sudo sh $LIB/setup.sh --new-key && no "new key with no instructor passkey" || ok "new key refused while no instructor has a passkey"
db "insert into classroom_passkeys(id,course_id,principal_type,principal_id,user_handle,credential_id,rp_id,public_key_jwk,alg,label,created_at) values('k','zz-rehearsal','instructor','zz-rehearsal:i','u','c','r','{}',-7,'made up','2027-01-01')" || no "could not add a passkey"
before=$(sudo cat $CLASS_ROOT/config/token | shasum); sudo sh $LIB/setup.sh --new-key && [ "$(sudo cat $CLASS_ROOT/config/token | shasum)" != "$before" ] && [ ! -f "$HOME/.config/tlda/class-server.token" ] && wait_up && ok "new key, agents' copy gone" || no "new key"
[ "$(db "select token_hash from instructors where id='zz-rehearsal:i'")" != oldhash ] && ok "instructor credential replaced" || no "instructor credential unchanged"
echo delete | sudo sh $LIB/setup.sh --undo; sudo test -d $CLASS_ROOT && ok "undo refused once the key was replaced" || no "undo ran after the key was replaced"
sudo rm $CLASS_ROOT/config/key-private
echo delete | sudo sh $LIB/setup.sh --undo && ok "undo ran" || no "undo failed"
id $CLASS_USER >/dev/null 2>&1 && no "account left" || ok "account gone"
diskutil info $VOLUME_NAME >/dev/null 2>&1 && no "disk left" || ok "disk gone"
ls /Library/LaunchDaemons/com.tlda.class.* >/dev/null 2>&1 && no "jobs left" || ok "jobs gone"
sudo security find-generic-password -s tlda-class-volume /Library/Keychains/System.keychain >/dev/null 2>&1 && no "disk key left" || ok "disk key gone"
setup && ok "setup again after undo" || { no "setup after undo"; logs; }
echo delete | sudo sh $LIB/setup.sh --undo >/dev/null && ok "final undo" || no "final undo"
exit $fail
