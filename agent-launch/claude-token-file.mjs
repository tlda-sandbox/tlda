import { createHash } from 'node:crypto'
import fs from 'node:fs'

// The path is part of the version (even two hard links are different
// credential sources). Neither the path nor token bytes go into the cache.
export function tokenFileVersion(file, unchangedSince = Infinity) {
  if (!file) return null
  try {
    const stat = fs.statSync(file, { bigint: true })
    if (!stat.isFile() || Number(stat.ctimeMs) >= unchangedSince || Number(stat.mtimeMs) >= unchangedSince) return null
    return createHash('sha256').update(`${file}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`).digest('hex')
  } catch { return null }
}

export function jwtExpiresAt(token) {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split('.')[1] || '', 'base64url').toString('utf8'))
    return Number.isFinite(payload.exp) ? payload.exp * 1000 : null
  } catch { return null }
}

// A rotation during the read leaves no evidence about either version.
export function readClaudeTokenFile(account, readFile = file => fs.readFileSync(file, 'utf8'), unchangedSince) {
  const file = account.token
  const version = tokenFileVersion(file, unchangedSince)
  let token
  try { token = String(readFile(file)).trim() } catch { return { token: '', identity: null } }
  const identity = token && version && version === tokenFileVersion(file)
    ? { account: account.name, tokenFileVersion: version, expiresAt: jwtExpiresAt(token) } : null
  return { token, identity }
}
