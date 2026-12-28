import assert from 'node:assert/strict'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import path from 'node:path'
import test from 'node:test'
import { Marked } from 'marked'
import { JSDOM } from 'jsdom'
import { checkChatRender } from '../shared/chat-render-check.mjs'
import { comparisonMessage, printedNames } from '../shared/compare-text.mjs'
import { renderMarkdownColumnHtml } from '../server/lib/build-markdown.mjs'

const repoRoot = path.resolve(import.meta.dirname, '..')

registerHooks({
  load(url, context, next) {
    if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true }
    return next(url, context)
  },
})
const { window } = new JSDOM('<!doctype html>', { url: 'http://localhost/' })
window.__TLDA_CONFIG__ = {
  name: 'test',
  database: { http: 'http://test.invalid', ws: 'ws://test.invalid' },
  store: { http: 'http://test.invalid', ws: 'ws://test.invalid' },
  licenseKey: '',
  pages: 'store',
}
Object.assign(globalThis, { window, document: window.document, localStorage: window.localStorage })
const realSetInterval = globalThis.setInterval
globalThis.setInterval = () => ({})
const { bindChatProposal, renderMarkdown, esc } = await import('../src/fleet/utils.mjs')
globalThis.setInterval = realSetInterval
window.marked = new Marked()

function render(source) {
  const body = document.createElement('div')
  body.innerHTML = renderMarkdown(esc(source), {})
  return body
}

test('only complete chat proposals share a comparison slot, using the sender’s math', () => {
  const pair = ['```proposal', '**New** $\\thing$', '--- original ---', '*Old* $x$', '```'].join('\n')
  const body = document.createElement('div')
  const chat = source => renderMarkdown(esc(source), { '\\thing': 'z' }, { proposals: true })
  body.innerHTML = chat(['Context', pair, 'In between', pair, 'After'].join('\n\n'))
  assert.equal(body.querySelectorAll('.chat-proposal').length, 2)
  for (const block of body.querySelectorAll('.chat-proposal')) {
    assert.deepEqual([...block.querySelectorAll('button')].map(b => b.textContent), ['Proposal', 'Original'])
    assert.equal(block.querySelector('.chat-proposed strong').textContent, 'New')
    assert.equal(block.querySelector('.chat-original em').textContent, 'Old')
    assert.equal(block.querySelector('.chat-proposed .katex-html').textContent, 'z')
    assert.equal(block.querySelector('.chat-original .katex-html').textContent, 'x')
  }
  assert.match(body.textContent, /Context.*In between.*After/s)
  body.innerHTML = chat(pair.replace('--- original ---', '--- alternative ---\nAnother *take*\n--- original ---'))
  assert.deepEqual([...body.querySelectorAll('button')].map(b => b.textContent), ['A', 'B', 'Original'])
  assert.equal(body.querySelector('.chat-alternative em').textContent, 'take')
  const math = pair.replace('\\thing', '\\hat{x}')
  assert.deepEqual(checkChatRender(math, {}).validity, [])
  assert.match(checkChatRender(math.replace('$x$', '$x_{$'), {}).validity[0], /LaTeX parse error/)
  assert.match(checkChatRender(math.replace('proposal', 'text'), {}).validity[0], /LaTeX in a code block/)
  assert.ok(render(pair).querySelector('pre'))
  for (const code of [pair.replace('*Old* $x$', ''), pair.replace('--- original ---', ''), pair.replace('proposal', 'text')]) {
    assert.equal(chat(code), renderMarkdown(esc(code), { '\\thing': 'z' }))
  }
})

test('Original stays selected after release and blur until another take is selected', () => {
  const single = ['```proposal', 'First', '--- original ---', 'Old', '```'].join('\n')
  const double = single.replace('First', 'First\n--- alternative ---\nSecond')
  const body = document.createElement('div')
  body.innerHTML = renderMarkdown(esc(single + '\n\n' + double), {}, { proposals: true })
  const blocks = [...body.querySelectorAll('.chat-proposal')]
  const controller = new window.AbortController()
  for (const block of blocks) bindChatProposal(block, controller.signal)
  const choose = (block, take) => {
    const button = block.querySelector(`button[data-take="${take}"]`)
    assert.doesNotMatch(button.getAttribute('aria-label') || '', /hold/i)
    button.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true }))
    button.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true }))
    button.click()
    button.dispatchEvent(new window.Event('blur'))
    assert.equal(block.dataset.show, take)
    assert.deepEqual([...block.querySelectorAll('[aria-pressed="true"]')], [button])
  }
  const [one, two] = blocks
  choose(two, 'b')
  choose(two, 'original')
  choose(one, 'original')
  choose(one, 'a')
  assert.equal(two.dataset.show, 'original')
  choose(two, 'b')
  choose(two, 'original')
  choose(two, 'a')
  controller.abort()
})

test('chat and its send-time check recognize the same inline and display math', () => {
  const valid = String.raw`**Odds \(\gamma(X)\)**, \(\mathrm{E}_1(\gamma v_0)\) and \(v_0\).

\[
\frac{V_{\text{selective}}}{V_{\text{random}}}
\]` + '\n\nLiteral ``use ` and $\\notACommand$ and \\(f(x)\\)``.'
  const body = render(valid)
  assert.deepEqual(checkChatRender(valid, {}).validity, [])
  assert.deepEqual([...body.querySelectorAll('.katex[data-md-core], .katex-display')].map(node => node.dataset.mdCore), [
    String.raw`\gamma(X)`, String.raw`\mathrm{E}_1(\gamma v_0)`, 'v_0',
    '\n' + String.raw`\frac{V_{\text{selective}}}{V_{\text{random}}}` + '\n',
  ])
  assert.equal(body.querySelectorAll('.katex-display').length, 1)
  assert.equal(body.querySelector('code').textContent, 'use ` and $\\notACommand$ and \\(f(x)\\)')
  const sourceColumn = document.createElement('div')
  sourceColumn.innerHTML = renderMarkdownColumnHtml({ source: valid, title: 'Math source' })
  assert.equal(sourceColumn.querySelectorAll('.katex').length, 4)
  assert.equal(sourceColumn.querySelector('code').textContent, body.querySelector('code').textContent)

  const invalid = String.raw`Test \(f(x_{)\), then $x$.`
  assert.match(checkChatRender(invalid, {}).validity[0], /LaTeX parse error/)
  assert.equal(render(invalid).querySelector('.math-inline').textContent, 'f(x_{)')
  assert.equal(render(invalid).querySelector('.katex').dataset.mdCore, 'x')

  const glued = 'word$x$ and $y$2'
  assert.equal(render(glued).querySelectorAll('.katex').length, 0)
  assert.equal(checkChatRender(glued, {}).validity.filter(warning => warning.includes('delimiter glued')).length, 2)
})

test('chat markdown renders deliberate deletions and keeps other tildes literal', () => {
  for (const input of [
    'see ~/a and (~/b)',
    'foo ~bar~ baz',
    'a~b~c',
    'takes ~5 minutes (~10 seconds)',
    '~50~',
    'in prose ~~~leave this~~~ alone',
    String.raw`Keep \~~escaped\~~ and ~~unpaired`,
    '`~~sample~~` and $a~~b$',
  ]) {
    assert.equal(render(input).querySelector('del'), null, input)
  }

  const struck = render('~~actual strike~~ and see ~/a and (~/b)')
  assert.equal(struck.querySelector('del').textContent, 'actual strike')
  assert.match(struck.textContent, /see ~\/a and \(~\/b\)/)
})

test('an edit can delete just an equation or put a bold replacement beside a deletion', () => {
  const footnote = render(String.raw`$\mu_i=Y_i(0)$ and ~~$\varepsilon_i=0$~~ **the residual $\varepsilon_i$ is zero**.`)
  assert.equal(footnote.querySelector('del .katex').dataset.mdCore, String.raw`\varepsilon_i=0`)
  assert.equal(footnote.querySelector('strong .katex').dataset.mdCore, String.raw`\varepsilon_i`)
  const mathStrike = 'del [data-md-core] .katex-html > .base'
  const appCss = fs.readFileSync(path.join(repoRoot, 'src/App.css'), 'utf8')
  assert.match(appCss.split(`${mathStrike}::after`)[1]?.split('}')[0] ?? '', /border-top: 1px solid currentColor/)
  const bases = [...footnote.querySelectorAll(mathStrike)]
  const struckEquations = new Set(bases.map(base => base.closest('[data-md-core]').dataset.mdCore))
  assert.deepEqual(struckEquations, new Set([String.raw`\varepsilon_i=0`]))

  const punctuation = render('~~is~~**,**')
  assert.equal(punctuation.querySelector('del + strong').textContent, ',')
})

test('a long deletion keeps every equation inside the struck passage', () => {
  const passage = render(String.raw`~~The theorem states bias negligibility directly. The bound $|\overline{\mathrm{bias}}|=O\{1/T_e(\mathcal{F}_{T_0})\}$ gives the sufficient condition $T_e(\mathcal{F}_{T_0})^2 \gg n\bar\pi$: the effective number of periods must grow faster than the square root of the expected number of treated units. The requirement is weakest where the treated group is small, and tightens as that group grows.~~ In practice, the percentiles of the bootstrap distribution $\{\hat\tau^*\}$ give confidence intervals for $\tau$ in the standard way.`)
  assert.equal(passage.querySelectorAll('del .katex').length, 2)
  assert.equal(passage.querySelectorAll('.katex').length, 4)
  assert.match(passage.querySelector('del').textContent, /^The theorem states.*that group grows\.$/s)
})

test('deleting a suffix including its leading space leaves intervening sections intact', () => {
  const passage = render([
    '> Keep $x$~~ (old citation)~~. Keep this~~ extra clause~~ **instead**.',
    '',
    '> Keep the conclusion~~ (old reference)~~.',
    '',
    '## Next section',
    '',
    '- **Keep this heading**',
    '  > Keep this paragraph.',
    '',
    '- Appendix',
    '  > Keep this~~ (old note)~~.',
  ].join('\n'))
  assert.deepEqual([...passage.querySelectorAll('del')].map(d => d.textContent),
    [' (old citation)', ' extra clause', ' (old reference)', ' (old note)'])
  assert.equal(passage.querySelector('h2 del, del strong, del .katex'), null)
  assert.doesNotMatch(passage.textContent, /~~/)
})

test('deletions cross soft breaks, paragraphs and display math while preserving Markdown', () => {
  const passage = render([
    'Keep ~~delete `~~literal~~` and *emphasis*',
    'on a second line.',
    '',
    '$$',
    String.raw`a~+~b`,
    '$$',
    '',
    'Finish with **bold text**.~~ **Then add this.**',
  ].join('\n'))
  assert.equal(passage.querySelector('p del code').textContent, '~~literal~~')
  assert.equal(passage.querySelector('p del em').textContent, 'emphasis')
  assert.ok(passage.querySelector('p del br'))
  assert.ok(passage.querySelector(':scope > del > .katex-display'))
  assert.equal(passage.querySelector('p del strong').textContent, 'bold text')
  assert.equal(passage.querySelector('p > strong').textContent, 'Then add this.')

  const fallback = render('~~First paragraph.\n\nSecond paragraph has no closing delimiter.')
  assert.equal(fallback.querySelector('del'), null)
  assert.equal(fallback.querySelector('p').textContent, '~~First paragraph.')

  assert.ok(render('~~$$x^2$$~~').querySelector(':scope > del > .katex-display'))
  assert.ok(render('Before\n\n~~$x^2$~~\n\nAfter').querySelector('p > del > .katex'))
})

test('KaTeX fraction bar floor uses !important to override KaTeX inline border-bottom-width', () => {
  const appCss = fs.readFileSync(path.join(repoRoot, 'src/App.css'), 'utf8')
  assert.match(appCss, /\.katex\s+\.frac-line[\s\S]*?border-bottom-width:\s*max\(0\.04em,\s*1px\)\s*!important;/)

  const buildMd = fs.readFileSync(path.join(repoRoot, 'server/lib/build-markdown.mjs'), 'utf8')
  assert.match(buildMd, /\.katex\s+\.frac-line[\s\S]*?border-bottom-width:\s*max\(0\.04em,\s*1px\)\s*!important;/)
})

test('The page header reports plain-English read-only status with the failure reason instead of opaque filing jargon', () => {
  const htmlPage = fs.readFileSync(path.join(repoRoot, 'src/shapes/appReaderHost.tsx'), 'utf8')
  assert.doesNotMatch(htmlPage, /Preview · Filing unconfirmed/)
  assert.match(htmlPage, /markdownPartError/)
  assert.match(htmlPage, /Read-only copy of clicked file/)
})

test('compare inline diff renders cut and added display math cleanly in chat without leaking delimiters or TeX directives', () => {
  const names = printedNames([], [{ 'prop:bal': { number: '1', envName: 'Proposition' } }])
  const beforeTex = [
    '\\sloppy',
    '\\paragraph{Data structure.}',
    'We observe $i = 1, \\dots, n$.',
    '\\begin{equation}\\begin{split} a &= b \\\\ c &= d \\end{split}\\end{equation}',
    '\\begin{proposition}\\label{prop:bal}',
    'Weights sum to one.',
    '\\end{proposition}',
  ].join('\n')
  const afterTex = [
    '\\sloppy',
    '\\paragraph{Data structure.}',
    'We observe $i = 1, \\dots, n$.',
    '\\begin{proposition}\\label{prop:bal}',
    'Weights sum to one. This holds uniformly.',
    '\\begin{equation} e = f \\end{equation}',
    '\\end{proposition}',
  ].join('\n')
  const msg = comparisonMessage({
    file: 'sections/setup.tex', line: 14, why: 'Swap the display equation.',
    versions: [], now: beforeTex, option: afterTex, names, editsHref: '/?project=garden&edits=slot-1',
  })
  assert.deepEqual(checkChatRender(msg, {}).validity, [])
  const rendered = render(msg)
  assert.doesNotMatch(rendered.textContent, /~~|\*\*|\\sloppy|\\paragraph|\\begin\{proposition\}|\.\./)
  assert.ok(rendered.querySelector('del .katex-display'), 'cut display equation is struck through')
  assert.ok(rendered.querySelector('strong .katex-display'), 'added display equation is wrapped cleanly')
  assert.match(rendered.textContent, /Proposition 1\./)
  assert.match(rendered.textContent, /§ Data structure\./)
})
