// Back over an outline returns the editor to where it was, and Forward goes to
// the outline again, although neither moved the paper.
import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, next) {
    return /document-pages$|fleet-hud-state$/.test(specifier) ? { url: 'stub:canvas', shortCircuit: true } : next(specifier, context)
  },
  load(url, context, next) {
    return url === 'stub:canvas'
      ? { format: 'module', shortCircuit: true, source: 'export const sendCanvasPageShapesToBack = () => {}; export const suppressFleetHudCameraTracking = () => {}' }
      : next(url, context)
  },
})

test('a jump can put back more than the view, both ways', async () => {
  ;(globalThis as any).window ??= { setTimeout: () => 0 }
  const { beginJump, followJump, jumpHistory } = await import('../src/canvasJump')
  const editor = {
    isDisposed: false, getCamera: () => ({ x: 0, y: 0, z: 1 }), setCamera() {}, getCurrentPageId: () => 'page:a',
    getPage: () => ({}), getShape: () => null, getSelectedShapeIds: () => [],
  } as any
  const history = jumpHistory(editor, { currentSpatialDocument: () => null, spatialNavigationDocuments: () => [], activateSpatialDocument() {} } as any)
  let file = 'method'
  const returnTo = (to: string) => () => { const here = file; file = to; return returnTo(here) }
  beginJump(editor, { cameraOnly: true, restore: returnTo(file) }).arrive()
  file = 'outline'
  assert.equal(history.get().back.length, 1)
  followJump(editor, 'back')
  assert.equal(file, 'method')
  followJump(editor, 'forward')
  assert.equal(file, 'outline')
  followJump(editor, 'back')
  assert.equal(file, 'method')
})
