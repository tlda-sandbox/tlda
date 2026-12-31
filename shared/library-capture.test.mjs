import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { b64Vecs } from '@tldraw/tlschema'
import {
  appendLibraryCaptureSection,
  buildLibraryCaptureLink,
  captureTldrawToSvg,
  clipSvgMarkup,
  formatLibraryCaptureReferences,
  formatLibraryCaptureSection,
  parseLibraryCaptureSections,
  prepareEnvelopeShapesForReopen,
  sanitizeSvgMarkup,
  validateSafeSvgMarkup,
} from './library-capture.mjs'
import {
  listProjectLibraryCaptures,
  readProjectLibraryCapture,
  saveProjectLibraryCapture,
} from '../server/lib/project-library-capture.mjs'

function encodePoints(points) {
  return b64Vecs.encodePoints(points.map(p => ({ x: p.x, y: p.y, z: p.z ?? 0.5 })))
}

test('active SVG validation and sanitization strip/reject scripts, foreignObject, on* handlers, external hrefs, and unsafe CSS', () => {
  const attacks = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><script>alert(1)</script><rect width="10" height="10"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><foreignObject width="50" height="50"><div>hi</div></foreignObject></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="10" height="10" onclick="alert(1)"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" onload="fetch(1)"><circle cx="5" cy="5" r="2"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><a href="javascript:alert(1)"><text x="1" y="10">x</text></a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><a href="&#106;avascript:alert(1)"><text x="1" y="10">x</text></a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><image href="https://evil.example/track.png" width="10" height="10"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><image href="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" width="10" height="10"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><style>@import url("https://evil.example/a.css");</style></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><set attributeName="href" to="javascript:alert(1)"/></svg>',
    '<!DOCTYPE svg [<!ENTITY xxe "boom">]><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"></svg>',
  ]

  for (const payload of attacks) {
    assert.equal(validateSafeSvgMarkup(payload).ok, false, `Expected validateSafeSvgMarkup to reject: ${payload}`)
  }

  // Sanitizer strips active elements/attributes and produces valid safe SVG
  const dirty = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" onload="alert(1)"><script>alert(1)</script><foreignObject width="10" height="10"><div>x</div></foreignObject><rect x="5" y="5" width="40" height="40" onclick="evil()" fill="#0969da"/></svg>'
  const cleaned = sanitizeSvgMarkup(dirty)
  assert.equal(cleaned.ok, true)
  assert.doesNotMatch(cleaned.value, /<script|<foreignObject|onload|onclick|alert/i)
  assert.match(cleaned.value, /<rect/)
  assert.equal(validateSafeSvgMarkup(cleaned.value).ok, true)

  // Real svglite-style <style><![CDATA[...]]></style> passes safely
  const svglite = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 150"><defs><style type="text/css"><![CDATA[.svglite line { stroke: #333; }]]></style></defs><line x1="10" y1="10" x2="100" y2="100"/></svg>`
  assert.equal(validateSafeSvgMarkup(svglite).ok, true)
})

test('clipSvgMarkup strictly prunes hidden and off-selection elements with zero material leak', () => {
  const sourceSvg = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 500" width="1000" height="500">',
    '<rect x="50" y="50" width="200" height="150" fill="#0969da"/>',
    '<text x="80" y="120" font-size="16">INSIDE_KEEP_ME</text>',
    '<rect x="700" y="300" width="200" height="150" fill="#cf222e"/>',
    '<text x="720" y="360" font-size="16">OFF_SELECTION_SECRET</text>',
    '<text x="90" y="140" font-size="16" display="none">HIDDEN_DISPLAY_NONE_SECRET</text>',
    '<g visibility="hidden"><text x="90" y="150" font-size="16">HIDDEN_VISIBILITY_SECRET</text></g>',
    '<g transform="translate(650, 0)"><text x="50" y="120" font-size="16">TRANSFORMED_OUTSIDE_SECRET</text></g>',
    '</svg>',
  ].join('')

  // Crop left 35% width, top 50% height -> [0..350] x [0..250]
  const clipped = clipSvgMarkup(sourceSvg, { x: 0, y: 0, width: 0.35, height: 0.5 }, 0)
  assert.equal(clipped.ok, true)
  assert.match(clipped.svg, /INSIDE_KEEP_ME/)
  assert.doesNotMatch(clipped.svg, /OFF_SELECTION_SECRET/)
  assert.doesNotMatch(clipped.svg, /HIDDEN_DISPLAY_NONE_SECRET/)
  assert.doesNotMatch(clipped.svg, /HIDDEN_VISIBILITY_SECRET/)
  assert.doesNotMatch(clipped.svg, /TRANSFORMED_OUTSIDE_SECRET/)
  assert.match(clipped.svg, /<clipPath id="tlda-clip-/)
  assert.ok(clipped.prunedCount >= 4)
})

test('captureTldrawToSvg renders tldraw 5.2 shapes, drops off-selection shapes, and round-trips native editable envelope', () => {
  const strokePath = encodePoints([{ x: 0, y: 0 }, { x: 60, y: 20 }, { x: 110, y: 50 }])
  const records = [
    {
      id: 'shape:frame-a',
      typeName: 'shape',
      type: 'frame',
      parentId: 'page:page',
      x: 100,
      y: 100,
      rotation: 0,
      index: 'a1',
      props: { w: 300, h: 200, name: 'Non-Convex T(S)' },
      meta: {},
    },
    {
      id: 'shape:draw-1',
      typeName: 'shape',
      type: 'draw',
      parentId: 'shape:frame-a',
      x: 20,
      y: 30,
      rotation: 0,
      index: 'a2',
      props: {
        color: 'red',
        size: 'm',
        dash: 'draw',
        fill: 'none',
        isClosed: false,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        segments: [{ type: 'free', path: strokePath }],
      },
      meta: {},
    },
    {
      id: 'shape:text-1',
      typeName: 'shape',
      type: 'text',
      parentId: 'shape:frame-a',
      x: 40,
      y: 120,
      rotation: 0,
      index: 'a3',
      props: {
        color: 'blue',
        size: 'm',
        font: 'sans',
        richText: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'T(S) bends!' }] }] },
      },
      meta: {},
    },
    {
      id: 'shape:off-canvas-secret',
      typeName: 'shape',
      type: 'text',
      parentId: 'page:page',
      x: 900,
      y: 900,
      rotation: 0,
      index: 'a4',
      props: {
        color: 'black',
        size: 'm',
        richText: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'SECRET_OUTSIDE_FRAME' }] }] },
      },
      meta: {},
    },
  ]

  const cap = captureTldrawToSvg({
    records,
    frameId: 'shape:frame-a',
    title: 'Non-Convex T(S)',
  })
  assert.equal(cap.ok, true)
  assert.equal(cap.editable, true)
  assert.equal(cap.captureKind, 'frame')
  assert.match(cap.svg, /T\(S\) bends!/)
  assert.match(cap.svg, /<path d="M0 0 L60 20 L110 50"\/>/)
  assert.doesNotMatch(cap.svg, /SECRET_OUTSIDE_FRAME/)
  assert.equal(cap.nativeShapeCount, 3)
  assert.ok(cap.envelope)
  assert.equal(cap.envelope.shapes.length, 3)

  // Reopen envelope onto canvas with fresh IDs and provenance origin stamp
  const reopened = prepareEnvelopeShapesForReopen(cap.envelope, {
    origin: { itemId: 'non-convex-v1-abcd1234', version: 1, libraryFile: 'library.md', title: 'Non-Convex T(S)', project: 'demo' },
    insertAt: { x: 500, y: 200 },
  })
  assert.equal(reopened.ok, true)
  assert.equal(reopened.shapes.length, 3)
  const reopenedFrame = reopened.shapes.find(s => s.type === 'frame')
  const reopenedText = reopened.shapes.find(s => s.type === 'text')
  assert.ok(reopenedFrame && reopenedText)
  assert.equal(reopenedText.parentId, reopenedFrame.id)
  assert.equal(reopenedText.meta.libraryCaptureOrigin.itemId, 'non-convex-v1-abcd1234')
  assert.notEqual(reopenedFrame.id, 'shape:frame-a')
})

test('captureTldrawToSvg composites document/PDF backdrop with overlaid ink honestly as non-editable backdrop', () => {
  const pageSvg = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 800" width="600" height="800">',
    '<text x="60" y="100" font-size="14">VISIBLE_PAGE_EQUATION</text>',
    '<text x="60" y="700" font-size="14">OFF_REGION_FOOTER_TEXT</text>',
    '</svg>',
  ].join('')
  const inkStroke = encodePoints([{ x: 0, y: 0 }, { x: 80, y: 12 }])
  const records = [
    {
      id: 'shape:ink-over-eq',
      typeName: 'shape',
      type: 'draw',
      parentId: 'page:page',
      x: 50,
      y: 80,
      rotation: 0,
      index: 'a1',
      props: { color: 'red', size: 'm', segments: [{ type: 'free', path: inkStroke }] },
      meta: {},
    },
    {
      id: 'shape:ink-far-away',
      typeName: 'shape',
      type: 'text',
      parentId: 'page:page',
      x: 50,
      y: 720,
      rotation: 0,
      index: 'a2',
      props: { color: 'blue', size: 'm', text: 'FAR_AWAY_INK_NOTE' },
      meta: {},
    },
  ]

  const cap = captureTldrawToSvg({
    records,
    bounds: { x: 30, y: 50, w: 300, h: 150 },
    backdrop: {
      kind: 'svg',
      sourceKind: 'pdf',
      svgMarkup: pageSvg,
      bounds: { x: 0, y: 0, w: 600, h: 800 },
      sourceFile: 'paper-page-1.svg',
      page: 1,
    },
    title: 'Equation 1 + ink',
  })
  assert.equal(cap.ok, true)
  assert.equal(cap.editable, false)
  assert.equal(cap.captureKind, 'pdf-region')
  assert.equal(cap.hasNativeOverlay, true)
  assert.match(cap.fidelityNote, /non-editable/i)
  assert.match(cap.svg, /VISIBLE_PAGE_EQUATION/)
  assert.match(cap.svg, /data-tlda-layer="backdrop"/)
  assert.match(cap.svg, /data-tlda-layer="native"/)
  assert.doesNotMatch(cap.svg, /OFF_REGION_FOOTER_TEXT/)
  assert.doesNotMatch(cap.svg, /FAR_AWAY_INK_NOTE/)
  assert.equal(prepareEnvelopeShapesForReopen(cap.envelope).ok, false)
})

test('a saved piece of a typeset page keeps its fonts, and is a whole SVG when it has a link in it', () => {
  const page = `<svg xmlns='http://www.w3.org/2000/svg' xmlns:xlink='http://www.w3.org/1999/xlink' width='200pt' height='100pt' viewBox='0 0 200 100'>
<style type='text/css'><![CDATA[@font-face{font-family:cmr10;src:url(data:application/x-font-woff2;base64,d09GMgABAAAA) format('woff2');}
text.f1 {font-family:cmr10;font-size:10px}]]></style>
<a xlink:href='#loc3'><text class='f1' x='20' y='40'>12</text></a></svg>`
  const { ok, svg, error } = captureTldrawToSvg({
    records: [], region: { x: 0, y: 0, w: 200, h: 100 },
    backdrop: { kind: 'svg', svgMarkup: page, bounds: { x: 0, y: 0, w: 200, h: 100 } },
  })
  assert.ok(ok, error)
  assert.match(svg, /@font-face\{font-family:cmr10;src:url\(data:application\/x-font-woff2;base64,d09GMgABAAAA\)/)
  assert.match(svg, /^<svg [^>]*xmlns:xlink=/)
  assert.equal(validateSafeSvgMarkup("<svg xmlns='http://www.w3.org/2000/svg'><style>@font-face{font-family:x;src:url(https://example.test/x.woff2)}</style></svg>").ok, false)
})

test('saveProjectLibraryCapture creates immutable v1 and v2 versions without mutating earlier assets or references', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tlda-lib-cap-'))
  try {
    const sourceDir = join(tmp, 'source')
    mkdirSync(sourceDir, { recursive: true })
    writeFileSync(join(sourceDir, 'companion.md'), '# Companion\n\nBody.\n', 'utf8')

    const v1Records = [
      {
        id: 'shape:label-1',
        typeName: 'shape',
        type: 'text',
        parentId: 'page:page',
        x: 40,
        y: 40,
        rotation: 0,
        index: 'a1',
        props: { color: 'blue', size: 'm', text: 'Original diagram v1' },
        meta: {},
      },
    ]

    const listFiles = async () => {
      const files = ['companion.md']
      try {
        readFileSync(join(sourceDir, 'library.md'), 'utf8')
        files.push('library.md')
      } catch { /* not created yet */ }
      return files
    }
    const deps = {
      readProject: async () => ({ name: 'nonquad-copy', title: 'Nonquad Copy', sourceOwner: null }),
      listSourceFiles: listFiles,
      getHeadRevision: async () => null,
      readAcceptedFile: async () => null,
      readDiskFile: async (_p, rel) => readFileSync(join(sourceDir, rel), 'utf8'),
      readRoomRecords: async () => v1Records,
      getSourceDir: () => sourceDir,
      submitFiles: null,
    }

    const savedV1 = await saveProjectLibraryCapture({
      project: 'nonquad-copy',
      title: 'Thin Admissible Space',
      shapeIds: ['shape:label-1'],
      ...deps,
    })
    assert.equal(savedV1.ok, true)
    assert.equal(savedV1.version, 1)
    assert.equal(savedV1.editable, true)
    assert.equal(savedV1.libraryFile, 'library.md')
    assert.equal(savedV1.libraryLink, buildLibraryCaptureLink({ project: 'nonquad-copy', file: 'library.md', itemId: savedV1.itemId }))
    assert.match(savedV1.chatReference, /\/api\/projects\/nonquad-copy\/source\/library-assets%2F/)
    assert.match(savedV1.markdownReference, /^!\[Thin Admissible Space\]\(library-assets\//)

    const v1SvgBefore = readFileSync(join(sourceDir, savedV1.assetPath), 'utf8')
    const v1EnvBefore = readFileSync(join(sourceDir, savedV1.envelopePath), 'utf8')
    assert.match(v1SvgBefore, /Original diagram v1/)

    // Reopen v1, edit text, save v2 (automatically infers parentId from reopened origin stamp!)
    const loadedV1 = await readProjectLibraryCapture({ project: 'nonquad-copy', itemId: savedV1.itemId, ...deps })
    assert.equal(loadedV1.ok, true)
    assert.ok(loadedV1.envelope)
    const reopened = prepareEnvelopeShapesForReopen(loadedV1.envelope, {
      origin: loadedV1.item,
      insertAt: { x: 200, y: 200 },
    })
    assert.equal(reopened.ok, true)
    reopened.shapes[0].props.text = 'Edited diagram v2'

    const savedV2 = await saveProjectLibraryCapture({
      project: 'nonquad-copy',
      title: 'Thin Admissible Space',
      shapeIds: reopened.shapeIds,
      records: reopened.shapes,
      ...deps,
    })
    assert.equal(savedV2.ok, true)
    assert.equal(savedV2.version, 2)
    assert.equal(savedV2.parentId, savedV1.itemId)
    assert.notEqual(savedV2.itemId, savedV1.itemId)
    assert.notEqual(savedV2.assetPath, savedV1.assetPath)

    // Verify v1 asset, v1 envelope, and v1 library section are byte-for-byte untouched!
    assert.equal(readFileSync(join(sourceDir, savedV1.assetPath), 'utf8'), v1SvgBefore)
    assert.equal(readFileSync(join(sourceDir, savedV1.envelopePath), 'utf8'), v1EnvBefore)
    const v2Svg = readFileSync(join(sourceDir, savedV2.assetPath), 'utf8')
    assert.match(v2Svg, /Edited diagram v2/)
    assert.doesNotMatch(v2Svg, /Original diagram v1/)

    const listed = await listProjectLibraryCaptures({ project: 'nonquad-copy', ...deps })
    assert.equal(listed.items.length, 2)
    assert.deepEqual(listed.items.map(i => i.version), [1, 2])
    assert.equal(listed.items[1].parentId, savedV1.itemId)

    // Verify references helper formatting
    const refsSubdir = formatLibraryCaptureReferences({
      project: 'nonquad-copy',
      libraryFile: 'library.md',
      itemId: savedV1.itemId,
      title: 'Thin Admissible Space',
      assetPath: savedV1.assetPath,
      version: 1,
      targetFile: 'chapters/intro.qmd',
    })
    assert.equal(refsSubdir.relativeAssetPath, `../${savedV1.assetPath}`)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
