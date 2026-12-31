import { existsSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { homedir, platform } from 'node:os'
import { basename, join } from 'node:path'

/**
 * Move a file or folder to this machine's Trash and return where it went.
 *
 * It is a rename, so it is whole or it did not happen. A Trash on another
 * volume is an error, not a copy and a delete.
 */
export async function moveToTrash(path, { home = homedir(), system = platform(), now = new Date() } = {}) {
  const mac = system === 'darwin'
  const trash = mac ? join(home, '.Trash') : join(process.env.XDG_DATA_HOME || join(home, '.local', 'share'), 'Trash', 'files')
  await mkdir(trash, { recursive: true })
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  let name = basename(path)
  if (existsSync(join(trash, name))) name = `${name} ${stamp}`
  const destination = join(trash, name)
  if (existsSync(destination)) throw new Error(`${path} was not moved: ${destination} already exists`)
  if (!mac) {
    // The desktop Trash reads this record to put the item back.
    const info = join(trash, '..', 'info')
    await mkdir(info, { recursive: true })
    await writeFile(join(info, `${name}.trashinfo`), `[Trash Info]\nPath=${encodeURI(path)}\nDeletionDate=${now.toISOString().slice(0, 19)}\n`)
  }
  await rename(path, destination)
  return destination
}
