import { PDFArray, PDFDocument, PDFName, PDFObjectCopier, PDFString } from 'pdf-lib'

const name = PDFName.of
const get = (dict, key) => dict?.lookup(name(key))

// hyperref writes a PDF name tree. A destination can be an array or a
// dictionary containing that same array under D.
function* namedDestinations(doc, tree = get(get(doc.catalog, 'Names'), 'Dests')) {
  const kids = get(tree, 'Kids')
  for (let i = 0; i < (kids?.size() ?? 0); i++) yield* namedDestinations(doc, kids.lookup(i))
  const entries = get(tree, 'Names')
  for (let i = 0; i < (entries?.size() ?? 0); i += 2) {
    const key = entries.lookup(i).decodeText()
    const entry = entries.lookup(i + 1)
    yield [key, entry instanceof PDFArray ? entry : get(entry, 'D')]
  }
}

// The same target-qualified destinations drive the PDF download and the
// on-canvas references. Publish only positions a rendered SVG links to.
export async function paperPdfLinks(bytes, targets, wanted) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false })
  const pages = doc.getPages()
  const count = targets.reduce((n, t) => n + t.pages, 0)
  if (pages.length !== count) throw new Error(`Paper snapshot: the joined PDF has ${pages.length} pages, expected ${count} for ${targets.map(t => t.texBase).join(' + ')}; nothing staged`)
  const numbers = new Map(pages.map((p, i) => [p.ref, i + 1]))
  const links = new Map()
  for (const [key, dest] of namedDestinations(doc)) {
    const target = wanted.get(key)
    if (!target) continue
    const page = numbers.get(dest.get(0))
    if (!page || page <= target.offset || page > target.offset + target.pages || links.has(key)) {
      throw new Error(`Paper snapshot: ${key} has an invalid or duplicate PDF destination on page ${page}; nothing staged`)
    }
    const { y, height } = pages[page - 1].getCropBox()
    const kind = dest.lookup(1)
    const yIndex = kind === name('XYZ') ? 3 : kind === name('FitH') || kind === name('FitBH') ? 2 : null
    const pdfY = yIndex === null ? undefined : dest.lookup(yIndex)?.asNumber?.()
    const top = Number.isFinite(pdfY) ? (y + height - pdfY) / height : 0
    links.set(key, { page, top })
  }
  for (const key of wanted.keys()) {
    if (!links.has(key)) throw new Error(`Paper snapshot: the joined PDF has no named destination for ${key}; nothing staged`)
  }
  return links
}

// Join a pair of hyperref PDFs. Each file has its own destination namespace.
export async function joinPaperPdfs(parts) {
  if (parts.length !== 2 || parts[0].target === parts[1].target) throw new Error('Expected two different PDF targets')
  const out = await PDFDocument.create({ updateMetadata: false })
  const ctx = out.context
  const targets = new Map(parts.map(({ target }) => [target + '.pdf', target]))
  const destinations = new Map()
  const actions = new Map()
  const outline = ctx.obj({ Type: 'Outlines' })
  const root = ctx.register(outline)
  let last, count = 0
  for (const { target, bytes } of parts) {
    const src = await PDFDocument.load(bytes, { updateMetadata: false })
    const pages = await out.copyPages(src, src.getPageIndices())
    const refs = new Map(src.getPages().map((p, i) => [p.ref, pages[i].ref]))
    for (const [id, dest] of namedDestinations(src)) {
      const key = target + ':' + id
      const ref = refs.get(dest.get(0))
      if (!ref || destinations.has(key)) throw new Error('Invalid PDF destination ' + key)
      const copy = dest.clone(ctx)
      copy.set(0, ref)
      destinations.set(key, copy)
    }
    for (const page of pages) {
      out.addPage(page)
      const annots = page.node.Annots()
      for (let i = 0; i < (annots?.size() ?? 0); i++) {
        const a = get(annots.lookup(i), 'A')
        if (a) actions.set(a, target)
      }
    }
    // Keep the full hierarchy and splice only the top-level sibling lists.
    const sourceTree = get(src.catalog, 'Outlines')
    if (!sourceTree) continue
    const tree = PDFObjectCopier.for(src.context, ctx).copy(sourceTree)
    function visit(ref, top) {
      let tail
      while (ref) {
        tail = ref
        const item = ctx.lookup(ref)
        const a = get(item, 'A')
        if (a) actions.set(a, target)
        if (top) item.set(name('Parent'), root)
        visit(item.get(name('First')), false)
        ref = item.get(name('Next'))
      }
      return tail
    }
    const first = tree.get(name('First'))
    if (!first) continue
    // A one-entry outline can have /Last 0 0 R. The sibling chain we
    // already visit identifies the actual last entry for the splice.
    const tail = visit(first, true)
    if (last) {
      ctx.lookup(last).set(name('Next'), first)
      ctx.lookup(first).set(name('Prev'), last)
    } else outline.set(name('First'), first)
    last = tail
    count += get(tree, 'Count')?.asNumber() ?? 0
  }
  for (const [a, target] of actions) {
    const kind = get(a, 'S')
    const remote = kind === name('GoToR')
    if (!remote && kind !== name('GoTo')) continue
    const owner = remote ? targets.get(get(a, 'F').decodeText()) : target
    if (!owner) continue
    const key = owner + ':' + get(a, 'D').decodeText()
    if (!destinations.has(key)) throw new Error('Missing PDF destination ' + key)
    a.set(name('S'), name('GoTo'))
    a.set(name('D'), PDFString.of(key))
    a.delete(name('F'))
    a.delete(name('NewWindow'))
  }
  const names = [...destinations.keys()].sort().flatMap(k => [PDFString.of(k), destinations.get(k)])
  out.catalog.set(name('Names'), ctx.obj({ Dests: { Names: names } }))
  if (last) {
    outline.set(name('Last'), last)
    outline.set(name('Count'), ctx.obj(count))
    out.catalog.set(name('Outlines'), root)
  }
  return out.save()
}
