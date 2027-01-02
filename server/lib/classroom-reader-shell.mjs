import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveConfig } from '../../shared/config.mjs'

/**
 * The Classroom reader as this server's own page, for what a student keeps
 * here: everything it asks for is at the address it was opened from. Null when
 * the front end has not been built.
 */
export function classroomReaderShell(distDir, licenseKey = '') {
  const file = join(distDir, 'classroom.html')
  if (!existsSync(file)) return null
  const config = JSON.stringify({ name: 'classroom', licenseKey, pages: 'store', frontend: 'classroom', basePath: '/' }).replace(/</g, '\\u003c')
  const script = `<script>window.__TLDA_CONFIG__=(here=>({...${config},database:here,store:here}))({http:location.origin,ws:location.origin.replace(/^http/,'ws')})</script>`
  return readFileSync(file, 'utf8')
    .replace(/\s*<script>window\.__TLDA_CONFIG__=.*?<\/script>\s*/gs, '\n')
    .replace('<script type="module"', () => `${script}\n    <script type="module"`)
}

/**
 * The homework canvas's tldraw license: what this machine's daemon.yaml gives, or
 * else the file a release puts beside the server. The rest of a class server's
 * settings come from its environment, so one with neither still starts.
 */
export function canvasLicense(file, config = resolveConfig) {
  const why = []
  try {
    const key = config().licenseKey
    if (key) return key
    why.push('daemon.yaml has an empty licenseKey')
  } catch (error) { why.push(error.message) }
  try {
    const key = readFileSync(file, 'utf8').trim()
    if (key) return key
    why.push(`${file} is empty`)
  } catch (error) { why.push(error.message) }
  console.warn(`[classroom] No tldraw license, so homeworks open without their canvas: ${why.join('; ')}`)
  return ''
}
