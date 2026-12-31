# Built from the repository root: docker build -f claude-door/office/Dockerfile .
FROM node:22-alpine
WORKDIR /tlda/claude-door
COPY claude-door/package.json claude-door/package-lock.json ./
RUN npm ci --omit=dev && mkdir /data /certificates && chown node /data /certificates
COPY claude-door/*.mjs ./
COPY server/lib/classroom-webauthn.mjs ../server/lib/
USER node
CMD ["node", "run.mjs", "serve"]
