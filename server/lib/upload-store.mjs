// Storing a file in the upload directory.
//
// Each upload gets its own name, because the name is its identity: links point
// at it, and a filed attachment's edited copy is found by it
// (server/routes/projects.mjs). Uploads with the same bytes share one copy on
// disk through a hard link. Sending a long status file uploads every file it
// links to, each time it is sent; 32 sends of one stored 54,000 files.
//
// `<uploadDir>/.by-content/<sha256>` is a symlink to one upload holding those
// bytes. It holds no bytes itself, so deleting an upload leaves nothing behind
// here, and a link whose upload is gone is replaced by the next one.
//
// A stored upload is never written again: that would change every upload
// sharing its bytes. Names are therefore only ever created, never overwritten.

import { createHash } from 'node:crypto'
import { constants, copyFileSync, linkSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

const INDEX = '.by-content'

// `create(path)` must fail with EEXIST when the path is taken.
function createNamed(uploadDir, fileName, create) {
  mkdirSync(uploadDir, { recursive: true })
  for (let stamp = Date.now(); ; stamp++) {
    const name = `${stamp}-${basename(fileName)}`
    const path = join(uploadDir, name)
    try {
      create(path)
      return { name, path }
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
}

/** Store bytes as a new upload. Returns its { name, path }. */
export function storeUpload({ uploadDir, fileName, body }) {
  const index = join(uploadDir, INDEX, createHash('sha256').update(body).digest('hex'))
  try {
    // The upload itself: Linux would make a hard link to the symlink.
    const held = realpathSync(index)
    // Compared, not assumed: a damaged stored file must not spread.
    if (readFileSync(held).equals(body)) return createNamed(uploadDir, fileName, path => linkSync(held, path))
  } catch { /* no copy to share, or it cannot be linked again: store the bytes */ }
  const stored = createNamed(uploadDir, fileName, path => writeFileSync(path, body, { flag: 'wx' }))
  try {
    mkdirSync(join(uploadDir, INDEX), { recursive: true })
    rmSync(index, { force: true })
    symlinkSync(join('..', stored.name), index)
  } catch (error) {
    // The upload itself is safely stored; refusing it would lose a file over a
    // missed chance to save space.
    console.warn(`[uploads] ${stored.name} is stored, but later copies of it cannot share its bytes: ${error.message}`)
  }
  return stored
}

/** Copy a file on this machine in as a new upload. */
export function copyIntoUploads({ uploadDir, fileName, from }) {
  return createNamed(uploadDir, fileName, path => copyFileSync(from, path, constants.COPYFILE_EXCL))
}
