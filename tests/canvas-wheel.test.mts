import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

// All of tldraw keeps Node from exiting, and only these two files are needed.
const library = new URL('../node_modules/@tldraw/editor/dist-esm/lib/', import.meta.url)
registerHooks({ resolve: (specifier, context, next) => specifier === 'tldraw' ? { url: new URL('globals/environment.mjs', library).href, format: 'module', shortCircuit: true } : next(specifier, context) })
const { normalizeWheel } = await import(new URL('utils/normalizeWheel.mjs', library).href)
const { canvasWheelDelta } = await import('../src/canvasWheel.ts')

test('a wheel passed to the canvas means what one on the canvas does', () => {
  const keys = ['shiftKey', 'altKey', 'ctrlKey', 'metaKey'] as const
  for (let held = 0; held < 16; held++) for (const [deltaX, deltaY] of [[0, 4], [0, -4], [3, 120], [-3, -120], [5, 0]]) {
    const wheel = { deltaX, deltaY, ...Object.fromEntries(keys.map((key, i) => [key, !!(held & 1 << i)])) } as Parameters<typeof canvasWheelDelta>[0]
    const plain = ({ x, y, z }: { x: number; y: number; z: number }) => [x, y, z].map(n => n + 0)
    assert.deepEqual(plain(canvasWheelDelta(wheel)), plain(normalizeWheel(wheel)), JSON.stringify(wheel))
  }
  assert.equal(canvasWheelDelta({ deltaX: 0, deltaY: -4, shiftKey: false, altKey: false, ctrlKey: true, metaKey: false }).z, 0.04)
})
