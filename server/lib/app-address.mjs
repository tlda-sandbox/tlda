import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import express from 'express'
import { requestOrigin } from './classroom-reader-session.mjs'
import { addressBoot, mergeAddressDrafts, postAddressForm, receiveAddress, transferAddress } from './app-address-browser.mjs'

// Only the private server that owns both addresses has this file. A split
// store, a published reader and an unrelated Host keep their configured bases.
export function loadAppAddress(configDir, config) {
  const file = join(configDir, 'app-address.json')
  if (!existsSync(file)) return null
  const { origin, licenseKey, returnAt } = JSON.parse(readFileSync(file, 'utf8'))
  const primary = config.store.http
  for (const address of [primary, origin]) {
    const url = new URL(address)
    if (url.protocol !== 'https:' || url.origin !== address) {
      throw new Error('app-address.json requires two HTTPS origins with no path')
    }
  }
  if (primary === origin || primary !== config.database.http || config.pages !== 'store') {
    throw new Error('app-address.json requires a different address for a combined app and store')
  }
  if (typeof licenseKey !== 'string' || !licenseKey.trim()) throw new Error('Missing app-address.json licenseKey')
  if (returnAt !== null && (typeof returnAt !== 'string' || !returnAt.endsWith('Z') || !Number.isFinite(Date.parse(returnAt)))) {
    throw new Error('app-address.json returnAt must be a UTC timestamp or null for a permanent license')
  }
  return { primary, origin, licenseKey, returnAt: returnAt === null ? null : Date.parse(returnAt) }
}

export function applyAppAddress(cfg, address, requestOrigin) {
  if (!address || (requestOrigin !== address.primary && requestOrigin !== address.origin)) return false
  const { primary, origin, returnAt } = address
  cfg.appAddress = { primary, origin, returnAt }
  if (requestOrigin === origin) {
    cfg.licenseKey = address.licenseKey
    cfg.database = { http: origin, ws: origin.replace(/^https:/, 'wss:') }
    cfg.store = { ...cfg.database }
  }
  return true
}

const encode = value => JSON.stringify(value).replace(/</g, '\\u003c')

// Gate only the alternate entry. In particular the old address never sends
// someone to the new one just because they opened a bookmark.
export function addressShell(html, cfg) {
  const pair = cfg.appAddress
  if (!pair || cfg.store.http !== pair.origin) return html
  return html.replace(/<script type="module"[^>]*\bsrc="([^"]+)"[^>]*><\/script>/,
    (_, src) => '<script type="module" data-tlda-address-entry>\n' + [postAddressForm, receiveAddress, addressBoot].join('\n') +
      '\naddressBoot(window.__TLDA_CONFIG__.appAddress, () => import(' + encode(src) + '))\n</script>')
}

export function appAddressRoutes(address) {
  const router = express.Router()
  const { primary, origin, returnAt } = address
  router.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store')
    res.set('Referrer-Policy', 'strict-origin')
    res.set('Cross-Origin-Opener-Policy', 'same-origin')
    res.set('X-Frame-Options', 'DENY')
    next()
  })
  router.get('/status', (req, res) => {
    if (requestOrigin(req) !== origin) return res.sendStatus(404)
    const delay = returnAt === null ? null : returnAt - Date.now()
    res.json({ returnAt, delay, returning: delay !== null && delay <= 0 })
  })
  router.post('/:step', (req, res, next) => {
    const returning = returnAt !== null && Date.now() >= returnAt
    const { step } = req.params
    if (!['start', 'export', 'import'].includes(step) || (step === 'start' && !returning)) return res.sendStatus(404)
    const receiver = returning ? primary : origin
    const source = returning ? origin : primary
    const here = step === 'export' ? source : receiver
    const other = step === 'export' ? receiver : source
    if (requestOrigin(req) !== here || req.headers.origin !== other ||
        (req.headers['sec-fetch-dest'] && req.headers['sec-fetch-dest'] !== 'document') ||
        (req.headers['sec-fetch-mode'] && req.headers['sec-fetch-mode'] !== 'navigate')) return res.sendStatus(403)
    if (!req.is('application/x-www-form-urlencoded')) return res.sendStatus(415)
    res.locals.transfer = { step, other, returning }
    next()
  }, express.urlencoded({ extended: false, limit: '32mb', parameterLimit: 1 }), (req, res) => {
    const { step, other } = res.locals.transfer
    let data
    try { data = JSON.parse(req.body.data) } catch { return res.sendStatus(400) }
    if (step === 'start') {
      if (typeof data?.path !== 'string' || !/^\/(?![\\/])/.test(data.path)) return res.sendStatus(400)
    } else if (!/^[a-f0-9-]{36}$/.test(data?.nonce)) return res.sendStatus(400)
    const nonce = randomUUID()
    res.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action " +
      other + "; script-src 'nonce-" + nonce + "'")
    const script = [postAddressForm, receiveAddress, mergeAddressDrafts, transferAddress].join('\n')
    res.type('html').send('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
      '<title>Opening tlda</title><body><p>Opening tlda…</p><script type="module" nonce="' + nonce + '">' +
      script + '\ntransferAddress(' + encode(res.locals.transfer) + ',' + encode(data) + ')' +
      '.catch(error => { document.querySelector("p").textContent = "Could not finish the transfer. The source is unchanged. " + ' +
      '(error.name === "Error" ? error.message : "This browser could not save the data.") })</script>')
  })
  return router
}
