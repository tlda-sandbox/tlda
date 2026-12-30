/**
 * tex-xr-deps.mjs — Transitive `\input`/`\include` + `\externaldocument` (`xr` / `xr-hyper`)
 * dependency discovery and topological companion ordering for TeX targets.
 *
 * Why transitive scanning is required: real multi-edition papers (such as
 * `balancing-hazards/arXiv_v2.tex`) use a thin wrapper (`\input{paper_body}`)
 * while `\usepackage{xr}` and `\externaldocument{supplement}` live inside
 * `paper_body.tex`, and `supplement.tex` may reciprocally declare
 * `\externaldocument{arXiv_v2}`.
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, extname, join, relative, sep } from 'node:path'

/**
 * Strip unescaped `%` TeX comments line-by-line (`\%` stays literal; `\\%` starts
 * a comment after the escaped backslash).
 */
export function stripTexComments(source) {
  return String(source).split('\n').map(line => {
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '%') {
        let backslashes = 0
        for (let j = i - 1; j >= 0 && line[j] === '\\'; j--) backslashes++
        if (backslashes % 2 === 0) return line.slice(0, i)
      }
    }
    return line
  }).join('\n')
}

function toPosixPath(relPath) {
  return String(relPath || '').split(sep).join('/')
}

function resolveContainedTexPath(realSrcDir, searchDirs, rawSpec) {
  const cleaned = String(rawSpec || '').trim().replace(/^"+|"+$/g, '')
  if (!cleaned || cleaned.startsWith('/') || cleaned.includes('\\') || cleaned.includes('\0')) {
    return null
  }
  const hasExt = Boolean(extname(cleaned))
  const suffixes = hasExt ? [''] : ['.tex', '']
  for (const dir of searchDirs) {
    if (!dir) continue
    for (const suffix of suffixes) {
      const candidate = join(dir, `${cleaned}${suffix}`)
      let st
      try { st = statSync(candidate) } catch { continue }
      if (!st.isFile()) continue
      let realCandidate
      try { realCandidate = realpathSync(candidate) } catch { continue }
      if (realCandidate !== realSrcDir && !realCandidate.startsWith(realSrcDir + sep)) {
        continue
      }
      return toPosixPath(relative(realSrcDir, realCandidate))
    }
  }
  return null
}

/**
 * Walk `mainFile` and all transitively `\input` / `\include` / `\subfile`d TeX
 * files inside `srcDir` (ignoring `%` comments and breaking `\input` cycles),
 * returning distinct `\externaldocument` / `\externalcitedocument` target specs
 * in encounter order.
 */
export function collectReachableExternalDocuments(srcDir, mainFile) {
  if (!srcDir || !mainFile || !existsSync(srcDir)) return []
  let realSrcDir
  try { realSrcDir = realpathSync(srcDir) } catch { return [] }

  const entryRel = resolveContainedTexPath(realSrcDir, [realSrcDir], mainFile)
  if (!entryRel) return []

  const mainTexDir = join(realSrcDir, dirname(entryRel))
  const visitedFiles = new Set()
  const queue = [entryRel]
  const externalSpecs = []
  const seenSpecs = new Set()

  const bracedIncludeRe = /\\(?:input|include|subfile)\s*\{([^}]+)\}/g
  const primitiveInputRe = /\\input(?![A-Za-z@])\s+([^\s%{}]+)/g
  const externalDocRe = /\\external(?:cite)?document\*?(?:\s*\[[^\]]*\]){0,2}\s*\{([^}]+)\}/g

  while (queue.length > 0) {
    const currentRel = queue.shift()
    if (!currentRel || visitedFiles.has(currentRel)) continue
    visitedFiles.add(currentRel)

    let rawSource
    try { rawSource = readFileSync(join(realSrcDir, currentRel), 'utf8') } catch { continue }
    const stripped = stripTexComments(rawSource)

    for (const match of stripped.matchAll(externalDocRe)) {
      const spec = match[1].trim()
      if (!spec || seenSpecs.has(spec)) continue
      seenSpecs.add(spec)
      externalSpecs.push(spec)
    }

    const currentDir = join(realSrcDir, dirname(currentRel))
    const searchDirs = [mainTexDir, currentDir, realSrcDir]

    for (const match of stripped.matchAll(bracedIncludeRe)) {
      const nextRel = resolveContainedTexPath(realSrcDir, searchDirs, match[1])
      if (nextRel && !visitedFiles.has(nextRel)) queue.push(nextRel)
    }
    for (const match of stripped.matchAll(primitiveInputRe)) {
      const nextRel = resolveContainedTexPath(realSrcDir, searchDirs, match[1])
      if (nextRel && !visitedFiles.has(nextRel)) queue.push(nextRel)
    }
  }

  return externalSpecs
}

/**
 * Resolve all transitive `xr` companion targets needed to compile `rootMainFile`
 * (`rootTexBase`), ordered topologically so leaf companions build first while
 * breaking mutual cycles (such as `arXiv_v2` <-> `supplement`).
 *
 * Returns `Array<{ texBase: string, mainFile: string, auxRelPaths: string[] }>`.
 */
export function planCompanionXrTargets({
  srcDir,
  rootTexBase,
  rootMainFile,
  projectTargets = [],
}) {
  if (!srcDir || !rootMainFile || !existsSync(srcDir)) return []
  let realSrcDir
  try { realSrcDir = realpathSync(srcDir) } catch { return [] }

  const normalizedRootMain = resolveContainedTexPath(realSrcDir, [realSrcDir], rootMainFile)
    || toPosixPath(rootMainFile)
  const rootTexDir = join(realSrcDir, dirname(normalizedRootMain))

  const declaredTargets = []
  for (const t of projectTargets) {
    if (!t?.texBase || !t?.mainFile) continue
    const rel = resolveContainedTexPath(realSrcDir, [realSrcDir], t.mainFile)
    if (!rel) continue
    declaredTargets.push({ texBase: String(t.texBase), mainFile: rel })
  }

  const resolveSpecToTarget = (rawSpec, requesterDir) => {
    const cleaned = String(rawSpec || '').trim().replace(/\.(?:aux|tex)$/i, '')
    if (!cleaned || cleaned.startsWith('/') || cleaned.includes('\\') || cleaned.includes('..')) {
      return null
    }
    const cleanPosix = toPosixPath(cleaned).replace(/^\.\//, '')
    const stemBase = basename(cleanPosix)

    const fromDeclared = declaredTargets.find(t =>
      t.mainFile.replace(/\.tex$/i, '') === cleanPosix
      || t.texBase === cleanPosix
      || t.texBase === stemBase,
    )
    if (fromDeclared) {
      return {
        texBase: fromDeclared.texBase,
        mainFile: fromDeclared.mainFile,
        specAuxRel: `${cleanPosix}.aux`,
      }
    }

    const fallbackRel = resolveContainedTexPath(
      realSrcDir,
      [requesterDir, rootTexDir, realSrcDir],
      cleanPosix,
    )
    if (!fallbackRel) return null
    return {
      texBase: basename(fallbackRel, '.tex'),
      mainFile: fallbackRel,
      specAuxRel: `${cleanPosix}.aux`,
    }
  }

  // Discover all reachable companion targets (excluding the export root itself).
  const companionsByMain = new Map()
  const companionDeps = new Map()
  const workQueue = [{ texBase: rootTexBase, mainFile: normalizedRootMain, isRoot: true }]
  const scannedMains = new Set()

  while (workQueue.length > 0) {
    const node = workQueue.shift()
    if (!node || scannedMains.has(node.mainFile)) continue
    scannedMains.add(node.mainFile)

    const specs = collectReachableExternalDocuments(realSrcDir, node.mainFile)
    const nodeDir = join(realSrcDir, dirname(node.mainFile))
    if (!node.isRoot && !companionDeps.has(node.mainFile)) {
      companionDeps.set(node.mainFile, new Set())
    }

    for (const rawSpec of specs) {
      const resolved = resolveSpecToTarget(rawSpec, nodeDir)
      if (!resolved) continue
      if (resolved.mainFile === normalizedRootMain || resolved.texBase === rootTexBase) {
        continue
      }

      let entry = companionsByMain.get(resolved.mainFile)
      if (!entry) {
        entry = {
          texBase: resolved.texBase,
          mainFile: resolved.mainFile,
          auxRelSet: new Set([`${resolved.texBase}.aux`]),
        }
        companionsByMain.set(resolved.mainFile, entry)
        companionDeps.set(resolved.mainFile, new Set())
      }
      entry.auxRelSet.add(resolved.specAuxRel)

      if (!node.isRoot && node.mainFile !== resolved.mainFile) {
        companionDeps.get(node.mainFile).add(resolved.mainFile)
      }
      if (!scannedMains.has(resolved.mainFile)) {
        workQueue.push({ texBase: resolved.texBase, mainFile: resolved.mainFile, isRoot: false })
      }
    }
  }

  if (companionsByMain.size === 0) return []

  // Topologically order companions so leaf companions compile before dependents;
  // break companion-to-companion cycles deterministically in discovery order.
  const remaining = new Set(companionsByMain.keys())
  const ordered = []
  while (remaining.size > 0) {
    let emitted = false
    for (const mainFile of remaining) {
      const deps = companionDeps.get(mainFile) || new Set()
      const hasUnmet = [...deps].some(dep => remaining.has(dep))
      if (!hasUnmet) {
        ordered.push(mainFile)
        remaining.delete(mainFile)
        emitted = true
        break
      }
    }
    if (!emitted) {
      const next = remaining.values().next().value
      ordered.push(next)
      remaining.delete(next)
    }
  }

  return ordered.map(mainFile => {
    const entry = companionsByMain.get(mainFile)
    return {
      texBase: entry.texBase,
      mainFile: entry.mainFile,
      auxRelPaths: [...entry.auxRelSet],
    }
  })
}

/**
 * Rejoin 79-column wrapped lines in a pdfTeX `.log` file so long `.aux` paths
 * split across a hard wrap match intact.
 */
export function unwrapTexLogLines(rawLog) {
  return String(rawLog || '').split('\n').reduce((acc, line) => {
    const clean = line.endsWith('\r') ? line.slice(0, -1) : line
    if (acc.length > 0 && acc[acc.length - 1].length === 79) {
      acc[acc.length - 1] += clean
    } else {
      acc.push(clean)
    }
    return acc
  }, []).join('\n')
}

/**
 * Parse a real TeX `.log` (and optional `latexmk` stdout) for active
 * `\externaldocument` / `\zexternaldocument` `.aux` files that TeX actually
 * attempted to import during compilation.
 *
 * Note on `latexmk`: when Pass 1 logs `No file <spec>.aux`, `latexmk` often
 * creates a dummy stub `<spec>.aux` in `-output-directory` before Pass 2, so
 * Pass 2's `.log` replaces `Package xr Warning: ... No file <spec>.aux` with
 * `Package xr Info: IMPORTING LABELS FROM <spec>.aux`. Matching both active
 * `xr`/`zref-xr` missing-file warnings AND `IMPORTING LABELS FROM <spec>.aux`
 * (then filtering against `preseededAuxFiles` that genuinely came from
 * `build-cache/` prior to `latexmk`) identifies 100% of active missing imports
 * while ignoring inactive `\ifarxiv\else ... \fi` branches completely.
 */
export function extractActiveXrAuxSpecsFromLog(rawLog, preseededAuxFiles = new Set()) {
  const log = unwrapTexLogLines(rawLog)
  const specs = []
  const seen = new Set()
  const add = raw => {
    const cleaned = String(raw || '').trim().replace(/^\.\//, '')
    if (!cleaned || preseededAuxFiles.has(cleaned) || seen.has(cleaned)) return
    seen.add(cleaned)
    specs.push(cleaned)
  }

  // 1. Direct missing-file warning (`xr.sty` and `xr-hyper.sty` emit raw `^^J`
  //    newlines without `(xr)` prefixes; `\MessageBreak` variants emit `(xr)`):
  const xrWarnRe = /Package xr Warning:[^\n]*\n(?:(?:\(xr\)[ \t]*)?\n)*?(?:\(xr\)[ \t]+)?No file[ \t]+([^\s]+?\.aux)[ \t]*\n(?:\(xr\)[ \t]+)?LABELS NOT IMPORTED\./g
  for (const match of log.matchAll(xrWarnRe)) add(match[1])

  // 2. Active import info line (`xr.sty` line 84 and `xr-hyper.sty` line 77),
  //    which fires if an external `.aux` stub was synthesized mid-run:
  //    Package xr Info: IMPORTING LABELS FROM <spec>.aux
  const xrInfoRe = /Package xr Info:[ \t]+IMPORTING LABELS FROM[ \t]+([^\s]+?\.aux)/g
  for (const match of log.matchAll(xrInfoRe)) add(match[1])

  // 3. `zref-xr.sty` missing/empty warning and active import info:
  const zrefWarnRe = /Package zref-xr Warning:[ \t]*File[ \t]+[`']([^`'\s]+?\.aux)'[ \t]+not found or empty,\s*\n(?:\(zref-xr\)[ \t]+)?labels not imported/g
  for (const match of log.matchAll(zrefWarnRe)) add(match[1])
  const zrefInfoRe = /Package zref-xr Info:[\s\S]{0,120}?from file[ \t]+[`']([^`'\s]+?\.aux)'/g
  for (const match of log.matchAll(zrefInfoRe)) add(match[1])

  return specs
}

export function extractMissingXrAuxSpecsFromLog(rawLog) {
  return extractActiveXrAuxSpecsFromLog(rawLog)
}

/**
 * Map a missing `<spec>.aux` reported in `requesterMainFile`'s `.log` to a
 * contained companion TeX target `{ texBase, mainFile, auxRelPaths }`, or `null`
 * if it self-references the root target or does not resolve inside `srcDir`.
 */
export function resolveCompanionTargetForAuxSpec({
  srcDir,
  rootTexBase,
  rootMainFile,
  requesterMainFile,
  auxSpec,
  projectTargets = [],
}) {
  if (!srcDir || !rootMainFile || !auxSpec || !existsSync(srcDir)) return null
  let realSrcDir
  try { realSrcDir = realpathSync(srcDir) } catch { return null }

  const normalizedRootMain = resolveContainedTexPath(realSrcDir, [realSrcDir], rootMainFile)
    || toPosixPath(rootMainFile)
  const normalizedRequester = resolveContainedTexPath(realSrcDir, [realSrcDir], requesterMainFile || rootMainFile)
    || normalizedRootMain
  const rootTexDir = join(realSrcDir, dirname(normalizedRootMain))
  const requesterDir = join(realSrcDir, dirname(normalizedRequester))

  const cleaned = String(auxSpec || '').trim().replace(/\.(?:aux|tex)$/i, '')
  if (!cleaned || cleaned.startsWith('/') || cleaned.includes('\\') || cleaned.includes('..')) {
    return null
  }
  const cleanPosix = toPosixPath(cleaned).replace(/^\.\//, '')
  const stemBase = basename(cleanPosix)

  const declaredTargets = []
  for (const t of projectTargets) {
    if (!t?.texBase || !t?.mainFile) continue
    const rel = resolveContainedTexPath(realSrcDir, [realSrcDir], t.mainFile)
    if (!rel) continue
    declaredTargets.push({ texBase: String(t.texBase), mainFile: rel })
  }

  let resolved = null
  const fromDeclared = declaredTargets.find(t =>
    t.mainFile.replace(/\.tex$/i, '') === cleanPosix
    || t.texBase === cleanPosix
    || t.texBase === stemBase,
  )
  if (fromDeclared) {
    resolved = { texBase: fromDeclared.texBase, mainFile: fromDeclared.mainFile }
  } else {
    const fallbackRel = resolveContainedTexPath(
      realSrcDir,
      [requesterDir, rootTexDir, realSrcDir],
      cleanPosix,
    )
    if (fallbackRel) {
      resolved = { texBase: basename(fallbackRel, '.tex'), mainFile: fallbackRel }
    }
  }

  if (!resolved) return null
  if (resolved.mainFile === normalizedRootMain || resolved.texBase === rootTexBase) return null

  const auxRelSet = new Set([`${resolved.texBase}.aux`, `${cleanPosix}.aux`])
  return {
    texBase: resolved.texBase,
    mainFile: resolved.mainFile,
    auxRelPaths: [...auxRelSet],
  }
}
