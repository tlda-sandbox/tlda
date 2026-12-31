#!/bin/bash
# The office end on a real Mac: users, ownership, firewall, sandbox, launchd,
# and the line to a box. Changes the Mac it runs on (users, services, firewall
# rules), so run it on a disposable one. Run as an ordinary user who can sudo
# without a password; every check of that user's reach is made without sudo.
set -u
cd "$(dirname "$0")/.."
declare -a probes
R=/Library/tlda-claude-door O=$R/app/claude-door/office N=$R/app/bin/node T=$(mktemp -d) fails=0
TLDA=5176 FRONT=5199 HOSTIP=$(ipconfig getifaddr en0) TAILNET=100.64.9.9 TAILNET2=100.100.100.100 NAME=door.example.org
chmod 755 "$T"
check() { local want=$1 name=$2 got; shift 2; got=$("$@" 2>&1); if [[ "$got" == $want ]]; then echo "ok - $name"; else echo "not ok - $name"; echo "    wanted: $want"; echo "    got: ${got:0:600}"; fails=$((fails + 1)); fi; }
within() { perl -e 'alarm shift; exec @ARGV' "$@"; }
# Can this caller open a connection? Prints open or shut.
plain() { if nc -z -G 2 -w 2 "$1" "$2" >/dev/null 2>&1; then echo open; else echo shut; fi; }
as() { local user=$1; shift; if sudo -u "$user" nc -z -G 2 -w 2 "$1" "$2" >/dev/null 2>&1; then echo open; else echo shut; fi; }
door_in() { within 6 sudo $O/confined.sh door $N -e "const s=require('net').connect($2,'$1');const e=x=>{console.log(x);process.exit()};s.on('connect',()=>e('open'));s.on('error',x=>e('shut '+x.code));setTimeout(()=>e('shut timeout'),2500)"; }
# The line and the certificate are asked through the one program each may run
# that opens connections: another would be stopped before it tried.
# A program can connect and then fail or time out for its own reasons. That is a
# leak, so any sign of a connection counts as open before anything else is read.
said() { [ "$2" = open ] && { echo open; return; }; case "$1" in *'peration not permitted'*) echo 'not permitted' ;; '' | *'timed out'* | *timeout*) echo timeout ;; *) echo "$2" ;; esac; }
line_in() { local out; out=$(within 5 sudo $O/confined.sh line /usr/bin/ssh -v -F none -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=3 -p "$2" "x@$1" true 2>&1 | grep -E 'Connection established|not permitted|timed out|refused|Could not|denied|banner|closed|reset'); said "$out" "$(grep -qE 'Connection established|denied|banner|closed|reset' <<< "$out" && echo open || echo "other: $out")"; }
# lego tries for half a minute before it says why it failed, so all its probes
# run together. Still trying at the end means nothing ever answered.
cert_probe() {
  local host=$1 out; case $host in *:*) host="[$host]" ;; esac
  out=$(within 45 sudo $O/confined.sh certificate $R/app/bin/lego --accept-tos --server "https://$host:$2/directory" --email a@example.org --dns cloudflare --domains x.example.org --path "$R/certificates/probe-$3" run 2>&1 | grep 'Could not create client' | tail -1)
  case $out in *'peration not permitted'*) echo 'not permitted' ;; '' | *'i/o timeout'* | *'operation timed out'*) echo timeout ;; *'dial tcp'*) echo "other: $out" ;; *) echo open ;; esac
}
cert_all() { # <what a blocked one may say> <place...>
  local want=$1 before place n=0; shift; before=$(accepted)
  for place; do n=$((n + 1)); cert_probe $place $n > "$T/cert-$n" & probes[n]=$!; done; wait "${probes[@]}"; n=0
  for place; do n=$((n + 1)); if [ "$place" = '1.1.1.1 443' ]; then check open 'certificate -> a public web server' cat "$T/cert-$n"; else check "$want" "certificate -/-> $place" cat "$T/cert-$n"; fi; done
  if [ "$(accepted)" = "$before" ]; then echo 'ok - the other end accepted nothing from it'; else echo 'not ok - the other end accepted a connection from the certificate part'; fails=$((fails + 1)); fi
}

echo "# $(sw_vers -productVersion) $(uname -m)"
check '*can be changed without the administrator password*' 'it refuses to install from a checkout' sudo claude-door/office/install.sh
# What the line in the guide does: root unpacks a commit into a folder of its own.
SRC=$(sudo mktemp -d /private/var/root/source.XXXXXX); if [ -n "${GITHUB_SHA:-}" ]; then sudo sh -c "cd $SRC && curl -fsSL https://github.com/$GITHUB_REPOSITORY/archive/$GITHUB_SHA.tar.gz | tar xz --strip-components 1"; else git archive HEAD | sudo tar x -C "$SRC"; fi
sudo $SRC/claude-door/office/install.sh || exit 1
sudo chgrp staff $SRC/claude-door/door.mjs; check '*door.mjs can be changed*' 'or from a copy with one loose file' sudo $SRC/claude-door/office/install.sh; sudo chgrp wheel $SRC/claude-door/door.mjs
check '*PRIVATE KEY*' 'it made its own key for the line' sudo cat $R/etc/line_key
check '*ermission denied*' 'which the everyday user cannot read' cat $R/etc/line_key

# --- what the parts talk to: tlda, the front door, a box, and a tailnet address
for address in $TAILNET $TAILNET2; do sudo ifconfig lo0 alias $address 255.255.255.255; done
# These write down every connection they accept, so "blocked" is also what the
# other end saw and not only what the caller said.
touch "$T/accepted"
listener="const n=require('net'),f=require('fs');n.createServer(s=>{f.appendFileSync(process.argv[2],process.argv[1]+' ');s.on('error',()=>{});setTimeout(()=>s.end('HTTP/1.0 200 OK\r\n\r\n'),300)}).listen(+process.argv[1],'::')"
$N -e "$listener" $TLDA "$T/accepted" & sudo $N -e "$listener" 443 "$T/accepted" &
accepted() { wc -c < "$T/accepted" | tr -d ' '; }
# blocked <what the caller may say> <name> <probe...>
blocked() { local before; before=$(accepted); check "$@"; sleep 0.2; [ "$(accepted)" = "$before" ] || { echo "not ok - $2: the other end accepted a connection"; fails=$((fails + 1)); }; }
openssl rand -hex 32 | tr -d '\n' > "$T/upstream_token"
FRONT_DOOR_PORT=$FRONT FRONT_DOOR_TOKEN_FILE=$T/upstream_token FRONT_DOOR_UPSTREAM=http://127.0.0.1:$TLDA $N scripts/hosted-front-door.mjs > "$T/front.log" 2>&1 &
for name in line_key box_host_key; do ssh-keygen -q -t ed25519 -N '' -C '' -f "$T/$name"; done
sed -e "s|^ListenAddress.*|ListenAddress $HOSTIP\nPort 2222|" -e "s|/run/sshd/host_key|$T/box_host_key|" -e "s|/run/sshd/authorized_keys|$T/authorized_keys|" -e "s|AllowUsers line|AllowUsers $USER|" -e 's/^LogLevel.*/LogLevel VERBOSE\nStrictModes no\nUsePAM no/' claude-door/box/sshd_config > "$T/sshd_config"
echo "restrict,port-forwarding,permitlisten=\"127.0.0.1:8444\" $(cat "$T/line_key.pub")" > "$T/authorized_keys"
sudo /usr/sbin/sshd -D -E "$T/sshd.log" -f "$T/sshd_config" &
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$T/$NAME.key" -out "$T/$NAME.crt" -days 2 -subj "/CN=$NAME" -addext "subjectAltName=DNS:$NAME" 2>/dev/null

cat > "$T/door.env" <<ENV
DOOR_NAME=$NAME
PRIVATE_URL=https://signin.example-tailnet.ts.net
PRIVATE_PORT=8452
FRONT_DOOR_PORT=$FRONT
BOX_ADDRESS=$HOSTIP
ACME_EMAIL=a@example.org
ACME_SERVER=https://acme.invalid/directory
ENV
echo unused > "$T/dns_token"
mkdir "$T/prepared"; cp "$T/door.env" "$T/box_host_key.pub" "$T/upstream_token" "$T/prepared/"
for file in line_key dns_token; do sudo cp "$T/$file" $R/etc/; done
sudo mkdir -p $R/certificates/certificates $R/certificates/accounts; echo account | sudo tee $R/certificates/accounts/key >/dev/null; sudo cp "$T/$NAME.crt" "$T/$NAME.key" $R/certificates/certificates/
sudo chown -R _claudecert:_claudedoor $R/certificates; sudo chmod 750 $R/certificates/certificates; sudo chmod 640 $R/certificates/certificates/$NAME.crt $R/certificates/certificates/$NAME.key; sudo chmod 700 $R/certificates/accounts
check 'Installed.*' 'installing with the prepared folder' sudo $SRC/claude-door/office/install.sh "$T/prepared"

# The owner may do this from a laptop: the token is asked for over ssh, is not
# shown, and arrives whole.
token=cfut_Ab-9_$(openssl rand -hex 18)
sed -e "s|^HostKey.*|HostKey $T/box_host_key|" -e "s|^AuthorizedKeysFile.*|AuthorizedKeysFile $T/laptop.pub|" <<< "$(printf 'Port 2223\nListenAddress 127.0.0.1\nHostKey x\nAuthorizedKeysFile x\nStrictModes no\nUsePAM no\nPasswordAuthentication no\n')" > "$T/laptop_sshd"
ssh-keygen -q -t ed25519 -N '' -C '' -f "$T/laptop"
sudo /usr/sbin/sshd -D -E "$T/laptop.log" -f "$T/laptop_sshd" & sleep 1
sudo rm "$R/etc/dns_token"
over_ssh=$(TOKEN=$token /usr/bin/expect -c "
  set timeout 150
  spawn ssh -tt -F none -i $T/laptop -o IdentitiesOnly=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -p 2223 $USER@127.0.0.1 {sudo $SRC/claude-door/office/install.sh $T/prepared}
  expect {Paste the Cloudflare token} { send -- \"\$env(TOKEN)\r\" }
  expect eof" 2>&1)
check '*Paste the Cloudflare token*Installed.*ssh-ed25519*' 'installing over ssh asks for the token' echo "$over_ssh"
if [[ "$over_ssh" == *"$token"* ]]; then echo 'not ok - the token was shown'; fails=$((fails + 1)); else echo 'ok - without showing it'; fi
check "$token" 'and it arrived whole' sudo cat $R/etc/dns_token
check '*ermission denied*' 'where the everyday user cannot read it' cat $R/etc/dns_token
echo unused | sudo tee $R/etc/dns_token >/dev/null
sudo cp "$T/line_key" $R/etc/line_key
check 'Installed.*' 'installing again keeps the settings' sudo $SRC/claude-door/office/install.sh
check "DOOR_NAME=$NAME*" 'they are still there' cat $R/etc/door.env
sudo sed -i '' "s|line@|$USER@|" $O/line.sh # the box here logs in as this user

sudo pfctl -d 2>/dev/null
check '*Open.' 'it opens, turning the firewall on itself' sudo $R/door start
through_box() { for _ in $(seq 20); do curl -s --max-time 3 --haproxy-protocol --haproxy-clientip 160.79.104.10 --cacert "$T/$NAME.crt" --connect-to "$NAME:443:127.0.0.1:8444" "https://$NAME/.well-known/oauth-protected-resource/mcp" && return; sleep 1; done; }
check '*"resource":"https://door.example.org/mcp"*' 'a call reaches the door through the box and the line' through_box

before=$(pgrep -U _claudedoor node | head -1); sleep 12; check "$before" 'the door is left running while its rules hold' pgrep -U _claudedoor node
echo '# 1. what an agent running as the everyday user can do'
for file in etc/upstream_token etc/line_key etc/dns_token data/door.db certificates/certificates/$NAME.key log/door.log; do check '*Permission denied*' "cannot read $file" cat $R/$file; done
for file in app/claude-door/door.mjs app/claude-door/office/part.sh app/claude-door/office/door.sb app/bin/node etc/door.env door; do if [ -w $R/$file ] || [ -w "$(dirname $R/$file)" ]; then echo "not ok - can change $file"; fails=$((fails + 1)); else echo "ok - cannot change $file"; fi; done
if [ -w /Library/LaunchDaemons/com.tlda.claude-door.door.plist ] || [ -w /Library/LaunchDaemons ]; then echo 'not ok - can change its service'; fails=$((fails + 1)); else echo 'ok - cannot change its service'; fi
for command in add-passkey connect cut status; do check '*needs the administrator password*' "cannot run $command" $R/door $command; done
launchctl bootout system/com.tlda.claude-door.door >/dev/null 2>&1; check '*state = running*' 'cannot stop its service' launchctl print system/com.tlda.claude-door.door
kill -9 "$(pgrep -U _claudedoor node | head -1)" 2>/dev/null && { echo 'not ok - can kill the door'; fails=$((fails + 1)); } || echo 'ok - cannot kill the door'

for file in etc/upstream_token etc/line_key etc/dns_token; do check '??*' "control: $file is there, with the password" sudo cat $R/$file; done >"$T/controls"; grep -E '^(ok|not ok)' "$T/controls"

echo '# a part that has been taken over cannot read what belongs to another'
theirs() { local user=$1 file; shift; for file; do check '*Permission denied*' "$user cannot read $file" sudo -u $user cat $R/$file; done; }
theirs _claudedoor etc/line_key etc/dns_token certificates/accounts/key
theirs _claudeline etc/upstream_token etc/dns_token data/door.db certificates/certificates/$NAME.key
theirs _claudecert etc/upstream_token etc/line_key data/door.db
check '??*' 'control: the door can read its own' sudo -u _claudedoor cat $R/etc/upstream_token >/dev/null

echo '# 2. what each part can reach. First, that the same places can be reached at all'
for place in "127.0.0.1 $TLDA" "127.0.0.1 $FRONT" "$HOSTIP $TLDA" "$TAILNET 443" "$TAILNET2 443" "::1 $TLDA" "::1 443" "127.0.0.1 443" "$HOSTIP 443" "$HOSTIP 2222" "1.1.1.1 443"; do check open "control: $place" plain $place; done
n=$(accepted); plain 127.0.0.1 $TLDA >/dev/null; sleep 0.4; if [ "$(accepted)" -gt "$n" ]; then echo 'ok - control: the other end does record a connection'; else echo 'not ok - control: the other end records nothing'; fails=$((fails + 1)); fi
check open 'door -> front door' door_in 127.0.0.1 $FRONT
for place in "127.0.0.1 $TLDA" "$HOSTIP $TLDA" "$TAILNET 443" "$TAILNET2 443" "$HOSTIP 2222" "1.1.1.1 443" "127.0.0.1 22" "::1 $TLDA"; do blocked 'shut*' "door -/-> $place" door_in $place; done
check open 'line -> box' line_in $HOSTIP 2222
for place in "127.0.0.1 $TLDA" "127.0.0.1 $FRONT" "127.0.0.1 8452" "$TAILNET 443" "$TAILNET2 443" "::1 $TLDA" "1.1.1.1 443"; do blocked '*not permitted*' "line -/-> $place" line_in $place; done
cert_all '[nt][oi][tm]*' "1.1.1.1 443" "127.0.0.1 $TLDA" "127.0.0.1 $FRONT" "127.0.0.1 443" "$HOSTIP 443" "$TAILNET 443" "$TAILNET2 443" "::1 $TLDA" "::1 443"

echo '# 3. each limit alone. The firewall, without the sandbox:'
check open 'door -> front door' as _claudedoor 127.0.0.1 $FRONT
for place in "127.0.0.1 $TLDA" "$HOSTIP $TLDA" "$TAILNET 443" "$TAILNET2 443" "1.1.1.1 443" "::1 $TLDA"; do blocked shut "door -/-> $place" as _claudedoor $place; done
for place in "127.0.0.1 $TLDA" "127.0.0.1 $FRONT" "127.0.0.1 8452" "1.1.1.1 443" "$TAILNET 443" "$TAILNET2 443" "::1 $TLDA"; do blocked shut "line -/-> $place" as _claudeline $place; done
for place in "127.0.0.1 $TLDA" "127.0.0.1 443" "$HOSTIP 443" "$TAILNET 443" "$TAILNET2 443" "::1 $TLDA" "::1 443"; do blocked shut "certificate -/-> $place" as _claudecert $place; done
check open 'certificate -> a public web server' as _claudecert 1.1.1.1 443
echo '# the sandbox, without the firewall:'
for part in line certificate door; do sudo launchctl bootout system/com.tlda.claude-door.$part; done; sleep 1
sudo pfctl -a com.apple/tlda-claude-door -F rules 2>/dev/null
check open 'control: the firewall no longer stops it' as _claudedoor 127.0.0.1 $TLDA
for place in "127.0.0.1 $TLDA" "$HOSTIP $TLDA" "$TAILNET 443" "1.1.1.1 443"; do blocked 'shut EPERM' "door -/-> $place" door_in $place; done
for place in "127.0.0.1 $TLDA" "127.0.0.1 $FRONT" "127.0.0.1 8452" "::1 $TLDA" "1.1.1.1 443"; do blocked '*not permitted*' "line -/-> $place" line_in $place; done
cert_all 'not permitted' "1.1.1.1 443" "127.0.0.1 $TLDA" "127.0.0.1 443" "::1 $TLDA" "::1 443"

echo '# 4. starting, and losing the firewall while running'
sudo pfctl -d 2>/dev/null
check '*Open.' 'it opens again with the firewall off beforehand' sudo $R/door start
check shut 'the rules are back' as _claudedoor 127.0.0.1 $TLDA
# With all three running, whichever notices first puts the rules back for all.
sudo pfctl -a com.apple/tlda-claude-door -F rules 2>/dev/null
check open 'control: the rules are gone' as _claudedoor 127.0.0.1 $TLDA
sleep 8; check shut 'within 8 seconds they are back' as _claudedoor 127.0.0.1 $TLDA
# Alone, the door has to notice for itself, stop, and return only with them.
for part in line certificate; do sudo launchctl bootout system/com.tlda.claude-door.$part; done; sleep 1
before=$(pgrep -U _claudedoor node | head -1); sudo pfctl -a com.apple/tlda-claude-door -F rules 2>/dev/null; sleep 7
if [ -n "$before" ] && sudo grep -q 'door: stopped: the firewall rules are no longer in force' $R/log/door.log && ! ps -p "$before" >/dev/null; then echo 'ok - alone, the door stops without the rules'; else echo 'not ok - the door ran on without the rules'; fails=$((fails + 1)); fi
sleep 9; check shut 'and comes back only with them' as _claudedoor 127.0.0.1 $TLDA
check '??*' 'it did come back' pgrep -U _claudedoor node
# The certificate program is there only while it works, and goes at once.
sudo launchctl bootout system/com.tlda.claude-door.door
check '' 'the certificate program is not running between renewals' pgrep -U _claudecert
sudo mv $R/certificates/certificates/$NAME.crt $R/certificates/held.crt
sudo launchctl bootstrap system /Library/LaunchDaemons/com.tlda.claude-door.certificate.plist
for _ in $(seq 60); do pgrep -U _claudecert lego >/dev/null && break; sleep 0.1; done
check '??*' 'control: it is running now' pgrep -U _claudecert lego
sudo pfctl -a com.apple/tlda-claude-door -F rules 2>/dev/null; sleep 1.5
check '' 'without the rules it is gone within a second and a half' pgrep -U _claudecert
if sudo grep -q 'certificate: stopped: the firewall rules' $R/log/certificate.log; then echo 'ok - because its rules went'; else echo 'not ok - it ended for another reason'; fails=$((fails + 1)); fi
sudo mv $R/certificates/held.crt $R/certificates/certificates/$NAME.crt
sudo $R/door start >/dev/null

echo '# the commands'
sudo mkdir -p $R/certificates/accounts/acme.invalid/a@example.org
echo '{"email":"a@example.org","registration":{"body":{},"uri": "https://acme.invalid/acct/42"}}' | sudo tee $R/certificates/accounts/acme.invalid/a@example.org/account.json >/dev/null
# A stand-in for Cloudflare that remembers what it is asked to add.
cat > "$T/cloudflare.mjs" <<'JS'
import http from 'node:http'
const records = []
http.createServer((req, res) => {
  let body = ''; req.on('data', c => { body += c }).on('end', () => {
    const url = new URL(req.url, 'http://x'), send = result => res.end(JSON.stringify({ success: true, errors: [], result }))
    if (req.headers.authorization !== 'Bearer unused') return res.end(JSON.stringify({ success: false, errors: [{ message: 'Invalid access token' }] }))
    if (url.pathname === '/zones') return send(url.searchParams.get('name') === 'example.org' ? [{ id: 'z1' }] : [])
    if (req.method === 'POST') { records.push(JSON.parse(body)); return send({ id: 'new' }) }
    if (url.pathname === '/records') return res.end(JSON.stringify(records))
    send(records.filter(r => r.type === url.searchParams.get('type') && r.name === url.searchParams.get('name')).map((r, i) => ({ id: `r${i}` })))
  })
}).listen(5198, '127.0.0.1')
JS
$N "$T/cloudflare.mjs" & sleep 1
printf 'CLOUDFLARE_API=http://127.0.0.1:5198\nONCE=1\n' | sudo tee -a $R/etc/door.env >/dev/null
check '*lock: NOT IN PLACE*Universal SSL*' 'address does not take its own word for it' sudo $R/door address
sudo $R/door address >/dev/null 2>&1 # a second time adds nothing
records() { curl -s -H 'Authorization: Bearer unused' http://127.0.0.1:5198/records | $N -e "let t='';process.stdin.on('data',c=>t+=c).on('end',()=>console.log(JSON.parse(t).map(r=>r.type+' '+(r.data?r.data.tag+' '+r.data.value:r.content+' '+r.proxied)).join('|')))"; }
check "A $HOSTIP false|CAA issue letsencrypt.org; validationmethods=dns-01; accounturi=https://acme.invalid/acct/42|CAA issuewild ;" 'and has added exactly the three records' records
check '*Code: ?????-?????*' 'add-passkey prints a code' sudo $R/door add-passkey
check 'Press Connect*' 'connect' sudo $R/door connect
check '*Closed.*Ended 0 sign-in*' 'cut' sudo $R/door cut
check shut 'nothing listens after a cut' plain 127.0.0.1 8453
check '*com.tlda.claude-door.line" => disabled*' 'a cut lasts through a restart' launchctl print-disabled system
check '*line: stopped*door: stopped*' 'status says so' sudo $R/door status

if [ $fails -gt 0 ]; then echo "--- logs"; for f in door line certificate; do echo "[$f]"; sudo tail -15 $R/log/$f.log; done; sudo tail -8 "$T/sshd.log"; sudo pfctl -a com.apple/tlda-claude-door -s rules; log show --last 4m --predicate 'sender == "Sandbox"' --style compact 2>/dev/null | grep -E 'Sandbox: (node|ssh|lego|bash|sh|env|sleep|cut|chmod)\(.*deny' | awk '{$1=$2=$3=$4="";print}' | sort | uniq -c | sort -rn | head -40; fi
echo "# failed: $fails"; exit $((fails > 0))
