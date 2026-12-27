/**
 * Format-specific shape creation for editorSetup.
 * Each function checks if shapes already exist (from Yjs sync),
 * creates them if not, and returns the set of page shape IDs.
 */
import { BESIDE_PAPER_ROLE } from './besidePaper'
import type { Editor, TLPageId, TLShape, TLShapeId } from 'tldraw'
import type { SvgDocument } from './types'
import { sameDocumentIgnoringReloadToken } from '../html-page-navigation-helpers'
import { isDeckWritingShape, reconcileDeckWritingShape } from './deckWriting'

function htmlPageSourceProp(source: SvgDocument['pages'][number]['source']) {
  // Page source arrives in two shapes: the typed markdown form
  // `{ type: 'project-source', file }` and the bare quarto-linker form
  // `{ file }` (book-link.mjs: page-info pages carry `source: { file }`,
  // selected on by course-app-build). Both name the project source file;
  // any other typed source is not a file the editor can open.
  if (!source || typeof source.file !== 'string') return ''
  if (source.type != null && source.type !== 'project-source') return ''
  return source.file || ''
}

type HtmlPageShape = {
  id: TLShapeId
  type: 'html-page'
  typeName?: 'shape'
  parentId?: TLPageId
  x: number
  y: number
  isLocked?: boolean
  props: { w: number; h: number; url?: string; source?: string }
  meta?: Record<string, unknown>
} & Record<string, unknown>

function isHtmlPageShape(shape: unknown): shape is HtmlPageShape {
  return typeof shape === 'object' && shape !== null && 'type' in shape && shape.type === 'html-page'
}

type HtmlPageShapePartial = {
  id: TLShapeId
  type: 'html-page'
  parentId?: TLPageId
  x: number
  y: number
  isLocked: boolean
  props: { w: number; h: number; url: string; source?: string }
  meta?: Record<string, unknown>
}

export function createHtmlPageShape(editor: Editor, shape: HtmlPageShapePartial) {
  // tldraw's Editor type is compiled against its built-in shape union, while
  // this app registers html-page via HtmlPageShapeUtil at runtime. Remove this
  // boundary cast if Editor becomes parameterized by app-registered shapes.
  editor.createShapes([shape as unknown as Parameters<Editor['createShapes']>[0][number]])
  if (editor.getShape(shape.id)) return

  // IT DID NOT LAND, SO DRAW IT LOCALLY. In tldraw's read-only mode
  // `createShapes` is a SILENT NO-OP — measured on pic-dev, 2026-08-29: with
  // `getIsReadonly()` true, creating a shape and reading it back in the same
  // tick returns nothing, and nothing is logged. A read-token student therefore
  // opened a freshly linked project and saw an empty canvas, because these page
  // shapes are made by the client on open and no writer had been there yet to
  // make them. One rw visit created them, after which every read worked — which
  // is why it looked intermittent rather than broken.
  //
  // `editor.store.put` is NOT blocked by read-only; only the editor-level API
  // is. The evidence that this is a real write rather than a bypass: the first
  // probe failed with `props.richText: Expected object, got undefined`, a SCHEMA
  // error, so the record is validated exactly the way every other one is.
  //
  // `mergeRemoteChanges` keeps it out of the room. Verified rather than assumed:
  // after doing this the project's `/api/projects/<p>/shapes` was unchanged at
  // three records with no reader-written page, and a read-token PATCH still
  // returned 403.
  //
  // This does not weaken read-only mode and does not touch the writer path: a
  // session that CAN write took the line above and has already returned. It runs
  // only where the editor declined, so it needs no permission check of its own
  // and cannot race the moment read-only is decided.
  // `index` has no default and the record is REJECTED without it — the schema
  // says `At shape(type = html-page).index: Expected string, got undefined`.
  // `createShapes` computes one; going through the store means supplying it, and
  // asking the editor for the next one keeps these pages ordered behind whatever
  // is already on the page instead of stacking them at a fixed key.
  const parentId = shape.parentId ?? editor.getCurrentPageId()
  const util = editor.getShapeUtil(shape.type as never) as unknown as { getDefaultProps: () => object }
  const record = editor.store.schema.types.shape.create({
    ...shape,
    parentId,
    index: editor.getHighestIndexForParent(parentId),
    props: { ...util.getDefaultProps(), ...shape.props },
  } as unknown as Parameters<Editor['store']['schema']['types']['shape']['create']>[0])
  editor.store.mergeRemoteChanges(() => {
    editor.store.put([record as unknown as Parameters<Editor['store']['put']>[0][number]])
  })
}

function putHtmlPageShape(editor: Editor, shape: HtmlPageShape) {
  // Same custom-shape boundary as createHtmlPageShape; this preserves the
  // existing shape record's parent/index/meta fields while updating deck props.
  editor.store.put([shape as unknown as Parameters<Editor['store']['put']>[0][number]])
}

function getAllPageShapesByType(editor: Editor, type: string): Array<{ id: TLShapeId; type: string; meta?: Record<string, unknown> }> {
  if (typeof editor.store?.allRecords === 'function') {
    return Object.values(editor.store.allRecords())
      .filter(record =>
        typeof record === 'object' &&
        record !== null &&
        (record as { typeName?: unknown }).typeName === 'shape' &&
        (record as { type?: unknown }).type === type
      ) as unknown as Array<{ id: TLShapeId; type: string; meta?: Record<string, unknown> }>
  }
  return editor.getCurrentPageShapes()
    .filter(s => (s.type as string) === type) as unknown as Array<{ id: TLShapeId; type: string; meta?: Record<string, unknown> }>
}

function getAllHtmlPageShapes(editor: Editor): HtmlPageShape[] {
  return getAllPageShapesByType(editor, 'html-page') as unknown as HtmlPageShape[]
}

export function removeDocumentPageShapes(editor: Editor, ids: TLShapeId[]) {
  if (ids.length === 0) return
  editor.run(() => editor.deleteShapes(ids), { ignoreShapeLock: true })
  // In read-only mode `deleteShapes` is a silent no-op; mirror `createHtmlPageShape`'s
  // local-only store fallback so a read-only viewer still clears colliding/stale shapes.
  const remaining = ids.filter(id => editor.getShape(id))
  if (remaining.length > 0 && typeof editor.store?.remove === 'function') {
    if (typeof editor.store.mergeRemoteChanges === 'function') {
      editor.store.mergeRemoteChanges(() => editor.store.remove(remaining))
    } else {
      editor.store.remove(remaining)
    }
  }
}

/**
 * Whether a shape is one of this document's numbered pages. Its ID starts with
 * the project's name, so a canvas drawn before a rename has it under a former one.
 */
function isNumberedPage(id: TLShapeId, names: string[]) {
  return names.some(name => id.startsWith(`shape:${name}-page-`) && /^\d+$/.test(id.slice(`shape:${name}-page-`.length)))
}

const fileInDocs = (url: string | undefined) => {
  const file = /\/docs\/[^/]+\/([^?#]+)/.exec(url || '')?.[1]
  return file && decodeURIComponent(file)
}

/** The fields in which a mark names the page it is on. */
const PAGE_FIELDS = ['pageShapeId', 'htmlPageShapeId', 'contentAnchorPage']

function withPagesRenamed(meta: Record<string, unknown>, renamed: Map<unknown, TLShapeId>) {
  const next = { ...meta }
  for (const field of PAGE_FIELDS) if (renamed.has(meta[field])) next[field] = renamed.get(meta[field])
  const anchor = meta.sourceAnchor as { shapeId?: string } | undefined
  if (anchor && renamed.has(anchor.shapeId)) next.sourceAnchor = { ...anchor, shapeId: renamed.get(anchor.shapeId) }
  return next
}

/**
 * Give the pages drawn under a project's former names their current IDs. Each
 * keeps its place and size, so what is written over it stays over the same
 * words, and marks that name the old page name the new one.
 */
function renameFormerPages(editor: Editor, document: SvgDocument): boolean {
  const formerNames = document.formerNames ?? []
  if (formerNames.length === 0) return false
  const former = getAllHtmlPageShapes(editor).filter(shape => isNumberedPage(shape.id, formerNames))
  if (former.length === 0) return false
  const renamed = new Map<unknown, TLShapeId>()
  for (const shape of former) {
    const file = fileInDocs(shape.props.url)
    const page = file && document.pages.find(candidate => candidate.file === file)
    if (!page) continue
    renamed.set(shape.id, page.shapeId)
    if (!editor.getShape(page.shapeId)) {
      createHtmlPageShape(editor, {
        id: page.shapeId, type: 'html-page', parentId: shape.parentId, x: shape.x, y: shape.y, isLocked: true, meta: shape.meta,
        props: { h: shape.props.h, w: Math.max(page.bounds.w, shape.props.w), url: page.src, source: htmlPageSourceProp(page.source) },
      })
    }
  }
  const marks = editor.store.allRecords().filter((record): record is TLShape => {
    if (record.typeName !== 'shape' || renamed.has(record.id)) return false
    if (renamed.has(record.parentId)) return true
    const meta = record.meta as Record<string, unknown>
    return PAGE_FIELDS.some(field => renamed.has(meta[field])) || renamed.has((meta.sourceAnchor as { shapeId?: string } | undefined)?.shapeId)
  }).map(shape => ({
    ...shape, parentId: renamed.get(shape.parentId) ?? shape.parentId, meta: withPagesRenamed(shape.meta, renamed),
  }) as TLShape)
  const putMarks = () => editor.store.put(marks)
  if (marks.length > 0) {
    // A reader who can't write gets the change in this tab only, as with the pages.
    if (editor.getIsReadonly()) editor.store.mergeRemoteChanges(putMarks)
    else editor.run(putMarks, { history: 'ignore' })
  }
  removeDocumentPageShapes(editor, former.map(shape => shape.id))
  return true
}

function sendDocumentPagesToBack(editor: Editor) {
  const ids = editor.getCurrentPageShapes()
    .filter(s =>
      (s.type as string) === 'svg-page' ||
      (s.type as string) === 'html-page' ||
      (s.type as string) === 'zoomable-image' ||
      s.type === 'image')
    .map(s => s.id)
  // Pages stay locked against user moves, but that lock also makes tldraw
  // discard sendToBack's index update. A transparent page iframe then captures
  // clicks on annotations visible underneath it. Only bypass the lock while
  // restoring the existing document-below-annotations ordering.
  if (ids.length > 0) editor.run(() => editor.sendToBack(ids), { ignoreShapeLock: true })
}

/**
 * Create SVG page shapes (custom svg-page type with inline rendering).
 * Also handles diff documents (SVG + old page overlay).
 */
export function createSvgShapes(editor: Editor, document: SvgDocument): boolean {
  // Remove stale svg-page shapes not in the current document layout, plus any
  // owned html-page shapes left behind if this project previously rendered as
  // HTML/Markdown (excluding companion page columns and deck writing views).
  const expectedIds = new Set(document.pages.map(p => p.shapeId))
  const ownedPrefix = `shape:${document.name}-page-`
  const staleSvgIds = editor.getCurrentPageShapes()
    .filter(s => (s.type as string) === 'svg-page' && !expectedIds.has(s.id) && s.meta?.managedKind !== 'page-column')
    .map(s => s.id)
  const staleCrossTypeIds = getAllHtmlPageShapes(editor)
    .filter(s =>
      (String(s.id).startsWith(ownedPrefix) || expectedIds.has(s.id)) &&
      s.meta?.managedKind !== 'page-column' &&
      !isDeckWritingShape(s)
    )
    .map(s => s.id)
  const collidingWrongTypeIds = document.pages
    .map(p => editor.getShape(p.shapeId))
    .filter((s): s is NonNullable<typeof s> => !!s && (s.type as string) !== 'svg-page')
    .map(s => s.id)
  const staleIds = [...new Set([...staleSvgIds, ...staleCrossTypeIds, ...collidingWrongTypeIds])]
  if (staleIds.length > 0) {
    // Page shapes are created locked, and `deleteShapes` silently drops locked
    // ids (`Editor._getUnlockedShapeIds`), so this sweep removed nothing: a
    // document that lost pages kept every surplus frame forever, and they
    // render blank because their page assets 404. Same lock interaction as
    // `sendDocumentPagesToBack` above, and the same narrow bypass. Measured on
    // a 34-page document holding 88 page shapes, 54 of them past the end.
    removeDocumentPageShapes(editor, staleIds)
  }

  // Find which pages are missing (snapshot may have partial set)
  const missingPages = document.pages.filter((page) => !editor.getShape(page.shapeId))
  if (missingPages.length > 0) {
    editor.createShapes(
      missingPages.map((page) => {
        const i = document.pages.indexOf(page)
        return {
          id: page.shapeId,
          type: 'svg-page' as any,
          x: page.bounds.x,
          y: page.bounds.y,
          isLocked: true,
          opacity: 1,
          props: {
            w: page.bounds.w,
            h: page.bounds.h,
            pageIndex: i,
          },
        }
      })
    )
  }

  document.pages.forEach((page, i) => {
    const shape = editor.getShape(page.shapeId)
    if (!shape || (shape.type as string) !== 'svg-page') return
    const placed = shape as unknown as {
      id: typeof page.shapeId
      x: number
      y: number
      props: { w: number; h: number; pageIndex: number }
    }
    if (
      placed.x === page.bounds.x &&
      placed.y === page.bounds.y &&
      placed.props?.w === page.bounds.w &&
      placed.props?.h === page.bounds.h &&
      placed.props?.pageIndex === i
    ) {
      return
    }
    editor.store.update(placed.id, (s) => {
      const next = {
        ...s,
        x: page.bounds.x,
        y: page.bounds.y,
        props: { ...s.props, w: page.bounds.w, h: page.bounds.h, pageIndex: i },
      }
      return next as typeof s
    })
  })

  // Pages must always render below annotation shapes — send to back every time
  // so notes/highlights placed after initial load stay on top.
  sendDocumentPagesToBack(editor)

  return missingPages.length === 0
}

/**
 * The TLDraw pages this document left behind, which nothing else deletes.
 *
 * A document's page ids used to be positional (`-ch-3`) and are now keyed by
 * the chapter a doc belongs to (`-map-…`), so a chapter keeps its page when the
 * book's chapter list is reordered. The stale-shape sweep empties the pages the
 * old ids held; without this the document would keep a second, empty copy of
 * its whole page list.
 *
 * Three things it must never do, which is why it is a function with its own
 * tests rather than a filter inline:
 *
 * - take a page holding ANYTHING. An annotated page keeps its annotations and
 *   stays, even though its document has moved off it;
 * - take a page belonging to another document, or to the user;
 * - take the default page as a general rule. A map-keyed document claims no
 *   positional page, so `page:page` is genuinely left behind when a book
 *   migrates — but for every other document it is the page they are working on.
 */
export function orphanedDocumentPageIds({ documentName, pageIds, livePageIds, isEmpty }: {
  documentName: string
  pageIds: string[]
  livePageIds: Set<string>
  isEmpty: (pageId: string) => boolean
}): string[] {
  const mapKeyed = [...livePageIds].some(id => id.startsWith(`page:${documentName}-map-`))
  const prefixes = [`page:${documentName}-ch-`, `page:${documentName}-map-`]
  const orphans = pageIds.filter(pageId =>
    !livePageIds.has(pageId) &&
    (prefixes.some(prefix => pageId.startsWith(prefix)) || (mapKeyed && pageId === 'page:page')) &&
    isEmpty(pageId)
  )
  // tldraw requires a document to keep one page; deletePage refuses the last
  // one, so never offer it the whole list.
  return orphans.length < pageIds.length ? orphans : []
}

/**
 * Create HTML page shapes with multipage TLDraw layout.
 * Each chapter gets its own TLDraw page. A parts list can be empty even
 * while a reader has other documents open on this canvas.
 */
export function createHtmlShapes(
  editor: Editor,
  document: SvgDocument,
  { reuseDefaultPage = true }: { reuseDefaultPage?: boolean } = {},
): boolean {
  const expectedIds = new Set(document.pages.map(page => page.shapeId))
  let changed = false

  // Collect unique tldrawPageIds in order
  const seenPages = new Set<string>()
  const pageIds: string[] = []
  for (const page of document.pages) {
    const pid = page.tldrawPageId
    if (pid && !seenPages.has(pid)) {
      seenPages.add(pid)
      pageIds.push(pid)
    }
  }

  // Create TLDraw pages (reuse default page for first chapter)
  const defaultPageId = editor.getPages()[0]?.id || editor.getCurrentPageId()
  const pageIdMap = new Map<string, TLPageId>()

  for (let pi = 0; pi < pageIds.length; pi++) {
    const tlPageId = pageIds[pi]
    if (pi === 0 && reuseDefaultPage) {
      const firstPage = document.pages.find(p => p.tldrawPageId === tlPageId)
      if (firstPage?.tldrawPageName) {
        editor.renamePage(defaultPageId, firstPage.tldrawPageName)
      }
      pageIdMap.set(tlPageId, defaultPageId)
    } else {
      const newPageId = tlPageId as TLPageId
      const pageName = document.pages.find(p => p.tldrawPageId === tlPageId)?.tldrawPageName || `Chapter ${pi + 1}`
      if (!editor.getPages().some(page => page.id === newPageId)) {
        editor.createPage({ id: newPageId, name: pageName })
        changed = true
      }
      pageIdMap.set(tlPageId, newPageId)
    }
  }

  // Both the old single-page layout and the current loader number this
  // document's pages. Other columns, figures and notes have their own IDs.
  if (renameFormerPages(editor, document)) changed = true
  const numberedPage = (id: TLShapeId) => isNumberedPage(id, [document.name, ...(document.formerNames ?? [])])
  const staleHtmlShapes = getAllHtmlPageShapes(editor)
    .filter(shape => numberedPage(shape.id) && !expectedIds.has(shape.id))
  // If this project previously rendered as LaTeX/PDF (`svg-page`), remove those
  // owned `svg-page` shapes before reconciling `html-page` shapes — otherwise
  // colliding IDs like `shape:<doc>-page-0` get updated with `props.url` on an
  // `svg-page` record and crash tldraw's schema validator.
  const staleSvgShapes = getAllPageShapesByType(editor, 'svg-page')
    .filter(shape => numberedPage(shape.id) || expectedIds.has(shape.id))
  const stalePageShapeIds = [...new Set([
    ...staleHtmlShapes.map(shape => shape.id),
    ...staleSvgShapes.map(shape => shape.id),
  ])]
  if (stalePageShapeIds.length > 0) {
    // Page shapes are created locked, and `deleteShapes` silently drops locked
    // ids, so a page this document no longer has kept its frame -- an iframe
    // that never loads, "Loading..." -- and the sub-page holding it was never
    // empty enough for the orphan sweep below to remove. Same bypass as
    // `createSvgShapes`. Measured 2026-11-14 on homework-07: a tab restored
    // onto `Proposal: Homework 7 passages` showed only "Loading...".
    removeDocumentPageShapes(editor, stalePageShapeIds)
    changed = true
  }

  // Create or update shapes on their respective pages.
  for (const page of document.pages) {
    const targetPageId = page.tldrawPageId ? pageIdMap.get(page.tldrawPageId) : defaultPageId
    const rawExisting: unknown = editor.getShape(page.shapeId)
    if (rawExisting && !isHtmlPageShape(rawExisting)) {
      removeDocumentPageShapes(editor, [page.shapeId])
      changed = true
    }
    const existing = isHtmlPageShape(rawExisting) ? rawExisting : undefined
    const source = htmlPageSourceProp(page.source)
    if (!existing) {
      createHtmlPageShape(editor, {
        id: page.shapeId,
        type: 'html-page',
        parentId: targetPageId,
        x: page.bounds.x,
        y: page.bounds.y,
        isLocked: true,
        ...(page.meta ? { meta: page.meta } : {}),
        props: {
          w: page.bounds.w,
          h: page.bounds.h,
          url: page.src,
          source,
        },
      })
      changed = true
      continue
    }
    const isSingleSlide = page.src.includes('_tldaH=')
    const isBookDeck = page.src.includes('_tldaDeck=1')
    const viewport = existing.parentId === editor.getCurrentPageId()
      ? editor.getViewportPageBounds()
      : null
    const w = isSingleSlide
      ? page.bounds.w
      : Math.max(page.bounds.w, existing.props.w)
    // A section of the paper's Lean is placed and sized by its column
    // (besidePaperRestack.ts): by its real height, at this viewer's offset. A
    // rebuild leaves it where it is; resetting it to the unoffset layout
    // moved the whole column away and back on every build.
    const column = page.tldaRole === BESIDE_PAPER_ROLE
    const x = column ? existing.x : page.bounds.x
    const y = column ? existing.y : page.bounds.y
    const h = column
      ? existing.props.h
      : isSingleSlide
      ? page.bounds.h
      : isBookDeck
        ? Math.max(page.bounds.h, existing.props.h)
        : viewport && existing.y + existing.props.h < viewport.minY
          ? Math.max(existing.props.h, viewport.maxY - existing.y + 1)
          : existing.props.h
    if (
      existing.parentId === targetPageId &&
      existing.x === x &&
      existing.y === y &&
      existing.isLocked === true &&
      existing.props?.w === w &&
      existing.props?.h === h &&
      existing.props?.url === page.src &&
      (existing.props?.source || '') === source
    ) continue
    putHtmlPageShape(editor, {
      ...existing,
      parentId: targetPageId,
      x,
      y,
      isLocked: true,
      meta: page.meta ? { ...(existing.meta || {}), ...page.meta } : existing.meta,
      props: {
        ...existing.props,
        w,
        h,
        url: page.src,
        source,
      },
    })
    changed = true
  }

  const orphanPages = orphanedDocumentPageIds({
    documentName: document.name,
    pageIds: editor.getPages().map(page => String(page.id)),
    livePageIds: new Set([...pageIdMap.values()].map(String)),
    isEmpty: pageId => editor.getPageShapeIds(pageId as TLPageId).size === 0,
  })
  if (orphanPages.length > 0) {
    for (const pageId of orphanPages) editor.deletePage(pageId as TLPageId)
    changed = true
  }

  sendDocumentPagesToBack(editor)

  return !changed
}

/**
 * Create slides shapes (reveal.js decks).
 * All slides on a single TLDraw page, laid out horizontally.
 * Each slide is an html-page shape with a URL containing _tldaH/_tldaV params.
 * Camera navigation moves between slides; RevealJS handles fragment stepping.
 */
export function createSlidesShapes(editor: Editor, document: SvgDocument): boolean {
  const existingShapes: unknown[] = editor.getCurrentPageShapes()
  const expectedIds = new Set(document.pages.map(p => p.shapeId))
  const ownedPrefix = `shape:${document.name}-page-`
  const staleSlidePages: HtmlPageShape[] = []
  for (const shape of existingShapes) {
    if (!isHtmlPageShape(shape) || expectedIds.has(shape.id)) continue
    if (isDeckWritingShape(shape)) continue
    if (shape.meta?.managedKind === 'page-column') continue
    const url = shape.props.url || ''
    if (url.includes('_tldaH=') || url.includes('_tldaDeck=1') || String(shape.id).startsWith(ownedPrefix)) {
      staleSlidePages.push(shape)
    }
  }
  const staleSvgIds = getAllPageShapesByType(editor, 'svg-page')
    .filter(shape => String(shape.id).startsWith(ownedPrefix) || expectedIds.has(shape.id))
    .map(shape => shape.id)
  if (staleSlidePages.length > 0) {
    editor.store.remove(staleSlidePages.map(s => s.id))
  }
  if (staleSvgIds.length > 0) {
    removeDocumentPageShapes(editor, staleSvgIds)
  }

  let changed = staleSlidePages.length > 0 || staleSvgIds.length > 0
  for (const page of document.pages) {
    const rawShape: unknown = editor.getShape(page.shapeId)
    if (rawShape && !isHtmlPageShape(rawShape)) {
      removeDocumentPageShapes(editor, [page.shapeId])
      changed = true
    }
    const shape = isHtmlPageShape(rawShape) ? rawShape : undefined
    if (!shape) {
      const deckShape = {
        id: page.shapeId,
        type: 'html-page' as const,
        x: page.bounds.x,
        y: page.bounds.y,
        isLocked: true,
        ...(page.meta ? { meta: page.meta } : {}),
        props: {
          w: page.bounds.w,
          h: page.bounds.h,
          url: page.src,
          source: htmlPageSourceProp(page.source),
        },
      } satisfies HtmlPageShapePartial
      createHtmlPageShape(editor, deckShape)
      changed = true
      continue
    }
    if (!isHtmlPageShape(shape)) continue
    // The served URL carries the last reload's token while page.src is
    // canonical. The token is the reloader's nonce, not a document address,
    // so a URL that names the same document apart from it is kept: rewriting
    // it here would navigate the frame to a URL reloadHtmlPages supersedes
    // immediately after. Any other URL change still rewrites.
    const keepUrl = sameDocumentIgnoringReloadToken(shape.props?.url || '', page.src)
    if (
      shape.x === page.bounds.x &&
      shape.y === page.bounds.y &&
      shape.props?.w === page.bounds.w &&
      shape.props?.h === page.bounds.h &&
      shape.props?.source === htmlPageSourceProp(page.source) &&
      (shape.props?.url === page.src || keepUrl)
    ) continue
    putHtmlPageShape(editor, {
      ...shape,
      x: page.bounds.x,
      y: page.bounds.y,
      isLocked: true,
      ...(page.meta ? { meta: { ...shape.meta, ...page.meta } } : {}),
      props: {
        ...shape.props,
        w: page.bounds.w,
        h: page.bounds.h,
        url: keepUrl ? shape.props.url : page.src,
        source: htmlPageSourceProp(page.source),
      },
    })
    changed = true
  }

  reconcileDeckWritingShape(editor, document)

  if (!changed) {
    sendDocumentPagesToBack(editor)
    return true
  }
  sendDocumentPagesToBack(editor)
  return false
}

/**
 * Create zoomable image page shapes (PNG format).
 * Uses ZoomableImageShape — a chromeless mini-editor with independent
 * pan/zoom so the user can pinch-zoom into screenshots without moving
 * the outer canvas.
 */
export function createImageShapes(editor: Editor, document: SvgDocument): boolean {
  // Check for existing zoomable-image shapes (from sync snapshot)
  const hasPages = editor.getCurrentPageShapes().some(
    s => (s.type as string) === 'zoomable-image' || s.type === 'image'
  )
  if (hasPages) {
    sendDocumentPagesToBack(editor)
    return true
  }

  editor.createShapes(
    document.pages.map(
      (page) => ({
        id: page.shapeId,
        type: 'zoomable-image' as any,
        x: page.bounds.x,
        y: page.bounds.y,
        isLocked: true,
        opacity: 1,
        props: {
          w: page.bounds.w,
          h: page.bounds.h,
          src: page.src,
          imageW: page.width,
          imageH: page.height,
        },
      })
    )
  )
  sendDocumentPagesToBack(editor)

  return false
}
