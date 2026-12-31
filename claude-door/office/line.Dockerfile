FROM alpine:3.22
RUN apk add --no-cache openssh-client-default && adduser -D line
COPY claude-door/office/line.sh /
USER line
CMD ["/bin/sh", "/line.sh"]
