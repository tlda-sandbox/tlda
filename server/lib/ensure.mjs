/**
 * ensure.mjs — make-like lazy build system for tlda.
 *
 * ensure(ctx, target) builds `target` if it is missing or stale relative to
 * its declared dependencies, recursively ensuring deps first. Concurrent
 * callers for the same (name, version, target) share one in-flight promise.
 *
 * ctx = {
 *   name,      // project name
 *   version,   // null = current live version | hash7 = frozen historical snapshot
 *   texBase,   // basename of this target's .tex file (e.g. 'arXiv_v2')
 *   outDir,    // directory where artifacts are read/written
 *   srcDir,    // source dir (current version only; null for historical)
 * }
 *
 * Targets are filenames inside ctx.outDir. All target filenames carry the
 * texBase prefix — there is no "main.dvi" or bare "page-N.svg":
 *
 *   <texBase>.dvi          — LaTeX compilation
 *   <texBase>.synctex.gz   — produced alongside the DVI
 *   <texBase>-page-N.svg   — dvisvgm for page N
 *   <texBase>-lookup.json  — synctex → line-label lookup table
 *   <texBase>-macros.json  — preamble macro extraction
 *
 * Staleness counterpart for the live version: output/build.stamp, written
 * by runBuild on success. Compared against source.stamp.
 */

import { execFile } from 'child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { isMissingCommandError, missingToolchainError } from '../../shared/toolchain-errors.mjs'
// A TeX run can print more than the megabyte allowed by default, and closing
// stdin immediately prevents nonstopmode TeX without \end{document} from
// waiting at the interactive `*` prompt until the 180s timeout expires.
const execFileAsync = (program, args, opts = {}) => new Promise((resolvePromise, rejectPromise) => {
  const child = execFile(program, args, { maxBuffer: 50 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
    if (err) rejectPromise(Object.assign(err, { stdout, stderr }))
    else resolvePromise({ stdout, stderr })
  })
  child.stdin?.end()
})

import {
  existsSync, statSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync,
  copyFileSync, renameSync, rmdirSync, rmSync, unlinkSync, utimesSync,
} from 'fs'
import { join, dirname, resolve, basename, relative } from 'path'
import { fileURLToPath } from 'url'
import { availableParallelism, tmpdir } from 'os'

import { parseAuxLabels } from '../../shared/tex-aux-labels.mjs'
import { acceptedReadingFiles, collectReadingBlocks, historicalReadingIndex, pageReading, stampReadingPage } from './lean-reading.mjs'
import { projectDir, outputDir, sourceDir, readProject } from './project-store.mjs'
import { svgFigures } from './svg-figures.mjs'
import { keepPlacedFigures } from './tex-figures.mjs'
import { HISTORICAL_TEX_RECIPE } from '../../shared/historical-tex.mjs'
import { PRINT_GEOMETRY_TEX, measurePrintedLength, sourceReader } from './printed-length.mjs'
import { extractActiveXrAuxSpecsFromLog, resolveCompanionTargetForAuxSpec } from './tex-xr-deps.mjs'

const SCRIPTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../scripts')
const COLD_SVG_RENDER_LIMIT = Math.max(1, availableParallelism() - 1)
export const PDF_EXPORT_RECIPE_VERSION = 8

// pdfTeX writes the absolute path of every included PDF into the output
// (PTEX.FileName), which names the server's account and data directory in a
// PDF any reader can download. Every pass suppresses all of pdfTeX's PTEX
// entries.
const PDFTEX_NO_PTEX_INFO = '\\pdfsuppressptexinfo=-1'
export function pdfExportCommands(texBase, buildDir) {
  return {
    // BibTeX must write relative to the auxiliary directory on TeX installs
    // that reject absolute output paths.
    latexmk: ['-pdf', '-f', '-bibfudge', '-interaction=nonstopmode', '-synctex=1', `-usepretex=${PDFTEX_NO_PTEX_INFO}${PRINT_GEOMETRY_TEX}`, `-output-directory=${buildDir}`, `${texBase}.tex`],
    pdflatex: ['-interaction=nonstopmode', '-synctex=1', `-output-directory=${buildDir}`, `-jobname=${texBase}`, `${PDFTEX_NO_PTEX_INFO}${PRINT_GEOMETRY_TEX}\\input{${texBase}.tex}`],
  }
}
let coldSvgActive = 0
const coldSvgWaiters = []

async function withColdSvgRenderSlot(fn) {
  while (coldSvgActive >= COLD_SVG_RENDER_LIMIT) {
    await new Promise(resolve => coldSvgWaiters.push(resolve))
  }
  coldSvgActive++
  try {
    return await fn()
  } finally {
    coldSvgActive = Math.max(0, coldSvgActive - 1)
    coldSvgWaiters.shift()?.()
  }
}

// ─── Path helpers ────────────────────────────────────────────────────────────

/** Absolute path to an artifact within ctx.outDir. */
export function artifactPath(ctx, target) {
  return join(ctx.outDir, target)
}

/** source.stamp path — touched by the daemon push handler when source changes. */
function stampPath(name) {
  return join(projectDir(name), 'source.stamp')
}

/** build.stamp path — touched by runBuild on each successful build. */
function buildStampPath(name) {
  return join(outputDir(name), 'build.stamp')
}

// ─── Target name decoding ───────────────────────────────────────────────────

/**
 * Decode a target filename into { texBase, kind, pageNum? }. Returns null if
 * the name doesn't match any known pattern. Recipes use this to derive deps.
 */
function decodeTarget(target) {
  let m
  if ((m = target.match(/^(.+)-page-(\d+)\.svg$/))) {
    return { texBase: m[1], kind: 'svg', pageNum: parseInt(m[2], 10) }
  }
  if ((m = target.match(/^(.+)-lookup\.json$/))) {
    return { texBase: m[1], kind: 'lookup' }
  }
  if ((m = target.match(/^(.+)-macros\.json$/))) {
    return { texBase: m[1], kind: 'macros' }
  }
  if ((m = target.match(/^(.+)\.synctex\.gz$/))) {
    return { texBase: m[1], kind: 'synctex' }
  }
  if ((m = target.match(/^(.+)\.dvi$/))) {
    return { texBase: m[1], kind: 'dvi' }
  }
  if ((m = target.match(/^(.+)\.pdf$/))) {
    return { texBase: m[1], kind: 'pdf' }
  }
  if ((m = target.match(/^(.+)\.meta\.json$/))) {
    return { texBase: m[1], kind: 'meta' }
  }
  if ((m = target.match(/^(.+)\.bbl$/))) {
    return { texBase: m[1], kind: 'bbl' }
  }
  return null
}

// ─── Staleness ───────────────────────────────────────────────────────────────

const historicalRecipePath = (ctx, texBase) => artifactPath(ctx, `${texBase}.dvi.recipe.json`)

/** What an old version's compile was made with, or null if it doesn't say. */
function historicalRecipe(ctx, texBase) {
  try { return JSON.parse(readFileSync(historicalRecipePath(ctx, texBase), 'utf8')) } catch { return null }
}

/** Whether this version was compiled, and the way old versions are now. */
export function historicalCompileCurrent(ctx) {
  return existsSync(artifactPath(ctx, `${ctx.texBase}.dvi`))
    && historicalRecipe(ctx, ctx.texBase)?.version === HISTORICAL_TEX_RECIPE
}

/** Where the figures on this document's pages are: the project's source, or
 * for an old version the ones its own compile placed. TeX names a figure from
 * the document's folder. */
function figureDirs(ctx) {
  if (!ctx.version) return ctx.srcDir ? [ctx.srcDir] : []
  const kept = artifactPath(ctx, `${ctx.texBase}-figures`)
  return [...new Set([join(kept, historicalRecipe(ctx, ctx.texBase)?.folder || '.'), kept])]
}

/**
 * Returns true if `target` needs to be (re)built.
 *
 * Rules:
 *  1. Target file missing → stale.
 *  2. Any dep file newer than target → stale.
 *  3. Live version: if source.stamp is newer than build.stamp, the whole
 *     build is stale (any DVI artifact rebuilds).
 */
export function isStale(ctx, target, deps = []) {
  const tp = artifactPath(ctx, target)
  if (!existsSync(tp)) return true

  // An old version's page can be a link to the same page of another version.
  // What dates it is when the link was made: the page it leads to may since
  // have been redrawn, with that version's figures.
  const tMtime = (ctx.version ? lstatSync(tp) : statSync(tp)).mtimeMs

  for (const dep of deps) {
    const dp = artifactPath(ctx, dep)
    if (!existsSync(dp)) return true
    if (statSync(dp).mtimeMs > tMtime) return true
  }

  const decoded = decodeTarget(target)

  // Live version: source.stamp newer than build.stamp drives DVI staleness.
  if (!ctx.version && decoded?.kind === 'dvi') {
    const sp = stampPath(ctx.name)
    const bp = buildStampPath(ctx.name)
    const buildMtime = existsSync(bp) ? statSync(bp).mtimeMs : 0
    if (existsSync(sp) && statSync(sp).mtimeMs > buildMtime) return true
  }

  // The exported PDF asks the same question of source.stamp, but against ITSELF
  // rather than against build.stamp. It is a separate compile from the DVI (see
  // the .pdf recipe) with no dep to carry staleness for it, so what makes it
  // current is when it was last exported — not when the project last built.
  //
  // Against build.stamp instead, a document edited but not yet rebuilt would
  // recompile its PDF on every single request, because the stamps stay in that
  // order until a build finally lands.
  if (decoded?.kind === 'pdf') {
    if (!ctx.version) {
      const sp = stampPath(ctx.name)
      if (existsSync(sp) && statSync(sp).mtimeMs > tMtime) return true
    }
    try {
      const recipe = JSON.parse(readFileSync(`${tp}.recipe.json`, 'utf8'))
      if ((recipe?.version ?? 1) < PDF_EXPORT_RECIPE_VERSION) return true
      if (ctx.version && recipe.renderVersion !== ctx.version) return true
    } catch { return true }
  }

  // Historical versions: synctex.gz and lookup.json are produced atomically
  // by buildHistoricalDvi (which has access to source). A deficient lookup
  // forces a full recompile. Staleness propagates through dvi → synctex →
  // lookup so any consumer triggers the full chain.
  const LOOKUP_VERSION = 2
  if (ctx.version && decoded && (decoded.kind === 'dvi' || decoded.kind === 'synctex')) {
    // Only showing the version compiles it again. A comparison with it uses the
    // compile its pages came from.
    if (ctx.shown && historicalRecipe(ctx, decoded.texBase)?.version !== HISTORICAL_TEX_RECIPE) return true
    const synctex = `${decoded.texBase}.synctex.gz`
    const lookup = `${decoded.texBase}-lookup.json`
    if (!existsSync(artifactPath(ctx, synctex))) return true
    const lookupPath = artifactPath(ctx, lookup)
    if (!existsSync(lookupPath)) return true
    try {
      const data = JSON.parse(readFileSync(lookupPath, 'utf8'))
      if (!data.lines || Object.keys(data.lines).length === 0) return true
      if ((data.meta?.version ?? 1) < LOOKUP_VERSION) return true
    } catch { return true }
  }

  return false
}

// ─── In-flight coalescing ────────────────────────────────────────────────────

const _inflight = new Map()

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Ensure `target` exists and is up to date.
 * Returns the absolute path to the artifact.
 */
export async function ensure(ctx, target) {
  const key = `${ctx.name}:${ctx.version ?? 'current'}:${target}`
  if (_inflight.has(key)) return _inflight.get(key)

  const p = _ensureImpl(ctx, target).finally(() => _inflight.delete(key))
  _inflight.set(key, p)
  return p
}

async function _ensureImpl(ctx, target) {
  const recipe = findRecipe(target)
  if (!recipe) throw new Error(`[ensure] No recipe for target: ${target}`)

  const deps = recipe.deps(target)

  await Promise.all(deps.map(dep => ensure(ctx, dep)))

  if (!isStale(ctx, target, deps)) return artifactPath(ctx, target)

  await recipe.build(ctx, target)
  return artifactPath(ctx, target)
}

// ─── Recipes ─────────────────────────────────────────────────────────────────

function findRecipe(target) {
  for (const r of RECIPES) {
    if (r.match.test(target)) return r
  }
  return null
}

/**
 * Copy of a DVI buffer with the preamble comment masked to zero.
 * Per the TeX DVItype spec (§17) byte 0 is the pre opcode (247), byte 1
 * is the id byte (2), byte 14 is the comment length k, and bytes 15..15+k
 * are the comment, which the spec leaves uninterpreted — so every byte
 * outside it is compared and the comment itself is excluded. Returns null
 * when the buffer does not parse as a standard DVI preamble; callers then
 * compare raw bytes, preserving strict equality for other files.
 */
function dviMaskedPreambleComment(buf) {
  if (!buf || buf.length < 15 || buf[0] !== 247 || buf[1] !== 2) return null
  const k = buf[14]
  if (15 + k > buf.length) return null
  const masked = Buffer.from(buf)
  masked.fill(0, 15, 15 + k)
  return masked
}

const RECIPES = [
  // ── <texBase>.dvi ─────────────────────────────────────────────────────────
  // Live: handed off to runBuild which builds the entire project.
  // Historical: compiled in isolation from a checkout of the shadow source.
  {
    match: /^.+\.dvi$/,
    deps: () => [],
    build: async (ctx) => {
      if (ctx.version) {
        await buildHistoricalDvi(ctx)
      } else {
        await buildCurrentDvi(ctx)
      }
    },
  },

  // ── <texBase>.synctex.gz ──────────────────────────────────────────────────
  {
    match: /^.+\.synctex\.gz$/,
    deps: (target) => {
      const { texBase } = decodeTarget(target)
      return [`${texBase}.dvi`]
    },
    build: async (ctx, target) => {
      const synctex = artifactPath(ctx, target)
      if (!existsSync(synctex)) {
        throw new Error(`[ensure] ${target} not produced for ${ctx.name}`)
      }
    },
  },

  // ── <texBase>.meta.json ───────────────────────────────────────────────────
  // The target's measured historical page count. Fresh historical builds
  // write it inline (buildHistoricalDvi, from the build log); this recipe
  // backfills it for caches built before sidecars existed, WITHOUT
  // recompiling: the count is parsed from the existing DVI's own postamble.
  // Deps ensure the DVI exists first; a fresh DVI is never rebuilt for this.
  // (The scalar meta.json matches no recipe, before and after.)
  {
    match: /^.+\.meta\.json$/,
    deps: (target) => {
      const { texBase } = decodeTarget(target)
      return [`${texBase}.dvi`]
    },
    build: async (ctx, target) => {
      const { texBase } = decodeTarget(target)
      const pages = dviPageCount(artifactPath(ctx, `${texBase}.dvi`))
      writeFileSync(
        artifactPath(ctx, target),
        JSON.stringify({ texBase, pages, version: ctx.version ?? null, compiledAt: Date.now() }),
      )
      console.log(`[ensure] ${target} backfilled for ${ctx.name}@${ctx.version ?? 'current'} (${pages} pages)`)
    },
  },

  // ── <texBase>.bbl ─────────────────────────────────────────────────────────
  // The target's generated bibliography bytes for a historical version.
  // Fresh historical builds preserve it inline (buildHistoricalDvi
  // copies it next to the DVI); this recipe backfills it for
  // caches built before that publish existed. Deps ensure the DVI exists
  // first; a missing DVI compiles fresh (which publishes a fresh .bbl, so
  // the build below is then a no-op) and a fresh DVI is never rebuilt for
  // this.
  //
  // Coherence is MEASURED on two independent gates, never assumed. First,
  // the throwaway DVI must equal the cached DVI outside the uninterpreted
  // preamble comment (DVItype §17: not interpreted further), showing the
  // current toolchain still reproduces this render. That alone does not
  // prove the line mapping: a nonprinting .bbl change can preserve rendered
  // bytes while shifting line numbers, and the resolver indexes
  // sourceLines[r.line-1]. So second, the throwaway synctex's bibliography
  // records must equal the cached synctex's (same lines to same positions).
  // Either mismatch throws loud: no .bbl is supplied rather than a
  // possibly-wrong one. The cached DVI, synctex and lookup are never
  // written; only the missing .bbl is.
  // (Live builds publish their .bbl to the source mirror next to the
  // synctex instead; the diff route reads it there, and a missing file is
  // an explicit rebuild-required. There is deliberately no live recipe.)
  {
    match: /^(.+)\.bbl$/,
    deps: (target) => {
      const { texBase } = decodeTarget(target)
      return [`${texBase}.dvi`]
    },
    build: async (ctx, target) => {
      const { texBase } = decodeTarget(target)
      const dest = artifactPath(ctx, target)
      if (existsSync(dest)) return
      if (!ctx.version) {
        throw new Error(`[ensure] ${target} is historical-only; live .bbl is published to the source mirror (rebuild required)`)
      }
      const { checkoutHistoricalRenderInput, compileHistoricalDvi, historicalMainFile, historicalRepoDir } = await import('./shadow-repo.mjs')
      const mainFile = await targetMainFile(ctx.name, texBase)
      const cachedDvi = readFileSync(artifactPath(ctx, `${texBase}.dvi`))
      const tmpSrc = await checkoutHistoricalRenderInput(ctx.name, ctx.version)
      try {
        // The root as this revision names it: today's name when it is there,
        // its former name across a rename. See `historicalMainFile`.
        const historicalRoot = await historicalMainFile(ctx.name, ctx.version, mainFile, tmpSrc)
        const { compileDir, dviPath, synctexPath } = await compileHistoricalDvi({ srcDir: tmpSrc, mainFile: historicalRoot })
        const freshDvi = readFileSync(dviPath)
        // Gate 1 compares every byte outside the preamble comment
        // (DVItype §17: uninterpreted); other files compare raw.
        const freshMasked = dviMaskedPreambleComment(freshDvi)
        const cachedMasked = dviMaskedPreambleComment(cachedDvi)
        const dviEqual = (freshMasked && cachedMasked)
          ? freshMasked.equals(cachedMasked)
          : freshDvi.equals(cachedDvi)
        if (!dviEqual) {
          throw new Error(
            `[ensure] ${target} backfill refused for ${ctx.name}@${ctx.version}: ` +
            `throwaway DVI (${freshDvi.length} bytes) differs from cached DVI (${cachedDvi.length} bytes) ` +
            `outside the preamble comment; ` +
            `the current toolchain does not reproduce this render, so no coherent .bbl can be supplied`,
          )
        }
        // Named for the root that was actually compiled. Built from today's
        // texBase this looked for `main.bbl` beside a `bregman-lower-bound.bbl`
        // and threw "this version has no bibliography" -- loud, and false.
        const freshBbl = join(compileDir, `${basename(historicalRoot, '.tex')}.bbl`)
        if (!existsSync(freshBbl)) {
          // What the compile actually produced, since the reader's next
          // question is whether the bibliography is missing or merely
          // named something else. Saying "this version has no
          // bibliography" without looking sent that reader after a lost
          // .bib across a rename that had not lost anything.
          const produced = readdirSync(compileDir).filter(entry => entry.endsWith('.bbl')).sort()
          throw new Error(
            `[ensure] no ${target} for ${ctx.name}@${ctx.version}: a recompile equal outside the ` +
            `preamble comment produced no ${basename(freshBbl)} in ${compileDir} ` +
            `(document root at this revision: ${historicalRoot}; ` +
            `.bbl files it did produce: ${produced.length ? produced.join(', ') : 'none'}), ` +
            `so this version has no bibliography for this target`,
          )
        }
        const cachedSynctex = artifactPath(ctx, `${texBase}.synctex.gz`)
        if (!existsSync(cachedSynctex)) {
          throw new Error(
            `[ensure] ${target} backfill refused for ${ctx.name}@${ctx.version}: ` +
            `cached synctex is absent, so the bibliography line mapping cannot be established`,
          )
        }
        if (synctexPath == null) {
          throw new Error(
            `[ensure] ${target} backfill refused for ${ctx.name}@${ctx.version}: ` +
            `throwaway recompile produced no synctex, so the bibliography line mapping cannot be established`,
          )
        }
        const { synctexInputGeometry } = await import('./synctex-query.mjs')
        const oldGeo = await synctexInputGeometry(cachedSynctex, `${texBase}.bbl`)
        const newGeo = await synctexInputGeometry(synctexPath, `${texBase}.bbl`)
        if (oldGeo == null) {
          throw new Error(
            `[ensure] ${target} backfill refused for ${ctx.name}@${ctx.version}: ` +
            `cached synctex names no ${texBase}.bbl input, so there is no bibliography geometry to cohere with`,
          )
        }
        if (newGeo == null) {
          throw new Error(
            `[ensure] ${target} backfill refused for ${ctx.name}@${ctx.version}: ` +
            `throwaway synctex names no ${texBase}.bbl input, so the bibliography line mapping cannot be established`,
          )
        }
        if (oldGeo.text !== newGeo.text) {
          throw new Error(
            `[ensure] ${target} backfill refused for ${ctx.name}@${ctx.version}: ` +
            `throwaway bibliography geometry differs from cached geometry ` +
            `(${oldGeo.records} vs ${newGeo.records} records); same DVI bytes do not prove same line mapping`,
          )
        }
        copyFileSync(freshBbl, `${dest}.partial`)
        renameSync(`${dest}.partial`, dest)
        console.log(`[ensure] ${target} backfilled for ${ctx.name}@${ctx.version} (DVI-verified)`)
      } finally {
        rmSync(tmpSrc, { recursive: true, force: true })
      }
    },
  },

  // ── <texBase>-page-N.svg ──────────────────────────────────────────────────
  {
    match: /^.+-page-\d+\.svg$/,
    deps: (target) => {
      const { texBase } = decodeTarget(target)
      return [`${texBase}.dvi`]
    },
    build: async (ctx, target) => {
      const { pageNum } = decodeTarget(target)
      await buildSvgPage(ctx, pageNum, target)
    },
  },

  // ── <texBase>-lookup.json ─────────────────────────────────────────────────
  // Declared for its DEPENDENCY, not for a build of its own: naming the
  // synctex here is what makes asking for a lookup pull the whole chain, and
  // `isStale` treats a historical dvi or synctex as stale while its lookup is
  // missing or deficient. So the ordinary repair for an absent lookup is a
  // full recompile, which writes it inline from the document root that
  // revision actually carries.
  //
  // There used to be a second extraction here, described as a backfill for
  // caches predating the inline write. No such cache ever existed -- this
  // recipe and the inline write arrived in the same commit, 521ab0049 -- and
  // it rebuilt the .tex path from the project's CURRENT mainFile, so across a
  // rename it retried a failed extraction with a worse input than the attempt
  // that had just failed. Measured on `bregman-duality`: of 49 shadow
  // versions, none was in the only state that reached it.
  {
    match: /^.+-lookup\.json$/,
    deps: (target) => {
      const { texBase } = decodeTarget(target)
      return [`${texBase}.synctex.gz`]
    },
    build: async (ctx, target) => {
      // Reached only when the chain above ran and still produced no usable
      // lookup, which the inline extraction now refuses to do quietly.
      throw new Error(
        `[ensure] ${target} is missing for ${ctx.name}${ctx.version ? '@' + ctx.version : ''} after its ` +
        `synctex was built: the lookup is written by the historical compile, from the document root that ` +
        `revision carries, and there is no second way to produce it. Expected it at ` +
        `${artifactPath(ctx, target)}.`,
      )
    },
  },

  // ── <texBase>.pdf ─────────────────────────────────────────────────────────
  // The document as a file the reader can keep. Deliberately NOT derived from
  // <texBase>.dvi: that DVI is compiled with `draft` passed to graphics and
  // graphicx, so every figure in it is a placeholder box which the SVG pipeline
  // fills in afterwards. Converting it would export a paper with blank figures.
  // So this is its own non-draft compile, and it takes no deps — asking for the
  // PDF must not drag a DVI rebuild along with it.
  {
    match: /^.+\.pdf$/,
    deps: () => [],
    build: async (ctx, target) => {
      await buildPdfExport(ctx, target)
    },
  },

  // ── <texBase>-macros.json ─────────────────────────────────────────────────
  {
    match: /^.+-macros\.json$/,
    deps: (target) => {
      const { texBase } = decodeTarget(target)
      return [`${texBase}.dvi`]
    },
    build: async (ctx, target) => {
      await buildMacros(ctx, target)
    },
  },
]

// ─── Build steps ─────────────────────────────────────────────────────────────

/**
 * Live version: trigger a full runBuild. Dynamic import breaks the cycle
 * ensure.mjs → build-runner.mjs → shadow-repo.mjs → ensure.mjs.
 */
let currentBuildRequester = null

export function setCurrentBuildRequester(requester) {
  currentBuildRequester = typeof requester === 'function' ? requester : null
}

async function buildCurrentDvi(ctx) {
  const { emitDocArrived } = await import('./build-runner.mjs')
  if (!currentBuildRequester) throw new Error('source-room daemon build submission is not configured')
  await currentBuildRequester(ctx.name)
  await emitDocArrived?.(ctx.name)
}

/**
 * Where a target's `.tex` actually lives, asked of the build's own record.
 *
 * Both callers below used to GUESS `<texBase>.tex` at the checkout root for a
 * non-primary target, which is wrong for any project whose documents sit in a
 * subdirectory — a second root at `revision/appendix.tex` was looked for at
 * `appendix.tex`, and the target's historical compile could not run at all.
 * The per-target record the build writes carries the real path, so ask it. No
 * default: a texBase that has no build target is a caller bug, and it says so
 * rather than compiling something else or looking in the wrong place.
 *
 * The stored document-root declaration is deliberately not consulted: it is
 * not entry-point authority — the build's per-target record is.
 */
async function targetMainFile(name, texBase) {
  const project = await readProject(name)

  const targets = [
    ...(Array.isArray(project?.targets) ? project.targets : []),
    ...(Array.isArray(project?.otherTexTargets) ? project.otherTexTargets : []),
  ]
  const target = targets.find(t => t?.texBase === texBase && t?.mainFile)
  if (target) return target.mainFile

  throw new Error(
    `no build target named "${texBase}" in ${name} — ` +
    `targets: ${targets.map(t => t?.texBase).filter(Boolean).join(', ') || '(none)'}`,
  )
}

/**
 * Page count from a DVI file's own postamble (TeX DVItype spec): the file
 * ends with 0xDF padding, preceded by id byte 2 and a 4-byte pointer q to
 * the `post` opcode (248), whose fixed fields end in s[2] (max stack depth)
 * and t[2] — the total page count. Every step is validated; a corrupt DVI
 * fails the measurement loudly, never silently.
 */
function dviPageCount(dviPath) {
  const buf = readFileSync(dviPath)
  if (buf.length < 14) throw new Error(`DVI too short to hold a postamble: ${dviPath}`)
  let end = buf.length
  while (end > 0 && buf[end - 1] === 0xDF) end -= 1
  if (buf.length - end < 4) throw new Error(`DVI missing 0xDF trailer padding: ${dviPath}`)
  if (end < 6) throw new Error(`DVI truncated before post pointer: ${dviPath}`)
  const id = buf[end - 1]
  if (id !== 2) throw new Error(`DVI bad id byte ${id} (want 2): ${dviPath}`)
  const q = buf.readUInt32BE(end - 5)
  if (q >= end - 5) throw new Error(`DVI post pointer ${q} outside file: ${dviPath}`)
  if (buf[q] !== 248) throw new Error(`DVI no post opcode at ${q}: ${dviPath}`)
  // post: p[4] num[4] den[4] mag[4] l[4] u[4] s[2] t[2]
  const tOff = q + 1 + 24 + 2
  if (tOff + 2 > buf.length) throw new Error(`DVI postamble truncated: ${dviPath}`)
  const pages = buf.readUInt16BE(tOff)
  if (pages < 1) throw new Error(`DVI reports ${pages} pages: ${dviPath}`)
  return pages
}

/**
 * Historical version: check out source at ctx.version, compile LaTeX,
 * save DVI + synctex.gz to ctx.outDir, extract lookup.json.
 */
async function buildHistoricalDvi(ctx) {
  const { checkoutHistoricalRenderInput, compileHistoricalDvi, historicalMainFile, historicalRepoDir } = await import('./shadow-repo.mjs')

  const texBase = ctx.texBase
  const mainFile = await targetMainFile(ctx.name, texBase)

  console.log(`[ensure] Compiling ${ctx.name}@${ctx.version}...`)
  mkdirSync(ctx.outDir, { recursive: true })

  let origin, readingDir
  const tmpSrc = await checkoutHistoricalRenderInput(ctx.name, ctx.version, selected => { origin = selected })
  try {
    // The root as this revision names it: today's name when it is there, its
    // former name across a rename. See `historicalMainFile`.
    const historicalRoot = await historicalMainFile(ctx.name, ctx.version, mainFile, tmpSrc)
    let blocks = [], requestPath
    if (existsSync(join(tmpSrc, 'checks'))) {
      try {
        const roots = [historicalRoot]
        for (const sibling of (await readProject(ctx.name)).targets || []) {
          if (!sibling.mainFile || sibling.mainFile === mainFile) continue
          try { roots.push(await historicalMainFile(ctx.name, ctx.version, sibling.mainFile, tmpSrc)) }
          catch (error) { if (error.code !== 'HISTORICAL_DOCUMENT_ABSENT') throw error }
        }
        const revision = origin.sourceRevision || origin.revision
        blocks = await collectReadingBlocks(tmpSrc, historicalRoot, roots, async paths =>
          acceptedReadingFiles(await historicalRepoDir(ctx.name, revision), revision, paths, origin.input, origin.repoDir))
        if (blocks.length) {
          readingDir = mkdtempSync(join(tmpdir(), 'tlda-reading-lines-'))
          const file = join(readingDir, 'lines.json')
          writeFileSync(file, JSON.stringify(blocks.map(b => ({
            path: join(tmpSrc, b.file), file: b.file, lines: [b.definitionLine, b.passageLine].filter(Boolean),
          }))))
          requestPath = file
        }
      } catch (error) { console.warn(`[ensure] historical Lean reading unavailable: ${error.message}`) }
    }
    // Directory-aware, loud-on-failure compile (shared with shadow-repo).
    const { dviPath, synctexPath, compileDir, logPath } = await compileHistoricalDvi({ srcDir: tmpSrc, mainFile: historicalRoot, quiet: ctx.quiet === true })

    // Delete any preserved .bbl BEFORE the new DVI lands (same atomic-pair
    // reasoning as the live publish): a failure or crash between the copies
    // must leave a missing .bbl for the recipe to backfill, never the
    // previous render's bytes next to new geometry. Only a measured ENOENT
    // is ignored; any other delete failure throws and stops this build.
    const staleBbl = artifactPath(ctx, `${texBase}.bbl`)
    try {
      rmSync(staleBbl)
    } catch (e) {
      if (e?.code !== 'ENOENT') {
        throw new Error(`Cannot remove stale ${texBase}.bbl at ${staleBbl} for ${ctx.name}@${ctx.version}: ${e.message}`)
      }
    }
    // Off while the compile and its figures are being replaced, and written
    // last, so a build cut short is done again.
    rmSync(historicalRecipePath(ctx, texBase), { force: true })
    keepPlacedFigures({ srcDir: tmpSrc, compileDir, texBase: basename(historicalRoot, '.tex'), keepDir: artifactPath(ctx, `${texBase}-figures`) })
    copyFileSync(dviPath, artifactPath(ctx, `${texBase}.dvi`))

    if (synctexPath) {
      copyFileSync(synctexPath, artifactPath(ctx, `${texBase}.synctex.gz`))
    }

    // Preserve the generated bibliography alongside the DVI: .bbl-only
    // regions compare .bbl bytes with .bbl-line geometry. Bib-less targets
    // produce no .bbl; nothing is written for them.
    const bblSrc = join(compileDir, `${basename(historicalRoot, '.tex')}.bbl`)
    if (existsSync(bblSrc)) {
      // Atomic tmp+rename (same shape as the PDF publish in this module): a failed
      // copy must never leave truncated bytes at the final path.
      const bblDest = artifactPath(ctx, `${texBase}.bbl`)
      copyFileSync(bblSrc, `${bblDest}.partial`)
      renameSync(`${bblDest}.partial`, bblDest)
    }

    // The checked-out root under the name this revision gives it. With
    // today's name across a rename this path does not exist, the guard below
    // is false, and the lookup is skipped WITHOUT a word -- which is the
    // SyncTeX alignment gone and nothing said about it.
    const srcTexFile = join(tmpSrc, historicalRoot)
    const lookupPath = artifactPath(ctx, `${texBase}-lookup.json`)
    let leanReading
    if (synctexPath && existsSync(srcTexFile)) {
      // Loud. This used to warn and continue, which left a version that
      // compiled and rendered and had no line mapping -- the compare column
      // placed against nothing, with the reason in a log nobody reads. The
      // lookup is not an optional extra of a historical build; it is the
      // half that makes the render navigable.
      try {
        const args = [join(SCRIPTS_DIR, 'extract-synctex-lookup.mjs'), srcTexFile, lookupPath]
        if (requestPath) args.push(requestPath)
        await execFileAsync(process.execPath, args, { timeout: 30000 })
        console.log(`[ensure] ${texBase}-lookup.json ready for ${ctx.name}@${ctx.version}`)
      } catch (e) {
        throw new Error(
          `[ensure] could not extract ${texBase}-lookup.json for ${ctx.name}@${ctx.version}: ` +
          `the document root at that revision is ${historicalRoot} (read from ${srcTexFile}), ` +
          `its synctex is ${synctexPath}, and extract-synctex-lookup.mjs reported: ` +
          `${String(e?.stderr || e?.message || e).trim().split('\n').slice(0, 5).join(' / ')}`,
        )
      }
    }

    // The labels this revision compiled, placed the way the live build's
    // source map places them: the aux's \newlabel entries, with the label's
    // region from compute-proof-pairing over this revision's own lookup. A
    // reader asking for a label at this revision reads it here, never from
    // the current build's map.
    let labels = null
    const historicalAux = join(compileDir, basename(historicalRoot, '.tex') + '.aux')
    if (existsSync(historicalAux)) {
      const auxText = readFileSync(historicalAux, 'utf8')
      let regions = {}
      if (existsSync(lookupPath) && existsSync(srcTexFile)) {
        const pairingDir = mkdtempSync(join(tmpdir(), 'tlda-historical-pairing-'))
        try {
          const proofPath = join(pairingDir, 'proof-info.json')
          await execFileAsync(process.execPath, [join(SCRIPTS_DIR, 'compute-proof-pairing.mjs'), srcTexFile, lookupPath, proofPath, historicalAux], { timeout: 120000 })
          regions = JSON.parse(readFileSync(proofPath, 'utf8')).labelRegions || {}
        } catch (error) {
          console.warn(`[ensure] ${ctx.name}@${ctx.version} ${texBase}: label regions unavailable, labels carry pages only: ${String(error?.stderr || error?.message || error).trim().split('\n')[0]}`)
        } finally {
          rmSync(pairingDir, { recursive: true, force: true })
        }
      }
      labels = parseAuxLabels(auxText).map(label => {
        const region = regions[label.label]
        return { ...label, ...(region?.page === label.page ? { yTop: region.yTop, yBottom: region.yBottom } : {}) }
      })
    }

    if (requestPath && synctexPath && existsSync(lookupPath)) {
      try {
        const aux = readFileSync(historicalAux, 'utf8')
        leanReading = historicalReadingIndex({
          project: ctx.name, root: historicalRoot, target: texBase, revision: origin.revision, sourceRevision: origin.sourceRevision || origin.revision, input: origin.input,
        }, blocks, parseAuxLabels(aux), JSON.parse(readFileSync(requestPath, 'utf8')), dviPath)
      } catch (error) { console.warn(`[ensure] historical reading placement unavailable: ${error.message}`) }
    }
    // The compile's own log, as it reported it. Rebuilt by hand from today's
    // texBase this named `main.log` while the compile had written
    // `bregman-lower-bound.log`, so the match below never ran, `pages` stayed
    // null, and the sidecar was written with no count -- a historical version
    // that compiled, rendered and then had no measured layout. The compiler
    // already says where its log is; ask it rather than reconstruct the name.
    let pages = null
    if (logPath && existsSync(logPath)) {
      const raw = readFileSync(logPath, 'utf8')
      const joined = raw.split('\n').reduce((acc, line) => {
        if (acc.length > 0 && acc[acc.length - 1].length === 79) {
          acc[acc.length - 1] += line
        } else {
          acc.push(line)
        }
        return acc
      }, []).join('\n')
      const m = joined.match(/Output written on .+\((\d+) pages?/)
      if (m) pages = parseInt(m[1], 10)
    }
    writeFileSync(
      join(ctx.outDir, 'meta.json'),
      JSON.stringify({ pages, version: ctx.version, compiledAt: Date.now() }),
    )
    // Per-target sidecar: the scalar above is last-writer-wins across
    // targets, so each target also records its own measured count where
    // no other target's build can overwrite it. Atomic write so concurrent
    // multi-target /meta calls never observe truncated JSON.
    const sidecarDest = join(ctx.outDir, `${texBase}.meta.json`)
    const sidecarTmp = `${sidecarDest}.partial.${process.pid}.${Date.now()}`
    writeFileSync(
      sidecarTmp,
      JSON.stringify({ ...(leanReading && { leanReading }), ...(labels && { labels }), texBase, pages, version: ctx.version, compiledAt: Date.now() }),
    )
    renameSync(sidecarTmp, sidecarDest)
    writeFileSync(historicalRecipePath(ctx, texBase), JSON.stringify({ version: HISTORICAL_TEX_RECIPE, folder: dirname(historicalRoot) }))
    console.log(`[ensure] DVI ready: ${ctx.name}@${ctx.version} (${pages ?? '?'} pages)`)
  } finally {
    if (readingDir) rmSync(readingDir, { recursive: true, force: true })
    rmSync(tmpSrc, { recursive: true, force: true })
  }
}

/** Run dvisvgm for one page → ctx.outDir/<texBase>-page-N.svg. */
export async function buildSvgPage(ctx, pageNum, target) {
  if (ctx.coldPageRender) {
    // Cold prefetch can ask for many pages at once. Keep one core free for
    // ordinary visible-page requests, which do not go through this cap.
    return withColdSvgRenderSlot(() => buildSvgPageNow(ctx, pageNum, target))
  }
  return buildSvgPageNow(ctx, pageNum, target)
}

async function buildSvgPageNow(ctx, pageNum, target) {
  const { texBase } = decodeTarget(target)
  const dviFile = artifactPath(ctx, `${texBase}.dvi`)
  const svgFile = artifactPath(ctx, target)
  const tmpSvg = svgFile + '.tmp'
  let reading
  try { reading = await pageReading(ctx, texBase, pageNum) }
  catch (error) { console.warn(`[ensure] page reading unavailable: ${error.message}`) }

  try {
    await execFileAsync(
      'dvisvgm', [`--page=${pageNum}`, '--font-format=woff2', '--bbox=papersize', '--linkmark=none', `--output=${tmpSvg}`, dviFile],
      { cwd: ctx.outDir, timeout: 30000 },
    )
  } catch (error) {
    if (isMissingCommandError(error, 'dvisvgm')) throw missingToolchainError('dvisvgm', 'dvisvgm', error)
    throw error
  }
  if (!existsSync(tmpSvg)) throw new Error(`dvisvgm did not produce page-${pageNum} for ${ctx.name}/${texBase}`)
  try { stampReadingPage(tmpSvg, reading) }
  catch (error) { console.warn(`[ensure] page reading unavailable: ${error.message}`) }
  const dirs = figureDirs(ctx)
  if (dirs.length) {
    try {
      await execFileAsync(process.execPath, [join(SCRIPTS_DIR, 'patch-svg-images.mjs'), tmpSvg, ...dirs], { timeout: 60000 })
    } catch (e) {
      const message = `[ensure] image patching failed for ${ctx.name}${ctx.version ? `@${ctx.version}` : ''} ${texBase} p${pageNum}: ${String(e.stderr || e.message).trim().split('\n')[0]}`
      // An old page is kept for good, so one without its figures is not saved.
      if (ctx.version) { rmSync(tmpSvg, { force: true }); throw new Error(message) }
      console.warn(message)
    }
  }
  renameSync(tmpSvg, svgFile)
}

/**
 * Compile the document to a PDF the reader can keep → ctx.outDir/<texBase>.pdf.
 *
 * This is a SECOND, independent compile, not a conversion of <texBase>.dvi. The
 * DVI is built with `draft` passed to graphics and graphicx (build-runner's
 * PRETEX), so its figures are placeholder boxes
 * that the SVG pipeline fills in afterwards — a PDF made from it would have a
 * blank rectangle where every figure belongs. There is no cheaper correct
 * route: a real PDF costs a real compile.
 *
 * `latexmk` rather than a bare `pdflatex` run, so the cross-references settle
 * and bibtex/biber runs when the document cites anything.
 *
 * Nothing is written into the project's source: `-output-directory` sends every
 * aux file to a scratch dir under tmpdir(), the same convention the live build
 * uses per target, and only the finished PDF is copied into outDir. Writing
 * build junk into a linked checkout would publish it back through source sync.
 */
function readBalancedBraceGroup(str, startIdx) {
  if (str[startIdx] !== '{') return null
  let depth = 0
  for (let i = startIdx; i < str.length; i++) {
    if (str[i] === '\\') { i++; continue }
    if (str[i] === '{') depth++
    else if (str[i] === '}') {
      depth--
      if (depth === 0) return { group: str.slice(startIdx, i + 1), end: i + 1 }
    }
  }
  return null
}

/**
 * Normalize 5-tuple hyperref `\newlabel{key}{{ref}{page}{title}{anchor}{unused}}`
 * entries from the DVI build's `PRETEX`-injected `.aux` cache to standard 2-tuple
 * `\newlabel{key}{{ref}{page}}` for PDF export targets that do not load `hyperref`.
 *
 * Why: the live DVI build injects `\RequirePackage{hyperref}` via `PRETEX`, so
 * every cached `.aux` file carries 5-tuple `\newlabel` definitions. In a PDF
 * export where the target does not load `hyperref` and imports a companion
 * `.aux` via `\usepackage{xr}` or `\usepackage{xr-hyper}` (`\externaldocument`),
 * the package reads `\newlabel` lines with `\read` in the preamble (bypassing
 * `\HyperFirstAtBeginDocument`'s `\newlabelxx` fallback) and stores all 5 brace
 * groups in `\r@<label>`. Standard non-hyperref `\ref` then applies
 * `\@firstoftwo`, leaving `{title}{anchor}{}` in the token stream to print
 * directly in the PDF. Targets that DO load `hyperref` keep the 5-tuple
 * companion `.aux` untouched so `\nameref`, `\autoref`, and external anchors
 * survive.
 */
export function stripHyperrefNewlabels(auxText) {
  return String(auxText).split('\n').map(line => {
    const prefixMatch = /^(\s*\\newlabel\*?\s*)/.exec(line)
    if (!prefixMatch) return line
    const keyGroup = readBalancedBraceGroup(line, prefixMatch[0].length)
    if (!keyGroup) return line
    let pos = keyGroup.end
    while (pos < line.length && (line[pos] === ' ' || line[pos] === '\t')) pos++
    const valGroup = readBalancedBraceGroup(line, pos)
    if (!valGroup) return line
    const inner = valGroup.group.slice(1, -1)
    const items = []
    let p = 0
    while (p < inner.length) {
      while (p < inner.length && /\s/.test(inner[p])) p++
      if (p >= inner.length) break
      const g = readBalancedBraceGroup(inner, p)
      if (!g) { items.length = 0; break }
      items.push(g.group)
      p = g.end
    }
    if (items.length <= 2) return line
    const rest = line.slice(valGroup.end)
    return `${prefixMatch[1]}${keyGroup.group}{${items[0]}${items[1]}}${rest}`
  }).join('\n')
}

// The source closure can carry just the SVG. The DVI build may also have
// made an empty PDF for sizing. Give pdfTeX real artwork in its own search
// path in either case, without changing the source used by the reader.
async function printSvgFigures(srcDir, figureDir) {
  const figures = [...svgFigures(srcDir)].filter(f => !f.real)
  if (!figures.length) return
  const { chromium } = await import('playwright')
  const { PDFDocument } = await import('pdf-lib')
  const browser = await chromium.launch()
  let figure
  try {
    const page = await browser.newPage({ offline: true })
    for (const { svgPath, pdfPath, w, h } of figures) {
      figure = relative(srcDir, svgPath)
      const dest = join(figureDir, relative(srcDir, pdfPath))
      // Load untrusted SVG as image data, never as an active document.
      const data = await readFile(svgPath, 'base64')
      await page.setContent(`<style>@page{size:${w}pt ${h}pt;margin:0}body{margin:0}
        img{display:block;width:${w}pt;height:${h}pt}</style><img src="data:image/svg+xml;base64,${data}">`)
      await page.locator('img').evaluate(img => img.decode())
      const bytes = await page.pdf({ preferCSSPageSize: true, printBackground: true, pageRanges: '1' })
      // Chromium rounds physical page sizes. Keep graphicx layout identical
      // to the DVI by restoring the SVG's exact bounding box.
      const doc = await PDFDocument.load(bytes)
      doc.getPage(0).setSize(w, h)
      await mkdir(dirname(dest), { recursive: true })
      await writeFile(dest, await doc.save())
    }
  } catch (cause) {
    throw new Error(`PDF export could not print ${figure ?? 'SVG figures'}: ${cause.message}`, { cause })
  } finally {
    await browser.close()
  }
}

function collectAuxFilesRecursive(rootDir, currentDir = rootDir, out = []) {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.name.startsWith('_xr_')) continue
    const full = join(currentDir, entry.name)
    if (entry.isDirectory()) collectAuxFilesRecursive(rootDir, full, out)
    else if (entry.isFile() && entry.name.endsWith('.aux')) out.push(full)
  }
  return out
}

function hasNonEmptyFile(filePath) {
  try {
    return statSync(filePath).size > 0
  } catch {
    return false
  }
}

/**
 * Demand-driven `xr` / `xr-hyper` / `zref-xr` companion `.aux` generation.
 *
 * Called only when a real TeX compile's `.log` reports active missing external
 * `.aux` imports (`No file <X>.aux / LABELS NOT IMPORTED.`), so inactive
 * conditional branches (such as `arxiv-combined.tex` with `\arxivtrue` skipping
 * `\ifarxiv\else\externaldocument{supplement}\fi`) pay zero companion compiles
 * on a cold `build-cache/`, while active cross-document targets (`arXiv_v2.tex`)
 * automatically compile missing companions in isolated scratch subdirs under
 * `buildDir` without ever mutating `ctx.srcDir`.
 */
async function supplyMissingCompanionXrAuxFiles({
  ctx,
  rootTexBase,
  rootMainFile,
  buildDir,
  figureDir,
  preseededAuxFiles,
  initialMissingSpecs,
}) {
  if (!initialMissingSpecs.length) return false
  const project = await readProject(ctx.name)
  const projectTargets = [
    ...(Array.isArray(project?.targets) ? project.targets : []),
    ...(Array.isArray(project?.otherTexTargets) ? project.otherTexTargets : []),
  ]

  const readyAuxFiles = new Set(preseededAuxFiles)
  const attemptedMains = new Set([rootMainFile])
  let seq = 0
  let suppliedAny = false

  const buildCompanionForSpec = async (auxSpec, requesterMainFile) => {
    const companion = resolveCompanionTargetForAuxSpec({
      srcDir: ctx.srcDir,
      rootTexBase,
      rootMainFile,
      requesterMainFile,
      auxSpec,
      projectTargets,
    })
    if (!companion) return false
    if (companion.auxRelPaths.every(rel => readyAuxFiles.has(rel) && hasNonEmptyFile(join(buildDir, rel)))) {
      return false
    }
    if (attemptedMains.has(companion.mainFile)) return false
    attemptedMains.add(companion.mainFile)

    const companionScratchDir = join(buildDir, `_xr_${seq++}_${companion.texBase}`)
    mkdirSync(companionScratchDir, { recursive: true })
    try {
      const companionTexDir = join(ctx.srcDir, dirname(companion.mainFile))
      const companionFigureTexDir = join(figureDir, dirname(companion.mainFile))
      const companionJobBase = basename(companion.mainFile, '.tex')
      const companionCommands = pdfExportCommands(companionJobBase, companionScratchDir)
      const companionOpts = {
        cwd: companionTexDir,
        timeout: 180000,
        env: {
          ...process.env,
          FLEET_ID: '',
          TEXINPUTS: `${companionScratchDir}:${buildDir}:${companionFigureTexDir}:${figureDir}:${companionTexDir}:${ctx.srcDir}:`,
          BIBINPUTS: `${companionTexDir}:${ctx.srcDir}:`,
          BSTINPUTS: `${companionTexDir}:${ctx.srcDir}:`,
          PAR_GLOBAL_TEMP: companionScratchDir,
        },
      }

      let companionErr = null
      let companionStdout = ''
      try {
        const res = await execFileAsync('latexmk', companionCommands.latexmk, companionOpts)
        companionStdout = `${res?.stdout || ''}\n${res?.stderr || ''}`
      } catch (err) {
        companionErr = err
        companionStdout = `${err?.stdout || ''}\n${err?.stderr || ''}`
      }

      const companionLogPath = join(companionScratchDir, `${companionJobBase}.log`)
      const companionCombinedLog = `${companionStdout}\n${existsSync(companionLogPath) ? readFileSync(companionLogPath, 'utf8') : ''}`
      const nestedSpecs = extractActiveXrAuxSpecsFromLog(companionCombinedLog, readyAuxFiles)
      let nestedSupplied = false
      for (const nestedSpec of nestedSpecs) {
        if (await buildCompanionForSpec(nestedSpec, companion.mainFile)) {
          nestedSupplied = true
        }
      }
      if (nestedSupplied) {
        try {
          await execFileAsync('pdflatex', companionCommands.pdflatex, companionOpts)
        } catch (err) {
          companionErr = err
        }
      }

      const primaryAux = join(companionScratchDir, `${companionJobBase}.aux`)
      const primaryPdf = join(companionScratchDir, `${companionJobBase}.pdf`)
      if (!hasNonEmptyFile(primaryAux) || !existsSync(primaryPdf)) {
        if (isMissingCommandError(companionErr, 'latexmk')) {
          throw missingToolchainError('latex', 'latexmk', companionErr)
        }
        const detail = existsSync(companionLogPath)
          ? readFileSync(companionLogPath, 'utf8').split('\n').slice(-25).join('\n')
          : (companionErr?.message || 'latexmk produced no companion .aux')
        throw new Error(
          `Incomplete cross-document references for ${ctx.name}/${rootTexBase}.pdf (missing ${auxSpec}):\n${detail}`,
        )
      }

      for (const rel of companion.auxRelPaths) {
        const destAux = join(buildDir, rel)
        mkdirSync(dirname(destAux), { recursive: true })
        copyFileSync(primaryAux, destAux)
        readyAuxFiles.add(rel)
      }
      for (const auxPath of collectAuxFilesRecursive(companionScratchDir)) {
        if (auxPath === primaryAux) continue
        const relAux = relative(companionScratchDir, auxPath).split('\\').join('/')
        const destChild = join(buildDir, relAux)
        if (!readyAuxFiles.has(relAux)) {
          mkdirSync(dirname(destChild), { recursive: true })
          copyFileSync(auxPath, destChild)
          readyAuxFiles.add(relAux)
        }
      }
      suppliedAny = true
      return true
    } finally {
      try { rmSync(companionScratchDir, { recursive: true, force: true }) } catch { /* cleaned with buildDir */ }
    }
  }

  for (const auxSpec of initialMissingSpecs) {
    await buildCompanionForSpec(auxSpec, rootMainFile)
  }
  return suppliedAny
}

/**
 * Why a BibTeX document's PDF would print every citation as a question mark,
 * or null. With -f, latexmk leaves such a PDF and nothing else says so. One
 * citation missing from the .bib is the author's and does not count.
 */
export function missingBibtexBibliography(buildDir, texBase) {
  const read = extension => {
    try { return readFileSync(join(buildDir, `${texBase}${extension}`), 'latin1') } catch (error) {
      if (error.code === 'ENOENT') return ''
      throw error
    }
  }
  const aux = read('.aux')
  if (!/^\\bibdata\{/m.test(aux) || !/^\\citation\{/m.test(aux) || /\\bibitem/.test(read('.bbl'))) return null
  const said = read('.blg').split('\n').filter(line => /error|warning|couldn't|can't|not writing/i.test(line)).slice(0, 3).join(' ')
  return `BibTeX left no entries for a document that cites. ${said || 'It wrote no message.'}`
}

export async function buildPdfExport(ctx, target) {
  const { texBase } = decodeTarget(target)
  if (ctx.version) {
    const { checkoutHistoricalRenderInput, historicalMainFile } = await import('./shadow-repo.mjs')
    const declaredMain = await targetMainFile(ctx.name, texBase)
    const checkedOut = await checkoutHistoricalRenderInput(ctx.name, ctx.version)
    try {
      const mainFile = await historicalMainFile(ctx.name, ctx.version, declaredMain, checkedOut)
      await compilePdfExport({ ...ctx, srcDir: checkedOut }, target, mainFile)
    } finally {
      try { rmSync(checkedOut, { recursive: true, force: true }) } catch { /* best-effort cleanup */ }
    }
    return
  }
  if (!ctx.srcDir) throw new Error(`[ensure] ${ctx.name} has no source dir to compile a PDF from`)
  await compilePdfExport(ctx, target, await targetMainFile(ctx.name, texBase))
}

async function compilePdfExport(ctx, target, mainFile) {
  const { texBase: exportBase } = decodeTarget(target)
  const texBase = basename(mainFile, '.tex')
  const texDir = join(ctx.srcDir, dirname(mainFile))
  const buildDir = mkdtempSync(join(tmpdir(), `tlda-pdf-${ctx.name}-`))
  mkdirSync(ctx.outDir, { recursive: true })

  try {
    const preseededAuxFiles = new Set()
    const cacheDir = join(projectDir(ctx.name), 'build-cache')
    if (!ctx.version && existsSync(cacheDir)) {
      for (const file of readdirSync(cacheDir)) {
        if (file.endsWith('.bbl') || file.endsWith('.aux')) {
          const srcCacheFile = join(cacheDir, file)
          copyFileSync(srcCacheFile, join(buildDir, file))
          if (file.endsWith('.aux') && hasNonEmptyFile(srcCacheFile)) {
            preseededAuxFiles.add(file)
          }
        }
      }
    }
    // The build cache expires on a paper nobody has touched for a day or two.
    // The bibliography the reader's pages were set with is still beside them.
    const publishedBbl = join(ctx.outDir, `${texBase}.bbl`)
    const preseededBbl = hasNonEmptyFile(join(buildDir, `${texBase}.bbl`))
    if (!ctx.version && !preseededBbl && hasNonEmptyFile(publishedBbl)) {
      copyFileSync(publishedBbl, join(buildDir, `${texBase}.bbl`))
    }
    const figureDir = join(buildDir, 'print-figures')
    await printSvgFigures(ctx.srcDir, figureDir)
    const figureTexDir = join(figureDir, dirname(mainFile))
    const compileOpts = {
      cwd: texDir,
      timeout: 180000,
      env: {
        ...process.env,
        FLEET_ID: '',
        TEXINPUTS: `${buildDir}:${figureTexDir}:${figureDir}:${texDir}:${ctx.srcDir}:`,
        BIBINPUTS: `${texDir}:${ctx.srcDir}:`,
        BSTINPUTS: `${texDir}:${ctx.srcDir}:`,
        // Biber unpacks its Perl runtime here. A damaged shared cache can
        // leave an apparently complete PDF with raw citation keys.
        PAR_GLOBAL_TEMP: buildDir,
      },
    }
    const commands = pdfExportCommands(texBase, buildDir)
    let execErr = null
    let execTool = 'latexmk'
    let latexmkOutput = ''
    try {
      const res = await execFileAsync('latexmk', commands.latexmk, compileOpts)
      latexmkOutput = `${res?.stdout || ''}\n${res?.stderr || ''}`
    } catch (e) {
      execErr = e
      execTool = 'latexmk'
      latexmkOutput = `${e?.stdout || ''}\n${e?.stderr || ''}`
      // With -f there is usually a PDF anyway, and this scratch directory goes
      // with the reason. BibTeX's own log says why a bibliography is missing.
      const blg = join(buildDir, `${texBase}.blg`)
      const bibliography = existsSync(blg) ? readFileSync(blg, 'latin1').trim().split('\n').slice(-6).join('\n') : 'BibTeX wrote no log'
      console.warn(`[ensure] ${ctx.name}/${texBase}.pdf: latexmk reported a failure (${e.code ?? e.signal ?? e.message})\n${latexmkOutput.trim().split('\n').slice(-12).join('\n')}\n${bibliography}`)
    }

    const logPath = join(buildDir, `${texBase}.log`)
    const combinedInitialLog = `${latexmkOutput}\n${existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''}`
    const initialMissingSpecs = extractActiveXrAuxSpecsFromLog(combinedInitialLog, preseededAuxFiles)
    const suppliedCompanionAux = await supplyMissingCompanionXrAuxFiles({
      ctx,
      rootTexBase: texBase,
      rootMainFile: mainFile,
      buildDir,
      figureDir,
      preseededAuxFiles,
      initialMissingSpecs,
    })

    // If the compiled target did not load hyperref (its regenerated .aux lacks
    // \hyper@newdestlabel), strip 5-tuple PRETEX hyperref \newlabel entries in
    // any companion .aux files using byte-preserving latin1 and rerun pdflatex
    // once so external references do not print {title}{anchor} into the PDF.
    // Targets that do load hyperref keep the byte-copied 5-tuple companion .aux
    // files intact for \nameref, \autoref, and external anchors.
    const mainAuxPath = join(buildDir, `${texBase}.aux`)
    const mainAuxLatin1 = existsSync(mainAuxPath) ? readFileSync(mainAuxPath, 'latin1') : ''
    const targetLoadsHyperref = mainAuxLatin1.includes('\\hyper@newdestlabel')
    let strippedAny = false
    if (!targetLoadsHyperref) {
      for (const auxPath of collectAuxFilesRecursive(buildDir)) {
        const rawLatin1 = readFileSync(auxPath, 'latin1')
        const strippedLatin1 = stripHyperrefNewlabels(rawLatin1)
        if (strippedLatin1 !== rawLatin1) {
          writeFileSync(auxPath, Buffer.from(strippedLatin1, 'latin1'))
          strippedAny = true
        }
      }
    }
    if (suppliedCompanionAux || strippedAny) {
      const beforePassMainAux = existsSync(mainAuxPath) ? readFileSync(mainAuxPath, 'latin1') : ''
      try {
        await execFileAsync('pdflatex', commands.pdflatex, compileOpts)
      } catch (e) { execErr = e; execTool = 'pdflatex' }
      const afterPassMainAux = existsSync(mainAuxPath) ? readFileSync(mainAuxPath, 'latin1') : ''
      if (afterPassMainAux !== beforePassMainAux) {
        try {
          await execFileAsync('pdflatex', commands.pdflatex, compileOpts)
        } catch (e) { execErr = e; execTool = 'pdflatex' }
      }
    }

    // With -f latexmk can leave a PDF even when Biber failed. Only the
    // final pass matters, since the first pass normally asks for Biber.
    const pdfPath = join(buildDir, `${texBase}.pdf`)
    if (!existsSync(pdfPath)) {
      if (isMissingCommandError(execErr, execTool)) throw missingToolchainError('latex', execTool, execErr)
      const detail = existsSync(logPath)
        ? readFileSync(logPath, 'utf8').split('\n').slice(-40).join('\n')
        : (execErr?.message || 'latexmk produced no log and no PDF')
      throw new Error(`PDF compile produced no PDF for ${ctx.name}/${texBase}:\n${detail}`)
    }

    if (existsSync(join(buildDir, `${texBase}.bcf`)) && existsSync(logPath)) {
      const warning = readFileSync(logPath, 'utf8').match(/Package biblatex Warning: Please \(re\)run Biber.*/)?.[0]
      if (warning) throw new Error(`Incomplete bibliography for ${ctx.name}/${texBase}.pdf. Final LaTeX log: ${warning}`)
    }

    // latexmk skips BibTeX without an error when it cannot find the .bib file.
    const bibdata = hasNonEmptyFile(mainAuxPath) && /^\\bibdata\{([^}]*)\}/m.exec(readFileSync(mainAuxPath, 'latin1'))?.[1]
    if (bibdata && !preseededBbl && !existsSync(join(buildDir, `${texBase}.blg`))) {
      const absent = bibdata.split(',').map(file => file.trim().replace(/(\.bib)?$/, '.bib'))
        .filter(file => !existsSync(join(texDir, file)) && !existsSync(join(ctx.srcDir, file)))
      console.warn(`[ensure] ${ctx.name}/${texBase}.pdf: BibTeX did not run${absent.length ? `; not in the project's source: ${absent.join(', ')}` : ''}. ${hasNonEmptyFile(publishedBbl) ? "The reader's bibliography was used." : ''}`)
    }
    const bibliographyProblem = missingBibtexBibliography(buildDir, texBase)
    if (bibliographyProblem) throw new Error(`Incomplete bibliography for ${ctx.name}/${texBase}.pdf: ${bibliographyProblem}`)

    const finalLog = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
    let printed = null
    try {
      printed = measurePrintedLength({
        synctexPath: join(buildDir, `${texBase}.synctex.gz`), log: finalLog, srcDir: ctx.srcDir, mainFile,
        pages: Number(/Output written on [\s\S]*?\((\d+) pages?/.exec(finalLog)?.[1]) || null,
        readSource: sourceReader(ctx.srcDir),
      })
    } catch (error) {
      // The PDF is good without its measurements; the reason is kept for whoever asks for them.
      printed = { error: error.message }
    }

    // Rename into place so a reader never downloads a half-written file.
    const dest = artifactPath(ctx, target)
    const tmpDest = `${dest}.partial`
    copyFileSync(pdfPath, tmpDest)
    renameSync(tmpDest, dest)
    writeFileSync(`${dest}.recipe.json`, JSON.stringify({
      version: PDF_EXPORT_RECIPE_VERSION,
      ...(ctx.version && { renderVersion: ctx.version }),
      exportedAt: new Date().toISOString(),
      printed,
    }))
    console.log(`[ensure] ${exportBase}.pdf ready for ${ctx.name}${ctx.version ? `@${ctx.version}` : ''}`)
  } finally {
    // Best-effort: the PDF is already copied out by here, so a scratch dir that
    // will not delete must not turn a good export into a failed one. The worst
    // case is one stale directory under tmpdir().
    try { rmSync(buildDir, { recursive: true, force: true }) } catch { /* scratch dir, already harvested */ }
  }
}

/** Extract macros.json from the preamble (live version only). */
async function buildMacros(ctx, target) {
  if (!ctx.srcDir) return
  const macrosPath = artifactPath(ctx, target)
  try {
    await execFileAsync(
      'node', [join(SCRIPTS_DIR, 'extract-preamble.js'), ctx.srcDir, macrosPath],
      { timeout: 30000 },
    )
  } catch (e) {
    console.warn(`[ensure] macros build failed for ${ctx.name}: ${e.message.split('\n')[0]}`)
  }
}

// ─── Context factories ────────────────────────────────────────────────────────

/**
 * Build context for the live version of a project's target.
 * texBase identifies which target — single-target projects pass the project's
 * primary texBase; multi-target projects pass each sibling's texBase.
 */
export function currentCtx(name, texBase) {
  if (!texBase) throw new Error('currentCtx requires texBase')
  return {
    name,
    version: null,
    texBase,
    outDir: outputDir(name),
    srcDir: sourceDir(name),
  }
}

/** Build context for a frozen historical snapshot. */
export function historicalCtx(name, hash7, texBase) {
  if (!texBase) throw new Error('historicalCtx requires texBase')
  return {
    name,
    version: hash7,
    texBase,
    outDir: join(projectDir(name), 'history', `shadow-${hash7}`),
    srcDir: null,
  }
}

const RETAINED_PDFS_PER_TARGET = 3
const pdfReaders = new Map()

function pruneVersionPdfs(historyDir, texBase) {
  try {
    const cached = readdirSync(historyDir, { withFileTypes: true }).flatMap(entry => {
      if (!entry.isDirectory() || !/^print-[a-f0-9]{40}$/.test(entry.name)) return []
      const path = join(historyDir, entry.name, `${texBase}.pdf`)
      const lastUsed = statSync(`${path}.recipe.json`, { throwIfNoEntry: false })?.mtimeMs
      return lastUsed === undefined ? [] : [{ path, lastUsed }]
    })
    cached.sort((a, b) => b.lastUsed - a.lastUsed)
    for (const { path } of cached.slice(RETAINED_PDFS_PER_TARGET)) {
      if (pdfReaders.has(path)) continue
      if (existsSync(path)) unlinkSync(path)
      unlinkSync(`${path}.recipe.json`)
      try { rmdirSync(dirname(path)) } catch (error) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn(`[ensure] Could not prune PDF exports in ${historyDir}: ${error.message}`)
  }
}

function holdVersionPdf(path, historyDir, texBase) {
  pdfReaders.set(path, (pdfReaders.get(path) || 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const readers = pdfReaders.get(path)
    if (readers > 1) pdfReaders.set(path, readers - 1)
    else {
      pdfReaders.delete(path)
      pruneVersionPdfs(historyDir, texBase)
    }
  }
}

/** Preserve a pre-existing export without attributing it to a reader build. */
export async function savedProjectPdf(name, texBase, saved) {
  await targetMainFile(name, texBase)
  const path = join(outputDir(name), `${texBase}.pdf`)
  const stat = statSync(path, { throwIfNoEntry: false })
  if (!stat?.isFile() || (saved !== undefined && saved !== String(stat.mtimeMs))) return null
  const savedAt = stat.mtime.toISOString()
  return {
    path, revision: null, sourceRevision: null, timestamp: null, savedAt,
    filename: `${texBase}-saved-${savedAt.slice(0, 10)}.pdf`,
    href: `/docs/${encodeURIComponent(name)}/${encodeURIComponent(texBase)}.pdf?saved=${stat.mtimeMs}`,
  }
}

/** An export belongs to a built version even when the request used the live alias. */
export async function ensureVersionPdf(name, texBase, requestedVersion, { response, savedOnly = false } = {}) {
  const { currentVersion, historicalRenderInput } = await import('./shadow-repo.mjs')
  if (requestedVersion && !/^[a-f0-9]{7,40}$/.test(requestedVersion)) {
    throw Object.assign(new Error(`Invalid PDF version ${requestedVersion}`), { status: 400 })
  }
  const ref = requestedVersion || (await currentVersion(name))?.hash
  if (!ref) {
    const saved = await savedProjectPdf(name, texBase)
    if (saved) return saved
    throw Object.assign(new Error(`${name}: the PDF is waiting for the first recorded build`), { status: 409 })
  }
  if (savedOnly) {
    throw Object.assign(new Error('The paper has a recorded build. Its PDF is available once the page is visible.'), { status: 409 })
  }
  const { revision, sourceRevision, timestamp } = await historicalRenderInput(name, ref)
  const historyDir = join(projectDir(name), 'history')
  const ctx = { name, texBase, version: revision, outDir: join(historyDir, `print-${revision}`), srcDir: null }
  const path = artifactPath(ctx, `${texBase}.pdf`)
  const release = holdVersionPdf(path, historyDir, texBase)
  try {
    await ensure(ctx, `${texBase}.pdf`)
    const now = new Date()
    // Touch the recipe so repeat downloads leave the PDF's validator alone.
    utimesSync(`${path}.recipe.json`, now, now)
    if (response && !response.destroyed && !response.writableFinished) {
      response.once('finish', release)
      response.once('close', release)
    } else release()
    return {
      path, revision, sourceRevision: sourceRevision || null, timestamp,
      href: `/docs/${encodeURIComponent(name)}/history/shadow-${revision}/${encodeURIComponent(texBase)}.pdf`,
    }
  } catch (error) {
    release()
    throw error
  }
}
