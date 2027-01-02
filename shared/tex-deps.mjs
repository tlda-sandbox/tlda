// tex-deps.mjs — the SHARED LaTeX dependency detector.
//
// A LaTeX document is not a single file — it is the transitive closure of the
// local files it \input{}s, \include{}s, \includegraphics{}es and cites, rooted
// at the project's main file. This is the TeX counterpart of
// scanMarkdownDependencyClosure in markdown-deps.mjs, and it exists for the
// same reason: membership is "what does this document reference", not "what
// files sit near it with a plausible extension".
//
// Without it, LaTeX membership fell through to an extension test, so every
// .tex/.png/.svg anywhere under the project was a member — a 240KB
// .bak-before-deletion.tex and 1,528 scratch notes included. See
// isSourceFilePath in source-manifest.mjs.
//
// Pure (content + base dir in → refs out), so it runs on the agent's machine
// for the daemon as well as on the server.
import path from 'path'
import fs from 'fs'
import { CLOSURE_CONFIG_NAME, readClosureConfig } from './closure-config.mjs'
import { diskMemberPaths } from './markdown-deps.mjs'
import { isGeneratedSourceHistoryPath, isIgnoredSourceDir, isOsMetadataPath } from './source-manifest.mjs'
import { maskLeanNonCode, maskTexComments, parseSymbolicBlocks } from './symbolic-reading.mjs'
import { leanCheckRecordPath } from './lean-check-record.mjs'

// \input{a}  \include{a}  \subfile{a}  \includeonly is a build hint, not a ref.
const TEX_INPUT_RE = /\\(?:input|include|subfile|subfileinclude)\s*\{([^}]+)\}/g
// \input a  — TeX's brace-less form, terminated by whitespace.
const TEX_BARE_INPUT_RE = /\\input\s+([^\s{}\\%]+)/g
// \includegraphics[opts]{a}
const TEX_GRAPHICS_RE = /\\includegraphics\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g
// \bibliography{a,b}  \addbibresource{a.bib}
const TEX_BIB_RE = /\\(?:bibliography|addbibresource)\s*\{([^}]+)\}/g
// \usepackage{a} and \RequirePackage{a} only matter when a.sty sits in the project.
const TEX_PACKAGE_RE = /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g
// Local document classes and BibTeX styles are source dependencies too.
const TEX_CLASS_RE = /\\documentclass\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g
const TEX_BIB_STYLE_RE = /\\bibliographystyle\s*\{([^}]+)\}/g
// \inputscratch{path}{label}{caption} — tlda's own scratch inclusion.
const TEX_SCRATCH_RE = /\\inputscratch\s*\{([^}]+)\}/g
// The import package: \import{dir}{file} and \inputfrom/\includefrom resolve from
// the compilation directory; the sub- forms resolve from the including file's.
const TEX_IMPORT_RE = /\\(sub)?(?:import|inputfrom|includefrom)(?![A-Za-z])\*?\s*\{([^}]*)\}\s*\{([^}]+)\}/g
// \graphicspath{{a/}{b/}}: directories LaTeX also searches for graphics.
const TEX_GRAPHICSPATH_RE = /\\graphicspath\s*\{((?:\s*\{[^{}]*\}\s*)+)\}/g

// Extensions TeX resolves implicitly, in the order it tries them.
const IMPLICIT_TEX = ['.tex']
const IMPLICIT_GRAPHICS = ['.pdf', '.png', '.jpg', '.jpeg', '.svg', '.eps']
const IMPLICIT_BIB = ['.bib']
const IMPLICIT_PACKAGE = ['.sty']
const IMPLICIT_CLASS = ['.cls']
const IMPLICIT_BIB_STYLE = ['.bst']

function isExternal(ref) {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref)
}

// Strip TeX comments so a commented-out \input is not a dependency. A backslash
// escapes the percent, so only an unescaped % starts a comment.
function stripComments(content) {
  return String(content || '').replace(/(^|[^\\])%.*$/gm, '$1')
}

const noSiblingOutputs = new Set()

function excludedReadingPath(file) {
  return file.split('/').some(isIgnoredSourceDir) || isOsMetadataPath(file)
    || isGeneratedSourceHistoryPath(file, noSiblingOutputs)
}

// A TeX target's name: the root's basename without `.tex`, the name its pages
// and outputs carry (build-runner's texBase).
export const texTargetName = file => path.posix.basename(file, '.tex')

// Each label a closure defines, with the one file defining it; null when it is
// defined more than once, so it cannot identify a single statement.
function labelDefinitions(sources) {
  const definitions = new Map()
  for (const { file, content } of sources) {
    if (!/\.tex$/i.test(file) || excludedReadingPath(file)) continue
    for (const match of maskTexComments(content).matchAll(/\\label\s*\{([^{}]+)\}/g)) {
      const label = match[1].trim()
      definitions.set(label, definitions.has(label) ? null : file)
    }
  }
  return definitions
}

// A companion is any Lean file under checks/. Its folder says nothing about
// which document it reads: each block names a label, and a target attaches
// the blocks whose label it defines exactly once. A bare `\ref{<label>}` is
// not namespaced: it is the project's label, so when another TeX root defines
// the same label in a different file it is refused rather than guessed, and
// `\ref{<target>/<label>}` chooses the target. Roots that reach the same
// defining file agree, so both attach.
export function symbolicCompanionReadings(sources, companions, { mainFile, siblings = [], blocksOf = companion => parseSymbolicBlocks(companion.content) } = {}) {
  const reached = sources.filter(({ file }) => /\.tex$/i.test(file) && !excludedReadingPath(file))
  if (!reached.some(({ file }) => file === mainFile)) return { associations: [], refusals: [] }
  const target = texTargetName(mainFile)
  const own = labelDefinitions(reached)
  const others = siblings.filter(sibling => sibling.root !== mainFile)
    .map(sibling => ({ root: sibling.root, target: texTargetName(sibling.root), definitions: labelDefinitions(sibling.sources) }))
  const targets = new Set([target, ...others.map(other => other.target)])
  const associations = []
  const refusals = []
  for (const companion of companions) {
    if (!isCompanionPath(companion.file)) continue
    const seen = new Set()
    for (const block of blocksOf(companion)) {
      const written = block.label
      if (seen.has(written)) continue
      seen.add(written)
      // `<target>/` qualifies only when it names one of this project's TeX
      // targets: a label may itself contain `/`.
      const slash = written.indexOf('/')
      let qualifier = slash > 0 && targets.has(written.slice(0, slash)) ? written.slice(0, slash) : null
      // A label written with a slash (`\label{fig/plot}`) whose prefix happens
      // to be a target name stays that label unless the named target defines
      // the rest.
      if (qualifier) {
        const named = qualifier === target ? [own] : others.filter(other => other.target === qualifier).map(other => other.definitions)
        if (!named.some(definitions => definitions.get(written.slice(slash + 1)))) qualifier = null
      }
      if (qualifier && qualifier !== target) continue
      const label = qualifier ? written.slice(slash + 1) : written
      const file = own.get(label)
      if (!file) {
        // A header no root of the project defines reads nothing: say so
        // rather than drop it. A label a sibling root defines is that root's.
        if (!qualifier && !others.some(other => other.definitions.has(label))) {
          refusals.push({ path: companion.file, line: block.startLine, label: written, reason: 'undefined',
            targets: [...targets].sort() })
        }
        continue
      }
      // A qualified label still collides with a root that carries the same
      // target name (two roots with one basename).
      const rivals = qualifier ? others.filter(other => other.target === qualifier) : others
      const clashing = rivals.filter(other => other.definitions.has(label) && other.definitions.get(label) !== file)
      if (clashing.length) {
        const roots = [mainFile, ...clashing.map(other => other.root)]
        // Roots that share a file name share a target name: no qualifier can
        // tell them apart.
        const sameName = [...new Set(roots.map(texTargetName))]
          .map(name => ({ target: name, roots: roots.filter(root => texTargetName(root) === name).sort() }))
          .filter(group => group.roots.length > 1)
        refusals.push({ path: companion.file, line: block.startLine, label: written,
          targets: [...new Set([target, ...clashing.map(other => other.target)])].sort(), ...(sameName.length ? { sameName } : {}) })
        continue
      }
      associations.push({ file, label, written, path: companion.file })
    }
  }
  return { associations, refusals }
}

export function symbolicCompanionAssociations(sources, companions, options) {
  return symbolicCompanionReadings(sources, companions, options).associations
}

// Lake's build and package directory: installed packages and build output,
// never the author's companions.
const isLakePath = file => file.split('/').includes('.lake')
export const isCompanionPath = file => file.startsWith('checks/') && file.endsWith('.lean') && !excludedReadingPath(file) && !isLakePath(file)

/**
 * Whether a TeX file is a document LaTeX can build: it, or something it inputs,
 * has a \\documentclass. A chapter or an appendix of a paper does not.
 */
export function isTexDocument(file, root, tree) {
  return scanTexSources(file, path.resolve(root), null, tree).sources
    .some(({ content }) => /\\document(?:class|style)\b/.test(stripComments(content)))
}

function readingPathFilter(exclusions) {
  return rel => excludedReadingPath(rel)
    || exclusions.some(prefix => rel === prefix || rel.startsWith(`${prefix.replace(/\/$/, '')}/`))
}

// The target's TeX graph and every other document root's, each confined the
// same way, so a label can be compared across the project's documents.
export function symbolicPaperSources(root, mainFile, documentRoots, exclusions, sources, tree) {
  const excluded = readingPathFilter(exclusions)
  const confined = rel => tree ? tree.file(rel, excluded) : diskMemberPaths(rel, root, excluded)
  const reached = sources?.every(source => confined(source.file))
    ? sources : scanTexSources(mainFile, root, confined, tree).sources
  const siblings = () => documentRoots
    .filter(sibling => sibling !== mainFile && /\.tex$/i.test(sibling) && confined(sibling))
    .map(sibling => ({ root: sibling, sources: scanTexSources(sibling, root, confined, tree).sources }))
  return { reached, siblings, excluded, confined }
}

export function localLeanImports(content) {
  const paths = []
  for (const match of maskLeanNonCode(content).matchAll(/^[ \t]*(?:public[ \t]+)?import[ \t]+([^\n]+)/gm)) {
    for (const module of match[1].trim().split(/\s+/)) {
      if (/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(module)) paths.push(`${module.replace(/\./g, '/')}.lean`)
    }
  }
  return paths
}

export const LAKE_CONFIGS = ['lakefile.toml', 'lakefile.lean']

// The Lake package a Lean file belongs to: the nearest enclosing directory in
// the project holding a Lake config, with the source directories it declares
// (`srcDir`, package or library; "." when none is declared).
export function lakePackage(file, { exists, read }) {
  let dir = path.posix.dirname(file)
  for (;;) {
    for (const name of LAKE_CONFIGS) {
      const config = dir === '.' ? name : `${dir}/${name}`
      if (!exists(config)) continue
      const text = read(config) || ''
      // TOML takes a basic ("...") or literal ('...') string.
      const pattern = name.endsWith('.toml') ? /^[ \t]*srcDir[ \t]*=[ \t]*(?:"([^"\n]*)"|'([^'\n]*)')/gm : /\bsrcDir[ \t]*:=[ \t]*"([^"\n]*)"/g
      const declared = [...text.matchAll(pattern)].map(match => match[1] ?? match[2])
      const srcDirs = (declared.length ? declared : ['.'])
        .map(srcDir => path.posix.normalize(path.posix.join(dir, srcDir)))
        .filter(srcDir => srcDir !== '..' && !srcDir.startsWith('../') && !srcDir.startsWith('/'))
      return { dir, config, srcDirs: [...new Set(srcDirs)] }
    }
    if (dir === '.') return null
    dir = path.posix.dirname(dir)
  }
}

// The project files a Lean file's local imports name: each module resolved in
// its Lake package's source directories, then at the project root. Installed
// packages and .lake are never searched; an unresolved module keeps its
// root-relative name for the caller to find absent.
export function leanImportFiles(file, content, io) {
  const bases = [...(lakePackage(file, io)?.srcDirs || []), '.']
  return localLeanImports(content).map(rel => bases.map(base => base === '.' ? rel : `${base}/${rel}`).find(candidate => io.exists(candidate)) ?? rel)
}

// The `[[lean_lib]]` tables of a lakefile.toml: each library's name, srcDir,
// roots and globs. Lake module names hold no quote, `#` or `]`, so a string is
// read up to its closing quote and an array up to its first `]`.
function tomlLeanLibraries(text) {
  const uncommented = text.split('\n').map(line => {
    let quote = null
    for (let i = 0; i < line.length; i++) {
      const char = line[i]
      if (quote) { if (char === quote) quote = null } else if (char === '"' || char === "'") quote = char
      else if (char === '#') return line.slice(0, i)
    }
    return line
  }).join('\n')
  const strings = value => [...value.matchAll(/"([^"\n]*)"|'([^'\n]*)'/g)].map(match => match[1] ?? match[2])
  const tables = uncommented.split(/^[ \t]*(?=\[)/m)
  const packageSrcDir = strings((tables[0].match(/^[ \t]*srcDir[ \t]*=[ \t]*("[^"\n]*"|'[^'\n]*')/m) || [, ''])[1])[0] ?? '.'
  return tables.filter(table => /^\[\[[ \t]*lean_lib[ \t]*\]\]/.test(table)).map(table => {
    const value = key => table.match(new RegExp(`^[ \\t]*${key}[ \\t]*=[ \\t]*("[^"\\n]*"|'[^'\\n]*'|\\[[^\\]]*\\])`, 'm'))?.[1]
    const name = strings(value('name') || '')[0]
    const roots = value('roots')
    const globs = value('globs')
    return {
      srcDir: strings(value('srcDir') || '')[0] ?? packageSrcDir,
      roots: roots ? strings(roots) : (globs || !name ? [] : [name]),
      globs: globs ? strings(globs) : [],
    }
  })
}

// The source files a Lake package builds: each library's roots and the
// modules its globs match (`M.*` is M and every module below it, `M.+` only
// those below). A lakefile in the closure needs them: they are what `lake
// build` compiles, so a revision without them does not build. Only
// lakefile.toml is read; a lakefile.lean contributes no modules here.
export function lakeLibraryFiles(pkg, { exists, read, list }) {
  if (!pkg?.config.endsWith('.toml')) return []
  const files = new Set()
  const below = dir => {
    for (const entry of list(dir)) {
      const file = `${dir}/${entry.name}`
      if (entry.directory) below(file)
      else if (entry.name.endsWith('.lean')) files.add(file)
    }
  }
  for (const library of tomlLeanLibraries(read(pkg.config) || '')) {
    const srcDir = path.posix.normalize(path.posix.join(pkg.dir, library.srcDir))
    if (srcDir === '..' || srcDir.startsWith('../') || srcDir.startsWith('/')) continue
    const at = module => (srcDir === '.' ? '' : `${srcDir}/`) + module.replace(/\./g, '/')
    for (const root of library.roots) if (exists(`${at(root)}.lean`)) files.add(`${at(root)}.lean`)
    for (const glob of library.globs) {
      const match = glob.match(/^(.*)\.([*+])$/)
      const module = match ? match[1] : glob
      if ((!match || match[2] === '*') && exists(`${at(module)}.lean`)) files.add(`${at(module)}.lean`)
      if (match) below(at(module))
    }
  }
  return [...files]
}

// Verification metadata that travels with attached companions: their Lake
// package's config, pinned dependencies and toolchain, README files under checks/, and each
// companion's Lean check record, whose status the paper shows.
export const LAKE_INPUTS = ['lean-toolchain', 'lake-manifest.json']
export const isChecksReadme = file => file.startsWith('checks/') && /^readme(?:\.[^/]*)?$/i.test(path.posix.basename(file))
export const isLeanReadingFile = file => file.endsWith('.lean') || file.endsWith('.lean-check.json') || isChecksReadme(file)
  || [...LAKE_CONFIGS, ...LAKE_INPUTS].includes(path.posix.basename(file))
// What a companion walk learns about one tree, so that every root walked over
// the same tree resolves, reads and lists each file once. A scope is keyed by
// the tree and the exclusions its answers depend on. Lifetime is the caller's:
// one walk by default; a caller whose tree cannot change between walks (the
// daemon's extracted settled tree) passes one memo to all of them.
export const createTexClosureMemo = () => new Map()

function memoScope(memo, realRoot, exclusions) {
  const key = JSON.stringify([realRoot, exclusions])
  if (!memo.has(key)) memo.set(key, { confined: new Map(), isFile: new Map(), read: new Map(), imports: new Map(), blocks: new Map(), packages: new Map(), libraries: new Map(), checks: null })
  return memo.get(key)
}

function remember(map, key, compute) {
  if (!map.has(key)) map.set(key, compute())
  return map.get(key)
}

function addSymbolicDependencies(root, sources, assets, exclude, mainFile, documentRoots, onCompanions, companionsOnly, memo) {
  if (!fs.lstatSync(path.join(root, 'checks'), { throwIfNoEntry: false })?.isDirectory()) return
  let realRoot
  try { realRoot = fs.realpathSync.native(root) } catch { return }
  if (!exclude && !diskMemberPaths(CLOSURE_CONFIG_NAME, realRoot)) return
  const exclusions = exclude ?? readClosureConfig(realRoot).excludes
  const paper = symbolicPaperSources(realRoot, mainFile, documentRoots, exclusions, sources)
  const { reached, siblings, excluded } = paper
  const scope = memoScope(memo, realRoot, exclusions)
  const confined = rel => remember(scope.confined, rel, () => paper.confined(rel))
  const read = rel => remember(scope.read, rel, () => { try { return fs.readFileSync(path.join(realRoot, rel), 'utf8') } catch { return null } })
  scope.checks ||= checksContents(realRoot, excluded, confined, read)
  const { companions, readmes } = scope.checks
  if (!companions.length) return
  const blocksOf = companion => remember(scope.blocks, companion.file, () => parseSymbolicBlocks(companion.content))
  const { associations, refusals } = symbolicCompanionReadings(reached, companions, { mainFile, siblings: siblings(), blocksOf })
  if (associations.length || refusals.length) onCompanions?.({ sources: reached, companions, associations, refusals })
  if (companionsOnly || !associations.length) return
  for (const file of leanFilesOf(associations.map(item => item.path), { realRoot, scope, confined, excluded, read, readmes })) {
    for (const member of confined(file) || []) assets.add(member)
  }
}

// What attached companions bring: themselves, the project modules they import, their
// Lake package's inputs, and the check records and READMEs.
function leanFilesOf(attached, { realRoot, scope, confined, excluded, read, readmes }) {
  const isFile = rel => remember(scope.isFile, rel, () => {
    if (!confined(rel)) return false
    try { return fs.statSync(path.join(realRoot, rel)).isFile() } catch { return false }
  })
  const list = rel => {
    if (!confined(rel)) return []
    let entries
    try { entries = fs.readdirSync(path.join(realRoot, rel), { withFileTypes: true }) } catch { return [] }
    return entries
      .filter(entry => !excluded(`${rel}/${entry.name}`) && !isLakePath(`${rel}/${entry.name}`))
      .map(entry => ({ name: entry.name, directory: entry.isDirectory() }))
  }
  const io = { exists: isFile, read, list }
  const files = new Set()
  const admit = file => files.add(file)
  const pending = [...attached]
  // A companion's Lean check record is part of its reading: the status the
  // paper shows comes from it.
  for (const companion of new Set(pending)) {
    const record = leanCheckRecordPath(companion)
    if (isFile(record)) admit(record)
  }
  const seen = new Set()
  const lean = new Set()
  const packages = new Set()
  while (pending.length) {
    const file = pending.shift()
    if (seen.has(file)) continue
    seen.add(file)
    if (!isFile(file)) continue
    const content = io.read(file)
    if (content === null) continue
    admit(file)
    lean.add(file)
    // Lean's module name identifies one local source file, found in its Lake
    // package's source directories. Do not search installed packages, .lake,
    // or sweep a module's sibling directory.
    pending.push(...remember(scope.imports, file, () => leanImportFiles(file, content, io)))
    // Each reached package contributes its build inputs once, alongside
    // the modules its libraries build.
    const pkg = remember(scope.packages, file, () => lakePackage(file, io))
    if (pkg && !packages.has(pkg.config)) {
      packages.add(pkg.config)
      admit(pkg.config)
      for (const name of LAKE_INPUTS) {
        const input = path.posix.join(pkg.dir, name)
        if (isFile(input)) admit(input)
      }
      pending.push(...remember(scope.libraries, pkg.config, () => lakeLibraryFiles(pkg, io)))
    }
  }
  // Any Lean file's check record travels with it: what Lean said about the
  // file, including what it resolved each name to, which the reader links by.
  for (const file of lean) {
    const record = leanCheckRecordPath(file)
    if (isFile(record)) admit(record)
  }
  for (const file of readmes) if (isFile(file)) admit(file)
  return [...files]
}

// The same for a Quarto page, whose statements are named by its own ids:
// `::: {#thm-bound}` in the text and `-- ---- \ref{thm-bound} ----` in the Lean.
// `\ref{<page>/thm-bound}` names the page too, for an id that several pages have.
export function leanFilesForIds(root, ids, { page, exclude = [] }) {
  if (!ids.size || !fs.lstatSync(path.join(root, 'checks'), { throwIfNoEntry: false })?.isDirectory()) return []
  let realRoot
  try { realRoot = fs.realpathSync.native(root) } catch { return [] }
  const excluded = readingPathFilter(exclude)
  const scope = memoScope(createTexClosureMemo(), realRoot, exclude)
  const confined = rel => remember(scope.confined, rel, () => diskMemberPaths(rel, realRoot, excluded))
  const read = rel => remember(scope.read, rel, () => { try { return fs.readFileSync(path.join(realRoot, rel), 'utf8') } catch { return null } })
  const { companions, readmes } = checksContents(realRoot, excluded, confined, read)
  const named = label => ids.has(label) || (label.startsWith(`${page}/`) && ids.has(label.slice(page.length + 1)))
  const attached = companions.filter(companion => parseSymbolicBlocks(companion.content).some(block => named(block.label))).map(companion => companion.file)
  return attached.length ? leanFilesOf(attached, { realRoot, scope, confined, excluded, read, readmes }) : []
}

// The Lean companions and README files under checks/.
function checksContents(realRoot, excluded, confined, read) {
  const companions = []
  const readmes = []
  const visit = rel => {
    if (!confined(rel)) return
    let entries
    try { entries = fs.readdirSync(path.join(realRoot, rel), { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const file = `${rel}/${entry.name}`
      if (excluded(file) || isLakePath(file)) continue
      // No directory-link traversal: it can cycle or alias the same companion.
      if (entry.isDirectory()) {
        if (!isGeneratedSourceHistoryPath(file + '/', noSiblingOutputs)) visit(file)
      } else if (entry.name.endsWith('.lean') && confined(file)) {
        const content = read(file)
        // null: not a readable source.
        if (content !== null) companions.push({ file, content })
      } else if (isChecksReadme(file) && confined(file)) {
        readmes.push(file)
      }
    }
  }
  visit('checks')
  return { companions, readmes }
}


function projectRelativeRef(raw) {
  const ref = String(raw || '').trim().replace(/^["']|["']$/g, '')
  if (!ref || isExternal(ref) || ref.startsWith('/') || ref.startsWith('~/')) return null
  return ref.replace(/\\/g, '/')
}

// Resolve a reference the way TeX does: exact match first, then each implicit
// extension. Returns the project-relative path, or null when nothing exists.
// `searchDirs` are tried in order. The COMPILATION directory — the main file's —
// comes first because that is what LaTeX itself resolves against; the including
// file's directory follows, which is what `import`/`subfiles`-style layouts want;
// the project root is last and is the historical behaviour.
//
// Every candidate still passes the containment check below, so adding a base
// cannot widen what counts as a member.
function resolveWithExtensions(searchDirs, root, ref, implicit, tree) {
  const candidates = [ref, ...implicit.map(ext => `${ref}${ext}`)]
  for (const from of [...new Set(searchDirs)]) {
    for (const candidate of candidates) {
      const abs = path.resolve(from, candidate)
      const rel = path.relative(root, abs).replace(/\\/g, '/')
      if (!rel || rel.startsWith('../') || path.isAbsolute(rel)) continue
      try {
        if (tree ? !tree.file(rel) : !fs.statSync(abs).isFile()) continue
        if (/\.pdf$/i.test(rel)) {
          const svgAbs = abs.replace(/\.pdf$/i, '.svg')
          const svgRel = rel.replace(/\.pdf$/i, '.svg')
          try {
            if (tree ? tree.file(svgRel) : fs.statSync(svgAbs).isFile()) return svgRel
          } catch {
            // No author SVG sibling: the PDF itself is the source asset.
          }
        }
        return rel
      } catch {
        // Not this candidate; try the next extension or project root.
      }
    }
  }
  return null
}

// Every reference in one file's content, as { ref, implicit, followable }.
// `followable` marks a TeX source file whose own references must be scanned;
// graphics and bibliographies are leaves.
export function scanTexDeps(content) {
  const source = stripComments(content)
  const seen = new Set()
  const deps = []
  const collect = (re, implicit, followable, required = followable) => {
    for (const match of source.matchAll(re)) {
      // \bibliography{a,b} takes a comma-separated list; the others take one.
      for (const piece of String(match[1]).split(',')) {
        const ref = projectRelativeRef(piece)
        if (!ref) continue
        const key = `${ref}\u0000${implicit[0]}`
        if (seen.has(key)) continue
        seen.add(key)
        deps.push({ ref, implicit, followable, required })
      }
    }
  }
  collect(TEX_INPUT_RE, IMPLICIT_TEX, true)
  collect(TEX_BARE_INPUT_RE, IMPLICIT_TEX, true)
  collect(TEX_SCRATCH_RE, IMPLICIT_TEX, true)
  for (const match of source.matchAll(TEX_IMPORT_RE)) {
    const ref = projectRelativeRef(path.posix.join(String(match[2]).trim() || '.', String(match[3]).trim()))
    if (!ref || seen.has(`${ref}\u0000${IMPLICIT_TEX[0]}`)) continue
    seen.add(`${ref}\u0000${IMPLICIT_TEX[0]}`)
    deps.push({ ref, implicit: IMPLICIT_TEX, followable: true, required: true, ...(match[1] ? { fromIncludingFile: true } : {}) })
  }
  // `required` defaults to `followable`, so graphics and bibliographies are NOT
  // required, and `scanTexDependencyClosure` only records a `missing` entry for
  // a required reference. That is deliberate — a \usepackage naming a TeX
  // distribution package resolves to nothing local and is the ordinary case, so
  // reporting those would bury the real ones.
  //
  // The consequence is worth knowing before you go looking for a warning that
  // does not exist: AN UNRESOLVABLE \includegraphics IS RECORDED NOWHERE. It is
  // not in `missing`, not logged, not counted — the closure simply omits it and
  // the revision goes out without it. The only trace is LaTeX's own
  // `File 'x.bb' not found` at build time, which does reach the author through
  // the build log and `tlda project errors`.
  //
  // That is why nothing warned anyone when a resolution defect dropped every
  // figure in a paper: the walk was not built to know. Left as-is on purpose —
  // the compiler already tells the author every case that matters, and a second
  // record here would be a second encoding of a fact the build log carries.
  collect(TEX_GRAPHICS_RE, IMPLICIT_GRAPHICS, false)
  collect(TEX_BIB_RE, IMPLICIT_BIB, false)
  collect(TEX_PACKAGE_RE, IMPLICIT_PACKAGE, true, false)
  collect(TEX_CLASS_RE, IMPLICIT_CLASS, true, false)
  collect(TEX_BIB_STYLE_RE, IMPLICIT_BIB_STYLE, false)
  return deps
}

// The directories one file's \graphicspath declarations name, as written.
export function scanGraphicsPaths(content) {
  const dirs = []
  for (const match of stripComments(content).matchAll(TEX_GRAPHICSPATH_RE)) {
    for (const inner of match[1].matchAll(/\{([^{}]*)\}/g)) {
      const dir = projectRelativeRef(inner[1])
      if (dir) dirs.push(dir)
    }
  }
  return dirs
}

// The transitive closure of a LaTeX root. `missing` records references that
// resolve to nothing so the caller can report them rather than silently
// dropping them — a reference to a file that is not there is a real defect in
// the document, and the source validator already has a channel for it.
function scanTexSources(mainFile, root, allowed = null, tree) {
  const main = String(mainFile || '').replace(/\\/g, '/').replace(/^\/+/, '')
  const tex = new Set()
  const assets = new Set()
  const missing = []
  const sources = []
  const queue = [main]
  // The directory LaTeX would compile from: the main file's own. The resolver
  // used to try only the including file's directory and the project root, which
  // are the same as this one exactly when the main file sits at the project
  // root — so a figure referenced from a subfile of a document rooted one level
  // down resolved to nothing and was silently dropped from the revision.
  const mainDir = path.dirname(path.resolve(root, main))
  // \graphicspath is document-wide and may be declared after a figure's first
  // use (in an \input'd preamble, say), so graphics the walk cannot resolve are
  // held and tried against the declared directories once every file is read.
  const graphicsDirs = []
  const unresolvedGraphics = []

  while (queue.length > 0) {
    const current = queue.shift()
    if (!current || tex.has(current)) continue
    const abs = path.resolve(root, current)
    const rel = path.relative(root, abs).replace(/\\/g, '/')
    if (!rel || rel.startsWith('../') || path.isAbsolute(rel) || (allowed && !allowed(rel))) continue
    let content
    try {
      if (tree) content = tree.read(rel)
      else {
        if (!fs.statSync(abs).isFile()) throw new Error('not a file')
        content = fs.readFileSync(abs, 'utf8')
      }
    } catch {
      missing.push({ from: current, ref: current, path: rel })
      continue
    }
    tex.add(rel)
    sources.push({ file: rel, content })
    const baseDir = path.dirname(abs)
    for (const dir of scanGraphicsPaths(content)) graphicsDirs.push(path.resolve(mainDir, dir))
    for (const dep of scanTexDeps(content)) {
      if (tree && !dep.followable) continue
      const searchDirs = dep.fromIncludingFile ? [baseDir, mainDir, root] : [mainDir, baseDir, root]
      const targetRel = resolveWithExtensions(searchDirs, root, dep.ref, dep.implicit, tree)
      if (!targetRel) {
        if (dep.implicit === IMPLICIT_GRAPHICS) unresolvedGraphics.push(dep)
        // A \usepackage naming a real LaTeX distribution package is not a
        // missing project file, so only followable refs are reported absent.
        if (dep.required) missing.push({ from: rel, ref: dep.ref, path: dep.ref })
        continue
      }
      if (dep.followable) {
        if (!tex.has(targetRel)) queue.push(targetRel)
      } else {
        assets.add(targetRel)
      }
    }
  }
  if (graphicsDirs.length) {
    for (const dep of unresolvedGraphics) {
      const targetRel = resolveWithExtensions(graphicsDirs, root, dep.ref, dep.implicit, tree)
      if (targetRel) assets.add(targetRel)
    }
  }

  return { main, tex, assets, missing, sources }
}

/** `companionsOnly` is for a caller that wants `onCompanions` alone: it stops there, before following every import those Lean files make. */
export function scanTexDependencyClosure(mainFile, sourceDir, { exclude, documentRoots = [mainFile], companionRoot = mainFile, onCompanions, companionsOnly = false, memo = createTexClosureMemo() } = {}) {
  const root = path.resolve(sourceDir)
  const { main, tex, assets, missing, sources } = scanTexSources(mainFile, root)
  // A nested projection walk may resolve ordinary TeX edges from this file.
  // Only the full target walk can tell whether a companion's owner is unique.
  if (companionRoot === mainFile) addSymbolicDependencies(root, sources, assets, exclude, main, documentRoots, onCompanions, companionsOnly, memo)

  return {
    mainFile: main,
    tex: [...tex].sort(),
    assets: [...assets].sort(),
    files: [...new Set([...tex, ...assets])].sort(),
    missing,
  }
}
