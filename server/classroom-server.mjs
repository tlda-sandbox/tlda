#!/usr/bin/env node
import { fileURLToPath } from 'node:url'
import { createClassroomBackend } from './classroom-app.mjs'
import { resolveConfig } from '../shared/config.mjs'

// The canvas's license, where this machine's daemon.yaml gives one. Everything
// else here comes from the environment, so a machine without the file still starts.
function licenseKey() {
  try { return resolveConfig().licenseKey } catch (error) {
    console.warn(`[classroom] No tldraw license for the homework canvas: ${error.message}`)
    return ''
  }
}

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
  licenseKey: licenseKey(),
  buildInfoPath: fileURLToPath(new URL('./build-info.json', import.meta.url)),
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
