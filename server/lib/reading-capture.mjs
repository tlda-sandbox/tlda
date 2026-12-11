// A read-only capture of one page of a paper as its reader has it beside its
// Paper ⇄ Lean column, for a collaborator or agent who does not have that view
// open. Nothing here is stored: it joins what one build already wrote --
// `<main>-paper-lean.json` (each item's Lean blocks and check status), the
// section `<main>-paper-lean/<target>-p<page>.md` the column serves, the
// target's source map (page -> TeX file:line) -- with the TeX source of the
// build that wrote them, and with the section version the reader's canvas
// holds (the `?v=` on the column's html-page shape, which every connected
// reader's frame loads; a caller holding a reader's own `?v=` passes it).
//
// A section is rewritten in place on every build and no earlier one is kept,
// so a reader holding another version is reported as such, with what changed
// between the builds when the caller names the reader's build.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { defaultTexTarget } from '../../shared/document-roots.mjs'
import { pageOffsetFor, projectTargets } from '../../shared/root-lookup.mjs'
import { leanCheckRecordPath } from '../../shared/lean-check-record.mjs'
import { paperLeanFile, paperLeanIndexFile } from './paper-lean.mjs'

const MAX_PASSAGE_LINES = 400
const SECTION_VERSION = /^[0-9a-f]{12}$/i
const BUILD_HASH = /^[0-9a-f]{7,40}$/i

const readJson = async file => { try { return JSON.parse(await readFile(file, 'utf8')) } catch { return null } }
const readText = async file => { try { return await readFile(file, 'utf8') } catch { return null } }
const short = (hash, n = 12) => (typeof hash === 'string' && hash ? hash.slice(0, n) : null)
const fence = (text, lang = 'text') => {
  const ticks = '`'.repeat(Math.max(3, ...[...String(text).matchAll(/`+/g)].map(m => m[0].length + 1)))
  return `${ticks}${lang}\n${String(text).replace(/\n+$/, '')}\n${ticks}`
}

/** The section's served address and the version its content carries
 * (server/lib/document-columns.mjs addMarkdownColumn). */
export function sectionVersion(markdown) {
  return createHash('sha256').update(markdown).digest('hex').slice(0, 12)
}

/** The section's text as a reader sees it, and the definition cards its
 * links open (`<template data-lean-def-card>`), each as text. */
export function sectionText(markdown) {
  const { document } = new JSDOM(`<!doctype html><body>${markdown}</body>`).window
  document.querySelectorAll('style, script').forEach(el => el.remove())
  const definitions = [...document.querySelectorAll('template[data-lean-def-card]')].map(el => ({
    name: el.getAttribute('data-lean-def-card'),
    text: tidy(el.content.textContent),
  }))
  document.querySelectorAll('template').forEach(el => el.remove())
  return { text: tidy(document.body.textContent), definitions }
}

function tidy(text) {
  return String(text).split('\n').map(line => line.replace(/\s+$/, '')).join('\n')
    .replace(/\n{3,}/g, '\n\n').trim()
}

/** The column shape the reader's canvas holds for this section, and the
 * version its address names. */
export function readerSectionVersion(shapes, name, sectionFile) {
  const html = sectionFile.replace(/\.md$/, '.html')
  for (const shape of shapes || []) {
    const raw = shape?.props?.url
    if (typeof raw !== 'string') continue
    let url
    try { url = new URL(raw, 'http://tlda.local') } catch { continue }
    if (url.pathname !== `/docs/${name}/${html}`) continue
    return { shapeId: shape.id, version: url.searchParams.get('v') || null }
  }
  return null
}

/** Each contiguous run of the source lines the page typesets, per file. */
function passageRanges(entries) {
  const byFile = new Map()
  for (const entry of entries || []) {
    if (typeof entry?.file !== 'string' || !Number.isSafeInteger(entry.line) || entry.line < 1) continue
    if (!byFile.has(entry.file)) byFile.set(entry.file, new Set())
    byFile.get(entry.file).add(entry.line)
  }
  const ranges = []
  for (const [file, set] of byFile) {
    const lines = [...set].sort((a, b) => a - b)
    let start = lines[0], end = lines[0]
    for (const line of lines.slice(1)) {
      if (line <= end + 3) { end = line; continue }
      ranges.push({ file, start, end })
      start = end = line
    }
    ranges.push({ file, start, end })
  }
  return ranges
}

function checkLine(check) {
  if (!check) return 'no check endpoint (not a theorem)'
  const parts = [`**${check.status}**`]
  if (check.provedBy) parts.push(`proved by ${check.provedBy}`)
  const record = check.checkedSha256, source = check.currentSha256
  if (!record) parts.push(`no check record; source sha ${short(source)}`)
  else parts.push(`record sha ${short(record)} ${record === source ? '= source sha' : `≠ source sha ${short(source)}`}`)
  if (check.checkedRevision) parts.push(`checked at revision ${short(check.checkedRevision)}`)
  if (check.toolchain) parts.push(check.toolchain)
  if (check.admitted) parts.push('admits a gap (sorry)')
  if (check.error) parts.push(`error: ${check.error}`)
  return parts.join(' · ')
}

/**
 * @param {object} options
 * @param {string} options.name project name
 * @param {object} options.project project record
 * @param {number} options.page paper page (target-local)
 * @param {string|null} [options.version] the reader's section `?v=`, or the reader's build hash
 * @param {string} options.outDir the project's output directory
 * @param {object[]} [options.shapes] html-page records of the project's canvas room
 * @param {(ref?: string) => Promise<{hash: string, sourceRevision: string, input: string, timestamp: number}|null>} options.resolveBuild
 *   a recorded build by hash; no argument for the latest
 * @param {(build: object, file: string) => Promise<string|null>} options.readBuildFile a source file as that build read it
 * @param {string} [options.target] TeX target (texBase); the project's first by default
 * @param {Date} [options.now]
 */
export async function readingCapture({ name, project, page, version = null, outDir, shapes = [], resolveBuild, readBuildFile, target = null, now = new Date() }) {
  const tex = defaultTexTarget(project)
  if (!tex) throw Object.assign(new Error(`${name} has no TeX document; a reading capture is of a paper page`), { status: 404 })
  const texBase = target || tex.texBase
  const record = await readJson(join(outDir, paperLeanFile(tex.mainFile)))
  const sections = (await readJson(join(outDir, paperLeanIndexFile(tex.mainFile)))) || []
  const sourceMap = await readJson(join(outDir, `${texBase}-source-map.json`))
  const section = Array.isArray(sections) ? sections.find(s => s?.target === texBase && s?.page === page) : null
  const markdown = section ? await readText(join(outDir, section.file)) : null
  const currentV = markdown === null ? null : sectionVersion(markdown)
  const build = await resolveBuild()
  const publication = sourceMap?.publication || null

  // `page` is the target's own page; the reader numbers the canvas across every
  // target, so a supplement's p. 80 is the reader's p. 80 + the pages before it.
  const targets = projectTargets(project)
  const targetIndex = targets ? targets.findIndex(t => t.texBase === texBase) : -1
  const entries = targetIndex > 0
    ? await Promise.all(targets.slice(0, targetIndex).map(async t => ({ ...t, lookup: await readJson(join(outDir, `${t.texBase}-lookup.json`)) })))
    : []
  const readerPage = page + (targetIndex > 0 ? pageOffsetFor(entries, targetIndex) : 0)
  const pageLink = `/?project=${encodeURIComponent(name)}&page=${readerPage}`
  const placeLink = (file, line) => `/docs/${name}/${tex.mainFile.replace(/\.tex$/i, '')}.html#L${line}@${file}`
  const sectionHtml = section ? section.file.replace(/\.md$/, '.html') : null
  const out = []
  out.push(`# p. ${page} of ${name}, as its reader has it: read-only capture`, '')
  out.push(`- Captured ${now.toISOString()} by \`GET /api/projects/${name}/reading-capture?page=${page}${target ? `&target=${target}` : ''}${version ? `&version=${version}` : ''}\` from the artifacts the server holds; nothing was navigated or rebuilt.`)
  out.push(build
    ? `- Build: version ${short(build.hash)} (built ${new Date(build.timestamp).toISOString()}), source revision ${build.sourceRevision}, build input ${build.input}.`
    : '- Build: the project has no recorded build version.')
  if (publication?.sourceRevision && build && publication.sourceRevision !== build.sourceRevision) {
    out.push(`- ⚠ The page's source map was written for source revision ${publication.sourceRevision}, not the latest build's ${build.sourceRevision}.`)
  }
  if (record) {
    const same = !build || record.revision === build.sourceRevision
    out.push(`- Paper ⇄ Lean record (\`${paperLeanFile(tex.mainFile)}\`): source revision ${record.revision}, reading input ${record.input}${same ? '' : ` — ⚠ not the latest build's source revision ${build.sourceRevision}`}.`)
  } else {
    out.push(`- Paper ⇄ Lean record: none in this build (\`${paperLeanFile(tex.mainFile)}\` absent).`)
  }
  out.push(section && markdown !== null
    ? `- Served column section: [\`${sectionHtml}\` at v=${currentV}](/docs/${name}/${sectionHtml}?v=${currentV}).`
    : `- Served column section: the build wrote none for ${texBase} p. ${page}.`)

  // What the reader holds against what this build serves.
  const reader = section ? readerSectionVersion(shapes, name, section.file) : null
  const asked = version ? String(version).trim() : null
  let readerBuild = null
  if (asked && !(SECTION_VERSION.test(asked) && asked === currentV) && BUILD_HASH.test(asked)) {
    readerBuild = await resolveBuild(asked).catch(() => null)
  }
  const heldV = asked && !readerBuild ? asked : reader?.version || null
  const lines = []
  if (readerBuild) {
    if (build && readerBuild.hash === build.hash) lines.push(`- Reader's copy: build ${short(asked)} is the latest build; the reader's column is this capture.`)
    else lines.push(`- **Reader's copy differs:** the reader has p. ${page} from build ${short(readerBuild.hash)} (source revision ${readerBuild.sourceRevision}); the current build is ${build ? short(build.hash) : 'unknown'} (source revision ${build?.sourceRevision || 'unknown'}). Differences are listed under "What changed since the reader's build".`)
  } else if (heldV && currentV && heldV === currentV) {
    lines.push(`- Reader's copy: ${asked ? 'the version asked for is' : `the project's canvas holds the column (${reader.shapeId}) at`} v=${heldV}, the section this build serves; a reader's frame loads that version, so what follows is what the reader sees.`)
  } else if (heldV && currentV) {
    lines.push(`- **Reader's copy differs:** ${asked ? 'reader has' : "the project's canvas holds"} p. ${page} at v=${heldV}, the current build has v=${currentV}. The server rewrites the section in place and keeps no earlier one, so the reader's bytes are not reproduced here; this capture is the current build. Pass the reader's build hash as \`version\` to list what changed between the builds.`)
  } else if (asked && !currentV) {
    lines.push(`- Reader's copy: v=${asked} was asked for, but this build serves no section for p. ${page}.`)
  } else if (section) {
    lines.push(`- Reader's copy: no column shape for \`${sectionHtml}\` is on the project's canvas, so what the reader holds is unknown; this capture is the current build.`)
  }
  out.push(...lines)
  out.push('', `Return to the passage: [${readerPage === page ? `p. ${page}` : `p. ${page} of ${texBase} (the reader's p. ${readerPage})`} in the reader](${pageLink})`, '')

  // Items printed on this page, each with its Lean blocks and their checks.
  const rows = (record?.rows || []).filter(row => row?.target === texBase && (row.page === page || row.clip?.page === page))
  const blocksOnPage = []
  out.push(`## Items on p. ${page}`, '')
  if (!rows.length) out.push(`No labelled item of ${texBase} is placed on p. ${page}.`, '')
  for (const row of rows) {
    const name_ = [row.envName, row.number].filter(Boolean).join(' ') || row.label
    out.push(`### ${name_}${row.title ? ` (${row.title})` : ''} · \`${row.label}\``, '')
    if (row.file && row.line) out.push(`- TeX: \`${row.file}:${row.line}${row.endLine && row.endLine !== row.line ? `-${row.endLine}` : ''}\` · [its place in the paper](${placeLink(row.file, row.line)})`)
    const blocks = Array.isArray(row.lean?.blocks) ? row.lean.blocks : []
    if (!blocks.length) out.push(`- Lean: ${row.lean?.pairing || 'none'}`)
    for (const block of blocks) {
      blocksOnPage.push(block)
      out.push(`- Lean: \`${block.path}:${block.startLine}-${block.endLine}\` · ${block.kind}${block.qualified ? ` ${block.qualified}` : ''}${block.part ? ` (part ${block.part})` : ''}`)
      out.push(`  - check: ${checkLine(block.check)} · record file \`${leanCheckRecordPath(block.path)}\``)
    }
    out.push('')
  }

  if (markdown !== null) {
    const { text, definitions } = sectionText(markdown)
    out.push(`## The column section as served (p. ${page}, v=${currentV})`, '', fence(text), '')
    if (definitions.length) {
      out.push('## Definitions its links open', '')
      for (const def of definitions) out.push(`### ${def.name}`, '', fence(def.text), '')
    }
  }

  // The TeX lines the page typesets, as the build read them.
  out.push(`## The paper passage (TeX at ${build ? `build ${short(build.hash)}` : 'no recorded build'})`, '')
  const ranges = passageRanges(sourceMap?.pages?.[String(page)])
  if (!ranges.length) out.push(`The source map of ${texBase} has no lines for p. ${page}.`, '')
  let budget = MAX_PASSAGE_LINES
  const sourceCache = new Map()
  const sourceAt = async (b, file) => {
    const key = `${b?.hash}\u0000${file}`
    if (!sourceCache.has(key)) sourceCache.set(key, b ? await readBuildFile(b, file).catch(() => null) : null)
    return sourceCache.get(key)
  }
  for (const { file, start, end } of ranges) {
    const source = await sourceAt(build, file)
    out.push(`### \`${file}\` lines ${start}–${end} · [in the paper](${placeLink(file, start)})`, '')
    if (source === null) { out.push(`(${file} could not be read at this build.)`, ''); continue }
    const fileLines = source.split('\n')
    const last = Math.min(end, fileLines.length, start + budget - 1)
    out.push(fence(fileLines.slice(start - 1, last).map((text, i) => `${String(start + i).padStart(5)}  ${text}`).join('\n'), 'tex'), '')
    budget -= last - start + 1
    if (last < end) { out.push(`(cut at ${MAX_PASSAGE_LINES} lines; the passage continues to line ${end}.)`, ''); break }
  }

  if (readerBuild && build && readerBuild.hash !== build.hash) {
    out.push(`## What changed since the reader's build ${short(readerBuild.hash)}`, '')
    const files = [...new Set([...ranges.map(r => r.file), ...blocksOnPage.map(b => b.path), ...blocksOnPage.map(b => leanCheckRecordPath(b.path))])]
    const changed = []
    for (const file of files) {
      const [then, nowText] = await Promise.all([sourceAt(readerBuild, file), sourceAt(build, file)])
      if (then !== nowText) changed.push(`- \`${file}\`: ${then === null ? 'absent at the reader\'s build' : nowText === null ? 'absent at the current build' : 'changed'}`)
    }
    for (const block of blocksOnPage) {
      const then = await sourceAt(readerBuild, block.path)
      if (then !== null && typeof block.source === 'string' && !then.includes(block.source.replace(/\n$/, ''))) {
        changed.push(`- Lean block \`${block.path}:${block.startLine}-${block.endLine}\` (${block.qualified || block.kind}) reads differently at the reader's build.`)
      }
    }
    out.push(...(changed.length ? changed : ['No file this page draws on differs between the two builds.']), '')
  }
  return out.join('\n')
}
