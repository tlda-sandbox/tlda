/**
 * A project can switch from LaTeX/PDF (`svg-page`) to Markdown/HTML (`html-page`)
 * or back while its existing tldraw canvas still holds the old page shapes under
 * the same `shape:<doc>-page-<n>` IDs.
 *
 * Updating a colliding `svg-page` record with `props.url` crashes tldraw's schema
 * validator (`ValidationError: At shape(type = svg-page).props.url: Unexpected property`).
 * Stale cross-type page shapes must be removed first — in both writer and read-only
 * sessions — while preserving user annotations and companion page columns.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import type { Editor, TLPageId, TLShapeId } from 'tldraw'
import type { SvgDocument } from '../src/loaders/types'
import { createHtmlShapes, createSlidesShapes, createSvgShapes } from '../src/loaders/createShapes'

type Rec = {
  id: string
  typeName: 'shape'
  type: string
  parentId?: string
  index?: string
  x: number
  y: number
  isLocked?: boolean
  meta?: Record<string, unknown>
  props: Record<string, unknown>
}

function validateShapeRecord(record: Rec) {
  if (record.type === 'svg-page' && 'url' in (record.props || {})) {
    throw new Error('ValidationError: At shape(type = svg-page).props.url: Unexpected property')
  }
  if (record.type === 'html-page' && 'pageIndex' in (record.props || {})) {
    throw new Error('ValidationError: At shape(type = html-page).props.pageIndex: Unexpected property')
  }
}

function makeEditor(initial: Rec[], { readOnly = false } = {}) {
  const byId = new Map<string, Rec>(initial.map(s => [s.id, { ...s, props: { ...s.props } }]))
  const pages = [{ id: 'page:page' as TLPageId, name: 'Page 1' }]
  let ignoreShapeLock = false
  let remoteRemovals = 0

  const editor = {
    getPages: () => pages,
    getCurrentPageId: () => 'page:page' as TLPageId,
    getCurrentPageShapes: () => [...byId.values()].filter(s => (s.parentId || 'page:page') === 'page:page'),
    getPageShapeIds: (pageId: string) => new Set([...byId.values()].filter(s => (s.parentId || 'page:page') === pageId).map(s => s.id)),
    getShape: (id: string) => byId.get(id),
    getViewportPageBounds: () => ({ minY: 0, maxY: 1000 }),
    getHighestIndexForParent: () => 'a1',
    getShapeUtil: () => ({ getDefaultProps: () => ({ w: 800, h: 1000, url: '', source: '' }) }),
    renamePage: (id: string, name: string) => { const p = pages.find(x => x.id === id); if (p) p.name = name },
    createPage: ({ id, name }: { id: TLPageId; name: string }) => { pages.push({ id, name }) },
    deletePage: (id: string) => { const i = pages.findIndex(x => x.id === id); if (i >= 0) pages.splice(i, 1) },
    createShapes: (news: Array<Partial<Rec> & { id: string; type: string }>) => {
      if (readOnly) return
      for (const s of news) {
        const rec: Rec = {
          id: s.id,
          typeName: 'shape',
          type: s.type,
          parentId: s.parentId || 'page:page',
          x: s.x ?? 0,
          y: s.y ?? 0,
          isLocked: s.isLocked,
          meta: s.meta,
          props: { ...(s.props || {}) },
        }
        validateShapeRecord(rec)
        byId.set(rec.id, rec)
      }
    },
    deleteShapes: (ids: string[]) => {
      if (readOnly) return
      for (const id of ids) {
        if (!ignoreShapeLock && byId.get(id)?.isLocked) continue
        byId.delete(id)
      }
    },
    run: (fn: () => void, options?: { ignoreShapeLock?: boolean }) => {
      const previous = ignoreShapeLock
      ignoreShapeLock = options?.ignoreShapeLock ?? previous
      try { fn() } finally { ignoreShapeLock = previous }
    },
    sendToBack: () => {},
    store: {
      allRecords: () => [...byId.values()],
      put: (recs: Rec[]) => {
        for (const rec of recs) {
          validateShapeRecord(rec)
          byId.set(rec.id, { ...rec, typeName: 'shape', props: { ...rec.props } })
        }
      },
      remove: (ids: string[]) => {
        for (const id of ids) byId.delete(id)
      },
      update: (id: string, fn: (s: Rec) => Rec) => {
        const s = byId.get(id)
        if (!s) return
        const next = fn(s)
        validateShapeRecord(next)
        byId.set(id, next)
      },
      mergeRemoteChanges: (fn: () => void) => {
        remoteRemovals++
        fn()
      },
      schema: {
        types: {
          shape: {
            create: (rec: Rec) => {
              validateShapeRecord(rec)
              return { ...rec, typeName: 'shape' as const }
            },
          },
        },
      },
    },
  }
  return { editor: editor as unknown as Editor, byId, getRemoteRemovals: () => remoteRemovals }
}

test('an empty or newly populated parts list reconciles only its numbered pages', () => {
  const column: Rec = {
    id: 'shape:spatial-document-notes', typeName: 'shape', type: 'html-page', parentId: 'page:page',
    x: 90000, y: 0, isLocked: true, props: { w: 800, h: 1447, url: '/docs/paper/notes.html' },
    meta: { spatialWorldDocument: true, materializedDoc: 'paper', materializedFile: 'notes.html' },
  }
  const keep: Rec[] = [
    column,
    { ...column, id: 'shape:paper--parts-page-col-1', meta: { managedKind: 'page-column' } },
    { ...column, id: 'shape:figure', type: 'svg-figure', props: { parentShapeId: column.id } },
    { ...column, id: 'shape:annotation', type: 'math-note', props: { text: 'keep me' } },
  ]
  const { editor, byId } = makeEditor([...keep, { ...column, id: 'shape:paper--parts-page-1', meta: {} }])
  const part = { shapeId: 'shape:paper--parts-page-0', tldrawPageId: 'page:paper--parts-ch-0',
    src: '/docs/paper/section.html', bounds: { x: 0, y: 0, w: 800, h: 1000 } }
  for (const pages of [[], [part], []]) {
    createHtmlShapes(editor, { name: 'paper--parts', pages } as unknown as SvgDocument, { reuseDefaultPage: false })
    assert.equal(byId.has('shape:paper--parts-page-1'), false)
    assert.equal(byId.has(part.shapeId), !!pages.length)
    for (const shape of keep) assert.deepEqual(byId.get(shape.id), shape)
  }
})

test('createHtmlShapes replaces leftover locked svg-page shapes without crashing schema validation', () => {
  const { editor, byId } = makeEditor([
    { id: 'shape:notes-page-0', typeName: 'shape', type: 'svg-page', parentId: 'page:page', x: 0, y: 0, isLocked: true, props: { w: 800, h: 1035, pageIndex: 0 } },
    { id: 'shape:notes-page-1', typeName: 'shape', type: 'svg-page', parentId: 'page:page', x: 0, y: 1100, isLocked: true, props: { w: 800, h: 1035, pageIndex: 1 } },
    { id: 'shape:notes-page-2', typeName: 'shape', type: 'svg-page', parentId: 'page:page', x: 0, y: 2200, isLocked: true, props: { w: 800, h: 1035, pageIndex: 2 } },
    { id: 'shape:user-note-1', typeName: 'shape', type: 'math-note', parentId: 'page:page', x: 850, y: 120, props: { text: 'keep me' } },
  ])

  const doc = {
    name: 'notes',
    pages: [{
      shapeId: 'shape:notes-page-0' as TLShapeId,
      src: '/docs/notes/index.html',
      bounds: { x: 0, y: 0, w: 800, h: 1000 },
      source: { type: 'project-source', file: 'scratch/notes.md' },
    }],
  } as unknown as SvgDocument

  createHtmlShapes(editor, doc)

  const page0 = byId.get('shape:notes-page-0')
  assert.equal(page0?.type, 'html-page')
  assert.equal(page0?.props.url, '/docs/notes/index.html')
  assert.equal(byId.get('shape:notes-page-1'), undefined, 'surplus svg-page-1 removed')
  assert.equal(byId.get('shape:notes-page-2'), undefined, 'surplus svg-page-2 removed')
  assert.equal(byId.get('shape:user-note-1')?.type, 'math-note', 'user annotation preserved')
})

test('createHtmlShapes clears colliding svg-page shapes locally in read-only sessions', () => {
  const { editor, byId, getRemoteRemovals } = makeEditor([
    { id: 'shape:notes-page-0', typeName: 'shape', type: 'svg-page', parentId: 'page:page', x: 0, y: 0, isLocked: true, props: { w: 800, h: 1035, pageIndex: 0 } },
    { id: 'shape:notes-page-1', typeName: 'shape', type: 'svg-page', parentId: 'page:page', x: 0, y: 1100, isLocked: true, props: { w: 800, h: 1035, pageIndex: 1 } },
  ], { readOnly: true })

  const doc = {
    name: 'notes',
    pages: [{
      shapeId: 'shape:notes-page-0' as TLShapeId,
      src: '/docs/notes/index.html',
      bounds: { x: 0, y: 0, w: 800, h: 1000 },
    }],
  } as unknown as SvgDocument

  createHtmlShapes(editor, doc)

  assert.equal(byId.get('shape:notes-page-0')?.type, 'html-page')
  assert.equal(byId.get('shape:notes-page-1'), undefined)
  assert.ok(getRemoteRemovals() >= 1, 'read-only fallback used mergeRemoteChanges')
})

test('createSvgShapes replaces leftover html-page shapes while keeping companion page columns', () => {
  const { editor, byId } = makeEditor([
    { id: 'shape:paper-page-0', typeName: 'shape', type: 'html-page', parentId: 'page:page', x: 0, y: 0, isLocked: true, props: { w: 800, h: 1000, url: '/docs/paper/index.html', source: 'notes.md' } },
    { id: 'shape:paper-page-col-1', typeName: 'shape', type: 'html-page', parentId: 'page:page', x: 900, y: 0, isLocked: true, meta: { managedKind: 'page-column' }, props: { w: 760, h: 1000, url: '/docs/paper/scratch.html' } },
    { id: 'shape:col-2-shadow-abcdef0-p1', typeName: 'shape', type: 'svg-page', parentId: 'page:page', x: 1800, y: 0, isLocked: true, meta: { managedKind: 'page-column' }, props: { w: 800, h: 1035, pageIndex: 0, compareRef: 'abcdef0' } },
  ])

  const doc = {
    name: 'paper',
    pages: [{
      shapeId: 'shape:paper-page-0' as TLShapeId,
      bounds: { x: 0, y: 0, w: 800, h: 1035 },
    }],
  } as unknown as SvgDocument

  createSvgShapes(editor, doc)

  assert.equal(byId.get('shape:paper-page-0')?.type, 'svg-page')
  assert.equal(byId.get('shape:paper-page-0')?.props.pageIndex, 0)
  assert.equal(byId.get('shape:paper-page-col-1')?.type, 'html-page', 'companion page-column preserved')
  assert.equal(byId.get('shape:col-2-shadow-abcdef0-p1')?.props.compareRef, 'abcdef0', 'visible comparison page preserved')
})

test('createSlidesShapes replaces leftover svg-page shapes cleanly', () => {
  const { editor, byId } = makeEditor([
    { id: 'shape:deck-page-0', typeName: 'shape', type: 'svg-page', parentId: 'page:page', x: 0, y: 0, isLocked: true, props: { w: 800, h: 1035, pageIndex: 0 } },
    { id: 'shape:deck-page-1', typeName: 'shape', type: 'svg-page', parentId: 'page:page', x: 0, y: 1100, isLocked: true, props: { w: 800, h: 1035, pageIndex: 1 } },
  ])

  const doc = {
    name: 'deck',
    pages: [{
      shapeId: 'shape:deck-page-0' as TLShapeId,
      src: '/docs/deck/index.html?_tldaDeck=1',
      bounds: { x: 0, y: 0, w: 960, h: 540 },
    }],
  } as unknown as SvgDocument

  createSlidesShapes(editor, doc)

  assert.equal(byId.get('shape:deck-page-0')?.type, 'html-page')
  assert.equal(byId.get('shape:deck-page-0')?.props.url, '/docs/deck/index.html?_tldaDeck=1')
  assert.equal(byId.get('shape:deck-page-1'), undefined)
})
