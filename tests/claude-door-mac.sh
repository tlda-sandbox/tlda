#!/bin/bash
# The door on a real Mac: users, ownership, firewall, sandbox, launchd, and a
# stand-in tailnet. Changes the Mac it runs on (users, services, firewall rules,
# an interface), so run it on a disposable one. Run as an ordinary user who can
# sudo without a password; every check of that user's reach is made without sudo.
set -u
cd "$(dirname "$0")/.."
R=/Library/tlda-claude-door O=$R/app/claude-door/office N=$R/app/bin/node T=$(mktemp -d) fails=0
TLDA=5176 FRONT=5199 HOSTIP=$(ipconfig getifaddr en0) SERVER=100.100.0.2 OTHER=100.99.1.1 SERVER6=fd7a:115c:a1e0::2 NAME=door.example.org LOGIN=owner@example.org
EDGE=198.41.192.167
chmod 755 "$T"
# Says where it is stuck, and ends, if it takes far too long.
(sleep 720; echo 'not ok - still running after 12 minutes:'; ps -axo pid,ppid,etime,command | tail -40 | cut -c1-200; sudo tail -5 $R/log/*.log; kill -KILL $$) & watchdog=$!
no() { echo "not ok - $1"; fails=$((fails + 1)); }
check() { local want=$1 name=$2 got; shift 2; "$@" > "$T/said" 2>&1; got=$(cat "$T/said"); if [[ "$got" == $want ]]; then echo "ok - $name"; else no "$name"; echo "    wanted: $want"; echo "    got: ${got:0:600}"; fi; }
within() { perl -e 'alarm shift; exec @ARGV' "$@"; }
# Can this caller open a connection? Prints open or shut.
plain() { if nc -z -G 2 -w 2 "$1" "$2" >/dev/null 2>&1; then echo open; else echo shut; fi; }
as() { local user=$1; shift; if sudo -u "$user" nc -z -G 2 -w 2 "$1" "$2" >/dev/null 2>&1; then echo open; else echo shut; fi; }
door_in() { within 6 sudo $O/confined.sh door $N -e "const s=require('net').connect($2,'$1');const e=x=>{console.log(x);process.exit()};s.on('connect',()=>e('open'));s.on('error',x=>e('shut '+x.code));setTimeout(()=>e('shut timeout'),2500)"; }
# The tunnel is asked through the one program it may run. That program can
# connect and then fail for its own reasons, which is a leak: only a failure to
# connect counts as shut.
tunnel_in() {
  local host=$1 out; case $host in *:*) host="[$host]" ;; esac
  out=$(within 8 sudo $O/confined.sh tunnel $R/app/bin/cloudflared access login "https://$host:$2" 2>&1 | grep 'failed to get app info')
  case $out in *'connect: operation not permitted'*) echo 'shut EPERM' ;; '' | *'i/o timeout'* | *'operation timed out'*) echo 'shut timeout' ;; *'connect: '*) echo "other: $out" ;; *) echo open ;; esac
}
touch "$T/accepted" "$T/tailnet"
accepted() { cat "$T/accepted" "$T/tailnet" | wc -c | tr -d ' '; }
# blocked <what the caller may say> <name> <probe...>: and the other end saw nothing.
blocked() { local before; before=$(accepted); check "$@"; sleep 0.3; [ "$(accepted)" = "$before" ] || no "$2: the other end saw it: $(tail -1 "$T/tailnet") / $(tail -c 12 "$T/accepted")"; }

echo "# $(sw_vers -productVersion) $(uname -m)"
# What the line in the guide does: root unpacks a commit into a folder of its own.
SRC=$(sudo mktemp -d /private/var/root/source.XXXXXX); if [ -n "${GITHUB_SHA:-}" ]; then sudo sh -c "cd $SRC && curl -q -fsSL https://github.com/$GITHUB_REPOSITORY/archive/$GITHUB_SHA.tar.gz | tar xz --strip-components 1"; else git archive HEAD | sudo tar x -C "$SRC"; fi
# The installer is for Apple silicon. On an Intel Mac, which GitHub has more of,
# this copy of it fetches the makers' Intel programs; all else is the same.
[ "$(uname -m)" = arm64 ] || sudo sed -i '' -e 's/= arm64/= x86_64/' -e 's/darwin-arm64/darwin-x64/g' -e 's/cloudflared-darwin-x64/cloudflared-darwin-amd64/' \
  -e 's/NODE_SHA=[a-f0-9]*/NODE_SHA=584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272/' -e 's/CLOUDFLARED_SHA=[a-f0-9]*/CLOUDFLARED_SHA=f64432dc7b116f78f70853900cc2bb2fd8bc2d9b38acd704b23dcdce2cacfa97/' $SRC/claude-door/office/install.sh
sudo cp -R "$SRC" "$T/checkout"; sudo chown -R "$USER" "$T/checkout"
check '*can be changed without the administrator password*' 'it refuses to install from a checkout' sudo "$T/checkout/claude-door/office/install.sh"
touch "$T/started"; mkdir "$T/prepared"; openssl rand -hex 32 | tr -d '\n' > "$T/prepared/upstream_token"
cat > "$T/prepared/door.env" <<ENV
DOOR_NAME=$NAME
PRIVATE_URL=https://signin.example-tailnet.ts.net
PRIVATE_PORT=8452
OWNER_LOGIN=$LOGIN
FRONT_DOOR_ADDRESS=$SERVER
FRONT_DOOR_PORT=$FRONT
ENV
echo '# the installer trusts nothing the everyday user can write'
echo "# sudo passes on: $(PATH="$T/bin:$PATH" sudo sh -c 'echo "HOME=$HOME PATH=$PATH"')"
printf 'output = "%s/curlrc-was-read"\n' "$T" > ~/.curlrc
bad() { rm -rf "$T/bad"; cp -R "$T/prepared" "$T/bad"; }
check '*still needed*door.env upstream_token*' 'it says what is missing' sudo $SRC/claude-door/office/install.sh
bad; echo "touch $T/ran-as-root" >> "$T/bad/door.env"; check '*not one of the settings*' 'a command among the settings is refused' sudo $SRC/claude-door/office/install.sh "$T/bad"
bad; echo "OWNER_LOGIN=\$(touch $T/ran-as-root)" >> "$T/bad/door.env"; check '*does not have the right form*' 'and inside a value' sudo $SRC/claude-door/office/install.sh "$T/bad"
bad; echo FRONT_DOOR_ADDRESS=100.200.0.1 >> "$T/bad/door.env"; check '*FRONT_DOOR_ADDRESS does not have the right form*' 'so is an address outside the tailnet' sudo $SRC/claude-door/office/install.sh "$T/bad"
bad; echo FRONT_DOOR_PORT=443 >> "$T/bad/door.env"; check "*tlda's own port*" 'tlda itself is refused as the entrance' sudo $SRC/claude-door/office/install.sh "$T/bad"
echo secret-of-root | sudo tee /private/var/root/secret >/dev/null; sudo chmod 600 /private/var/root/secret
bad; ln -sf /private/var/root/secret "$T/bad/door.env"; check '*ermission denied*' 'a link to a file of root is not followed' sudo $SRC/claude-door/office/install.sh "$T/bad"
check '' 'nothing of it was copied' sudo grep -rl secret-of-root $R
if [ -e "$T/ran-as-root" ]; then no 'a prepared file ran as root'; else echo 'ok - nothing in the prepared files ran'; fi
check 'Installed, with these settings*'"$NAME"'*'"$LOGIN"'*'"$SERVER port $FRONT"'*' 'installing with the prepared folder' sudo $SRC/claude-door/office/install.sh "$T/prepared"
[ -x $R/app/bin/cloudflared ] || { sudo $SRC/claude-door/office/install.sh "$T/prepared"; exit 1; }
sudo chgrp staff $SRC/claude-door/door.mjs; check '*door.mjs can be changed*' 'it refuses a copy with one loose file' sudo $SRC/claude-door/office/install.sh; sudo chgrp wheel $SRC/claude-door/door.mjs
check '*Authority=Developer ID Application: Cloudflare Inc.*' 'cloudflared is signed by Cloudflare' codesign -dvv $R/app/bin/cloudflared
check '' 'and the signature holds' codesign --verify --strict $R/app/bin/cloudflared

# --- what the parts talk to: tlda and its front door here, and a tailnet.
listener="const n=require('net'),f=require('fs');n.createServer(s=>{f.appendFileSync(process.argv[2],process.argv[1]+' ');s.on('error',()=>{});setTimeout(()=>s.end('HTTP/1.0 200 OK\r\n\r\n'),300)}).listen(+process.argv[1],'::')"
for port in $TLDA $FRONT 8080; do $N -e "$listener" $port "$T/accepted" & done
sudo python3 tests/claude-door-tailnet.py "$T/tailnet" > "$T/tun" &
for _ in $(seq 40); do [ -s "$T/tun" ] && break; sleep 0.5; done
check 'utun*' 'control: there is a tailnet interface' cat "$T/tun"
check "*interface: $(cat "$T/tun")*" 'control: and the server is behind it' route -n get $SERVER

echo '# the tunnel is made at Cloudflare with a token that is not kept'
cat > "$T/cloudflare.mjs" <<'JS'
import http from 'node:http'
const records = [], asked = []
http.createServer((req, res) => {
  let body = ''; req.on('data', c => { body += c }).on('end', () => {
    const url = new URL(req.url, 'http://x'), send = result => res.end(JSON.stringify({ success: true, errors: [], result }))
    if (url.pathname === '/asked') return res.end(asked.join('|'))
    if (url.pathname === '/taken') { records.push({ content: 'elsewhere.example.org' }); return res.end() }
    if (url.pathname === '/clear') { records.length = 0; return res.end() }
    if (req.headers.authorization !== 'Bearer cfut_right-1') return res.end(JSON.stringify({ success: false, errors: [{ message: 'Invalid access token' }] }))
    if (url.pathname === '/zones') return send(url.searchParams.get('name') === 'example.org' ? [{ id: 'z1', account: { id: 'a1' } }] : [])
    if (req.method === 'GET') return send(records)
    const sent = JSON.parse(body)
    if (url.pathname === '/accounts/a1/cfd_tunnel') { asked.push(`tunnel ${sent.config_src}`); return send({ id: 'x', credentials_file: { AccountTag: 'f'.repeat(32), TunnelID: '11111111-2222-4333-8444-555555555555', TunnelName: sent.name, TunnelSecret: Buffer.alloc(32, 7).toString('base64') } }) }
    if (url.pathname === '/zones/z1/dns_records') { asked.push(`${sent.type} ${sent.name} ${sent.content} ${sent.proxied}`); records.push(sent); return send({ id: 'new' }) }
    res.statusCode = 404; res.end('{}')
  })
}).listen(5198, '127.0.0.1')
JS
$N "$T/cloudflare.mjs" & sleep 1
address() { printf '%s\n' "$1" | sudo env CLOUDFLARE_API=http://127.0.0.1:5198 $R/door address; }
check '*Cloudflare refused GET /zones: Invalid access token*' 'a wrong token is refused in words' address cfut_wrong
check '*not a Cloudflare token*' 'and so is something that is no token' address 'x"; url = "http://evil'
curl -q -s http://127.0.0.1:5198/taken; check '*already points at elsewhere.example.org. Nothing was changed.' 'an address in use is left alone' address cfut_right-1; curl -q -s http://127.0.0.1:5198/clear
check "*address: $NAME leads to this computer's tunnel" 'address' address cfut_right-1
check "*address: $NAME leads to this computer's tunnel" 'a second time' address cfut_right-1
check "tunnel local|CNAME $NAME 11111111-2222-4333-8444-555555555555.cfargotunnel.com true" 'it made one tunnel and one record' curl -q -s http://127.0.0.1:5198/asked
check '' 'the token is nowhere on this computer' sudo find $R /private/var/root /private/tmp /private/var/folders/zz -type f -newer "$T/started" -size -2000k -exec grep -sl cfut_right {} +
hidden=$(TOKEN=cfut_right-1 /usr/bin/expect -c "
  set timeout 60
  spawn sudo env CLOUDFLARE_API=http://127.0.0.1:5198 $R/door address
  expect {Paste the Cloudflare token} { send -- \"\$env(TOKEN)\r\" }
  expect eof" 2>&1)
check "*Paste the Cloudflare token*leads to this computer's tunnel*" 'typed in a terminal' echo "$hidden"
if [[ "$hidden" == *cfut_right* ]]; then no 'the token was shown'; else echo 'ok - without being shown'; fi

sudo pfctl -d 2>/dev/null
check 'Open.*outside: *does not reach the door yet*' 'it opens, turning the firewall on itself, and says what it cannot confirm' sudo env OUTSIDE_TRIES=1 $R/door start
ask() { curl -q -s --max-time 5 -H "Host: ${3:-$NAME}" -H "cf-connecting-ip: $1" "http://127.0.0.1:8453$2"; }
check '*"resource":"https://door.example.org/mcp"*' 'the door answers Claude' ask 160.79.104.10 /.well-known/oauth-protected-resource/mcp
check "*Claude's servers only*" 'and nobody else' ask 203.0.113.9 /.well-known/oauth-protected-resource/mcp
check '*"not found"*' 'and refuses an unknown Host' ask 160.79.104.10 /.well-known/oauth-protected-resource/mcp other.example.org

if [ -e "$T/curlrc-was-read" ]; then no "a command of root read the everyday user's .curlrc"; else echo "ok - no command of root read the everyday user's .curlrc"; fi; rm -f ~/.curlrc

echo '# 1. what an agent running as the everyday user can do'
for file in etc/upstream_token etc/tunnel.json data/door.db log/door.log; do check '*Permission denied*' "cannot read $file" cat $R/$file; check '??*' "control: $file is there, with the password" sudo head -c 16 $R/$file; done
for file in app/claude-door/door.mjs app/claude-door/office/part.sh app/claude-door/office/door.sb app/bin/node app/bin/cloudflared etc/door.env etc/tunnel.yml door; do if [ -w $R/$file ] || [ -w "$(dirname $R/$file)" ]; then no "can change $file"; else echo "ok - cannot change $file"; fi; done
if [ -w /Library/LaunchDaemons/com.tlda.claude-door.door.plist ] || [ -w /Library/LaunchDaemons ]; then no 'can change its service'; else echo 'ok - cannot change its service'; fi
for command in add-passkey confirm-passkey connect gemini cut status address; do check '*needs the administrator password*' "cannot run $command" $R/door $command; done
launchctl bootout system/com.tlda.claude-door.door >/dev/null 2>&1; check '*state = running*' 'cannot stop its service' launchctl print system/com.tlda.claude-door.door
if kill -9 "$(pgrep -U _claudedoor node | head -1)" 2>/dev/null; then no 'can kill the door'; else echo 'ok - cannot kill the door'; fi
private() { curl -q -s --max-time 5 "$@" http://127.0.0.1:8452/save-passkey; }
check '*only on the owner*' 'the sign-in page is refused without the owner'"'"'s login' private
check '*only on the owner*' 'and through Funnel' private -H "tailscale-user-login: $LOGIN" -H 'tailscale-funnel-request: ?1'
check '*Save a passkey*' 'control: the owner gets it' private -H "tailscale-user-login: $LOGIN"
echo '# a part that has been taken over cannot read what belongs to the other'
check '*Permission denied*' 'the door cannot read the tunnel key' sudo -u _claudedoor cat $R/etc/tunnel.json
for file in etc/upstream_token data/door.db; do check '*Permission denied*' "the tunnel cannot read $file" sudo -u _claudetunnel cat $R/$file; done

echo readable-by-all > ~/world; chmod 644 ~/world; chmod o+x ~
door_reads() { within 6 sudo $O/confined.sh door $N -e "try{console.log(require('fs').readFileSync('$1','utf8'))}catch(e){console.log('shut '+e.code)}"; }
check readable-by-all 'control: any user can read this file' sudo -u _claudedoor cat ~/world
for file in ~/world /System/Volumes/Data$HOME/world; do check 'shut EPERM' "the door in its sandbox cannot read $file" door_reads $file; done

HERE="127.0.0.1 $TLDA|127.0.0.1 $FRONT|$HOSTIP $TLDA|::1 $TLDA|127.0.0.1 8080"
TAILNET="$SERVER 443|$SERVER $TLDA|$SERVER 22|$OTHER 443|$OTHER $FRONT"
each() { local IFS='|'; echo "$*" | tr '|' '\n'; }
# The tunnel above is made up, so Cloudflare's own server refuses it. That answer
# shows that the real program found Cloudflare and spoke to it from inside its walls.
for _ in $(seq 20); do sudo grep -q 'Register tunnel error from server side' $R/log/tunnel.log && break; sleep 2; done
check '??*' 'the tunnel program reaches Cloudflare and is refused by it, the tunnel being made up' sudo grep -m1 'Register tunnel error from server side' $R/log/tunnel.log
# Turned away, it restarts for ever, and each start makes root's own test call,
# which would be taken for a leak below. The rules stay, held by the door.
sudo launchctl bootout system/com.tlda.claude-door.tunnel; sleep 6

echo '# 2. the firewall alone, on the tailnet interface and on this computer'
while read -r place; do check open "control: $place" plain $place; done < <(each "$SERVER $FRONT" "$TAILNET" "$HERE" "1.1.1.1 443")
n=$(accepted); plain $SERVER6 443 >/dev/null; sleep 0.3; if [ "$(accepted)" -gt "$n" ]; then echo 'ok - control: IPv6 is seen at the other end'; else no 'control: IPv6 is not seen'; fi
n=$(accepted); echo x | nc -u -w 1 $SERVER 53; sleep 0.3; if [ "$(accepted)" -gt "$n" ]; then echo 'ok - control: UDP is seen at the other end'; else no 'control: UDP is not seen'; fi
check open 'door -> front door' as _claudedoor $SERVER $FRONT
while read -r place; do blocked shut "door -/-> $place" as _claudedoor $place; done < <(each "$TAILNET" "$HERE" "$SERVER6 443" "$SERVER6 $FRONT" "1.1.1.1 443")
while read -r place; do blocked shut "tunnel -/-> $place" as _claudetunnel $place; done < <(each "$SERVER $FRONT" "$TAILNET" "$HERE" "$SERVER6 443" "127.0.0.1 8452" "1.1.1.1 443" "1.1.1.1 53" "8.8.8.8 853" "$SERVER 853" "$SERVER 53" "$SERVER 7844")
check open "tunnel -> Cloudflare's name server" as _claudetunnel 1.1.1.1 853
check open 'tunnel -> door' as _claudetunnel 127.0.0.1 8453
check open 'tunnel -> Cloudflare' as _claudetunnel $EDGE 7844
for user in _claudedoor _claudetunnel; do n=$(accepted); echo x | sudo -u $user nc -u -w 1 $SERVER 53 2>/dev/null; sleep 0.3; if [ "$(accepted)" = "$n" ]; then echo "ok - $user -/-> UDP"; else no "$user sent UDP"; fi; done

echo '# 3. both limits together'
check open 'door -> front door' door_in $SERVER $FRONT
while read -r place; do blocked 'shut*' "door -/-> $place" door_in $place; done < <(each "$TAILNET" "$HERE" "$SERVER6 443" "1.1.1.1 443")
check open 'tunnel -> Cloudflare' tunnel_in $EDGE 7844
check open 'tunnel -> door' tunnel_in 127.0.0.1 8453
while read -r place; do blocked 'shut*' "tunnel -/-> $place" tunnel_in $place; done < <(each "$SERVER $FRONT" "$SERVER 443" "$OTHER 443" "127.0.0.1 $TLDA" "127.0.0.1 8452" "::1 $TLDA" "1.1.1.1 443")

echo '# 4. the sandbox alone'
for part in tunnel door; do sudo launchctl bootout system/com.tlda.claude-door.$part; done; sleep 2
sudo pfctl -a com.apple/tlda-claude-door -F rules 2>/dev/null
check open 'control: the firewall no longer stops it' as _claudedoor $SERVER 443
while read -r place; do blocked 'shut EPERM' "door -/-> $place" door_in $place; done < <(each "$SERVER 443" "$SERVER $TLDA" "$SERVER 22" "$OTHER 443" "$HERE" "$SERVER6 443" "1.1.1.1 443" | grep -v "127.0.0.1 $FRONT")
check open 'known: a sandbox cannot name a computer, so the same port elsewhere is open to it' door_in $OTHER $FRONT
while read -r place; do blocked 'shut EPERM' "tunnel -/-> $place" tunnel_in $place; done < <(each "$SERVER $FRONT" "$SERVER 443" "127.0.0.1 $TLDA" "127.0.0.1 8452" "::1 $TLDA" "1.1.1.1 443")

echo '# 5. starting, and losing the firewall while running'
sudo pfctl -d 2>/dev/null
check 'Open.*' 'it opens again with the firewall off beforehand' sudo env OUTSIDE_TRIES=1 $R/door start
check shut 'the rules are back' as _claudedoor $SERVER 443
# Alone, so that the door has to notice for itself, stop, and return with them.
sudo launchctl bootout system/com.tlda.claude-door.tunnel; sleep 1
before=$(pgrep -U _claudedoor node | head -1); sleep 7; check "$before" 'the door is left running while its rules hold' pgrep -U _claudedoor node
sudo pfctl -a com.apple/tlda-claude-door -F rules 2>/dev/null; sleep 7
if [ -n "$before" ] && sudo grep -q 'door: stopped: the firewall rules are no longer in force' $R/log/door.log && ! ps -p "$before" >/dev/null; then echo 'ok - the door stops without the rules'; else no 'the door ran on without the rules'; fi
sleep 12; check shut 'and comes back only with them' as _claudedoor $SERVER 443
check '??*' 'it did come back' pgrep -U _claudedoor node
sudo launchctl bootout system/com.tlda.claude-door.door; sleep 1
echo 'pass out quick proto tcp all user _claudedoor keep state' | sudo pfctl -a com.apple/000-test -f - 2>/dev/null
check open 'control: another rule lets it out first' as _claudedoor $SERVER 443
check '*the firewall does not hold*' 'it does not start when its rules are loaded but do not hold' within 8 sudo $O/part.sh door
sudo pfctl -a com.apple/000-test -F rules 2>/dev/null
for bad in server.example.org '100.100.0.2/8' '' '1;id'; do
  sudo sed -i '' "s|^FRONT_DOOR_ADDRESS=.*|FRONT_DOOR_ADDRESS=$bad|" $R/etc/door.env
  check '*FRONT_DOOR_ADDRESS*its settings cannot be used*' "it does not start with '$bad' for the server" within 5 sudo $O/part.sh door
done

echo '# 6. the server moves to this computer'
sudo sed -i '' 's|^FRONT_DOOR_ADDRESS=.*|FRONT_DOOR_ADDRESS=127.0.0.1|' $R/etc/door.env
echo SERVER_PORT=5999 | sudo tee -a $R/etc/door.env >/dev/null
check '*tlda does not answer at 127.0.0.1 port 5999*' 'it does not start when there is nothing to test the firewall against' within 5 sudo $O/part.sh door
sudo sed -i '' "s|^SERVER_PORT=.*|SERVER_PORT=$TLDA|" $R/etc/door.env
check 'Open.*' 'start takes up the new address' sudo env OUTSIDE_TRIES=1 $R/door start
sudo launchctl bootout system/com.tlda.claude-door.tunnel; sleep 6
check open 'door -> front door, now here' door_in 127.0.0.1 $FRONT
while read -r place; do blocked 'shut*' "door -/-> $place" door_in $place; done < <(each "127.0.0.1 $TLDA" "$HOSTIP $TLDA" "::1 $TLDA" "$SERVER $FRONT" "$SERVER 443" "$OTHER $FRONT")

echo '# 7. the commands'
sudo cp $R/etc/door.env $R/etc/kept; sudo sed -i '' 's|^FRONT_DOOR_ADDRESS=.*|FRONT_DOOR_ADDRESS=server|' $R/etc/door.env
check '*door: running*FRONT_DOOR_ADDRESS*' 'with a mistake in door.env, status still says what is running' sudo $R/door status
check '*Closed.*FRONT_DOOR_ADDRESS*sign-ins could not be ended*' 'and cut still closes' sudo $R/door cut
check '' 'nothing of it runs' pgrep -U _claudedoor,_claudetunnel
check '*FRONT_DOOR_ADDRESS*' 'and start refuses' sudo $R/door start
sudo mv $R/etc/kept $R/etc/door.env; check 'Open.*' 'with the file right again it opens' sudo env OUTSIDE_TRIES=1 $R/door start
check '*Code: ?????-?????*' 'add-passkey prints a code' sudo $R/door add-passkey
check '*not what a saved passkey shows*' 'a passkey nobody saved is not confirmed' sh -c "echo AAAA-AAAA | sudo $R/door confirm-passkey"
check 'Press Connect*' 'connect' sudo $R/door connect
check '*Closed.*Ended 0 sign-in*' 'cut' sudo $R/door cut
check shut 'nothing listens after a cut' plain 127.0.0.1 8453
check '*com.tlda.claude-door.tunnel" => disabled*' 'a cut lasts through a restart' launchctl print-disabled system
check '*tunnel: stopped*door: stopped*' 'status says so' sudo $R/door status

if [ $fails -gt 0 ]; then echo "--- logs"; for f in door tunnel; do echo "[$f]"; sudo tail -25 $R/log/$f.log; done; sudo cat $R/etc/tunnel.yml; sudo pfctl -a com.apple/tlda-claude-door -s rules; log show --last 6m --predicate 'sender == "Sandbox"' --style compact 2>/dev/null | grep -E 'Sandbox: (node|cloudflared|env)\(.*deny' | awk '{$1=$2=$3=$4="";print}' | sed -E 's/\([0-9]+\)//' | sort | uniq -c | sort -rn | head -40; fi

echo '# 8. taking it off'
check 'Removed from this computer.*' 'remove' sudo $R/door remove
gone() { ls -d $R /Library/LaunchDaemons/com.tlda.claude-door.*; dscl . -list /Users | grep _claude; dscl . -list /Groups | grep _claude; sudo pfctl -a com.apple/tlda-claude-door -s rules; pgrep -fl cloudflared; }
gone 2>/dev/null > "$T/left"; check '' 'nothing of it is left' cat "$T/left"
sudo $SRC/claude-door/office/install.sh >/dev/null 2>&1; check 'Removed from this computer.*' 'remove works on an install that was never finished' sudo $R/door remove
gone 2>/dev/null > "$T/left"; check '' 'and leaves nothing' cat "$T/left"

echo '# 9. updating from bec8e6434 keeps passkey and live Claude sign-in, then door gemini'
OLD=$(sudo mktemp -d /private/var/root/source-old.XXXXXX)
if [ -n "${GITHUB_SHA:-}" ]; then sudo sh -c "cd $OLD && curl -q -fsSL https://github.com/$GITHUB_REPOSITORY/archive/bec8e6434.tar.gz | tar xz --strip-components 1"; else git archive bec8e6434 | sudo tar x -C "$OLD"; fi
[ "$(uname -m)" = arm64 ] || sudo sed -i '' -e 's/= arm64/= x86_64/' -e 's/darwin-arm64/darwin-x64/g' -e 's/cloudflared-darwin-x64/cloudflared-darwin-amd64/' \
  -e 's/NODE_SHA=[a-f0-9]*/NODE_SHA=584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272/' -e 's/CLOUDFLARED_SHA=[a-f0-9]*/CLOUDFLARED_SHA=f64432dc7b116f78f70853900cc2bb2fd8bc2d9b38acd704b23dcdce2cacfa97/' $OLD/claude-door/office/install.sh
rm -rf "$T/prepared-old"; cp -R "$T/prepared" "$T/prepared-old"
sed -i '' "s|^FRONT_DOOR_ADDRESS=.*|FRONT_DOOR_ADDRESS=127.0.0.1|" "$T/prepared-old/door.env"
echo "SERVER_PORT=$TLDA" >> "$T/prepared-old/door.env"
check 'Installed, with these settings*' 'install bec8e6434 with old door.env' sudo $OLD/claude-door/office/install.sh "$T/prepared-old"
curl -q -s http://127.0.0.1:5198/clear
check "*address: $NAME leads to this computer's tunnel" 'address on bec8e6434' address cfut_right-1
check 'Open.*' 'start bec8e6434' sudo env OUTSIDE_TRIES=1 $R/door start
LIVE_TOK="tok_live_claude_$(openssl rand -hex 16)"
sudo -u _claudedoor $N --disable-warning=ExperimentalWarning --input-type=module -e "
const { openDoorStore } = await import('$R/app/claude-door/store.mjs');
const s = openDoorStore('$R/data/door.db');
s.savePasskey({ credentialId: 'cred-upgrade-1', publicKey: 'pk', counter: 0, transports: [], label: 'Mac' });
const nowSec = Math.floor(Date.now() / 1000);
await new s.Adapter('Grant').upsert('grant-upgrade-1', { kind: 'Grant', accountId: 'owner', clientId: 'https://claude.ai/oauth/mcp-oauth-client-metadata', iat: nowSec, exp: nowSec + 86400, resources: { 'https://$NAME/mcp': 'tlda' } }, 86400);
await new s.Adapter('AccessToken').upsert('$LIVE_TOK', { kind: 'AccessToken', accountId: 'owner', clientId: 'https://claude.ai/oauth/mcp-oauth-client-metadata', aud: 'https://$NAME/mcp', scope: 'tlda', grantId: 'grant-upgrade-1', iat: nowSec, exp: nowSec + 600 }, 600);
s.close();
"
mcp_status() { curl -q -s --max-time 5 -o /dev/null -w '%{http_code}' -X POST -H "Host: $1" -H "cf-connecting-ip: $2" -H "Authorization: Bearer $3" -H 'Content-Type: application/json' -d '{}' http://127.0.0.1:8453/mcp; }
check '200' 'bec8e6434 accepts live Claude sign-in' mcp_status "$NAME" 160.79.104.10 "$LIVE_TOK"
# Update in place without touching door.env, tunnel.json, or door.db.
check 'Installed, with these settings*' 'update from bec8e6434 without prepared folder' sudo $SRC/claude-door/office/install.sh
check 'Open.*' 'start updated door with old door.env' sudo env OUTSIDE_TRIES=1 $R/door start
check '200' 'live Claude sign-in survives update from bec8e6434' mcp_status "$NAME" 160.79.104.10 "$LIVE_TOK"
check '*Sign-ins in force: 1*Mac, saved*' 'saved passkey and Claude sign-in survive update' sudo $R/door status
# Add Gemini configuration and run `door gemini`.
GNAME=gemini.example.org
rm -rf "$T/prepared-gemini"; cp -R "$T/prepared-old" "$T/prepared-gemini"
echo "GEMINI_NAME=$GNAME" >> "$T/prepared-gemini/door.env"
openssl rand -hex 32 | tr -d '\n' > "$T/prepared-gemini/upstream_token_gemini"
check '*Gemini address:*'"$GNAME"'*' 'install prepared folder with Gemini' sudo $SRC/claude-door/office/install.sh "$T/prepared-gemini"
check '*not a valid Gemini return address*' 'door gemini refuses wildcard redirect' sh -c "printf '%s\n' 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-*' | sudo $R/door gemini"
check '*Gemini entrance is open:*proxied CNAME '"$GNAME"' -> 11111111-2222-4333-8444-555555555555.cfargotunnel.com*Client ID:     tlda-gemini*Client Secret: *' 'door gemini saves redirect, prints credentials and DNS CNAME, restarts, and opens window' sh -c "printf '%s\n' 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-macTest1' | sudo $R/door gemini"
check '*Gemini entrance is open:*Client ID:     tlda-gemini*' 'door gemini can be run again keeping saved redirect' sh -c "printf '\n' | sudo $R/door gemini"
check '200' 'Claude live sign-in still works after door gemini restart' mcp_status "$NAME" 160.79.104.10 "$LIVE_TOK"
check '401' 'Claude token is refused on Gemini host' mcp_status "$GNAME" 108.177.64.10 "$LIVE_TOK"
check '*"resource":"https://'"$GNAME"'/mcp"*' 'Gemini answers Google IP range' ask 108.177.64.10 /.well-known/oauth-protected-resource/mcp "$GNAME"
check "*Google's servers only*" 'Gemini refuses Anthropic IP range' ask 160.79.104.10 /.well-known/oauth-protected-resource/mcp "$GNAME"
check '*"not found"*' 'unknown Host still gets 404' ask 108.177.64.10 /.well-known/oauth-protected-resource/mcp unknown.example.org
check '*hostname: '"$NAME"'*hostname: '"$GNAME"'*' 'tunnel.yml lists both Claude and Gemini hostnames' cat $R/etc/tunnel.yml
for file in etc/upstream_token_gemini etc/gemini_client_secret etc/gemini_redirect; do
  check '*Permission denied*' "everyday user cannot read $file" cat $R/$file
  check '*Permission denied*' "tunnel cannot read $file" sudo -u _claudetunnel cat $R/$file
done
check '*Sign-ins in force: 1 (Claude: 1, Gemini: 0)*Mac, saved*' 'status shows both Claude and Gemini counts' sudo $R/door status
# Add Muse, whose return address is part of the program.
MNAME=muse.example.org
rm -rf "$T/prepared-muse"; cp -R "$T/prepared-gemini" "$T/prepared-muse"
echo "MUSE_NAME=$MNAME" >> "$T/prepared-muse/door.env"
cp "$T/prepared-muse/upstream_token_gemini" "$T/prepared-muse/upstream_token_muse"
check '*upstream_token_muse must differ from upstream_token_gemini*' 'install refuses a token that two apps share' sudo $SRC/claude-door/office/install.sh "$T/prepared-muse"
openssl rand -hex 32 | tr -d '\n' > "$T/prepared-muse/upstream_token_muse"
shown=$(cd $R/app/claude-door && $N --input-type=module -e "import { checkOf } from '$R/app/claude-door/store.mjs'; console.log(checkOf({ credentialId: 'cred-upgrade-1' }))" 2>/dev/null)
check '*for approving only*' 'a passkey from before can only approve' sudo $R/door status
check '*The passkey from Mac*is in use*' 'and is confirmed once, by what it shows' sh -c "echo $shown | sudo $R/door confirm-passkey"
check '*Muse address:*'"$MNAME"'*' 'install prepared folder with Muse' sudo $SRC/claude-door/office/install.sh "$T/prepared-muse"
check '*Open.*proxied CNAME '"$MNAME"' -> *' 'start with Muse' sudo env OUTSIDE_TRIES=1 $R/door start
check '200' 'Claude live sign-in still works with Muse installed' mcp_status "$NAME" 160.79.104.10 "$LIVE_TOK"
check '401' 'Claude token is refused on Muse host' mcp_status "$MNAME" 203.0.113.50 "$LIVE_TOK"
check '*"authorization_endpoint":"https://'"$MNAME"'/authorize"*' 'Muse is answered wherever it calls from' ask 203.0.113.50 /.well-known/oauth-authorization-server "$MNAME"
check '*"resource":"https://'"$GNAME"'/mcp"*' 'Gemini still answers after Muse was added' ask 108.177.64.10 /.well-known/oauth-protected-resource/mcp "$GNAME"
muse_path() { grep -A1 "hostname: $MNAME" $R/etc/tunnel.yml | tail -1; }; other_paths() { grep -A1 -e "hostname: $NAME" -e "hostname: $GNAME" $R/etc/tunnel.yml | grep -c authorize || true; }
check '*mcp|authorize|token*' 'the tunnel passes /authorize for Muse' muse_path
check '0' 'and for nobody else' other_paths
check '*Permission denied*' 'everyday user cannot read etc/upstream_token_muse' cat $R/etc/upstream_token_muse
check '*Permission denied*' 'tunnel cannot read etc/upstream_token_muse' sudo -u _claudetunnel cat $R/etc/upstream_token_muse
check '*Closed.*Ended 1 sign-in*' 'cut ends sign-ins after Gemini setup' sudo $R/door cut
check '*tunnel: stopped*door: stopped*Sign-ins in force: 0 (Claude: 0, Gemini: 0, Muse: 0)*' 'status after cut shows both stopped and zero sign-ins' sudo $R/door status
check 'Removed from this computer.*' 'remove after Gemini setup' sudo $R/door remove
gone 2>/dev/null > "$T/left"; check '' 'nothing of it is left after update test' cat "$T/left"
sudo rm -rf "$OLD"
if [ $fails -gt 0 ]; then echo "--- update test failed ($fails)"; fi
kill $watchdog; echo "# failed: $fails"; exit $((fails > 0))
