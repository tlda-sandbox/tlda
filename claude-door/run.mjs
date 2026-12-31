#!/usr/bin/env node
// The office program, and the commands that `claude-door` runs beside it.
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { createDoor, createPrivateServer, createPublicServer } from './door.mjs'
import { openDoorStore } from './store.mjs'

const need = name => { const value = process.env[name]; if (!value) throw new Error(`claude-door: ${name} is not set`); return value }
const store = openDoorStore(need('DOOR_DATABASE'))
const saved = () => store.passkeys().map(passkey => `  ${passkey.label}, saved ${new Date(passkey.createdAt).toISOString().slice(0, 16)}Z`).join('\n') || '  none'

const commands = {
  async serve() {
    for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0))
    const certFile = need('DOOR_CERT'), keyFile = need('DOOR_KEY')
    if (!existsSync(certFile)) console.log(`[claude-door] closed until there is a certificate at ${certFile}`)
    while (!existsSync(certFile) || !existsSync(keyFile)) await delay(2_000)
    const certificate = () => ({ cert: readFileSync(certFile), key: readFileSync(keyFile) })
    const door = createDoor({
      publicUrl: need('DOOR_PUBLIC_URL'), privateUrl: need('DOOR_PRIVATE_URL'), upstream: need('DOOR_UPSTREAM'),
      upstreamToken: readFileSync(need('DOOR_UPSTREAM_TOKEN_FILE'), 'utf8').trim(),
      // Only a connection being approved right now uses these.
      cookieKeys: [randomBytes(32).toString('hex')], store,
    })
    const publicServer = createPublicServer(door, certificate()), privateServer = createPrivateServer(door)
    publicServer.server.listen(Number(need('DOOR_PUBLIC_PORT')), '127.0.0.1'); privateServer.listen(Number(need('DOOR_PRIVATE_PORT')), '127.0.0.1')
    let installed = statSync(certFile).mtimeMs
    setInterval(() => {
      try {
        const at = statSync(certFile).mtimeMs
        if (at !== installed) { publicServer.setCertificate(certificate()); installed = at; console.log('[claude-door] took up a renewed certificate') }
      } catch (error) { console.log(`[claude-door] kept the current certificate; the new one could not be read: ${error.message}`) }
    }, 60_000).unref()
    console.log(`[claude-door] ${door.resource} for Claude, ${need('DOOR_PRIVATE_URL')} for the owner; passkeys saved:\n${saved()}`)
  },
  'add-passkey'() {
    console.log(`Code: ${store.newCode()}\nOpen ${new URL('/save-passkey', need('DOOR_PRIVATE_URL'))} on the device, and type it there. It works once, for ten minutes.\nPasskeys saved already:\n${saved()}`)
  },
  connect() { store.expectConnection(); console.log('Press Connect in Claude now. The next connection within ten minutes is accepted, and only that one.') },
  'forget-passkeys'() { console.log(`Forgot ${store.forgetPasskeys()} passkey(s) and ended ${store.signIns()} sign-in(s).`); store.cancelSignIns() },
  cancel() { const n = store.signIns(); store.cancelSignIns(); console.log(`Ended ${n} sign-in(s). Claude has to connect again.`) },
  status() { console.log(`Sign-ins in force: ${store.signIns()}\nPasskeys saved:\n${saved()}`) },
}
const command = commands[process.argv[2] || 'serve']
if (!command) throw new Error(`claude-door: unknown command; use one of ${Object.keys(commands).join(', ')}`)
await command()
