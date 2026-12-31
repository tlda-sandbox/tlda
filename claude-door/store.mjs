// Everything the door remembers: the owner's passkeys, one-time codes, and the
// OAuth library's records. A record's id can be the token itself, so only its
// SHA-256 is written; a copy of this file opens nothing.
import { createHash, randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const sha256 = value => createHash('sha256').update(value).digest('hex')
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'

export function openDoorStore(file, now = Date.now) {
  const db = new DatabaseSync(file)
  db.exec(`
    PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS passkeys(credential_id TEXT PRIMARY KEY, record TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS codes(hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS expected(one INTEGER PRIMARY KEY CHECK (one = 1), expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS challenges(challenge TEXT PRIMARY KEY, purpose TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS oauth(model TEXT NOT NULL, id_hash TEXT NOT NULL, payload TEXT NOT NULL, grant_id TEXT, uid TEXT, expires_at INTEGER, PRIMARY KEY(model, id_hash));
    CREATE INDEX IF NOT EXISTS oauth_grant ON oauth(grant_id);
  `)
  const sweep = () => {
    const at = now()
    db.prepare('DELETE FROM oauth WHERE expires_at <= ?').run(at)
    db.prepare('DELETE FROM challenges WHERE expires_at <= ?').run(at)
    db.prepare('DELETE FROM codes WHERE expires_at <= ?').run(at)
  }

  // Whatever was about to be allowed: a connection, or a passkey to be saved.
  const forgetPending = () => { for (const table of ['expected', 'codes', 'challenges']) db.prepare(`DELETE FROM ${table}`).run() }

  // The storage interface oidc-provider documents (example/my_adapter.js).
  class Adapter {
    constructor(model) { this.model = model }
    async upsert(id, payload, expiresIn) {
      sweep()
      const { jti: _id, ...stored } = payload
      db.prepare('INSERT OR REPLACE INTO oauth VALUES (?,?,?,?,?,?)').run(this.model, sha256(id), JSON.stringify(stored),
        payload.grantId ?? null, payload.uid ?? null, expiresIn ? now() + expiresIn * 1000 : null)
    }
    #read(row, id) {
      if (!row || (row.expires_at !== null && row.expires_at <= now())) return undefined
      return { ...JSON.parse(row.payload), ...(id === undefined ? {} : { jti: id }) }
    }
    async find(id) { return this.#read(db.prepare('SELECT * FROM oauth WHERE model=? AND id_hash=?').get(this.model, sha256(id)), id) }
    async findByUid(uid) { return this.#read(db.prepare('SELECT * FROM oauth WHERE model=? AND uid=?').get(this.model, uid)) }
    async findByUserCode() { return undefined }
    async consume(id) {
      const key = sha256(id), row = db.prepare('SELECT payload FROM oauth WHERE model=? AND id_hash=?').get(this.model, key)
      if (row) db.prepare('UPDATE oauth SET payload=? WHERE model=? AND id_hash=?').run(JSON.stringify({ ...JSON.parse(row.payload), consumed: Math.floor(now() / 1000) }), this.model, key)
    }
    async destroy(id) { db.prepare('DELETE FROM oauth WHERE model=? AND id_hash=?').run(this.model, sha256(id)) }
    async revokeByGrantId(grantId) { db.prepare('DELETE FROM oauth WHERE grant_id=?').run(grantId) }
  }

  return {
    Adapter,
    close: () => db.close(),
    /** Ends every sign-in: no token, code or session issued before now is known, and no code that saves a passkey. */
    cancelSignIns() { forgetPending(); return db.prepare('DELETE FROM oauth').run().changes },
    signIns: () => db.prepare("SELECT COUNT(*) AS n FROM oauth WHERE model='Grant' AND (expires_at IS NULL OR expires_at > ?)").get(now()).n,

    passkeys: () => db.prepare('SELECT record, created_at FROM passkeys ORDER BY created_at').all().map(row => ({ ...JSON.parse(row.record), createdAt: row.created_at })),
    passkey(credentialId) {
      const row = db.prepare('SELECT record FROM passkeys WHERE credential_id=?').get(String(credentialId))
      return row ? JSON.parse(row.record) : null
    },
    savePasskey: record => db.prepare('INSERT INTO passkeys VALUES (?,?,?)').run(record.credentialId, JSON.stringify(record), now()),
    usedPasskey: record => db.prepare('UPDATE passkeys SET record=? WHERE credential_id=?').run(JSON.stringify(record), record.credentialId),
    forgetPasskeys() { forgetPending(); return db.prepare('DELETE FROM passkeys').run().changes },

    // A passkey shows the owner was there, not that they started this
    // connection. So the office says when to expect one, and gets exactly one.
    expectConnection: (ttlMs = 10 * 60_000) => db.prepare('INSERT OR REPLACE INTO expected VALUES (1,?)').run(now() + ttlMs),
    connectionExpected: () => !!db.prepare('SELECT 1 FROM expected WHERE expires_at > ?').get(now()),
    spendConnection: () => db.prepare('DELETE FROM expected WHERE expires_at > ?').run(now()).changes === 1,

    /** A code that saves one passkey. Making one cancels any earlier code. */
    newCode(ttlMs = 10 * 60_000) {
      const code = Array.from(randomBytes(200)).filter(byte => byte < 248).slice(0, 10).map(byte => CODE_ALPHABET[byte % 31]).join('')
      db.prepare('DELETE FROM codes').run()
      db.prepare('INSERT INTO codes(hash, expires_at) VALUES (?,?)').run(sha256(code), now() + ttlMs)
      return `${code.slice(0, 5)}-${code.slice(5)}`
    },
    // Five wrong guesses cancel the code, so it cannot be searched for.
    checkCode(typed) {
      sweep()
      const code = String(typed || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
      if (db.prepare('SELECT 1 FROM codes WHERE hash=?').get(sha256(code))) return true
      db.prepare('UPDATE codes SET failures=failures+1').run()
      db.prepare('DELETE FROM codes WHERE failures >= 5').run()
      return false
    },
    spendCode: typed => db.prepare('DELETE FROM codes WHERE hash=?').run(sha256(String(typed || '').toUpperCase().replace(/[^A-Z0-9]/g, ''))).changes === 1,

    challenge(purpose, value, ttlMs = 5 * 60_000) {
      db.prepare('INSERT INTO challenges VALUES (?,?,?)').run(value, purpose, now() + ttlMs)
      return value
    },
    spendChallenge: (purpose, value) => db.prepare('DELETE FROM challenges WHERE challenge=? AND purpose=? AND expires_at > ?').run(String(value || ''), purpose, now()).changes === 1,
  }
}
