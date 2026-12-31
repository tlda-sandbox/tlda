# The box: passes sealed connections from Claude's addresses to the office.
# It holds no certificate, page, passkey or token. Built from claude-door/box.
FROM alpine:3.22
RUN apk add --no-cache haproxy openssh-server && adduser -D -s /sbin/nologin line && echo 'line:*' | chpasswd -e && mkdir -p /run/sshd
COPY haproxy.cfg /etc/haproxy/haproxy.cfg
COPY sshd_config /etc/ssh/sshd_config
COPY start.sh /start.sh
CMD ["/bin/sh", "/start.sh"]
