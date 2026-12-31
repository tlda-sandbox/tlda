# An ssh client for the line in tests/claude-door-chain.browser.mjs.
FROM alpine:3.22
RUN apk add --no-cache openssh-client-default openssh-keygen
