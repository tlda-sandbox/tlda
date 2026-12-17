import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

// DVI and print must agree on both the figure geometry and the exact bytes of
// a generated placeholder. Even a tiny author-supplied PDF takes precedence.
export function* svgFigures(dir) {
  for (const svgPath of findFiguresByExtension(dir, ['.svg'])) {
    const pdfPath = svgPath.replace(/\.svg$/i, '.pdf')
    // Parse SVG dimensions
    const head = readFileSync(svgPath, 'utf8').slice(0, 500)
    let w, h
    const vbMatch = head.match(/viewBox=['"]([^'"]+)['"]/)
    if (vbMatch) {
      const parts = vbMatch[1].split(/\s+/).map(Number)
      w = parts[2]; h = parts[3]
    } else {
      const wm = head.match(/width=['"]([.\d]+)/)
      const hm = head.match(/height=['"]([.\d]+)/)
      if (wm && hm) { w = parseFloat(wm[1]); h = parseFloat(hm[1]) }
    }
    if (!(w > 0 && h > 0 && Number.isFinite(w) && Number.isFinite(h))) continue
    // Write minimal PDF with correct xref byte offsets so pdflatex can read the MediaBox.
    // Hardcoded offsets break when w/h vary in length — compute them dynamically.
    const obj1 = '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n'
    const obj2 = '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n'
    const obj3 = `3 0 obj<</Type/Page/MediaBox[0 0 ${w} ${h}]/Parent 2 0 R>>endobj\n`
    const hdr = '%PDF-1.0\n'
    const off1 = hdr.length
    const off2 = off1 + obj1.length
    const off3 = off2 + obj2.length
    const xrefOffset = off3 + obj3.length
    const pad = (n) => String(n).padStart(10, '0')
    const pdf = hdr + obj1 + obj2 + obj3 +
      `xref\n0 4\n0000000000 65535 f \n${pad(off1)} 00000 n \n${pad(off2)} 00000 n \n${pad(off3)} 00000 n \n` +
      `trailer<</Size 4/Root 1 0 R>>\nstartxref\n${xrefOffset}\n%%EOF`
    yield { svgPath, pdfPath, w, h, pdf, real: isRealPdf(pdfPath, pdf) }
  }
}

// A PDF at the stub's path that is not the stub itself. The stub pass runs over
// texDir and then srcDir, which contains it, so the second pass meets the
// first pass's stubs; those are rewritten, not counted as kept.
function isRealPdf(pdfPath, stub) {
  let size
  try { size = statSync(pdfPath).size } catch (e) {
    if (e.code === 'ENOENT') return false
    throw e
  }
  return size !== stub.length || readFileSync(pdfPath, 'latin1') !== stub
}

/** Recursively find figures with any of `exts` (skipping node_modules, hidden dirs). */
export function findFiguresByExtension(dir, exts) {
  const results = []
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        results.push(...findFiguresByExtension(full, exts))
      } else if (exts.some(e => entry.name.toLowerCase().endsWith(e))) {
        results.push(full)
      }
    }
  } catch (e) {
    // Discovery is advisory: a directory we cannot read yields no sidecars, and
    // LaTeX then reports the figure it could not size. Throwing here would fail
    // the whole build over one unreadable subdirectory, which is worse than the
    // error the author already gets. Pre-existing behaviour, kept deliberately.
    console.warn(`[build] figure discovery I/O error in ${dir}: ${e.message}`)
  }
  return results
}
