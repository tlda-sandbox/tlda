// The one document behind the page: source text, its blocks, what is locked,
// and undo. No DOM and no storage.

import { closeOpenBlocks, parseBlocks, walkBlocks } from './blocks.mjs'

const UNDO_LIMIT = 200

export function createNotebookDocument(initial, { lockedByDefault = false, textLocked = false } = {}) {
  const newline = String(initial).includes('\r\n') ? '\r\n' : '\n'
  const normalize = text => String(text ?? '').replaceAll('\r\n', '\n')
  let source = normalize(initial)
  let blocks = parseBlocks(source).children
  const undone = []
  const done = []
  const locks = new WeakMap()

  // The nearest marked ancestor decides: `.locked` and `.unlocked` on a div,
  // `#| locked: true` on a chunk, and an answer is always open.
  function settleLocks(children, locked) {
    for (const block of children) {
      let here = locked
      if (block.kind === 'div') {
        if (block.classes.includes('locked')) here = true
        else if (block.classes.includes('unlocked') || block.classes.includes('callout-answer')) here = false
        settleLocks(block.children, here)
      } else if (block.kind === 'run') settleLocks(block.children, here)
      else if (block.kind === 'front') here = true
      else if (block.locked) here = true
      locks.set(block, here || (textLocked && block.kind !== 'cell'))
    }
  }
  settleLocks(blocks, lockedByDefault)

  function set(next, { undoable = true } = {}) {
    next = normalize(next)
    if (next === source) return false
    if (undoable) {
      done.push(source)
      if (done.length > UNDO_LIMIT) done.shift()
      undone.length = 0
    }
    source = next
    blocks = parseBlocks(source).children
    settleLocks(blocks, lockedByDefault)
    return true
  }

  const step = (from, to) => {
    if (!from.length) return false
    to.push(source)
    return set(from.pop(), { undoable: false })
  }

  /** Source with lines [start, end) replaced and blank lines kept between blocks. */
  function splice(start, end, input) {
    const lines = source.split('\n')
    const before = lines.slice(0, start)
    const after = lines.slice(end)
    const middle = normalize(input).replace(/^\n+|\s+$/g, '')
    if (!middle) {
      while (before.length && !before.at(-1).trim() && after.length && !after[0].trim()) after.shift()
      return [...before, ...after].join('\n')
    }
    const text = closeOpenBlocks(middle)
    const body = text.split('\n')
    // Part of a paragraph stays part of it; anything else stands on its own.
    const kinds = parseBlocks(text, { first: 1 }).children.map(block => block.kind)
    const flows = kind => end > start && ['paragraph', 'math', 'run'].includes(kind)
    if (before.length && before.at(-1).trim() && !flows(kinds[0])) body.unshift('')
    if (after.length && after[0].trim() && !flows(kinds.at(-1))) body.push('')
    return [...before, ...body, ...after].join('\n')
  }

  return {
    get source() { return source },
    /** Text to save: the author's own line endings. */
    get text() { return newline === '\r\n' ? source.replaceAll('\n', '\r\n') : source },
    toText: value => newline === '\r\n' ? value.replaceAll('\n', '\r\n') : value,
    get blocks() { return blocks },
    all: () => [...walkBlocks(blocks)],
    isLocked: block => locks.get(block) !== false,
    set,
    splice,
    /** Take in a document from another device. Undo starts over: an older copy lacks that device's work. */
    receive(next) {
      done.length = 0
      undone.length = 0
      return set(next, { undoable: false })
    },
    undo: () => step(done, undone),
    redo: () => step(undone, done),
    get canUndo() { return done.length > 0 },
  }
}

/** Source of a chunk with new code, keeping its fence, engine and options. */
export function cellSource(cell, code, { info = cell.info, options = cell.options } = {}) {
  const width = Math.max(3, ...String(code).split('\n').map(line => (/^\s*(`+)/.exec(line)?.[1].length || 0) + 1))
  const fence = '`'.repeat(width)
  return [fence + info, ...options, ...String(code).split('\n'), fence].join('\n')
}

const identity = /^\s*#\|\s*(?:label:|autorun:)/

export function newChunk(code = '', { webr = false, label = null } = {}) {
  const options = [...(label ? [`#| label: ${label}`] : []), ...(webr ? ['#| autorun: false'] : [])]
  return cellSource({ info: webr ? '{webr}' : '{r}', options }, code)
}

/** Chunks join only when nothing is lost: same engine, and no option of the second is dropped. */
export function canMergeCells(first, second) {
  if (first?.kind !== 'cell' || second?.kind !== 'cell' || !first.runnable || first.engine !== second.engine) return false
  if (first.info !== second.info && !/^\{\w+\}$/.test(second.info)) return false
  if (first.setup || second.setup) return false
  const kept = new Set(first.options.map(option => option.trim()))
  return second.options.every(option => identity.test(option) || kept.has(option.trim()))
}

export function mergedCellSource(first, second) {
  const joint = first.code && second.code && !first.code.endsWith('\n') && !second.code.startsWith('\n') ? '\n' : ''
  return cellSource(first, first.code + joint + second.code)
}

export function splitCellSource(cell, offset, label = null) {
  const head = cell.code.slice(0, offset).replace(/\n$/, '')
  const tail = cell.code.slice(offset).replace(/^\n/, '')
  const webr = /^\{webr/.test(cell.info)
  const info = webr ? cell.info : cell.info.replace(/^(\{\w+).*\}$/, '$1}')
  const options = [...(label ? [`#| label: ${label}`] : []), ...(webr ? ['#| autorun: false'] : [])]
  return [cellSource(cell, head), cellSource({ info, options }, tail)]
}
