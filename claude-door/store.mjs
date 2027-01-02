// Everything the door remembers: the owner's passkeys, one-time codes, and the
// OAuth library's records. A record's id can be the token itself, so only its
// SHA-256 is written; a copy of this file opens nothing.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const sha256 = value => createHash('sha256').update(value).digest('hex')
// How long the owner's word to expect a connection holds, and how long a new
// passkey waits for the administrator.
const WINDOW_MS = 10 * 60_000
const grouped = (bytes, length) => { const text = Array.from(bytes).filter(byte => byte < 248).slice(0, length).map(byte => CODE_ALPHABET[byte % 31]).join(''); return `${text.slice(0, length / 2)}-${text.slice(length / 2)}` }
const plain = typed => String(typed || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
/** What the device shows, and the administrator types, to confirm this very passkey. */
export const checkOf = ({ credentialId, publicKeyJwk }) => grouped(createHash('sha512').update(JSON.stringify([credentialId, publicKeyJwk])).digest(), 8)
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'

export function openDoorStore(file, now = Date.now) {
  const db = new DatabaseSync(file)
  db.exec(`
    PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS passkeys(credential_id TEXT PRIMARY KEY, record TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS codes(hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0);
    DROP TABLE IF EXISTS expected; DROP TABLE IF EXISTS expected_visitor;
    CREATE TABLE IF NOT EXISTS openings(visitor TEXT PRIMARY KEY, id TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS requests(uid TEXT PRIMARY KEY, opening TEXT, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS challenges(challenge TEXT PRIMARY KEY, purpose TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS oauth(model TEXT NOT NULL, id_hash TEXT NOT NULL, payload TEXT NOT NULL, grant_id TEXT, uid TEXT, expires_at INTEGER, PRIMARY KEY(model, id_hash));
    CREATE INDEX IF NOT EXISTS oauth_grant ON oauth(grant_id);
    CREATE TABLE IF NOT EXISTS oauth_gemini(model TEXT NOT NULL, id_hash TEXT NOT NULL, payload TEXT NOT NULL, grant_id TEXT, uid TEXT, expires_at INTEGER, PRIMARY KEY(model, id_hash));
    CREATE INDEX IF NOT EXISTS oauth_gemini_grant ON oauth_gemini(grant_id);
    CREATE TABLE IF NOT EXISTS oauth_muse(model TEXT NOT NULL, id_hash TEXT NOT NULL, payload TEXT NOT NULL, grant_id TEXT, uid TEXT, expires_at INTEGER, PRIMARY KEY(model, id_hash));
    CREATE INDEX IF NOT EXISTS oauth_muse_grant ON oauth_muse(grant_id);
  `)
  const OAUTH_TABLES = new Map([['claude', 'oauth'], ['gemini', 'oauth_gemini'], ['muse', 'oauth_muse']])
  const tableFor = visitor => {
    const table = OAUTH_TABLES.get(visitor)
    if (!table) throw new Error(`claude-door: unknown visitor "${visitor}"`)
    return table
  }
  const sweep = () => {
    const at = now()
    for (const table of OAUTH_TABLES.values()) db.prepare(`DELETE FROM ${table} WHERE expires_at <= ?`).run(at)
    db.prepare('DELETE FROM challenges WHERE expires_at <= ?').run(at)
    db.prepare('DELETE FROM codes WHERE expires_at <= ?').run(at)
    db.prepare('DELETE FROM requests WHERE expires_at <= ?').run(at)
  }
  const dropPending = all => { for (const row of db.prepare('SELECT * FROM passkeys').all()) if (JSON.parse(row.record).pending && (all || row.created_at + WINDOW_MS <= now())) db.prepare('DELETE FROM passkeys WHERE credential_id=?').run(row.credential_id) }

  // Whatever was about to be allowed: a connection, or a passkey to be saved.
  const forgetPending = () => { for (const table of ['openings', 'requests', 'codes', 'challenges']) db.prepare(`DELETE FROM ${table}`).run(); dropPending(true) }

  // The storage interface oidc-provider documents (example/my_adapter.js).
  // Each visitor keeps its OAuth records in its own table so a token, code,
  // grant or interaction issued for one visitor can never be read by another,
  // while Claude keeps the original `oauth` table untouched across updates.
  const adapterFor = visitor => {
    const table = tableFor(visitor)
    return class Adapter {
      constructor(model) { this.model = model }
      async upsert(id, payload, expiresIn) {
        sweep()
        const { jti: _id, ...stored } = payload
        db.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?,?,?,?,?,?)`).run(this.model, sha256(id), JSON.stringify(stored),
          payload.grantId ?? null, payload.uid ?? null, expiresIn ? now() + expiresIn * 1000 : null)
      }
      #read(row, id) {
        if (!row || (row.expires_at !== null && row.expires_at <= now())) return undefined
        return { ...JSON.parse(row.payload), ...(id === undefined ? {} : { jti: id }) }
      }
      async find(id) { return this.#read(db.prepare(`SELECT * FROM ${table} WHERE model=? AND id_hash=?`).get(this.model, sha256(id)), id) }
      async findByUid(uid) { return this.#read(db.prepare(`SELECT * FROM ${table} WHERE model=? AND uid=?`).get(this.model, uid)) }
      async findByUserCode() { return undefined }
      async consume(id) {
        const key = sha256(id), row = db.prepare(`SELECT payload FROM ${table} WHERE model=? AND id_hash=?`).get(this.model, key)
        if (row) db.prepare(`UPDATE ${table} SET payload=? WHERE model=? AND id_hash=?`).run(JSON.stringify({ ...JSON.parse(row.payload), consumed: Math.floor(now() / 1000) }), this.model, key)
      }
      async destroy(id) { db.prepare(`DELETE FROM ${table} WHERE model=? AND id_hash=?`).run(this.model, sha256(id)) }
      async revokeByGrantId(grantId) { db.prepare(`DELETE FROM ${table} WHERE grant_id=?`).run(grantId) }
    }
  }
  const Adapter = adapterFor('claude')
  const countGrants = table => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE model='Grant' AND (expires_at IS NULL OR expires_at > ?)`).get(now()).n

  return {
    Adapter,
    adapterFor,
    close: () => db.close(),
    /** Ends every sign-in for every visitor: no token, code or session issued before now is known, and no code that saves a passkey. */
    cancelSignIns() {
      forgetPending()
      let changes = 0
      for (const table of OAUTH_TABLES.values()) changes += db.prepare(`DELETE FROM ${table}`).run().changes
      return changes
    },
    signIns: (visitor = null) => visitor ? countGrants(tableFor(visitor))
      : [...OAUTH_TABLES.values()].reduce((sum, table) => sum + countGrants(table), 0),

    passkeys: () => dropPending() || db.prepare('SELECT record, created_at FROM passkeys ORDER BY created_at').all().map(row => ({ ...JSON.parse(row.record), createdAt: row.created_at })),
    passkey(credentialId) {
      dropPending()
      const row = db.prepare('SELECT record FROM passkeys WHERE credential_id=?').get(String(credentialId))
      return row ? JSON.parse(row.record) : null
    },
    savePasskey: record => db.prepare('INSERT INTO passkeys VALUES (?,?,?)').run(record.credentialId, JSON.stringify(record), now()),
    usedPasskey: record => db.prepare('UPDATE passkeys SET record=? WHERE credential_id=?').run(JSON.stringify(record), record.credentialId),
    /** The administrator typed what the device shows. Returns the passkey it belongs to. */
    confirmPasskey(typed) {
      const found = this.passkeys().find(passkey => plain(checkOf(passkey)) === plain(typed))
      if (!found) return null
      const { createdAt: _at, pending: _pending, ...record } = found
      this.usedPasskey({ ...record, confirmed: true })
      return found
    },
    forgetPasskeys() { forgetPending(); return db.prepare('DELETE FROM passkeys').run().changes },

    // A passkey shows the owner was there, not that they started this connection.
    // So they say when to expect one, per visitor. That opens the door to exactly one
    // request, and only to one that begins after it: each request remembers the
    // opening it began in, and a later opening is another one.
    expectConnection: (ttlMs = WINDOW_MS, visitor = 'claude') => db.prepare('INSERT OR REPLACE INTO openings VALUES (?,?,?)').run(visitor, randomUUID(), now() + ttlMs),
    /** The opening in force for this visitor, or null. */
    connectionExpected: (visitor = 'claude') => db.prepare('SELECT id FROM openings WHERE visitor=? AND expires_at > ?').get(visitor, now())?.id ?? null,
    requestBegan(uid, visitor) { sweep(); db.prepare('INSERT OR IGNORE INTO requests VALUES (?,?,?)').run(uid, this.connectionExpected(visitor), now() + WINDOW_MS) },
    openingOf: uid => db.prepare('SELECT opening FROM requests WHERE uid=?').get(uid)?.opening ?? null,
    spendConnection: (visitor, opening) => db.prepare('DELETE FROM openings WHERE visitor=? AND id=? AND expires_at > ?').run(visitor, opening, now()).changes === 1,

    /** A code that saves one passkey. Making one cancels any earlier code. */
    newCode(ttlMs = 10 * 60_000) {
      const code = grouped(randomBytes(200), 10)
      db.prepare('DELETE FROM codes').run()
      db.prepare('INSERT INTO codes(hash, expires_at) VALUES (?,?)').run(sha256(plain(code)), now() + ttlMs)
      return code
    },
    // Five wrong guesses cancel the code, so it cannot be searched for.
    checkCode(typed) {
      sweep()
      const code = plain(typed)
      if (db.prepare('SELECT 1 FROM codes WHERE hash=?').get(sha256(code))) return true
      db.prepare('UPDATE codes SET failures=failures+1').run()
      db.prepare('DELETE FROM codes WHERE failures >= 5').run()
      return false
    },
    spendCode: typed => db.prepare('DELETE FROM codes WHERE hash=?').run(sha256(plain(typed))).changes === 1,

    challenge(purpose, value, ttlMs = 5 * 60_000) {
      db.prepare('INSERT INTO challenges VALUES (?,?,?)').run(value, purpose, now() + ttlMs)
      return value
    },
    spendChallenge: (purpose, value) => db.prepare('DELETE FROM challenges WHERE challenge=? AND purpose=? AND expires_at > ?').run(String(value || ''), purpose, now()).changes === 1,
  }
}
