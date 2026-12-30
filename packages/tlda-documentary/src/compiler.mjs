/**
 * Pure-Node static bundle compiler & bundle auditor for Explorable TLDA Documentary.
 *
 * Compiles an explicit allowlisted `manifest.json` (plus its referenced local
 * relative assets) into a self-contained, quiet static site that runs under ANY
 * arbitrary subpath (e.g., `/talks/learning-to-look/` or `/sub/path/doc/`) with:
 *   - zero TLDA server, account, or install required,
 *   - zero CDN / external runtime requests (KaTeX CSS, JS, and woff2 fonts vendored locally),
 *   - zero unallowlisted data, raw logs, hidden reasoning, or sibling evidence-key leakage.
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateAndNormalizeManifest } from './schema.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = resolve(__dirname, '..')
const REPO_ROOT = resolve(PKG_ROOT, '..', '..')

function findKatexDist() {
  const candidates = [
    join(PKG_ROOT, 'node_modules', 'katex', 'dist'),
    join(REPO_ROOT, 'node_modules', 'katex', 'dist'),
  ]
  for (const dir of candidates) {
    if (existsSync(join(dir, 'katex.min.js')) && existsSync(join(dir, 'katex.min.css'))) {
      return dir
    }
  }
  return null
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function buildIndexHtml(manifest) {
  const title = escapeHtml(manifest.title)
  const subtitle = manifest.subtitle ? escapeHtml(manifest.subtitle) : ''
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <link rel="icon" href="data:,">
  <title>${title}</title>
  <link rel="stylesheet" href="./vendor/katex/katex.min.css">
  <link rel="stylesheet" href="./runtime/player.css">
</head>
<body>
  <div id="app" class="doc-shell" data-documentary-id="${escapeHtml(manifest.id)}">
    <header class="doc-topbar">
      <div class="doc-topbar-left">
        <h1 class="doc-title">${title}</h1>
        ${subtitle ? `<span class="doc-subtitle">${subtitle}</span>` : ''}
      </div>
      <div class="doc-topbar-actions">
        <span id="doc-date-badge" class="doc-meta-pill">${escapeHtml(manifest.dateLabel || '')}</span>
        <button id="btn-transcript" type="button" class="doc-btn" aria-expanded="false" aria-controls="transcript-drawer" title="Toggle readable transcript (T)">Transcript</button>
        <button id="btn-theme" type="button" class="doc-btn" aria-pressed="false" title="Toggle light/dark theme">Theme</button>
      </div>
    </header>
    <main class="doc-loading-fallback" id="doc-root">
      <p>Loading explorable documentary…</p>
    </main>
  </div>
  <noscript>
    <div style="max-width:720px;margin:2rem auto;padding:1rem;font-family:system-ui,sans-serif">
      <h2>${title}</h2>
      <p>Enable JavaScript to explore the interactive timeline and transcript.</p>
    </div>
  </noscript>
  <script defer src="./vendor/katex/katex.min.js"></script>
  <script type="module" src="./runtime/player.mjs"></script>
</body>
</html>
`
}

function copyKatexVendor(outDir) {
  const katexDist = findKatexDist()
  if (!katexDist) {
    throw new Error('Could not locate node_modules/katex/dist to vendor offline math rendering')
  }
  const dest = join(outDir, 'vendor', 'katex')
  const fontsDest = join(dest, 'fonts')
  mkdirSync(fontsDest, { recursive: true })
  copyFileSync(join(katexDist, 'katex.min.js'), join(dest, 'katex.min.js'))
  copyFileSync(join(katexDist, 'katex.min.css'), join(dest, 'katex.min.css'))
  const srcFonts = join(katexDist, 'fonts')
  if (existsSync(srcFonts)) {
    for (const file of readdirSync(srcFonts)) {
      if (file.endsWith('.woff2')) {
        copyFileSync(join(srcFonts, file), join(fontsDest, file))
      }
    }
  }
  return { katexVendored: true, woff2Count: readdirSync(fontsDest).length }
}

/**
 * Compile a curated `manifest.json` into a quiet self-contained static bundle.
 */
export function buildDocumentary({ manifestPath, outDir, clean = true }) {
  const absManifest = resolve(manifestPath)
  const manifestDir = dirname(absManifest)
  const absOut = resolve(outDir)

  if (!existsSync(absManifest)) {
    throw new Error(`Manifest not found: ${absManifest}`)
  }

  let raw
  try {
    raw = JSON.parse(readFileSync(absManifest, 'utf8'))
  } catch (err) {
    throw new Error(`Invalid JSON in ${absManifest}: ${err.message}`)
  }

  const validation = validateAndNormalizeManifest(raw)
  if (!validation.ok) {
    const err = new Error(`Manifest validation failed:\n- ${validation.errors.join('\n- ')}`)
    err.validationErrors = validation.errors
    throw err
  }

  const { manifest, assetPaths } = validation

  // Verify every explicitly allowlisted local asset exists before writing output
  const copiedAssets = []
  for (const rel of assetPaths) {
    const src = resolve(manifestDir, rel)
    const relFromRoot = relative(manifestDir, src)
    if (relFromRoot.startsWith('..') || !existsSync(src)) {
      throw new Error(`Allowlisted asset not found inside manifest directory: ${rel}`)
    }
    copiedAssets.push({ rel, src })
  }

  if (clean && existsSync(absOut)) {
    rmSync(absOut, { recursive: true, force: true })
  }
  mkdirSync(join(absOut, 'data'), { recursive: true })
  mkdirSync(join(absOut, 'runtime'), { recursive: true })

  // 1. Write strictly allowlisted compiled data JSON (zero extra fields, zero evidence-key)
  const dataPath = join(absOut, 'data', 'documentary.json')
  writeFileSync(dataPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  // 2. Copy explicitly referenced relative assets only
  for (const { rel, src } of copiedAssets) {
    const target = join(absOut, rel)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(src, target)
  }

  // 3. Copy browser runtime ESM modules + CSS (pure relative imports, zero bundler required)
  const runtimeFiles = [
    [join(__dirname, 'timeline.mjs'), join(absOut, 'runtime', 'timeline.mjs')],
    [join(__dirname, 'runtime', 'render-math.mjs'), join(absOut, 'runtime', 'render-math.mjs')],
    [join(__dirname, 'runtime', 'player.mjs'), join(absOut, 'runtime', 'player.mjs')],
    [join(__dirname, 'runtime', 'player.css'), join(absOut, 'runtime', 'player.css')],
  ]
  for (const [src, dest] of runtimeFiles) {
    if (!existsSync(src)) throw new Error(`Missing runtime file: ${src}`)
    copyFileSync(src, dest)
  }

  // 4. Vendor KaTeX locally for zero external/CDN network requests
  const katexInfo = copyKatexVendor(absOut)

  // 5. Write subpath-safe index.html
  writeFileSync(join(absOut, 'index.html'), buildIndexHtml(manifest), 'utf8')

  // 6. Run static bundle privacy & subpath audit
  const audit = auditStaticBundle(absOut, { expectedManifest: manifest })
  if (!audit.ok) {
    const err = new Error(`Static bundle audit failed:\n- ${audit.findings.join('\n- ')}`)
    err.audit = audit
    throw err
  }

  writeFileSync(join(absOut, 'audit.json'), `${JSON.stringify(audit, null, 2)}\n`, 'utf8')

  return {
    ok: true,
    outDir: absOut,
    manifestId: manifest.id,
    cueCount: manifest.cues.length,
    segmentCount: manifest.timeline.segments.length,
    messageCount: manifest.conversation.length,
    sourceRevisionCount: manifest.sourceRevisions.length,
    buildCount: manifest.builds.length,
    sidePathCount: manifest.sidePaths.length,
    assetCount: copiedAssets.length,
    katexInfo,
    audit,
  }
}

const AUDIT_TEXT_EXTS = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.txt'])

const BUNDLE_FORBIDDEN_PATTERNS = [
  { label: 'macOS home path', re: /\/Users\/[A-Za-z0-9._-]+\// },
  { label: 'Linux home path', re: /\/home\/[A-Za-z0-9._-]+\// },
  { label: 'private tailnet hostname', re: /\.ts\.net\b/i },
  { label: 'localhost URL', re: /https?:\/\/(?:localhost|127\.0\.0\.1)\b/i },
  { label: 'TLDA API route', re: /['"`]\/api\/(?:projects|fleet|playbacks|recordings)\b/ },
  { label: 'evidence-key filename leak', re: /evidence-key\.(?:json|md)/i },
  { label: 'rawLogs/hiddenReasoning key', re: /"(?:rawLogs|hiddenReasoning|rawTranscript|databaseDump)"\s*:/ },
]

function walkFiles(rootDir, curDir = rootDir, acc = []) {
  for (const name of readdirSync(curDir)) {
    const full = join(curDir, name)
    const st = statSync(full)
    if (st.isDirectory()) walkFiles(rootDir, full, acc)
    else acc.push({ full, rel: relative(rootDir, full) })
  }
  return acc
}

/**
 * Inspect an emitted static bundle for privacy leaks, root-relative asset bugs,
 * external CDN tags, or unallowlisted files.
 */
export function auditStaticBundle(bundleDir, { expectedManifest = null } = {}) {
  const absDir = resolve(bundleDir)
  const findings = []
  const files = walkFiles(absDir).filter(f => f.rel !== 'audit.json')

  const relPaths = files.map(f => f.rel).sort()
  for (const rel of relPaths) {
    if (/evidence-key/i.test(rel) || /pins\.json$/i.test(rel) || /SCHEMA\.md$/i.test(rel)) {
      findings.push(`Private/non-exported file leaked into bundle: ${rel}`)
    }
  }

  for (const { full, rel } of files) {
    const ext = extname(rel).toLowerCase()
    if (!AUDIT_TEXT_EXTS.has(ext)) continue
    // Skip vendored KaTeX minified files for generic URL regexes; scan our own code + data + HTML + SVG
    if (rel.startsWith('vendor/katex/')) continue

    const text = readFileSync(full, 'utf8')
    for (const { label, re } of BUNDLE_FORBIDDEN_PATTERNS) {
      if (re.test(text)) {
        findings.push(`${rel}: forbidden ${label}`)
      }
    }

    if (ext === '.html') {
      // Ensure all <script src>, <link href>, <img src> are strictly relative (./...) for arbitrary subpath safety
      const attrRe = /<(?:script|link|img|audio)\b[^>]*\b(?:src|href)=["']([^"']+)["']/gi
      let m
      while ((m = attrRe.exec(text))) {
        const url = m[1]
        if (url.startsWith('/') || /^https?:\/\//i.test(url)) {
          findings.push(`${rel}: non-relative asset URL "${url}" breaks arbitrary subpath or offline loading`)
        }
      }
    }
  }

  const requiredFiles = [
    'index.html',
    'data/documentary.json',
    'runtime/player.mjs',
    'runtime/player.css',
    'runtime/timeline.mjs',
    'runtime/render-math.mjs',
    'vendor/katex/katex.min.js',
    'vendor/katex/katex.min.css',
  ]
  for (const req of requiredFiles) {
    if (!existsSync(join(absDir, req))) {
      findings.push(`Missing required static bundle file: ${req}`)
    }
  }

  return {
    ok: findings.length === 0,
    checkedFiles: relPaths.length,
    manifestId: expectedManifest?.id || null,
    findings,
  }
}
