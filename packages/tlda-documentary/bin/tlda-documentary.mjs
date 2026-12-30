#!/usr/bin/env node
/**
 * tlda-documentary — repeatable authoring CLI for Explorable TLDA Documentaries.
 *
 * Commands:
 *   validate <manifest.json>
 *   build    <manifest.json> --out <dir>
 *   audit    <bundle-dir>
 *   serve    <bundle-dir> [--subpath /talks/learning-to-look/] [--port 0]
 */

import { createServer } from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, normalize, resolve } from 'node:path'
import { validateAndNormalizeManifest } from '../src/schema.mjs'
import { auditStaticBundle, buildDocumentary } from '../src/compiler.mjs'

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
}

function parseFlags(argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      const key = arg.slice(2)
      const next = argv[i + 1]
      if (!next || next.startsWith('--')) {
        flags[key] = true
      } else {
        flags[key] = next
        i++
      }
    } else {
      positional.push(arg)
    }
  }
  return { positional, flags }
}

function usage() {
  console.log(`tlda-documentary — compile and inspect Explorable TLDA Documentary bundles

Usage:
  tlda-documentary validate <manifest.json>
  tlda-documentary build <manifest.json> --out <dir>
  tlda-documentary audit <bundle-dir>
  tlda-documentary serve <bundle-dir> [--subpath /talks/demo/] [--port 4173] [--host 127.0.0.1]
`)
}

export function startStaticSubpathServer({ bundleDir, subpath = '/', port = 0, host = '127.0.0.1' }) {
  const absDir = resolve(bundleDir)
  let cleanPrefix = String(subpath || '/').trim()
  if (!cleanPrefix.startsWith('/')) cleanPrefix = `/${cleanPrefix}`
  if (!cleanPrefix.endsWith('/')) cleanPrefix = `${cleanPrefix}/`

  const server = createServer((req, res) => {
    const urlObj = new URL(req.url || '/', `http://${host}`)
    const reqPath = decodeURIComponent(urlObj.pathname)
    if (reqPath === cleanPrefix.slice(0, -1) && cleanPrefix !== '/') {
      res.writeHead(302, { Location: `${cleanPrefix}${urlObj.search}` })
      res.end()
      return
    }
    if (!reqPath.startsWith(cleanPrefix)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(`Not found (documentary mounted at ${cleanPrefix})`)
      return
    }
    let rel = reqPath.slice(cleanPrefix.length)
    if (!rel || rel.endsWith('/')) rel += 'index.html'
    const safeRel = normalize(rel).replace(/^(\.\.(\/|\\|$))+/, '')
    const full = join(absDir, safeRel)
    if (!full.startsWith(absDir) || !existsSync(full) || statSync(full).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(`Asset not found: ${safeRel}`)
      return
    }
    const ext = extname(full).toLowerCase()
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    })
    res.end(readFileSync(full))
  })

  return new Promise((resolveReady, rejectReady) => {
    server.once('error', rejectReady)
    server.listen(Number(port) || 0, host, () => {
      const addr = server.address()
      resolveReady({
        server,
        port: addr.port,
        host,
        subpath: cleanPrefix,
        url: `http://${host}:${addr.port}${cleanPrefix}`,
      })
    })
  })
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2)
  const { positional, flags } = parseFlags(rest)

  if (!cmd || cmd === '--help' || cmd === '-h') {
    usage()
    process.exit(0)
  }

  if (cmd === 'validate') {
    const manifestPath = positional[0]
    if (!manifestPath) { usage(); process.exit(2) }
    const raw = JSON.parse(readFileSync(resolve(manifestPath), 'utf8'))
    const result = validateAndNormalizeManifest(raw)
    if (!result.ok) {
      console.error('INVALID manifest:\n- ' + result.errors.join('\n- '))
      process.exit(1)
    }
    console.log(JSON.stringify({
      ok: true,
      id: result.manifest.id,
      cues: result.manifest.cues.length,
      segments: result.manifest.timeline.segments.length,
      messages: result.manifest.conversation.length,
      sourceRevisions: result.manifest.sourceRevisions.length,
      builds: result.manifest.builds.length,
      sidePaths: result.manifest.sidePaths.length,
      assets: result.assetPaths,
    }, null, 2))
    return
  }

  if (cmd === 'build') {
    const manifestPath = positional[0]
    const outDir = flags.out
    if (!manifestPath || !outDir) {
      console.error('Usage: tlda-documentary build <manifest.json> --out <dir>')
      process.exit(2)
    }
    const result = buildDocumentary({ manifestPath, outDir })
    console.log(JSON.stringify(result, null, 2))
    return
  }

  if (cmd === 'audit') {
    const bundleDir = positional[0]
    if (!bundleDir) { usage(); process.exit(2) }
    const audit = auditStaticBundle(bundleDir)
    console.log(JSON.stringify(audit, null, 2))
    if (!audit.ok) process.exit(1)
    return
  }

  if (cmd === 'serve') {
    const bundleDir = positional[0]
    if (!bundleDir) { usage(); process.exit(2) }
    const started = await startStaticSubpathServer({
      bundleDir,
      subpath: flags.subpath || '/',
      port: flags.port ? Number(flags.port) : 4173,
      host: flags.host || '127.0.0.1',
    })
    console.log(`Serving Explorable TLDA Documentary at ${started.url}`)
    return
  }

  console.error(`Unknown command: ${cmd}`)
  usage()
  process.exit(2)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(err => {
    console.error(err?.message || err)
    process.exit(1)
  })
}
