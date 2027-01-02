import fs from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { strToU8, unzipSync } from 'fflate'
import { TEXT_PAGE, handedInTextPage } from './classroom-submission.mjs'

const ARCHIVE_FILE = /^[a-f0-9-]{36}\.zip$/

async function syncDirectory(path) {
  if (process.platform === 'win32') return // Windows has no way to sync a directory.
  const handle = await fs.open(path, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

/** Immutable received files in existing document storage, without project registration. */
export function createClassroomSubmissionFiles(directoryFor) {
  const archivePath = (contentRef, file) => {
    if (!ARCHIVE_FILE.test(file)) throw new Error('Invalid received archive filename')
    return join(directoryFor(contentRef), 'received', file)
  }
  return {
    /** One file out of a received ZIP, or null; the text page is made here for work that came without a page. */
    async entry(contentRef, file, entryPath) {
      const bytes = new Uint8Array(await fs.readFile(archivePath(contentRef, file)))
      if (entryPath !== TEXT_PAGE) return unzipSync(bytes, { filter: entry => entry.name === entryPath })[entryPath] ?? null
      let entries = {}
      try { entries = unzipSync(bytes) } catch { /* Nothing in it can be read: the page says it has no files. */ }
      return entries[TEXT_PAGE] ?? strToU8(handedInTextPage(entries))
    },
    async save(contentRef, bytes) {
      const file = `${randomUUID()}.zip`
      const path = archivePath(contentRef, file)
      const directory = dirname(path)
      await fs.mkdir(directory, { recursive: true, mode: 0o700 })
      let created = false
      try {
        const handle = await fs.open(path, 'wx', 0o600)
        created = true
        try { await handle.writeFile(bytes); await handle.sync() } finally { await handle.close() }
        // Persist the file and both newly created directory entries before a
        // receipt can point at it. Earlier received files are never replaced.
        for (const parent of [directory, dirname(directory), dirname(dirname(directory))]) await syncDirectory(parent)
        return file
      } catch (error) {
        if (created) await fs.unlink(path)
        throw error
      }
    },
    read: (contentRef, file) => fs.readFile(archivePath(contentRef, file)),
    async discard(contentRef, file) {
      const path = archivePath(contentRef, file)
      await fs.unlink(path)
      await syncDirectory(dirname(path))
    },
    pagePath: (file, entry) => `received/${file.slice(0, -4)}/${entry}`,
    entryPath(file, pagePath) {
      const prefix = `received/${file.slice(0, -4)}/`
      if (!pagePath.startsWith(prefix)) throw new Error('The received page does not match its archive')
      return pagePath.slice(prefix.length)
    },
  }
}
