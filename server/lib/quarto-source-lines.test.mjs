import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { CHAPTER_CANDIDATES, resolveViewAnchors, selectViewBlocks } from '../../mcp-server/lib/document-view.mjs'
import { injectQuartoSourceLines, stampQuartoSourceLines } from './quarto-source-lines.mjs'

// Render-side source lines for quarto HTML.
//
// The editor coupling (FleetSourceEditorShape + htmlSourceAnchors) follows
// `data-source-line` anchors, and tlda's markdown renderer emits them — but
// stock quarto HTML carries none, so qmd coupling degraded to a no-op. This
// module stamps them at render time: sentinel comments injected into a copy
// of the qmd source (never the person's file), rendered once by quarto, then
// transferred onto blocks and stripped. These tests pin the contract: exact
// line numbers on 1:1 blocks, skips where injection would alter parsing, and
// a stamped page that matches its clean twin modulo the markers.

const SNACK = `# Snack

A paragraph here.

\`\`\`python
x = 1
\`\`\`
`

test('atx headings and plain paragraphs take trailing markers', () => {
  const { text, markers } = injectQuartoSourceLines(SNACK)
  assert.deepEqual(markers.map(m => m.line), [1, 3, 5])
  assert.match(text, /^# Snack <!--tlda:1-->$/m)
  assert.match(text, /^A paragraph here\. <!--tlda:3-->$/m)
})

test('front matter is never touched', () => {
  const src = `---\ntitle: Snack\nformat: html\n---\n\n# Snack\n`
  const { text, markers } = injectQuartoSourceLines(src)
  assert.deepEqual(markers.map(m => m.line), [6])
  assert.ok(!text.includes('tlda:1') && !text.includes('tlda:2'))
})

test('fences take an own-line marker before the block, never inside it', () => {
  const { text, markers } = injectQuartoSourceLines(SNACK)
  assert.ok(markers.some(m => m.line === 5 && m.mode === 'own-line'))
  const lines = text.split('\n')
  const fence = lines.findIndex(l => l.startsWith('```'))
  assert.equal(lines[fence - 1], '<!--tlda:5-->')
  assert.ok(!lines.slice(fence, fence + 3).some(l => l.includes('tlda:')))
})

test('tight lists, tables and div text mark while setext and div fences are skipped', () => {
  const src = `# T\n\n- alpha\n- beta\n\nSetext\n======\n\n| a |\n|---|\n| 1 |\n\n::: {.callout-note}\nBody.\n:::\n`
  const { text, markers } = injectQuartoSourceLines(src)
  // Tight items use spans and the table takes one marker for the entire
  // block. markdown-it reads the `:::` div (fences and
  // body together) as one paragraph; its body is marked, its fences are not.
  assert.deepEqual(markers.map(m => m.line), [1, 3, 4, 9, 14])
  assert.deepEqual(markers[3], { mode: 'own-line', line: 9, endLine: 11 })
  assert.match(text, /- alpha \[\]\{data-tlda-line="3"\}/)
  assert.match(text, /^::: \{\.callout-note\}$/m)
  assert.match(text, /^Body\. <!--tlda:14-->$/m)
  assert.match(text, /^:::$/m)
})

const table = '| Topic | Day |\n|---|---|\n| Sampling | Tuesday |'

test('table markers respect Pandoc block boundaries and stay out of nested tables', () => {
  for (const before of ['', 'Intro.\n\n', '::: {.callout-note}\n']) {
    const line = before.split('\n').length
    const marked = injectQuartoSourceLines(before + table, { fileIndex: 0 })
    assert.ok(marked.text.endsWith(`<!--tlda:${line}@0-->\n${table}`))
    assert.deepEqual(marked.markers.at(-1), { mode: 'own-line', line, endLine: line + 2 })
    assert.deepEqual(injectQuartoSourceLines(marked.text, { fileIndex: 0 }), marked)
  }
  assert.equal(injectQuartoSourceLines('Intro.\n' + table).text, 'Intro. <!--tlda:1-->\n' + table)
  assert.equal(injectQuartoSourceLines(table.replace(/^/gm, '> ')).markers.length, 0)
})

test('Quarto renders the same tables and view selects the caption and rows by interior lines', {
  skip: process.env.SKIP_QUARTO_RENDER_TESTS === '1',
}, t => {
  const dir = mkdtempSync(join(tmpdir(), 'quarto-tables-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const source = ['# Schedule', '', table, '', table, ': Dates {#tbl-dates}', '',
    table, '', ': Topics {#tbl-topics}', '', 'Intro.', table, ''].join('\n')
  const render = text => {
    writeFileSync(join(dir, 'index.qmd'), text)
    execFileSync('quarto', ['render', 'index.qmd', '--to', 'html', '--quiet'], { cwd: dir })
    return readFileSync(join(dir, 'index.html'), 'utf8')
  }
  const main = html => new JSDOM(html).window.document.querySelector('main')
  const clean = main(render(source))
  const { text, markers } = injectQuartoSourceLines(source)
  const ranges = { '': Object.fromEntries(markers.map(m => [m.line, m.endLine])) }
  const rendered = render(text)
  const stamped = main(stampQuartoSourceLines(rendered, { ranges }).html)
  const body = element => element.innerHTML.replace(/ data-source-(?:end-)?line="\d+"/g, '').replace(/\n+/g, '\n')
  assert.equal(body(stamped), body(clean))
  const blocks = [...stamped.querySelectorAll(CHAPTER_CANDIDATES)].map(el => ({
    tag: el.localName, text: el.textContent, sourceLine: Number(el.dataset.sourceLine),
    sourceEndLine: Number(el.dataset.sourceEndLine), sourceFile: el.dataset.sourceFile,
  }))
  const select = line => {
    const window = { startLine: line, endLine: line }
    const anchors = resolveViewAnchors(blocks, window)
    assert.equal(anchors.error, undefined)
    const selected = selectViewBlocks(blocks, window)
    assert.deepEqual(selected.blocks, blocks.slice(anchors.startIndex, anchors.endIndex))
    return selected.blocks.map(block => [block.tag, block.sourceLine, block.sourceEndLine])
  }
  assert.deepEqual(select(5), [['table', 3, 5]])
  assert.deepEqual(select(9), [['figcaption', 7, 10], ['table', 7, 10]])
  assert.deepEqual(select(14), [['figcaption', 12, 14], ['table', 12, 14]])
  assert.ok(stamped.querySelector('#tbl-dates.quarto-float[data-source-line="7"][data-source-end-line="10"]'))
  const included = main(stampQuartoSourceLines(rendered.replaceAll(/<!--tlda:(\d+)-->/g, '<!--tlda:$1@0-->'), {
    files: ['part.qmd'], ranges: { 'part.qmd': ranges[''] },
  }).html)
  for (const selector of ['#tbl-dates', '#tbl-dates figcaption', '#tbl-dates table']) {
    assert.equal(included.querySelector(selector).dataset.sourceFile, 'part.qmd')
  }
})

test('tight-list spans stamp individual fragments without changing list structure', () => {
  const source = '- First\n- Second\n'
  const marked = injectQuartoSourceLines(source, { fileIndex: 0 })
  assert.equal(injectQuartoSourceLines(marked.text, { fileIndex: 0 }).text, marked.text)
  const rendered = '<ul><li class="fragment">First <span data-tlda-line="1" data-tlda-file="0"></span></li><li class="fragment">Second <span data-tlda-line="2" data-tlda-file="0"></span></li></ul>'
  const result = stampQuartoSourceLines(rendered, { files: ['part.qmd'], ranges: { 'part.qmd': { 1: 1, 2: 2 } } })
  assert.equal(result.stamped, 2)
  assert.match(result.html, /<li class="fragment" data-source-line="2" data-source-end-line="2" data-source-file="part.qmd">Second<\/li>/)
  assert.doesNotMatch(result.html, /<p>|data-tlda|<span/)
})

test('an exercise written directly under its fence marks its first text line', () => {
  const src = `# T\n\n::: {#exr-2a .callout-exercise}\nSuppose n is 100.\nExplain why.\n\n*Tip*. Change the labels.\n:::\n`
  const { text, markers } = injectQuartoSourceLines(src)
  assert.deepEqual(markers.map(m => m.line), [1, 4, 7])
  assert.match(text, /^Explain why\. <!--tlda:4-->$/m)
  assert.match(text, /^\*Tip\*\. Change the labels\. <!--tlda:7-->$/m)
  assert.match(text, /^::: \{#exr-2a \.callout-exercise\}$/m)
})

test('nested fences are skipped; only top-level fences mark', () => {
  const src = `# T\n\n- item\n\n  \`\`\`python\n  x = 1\n  \`\`\`\n\n\`\`\`python\ny = 2\n\`\`\`\n`
  const { markers } = injectQuartoSourceLines(src)
  // The loose `- item` paragraph marks trailing; the nested fence is skipped.
  assert.deepEqual(markers.map(m => m.line), [1, 3, 9])
})

test('injection is idempotent: a killed render cannot double-mark', () => {
  const first = injectQuartoSourceLines(SNACK)
  const second = injectQuartoSourceLines(first.text)
  assert.equal(second.text, first.text)
  assert.deepEqual(second.markers, first.markers)
})

test('crlf sources mark the same lines with no carriage residue', () => {
  const { text, markers } = injectQuartoSourceLines('# T\r\n\r\nPara here.\r\n')
  assert.deepEqual(markers.map(m => m.line), [1, 3])
  assert.ok(!text.includes('\r'))
  assert.match(text, /^Para here\. <!--tlda:3-->$/m)
})

test('stamp transfers sentinels onto blocks and leaves no residue', () => {
  const marked = readFileSync(new URL('./fixtures/quarto-marked-snack.html', import.meta.url), 'utf8')
  const { html, stamped } = stampQuartoSourceLines(marked)
  // h1 <- inline sentinel, p <- inline sentinel, code scaffold div <-
  // standalone sentinel ahead of the fence.
  assert.equal(stamped, 3)
  assert.deepEqual([...html.matchAll(/data-source-line="(\d+)"/g)].map(m => m[1]), ['1', '3', '5'])
  assert.ok(!html.includes('tlda:'), 'sentinel comments must be fully stripped')
})

test('source spans retain the final source line for interior-line capture', () => {
  const { markers } = injectQuartoSourceLines('# Title\n\nFirst line\nsecond line\nthird line.\n')
  assert.deepEqual(markers.map(({ line, endLine }) => [line, endLine]), [[1, 1], [3, 5]])
  const { html } = stampQuartoSourceLines('<p>First line second line third line. <!--tlda:3--></p>', {
    ranges: { '': Object.fromEntries(markers.map(m => [m.line, m.endLine])) },
  })
  assert.match(html, /data-source-line="3" data-source-end-line="5"/)
})

test('own-line sentinel ahead of bare media output stamps the media, not the next heading', () => {
  // F1: an R plot renders as a lone <img> with no block wrapper. The cell's
  // own-line sentinel must land on that img; resolving past it stamps the
  // following slide's h2 (a false anchor) and costs the true heading line
  // its first-wins stamp. Measured on a reveal deck (lines 15/20).
  const html = `<!doctype html><html><body><div class="slides">`
    + `<section><h2>A plot <!--tlda:13--></h2><!--tlda:15-->`
    + `<img data-src="deck_files/figure-revealjs/plot-1.png"></section>`
    + `<section><h2>Third slide <!--tlda:20--></h2></section>`
    + `</div></body></html>`
  const { html: out, stamped, unstamped } = stampQuartoSourceLines(html)
  assert.equal(unstamped, 0)
  assert.equal(stamped, 3)
  assert.match(out, /<img[^>]*data-source-line="15"/)
  assert.match(out, /<h2[^>]*data-source-line="20">Third slide<\/h2>/)
  assert.ok(!out.includes('tlda:'), 'sentinel comments must be fully stripped')
})

test('an omitted cell cannot take the following heading source line', () => {
  const rendered = '<section><!--tlda:1248--><h2>Exercise <!--tlda:1288--></h2></section>'
  const { html, stamped, unstamped } = stampQuartoSourceLines(rendered, {
    ranges: { '': { 1248: 1257, 1288: 1288 } },
  })
  assert.match(html, /<h2 data-source-line="1288" data-source-end-line="1288">Exercise<\/h2>/)
  assert.equal(stamped, 1)
  assert.equal(unstamped, 1)
  assert.doesNotMatch(html, /tlda:|data-source-line="1248"/)
})

test('a block marker stops at an unstamped heading rather than inventing its line', () => {
  const { html, stamped, unstamped } = stampQuartoSourceLines(
    '<body><!--tlda:12--><section><h2>Unmapped title</h2><p>After.</p></section></body>',
  )
  assert.equal(stamped, 0)
  assert.equal(unstamped, 1)
  assert.doesNotMatch(html, /data-source-line|tlda:/)
})

test('a heading marker after inline math still stamps that heading', () => {
  const { html, stamped, unstamped } = stampQuartoSourceLines(
    '<h2><span class="math inline">x</span> <!--tlda:557--></h2><p>After.</p>',
  )
  assert.match(html, /<h2 data-source-line="557">/)
  assert.doesNotMatch(html, /<p[^>]*data-source-line/)
  assert.equal(stamped, 1)
  assert.equal(unstamped, 0)
})

test('stamp output matches the clean quarto render modulo markers', () => {
  const marked = readFileSync(new URL('./fixtures/quarto-marked-snack.html', import.meta.url), 'utf8')
  const clean = readFileSync(new URL('./fixtures/quarto-clean-snack.html', import.meta.url), 'utf8')
  const { html } = stampQuartoSourceLines(marked)
  const sig = (h) => signatureOf(h)
  assert.equal(sig(html), sig(clean))
})

function signatureOf(html) {
  // Scope to the document body: quarto embeds the input filename in <title>
  // and other chrome, which legitimately differs between the twins.
  const main = html.match(/<main[^>]*>([\s\S]*)<\/main>/)?.[1] ?? html
  const tags = [...main.matchAll(/<(h1|h2|h3|p|pre|li|ul|ol|table|thead|tbody|tr|td|th|blockquote|div|section|header|footer|figure|figcaption)(\s[^>]*)?>|<\/(h1|h2|h3|p|pre|li|ul|ol|table|thead|tbody|tr|td|th|blockquote|div|section|header|footer|figure|figcaption)>/g)]
    .map(m => m[0].replace(/\sdata-source-line="\d+"/g, ''))
  const texts = [...main.replace(/<[^>]+>/g, '\n').split('\n')].map(t => t.replace(/\s+/g, ' ')).filter(t => t.trim())
  return JSON.stringify({ tags, texts })
}

test('no sentinel lands inside an author comment left open across lines', () => {
  // A comment that starts mid-line and spans a blank line: markdown-it splits it
  // into paragraphs, and a sentinel inside would close it early, so the rest of
  // the comment would render as visible text.
  const src = 'Intro.\n\nText <!-- note\n\nstill note -->\n\nAfter.\n'
  const { text } = injectQuartoSourceLines(src)
  let open = false
  for (const m of text.matchAll(/<!--tlda:\d+-->|<!--|-->/g)) {
    if (m[0].startsWith('<!--tlda')) assert.equal(open, false, `sentinel inside a comment: ${JSON.stringify(text)}`)
    else open = m[0] === '<!--'
  }
  assert.match(text, /Intro\. <!--tlda:1-->/)
  assert.match(text, /After\. <!--tlda:7-->/)
})

test('display-math paragraphs get an own-line marker and labels stay last on their line', () => {
  const src = 'Intro.\n\nThe estimator is\n$$\nx\n$$\nso it is small.\n\n$$\ny = 1\n$$ {#eq-y}\n\nLast.\n'
  const { text } = injectQuartoSourceLines(src)
  assert.match(text, /<!--tlda:3-->\nThe estimator is/)
  assert.match(text, /<!--tlda:9-->\n\$\$\ny = 1\n\$\$ \{#eq-y\}\n/)
  assert.doesNotMatch(text, /\{#eq-y\} <!--/)
})

test('an included file marks under its index and stamps its own path', () => {
  const { text } = injectQuartoSourceLines('Included prose.\n', { fileIndex: 0 })
  assert.match(text, /^Included prose\. <!--tlda:1@0-->$/m)
  // A rerun strips its own marks first, so a killed render cannot double-mark.
  assert.equal(injectQuartoSourceLines(text, { fileIndex: 0 }).text, text)

  const html = '<body><p>Root prose. <!--tlda:1--></p><p>Included prose. <!--tlda:1@0--></p></body>'
  const { html: out, stamped } = stampQuartoSourceLines(html, { files: ['chapters/part.qmd'] })
  assert.equal(stamped, 2)
  assert.match(out, /<p data-source-line="1">Root prose\.<\/p>/)
  assert.match(out, /<p data-source-line="1" data-source-file="chapters\/part\.qmd">Included prose\.<\/p>/)
})

test('a marker for a file the stamp was not told about is not stamped', () => {
  const { html: out, stamped, unstamped } = stampQuartoSourceLines('<body><p>X <!--tlda:4@3--></p></body>')
  assert.equal(stamped, 0)
  assert.equal(unstamped, 1)
  assert.doesNotMatch(out, /data-source-line/)
})
