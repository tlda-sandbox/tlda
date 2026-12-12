import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'
import { createMeasuredGeometryWriter } from '../src/measuredGeometryWrite.ts'

// Who writes a page's measured size in the app: the production function over a
// store that records each write as shared or this reader's own.
const hostSource = readFileSync(new URL('../src/shapes/appReaderHost.tsx', import.meta.url), 'utf8')
const hostAst = ts.createSourceFile('appReaderHost.tsx', hostSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const declaration = hostAst.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'appSetMeasuredSize')
assert.ok(declaration, 'production function appSetMeasuredSize exists')
const compiled = ts.transpileModule(declaration.getText(hostAst), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText

class Box {
  constructor(x, y, w, h) { Object.assign(this, { x, y, w, h }) }
}

function page({ permission = 'allowed', surface = 'app', url = '/page.html' } = {}) {
  const effects = []
  let shape = { id: 'shape:page', type: 'html-page', x: 0, y: 0, props: { w: 800, h: 1000, url } }
  let merging = false
  let known = permission !== 'unknown', may = permission === 'allowed'
  const editor = {
    store: {
      get: () => shape,
      update: (_id, update) => { shape = update(shape); effects.push(`${merging ? 'own view' : 'shared'} ${shape.props.w}x${shape.props.h}`) },
      mergeRemoteChanges: write => { merging = true; try { write() } finally { merging = false } },
    },
    getCurrentPageShapes: () => [shape],
    setCameraOptions: options => effects.push(`camera reach ${options.constraints.bounds.w}x${options.constraints.bounds.h}`),
    getCamera: () => ({ x: 0, y: 0, z: 1 }),
    setCamera() {},
  }
  const deps = {
    Box,
    isHtmlPageShapeRecord: value => !!value && value.type === 'html-page',
    htmlPageBoundsOnCurrentPage: (_editor, _id, w, h) => new Box(0, 0, w, h),
    isPresentPermissionKnown: () => known, canPresent: () => may,
    isClassroomSurface: () => surface === 'classroom',
    isClassroomDocumentWorkspace: () => surface === 'classroom workspace',
    PAGES_FROM: surface === 'files' ? 'files' : 'docs',
  }
  const setMeasuredSize = new Function(...Object.keys(deps), `${compiled}\nreturn appSetMeasuredSize`)(...Object.values(deps))
  const writer = createMeasuredGeometryWriter()
  return {
    effects,
    measure: (kind, size = { w: 840, h: 1400 }) => { effects.length = 0; setMeasuredSize({ editor, shapeId: shape.id }, writer, size, kind); return [...effects] },
    resolve: allowed => { known = true; may = allowed; effects.length = 0; writer.resolve({ permissionKnown: true, mayWrite: allowed }); return [...effects] },
    otherReport: size => { shape = { ...shape, props: { ...shape.props, ...size } } },
  }
}

test('an operator writes the shared record, and a page\'s size moves the camera\'s reach', () => {
  assert.deepEqual(page().measure('page'), ['shared 840x1400', 'camera reach 840x1400'])
  assert.deepEqual(page({ url: '/deck.html?_tldaH=1' }).measure('slide'), ['shared 840x1400', 'camera reach 840x1400'])
  assert.deepEqual(page().measure('deck'), ['shared 840x1400'], 'a deck strip does not set the camera\'s reach')
})

test('a reader who may not write gets a deck\'s strip in their own view, and a page\'s only on the classroom surface', () => {
  assert.deepEqual(page({ permission: 'denied' }).measure('deck'), ['own view 840x1400'])
  assert.deepEqual(page({ permission: 'denied' }).measure('page'), ['camera reach 840x1400'], 'no size is written; the reach still follows the measurement')
  assert.deepEqual(page({ permission: 'denied', surface: 'classroom' }).measure('page'), ['own view 840x1400', 'camera reach 840x1400'])
})

test('while permission is unknown the measurement waits, and is written by whichever way it resolves', () => {
  const allowed = page({ permission: 'unknown' })
  assert.deepEqual(allowed.measure('page'), ['camera reach 840x1400'])
  assert.deepEqual(allowed.resolve(true), ['shared 840x1400'])

  const denied = page({ permission: 'unknown', surface: 'classroom' })
  assert.deepEqual(denied.measure('page'), ['camera reach 840x1400'])
  assert.deepEqual(denied.resolve(false), ['own view 840x1400', 'camera reach 840x1400'])

  const deck = page({ permission: 'unknown' })
  assert.deepEqual(deck.measure('deck'), [])
  assert.deepEqual(deck.resolve(false), ['own view 840x1400'])
})

test('a page\'s waiting write is dropped if another report already brought the record there; a deck\'s is not', () => {
  const prose = page({ permission: 'unknown' })
  prose.measure('page')
  prose.otherReport({ w: 842, h: 1398 })
  assert.deepEqual(prose.resolve(true), [])

  const deck = page({ permission: 'unknown' })
  deck.measure('deck')
  deck.otherReport({ w: 842, h: 1398 })
  assert.deepEqual(deck.resolve(true), ['shared 840x1400'])
})

test('a view that never learns its permission applies the measurement itself at once', () => {
  for (const surface of ['classroom workspace', 'files']) {
    assert.deepEqual(page({ permission: 'unknown', surface }).measure('page'), ['own view 840x1400', 'camera reach 840x1400'], surface)
    assert.deepEqual(page({ permission: 'unknown', surface }).measure('deck'), ['own view 840x1400'], surface)
  }
})
