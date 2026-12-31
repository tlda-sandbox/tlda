#!/usr/bin/env python3
"""A stand-in for the tailnet on a Mac, for tests/claude-door-mac.sh: a real
utun interface, the kind Tailscale uses, carrying 100.64.0.0/10 and a private
IPv6 range. Every address in them answers every TCP port. Each packet that comes
out of the computer is written down before anything else, so the file shows what
got past the firewall whatever the caller was told. Run as root:
    claude-door-tailnet.py <file>
"""
import socket, struct, subprocess, sys

tun = socket.socket(socket.AF_SYSTEM, socket.SOCK_DGRAM, socket.SYSPROTO_CONTROL)
tun.connect('com.apple.net.utun_control')
name = tun.getsockopt(socket.SYSPROTO_CONTROL, 2, 32).rstrip(b'\0').decode()
for command in (f'ifconfig {name} inet 100.100.0.1 100.100.0.1 netmask 255.255.255.255 up', f'route -q -n add -inet 100.64.0.0/10 -interface {name}',
                f'ifconfig {name} inet6 fd7a:115c:a1e0::1 prefixlen 128', f'route -q -n add -inet6 fd7a:115c:a1e0::/48 -interface {name}'):
    subprocess.run(command.split(), check=True, stdout=subprocess.DEVNULL)
seen = open(sys.argv[1], 'a', buffering=1)
print(name, flush=True)

def checksum(data):
    data += b'\0' * (len(data) % 2)
    total = sum(struct.unpack(f'!{len(data) // 2}H', data))
    while total >> 16: total = (total & 0xffff) + (total >> 16)
    return ~total & 0xffff

while True:
    family, packet = (lambda raw: (raw[:4], raw[4:]))(tun.recv(65535))
    if packet[0] >> 4 == 6:
        rest, protocol = packet[40:], packet[6]
        if protocol in (6, 17): seen.write(f'{"tcp" if protocol == 6 else "udp"} {socket.inet_ntop(socket.AF_INET6, packet[24:40])} {struct.unpack("!H", rest[2:4])[0]}\n')
        continue
    rest, protocol, src, dst = packet[(packet[0] & 15) * 4:], packet[9], packet[12:16], packet[16:20]
    if protocol not in (6, 17): continue
    sport, dport = struct.unpack('!HH', rest[:4])
    seen.write(f'{"tcp" if protocol == 6 else "udp"} {socket.inet_ntoa(dst)} {dport}\n')
    if protocol != 6: continue
    seq, ack = struct.unpack('!II', rest[4:12]); flags = rest[13]; size = len(rest) - (rest[12] >> 4) * 4
    if flags & 4: continue                                                   # reset
    if flags & 2: reply, number, answer = 0x12, 1000, seq + 1                # open: accept
    elif flags & 1 or size: reply, number, answer = 0x11, ack, seq + size + (flags & 1)  # data or close: close
    else: continue
    tcp = struct.pack('!HHIIBBHHH', dport, sport, number & 0xffffffff, answer & 0xffffffff, 5 << 4, reply, 65535, 0, 0)
    tcp = tcp[:16] + struct.pack('!H', checksum(dst + src + struct.pack('!BBH', 0, 6, 20) + tcp)) + tcp[18:]
    ip = struct.pack('!BBHHHBBH', 0x45, 0, 40, 0, 0, 64, 6, 0) + dst + src
    tun.send(family + ip[:10] + struct.pack('!H', checksum(ip)) + ip[12:] + tcp)
