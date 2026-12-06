#!/usr/bin/env node
/**
 * Public-hygiene check for release/JOSS surfaces and git diffs.
 *
 * Detects accidental leaks of personal home paths (/Users/<name>/, /home/<name>/),
 * private Tailscale hostnames (*.ts.net outside reserved placeholder tailnets),
 * credentials/secrets, and internal deployment markers.
 *
 * Usage:
 *   node scripts/check-public-hygiene.mjs                    # scan public surface
 *   node scripts/check-public-hygiene.mjs --diff BASE..HEAD  # also scan added lines in diff
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = resolve(fileURLToPath(import.meta.url), '..')
export const DEFAULT_ROOT = resolve(__dirname, '..')

// Public-facing files & directories always scanned on every commit/PR.
export const PUBLIC_SURFACE_PATHS = [
  'README.md',
  'ARCHITECTURE.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'LICENSE',
  'docker-compose.yml',
  'Dockerfile.selfhost',
  'paper',
  '.github/ISSUE_TEMPLATE',
  '.github/workflows/ci.yml',
]

const PLACEHOLDER_USERS = new Set(['you', 'user', 'username', 'example', 'evaluator', 'runner', 'alice', 'bob'])
const PLACEHOLDER_TAILNETS = new Set(['my-tailnet', 'example', 'example-tailnet', 'your-tailnet', 'tailnet-name'])

const PERSONAL_PATH_RE = /\/(?:Users|home)\/([A-Za-z0-9._-]+)\//g
const TAILNET_HOST_RE = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net\b/gi
const PRIVATE_MARKERS = [
  { kind: 'private-marker', re: /\bdeploy-teaching-authority\b/ },
  { kind: 'private-marker', re: /\bcormorant-matrix\b/i },
]
const CREDENTIAL_PATTERNS = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{40,}\b/,
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/,
  /\btskey-[A-Za-z0-9-]{10,}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]{6,}@/,
]

export function scanLines(text, filePath) {
  const findings = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const lineNo = i + 1

    for (const m of line.matchAll(PERSONAL_PATH_RE)) {
      if (!PLACEHOLDER_USERS.has(m[1].toLowerCase())) {
        findings.push({ kind: 'personal-path', file: filePath, line: lineNo, detail: `Personal home path segment "/${m[0].startsWith('/Users') ? 'Users' : 'home'}/<name>/"` })
      }
    }

    for (const m of line.matchAll(TAILNET_HOST_RE)) {
      const host = m[0].toLowerCase()
      const parts = host.split('.')
      const tailnetLabel = parts.length >= 3 ? parts[parts.length - 3] : ''
      if (!PLACEHOLDER_TAILNETS.has(tailnetLabel)) {
        findings.push({ kind: 'tailnet-host', file: filePath, line: lineNo, detail: 'Non-placeholder *.ts.net hostname' })
      }
    }

    for (const { kind, re } of PRIVATE_MARKERS) {
      if (re.test(line)) {
        findings.push({ kind, file: filePath, line: lineNo, detail: `Private deployment marker (${re.source})` })
      }
    }

    for (const re of CREDENTIAL_PATTERNS) {
      if (re.test(line)) {
        findings.push({ kind: 'credential', file: filePath, line: lineNo, detail: 'Credential-shaped token or URL' })
        break
      }
    }
  }
  return findings
}

function collectFiles(absPath, out) {
  if (!existsSync(absPath)) return
  const st = statSync(absPath)
  if (st.isFile()) {
    out.push(absPath)
    return
  }
  if (st.isDirectory()) {
    for (const name of readdirSync(absPath)) {
      collectFiles(join(absPath, name), out)
    }
  }
}

export function scanPublicSurface(rootDir = DEFAULT_ROOT) {
  const files = []
  for (const rel of PUBLIC_SURFACE_PATHS) {
    collectFiles(join(rootDir, rel), files)
  }
  const findings = []
  for (const abs of files) {
    const rel = relative(rootDir, abs)
    if (/\.(png|jpg|jpeg|pdf|ico|woff2?|ttf|zip|gz)$/i.test(rel)) continue
    const text = readFileSync(abs, 'utf8')
    findings.push(...scanLines(text, rel))
  }
  return { filesScanned: files.length, findings }
}

const DIFF_SKIP_PREFIXES = [
  'scripts/public-history/fixtures/',
]

export function scanGitDiff(diffRange, rootDir = DEFAULT_ROOT) {
  const raw = execFileSync('git', ['diff', '--unified=0', '--no-color', diffRange], {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  })
  const findings = []
  let currentFile = null
  let currentLine = 0
  for (const line of raw.split('\n')) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice('+++ b/'.length)
      continue
    }
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
    if (hunk) {
      currentLine = Number(hunk[1])
      continue
    }
    if (!currentFile || DIFF_SKIP_PREFIXES.some(p => currentFile.startsWith(p))) continue
    if (currentFile === 'scripts/check-public-hygiene.mjs' || currentFile === 'scripts/check-public-hygiene.test.mjs' || currentFile === 'test/fly-selfhost-entrypoint.test.mjs') {
      continue
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      const content = line.slice(1)
      const hits = scanLines(content, currentFile)
      for (const hit of hits) {
        findings.push({ ...hit, line: currentLine })
      }
      currentLine++
    }
  }
  return findings
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const diffIdx = process.argv.indexOf('--diff')
  const diffRange = diffIdx !== -1 ? process.argv[diffIdx + 1] : null
  const surface = scanPublicSurface()
  const diffFindings = diffRange ? scanGitDiff(diffRange) : []
  const all = [...surface.findings, ...diffFindings]
  console.log(`Public-hygiene scan: ${surface.filesScanned} public-surface files scanned` + (diffRange ? ` + diff ${diffRange}` : ''))
  if (all.length === 0) {
    console.log('PASS: zero private paths, tailnet hostnames, credentials, or deployment markers found')
  } else {
    console.error(`FAIL: ${all.length} public-hygiene finding(s):`)
    for (const f of all) {
      console.error(`  - [${f.kind}] ${f.file}:${f.line} — ${f.detail}`)
    }
    process.exit(1)
  }
}
