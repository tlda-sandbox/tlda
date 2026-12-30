/**
 * Unit and DOM tests for KaTeX math rendering and read-first `.tex` outlines
 * (`src/texOutlineMath.ts`, `src/TexOutlineEdit.tsx`, `src/TexOutlineView.tsx`).
 */
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { EditorState, Text } from '@codemirror/state'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import {
  findOutlineMathSpans,
  maskMathSpans,
  projectFromOutlineEndpoint,
  renderOutlineMathHtml,
} from '../src/texOutlineMath'

test('findOutlineMathSpans parses inline/display math while ignoring escaped dollars, inline code, and unmatched delimiters', () => {
  const sample = [
    '# Title with $\\hat P$ {#h1}',
    '- Compute $a * b$ and \\(x + y\\) for \\$5 (`$not_math$`). {#p1 .lead .locked}',
    '- Costs $5 and $10 with unmatched $open here. {#p2}',
    '- Single-line display: $$\\sum_{i=1}^n w_i = 1$$ and \\[z = 0\\]. {#p3}',
    '- $$ {#d1}',
    '  | \\hat P = \\sum_i w_i',
    '  | $$',
    '- Escaped backslash before math: \\\\$k$. {#p4}',
  ].join('\n')

  const spans = findOutlineMathSpans(sample)
  assert.deepEqual(
    spans.map(s => [s.tex, s.displayMode]),
    [
      ['\\hat P', false],
      ['a * b', false],
      ['x + y', false],
      ['\\sum_{i=1}^n w_i = 1', true],
      ['z = 0', true],
      ['\\hat P = \\sum_i w_i', true],
      ['k', false],
    ],
  )
  // Masked text preserves exact string length and line breaks so Markdown offsets match 1:1.
  const masked = maskMathSpans(sample, spans)
  assert.equal(masked.length, sample.length)
  assert.equal(masked.split('\n').length, sample.split('\n').length)
  assert.ok(!masked.includes('a * b'), 'math content is neutralized before Markdown emphasis parsing')
  assert.ok(masked.includes('`$not_math$`'), 'inline code span stays intact')
})

test('renderOutlineMathHtml expands paper preamble macros and projectFromOutlineEndpoint parses project slugs', () => {
  const html = renderOutlineMathHtml('\\myest', false, { '\\myest': '\\widehat{\\theta}' })
  assert.ok(html && html.includes('class="katex"'), 'renders KaTeX markup')
  assert.ok(html.includes('θ'), 'expands custom preamble macro')
  assert.equal(renderOutlineMathHtml('   ', false, {}), null)
  assert.equal(projectFromOutlineEndpoint('/api/projects/demo-paper/tex-outline'), 'demo-paper')
  assert.equal(projectFromOutlineEndpoint('/api/projects/my%20paper/tex-outline?file=a.tex'), 'my paper')
  assert.equal(projectFromOutlineEndpoint('/other/path'), null)
})

test('buildOutlineDecorations renders KaTeX without turning * inside $a * b$ into emphasis, and hides {#...} only in read mode', async t => {
  const beforeStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  })
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'katex/dist/katex.min.css') return { url: 'data:text/javascript,', shortCircuit: true }
      return next(specifier, context)
    },
  })
  t.after(() => {
    hooks.deregister()
    if (beforeStorage) Object.defineProperty(globalThis, 'localStorage', beforeStorage)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })

  const { buildOutlineDecorations } = await import('../src/TexOutlineEdit.tsx')
  const body = '# Intro $\\myop$ {#h1}\n- Keep *italic* and $a * b$ and \\$5 (`$code$`). {#p1 .lead .locked}\n'
  const doc = EditorState.create({ doc: body }).doc

  const readDecos = buildOutlineDecorations(doc, {
    reading: true,
    markdownInline: true,
    macros: { '\\myop': '\\operatorname{Var}' },
  })
  const readRanges: Array<{ from: number; to: number; cls?: string; widgetTex?: string; widgetHtml?: string; replaced?: boolean }> = []
  readDecos.between(0, doc.length, (from, to, value) => {
    const spec = value.spec as { class?: string; widget?: { tex?: string; html?: string } }
    readRanges.push({
      from,
      to,
      cls: spec.class,
      widgetTex: spec.widget?.tex,
      widgetHtml: spec.widget?.html,
      replaced: value.startSide > 0 || Boolean(spec.widget),
    })
  })

  // Math widgets rendered with custom preamble macro expanded.
  const mathWidgets = readRanges.filter(r => r.widgetTex)
  assert.deepEqual(mathWidgets.map(r => r.widgetTex), ['\\myop', 'a * b'])
  assert.ok(mathWidgets[0].widgetHtml?.includes('Var'), 'paper preamble macro expanded inside KaTeX widget')
  assert.ok(mathWidgets[1].widgetHtml?.includes('katex'), '$a * b$ rendered as KaTeX widget')

  // Only genuine `*italic*` gets Emphasis; `*` inside `$a * b$` is never styled as Emphasis.
  const emphasisMarks = readRanges.filter(r => r.cls === 'tex-outline-Emphasis')
  assert.equal(emphasisMarks.length, 1)
  assert.equal(body.slice(emphasisMarks[0].from, emphasisMarks[0].to), '*italic*')

  // Inline code `$code$` keeps InlineCode styling and is not turned into math.
  const codeMarks = readRanges.filter(r => r.cls === 'tex-outline-InlineCode')
  assert.equal(codeMarks.length, 1)
  assert.equal(body.slice(codeMarks[0].from, codeMarks[0].to), '`$code$`')

  // Read mode hides {#h1} and {#p1 .lead .locked}; zero cm-outline-id marks.
  assert.equal(readRanges.filter(r => r.cls === 'cm-outline-id').length, 0)

  // Edit mode exposes raw anchors (cm-outline-id) and renders zero KaTeX widgets.
  const editDecos = buildOutlineDecorations(doc, {
    reading: false,
    markdownInline: false,
    macros: { '\\myop': '\\operatorname{Var}' },
  })
  const editRanges: Array<{ cls?: string; widgetTex?: string }> = []
  editDecos.between(0, doc.length, (_from, _to, value) => {
    const spec = value.spec as { class?: string; widget?: { tex?: string } }
    editRanges.push({ cls: spec.class, widgetTex: spec.widget?.tex })
  })
  assert.equal(editRanges.filter(r => r.widgetTex).length, 0, 'edit mode shows raw LaTeX')
  assert.equal(editRanges.filter(r => r.cls === 'cm-outline-id').length, 2, 'edit mode exposes {#...} anchors')
})

test('TexOutlineView opens .tex read-first with preamble macros, guards Edit->Read discard, and hides Edit on read-only .qmd', async t => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === './TexOutlineView.css' || specifier === 'katex/dist/katex.min.css') {
        return { url: 'data:text/javascript,', shortCircuit: true }
      }
      if (specifier === './TexOutlineEdit') {
        return {
          shortCircuit: true,
          url: 'data:text/javascript,' + encodeURIComponent(
            `export function TexOutlineEdit({ draft, onChange, readOnly, reading, macros }) {
               return globalThis.React.createElement('div', {
                 className: 'tex-outline-editor',
                 'data-reading': String(Boolean(reading)),
                 'data-readonly': String(Boolean(readOnly)),
                 'data-has-macro': String(Boolean(macros && macros['\\\\paperhat'])),
               }, globalThis.React.createElement('textarea', {
                 'aria-label': 'Outline draft',
                 value: draft,
                 readOnly,
                 onChange: e => onChange(e.target.value),
               }))
             }`,
          ),
        }
      }
      return next(specifier, context)
    },
  })

  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' })
  Object.defineProperty(dom.window, 'innerWidth', { value: 1280, configurable: true })
  Object.defineProperty(dom.window, 'innerHeight', { value: 820, configurable: true })
  const before = Object.getOwnPropertyDescriptors(globalThis)

  const requestedUrls: string[] = []
  const fakeFetch = async (url: string) => {
    requestedUrls.push(url)
    if (url.includes('/api/projects/demo-katex/macros')) {
      return Response.json({ macros: { '\\paperhat': '\\widehat{P}' } })
    }
    if (url.includes('notes.qmd') || url.includes('plan.md')) {
      const file = url.includes('plan.md') ? 'scratch/plan.md' : 'notes.qmd'
      return Response.json({
        body: '# Notes {#h1}\n- Look at $\\paperhat$. {#p1}\n  - Nested detail. {#s1}\n',
        source: '# Notes\n- Look at $\\paperhat$.\n  - Nested detail.\n',
        spans: {},
        sections: [],
        meta: { project: 'demo-katex', file, expectedRevision: null, section: null, depth: file.endsWith('.md') ? 4 : 3, lock: 'none' },
        readOnly: true,
      })
    }
    return Response.json({
      body: '# Theorem {#h1}\n- Estimate $\\paperhat$. {#p1 .lead .locked}\n',
      source: '\\section{Theorem}\nEstimate $\\paperhat$.\n',
      spans: {},
      sections: [{ value: 'sec1', title: 'Theorem', rank: 1 }],
      meta: { project: 'demo-katex', file: 'paper.tex', expectedRevision: 'rev1', section: null, depth: 3, lock: 'moves' },
      readOnly: false,
    })
  }

  Object.assign(globalThis, {
    React,
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: fakeFetch,
  })

  t.after(() => {
    hooks.deregister()
    dom.window.close()
    for (const key of ['React', 'window', 'document', 'Element', 'HTMLElement', 'Event', 'KeyboardEvent', 'IS_REACT_ACT_ENVIRONMENT', 'fetch']) {
      if (before[key]) Object.defineProperty(globalThis, key, before[key])
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  const { openTexOutline } = await import('../src/TexOutlineView.tsx?katex-test')
  await act(async () => {
    openTexOutline({ endpoint: '/api/projects/demo-katex/tex-outline', file: 'paper.tex', editedBy: 'tester' })
  })

  const panel = dom.window.document.querySelector<HTMLElement>('.tex-outline-panel')!
  const editorWrap = () => panel.querySelector<HTMLElement>('.tex-outline-editor')!
  const modeBtn = () => panel.querySelector<HTMLButtonElement>('.tex-outline-mode-btn')

  // 1. Editable .tex opens read-first, with project preamble macros loaded and no edit footer.
  assert.equal(panel.dataset.mode, 'read')
  assert.equal(editorWrap().dataset.reading, 'true')
  assert.equal(editorWrap().dataset.readonly, 'true')
  assert.equal(editorWrap().dataset.hasMacro, 'true')
  assert.equal(panel.querySelector('footer'), null)
  assert.equal(modeBtn()?.textContent, 'Edit')

  // 2. Clicking Edit switches to edit mode, exposes edit footer, and switches label to Read.
  await act(async () => { modeBtn()!.click() })
  assert.equal(panel.dataset.mode, 'edit')
  assert.equal(editorWrap().dataset.reading, 'false')
  assert.equal(editorWrap().dataset.readonly, 'false')
  assert.equal(modeBtn()?.textContent, 'Read')
  assert.ok(panel.querySelector('footer')?.textContent?.includes('Lock text for moves'))

  // 3. Making an unsaved edit and clicking Read triggers inline discard confirmation.
  const textarea = panel.querySelector<HTMLTextAreaElement>('textarea')!
  const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')!.set!
  await act(async () => {
    setValue.call(textarea, '# Theorem {#h1}\n- Unsaved draft. {#p1 .lead .locked}\n')
    textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
  await act(async () => { modeBtn()!.click() })
  assert.equal(panel.dataset.mode, 'edit', 'stays in edit mode until discard is confirmed')
  assert.match(panel.querySelector('.tex-outline-confirm')?.textContent ?? '', /Discard unsaved outline edits\?/)

  // Confirming Discard returns to read mode and restores snapshot body.
  await act(async () => {
    const discardBtn = [...panel.querySelectorAll('button')].find(b => b.textContent === 'Discard')!
    discardBtn.click()
  })
  assert.equal(panel.dataset.mode, 'read')
  assert.equal(editorWrap().dataset.reading, 'true')
  assert.equal(panel.querySelector('footer'), null)
  assert.match(textarea.value, /Estimate \$\\paperhat\$/)

  // 4. Switching Depth while in edit mode resets cleanly back to read mode.
  await act(async () => { modeBtn()!.click() })
  assert.equal(panel.dataset.mode, 'edit')
  const depthSelect = panel.querySelector<HTMLSelectElement>('select[aria-label="Depth"]')!
  await act(async () => {
    depthSelect.value = '4'
    depthSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
  assert.equal(panel.dataset.mode, 'read', 'changing depth resets to read-first mode')

  // 5. Read-only .qmd opens in read mode (default depth 3) with preamble macros and NO Edit button.
  await act(async () => {
    openTexOutline({ endpoint: '/api/projects/demo-katex/tex-outline', file: 'notes.qmd', editedBy: 'tester' })
  })
  assert.equal(panel.dataset.mode, 'read')
  assert.equal(editorWrap().dataset.reading, 'true')
  assert.equal(editorWrap().dataset.hasMacro, 'true')
  assert.equal(modeBtn(), null, 'read-only .qmd has no Edit toggle button')
  assert.equal(panel.querySelector('footer'), null)
  assert.match(requestedUrls.at(-1) ?? '', /file=notes\.qmd&depth=3&/)

  // 6. Markdown outline (.md) defaults to depth 4 so nested bullets show without &depth=4.
  await act(async () => {
    openTexOutline({ endpoint: '/api/projects/demo-katex/tex-outline', file: 'scratch/plan.md', editedBy: 'tester' })
  })
  assert.match(requestedUrls.at(-1) ?? '', /file=scratch%2Fplan\.md&depth=4&/)
  assert.equal(panel.querySelector<HTMLSelectElement>('select[aria-label="Depth"]')?.value, '4')

  // Clean up singleton panel.
  await act(async () => {
    panel.querySelector<HTMLButtonElement>('button[aria-label="Close outline"]')!.click()
  })
  assert.equal(dom.window.document.querySelector('.tex-outline-panel'), null)
})

test('outlineRowSourceLine, outlineRowLineForSourceLine, and jump/active decorations map accurately', async () => {
  const {
    buildOutlineDecorations,
    outlineRowLineForSourceLine,
    outlineRowSourceLine,
  } = await import('../src/TexOutlineEdit.tsx')
  const source = [
    '\\section{Intro}',
    'First sentence.',
    'Second sentence.',
    '\\section{Proof}',
    'Detail.',
  ].join('\n')
  const body = [
    '# Intro {#s1}',
    '- First sentence. {#p1 .lead}',
    '  | continued quote',
    '- Second sentence. {#p2}',
    '- Unmapped row',
    '# Proof {#s2}',
  ].join('\n')
  const snapshot = {
    body,
    source,
    spans: {
      s1: [0, source.indexOf('\\section{Proof}')] as [number, number],
      p1: [source.indexOf('First'), source.indexOf('Second')] as [number, number],
      p2: [source.indexOf('Second'), source.indexOf('\\section{Proof}')] as [number, number],
      s2: [source.indexOf('\\section{Proof}'), source.length] as [number, number],
    },
    sections: [],
    meta: { project: 'demo', file: 'paper.tex', expectedRevision: null, section: null, depth: 3, lock: 'none' as const },
    readOnly: false,
  }
  const doc = Text.of(body.split('\n'))

  assert.equal(outlineRowSourceLine(snapshot, doc, 1), 1)
  assert.equal(outlineRowSourceLine(snapshot, doc, 2), 2)
  assert.equal(outlineRowSourceLine(snapshot, doc, 3), 2, 'continuation line maps to parent row')
  assert.equal(outlineRowSourceLine(snapshot, doc, 4), 3)
  assert.equal(outlineRowSourceLine(snapshot, doc, 5), null, 'row without id/span does not jump')
  assert.equal(outlineRowSourceLine(snapshot, doc, 6), 4)

  // Deepest/narrowest row wins when section and sentence spans overlap.
  assert.equal(outlineRowLineForSourceLine(snapshot, doc, 2), 2)
  assert.equal(outlineRowLineForSourceLine(snapshot, doc, 3), 4)
  assert.equal(outlineRowLineForSourceLine(snapshot, doc, 4), 6)
  assert.equal(outlineRowLineForSourceLine(snapshot, doc, 99), null)

  const readJumpDecos = buildOutlineDecorations(doc, {
    reading: true,
    markdownInline: false,
    jumpableIds: new Set(['s1', 'p1', 'p2', 's2']),
    activeRowLineNumber: 2,
  })
  const linesWithClass = (decos: typeof readJumpDecos, cls: string) => {
    const hits: number[] = []
    decos.between(0, doc.length, (from, _to, deco) => {
      const lineClass = deco.spec.class
      if (typeof lineClass === 'string' && lineClass.split(' ').includes(cls)) hits.push(doc.lineAt(from).number)
    })
    return hits
  }
  assert.deepEqual(linesWithClass(readJumpDecos, 'tex-outline-jumpable'), [1, 2, 3, 4, 6])
  assert.deepEqual(linesWithClass(readJumpDecos, 'tex-outline-active'), [2, 3])

  const editDecos = buildOutlineDecorations(doc, {
    reading: false,
    markdownInline: false,
    jumpableIds: new Set(['s1', 'p1', 'p2', 's2']),
    activeRowLineNumber: 2,
  })
  assert.deepEqual(linesWithClass(editDecos, 'tex-outline-jumpable'), [], 'edit mode does not mark rows as click-to-jump')

  const unmappedDecos = buildOutlineDecorations(doc, {
    reading: true,
    markdownInline: false,
  })
  assert.deepEqual(linesWithClass(unmappedDecos, 'tex-outline-jumpable'), [], 'unmapped files show no jumpable cursor')
})
