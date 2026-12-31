FROM alpine:3.22
RUN apk add --no-cache iptables ip6tables
COPY claude-door/office/firewall.sh /
CMD ["/bin/sh", "/firewall.sh"]
