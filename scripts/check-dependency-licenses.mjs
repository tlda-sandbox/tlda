#!/usr/bin/env node
/**
 * Dependency license compatibility check against tlda's root MIT LICENSE.
 *
 * Scans root, server/, and mcp-server/ package-lock.json files, parses SPDX
 * expressions (including compound OR / AND expressions), verifies permissive
 * MIT compatibility, and enforces an explicit documented allowlist for the few
 * packages whose lockfile metadata requires special handling (the tldraw SDK
 * license documented in README.md, plus legacy/missing lockfile license fields
 * whose actual package license has been verified).
 *
 * Usage:
 *   node scripts/check-dependency-licenses.mjs [--json]
 */

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = resolve(fileURLToPath(import.meta.url), '..')
export const DEFAULT_ROOT = resolve(__dirname, '..')

export const LOCKFILES = [
  'package-lock.json',
  'server/package-lock.json',
  'mcp-server/package-lock.json',
]

// Permissive licenses compatible with distributing tlda under the MIT License.
export const ALLOWED_PROD_LICENSES = new Set([
  'MIT',
  'MIT-0',
  'ISC',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  '0BSD',
  'BlueOak-1.0.0',
  'Unlicense',
  'CC0-1.0',
  'Zlib',
  'Python-2.0',
  'Public Domain',
  'WTFPL',
])

// Additional licenses acceptable only for dev-only data/build packages
// (e.g., caniuse-lite browser compatibility database under CC-BY-4.0).
export const ALLOWED_DEV_ONLY_LICENSES = new Set([
  'CC-BY-4.0',
])

// Explicitly reviewed exceptions pinned by package name (and version when
// metadata is missing from package-lock.json). Any new exception must be
// justified here and, if non-permissive, documented in README.md.
export const DOCUMENTED_EXCEPTIONS = [
  {
    match: ({ name, license }) =>
      (name === 'tldraw' || name.startsWith('@tldraw/')) &&
      license === 'SEE LICENSE IN LICENSE.md',
    reason: 'tldraw SDK license — explicitly documented in README.md#third-party-licenses',
    requiresReadmeNotice: true,
  },
  {
    match: ({ name, version, license }) =>
      name === 'qrcode-terminal' && version === '0.12.0' && !license,
    reason: 'qrcode-terminal@0.12.0 declares legacy package.json licenses: [{ type: "Apache 2.0" }]',
    requiresReadmeNotice: false,
  },
  {
    match: ({ name, version, license }) =>
      name === 'khroma' && version === '2.1.0' && !license,
    reason: 'khroma@2.1.0 ships an MIT license file in the package tarball but omits the package.json license field',
    requiresReadmeNotice: false,
  },
]

function packageNameFromLockKey(lockKey) {
  const idx = lockKey.lastIndexOf('node_modules/')
  if (idx === -1) return lockKey
  return lockKey.slice(idx + 'node_modules/'.length)
}

function tokenizeSpdx(expr) {
  const tokens = []
  let i = 0
  while (i < expr.length) {
    if (/\s/.test(expr[i])) { i++; continue }
    if (expr[i] === '(' || expr[i] === ')') {
      tokens.push(expr[i++])
      continue
    }
    const start = i
    while (i < expr.length && expr[i] !== '(' && expr[i] !== ')' && !/\s/.test(expr[i])) i++
    const word = expr.slice(start, i)
    // Combine "Public" + "Domain" if present
    if (word === 'Public' && expr.slice(i).match(/^\s+Domain\b/)) {
      const m = expr.slice(i).match(/^\s+Domain\b/)
      i += m[0].length
      tokens.push('Public Domain')
    } else {
      tokens.push(word)
    }
  }
  return tokens
}

/**
 * Evaluate whether an SPDX license expression is satisfied by the allowed set.
 * Supports parenthesized expressions with AND (both must be allowed) and
 * OR (at least one must be allowed).
 */
export function isSpdxAllowed(expression, allowedSet) {
  if (typeof expression !== 'string' || !expression.trim()) return false
  const trimmed = expression.trim()
  if (allowedSet.has(trimmed)) return true

  const tokens = tokenizeSpdx(trimmed)
  let pos = 0

  function parseOr() {
    let left = parseAnd()
    while (pos < tokens.length && tokens[pos] === 'OR') {
      pos++
      const right = parseAnd()
      left = left || right
    }
    return left
  }

  function parseAnd() {
    let left = parseAtom()
    while (pos < tokens.length && tokens[pos] === 'AND') {
      pos++
      const right = parseAtom()
      left = left && right
    }
    return left
  }

  function parseAtom() {
    if (pos >= tokens.length) return false
    const tok = tokens[pos]
    if (tok === '(') {
      pos++
      const inner = parseOr()
      if (tokens[pos] !== ')') return false
      pos++
      return inner
    }
    if (tok === ')' || tok === 'AND' || tok === 'OR') return false
    pos++
    return allowedSet.has(tok)
  }

  const ok = parseOr()
  return ok && pos === tokens.length
}

export function checkDependencyLicenses(rootDir = DEFAULT_ROOT) {
  const violations = []
  const exceptionsUsed = []
  const licenseCounts = new Map()
  let totalPackages = 0

  const licenseFile = join(rootDir, 'LICENSE')
  if (!existsSync(licenseFile)) {
    violations.push({ file: 'LICENSE', package: '(root)', license: '(missing)', reason: 'Root LICENSE file is missing' })
  } else {
    const licenseText = readFileSync(licenseFile, 'utf8')
    if (!/\bMIT License\b/.test(licenseText)) {
      violations.push({ file: 'LICENSE', package: '(root)', license: '(unexpected)', reason: 'Root LICENSE does not declare MIT License' })
    }
  }

  const rootPkgPath = join(rootDir, 'package.json')
  if (existsSync(rootPkgPath)) {
    const rootPkg = JSON.parse(readFileSync(rootPkgPath, 'utf8'))
    if (rootPkg.license !== 'MIT') {
      violations.push({ file: 'package.json', package: rootPkg.name || '(root)', license: String(rootPkg.license || '(missing)'), reason: 'package.json license must match root MIT LICENSE' })
    }
  }

  const readmePath = join(rootDir, 'README.md')
  const readmeText = existsSync(readmePath) ? readFileSync(readmePath, 'utf8') : ''
  const hasTldrawReadmeNotice = /tldraw license/i.test(readmeText)

  for (const relLock of LOCKFILES) {
    const absLock = join(rootDir, relLock)
    if (!existsSync(absLock)) continue
    const lock = JSON.parse(readFileSync(absLock, 'utf8'))
    const packages = lock.packages || {}

    for (const [lockKey, entry] of Object.entries(packages)) {
      if (!lockKey || entry.link) continue
      totalPackages++
      const name = entry.name || packageNameFromLockKey(lockKey)
      const version = entry.version || ''
      const dev = Boolean(entry.dev)
      const rawLicense = typeof entry.license === 'string'
        ? entry.license.trim()
        : (Array.isArray(entry.licenses)
          ? entry.licenses.map(l => (typeof l === 'string' ? l : l?.type)).filter(Boolean).join(' OR ')
          : '')

      const displayLicense = rawLicense || '(missing)'
      licenseCounts.set(displayLicense, (licenseCounts.get(displayLicense) || 0) + 1)

      const allowedSet = dev
        ? new Set([...ALLOWED_PROD_LICENSES, ...ALLOWED_DEV_ONLY_LICENSES])
        : ALLOWED_PROD_LICENSES

      if (rawLicense && isSpdxAllowed(rawLicense, allowedSet)) {
        continue
      }

      const exception = DOCUMENTED_EXCEPTIONS.find(ex => ex.match({ name, version, license: rawLicense, dev }))
      if (exception) {
        if (exception.requiresReadmeNotice && !hasTldrawReadmeNotice) {
          violations.push({
            file: relLock,
            package: `${name}@${version}`,
            license: displayLicense,
            reason: 'README.md is missing required Third-party licenses disclosure for tldraw SDK',
          })
        } else {
          exceptionsUsed.push({ file: relLock, package: `${name}@${version}`, license: displayLicense, reason: exception.reason })
        }
        continue
      }

      violations.push({
        file: relLock,
        package: `${name}@${version}`,
        license: displayLicense,
        dev,
        reason: rawLicense
          ? `License "${rawLicense}" is not in the MIT-compatible allowlist`
          : 'Missing license metadata in lockfile and not in documented exceptions',
      })
    }
  }

  return {
    ok: violations.length === 0,
    totalPackages,
    licenseSummary: Object.fromEntries([...licenseCounts.entries()].sort((a, b) => b[1] - a[1])),
    exceptionsUsed,
    violations,
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const asJson = process.argv.includes('--json')
  const report = checkDependencyLicenses()
  if (asJson) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(`License scan: ${report.totalPackages} lockfile entries checked across ${LOCKFILES.length} lockfiles`)
    console.log(`Documented exceptions matched: ${report.exceptionsUsed.length}`)
    if (report.violations.length === 0) {
      console.log('PASS: all dependencies are MIT-compatible or explicitly documented')
    } else {
      console.error(`FAIL: ${report.violations.length} incompatible or undocumented license violation(s):`)
      for (const v of report.violations) {
        console.error(`  - [${v.file}] ${v.package}: ${v.license} — ${v.reason}`)
      }
    }
  }
  if (!report.ok) process.exit(1)
}
