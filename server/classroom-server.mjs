#!/usr/bin/env node
import { fileURLToPath } from 'node:url'
import { createClassroomBackend } from './classroom-app.mjs'
import { canvasLicense } from './lib/classroom-reader-shell.mjs'

// Deployment-owned absolute storage paths are required. No fleet-derived
// defaults, project discovery, writer startup or legacy source/build workers.
const port = Number(process.env.PORT)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Classroom requires an explicit PORT between 1 and 65535')
const backend = createClassroomBackend({
  papers: process.env.TLDA_CLASSROOM_PAPERS === undefined ? undefined : JSON.parse(process.env.TLDA_CLASSROOM_PAPERS),
  database: process.env.TLDA_CLASSROOM_DB,
  filesRoot: process.env.TLDA_CLASSROOM_FILES_DIR,
  roomsRoot: process.env.TLDA_CLASSROOM_ROOMS_DIR,
  clientLogFile: process.env.TLDA_CLASSROOM_CLIENT_LOG,
  publicationManifestPath: process.env.TLDA_CLASSROOM_PUBLICATION_MANIFEST || null,
  readerUrls: JSON.parse(process.env.TLDA_CLASSROOM_READER_URLS || '[]'),
  passkeyDeployment: process.env.TLDA_CLASSROOM_PASSKEY_DEPLOYMENT,
  passkeyDomain: process.env.TLDA_CLASSROOM_PASSKEY_DOMAIN,
  licenseKey: canvasLicense(fileURLToPath(new URL('./tldraw-license.txt', import.meta.url))),
  buildInfoPath: fileURLToPath(new URL('./build-info.json', import.meta.url)),
  fleetUrl: process.env.TLDA_CLASSROOM_FLEET_URL || process.env.TLDA_FLEET_URL || process.env.TLDA_LIVE_STORE_URL || null,
  fleetToken: process.env.TLDA_CLASSROOM_FLEET_TOKEN || process.env.TLDA_TOKEN_RW || process.env.TLDA_TOKEN_AGENT || null,
  missingSolutionRecipient: process.env.TLDA_CLASSROOM_MISSING_SOLUTION_TO || undefined,
})
backend.server.listen(port, process.env.HOST || '127.0.0.1', () => {
  console.log(`[classroom] Listening on ${backend.server.address().address}:${port}`)
})
let closing = false
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, async () => {
  if (closing) return
  closing = true
  await backend.close()
})
