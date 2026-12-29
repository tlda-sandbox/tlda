/**
 * Unit and DOM interaction tests for foldable book parts on the front-page
 * project index (`src/bookIndexParts.ts`, `src/BookPartFoldButton.tsx`).
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import React, { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  bookPartKey,
  groupBookIndexMembers,
  toggleBookPart,
  visibleBookMembers,
  type BookPartMember,
} from '../src/bookIndexParts'
import { BookPartFoldButton } from '../src/BookPartFoldButton'

const member = (
  item: string,
  name: string,
  title: string,
  level: 'part' | 'chapter' = 'chapter',
  state: BookPartMember['state'] = 'linked',
): BookPartMember => ({ item, name, title, level, state })

const sampleMultiPartBook: BookPartMember[] = [
  member('index.qmd', 'stats-book', 'Welcome', 'part'),
  member('preface.qmd', 'preface', 'Preface', 'chapter'),
  member('parts/part-1.qmd', 'part-calibration', '1.1 Calibration', 'part'),
  member('chapters/ch1.qmd', 'ch-models', 'Probability Models', 'chapter'),
  member('chapters/ch2.qmd', 'ch-markov', 'Markov Bounds', 'chapter'),
  member('parts/part-2.qmd', 'part-regression', 'Regression Analysis', 'part'),
  member('chapters/ch3.qmd', 'ch-ols', 'Least Squares', 'chapter'),
  member('references.qmd', 'references', 'References', 'chapter'),
]

test('flat books with no named parts stay completely flat (including books whose only part row is index.qmd)', () => {
  const flatMembers = [
    member('index.qmd', 'course-book', 'Index', 'chapter'),
    member('chapters/one.qmd', 'chapter-one', 'Chapter One', 'chapter'),
    member('chapters/two.qmd', 'chapter-two', 'Chapter Two', 'chapter'),
  ]
  const flatGroup = groupBookIndexMembers('course-book', flatMembers)
  assert.equal(flatGroup.hasParts, false)
  assert.equal(flatGroup.partCount, 0)
  assert.deepEqual(flatGroup.sections.map(s => s.kind), ['item', 'item', 'item'])

  // A book whose ONLY `level: 'part'` row is its own root index still stays flat.
  const indexOnlyPart = [
    member('index.qmd', 'course-book', 'Index', 'part'),
    member('chapters/one.qmd', 'chapter-one', 'Chapter One', 'chapter'),
  ]
  const indexOnlyGroup = groupBookIndexMembers('course-book', indexOnlyPart)
  assert.equal(indexOnlyGroup.hasParts, false)
  assert.equal(indexOnlyGroup.partCount, 0)

  const visible = visibleBookMembers('course-book', flatMembers, {
    expandedParts: new Set(),
    filtering: false,
    matches: () => true,
  })
  assert.deepEqual(
    visible.map(v => [v.role, v.member.name]),
    [['item', 'course-book'], ['item', 'chapter-one'], ['item', 'chapter-two']],
  )
})

test('multi-part books keep intro items and trailing references at top level and fold named parts by default', () => {
  const grouped = groupBookIndexMembers('stats-book', sampleMultiPartBook)
  assert.equal(grouped.hasParts, true)
  assert.equal(grouped.partCount, 2)
  assert.deepEqual(
    grouped.sections.map(section => (
      section.kind === 'item'
        ? ['item', section.member.name]
        : ['part', section.part.name, section.children.map(c => c.name)]
    )),
    [
      ['item', 'stats-book'],
      ['item', 'preface'],
      ['part', 'part-calibration', ['ch-models', 'ch-markov']],
      ['part', 'part-regression', ['ch-ols']],
      ['item', 'references'],
    ],
  )

  // Default state (empty expandedParts): intro items + folded part rows + references.
  const folded = visibleBookMembers('stats-book', sampleMultiPartBook, {
    expandedParts: new Set(),
    filtering: false,
    matches: () => true,
  })
  assert.deepEqual(
    folded.map(v => [v.role, v.member.name, v.childCount ?? null, v.expanded ?? null]),
    [
      ['item', 'stats-book', null, null],
      ['item', 'preface', null, null],
      ['part-header', 'part-calibration', 2, false],
      ['part-header', 'part-regression', 1, false],
      ['item', 'references', null, null],
    ],
  )
})

test('toggling a part unfolds only that part cleanly and folds it back on second toggle', () => {
  const part1Key = bookPartKey('stats-book', sampleMultiPartBook[2])
  const part2Key = bookPartKey('stats-book', sampleMultiPartBook[5])

  const afterOpen = toggleBookPart(new Set(), part1Key)
  assert.equal(afterOpen.has(part1Key), true)
  assert.equal(afterOpen.has(part2Key), false)

  const expanded = visibleBookMembers('stats-book', sampleMultiPartBook, {
    expandedParts: afterOpen,
    filtering: false,
    matches: () => true,
  })
  assert.deepEqual(
    expanded.map(v => [v.role, v.member.name]),
    [
      ['item', 'stats-book'],
      ['item', 'preface'],
      ['part-header', 'part-calibration'],
      ['part-child', 'ch-models'],
      ['part-child', 'ch-markov'],
      ['part-header', 'part-regression'],
      ['item', 'references'],
    ],
  )

  const afterClose = toggleBookPart(afterOpen, part1Key)
  assert.equal(afterClose.size, 0)
})

test('search and tag filters auto-expand matching parts and omit zero-match parts', () => {
  // Searching for a chapter inside Part 1 auto-expands Part 1 and hides Part 2.
  const chapterMatch = visibleBookMembers('stats-book', sampleMultiPartBook, {
    expandedParts: new Set(),
    filtering: true,
    matches: m => m.title.toLowerCase().includes('markov'),
  })
  assert.deepEqual(
    chapterMatch.map(v => [v.role, v.member.name, v.expanded ?? null, v.childCount ?? null]),
    [
      ['part-header', 'part-calibration', true, 1],
      ['part-child', 'ch-markov', null, null],
    ],
  )

  // Matching a part title directly keeps that part row visible without leaking unmatched children.
  const partTitleMatch = visibleBookMembers('stats-book', sampleMultiPartBook, {
    expandedParts: new Set(),
    filtering: true,
    matches: m => m.title.toLowerCase().includes('regression'),
  })
  assert.deepEqual(
    partTitleMatch.map(v => [v.role, v.member.name, v.expanded ?? null, v.foldable ?? null]),
    [
      ['part-header', 'part-regression', false, false],
    ],
  )

  // Tag filter matching items in Part 2 + References shows only those matches with Part 2 auto-expanded.
  const tagged = new Set(['ch-ols', 'references'])
  const tagMatch = visibleBookMembers('stats-book', sampleMultiPartBook, {
    expandedParts: new Set(),
    filtering: true,
    matches: m => tagged.has(m.name),
  })
  assert.deepEqual(
    tagMatch.map(v => [v.role, v.member.name]),
    [
      ['part-header', 'part-regression'],
      ['part-child', 'ch-ols'],
      ['item', 'references'],
    ],
  )
})

test('clicking the part fold chevron toggles fold without opening the part page; clicking the title opens the page', async t => {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', { url: 'http://localhost/' })
  const before = Object.getOwnPropertyDescriptors(globalThis)
  Object.assign(globalThis, {
    React,
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const rootEl = dom.window.document.getElementById('root')!
  const root = createRoot(rootEl)
  t.after(() => {
    act(() => { root.unmount() })
    dom.window.close()
    for (const key of ['React', 'window', 'document', 'Element', 'HTMLElement', 'Event', 'IS_REACT_ACT_ENVIRONMENT']) {
      if (before[key]) Object.defineProperty(globalThis, key, before[key])
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  const opened: string[] = []
  const partKey = bookPartKey('stats-book', sampleMultiPartBook[2])
  function Harness() {
    const [expandedParts, setExpandedParts] = useState<Set<string>>(() => new Set())
    const expanded = expandedParts.has(partKey)
    return React.createElement(
      'div',
      {
        className: 'project-index-row book-child-row book-part-row book-part-row--foldable',
        onClick: () => opened.push('part-calibration'),
      },
      React.createElement(BookPartFoldButton, {
        partKey,
        partTitle: '1.1 Calibration',
        expanded,
        onToggle: key => setExpandedParts(prev => toggleBookPart(prev, key)),
      }),
      React.createElement('a', {
        href: '?project=part-calibration',
        onClick: (event: React.MouseEvent) => event.preventDefault(),
      }, '1.1 Calibration'),
    )
  }

  await act(async () => { root.render(React.createElement(Harness)) })
  const chevron = rootEl.querySelector<HTMLButtonElement>('button[data-book-part-fold]')!
  const link = rootEl.querySelector<HTMLAnchorElement>('a')!
  assert.equal(chevron.getAttribute('aria-expanded'), 'false')
  assert.equal(chevron.textContent, '▸')

  // Clicking the chevron unfolds the part and does NOT open the part page.
  await act(async () => { chevron.click() })
  assert.equal(chevron.getAttribute('aria-expanded'), 'true')
  assert.equal(chevron.textContent, '▾')
  assert.deepEqual(opened, [])

  // Clicking the part title opens the part page and leaves fold state untouched.
  await act(async () => { link.click() })
  assert.deepEqual(opened, ['part-calibration'])
  assert.equal(chevron.getAttribute('aria-expanded'), 'true')

  // Clicking the chevron again folds the part back without opening the page.
  await act(async () => { chevron.click() })
  assert.equal(chevron.getAttribute('aria-expanded'), 'false')
  assert.equal(chevron.textContent, '▸')
  assert.deepEqual(opened, ['part-calibration'])
})
