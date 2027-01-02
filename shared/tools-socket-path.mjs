import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Where the agents' relays find the shared tools process. Under /tmp because a
// fenced agent may only connect to sockets there, and by a hash because macOS
// allows a socket path of at most 103 bytes.
const DIRECTORY = `/tmp/tlda-tools-${os.userInfo().uid}`

export function toolsSocketPath(configDir, envName) {
  const hash = createHash('sha256').update(`${configDir}\0${envName || 'default'}`).digest('hex').slice(0, 16)
  return path.join(DIRECTORY, `${hash}.sock`)
}

// /tmp is everybody's: a directory somebody else made there is refused.
export function prepareToolsSocketDirectory(socketPath) {
  const directory = path.dirname(socketPath)
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const stat = fs.lstatSync(directory)
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error(`refusing ${directory}: it must be a directory of uid ${process.getuid()} that nobody else can enter (uid ${stat.uid}, mode ${(stat.mode & 0o777).toString(8)})`)
  }
}
