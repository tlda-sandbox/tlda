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
n=0; until grep -q ' ok: ' $STATUS/update.txt 2>/dev/null || [ $n -ge 60 ]; do sleep 5; n=$((n+1)); done
grep -q ' ok: ' $STATUS/update.txt && ok "the signed release was installed" || { no "signed release"; cat $STATUS/update.txt; }
n=0; until grep -q ' ok: ' $STATUS/pages.txt 2>/dev/null || [ $n -ge 120 ]; do sleep 5; n=$((n+1)); done
grep -q ' ok: ' $STATUS/pages.txt && wait_up && sudo test -f $CLASS_ROOT/pages/current/manifest.json && ok "the course pages were fetched" || { no "course pages"; logs; }
sudo ps -U $CLASS_USER -wwE -o command= | grep -q 'TLDA_CLASSROOM_PUBLICATION_MANIFEST=' && ok "the server was told where the pages are" || no "the server was not told where the pages are"
sudo cp $LIB/class.conf /tmp/lib.conf.keep; sudo sed -i '' 's|^PAGES_REPO=.*|PAGES_REPO=qtm285/no-such-site|' $LIB/class.conf
(cd / && sudo -u $CLASS_USER sh $LIB/pages.sh); grep -q 'old pages kept' $STATUS/pages.txt && sudo test -f $CLASS_ROOT/pages/current/manifest.json && ok "a failed fetch keeps the old pages" || { no "a failed fetch"; cat $STATUS/pages.txt; }
sudo cp /tmp/lib.conf.keep $LIB/class.conf
sudo launchctl bootout system/com.tlda.class.update; sleep 5
run_pages() { (cd / && sudo -u $CLASS_USER sh $LIB/pages.sh); }
mkdir -p /tmp/hand && echo '{"documents":{"zz":{}}}' > /tmp/hand/manifest.json && tar -czf $DROP/pages.tar.gz -C /tmp/hand manifest.json && openssl dgst -sha256 -sign /tmp/k.pem -out $DROP/pages.sig $DROP/pages.tar.gz
run_pages; grep -q ' ok: hand copy hand-' $STATUS/pages.txt && ok "a signed hand copy is served" || { no "hand copy"; cat $STATUS/pages.txt; }
printf x >> $DROP/pages.tar.gz; run_pages; grep -q 'signature on the hand copy' $STATUS/pages.txt && ok "a changed hand copy is refused" || { no "a changed hand copy"; cat $STATUS/pages.txt; }
mv $DROP/pages.sig /tmp/pages.sig.aside; run_pages; grep -q 'half a hand copy' $STATUS/pages.txt && ok "half a hand copy keeps the pages and says so" || { no "half a hand copy"; cat $STATUS/pages.txt; }
rm -f $DROP/pages.tar.gz $DROP/pages.sig; run_pages; grep -Eq ' ok: [0-9a-f]{40}' $STATUS/pages.txt && ok "without it, back to the public site" || { no "back to the site"; cat $STATUS/pages.txt; }
sudo sed -i '' 's|^PAGES_REPO_NEW=.*|PAGES_REPO_NEW=qtm285/test-site|' $LIB/class.conf; run_pages; grep -q 'from qtm285/test-site' $STATUS/pages.txt && ok "it moves to the new site once that has deployed" || { no "the move to the new site"; cat $STATUS/pages.txt; }
sudo sed -i '' 's|^PAGES_REPO_NEW=.*|PAGES_REPO_NEW=qtm285/no-such-site|' $LIB/class.conf; run_pages; grep -q 'old pages kept' $STATUS/pages.txt && ! grep -q 'qtm285.github.io' $STATUS/pages.txt && ok "once moved, it does not go back" || { no "it went back"; cat $STATUS/pages.txt; }
sudo cp /tmp/lib.conf.keep $LIB/class.conf
cp $DROP/release.tar.gz /tmp/rel.keep; cp $DROP/release.sha256 /tmp/sha.keep
printf x >> $DROP/release.tar.gz; shasum -a 256 $DROP/release.tar.gz | awk '{print $1}' > $DROP/release.sha256
(cd / && sudo -u $CLASS_USER sh $LIB/update.sh); grep -q 'REFUSED: the signature' $STATUS/update.txt && health && ok "a changed release is refused" || { no "a changed release was not refused"; cat $STATUS/update.txt; }
cp /tmp/rel.keep $DROP/release.tar.gz; cp /tmp/sha.keep $DROP/release.sha256
setup && ok "second run" || no "second run"
sudo -u nobody ls $CLASS_ROOT >/dev/null 2>&1 && no "another account can read the class folder" || ok "class folder closed to others"
ls $CLASS_ROOT >/dev/null 2>&1 && no "the login account can read the class folder" || ok "class folder closed to the login account"
cat $STATUS/update.txt $STATUS/backup.txt
sudo launchctl bootstrap system /Library/LaunchDaemons/com.tlda.class.update.plist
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
nk() { echo "${1:-yes}" | sudo sh $LIB/setup.sh --new-key; }
key() { sudo cat $CLASS_ROOT/config/token | shasum; }
hash_of() { db "select token_hash from instructors where id='realcourse:i'"; }
before=$(key)
nk && no "new key with no real course" || ok "new key refused before the real courses exist"
db "insert into courses(id,title,preferred_name) values('realcourse','pretend real','Nobody'); insert into instructors(id,course_id,display_name,token_hash) values('realcourse:i','realcourse','Made Up','oldhash'); insert into instructors(id,course_id,display_name,token_hash) values('zz-rehearsal:i','zz-rehearsal','Made Up','oldhash2'); insert into classroom_passkeys(id,course_id,principal_type,principal_id,user_handle,credential_id,rp_id,public_key_jwk,alg,label,created_at) values('z','zz-rehearsal','instructor','zz-rehearsal:i','u','c','r','{}',-7,'made up','2027-01-01')" && ok "made-up instructors added" || no "could not add instructors"
nk && no "new key with a passkey on the test course only" || ok "new key refused while a real course has no passkey"
db "insert into classroom_passkeys(id,course_id,principal_type,principal_id,user_handle,credential_id,rp_id,public_key_jwk,alg,label,created_at) values('k','realcourse','instructor','realcourse:i','u2','c2','r','{}',-7,'made up','2027-01-01'); insert into instructor_browser_sessions(id,instructor_id,session_token_hash,created_at) values('s','realcourse:i','sess','2027-01-01'); insert into instructor_browser_handoffs(id,instructor_id,transfer_code_hash,created_at,expires_at) values('h','realcourse:i','code','2027-01-01','2099-01-01')" || no "could not add a passkey"
nk no && no "new key without confirmation" || ok "new key needs a yes"
[ "$(key)" = "$before" ] && [ "$(hash_of)" = oldhash ] && sudo test ! -f $CLASS_ROOT/config/key-private && ok "the refusals changed nothing" || no "a refusal changed something"
nk && [ "$(key)" != "$before" ] && [ ! -f "$HOME/.config/tlda/class-server.token" ] && wait_up && ok "new key, agents' copy gone" || no "new key"
[ "$(hash_of)" != oldhash ] && [ "$(db "select count(*) from instructor_browser_sessions where revoked_at is null")" = 0 ] && [ "$(db "select count(*) from instructor_browser_handoffs where expires_at>'2090'")" = 0 ] && ok "instructor credential, sessions and links retired" || no "instructor access not retired"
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
