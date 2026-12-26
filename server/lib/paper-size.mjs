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

/**
 * A target's page size, from the DVI of a build that ran PAPER_SIZE_TEX.
 *
 * Read from the DVI because a LaTeX build emits no page image to measure. The
 * first size is the one PAPER_SIZE_TEX wrote; a second is the document's own.
 * They are in TeX points, as the positions SyncTeX gives are, so a Letter page
 * is 614.295 wide where its SVG is 612.
 */
export function dviPaperSize(dviPath) {
  const fallback = { width: layoutConstants.PDF_WIDTH, height: layoutConstants.PDF_HEIGHT }
  try {
    if (!existsSync(dviPath)) return fallback
    const [written, own] = readFileSync(dviPath, 'latin1').matchAll(/papersize=([\d.]+)pt,([\d.]+)pt/g)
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
