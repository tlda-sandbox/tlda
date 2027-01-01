import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { b64Vecs } from '@tldraw/tlschema'
import {
  closeProjectStore,
  createProject,
  initProjectStore,
  outputDir,
  sourceDir,
} from '../lib/project-store.mjs'
import { closeAllRooms, initSyncRooms, putShape } from '../lib/sync-rooms.mjs'
import projectRoutes from './projects.mjs'
import { prepareEnvelopeShapesForReopen } from '../../shared/library-capture.mjs'

function encodePoints(points) {
  return b64Vecs.encodePoints(points.map(p => ({ x: p.x, y: p.y, z: p.z ?? 0.5 })))
}

async function withServer(app, fn) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  try {
    const { port } = server.address()
    return await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

test('project library capture routes save immutable versions, clip svg-page+ink, serve SVG with sandbox CSP, and reject active SVG', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tlda-lib-route-'))
  const prevProjectsDir = process.env.TLDA_PROJECTS_DIR
  const prevDataDir = process.env.TLDA_DATA_DIR
  const prevToken = process.env.TLDA_TOKEN
  const prevTokenRw = process.env.TLDA_TOKEN_RW
  const prevTokenRead = process.env.TLDA_TOKEN_READ
  try {
    process.env.TLDA_PROJECTS_DIR = join(tmp, 'projects')
    process.env.TLDA_DATA_DIR = join(tmp, 'data')
    delete process.env.TLDA_TOKEN
    delete process.env.TLDA_TOKEN_RW
    delete process.env.TLDA_TOKEN_READ
    mkdirSync(process.env.TLDA_PROJECTS_DIR, { recursive: true })
    mkdirSync(process.env.TLDA_DATA_DIR, { recursive: true })

    await initProjectStore(process.env.TLDA_PROJECTS_DIR)
    initSyncRooms(process.env.TLDA_PROJECTS_DIR, { evictIdleRooms: false })
    const projectName = 'nonquad-route-test'
    createProject({
      name: projectName,
      title: 'Nonquadratic Companion Copy',
      documentRoots: [{ path: 'companion.md', format: 'markdown' }],
    })

    const src = sourceDir(projectName)
    const out = outputDir(projectName)
    mkdirSync(src, { recursive: true })
    mkdirSync(out, { recursive: true })
    writeFileSync(join(src, 'companion.md'), '# Companion\n\nBody.\n', 'utf8')
    writeFileSync(
      join(out, 'paper-page-1.svg'),
      [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 800" width="600" height="800">',
        '<text x="80" y="120" font-size="16">INSIDE_THEOREM_BOX</text>',
        '<text x="80" y="720" font-size="16">OUTSIDE_SECRET_FOOTNOTE</text>',
        '</svg>',
      ].join(''),
      'utf8',
    )

    // Seed live sync room with:
    //  1) An editable native frame + child draw + child text
    //  2) An off-selection shape outside the frame
    //  3) An svg-page + overlaid ink stroke on top of it
    const room = `doc-${projectName}`
    await putShape(room, {
      id: 'shape:frame-nonquad',
      typeName: 'shape',
      type: 'frame',
      parentId: 'page:page',
      x: 50,
      y: 50,
      rotation: 0,
      index: 'a1',
      opacity: 1,
      isLocked: false,
      props: { w: 320, h: 220, name: 'Non-Convex T(S)' },
      meta: {},
    })
    await putShape(room, {
      id: 'shape:draw-v-arc',
      typeName: 'shape',
      type: 'draw',
      parentId: 'shape:frame-nonquad',
      x: 20,
      y: 30,
      rotation: 0,
      index: 'a2',
      opacity: 1,
      isLocked: false,
      props: {
        color: 'red',
        size: 'm',
        dash: 'draw',
        fill: 'none',
        isClosed: false,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        segments: [{ type: 'free', path: encodePoints([{ x: 0, y: 0 }, { x: 80, y: 40 }, { x: 160, y: 15 }]) }],
      },
      meta: {},
    })
    await putShape(room, {
      id: 'shape:text-bend',
      typeName: 'shape',
      type: 'text',
      parentId: 'shape:frame-nonquad',
      x: 40,
      y: 120,
      rotation: 0,
      index: 'a3',
      opacity: 1,
      isLocked: false,
      props: {
        color: 'red',
        size: 'm',
        font: 'sans',
        richText: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'T(S) bends v1' }] }] },
      },
      meta: {},
    })
    await putShape(room, {
      id: 'shape:unrelated-secret',
      typeName: 'shape',
      type: 'text',
      parentId: 'page:page',
      x: 900,
      y: 900,
      rotation: 0,
      index: 'a4',
      opacity: 1,
      isLocked: false,
      props: { color: 'black', size: 'm', text: 'OFF_SELECTION_NEVER_LEAK' },
      meta: {},
    })
    await putShape(room, {
      id: 'shape:svg-page-1',
      typeName: 'shape',
      type: 'svg-page',
      parentId: 'page:page',
      x: 0,
      y: 400,
      rotation: 0,
      index: 'a0',
      opacity: 1,
      isLocked: true,
      props: { w: 600, h: 800, pageIndex: 0, svgFile: 'paper-page-1.svg' },
      meta: {},
    })
    await putShape(room, {
      id: 'shape:ink-over-page',
      typeName: 'shape',
      type: 'draw',
      parentId: 'page:page',
      x: 70,
      y: 495,
      rotation: 0,
      index: 'a5',
      opacity: 1,
      isLocked: false,
      props: {
        color: 'violet',
        size: 'm',
        dash: 'draw',
        fill: 'none',
        isClosed: false,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
        segments: [{ type: 'free', path: encodePoints([{ x: 0, y: 0 }, { x: 140, y: 0 }]) }],
      },
      meta: {},
    })

    const app = express()
    app.use(express.json({ limit: '10mb' }))
    app.use('/api/projects', projectRoutes)

    await withServer(app, async (base) => {
      // 1. Capture native frame headlessly (same route agent library_capture calls)
      const cap1Res = await fetch(`${base}/api/projects/${projectName}/library/capture`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ frameId: 'shape:frame-nonquad', title: 'Non-Convex T(S)' }),
      })
      assert.equal(cap1Res.status, 201)
      const cap1 = await cap1Res.json()
      assert.equal(cap1.ok, true)
      assert.equal(cap1.version, 1)
      assert.equal(cap1.editable, true)
      assert.equal(cap1.libraryFile, 'library.md')
      assert.match(cap1.libraryLink, /^\?|^\/\?project=nonquad-route-test&library=library\.md#/)
      assert.match(cap1.assetUrl, /^\/api\/projects\/nonquad-route-test\/source\/library-assets%2F/)

      // Verify SVG asset is served with strict sandbox CSP + nosniff + zero off-selection leak
      const svg1Res = await fetch(`${base}${cap1.assetUrl}`)
      assert.equal(svg1Res.status, 200)
      assert.match(svg1Res.headers.get('content-type') || '', /image\/svg\+xml/i)
      assert.equal(svg1Res.headers.get('x-content-type-options'), 'nosniff')
      assert.equal(svg1Res.headers.get('content-security-policy'), "default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:; sandbox")
      const svg1Text = await svg1Res.text()
      assert.match(svg1Text, /T\(S\) bends v1/)
      assert.doesNotMatch(svg1Text, /OFF_SELECTION_NEVER_LEAK/)

      // 2. Read saved capture & native envelope, reopen, edit, save v2
      const read1Res = await fetch(`${base}/api/projects/${projectName}/library/captures/${encodeURIComponent(cap1.itemId)}`)
      assert.equal(read1Res.status, 200)
      const read1 = await read1Res.json()
      assert.equal(read1.ok, true)
      assert.ok(read1.envelope?.shapes?.length === 3)

      const reopened = prepareEnvelopeShapesForReopen(read1.envelope, {
        origin: read1.item,
        insertAt: { x: 400, y: 50 },
      })
      assert.equal(reopened.ok, true)
      const textShape = reopened.shapes.find(s => s.type === 'text')
      textShape.props.richText.content[0].content[0].text = 'T(S) bends v2 EDITED'

      const cap2Res = await fetch(`${base}/api/projects/${projectName}/library/capture`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Non-Convex T(S)',
          shapeIds: reopened.shapeIds,
          records: reopened.shapes,
        }),
      })
      assert.equal(cap2Res.status, 201)
      const cap2 = await cap2Res.json()
      assert.equal(cap2.version, 2)
      assert.equal(cap2.parentId, cap1.itemId)
      assert.notEqual(cap2.itemId, cap1.itemId)
      assert.notEqual(cap2.assetPath, cap1.assetPath)

      // Original v1 SVG and reference must be byte-for-byte unchanged!
      const svg1AfterRes = await fetch(`${base}${cap1.assetUrl}`)
      assert.equal(await svg1AfterRes.text(), svg1Text)
      const svg2Res = await fetch(`${base}${cap2.assetUrl}`)
      const svg2Text = await svg2Res.text()
      assert.match(svg2Text, /T\(S\) bends v2 EDITED/)
      assert.doesNotMatch(svg2Text, /T\(S\) bends v1/)

      // 3. Capture clipped svg-page document region with overlaid ink
      const docRegionRes = await fetch(`${base}/api/projects/${projectName}/library/capture`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Theorem Box + Ink',
          region: { x: 50, y: 470, w: 300, h: 120 },
          page: 1,
        }),
      })
      assert.equal(docRegionRes.status, 201)
      const docRegion = await docRegionRes.json()
      assert.equal(docRegion.editable, false)
      assert.equal(docRegion.hasNativeOverlay, true)
      assert.match(docRegion.fidelityNote, /non-editable/i)
      const docSvg = await (await fetch(`${base}${docRegion.assetUrl}`)).text()
      assert.match(docSvg, /INSIDE_THEOREM_BOX/)
      assert.match(docSvg, /data-tlda-layer="backdrop"/)
      assert.match(docSvg, /data-tlda-layer="native"/)
      assert.doesNotMatch(docSvg, /OUTSIDE_SECRET_FOOTNOTE/)

      // 4. Active SVG injection attempt in backdrop must be refused (422)
      const badBackdropRes = await fetch(`${base}/api/projects/${projectName}/library/capture`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Evil',
          region: { x: 0, y: 0, w: 100, h: 100 },
          backdrop: {
            kind: 'raster',
            dataUrl: 'data:image/svg+xml;base64,PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+',
            bounds: { x: 0, y: 0, w: 100, h: 100 },
          },
        }),
      })
      assert.equal(badBackdropRes.status, 422)

      // 5. List captures returns all 3 immutable entries in order
      const listRes = await fetch(`${base}/api/projects/${projectName}/library/captures`)
      assert.equal(listRes.status, 200)
      const listData = await listRes.json()
      assert.equal(listData.items.length, 3)
      assert.deepEqual(listData.items.map(i => i.itemId), [cap1.itemId, cap2.itemId, docRegion.itemId])
    })

    // Confirm library.md persisted cleanly on disk with all 3 immutable sections
    const libraryMd = readFileSync(join(src, 'library.md'), 'utf8')
    assert.match(libraryMd, /version=1 capture=frame editable=true/)
    assert.match(libraryMd, /version=2 capture=native editable=true/)
    assert.match(libraryMd, /editable=false/)
  } finally {
    closeAllRooms()
    await closeProjectStore().catch(() => {})
    if (prevProjectsDir === undefined) delete process.env.TLDA_PROJECTS_DIR
    else process.env.TLDA_PROJECTS_DIR = prevProjectsDir
    if (prevDataDir === undefined) delete process.env.TLDA_DATA_DIR
    else process.env.TLDA_DATA_DIR = prevDataDir
    if (prevToken === undefined) delete process.env.TLDA_TOKEN
    else process.env.TLDA_TOKEN = prevToken
    if (prevTokenRw === undefined) delete process.env.TLDA_TOKEN_RW
    else process.env.TLDA_TOKEN_RW = prevTokenRw
    if (prevTokenRead === undefined) delete process.env.TLDA_TOKEN_READ
    else process.env.TLDA_TOKEN_READ = prevTokenRead
    rmSync(tmp, { recursive: true, force: true })
  }
})
