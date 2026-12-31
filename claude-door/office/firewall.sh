#!/bin/sh
# Owns a network that another container joins. That container has no right to
# change these rules, so what it can reach does not depend on what runs in it.
# ALLOW_OUT: the only addresses it may open a connection to, as ip:port.
# LIMIT_IN: "ip port": the one port that neighbour may open here.
set -eu
[ -n "${ALLOW_OUT:-}" ] || { echo "firewall: ALLOW_OUT is not set" >&2; exit 1; }
ip6tables -P INPUT DROP; ip6tables -P OUTPUT DROP; ip6tables -P FORWARD DROP
iptables -P OUTPUT DROP
iptables -F INPUT; iptables -F OUTPUT
# Docker's name server listens on this loopback address and asks the internet.
iptables -A OUTPUT -d 127.0.0.11 -j DROP
iptables -A OUTPUT -o lo -j ACCEPT
iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED -j ACCEPT
for target in $ALLOW_OUT; do
  host=${target%:*}
  case "$host" in *[!0-9.]*) host=$(awk -v name="$host" '$2 == name && $1 !~ /:/ { print $1; exit }' /etc/hosts) ;; esac
  [ -n "$host" ] || { echo "firewall: no address for $target" >&2; exit 1; }
  iptables -A OUTPUT -d "$host" -p tcp --dport "${target##*:}" -j ACCEPT
done
if [ -n "${LIMIT_IN:-}" ]; then
  iptables -A INPUT -s "${LIMIT_IN% *}" -m conntrack --ctstate ESTABLISHED -j ACCEPT
  iptables -A INPUT -s "${LIMIT_IN% *}" -p tcp --dport "${LIMIT_IN#* }" -j ACCEPT
  iptables -A INPUT -s "${LIMIT_IN% *}" -j DROP
fi
touch /ready
trap 'exit 0' TERM INT
while :; do sleep 3600 & wait $!; done
