#!/bin/sh
# Does a firewall rule for one user hold on this Mac's tailnet? About 20 seconds.
#   sudo sh claude-door-firewall-check.sh <address> <port to allow> <port to block>
# The address is another computer on the tailnet, in numbers, and both ports
# have to be open there. It only opens and closes connections; it sends nothing.
#
# It adds one hidden user that cannot log in and one set of rules that name only
# that user, so nothing else on this Mac is affected. It removes both at the end,
# also after Ctrl-C or a closed window, and turns the firewall back off if it
# was off. If the Mac loses power meanwhile, running it again cleans up. The
# firewall remembers the rules' empty name, which does nothing, until a restart.
main() {
  set -u
  export PATH=/usr/bin:/bin:/usr/sbin:/sbin
  user=_tldafwcheck anchor=com.apple/tlda-firewall-check token=
  address=${1:-} allowed=${2:-} blocked=${3:-}
  [ "$(uname)" = Darwin ] && [ "$(id -u)" = 0 ] || { echo 'Run this on a Mac, with sudo.'; exit 2; }
  printf '%s %s %s\n' "$address" "$allowed" "$blocked" | grep -Eqx '100(\.[0-9]{1,3}){3} [0-9]{1,5} [0-9]{1,5}' || { echo 'Needs a tailnet address in numbers and two ports.'; exit 2; }
  interface=$(route -n get "$address" 2>/dev/null | sed -n 's/^ *interface: //p')
  case "$interface" in utun*) ;; *) echo "CANNOT TELL: $address is not behind a tailnet on this Mac (it goes through ${interface:-nothing})."; exit 2 ;; esac
  pfctl -s rules 2>/dev/null | grep -q '^anchor "com.apple/\*"' || { echo "CANNOT TELL: this Mac's firewall does not have Apple's usual rules loaded. Nothing was changed."; exit 2; }

  trap clean EXIT; trap 'echo; echo "Interrupted."; exit 130' INT TERM HUP
  dscl . -delete /Users/$user >/dev/null 2>&1; dscl . -delete /Groups/$user >/dev/null 2>&1
  id=490; while { dscl . -list /Users UniqueID; dscl . -list /Groups PrimaryGroupID; } | awk '{print $2}' | grep -qx $id; do id=$((id - 1)); done
  dscl . -create /Groups/$user PrimaryGroupID $id
  dscl . -create /Users/$user UniqueID $id
  dscl . -create /Users/$user PrimaryGroupID $id
  dscl . -create /Users/$user UserShell /usr/bin/false
  dscl . -create /Users/$user NFSHomeDirectory /var/empty
  dscl . -create /Users/$user IsHidden 1

  echo "macOS $(sw_vers -productVersion), $(uname -m), through $interface"
  before=$(reach "$allowed")$(reach "$blocked")
  echo "without the rule: port $allowed $(reach "$allowed"), port $blocked $(reach "$blocked")"
  [ "$before" = openopen ] || { echo "CANNOT TELL: both ports have to be open at $address to begin with."; exit 2; }
  printf 'pass out quick inet proto tcp from any to %s port %s user %s keep state\nblock drop quick proto { tcp, udp } all user %s\n' "$address" "$allowed" $user $user |
    pfctl -a $anchor -f - 2>/dev/null || { echo 'CANNOT TELL: the firewall refused the rule.'; exit 2; }
  token=$(pfctl -E 2>&1 | sed -n 's/^Token : //p')
  with="$(reach "$allowed") $(reach "$blocked")"
  echo "with the rule:    port $allowed ${with% *}, port $blocked ${with#* }"
  pfctl -a $anchor -F rules 2>/dev/null
  after=$(reach "$blocked"); echo "rule removed:     port $blocked $after"
  [ "$after" = open ] || { echo 'CANNOT TELL: the port did not open again, so something else may have closed it.'; exit 2; }
  case "$with" in
    'open shut') echo 'YES: the rule holds on this tailnet.' ;;
    'open open') echo 'NO: the rule does not hold on this tailnet.'; exit 1 ;;
    *) echo 'CANNOT TELL: the rule also closed the port it should allow.'; exit 2 ;;
  esac
}
# No input for nc: this script may itself be arriving on standard input.
reach() { if sudo -n -u $user nc -z -G 3 -w 3 "$address" "$1" </dev/null >/dev/null 2>&1; then echo open; else echo shut; fi; }
clean() {
  trap '' INT TERM HUP
  pfctl -a $anchor -F rules 2>/dev/null
  [ -z "$token" ] || pfctl -X "$token" >/dev/null 2>&1
  dscl . -delete /Users/$user >/dev/null 2>&1; dscl . -delete /Groups/$user >/dev/null 2>&1
  if dscl . -read /Users/$user >/dev/null 2>&1 || [ -n "$(pfctl -a $anchor -s rules 2>/dev/null)" ]; then echo 'NOT CLEANED UP: run it again.'; else echo 'The temporary user and the rule are gone.'; fi
}
main "$@"
