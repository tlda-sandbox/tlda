import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { atom, react } from '@tldraw/state'

test('AnnotationLayerCanvas prevents book->overlay camera writes from echoing back and fighting scroll', async () => {
  const src = readFileSync(new URL('../src/classroom/AnnotationLayerCanvas.tsx', import.meta.url), 'utf8')
  assert.match(src, /syncingFromBookRef\.current = true/)
  assert.match(src, /if \(cameraIsExternal \|\| !bookEditor \|\| !overlayEditor \|\| !capturing\) return/)
  assert.match(src, /skipInitial:\s*true,\s*shouldSkip:\s*\(\)\s*=>\s*syncingFromBookRef\.current/)

  // Behavioral counterfactual on real @tldraw/state reactors:
  // rapid wheel scroll moves book 0 -> -20 -> -40 while book->overlay mirrors asynchronously.
  const bookCam = atom('bookCam', { x: 0, y: 0, z: 1 })
  const overlayCam = atom('overlayCam', { x: 0, y: 0, z: 1 })
  let syncingFromBook = false

  function mirror(name, observe, write, options) {
    let queued = false
    let stopped = false
    let initialized = false
    const stop = react(name, () => {
      observe()
      const first = !initialized
      initialized = true
      if (first && options?.skipInitial) return
      if (options?.shouldSkip?.()) return
      if (queued) return
      queued = true
      queueMicrotask(() => {
        queued = false
        if (!stopped && !options?.shouldSkip?.()) write()
      })
    })
    return () => { stopped = true; stop() }
  }

  const stopForward = mirror('book->overlay', () => bookCam.get(), () => {
    const c = bookCam.get()
    const cur = overlayCam.get()
    if (cur.x === c.x && cur.y === c.y && cur.z === c.z) return
    syncingFromBook = true
    try { overlayCam.set(c) } finally { syncingFromBook = false }
  })
  const stopReverse = mirror('overlay->book', () => overlayCam.get(), () => {
    const c = overlayCam.get()
    const cur = bookCam.get()
    if (cur.x === c.x && cur.y === c.y && cur.z === c.z) return
    bookCam.set(c)
  }, { skipInitial: true, shouldSkip: () => syncingFromBook })

  try {
    // Scroll tick 1 -> flush forward microtask -> immediate scroll tick 2 before any reverse microtask could fire
    bookCam.set({ x: 0, y: -20, z: 1 })
    await Promise.resolve()
    bookCam.set({ x: 0, y: -40, z: 1 })
    await Promise.resolve()
    await Promise.resolve()
    assert.deepEqual(bookCam.get(), { x: 0, y: -40, z: 1 })
    assert.deepEqual(overlayCam.get(), { x: 0, y: -40, z: 1 })

    // Genuine overlay pinch/zoom still carries back to book
    overlayCam.set({ x: 0, y: -40, z: 1.5 })
    await Promise.resolve()
    assert.deepEqual(bookCam.get(), { x: 0, y: -40, z: 1.5 })
  } finally {
    stopForward()
    stopReverse()
  }
})

test('TocTab folds the current chapter when revealing earlier or later chapters', () => {
  const src = readFileSync(new URL('../src/panels/TocTab.tsx', import.meta.url), 'utf8')
  assert.match(src, /const revealChapters = \(side: 'before' \| 'after'\) => \{[\s\S]*?setExpanded\(sides => \(\{ \.\.\.sides, \[side\]: true \}\)\)[\s\S]*?next\.add\(currentTitleIndex\)/)
  assert.match(src, /onClick=\{\(\) => revealChapters\('before'\)\}>↑<\/button>/)
  assert.match(src, /onClick=\{\(\) => revealChapters\('after'\)\}>↓<\/button>/)
})

test('Homework notebook mounts R chunk, photo actions, tray, and feedback inline when embedded in an iframe', () => {
  const core = readFileSync(new URL('../src/classroom/notebook/notebook-core.js', import.meta.url), 'utf8')
  assert.match(core, /inlineInsert\s*=\s*\(\(\)\s*=>\s*\{[^}]*window\.self !== window\.top/)
  assert.match(core, /const insertMenu = inlineInsert \? null : mountClassroomInsertPanel\(document\.body\)/)
  assert.match(core, /if \(inlineInsert\) \{\s*answerButtons\.prepend\(inlineRButton, photoActions\)/)
  assert.match(core, /if \(inlineInsert\) form\.append\(tray, feedback\)/)
})
