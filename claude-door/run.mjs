#!/usr/bin/env node
// The door program, and the commands that `claude-door` runs beside it.
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createDoor, createPrivateServer, createPublicServer } from './door.mjs'
import { openDoorStore } from './store.mjs'

const need = name => { const value = process.env[name]; if (!value) throw new Error(`claude-door: ${name} is not set`); return value }
const readOptional = envName => {
  const file = process.env[envName]
  return file && existsSync(file) ? readFileSync(file, 'utf8').trim() : ''
}
const store = openDoorStore(need('DOOR_DATABASE'))
const saved = () => store.passkeys().map(passkey => `  ${passkey.label}, saved ${new Date(passkey.createdAt).toISOString().slice(0, 16)}Z`).join('\n') || '  none'

function geminiConfig() {
  const publicUrl = process.env.DOOR_GEMINI_PUBLIC_URL || ''
  if (!publicUrl) return null
  const upstreamToken = readOptional('DOOR_GEMINI_UPSTREAM_TOKEN_FILE')
  const clientSecret = readOptional('DOOR_GEMINI_CLIENT_SECRET_FILE')
  const redirectUri = readOptional('DOOR_GEMINI_REDIRECT_FILE')
  const clientId = process.env.DOOR_GEMINI_CLIENT_ID || 'tlda-gemini'
  if (!upstreamToken || !clientSecret || !redirectUri) return null
  return { publicUrl, upstreamToken, clientId, clientSecret, redirectUri }
}

const commands = {
  async serve() {
    for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0))
    const gemini = geminiConfig()
    const door = createDoor({
      publicUrl: need('DOOR_PUBLIC_URL'), privateUrl: need('DOOR_PRIVATE_URL'), upstream: need('DOOR_UPSTREAM'),
      upstreamToken: readFileSync(need('DOOR_UPSTREAM_TOKEN_FILE'), 'utf8').trim(), ownerLogin: need('DOOR_OWNER_LOGIN'),
      // Only a connection being approved right now uses these.
      cookieKeys: [randomBytes(32).toString('hex')], store,
      gemini,
    })
    createPublicServer(door).listen(Number(need('DOOR_PUBLIC_PORT')), '127.0.0.1')
    createPrivateServer(door).listen(Number(need('DOOR_PRIVATE_PORT')), '127.0.0.1')
    const geminiNote = door.resources.gemini ? `, ${door.resources.gemini} for Gemini` : ''
    console.log(`[claude-door] ${door.resource} for Claude${geminiNote}, ${need('DOOR_PRIVATE_URL')} for the owner; passkeys saved:\n${saved()}`)
  },
  'add-passkey'() {
    console.log(`Code: ${store.newCode()}\nOpen ${new URL('/save-passkey', need('DOOR_PRIVATE_URL'))} on the device, and type it there. It works once, for ten minutes.\nPasskeys saved already:\n${saved()}`)
  },
  connect() { store.expectConnection(10 * 60_000, 'claude'); console.log('Press Connect in Claude now. The next connection within ten minutes is accepted, and only that one.') },
  'connect-gemini'() { store.expectConnection(10 * 60_000, 'gemini'); console.log('Press Next in Gemini now. The next Gemini connection within ten minutes is accepted, and only that one.') },
  'forget-passkeys'() { console.log(`Forgot ${store.forgetPasskeys()} passkey(s) and ended ${store.signIns()} sign-in(s).`); store.cancelSignIns() },
  cancel() { const n = store.signIns(); store.cancelSignIns(); console.log(`Ended ${n} sign-in(s). Connected apps have to connect again.`) },
  status() {
    const claude = store.signIns('claude'), gemini = store.signIns('gemini')
    const detail = process.env.DOOR_GEMINI_PUBLIC_URL || gemini
      ? ` (Claude: ${claude}, Gemini: ${gemini})`
      : ''
    console.log(`Sign-ins in force: ${claude + gemini}${detail}\nPasskeys saved:\n${saved()}`)
  },
}
const command = commands[process.argv[2] || 'serve']
if (!command) throw new Error(`claude-door: unknown command; use one of ${Object.keys(commands).join(', ')}`)
await command()
