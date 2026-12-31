import { posix } from 'node:path'
import { classroomQmdOutsideCode } from './classroom-qmd-chunks.mjs'
import { isSetupOrBindingChunk, transformChunkForWebR } from './deck-r-context.mjs'

const INCLUDE = /\{\{<\s*include\s+(?:"([^"]+)"|'([^']+)'|([^\s>]+))\s*>\}\}/g
// What `library(tidyverse)` attaches. The bundle itself is not built for the browser's R.
const TIDYVERSE = ['ggplot2', 'dplyr', 'tidyr', 'readr', 'purrr', 'tibble', 'stringr']
// They make tables for the printed page and are not needed to run anything.
const NOT_IN_BROWSER = new Set(['kableExtra', 'gt', 'tidyverse'])
const LIBRARY = /\blibrary\(\s*['"]?([A-Za-z][A-Za-z0-9.]*)['"]?\s*\)/g

async function expandIncludes(file, read, open = new Set()) {
  const path = posix.normalize(file).replace(/^\/+/, '')
  if (open.has(path)) return ''
  const text = await read(path)
  if (typeof text !== 'string') return ''
  const inside = new Set(open).add(path)
  let expanded = '', from = 0
  for (const match of text.matchAll(INCLUDE)) {
    const target = match[1] || match[2] || match[3]
    expanded += text.slice(from, match.index)
    expanded += await expandIncludes(target.startsWith('/') ? target : posix.join(posix.dirname(path), target), read, inside)
    from = match.index + match[0].length
  }
  return expanded + text.slice(from)
}

/**
 * The homework's own code, in the order the document runs it, so that an
 * answer finds what the text above it has defined. `before` is the question
 * whose answer box comes next, or null after the last one. `packages` are the
 * ones the code attaches.
 *
 * `read` gives a file of the homework by its path, or null.
 */
export async function classroomRunContext(qmdFile, read) {
  const document = await expandIncludes(qmdFile, read)
  const packages = new Set()
  const chunks = []
  for (const { before, source } of classroomQmdOutsideCode(document)) {
    if (!isSetupOrBindingChunk(source)) continue
    for (const [, name] of source.matchAll(LIBRARY)) {
      for (const each of name === 'tidyverse' ? TIDYVERSE : [name]) if (!NOT_IN_BROWSER.has(each)) packages.add(each)
    }
    chunks.push({ before, source: transformChunkForWebR(
      source.replace(/\blibrary\(\s*['"]?tidyverse['"]?\s*\)/g, TIDYVERSE.map(name => `library(${name})`).join('; ')), qmdFile) })
  }
  return { chunks, packages: [...packages] }
}
