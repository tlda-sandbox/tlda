import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const layoutConstants = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'shared', 'layout-constants.json'), 'utf8'))

/**
 * TeX that writes the paper's size into its DVI.
 *
 * LaTeX itself writes none. `geometry`, Beamer, KOMA and memoir do, but a plain
 * `\documentclass{article}` does not, whatever its paper option, and then
 * `dvisvgm --bbox=papersize` crops each page to its ink and every position on
 * it is off. A size the document writes itself comes later on the page, and
 * dvisvgm uses the last one.
 */
export const PAPER_SIZE_TEX = '\\AddToHook{shipout/firstpage}{\\special{papersize=\\the\\paperwidth,\\the\\paperheight}}'

/** The bytes of a DVI's first page. Each page points back to the one before it, and the end of the file to the last. */
function firstPage(dvi) {
  let end = dvi.length
  while (dvi[end - 1] === 223) end--
  let next = dvi.readUInt32BE(end - 5)
  let page = dvi.readInt32BE(next + 1)
  for (let before; (before = dvi.readInt32BE(page + 41)) >= 0 && before < page; page = before) next = page
  return dvi.toString('latin1', page, next)
}

/**
 * A target's page size, from the DVI of a build that ran PAPER_SIZE_TEX.
 *
 * Read from the DVI because a LaTeX build emits no page image to measure. The
 * first size is the one PAPER_SIZE_TEX wrote; a second is the document's own.
 * Only the first page counts: a later one can be turned on its side.
 * They are in TeX points, as the positions SyncTeX gives are, so a Letter page
 * is 614.295 wide where its SVG is 612.
 */
export function dviPaperSize(dviPath) {
  const fallback = { width: layoutConstants.PDF_WIDTH, height: layoutConstants.PDF_HEIGHT }
  try {
    if (!existsSync(dviPath)) return fallback
    const [written, own] = firstPage(readFileSync(dviPath)).matchAll(/papersize=([\d.]+)pt,([\d.]+)pt/g)
    const size = own ?? written
    if (!size) return fallback
    const width = Number(size[1])
    const height = Number(size[2])
    if (!(width > 0) || !(height > 0)) return fallback
    return { width, height }
  } catch {
    return fallback
  }
}
