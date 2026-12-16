import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { outlineHeadings, parseTexOutline } from '../../shared/tex-outline-parser.mjs'

export function isPassagePreview(name) {
  return !!name && process.env.TLDA_DEV_SERVER === '1' && process.env.VITE_TLDA_PROVENANCE_PROJECT === name
}

function sections(text) {
  const root = parseTexOutline(text)
  const headings = outlineHeadings(root).filter(h => h.kind === 'heading' && h.rank <= 3)
  function range(h) {
    // Keep every byte up to the next peer or ancestor, including subheadings,
    // comments and trailing blank lines. Outline node.end trims that material.
    const end = headings.find(n => n.start > h.start && n.rank <= h.rank)?.start ?? root.end
    const body = text.slice(h.start, end)
    const startByte = Buffer.byteLength(text.slice(0, h.start))
    const startLine = text.slice(0, h.start).split('\n').length
    return {
      label: h.label, title: h.title.text, rank: h.rank, startLine,
      endLine: startLine + body.split('\n').length - 1 - Number(body.endsWith('\n')),
      startByte, endByteExclusive: startByte + Buffer.byteLength(body),
      sha256: createHash('sha256').update(body).digest('hex'),
    }
  }
  function byLabel({ label, rank }) {
    const hits = headings.filter(h => h.label === label)
    if (!label || hits.length !== 1 || hits[0].rank !== rank) {
      throw new Error(`Expected one level ${rank} heading with label ${label}, found ${hits.length} matching labels`)
    }
    return range(hits[0])
  }
  function at(line) {
    const heading = headings.findLast(h => text.slice(0, h.start).split('\n').length <= line)
    if (!heading?.label || line > range(heading).endLine) throw new Error(`No labelled section at line ${line}`)
    return byLabel(heading)
  }
  return { byLabel, at }
}

export function passageSection(text, line, tiedLines, locks) {
  try {
    const outline = sections(text)
    const ranges = locks.map(outline.byLabel)
    const enclosing = n => ranges.find(r => r.startLine <= n && n <= r.endLine) ?? outline.at(n)
    const selected = enclosing(line)
    if (tiedLines.some(n => enclosing(n).label !== selected.label)) throw new Error('Position spans multiple sections')
    return { section: { ...selected, locked: ranges.includes(selected) }, sectionLocks: ranges }
  } catch (error) {
    return { sectionUnavailable: error.message, sectionLocks: locks.map(({ label }) => ({ label, unresolved: true })) }
  }
}

// A lock follows a unique heading. Compare against the immediately preceding
// accepted text, so an intervening human edit is not charged to the agent.
export function checkSectionEdit(before, after, locks) {
  const original = sections(before), proposed = sections(after)
  for (const lock of locks) {
    const range = original.byLabel(lock)
    if (proposed.byLabel(lock).sha256 !== range.sha256) {
      throw new Error(`Agent edit changes locked section ${range.label} (lines ${range.startLine}–${range.endLine})`)
    }
  }
}

export async function checkSectionFiles(locks, files, deleted, revision, readBefore) {
  for (const path of new Set(locks.map(lock => lock.file))) {
    const matches = name => posix.normalize(name.replaceAll('\\', '/')).normalize().toLowerCase() === path.normalize().toLowerCase()
    const edits = files.filter(file => matches(file.path))
    if (deleted.some(matches)) throw new Error(`Cannot delete ${path} while it has a locked section`)
    if (!edits.length) continue
    if (!revision) throw new Error(`${path} has a locked section and requires expectedRevision`)
    if (edits.length !== 1 || edits[0].path !== path || typeof edits[0].content !== 'string') {
      throw new Error(`${path} has a locked section and requires one exact whole-file edit`)
    }
    const edit = edits[0]
    const bytes = Buffer.from(edit.content, edit.encoding === 'base64' ? 'base64' : 'utf8')
    const after = bytes.toString('utf8')
    if (!Buffer.from(after).equals(bytes)) throw new Error(`${path} is not UTF-8 text`)
    checkSectionEdit(await readBefore(path), after, locks.filter(lock => lock.file === path))
  }
}
