/**
 * How a paper's figures get from the source onto a page.
 *
 * TeX here only reserves the space: figures compile in draft mode, sized from
 * `.bb` files written beside them, and the drawing goes into the page's SVG
 * afterwards. A current build and an old version both do it with this module.
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { PAPER_SIZE_TEX } from './paper-size.mjs'
import { findFiguresByExtension, svgFigures } from './svg-figures.mjs'

// Pretex commands injected before \documentclass.
// draft mode for graphicx (placeholder boxes instead of images),
// hypertex driver for hyperref, and ensure hyperref loads.
// DeclareGraphicsRule tells dvips driver (used by pdflatex --output-format=dvi)
// to read bounding box for .pdf files from the .bb companion file we generate.
// Without this, dvips falls back to width×width square placeholders.
//
// The same rule is declared for .png/.jpg/.jpeg because DVI-mode latex cannot
// read a raster's dimensions either — without it, every non-SVG figure fails
// the build outright with "Cannot determine size of graphic". The sidecars come
// from generateRasterBoundingBoxes; a figure with no readable box gets no
// sidecar and fails exactly as it does today.
// Rules live in the general begindocument hook, not package/graphicx/after:
// TL2021-era kernels predate file hooks, so the package hook never fires
// there. The \ifcsname guard keeps graphics-less documents compiling.
// A graphics rule does not add its extension to dvips' filename search.
// Append the generated PDF stub after the existing extensions, preserving
// their priority for an extensionless figure that also has an EPS version.
export const PRETEX = '\\PassOptionsToPackage{draft}{graphics}\\PassOptionsToPackage{draft}{graphicx}\\PassOptionsToPackage{hypertex,hidelinks}{hyperref}\\AddToHook{begindocument/before}{\\RequirePackage{hyperref}}\\AddToHook{begindocument}{\\ifcsname DeclareGraphicsRule\\endcsname\\DeclareGraphicsRule{.pdf}{eps}{.bb}{}\\DeclareGraphicsExtensions{\\csname Gin@extensions\\endcsname,.pdf}\\DeclareGraphicsRule{.png}{eps}{.bb}{}\\DeclareGraphicsRule{.jpg}{eps}{.bb}{}\\DeclareGraphicsRule{.jpeg}{eps}{.bb}{}\\fi}' + PAPER_SIZE_TEX

/**
 * Size SVG figures for the DVI compile: a `.bb` from each SVG's dimensions,
 * and, for an SVG with no PDF beside it, a minimal stub PDF (just a MediaBox)
 * so `\includegraphics` has a file to find.
 *
 * A real PDF beside the SVG is left alone. This runs in the build's source
 * tree, which publication swaps into the project's source, and the served PDF
 * is compiled from there: overwriting the figure's PDF printed it as a blank
 * box. The DVI never reads it -- PRETEX's `\DeclareGraphicsRule{.pdf}{eps}{.bb}`
 * sizes a PDF figure from the `.bb` written here -- so a real PDF with a
 * broken MediaBox cannot misplace it either.
 */
function generateStubPdfs(buildDir, addLog) {
  let count = 0
  let kept = 0
  for (const { svgPath, pdfPath, w, h, pdf, real } of svgFigures(buildDir)) {
    if (real) kept++
    else writeFileSync(pdfPath, pdf)
    // Write .bb file for graphicx in DVI mode — latex cannot read PDF MediaBox,
    // so without this it falls back to a square placeholder (width × width).
    const bbPath = svgPath.replace(/\.svg$/i, '.bb')
    const bb = `%%BoundingBox: 0 0 ${Math.ceil(w)} ${Math.ceil(h)}\n%%HiResBoundingBox: 0.0 0.0 ${w} ${h}\n`
    writeFileSync(bbPath, bb)
    count++
  }
  if (count > 0) addLog(`Generated .bb files for ${count} SVG figure(s): ${count - kept} stub PDF(s), ${kept} real PDF(s) kept`)
}

// ─── Bounding boxes for figures LaTeX cannot measure in DVI mode ─────────────
//
// DVI-mode `latex` can read an EPS bounding box and nothing else, so a PNG, a
// JPEG or a PDF include fails with "Cannot determine size of graphic". The
// existing SVG path solves this by writing a `.bb` sidecar and declaring
// `\DeclareGraphicsRule{.pdf}{eps}{.bb}{}`; these readers extend the same
// mechanism to the formats an author actually ships.
//
// THE UNIT IS bp (PostScript big points, 1/72 inch), because that is what a
// `%%BoundingBox` means. Pixels are not bp, so a raster needs a resolution to
// convert, and the honest source for that is the file's own metadata:
//   - PNG  — the pHYs chunk, when present.
//   - JPEG — the JFIF APP0 density fields, when present.
// WHEN ABSENT WE ASSUME 72 dpi, which makes one pixel one bp. That is the
// conventional default and it is a choice, not a measurement: a 300-dpi
// screenshot with no pHYs will come out four times too large on the page. The
// author's `[width=...]` overrides it in every case, which is why this is a
// reasonable default rather than a correctness problem.

const BP_PER_INCH = 72
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** PNG size in bp, from IHDR dimensions and the pHYs resolution when present. */
export function pngBoundingBox(buf) {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null
  // IHDR is required to be the first chunk: 8-byte signature, 4-byte length,
  // 4-byte type, then width and height as big-endian uint32.
  const wpx = buf.readUInt32BE(16)
  const hpx = buf.readUInt32BE(20)
  if (!wpx || !hpx) return null
  let dpiX = 72, dpiY = 72
  for (let off = 8; off + 12 <= buf.length;) {
    const len = buf.readUInt32BE(off)
    const type = buf.subarray(off + 4, off + 8).toString('latin1')
    if (type === 'IDAT' || type === 'IEND') break   // past the metadata chunks
    if (type === 'pHYs' && len === 9 && off + 8 + 9 <= buf.length) {
      // pHYs unit 1 is metres; unit 0 means "aspect ratio only", no real
      // resolution, so it is ignored and the 72 dpi default stands.
      if (buf[off + 8 + 8] === 1) {
        const ppmX = buf.readUInt32BE(off + 8)
        const ppmY = buf.readUInt32BE(off + 12)
        if (ppmX > 0 && ppmY > 0) { dpiX = ppmX * 0.0254; dpiY = ppmY * 0.0254 }
      }
      break
    }
    off += 12 + len
  }
  return { w: wpx * BP_PER_INCH / dpiX, h: hpx * BP_PER_INCH / dpiY }
}

/** JPEG size in bp, by walking segment markers to a start-of-frame. */
export function jpegBoundingBox(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null
  let dpiX = 72, dpiY = 72
  let off = 2
  while (off + 4 <= buf.length) {
    if (buf[off] !== 0xff) { off++; continue }      // resynchronise on fill bytes
    const marker = buf[off + 1]
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { off += 2; continue }
    const len = buf.readUInt16BE(off + 2)
    if (len < 2) return null
    // APP0/JFIF carries the density this file claims.
    if (marker === 0xe0 && buf.subarray(off + 4, off + 9).toString('latin1') === 'JFIF\0') {
      const units = buf[off + 11]
      const xd = buf.readUInt16BE(off + 12)
      const yd = buf.readUInt16BE(off + 14)
      if (xd > 0 && yd > 0) {
        if (units === 1) { dpiX = xd; dpiY = yd }                      // dots per inch
        else if (units === 2) { dpiX = xd * 2.54; dpiY = yd * 2.54 }   // dots per cm
      }
    }
    // SOF0..SOF15 carry the frame dimensions. DHT/JPG/DAC are not frames.
    const isSof = marker >= 0xc0 && marker <= 0xcf
      && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof) {
      const hpx = buf.readUInt16BE(off + 5)
      const wpx = buf.readUInt16BE(off + 7)
      if (!wpx || !hpx) return null
      return { w: wpx * BP_PER_INCH / dpiX, h: hpx * BP_PER_INCH / dpiY }
    }
    if (marker === 0xda) break                       // start of scan: no frame found
    off += 2 + len
  }
  return null
}

/**
 * PDF size in bp, from the first /MediaBox.
 *
 * A real PDF is already in bp and already carries its box, so it is READ rather
 * than stubbed. The stub path above exists because *cairo SVG output* had
 * MediaBoxes LaTeX could not use; that reason does not extend to a PDF an author
 * drew themselves, and overwriting one with a stub would destroy the figure.
 */
export function pdfBoundingBox(buf) {
  if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') return null
  // latin1 keeps byte offsets intact through binary streams.
  const m = buf.toString('latin1').match(/\/MediaBox\s*\[\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s*\]/)
  if (!m) return null
  const w = parseFloat(m[3]) - parseFloat(m[1])
  const h = parseFloat(m[4]) - parseFloat(m[2])
  if (!(w > 0) || !(h > 0)) return null
  return { w, h }
}

/**
 * PDF size in bp from TeX's own `extractbb`, for a PDF whose /MediaBox is not
 * in its plain bytes: PDF 1.5+ may keep page dictionaries in compressed object
 * streams (`/ObjStm`), which the byte scan above cannot read. extractbb parses
 * the file the way LaTeX's driver does. Measured on fine-balance's figures:
 * TeX Live 2021's `extractbb 20210318` (the iMac build host) and 2025's
 * extractbb.lua both size them. Throws, naming the cause, when it cannot.
 */
export function extractbbBoundingBox(path, { execFile = execFileSync } = {}) {
  let out
  try {
    out = execFile('extractbb', ['-O', path], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (e) {
    const said = String(e?.stderr || '').trim().split('\n')[0]
    throw new Error(e?.code === 'ENOENT' ? 'extractbb is not on PATH' : `extractbb failed${said ? `: ${said}` : `: ${e?.message || e}`}`)
  }
  const m = String(out).match(/^%%HiResBoundingBox:\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)/m)
  if (!m) throw new Error('extractbb printed no %%HiResBoundingBox')
  // extractbb prints six decimals of floating-point noise (252.000007 for a
  // 252 bp page); rounded to 1/1000 bp so the integer box is not a point wide.
  const thousandths = value => Math.round(value * 1000) / 1000
  const w = thousandths(parseFloat(m[3]) - parseFloat(m[1]))
  const h = thousandths(parseFloat(m[4]) - parseFloat(m[2]))
  if (!(w > 0) || !(h > 0)) throw new Error(`extractbb gave an empty box (${m.slice(1).join(' ')})`)
  return { w, h }
}

export function figureBoundingBox(path, buf) {
  const ext = path.slice(path.lastIndexOf('.')).toLowerCase()
  if (ext === '.png') return pngBoundingBox(buf)
  if (ext === '.jpg' || ext === '.jpeg') return jpegBoundingBox(buf)
  if (ext === '.pdf') return pdfBoundingBox(buf)
  return null
}

/**
 * Write `.bb` sidecars for PNG, JPEG and real PDF figures.
 *
 * Runs alongside generateStubPdfs, which owns the SVG case. A PDF that sits
 * beside a same-named SVG is skipped: that PDF is the stub the SVG path just
 * wrote, and its `.bb` came with it.
 *
 * NOTE the sidecar name drops the extension, so `foo.png` and `foo.pdf` in one
 * directory both map to `foo.bb`. That ambiguity is inherited from the existing
 * SVG rule rather than introduced here — `\DeclareGraphicsRule` keys on the
 * extension of the include, but the sidecar it reads does not carry one.
 *
 * A source PNG beside an exported PDF of the same figure is an ordinary thing in
 * a paper directory, so this WILL happen to somebody, and the symptom is a build
 * that succeeds with one figure the wrong size — which nobody reads as a bug in
 * the sizing code. So the last writer is named in the build log rather than left
 * to be rediscovered: a comment does not reach the person it happens to.
 */
export function generateRasterBoundingBoxes(buildDir, addLog, { pdfFallback = extractbbBoundingBox } = {}) {
  let count = 0
  const writtenBy = new Map()   // .bb path → the figure that wrote it
  // A figure left unsized fails later as LaTeX's "File <name>.bb not found",
  // which names the sidecar and not why; the reason is known here.
  const unsized = []
  for (const figPath of findFiguresByExtension(buildDir, ['.png', '.jpg', '.jpeg', '.pdf'])) {
    const bbPath = figPath.replace(/\.[^.]+$/, '.bb')
    const isPdf = figPath.toLowerCase().endsWith('.pdf')
    if (isPdf && existsSync(figPath.replace(/\.[^.]+$/, '.svg'))) continue
    let box = null
    let reason = null
    try {
      box = figureBoundingBox(figPath, readFileSync(figPath))
    } catch (e) {
      reason = `could not be read: ${e.message}`
    }
    if (!box && !reason && isPdf) {
      try { box = pdfFallback(figPath) } catch (e) { reason = `no /MediaBox in its plain bytes, and ${e.message}` }
    }
    if (!box) {
      unsized.push(`${relative(buildDir, figPath)} (${reason || 'no size could be read from the file'})`)
      continue
    }
    const previous = writtenBy.get(bbPath)
    if (previous) {
      addLog(`Two figures share the stem "${basename(bbPath, '.bb')}" in ${dirname(bbPath)}: `
        + `${basename(figPath)} overwrites the bounding box from ${basename(previous)}. `
        + `Both are sized from ${basename(figPath)} — rename one if they differ.`)
    }
    writtenBy.set(bbPath, figPath)
    writeFileSync(bbPath, `%%BoundingBox: 0 0 ${Math.ceil(box.w)} ${Math.ceil(box.h)}\n`
      + `%%HiResBoundingBox: 0.0 0.0 ${box.w} ${box.h}\n`)
    count++
  }
  if (count > 0) addLog(`Generated ${count} .bb file(s) for raster/PDF figures`)
  if (unsized.length) addLog(`Could not size ${unsized.length} figure(s); LaTeX will report their .bb as not found: ${unsized.join('; ')}`)
}

/** Give every figure under these directories the size TeX needs in DVI mode.
 * Don't use the dvipdfmx driver: it wants .xbb files and corrupts the DVI. */
export function sizeTexFigures(dirs, addLog) {
  const each = [...new Set(dirs)]
  for (const dir of each) generateStubPdfs(dir, addLog)
  // After the stubs, so a stub's own .bb is on disk and isn't worked out again.
  for (const dir of each) generateRasterBoundingBoxes(dir, addLog)
}

/**
 * Keep the figures a compile placed, laid out as they were in its source, so
 * its pages can be drawn after that source is gone. TeX's recorder lists the
 * `.bb` it read for each one.
 */
export function keepPlacedFigures({ srcDir, compileDir, texBase, keepDir }) {
  rmSync(keepDir, { recursive: true, force: true })
  const root = realpathSync(srcDir)
  const recorder = readFileSync(join(compileDir, `${texBase}.fls`), 'utf8')
  const boxes = new Set([...recorder.matchAll(/^INPUT (.+\.bb)$/gm)].map(match => resolve(compileDir, match[1])))
  let kept = 0
  for (const box of boxes) {
    if (!existsSync(box)) continue
    const stem = realpathSync(box).slice(0, -'.bb'.length)
    const within = relative(root, stem)
    if (within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within)) continue
    // Beside an SVG, a PDF is its stub or a second copy of the same figure, and
    // the page is drawn from the SVG.
    const files = ['.svg', existsSync(`${stem}.svg`) ? null : '.pdf', '.png', '.jpg', '.jpeg']
      .filter(ext => ext && existsSync(stem + ext))
    for (const ext of files) {
      const to = join(keepDir, within + ext)
      mkdirSync(dirname(to), { recursive: true })
      copyFileSync(stem + ext, to)
      kept++
    }
  }
  return kept
}
