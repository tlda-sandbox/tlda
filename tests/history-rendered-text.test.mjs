import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { positionedPage, renderedSpan } from '../server/lib/history-rendered-text.mjs'
import { placeProse } from '../server/lib/prose-placement.mjs'

// Synthetic one-rectangle font, 500-unit advances in a 1000-unit em.
// No paper fonts or text are needed to exercise real WOFF2 metrics.
const font = readFileSync(new URL('./fixtures/history-test-advance.woff2', import.meta.url)).toString('base64')
function svg(runs) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-72 -72 612 792"><style>
@font-face{font-family:Probe;src:url(data:application/x-font-woff2;base64,${font}) format('woff2');}
text.f1 {font-family:Probe;font-size:10px}</style><g id="page">${runs.map(([x,y,word]) =>
    `<text class="f1" x="${x}" y="${y}">${word}</text>`).join('')}</g></svg>`
}
function span(page, line, word, ys, source = line) {
  const colStart = line.indexOf(word)
  return renderedSpan(positionedPage(page), source, line, { colStart, colEnd: colStart + word.length },
    ys.map(y => ({ y: y * 72.27 / 72 })))
}

test('a phrase uses its measured substring, including the advance inside a text run', () => {
  assert.deepEqual(span(svg([[12,18,'First,'],[45,18,'copper,'],[84,18,'orbit']]),'{First, copper, orbit}',', copper,',[18]),
    [{ y:18, xStart:37, xEnd:80 }])
})

test('a repeated deletion is identified by its unique context and split at the actual wrap', () => {
  const source = 'north on it again\nsouth on it once'
  const page = svg([[10,8,'north'],[39,8,'on'],[-9,20,'it'],[5,20,'again'],
    [10,40,'south'],[39,40,'on'],[52,40,'it'],[66,40,'once']])
  assert.deepEqual(span(page,source.split('\n')[0],'on it',[8,20],source),
    [{y:8,xStart:39,xEnd:49},{y:20,xStart:-9,xEnd:1}])
  assert.throws(() => span(page,'on it','on it',[8,20],source), /unique/)
})

test('same words in two renders retain their own horizontal position and baseline', () => {
  for (const [x,y] of [[11,27],[63,42]]) {
    const page = svg([[x,y,'added'],[x+29,y,'piece']])
    assert.deepEqual(span(page,'added piece','added',[y]),[{ y,xStart:x,xEnd:x+25 }])
    assert.throws(() => span(page,'added piece','added',[100]), /baseline/)
  }
})

test('missing words, ambiguous rendering and a missing word break cannot yield a mark', () => {
  const pg = svg([[0,0,'a'],[10,0,'rat'],[0,20,'a'],[10,20,'rat']])
  assert.throws(() => span(pg,'a rat','rat',[0,20]), /unique/)
  assert.throws(() => span(pg,'a cat','cat',[0,20]), /unique/)
  assert.throws(() => span(svg([[0,0,'a'],[300,0,'rat']]),'a rat','a rat',[0]), /unique/)
  const covered = svg([[0,0,'rat']]).replace('</g>', '<rect x="0" y="-10" width="50" height="15"/></g>')
  assert.throws(() => span(covered,'rat','rat',[0]), /intersects/)
  assert.throws(() => span(svg([[0,0,'muskrat']]),'rat','rat',[0]), /unique/)
  assert.throws(() => span(svg([[0,0,'arat']]),'a rat','rat',[0]), /unique/)
})

test('unsupported transforms, competing font styles and absent font data refuse geometry', () => {
  const page = svg([[12,12,'abc']])
  for (const invalid of [page.replace('<g id', '<g transform="scale(2)" id'),
    page.replace('</style>','text.f1 {font-family:Probe;font-size:18px}</style>'),
    page.replace('font-family:Probe;src:', 'font-family:Other;src:')]) assert.throws(() => positionedPage(invalid))
})

test('measured typeset punctuation, complete ligatures and a discretionary hyphen keep their original glyph boxes', () => {
  const line = "Calf's shelf---a gift from saffron."
  const pg = svg([[10,8,'Calf’s'],[44,8,'shelf—a'],[84,8,'gift'],[108,8,'from'],[132,8,'saﬀ-'],[10,20,'ron.']])
  assert.deepEqual(span(pg,line,line,[8,20]),[
    {y:8,xStart:10,xEnd:152},{y:20,xStart:10,xEnd:30},
  ])
  assert.throws(() => span(pg,line,'saf',[8,20]), /unique/)
  assert.throws(() => span(pg.replace('saﬀ-', 'saﬀ,'),line,line,[8,20]), /unique/)
  assert.throws(() => span(pg,line,line,[8]), /baseline/)
})

test('the owning native baseline can distinguish two printed copies but a tie refuses both', () => {
  const pg = svg([[10,8,'amber'],[39,8,'box'],[10,24,'amber'],[39,24,'box']])
  assert.deepEqual(span(pg,'amber box','amber',[24]),[{y:24,xStart:10,xEnd:35}])
  assert.throws(() => span(pg,'amber box','amber',[8,24]), /unique/)
  assert.throws(() => span(svg([[10,8,'amber'],[39,8,'box'],[70,8,'amber'],[99,8,'box']]),'amber box','amber',[8]), /unique/)
  const uncertain = svg([[10,8,'amber'],[39,8,'box'],[10,24,'amber'],[37,24,'box']])
  assert.throws(() => span(uncertain,'amber box','amber',[8,24]), /unique/)
  const partial = svg([[10,8,'saffron'],[49,8,'drops'],[10,24,'saﬀron'],[44,24,'drops']])
  assert.throws(() => span(partial,'saffron drops','saf',[8,24]), /unique/)
})

test('a tightly justified row needs complete literal text and a native x anchor in each uncertain gap', () => {
  const line = 'tile pin amber', info = {colStart:5,colEnd:8}
  const runs = [[0,8,'tile'],[22,8,'pin'],[39,8,'amber']]
  const p = positionedPage(svg(runs),1)
  const points = [21,38].map(x=>({page:1,x:x*72.27/72,y:8*72.27/72}))
  assert.deepEqual(renderedSpan(p,line,line,info,points),[{page:1,y:8,xStart:22,xEnd:37}])
  for (const invalid of [points.slice(0,1),points.map(r=>({...r,x:r.x+20})),points.map(r=>({...r,y:r.y+20}))]) {
    assert.throws(() => renderedSpan(p,line,line,info,invalid))
  }
  assert.throws(() => renderedSpan(positionedPage(svg([...runs,[70,8,'extra']]),1),line,line,info,points))
  assert.throws(() => renderedSpan(p,line+'\n'+line,line,info,points))
  const afterUnicode = '🍀{}'+line
  const at = afterUnicode.indexOf('pin')
  assert.deepEqual(renderedSpan(p,afterUnicode,afterUnicode,{colStart:at,colEnd:at+3},points),
    [{page:1,y:8,xStart:22,xEnd:37}])
  const wrapped = 'headtile pin amber'
  const wrappedInfo = {colStart:9,colEnd:12}
  const wrappedPage = word => positionedPage(svg([[10,4,word],...runs]),1)
  assert.deepEqual(renderedSpan(wrappedPage('head-'),wrapped,wrapped,wrappedInfo,points),
    [{page:1,y:8,xStart:22,xEnd:37}])
  assert.throws(() => renderedSpan(wrappedPage('tail-'),wrapped,wrapped,wrappedInfo,points))
})

test('a split source line keeps each measured fragment on its own page', async () => {
  const { renderedSpanOnPages } = await import('../server/lib/history-rendered-text.mjs')
  const line = 'amber box silver tray'
  const pages = [positionedPage(svg([[10,24,'amber'],[39,24,'box']]),1),
    positionedPage(svg([[20,8,'silver'],[54,8,'tray']]),2)]
  const records = [{page:1,y:24*72.27/72},{page:2,y:8*72.27/72}]
  const place = (layouts,info,recs=records) => renderedSpanOnPages(layouts,line,line,info,recs)
  assert.deepEqual(place(pages,{colStart:6,colEnd:16}),[
    {page:1,y:24,xStart:39,xEnd:54},{page:2,y:8,xStart:20,xEnd:50},
  ])
  assert.deepEqual(place(pages,{colStart:17,colEnd:21}),[{page:2,y:8,xStart:54,xEnd:74}])
  assert.throws(() => place(pages.slice(0,1),{colStart:6,colEnd:16}), /missing.*2/)
  assert.throws(() => place([pages[0],positionedPage(svg([[20,8,'silver'],[54,8,'tray']]),3)],
    {colStart:6,colEnd:16},[records[0],{...records[1],page:3}]), /unique/)
  const repeat = [1,2].map(page => positionedPage(svg([[10,8,'amber'],[39,8,'box']]),page))
  const atEight = [1,2].map(page => ({page,y:8*72.27/72}))
  assert.throws(() => renderedSpanOnPages(repeat,'amber box','amber box',{colStart:0,colEnd:5},atEight), /unique/)
})

test('paper Review retries only the source ranges whose measured page was missing', async () => {
  const text = 'amber\nsilver\ncopper'
  const spans = [{ from: 0, to: 12 }, { from: 13, to: 19 }]
  const records = [1, 2, 3].map(line => ({ page: line, line, x: 0, y: 24 * 72.27 / 72 }))
  const page = word => Buffer.from(svg([[10, 24, word]]))
  const silver = page('silver')
  const sha256 = createHash('sha256').update(silver).digest('hex')
  const first = await placeProse(text, spans, records, async number => {
    if (number === 1) return page('amber')
    if (number === 2) throw Object.assign(new Error('missing SVG'), { code: 'ENOENT' })
    return Buffer.from('unsupported layout')
  })
  assert.deepEqual(first[0].rows.map(row => row.page), [1])
  assert.deepEqual(first[0].pending, [{ page: 2, from: 6, to: 12 }])
  assert.deepEqual(first[1], { rows: [], pending: [] })

  const reads = []
  const readPage = async number => { reads.push(number); return silver }
  const retry = { page: 2, sha256 }
  const placed = await placeProse(text, spans, records, readPage, retry)
  assert.deepEqual(reads, [2])
  assert.deepEqual(placed[0].rows, [{ page: 2, y: 24, xStart: 10, xEnd: 40, sha256 }])
  assert.deepEqual(placed[1].rows, [])
  const changed = await placeProse(text, spans, records, readPage, { ...retry, sha256: 'a'.repeat(64) })
  assert.deepEqual(changed[0], { rows: [], pending: [] })
})

test('what draws nothing is passed over, and a figure lends its page no text or positions', () => {
  const page = svg([[12,18,'First'],[45,18,'copper']])
  const same = (changed, message) => assert.deepEqual(positionedPage(changed, 1).glyphs.map(({ c, x, y }) => [c, x, y]),
    positionedPage(page, 1).glyphs.map(({ c, x, y }) => [c, x, y]), message)
  same(page.replace('<style>', "<defs><view id='loc7' viewBox='14.3998 56.2154 439.976 646.044'/></defs><style>"), 'link targets')
  const figure = (at, label = 'copper', id = 'figclip1') => page.replace('</g></svg>', `<g transform="translate(${at},9) scale(0.5)"><defs><clipPath id="${id}"><rect x="0" y="0" width="648" height="87"/></clipPath></defs><g clip-path="url(#${id})"><style>.t{font:9px serif}</style><polyline points="1,2 3,4"/><circle cx="1" cy="2" r="3"/><text x="45" y="18">${label}</text></g></g></g></svg>`)
  same(figure(50), 'a figure from R')
  same(page.replace('</g></svg>', '<path d="M0 0L9 9"/><g fill="#f00"></g></g></svg>'), 'a loose drawing')
  assert.deepEqual(span(figure(50), 'First copper', 'copper', [18]), [{ y: 18, xStart: 45, xEnd: 75 }])
  const digest = markup => positionedPage(markup, 1).items.find(item => item.figure).figure
  assert.equal(digest(figure(50)), digest(figure(80, 'copper', 'figclip4')), 'the same figure somewhere else on another page')
  assert.notEqual(digest(figure(50)), digest(figure(50, 'silver')))
})
