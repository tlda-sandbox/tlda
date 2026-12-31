// End-to-end Classroom WebAuthn passkey verification using Chromium's CDP
// virtual authenticator against an isolated loopback Classroom backend serving
// the built SPA bundle.
//
// Usage:
//   node tests/classroom-passkeys.browser.mjs [--dist /path/to/dist]
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import express from 'express'
import { chromium } from 'playwright'

import { ClassroomStore } from '../server/lib/classroom-store.mjs'
import { createClassroomRouter } from '../server/routes/classroom-api.mjs'

const distArgIdx = process.argv.indexOf('--dist')
const distDir = resolve(distArgIdx >= 0 && process.argv[distArgIdx + 1]
  ? process.argv[distArgIdx + 1]
  : join(process.cwd(), 'dist'))

if (!existsSync(join(distDir, 'classroom.html'))) {
  throw new Error(`Built Classroom SPA not found at ${distDir}/classroom.html — run vite build or pass --dist <dir>`)
}

const workDir = mkdtempSync(join(tmpdir(), 'classroom-passkeys-e2e-'))
const store = new ClassroomStore(join(workDir, 'classroom.db'))
store.upsertCourse({ id: 'qtm285', title: 'QTM 285', preferredName: 'Skip' })
store.upsertCourse({ id: 'ponds', title: 'Ponds', preferredName: 'Instructor' })

let baseUrl = ''
const app = express()
app.use(express.json())
app.use('/api/classroom', createClassroomRouter({
  store,
  submissionFiles: { read: async () => Buffer.alloc(0) },
  projectDir: () => workDir,
  sourceDir: () => workDir,
}))
// Serve classroom.html pointed strictly at this isolated loopback backend so
// the test never touches any live environment configured in daemon.yaml.
app.get(['/', '/classroom.html'], (_req, res) => {
  const wsUrl = baseUrl.replace(/^http:/, 'ws:')
  const isolatedConfig = { database: { http: baseUrl, ws: wsUrl }, store: { http: baseUrl, ws: wsUrl } }
  const html = readFileSync(join(distDir, 'classroom.html'), 'utf8')
    .replace(/window\.__TLDA_CONFIG__=.*?<\/script>/, `window.__TLDA_CONFIG__=${JSON.stringify(isolatedConfig)}</script>`)
  res.type('html').send(html)
})
app.use(express.static(distDir))

const server = await new Promise(resolveServer => {
  const s = app.listen(0, '127.0.0.1', () => resolveServer(s))
})
const { port } = server.address()
baseUrl = `http://localhost:${port}`

const browser = await chromium.launch()
const consoleErrors = []
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const page = await context.newPage()
  page.on('pageerror', err => consoleErrors.push(String(err)))

  const cdp = await context.newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })

  // 1. A student joins and makes a passkey.
  await page.goto(`${baseUrl}/classroom.html?workspace=classroom-register&course=qtm285`, { waitUntil: 'domcontentloaded' })
  await page.getByLabel('Name', { exact: true }).fill('Ada Lovelace')
  await page.getByLabel('University email').fill('ada@school.example')
  await page.getByRole('button', { name: 'Join', exact: true }).click()
  await page.getByRole('button', { name: 'Make a passkey' }).click()
  await page.getByText('Signed in as Ada Lovelace.').waitFor()

  // 2. Open the course view, verify the passkey appears in the one account menu, then sign out.
  await page.goto(`${baseUrl}/classroom.html?course=qtm285`, { waitUntil: 'domcontentloaded' })
  await page.getByText('Ada Lovelace').first().waitFor()
  await page.locator('button.classroom-account-chip').click()
  await page.locator('.classroomPasskeyList li').first().waitFor()
  // Passkey-only: signed in, the menu shows identity, passkeys, Positron, and
  // sign-out — and no credential box, switcher, or device-transfer UI.
  assert.match(await page.locator('.classroom-account-identity').innerText(), /Ada Lovelace/)
  assert.equal(await page.locator('.classroom-account-positron').count(), 1, 'student gets Connect Positron')
  assert.equal(await page.locator('.classroom-account-popover input').count(), 0, 'no credential box while signed in')
  assert.equal(await page.locator('.classroom-account-popover details').count(), 0, 'no nested disclosures')
  assert.equal(await page.getByRole('button', { name: 'Sign in with passkey' }).count(), 0, 'never asked to sign in while signed in')
  await page.getByRole('button', { name: 'Sign out' }).click()

  // Wait for reload into signed-out state and open the account menu.
  await page.waitForLoadState('domcontentloaded')
  await page.locator('button.classroom-account-chip').click()

  // 3. Sign back in using only the passkey (no cookie, no localStorage token).
  await page.getByRole('link', { name: 'Join this class' }).waitFor()
  assert.equal(await page.locator('.classroom-account-popover input').count(), 0, 'no credential box while signed out either')
  const signInPasskeyBtn = page.getByRole('button', { name: 'Sign in with passkey' }).first()
  await signInPasskeyBtn.waitFor()
  await signInPasskeyBtn.click()
  await page.getByText('Ada Lovelace').first().waitFor()

  // Verify token was remembered for the switcher.
  const storedRaw = await page.evaluate(() => window.localStorage.getItem('tlda-classroom-token:qtm285'))
  assert.ok(storedRaw && storedRaw.includes('Ada Lovelace'), 'passkey sign-in remembered Ada in ClassroomAccountMenu storage')

  // A second class, picked from the list, with the passkey and nothing typed.
  await page.goto(`${baseUrl}/classroom.html?workspace=classroom-register`, { waitUntil: 'domcontentloaded' })
  await page.getByRole('button', { name: 'Ponds' }).click()
  await page.getByRole('button', { name: 'Join with my passkey' }).click()
  await page.getByRole('heading', { name: 'You’re in Ponds' }).waitFor()
  await page.getByText('Signed in as Ada Lovelace.').waitFor()
  await page.goto(`${baseUrl}/classroom.html?course=qtm285`, { waitUntil: 'domcontentloaded' })
  await page.getByText('Ada Lovelace').first().waitFor()

  // 4. Revoke the passkey, sign out, and confirm the revoked passkey is refused.
  await page.locator('button.classroom-account-chip').click()
  await page.locator('.classroomPasskeyList button:has-text("Remove")').first().click()
  await page.getByText('Passkey removed.').waitFor()
  await page.getByRole('button', { name: 'Sign out' }).click()
  await page.waitForLoadState('domcontentloaded')

  await page.locator('button.classroom-account-chip').click()
  await page.getByRole('button', { name: 'Sign in with passkey' }).first().click()
  await page.locator('[role="alert"]').filter({ hasText: /not active/i }).first().waitFor()

  assert.deepEqual(consoleErrors, [], `unexpected page errors: ${consoleErrors.join('; ')}`)
  console.log('PASS classroom-passkeys: register -> save passkey -> sign out -> passkey sign-in -> revoke -> revoked passkey rejected')
} finally {
  await browser.close()
  await new Promise(resolveClose => server.close(resolveClose))
  store.close()
  rmSync(workDir, { recursive: true, force: true })
}
