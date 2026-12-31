import assert from 'node:assert/strict'
import test, { beforeEach } from 'node:test'
import {
  activeEditorLinkedEditsSlotId,
  blockingEditorDraftForColumnFile,
  blockingEditorDraftMessage,
  columnSourceFilesMatch,
  createColumnExplicitClickGate,
  findMatchingEditsSlotId,
  navigateEditorFromColumn,
  publishSettledEditorCursor,
  registerColumnSyncEditor,
  resetColumnEditorSyncForTests,
  resolveOutlineSourceLineForCursor,
  setColumnFollowModeForTests,
  settledCursorForColumnFile,
  subscribeColumnEditorSync,
  type ColumnEditorDraftState,
  type ColumnSyncEditorEntry,
} from '../src/columns/columnEditorSync'
import type { PassageSlot } from '../src/columns/types'
import type { SourceJump } from '../src/sourceEditorJump'

interface MockEditorHarness {
  entry: ColumnSyncEditorEntry
  jumps: SourceJump[]
  state: {
    projectName: string | null
    file: string | null
    onScreen: boolean
    hasFocus: boolean
    historical: boolean
    draft: ColumnEditorDraftState
  }
  unregister: () => void
}

function mountMockEditor(
  editorId: string,
  overrides: Partial<MockEditorHarness['state']> = {},
): MockEditorHarness {
  const jumps: SourceJump[] = []
  const state: MockEditorHarness['state'] = {
    projectName: 'demo-paper',
    file: 'main.tex',
    onScreen: true,
    hasFocus: false,
    historical: false,
    draft: {
      dirty: false,
      status: 'synced',
      conflicted: false,
      pendingBuild: false,
    },
    ...overrides,
  }
  const entry: ColumnSyncEditorEntry = {
    editorId,
    projectName: () => state.projectName,
    currentFile: () => state.file,
    onScreen: () => state.onScreen,
    hasFocus: () => state.hasFocus,
    isHistorical: () => state.historical,
    draftGuard: () => state.draft,
    jump: target => {
      jumps.push(target)
      if (!target.linked) {
        state.file = target.file
      }
    },
  }
  const unregister = registerColumnSyncEditor(entry)
  return { entry, jumps, state, unregister }
}

function makeSlot(
  slot_id: string,
  file: string,
  line: number,
  anchor_source: string,
): Pick<PassageSlot, 'slot_id' | 'file' | 'line' | 'anchor_source'> {
  return { slot_id, file, line, anchor_source }
}

beforeEach(() => {
  resetColumnEditorSyncForTests()
})

test('Follow ↳ off preserves standalone column review: zero passive jumps and zero editor->column highlight', async () => {
  setColumnFollowModeForTests(false)
  const ed = mountMockEditor('shape:editor-1')
  publishSettledEditorCursor({
    editorId: 'shape:editor-1',
    projectName: 'demo-paper',
    file: 'main.tex',
    line: 42,
    lineText: '\\section{Identification}',
    revision: 'rev-1',
    historical: false,
    dirty: false,
    hasFocus: true,
  })

  const outlineNav = await navigateEditorFromColumn(
    { surface: 'outline', projectName: 'demo-paper', file: 'main.tex', line: 80 },
    { explicit: false },
  )
  assert.deepEqual(outlineNav, { navigated: false, reason: 'follow-off' })
  assert.equal(ed.jumps.length, 0)

  assert.equal(settledCursorForColumnFile('demo-paper', 'main.tex'), null)
  const slots = [makeSlot('slot-a', 'main.tex', 40, 'First line\nSecond line\n\\section{Identification}')]
  assert.equal(activeEditorLinkedEditsSlotId('demo-paper', slots), null)
})

test('Follow ↳ on scrolls matching clean unfocused editor with linked:true and guards focus, dirty, wrong-file, and historical states', async () => {
  setColumnFollowModeForTests(true)

  // 1. No visible editor
  const hidden = mountMockEditor('shape:hidden', { onScreen: false })
  assert.deepEqual(
    await navigateEditorFromColumn({ surface: 'outline', projectName: 'demo-paper', file: 'main.tex', line: 25 }),
    { navigated: false, reason: 'no-visible-editor' },
  )
  assert.equal(hidden.jumps.length, 0)
  hidden.unregister()

  // 2. Wrong file open in visible editor
  const otherFile = mountMockEditor('shape:other', { file: 'appendix.tex' })
  assert.deepEqual(
    await navigateEditorFromColumn({ surface: 'side-column', projectName: 'demo-paper', file: 'main.tex', line: 25 }),
    { navigated: false, reason: 'wrong-file' },
  )
  assert.equal(otherFile.jumps.length, 0)

  // 3. Matching editor added alongside wrong-file editor (multi-editor dispatch)
  const mainEd = mountMockEditor('shape:main', { file: 'main.tex' })
  const linkedRes = await navigateEditorFromColumn({
    surface: 'outline',
    projectName: 'demo-paper',
    file: 'main.tex',
    line: 64,
  })
  assert.deepEqual(linkedRes, { navigated: true, mode: 'linked', editorId: 'shape:main' })
  assert.equal(otherFile.jumps.length, 0)
  assert.deepEqual(mainEd.jumps, [{ file: 'main.tex', line: 64, linked: true }])

  // 4. Author actively focused/typing in CodeMirror -> never scroll
  mainEd.state.hasFocus = true
  assert.deepEqual(
    await navigateEditorFromColumn({ surface: 'outline', projectName: 'demo-paper', file: 'main.tex', line: 90 }),
    { navigated: false, reason: 'editor-focused' },
  )
  assert.equal(mainEd.jumps.length, 1)
  mainEd.state.hasFocus = false

  // 5. Dirty unsaved buffer -> never scroll passively
  mainEd.state.draft = { dirty: true, status: 'dirty', conflicted: false, pendingBuild: false }
  assert.deepEqual(
    await navigateEditorFromColumn({ surface: 'side-column', projectName: 'demo-paper', file: 'main.tex', line: 95 }),
    { navigated: false, reason: 'editor-dirty' },
  )
  assert.equal(mainEd.jumps.length, 1)

  // 6. Historical non-writable revision -> never scroll passively
  mainEd.state.draft = { dirty: false, status: 'synced', conflicted: false, pendingBuild: false }
  mainEd.state.historical = true
  assert.deepEqual(
    await navigateEditorFromColumn({ surface: 'outline', projectName: 'demo-paper', file: 'main.tex', line: 95 }),
    { navigated: false, reason: 'historical-revision' },
  )
  assert.equal(mainEd.jumps.length, 1)
})

test('Cmd-click explicit navigation works when Follow ↳ is off, preserves same-file dirty buffer, and refuses to clobber dirty other-file buffer', async () => {
  setColumnFollowModeForTests(false)

  // 1. Dirty same-file editor: Cmd-click jumps inside the SAME buffer (preserving Y.Text + Cmd-Z history)
  const mainDirty = mountMockEditor('shape:main', {
    file: 'main.tex',
    draft: { dirty: true, status: 'dirty', conflicted: false, pendingBuild: false },
  })
  const sameFileRes = await navigateEditorFromColumn(
    { surface: 'outline', projectName: 'demo-paper', file: 'main.tex', line: 112, column: 3 },
    { explicit: true },
  )
  assert.deepEqual(sameFileRes, { navigated: true, mode: 'explicit-editor', editorId: 'shape:main' })
  assert.deepEqual(mainDirty.jumps, [{ file: 'main.tex', line: 112, column: 3 }])

  // 2. Dirty OTHER-file editor: Cmd-click on `appendix.tex` must NOT switch/clobber `main.tex`!
  const launched: SourceJump[] = []
  const dirtyOtherRes = await navigateEditorFromColumn(
    { surface: 'side-column', projectName: 'demo-paper', file: 'appendix.tex', line: 18 },
    {
      explicit: true,
      launchEditorFallback: (_proj, loc) => {
        launched.push(loc)
        return true
      },
    },
  )
  assert.deepEqual(dirtyOtherRes, { navigated: true, mode: 'launched-editor' })
  assert.equal(mainDirty.jumps.length, 1)
  assert.equal(mainDirty.state.file, 'main.tex')
  assert.deepEqual(launched, [{ file: 'appendix.tex', line: 18 }])

  // If sibling launch is unavailable, returns `dirty-other-file` without touching the dirty editor.
  const refusedRes = await navigateEditorFromColumn(
    { surface: 'side-column', projectName: 'demo-paper', file: 'appendix.tex', line: 18 },
    { explicit: true, launchEditorFallback: () => false },
  )
  assert.deepEqual(refusedRes, { navigated: false, reason: 'dirty-other-file' })
  assert.equal(mainDirty.jumps.length, 1)

  // 3. Once `main.tex` is clean, Cmd-click on `appendix.tex` cleanly switches that editor.
  mainDirty.state.draft = { dirty: false, status: 'synced', conflicted: false, pendingBuild: false }
  const switchedRes = await navigateEditorFromColumn(
    { surface: 'outline', projectName: 'demo-paper', file: 'appendix.tex', line: 33 },
    { explicit: true },
  )
  assert.deepEqual(switchedRes, { navigated: true, mode: 'explicit-editor', editorId: 'shape:main' })
  assert.equal(mainDirty.state.file, 'appendix.tex')
  assert.deepEqual(mainDirty.jumps.at(-1), { file: 'appendix.tex', line: 33 })
})

test('Causal timestamp ordering prevents parked-cursor snap-back / feedback loops until user moves cursor or edits', async () => {
  setColumnFollowModeForTests(true)
  let notifications = 0
  const unsub = subscribeColumnEditorSync(() => { notifications += 1 })

  const ed = mountMockEditor('shape:main', { file: 'main.tex' })
  // Editor starts with caret parked at line 12.
  publishSettledEditorCursor({
    editorId: 'shape:main',
    projectName: 'demo-paper',
    file: 'main.tex',
    line: 12,
    lineText: '\\section{Introduction}',
    revision: 'rev-1',
    historical: false,
    dirty: false,
    hasFocus: false,
    bumpTimestamp: true,
  })
  assert.equal(settledCursorForColumnFile('demo-paper', 'main.tex')?.line, 12)

  // Reader clicks Outline §3 at line 140: editor scrolls via `linked: true` (caret remains parked at line 12).
  const nav = await navigateEditorFromColumn({
    surface: 'outline',
    projectName: 'demo-paper',
    file: 'main.tex',
    line: 140,
  })
  assert.equal(nav.navigated, true)

  // Parked cursor at line 12 is causally older than the column click -> must NOT snap Outline/Edits back to line 12!
  assert.equal(settledCursorForColumnFile('demo-paper', 'main.tex'), null)

  // Even a non-cursor state refresh (`focusin` / `status` sync with `bumpTimestamp: false`) keeps `updatedAt` below cutoff.
  publishSettledEditorCursor({
    editorId: 'shape:main',
    projectName: 'demo-paper',
    file: 'main.tex',
    line: 12,
    lineText: '\\section{Introduction}',
    revision: 'rev-1',
    historical: false,
    dirty: false,
    hasFocus: true,
    bumpTimestamp: false,
  })
  assert.equal(settledCursorForColumnFile('demo-paper', 'main.tex'), null)

  // Now the user moves the caret (even within line 12, or to line 145) -> `afterInput` fires with `bumpTimestamp: true`.
  ed.state.hasFocus = true
  publishSettledEditorCursor({
    editorId: 'shape:main',
    projectName: 'demo-paper',
    file: 'main.tex',
    line: 12,
    lineText: '\\section{Introduction}',
    revision: 'rev-1',
    historical: false,
    dirty: false,
    hasFocus: true,
    bumpTimestamp: true,
  })
  assert.equal(settledCursorForColumnFile('demo-paper', 'main.tex')?.line, 12)
  assert.ok(notifications > 0)
  unsub()
})

test('Editor -> Outline and Editor -> Edits match exact files, multi-line spans, dirty-buffer shifted lines, and multi-editor focus priority', () => {
  setColumnFollowModeForTests(true)
  mountMockEditor('shape:main', { file: 'index.qmd', hasFocus: false })
  mountMockEditor('shape:other', { file: 'other.qmd', hasFocus: true })

  const snapshotSource = [
    '---',
    'title: "Demo"',
    '---',
    '',
    '## First Section',
    'Alpha baseline paragraph.',
    '',
    '## Second Section',
    'We estimate the doubly robust variance bound under weak overlap.',
    'Closing remark.',
  ].join('\n')

  // Dirty buffer inserted 4 unsaved draft lines at the top of `index.qmd`, shifting line 9 -> line 13.
  publishSettledEditorCursor({
    editorId: 'shape:main',
    projectName: 'demo-paper',
    file: 'index.qmd',
    line: 13,
    lineText: 'We estimate the doubly robust variance bound under weak overlap.',
    revision: 'rev-2',
    historical: false,
    dirty: true,
    hasFocus: false,
    bumpTimestamp: true,
  })
  publishSettledEditorCursor({
    editorId: 'shape:other',
    projectName: 'demo-paper',
    file: 'other.qmd',
    line: 5,
    lineText: 'Unrelated text in other.qmd',
    revision: 'rev-2',
    historical: false,
    dirty: false,
    hasFocus: true,
    bumpTimestamp: true,
  })

  // `index.qmd` outline resolves `index.qmd`'s shifted dirty line back to snapshot line 9, ignoring `other.qmd`.
  const indexCursor = settledCursorForColumnFile('demo-paper', 'index.qmd')
  assert.ok(indexCursor)
  assert.equal(resolveOutlineSourceLineForCursor(snapshotSource, indexCursor), 9)

  // Edits slots across two files: focused `other.qmd` editor never falsely matches `index.qmd` slots;
  // when `index.qmd` gains focus, tightest matching `index.qmd` slot wins even under dirty line shift.
  const slots = [
    makeSlot('slot-intro', 'index.qmd', 5, '## First Section\nAlpha baseline paragraph.'),
    makeSlot(
      'slot-dr-outer',
      'index.qmd',
      8,
      '## Second Section\nWe estimate the doubly robust variance bound under weak overlap.\nClosing remark.',
    ),
    makeSlot(
      'slot-dr-tight',
      'index.qmd',
      9,
      'We estimate the doubly robust variance bound under weak overlap.',
    ),
  ]

  // Only `index.qmd` appears in `slots`, so `activeEditorLinkedEditsSlotId` resolves `index.qmd`'s cursor -> `slot-dr-tight`.
  assert.equal(activeEditorLinkedEditsSlotId('demo-paper', slots), 'slot-dr-tight')

  // Multi-line clean span check (clean cursor on line 6 inside `slot-intro` lines 5..6, and wrong-file cursor rejected).
  assert.equal(
    findMatchingEditsSlotId(slots, { file: 'other.qmd', line: 6, lineText: 'Alpha baseline paragraph.', dirty: false }),
    null,
  )
  assert.equal(
    findMatchingEditsSlotId(slots, { file: 'index.qmd', line: 6, lineText: 'Alpha baseline paragraph.', dirty: false }),
    'slot-intro',
  )
})

test('Included TeX basename matching and dirty-draft apply safeguard block messages behave deterministically', () => {
  const secA = mountMockEditor('shape:sec-a', {
    file: 'sections/intro.tex',
    draft: { dirty: true, status: 'dirty', conflicted: false, pendingBuild: false },
  })
  assert.equal(columnSourceFilesMatch('intro.tex', 'sections/intro.tex', [secA.entry]), true)
  assert.ok(blockingEditorDraftForColumnFile('demo-paper', 'sections/intro.tex'))
  assert.match(blockingEditorDraftMessage('demo-paper', 'sections/intro.tex') ?? '', /unsaved draft in sections\/intro\.tex/)
  assert.equal(blockingEditorDraftMessage('demo-paper', 'sections/methods.tex'), null)

  secA.state.draft = { dirty: true, status: 'syncing', conflicted: false, pendingBuild: false }
  assert.match(blockingEditorDraftMessage('demo-paper', 'sections/intro.tex') ?? '', /still saving/)

  secA.state.draft = { dirty: true, status: 'dirty', conflicted: true, pendingBuild: false }
  assert.match(blockingEditorDraftMessage('demo-paper', 'sections/intro.tex') ?? '', /Resolve the conflict/)

  secA.state.draft = { dirty: false, status: 'synced', conflicted: false, pendingBuild: true }
  assert.match(blockingEditorDraftMessage('demo-paper', 'sections/intro.tex') ?? '', /unbuilt edit/)

  secA.state.draft = { dirty: false, status: 'synced', conflicted: false, pendingBuild: false }
  assert.equal(blockingEditorDraftMessage('demo-paper', 'sections/intro.tex'), null)

  // Ambiguous duplicate basenames across two mounted editors refuse bare basename matching.
  const secB = mountMockEditor('shape:sec-b', { file: 'appendix/intro.tex' })
  assert.equal(columnSourceFilesMatch('intro.tex', 'sections/intro.tex', [secA.entry, secB.entry]), false)
  assert.equal(columnSourceFilesMatch('sections/intro.tex', 'sections/intro.tex', [secA.entry, secB.entry]), true)
})

test('texOutlineEditorData sourceStartLine maps .tex preambles and section scopes to exact 1-based file lines', async () => {
  const { registerHooks } = await import('node:module')
  registerHooks({
    load(url, context, nextLoad) {
      if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' }
      return nextLoad(url, context)
    },
  })
  Object.defineProperty(globalThis, 'localStorage', {
    value: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    configurable: true,
  })
  const { parseTexOutline, selectTexOutline } = await import('../shared/tex-outline-parser.mjs')
  const { texOutlineEditorData } = await import('../shared/tex-outline.mjs')
  const { Text } = await import('@codemirror/state')
  const { outlineRowSourceLine, outlineRowLineForSourceLine } = await import('../src/TexOutlineEdit')

  const tex = [
    '\\documentclass[11pt]{article}',
    '\\usepackage{amsmath}',
    '\\title{Demo}',
    '\\begin{document}',
    '\\maketitle',
    '',
    '\\section{First}',
    'First body sentence.',
    '',
    '\\section{Second}',
    'Distinctive second section estimation sentence.',
    '\\end{document}',
  ].join('\n')

  const fileRoot = parseTexOutline(tex)
  const whole = texOutlineEditorData(tex, { depth: 2, lock: 'moves' }, fileRoot)
  assert.equal(whole.sourceStartLine, 4)
  const wholeSnapshot = {
    ...whole,
    sections: [],
    meta: { project: 'demo', file: 'main.tex', expectedRevision: 'a'.repeat(40), section: null, depth: 2, lock: 'moves' as const },
  }
  const wholeDoc = Text.of(whole.body.split('\n'))
  // At depth 2, Row 1 = \section{First} (line 7), Row 2 = \section{Second} (line 10)
  assert.equal(outlineRowSourceLine(wholeSnapshot, wholeDoc, 1), 7)
  assert.equal(outlineRowSourceLine(wholeSnapshot, wholeDoc, 2), 10)
  assert.equal(outlineRowLineForSourceLine(wholeSnapshot, wholeDoc, 10), 2)

  // Scoped to `Second` (`root.start` begins at line 10):
  const scopedRoot = selectTexOutline(fileRoot, 'Second')
  const scoped = texOutlineEditorData(tex, { depth: 3, lock: 'moves', section: 'Second' }, scopedRoot)
  assert.equal(scoped.sourceStartLine, 10)
  const scopedSnapshot = {
    ...scoped,
    sections: [],
    meta: { project: 'demo', file: 'main.tex', expectedRevision: 'a'.repeat(40), section: 'Second', depth: 3, lock: 'moves' as const },
  }
  const scopedDoc = Text.of(scoped.body.split('\n'))
  assert.equal(outlineRowSourceLine(scopedSnapshot, scopedDoc, 1), 10)
  // Cursor outside scoped section (line 7) returns null; shifted dirty cursor inside scoped section resolves to line 11.
  assert.equal(
    resolveOutlineSourceLineForCursor(scoped.source, { line: 7, lineText: '\\section{First}', dirty: false }, scoped.sourceStartLine),
    null,
  )
  assert.equal(
    resolveOutlineSourceLineForCursor(
      scoped.source,
      { line: 14, lineText: 'Distinctive second section estimation sentence.', dirty: true },
      scoped.sourceStartLine,
    ),
    11,
  )
})

test('createColumnExplicitClickGate isolates child->parent pointer bubbling, rejects >=6px and non-collapsed Cmd drags (with or without click), preserves fresh plain clicks, and keeps keyboard detail===0 active', () => {
  for (const onButton of [true, false]) {
    for (const move of [0, 5, 6, 14]) {
      for (const withPairedClick of [false, true]) {
        for (const selected of [true, false]) {
          const buttonGate = createColumnExplicitClickGate()
          const bodyGate = createColumnExplicitClickGate()
          let jumps = 0
          let toggles = 0
          let passiveBodyNavs = 0

          const dispatchPointer = (phase: 'down' | 'up', x: number, metaKey: boolean, sel = selected) => {
            const ev = { pointerId: 3, button: 0, clientX: x, clientY: 10, metaKey, ctrlKey: false, shiftKey: false }
            if (onButton) {
              if (phase === 'down') buttonGate.onPointerDown(ev)
              else if (buttonGate.onPointerUp(ev, sel).action === 'explicit-jump') jumps++
            }
            // Bubble to parent body: parent returns early when target is interactive (`onButton === true`).
            if (!onButton) {
              if (phase === 'down') bodyGate.onPointerDown(ev)
              else if (bodyGate.onPointerUp(ev, sel).action === 'explicit-jump') jumps++
            }
          }
          const dispatchClick = (metaKey: boolean, detail = 1, sel = selected) => {
            const ev = { detail, metaKey, ctrlKey: false, shiftKey: false }
            if (onButton) {
              const res = buttonGate.onClick(ev, sel)
              if (res.action === 'explicit-jump') jumps++
              else if (res.action === 'plain-activate') toggles++
            } else {
              const res = bodyGate.onClick(ev, sel)
              if (res.action === 'explicit-jump') jumps++
              else if (res.action === 'plain-activate') passiveBodyNavs++
            }
          }

          dispatchPointer('down', 10, true)
          dispatchPointer('up', 10 + move, true)
          if (withPairedClick) dispatchClick(true, 1)

          const expectedJumps = move < 6 && !selected ? 1 : 0
          assert.equal(
            jumps,
            expectedJumps,
            `button=${onButton} move=${move} click=${withPairedClick} selected=${selected}`,
          )
          assert.equal(toggles, 0)
          assert.equal(passiveBodyNavs, 0)

          // Immediate fresh plain click on the same element right after must NEVER be suppressed:
          dispatchPointer('down', 10, false, false)
          dispatchPointer('up', 10, false, false)
          dispatchClick(false, 1, false)
          if (onButton) assert.equal(toggles, 1)
          else assert.equal(passiveBodyNavs, 1)

          // Keyboard activation (`detail === 0`) on button works even without pointerdown/up:
          if (onButton) {
            dispatchClick(false, 0, false)
            assert.equal(toggles, 2)
          }
        }
      }
    }
  }
})

test('filesShareTexDocument follows within a TeX root and its \\input graph while keeping separate TeX targets and side files isolated', async () => {
  const { collectTexLookupDocumentFiles, filesShareTexDocument } = await import('../src/lookupLine')

  const mainLookup = {
    meta: {
      texFile: 'main.tex',
      generated: '2026-12-30T00:00:00Z',
      totalLines: 120,
      inputFiles: ['sections/intro.tex'],
    },
    lines: {
      '10': { page: 1, x: 72, y: 120, content: 'Main intro' },
      'sections/methods.tex:8': { page: 1, x: 72, y: 240, content: 'Methods body' },
    },
  }
  const otherLookup = {
    meta: {
      texFile: 'other.tex',
      generated: '2026-12-30T00:00:00Z',
      totalLines: 30,
      inputFiles: ['appendix/shed.tex'],
    },
    lines: {
      '5': { page: 1, x: 72, y: 100, content: 'Shed note 01' },
    },
  }

  // Single-target lookup: main.tex shares document with its inputFiles & qualified line keys,
  // but NOT with separate TeX roots (`other.tex`) or side files (`refs.bib`, `notes.md`).
  assert.deepEqual(collectTexLookupDocumentFiles(mainLookup), ['main.tex', 'sections/intro.tex', 'sections/methods.tex'])
  assert.equal(filesShareTexDocument(mainLookup, 'main.tex', 'sections/intro.tex'), true)
  assert.equal(filesShareTexDocument(mainLookup, './sections/intro.tex', 'main.tex'), true)
  assert.equal(filesShareTexDocument(mainLookup, 'intro.tex', 'main.tex'), true)
  assert.equal(filesShareTexDocument(mainLookup, 'sections/methods.tex', 'main.tex'), true)
  assert.equal(filesShareTexDocument(mainLookup, 'notes/intro.tex', 'main.tex'), false)
  assert.equal(filesShareTexDocument(mainLookup, 'notes/main.tex', 'main.tex'), false)
  assert.equal(filesShareTexDocument(mainLookup, 'other.tex', 'main.tex'), false)
  assert.equal(filesShareTexDocument(mainLookup, 'refs.bib', 'main.tex'), false)
  assert.equal(filesShareTexDocument(mainLookup, 'notes.md', 'main.tex'), false)

  // Merged multi-target lookup (`main.tex` + `other.tex`): each target follows within its own group only.
  const mergedLookup = {
    meta: {
      ...mainLookup.meta,
      inputFiles: ['main.tex', 'sections/intro.tex', 'other.tex', 'appendix/shed.tex'],
      documentFileGroups: [
        collectTexLookupDocumentFiles(mainLookup),
        collectTexLookupDocumentFiles(otherLookup),
      ],
      totalLines: 150,
    },
    lines: {
      'main.tex:10': mainLookup.lines['10'],
      'sections/methods.tex:8': mainLookup.lines['sections/methods.tex:8'],
      'other.tex:5': { ...otherLookup.lines['5'], page: 2 },
    },
  }
  assert.equal(filesShareTexDocument(mergedLookup, 'main.tex', 'sections/intro.tex'), true)
  assert.equal(filesShareTexDocument(mergedLookup, 'other.tex', 'appendix/shed.tex'), true)
  assert.equal(filesShareTexDocument(mergedLookup, 'other.tex', 'main.tex'), false)
  assert.equal(filesShareTexDocument(mergedLookup, 'appendix/shed.tex', 'sections/intro.tex'), false)
  assert.equal(filesShareTexDocument(mergedLookup, 'refs.bib', 'other.tex'), false)
})
