import test from 'node:test'
import assert from 'node:assert/strict'
import { isNoteFile, readNoteFile, writeNoteFile } from '../file.mjs'
import { idIn, leftOver, outgoing, withoutPictures } from '../outgoing.mjs'
import { withMath } from '../fonts.mjs'
import { incoming } from '../incoming.mjs'
import { cameBack, changes } from '../changes.mjs'
import { bare, onlyDraws, withTheirPictures } from '../pictures.mjs'
import { inWords, returned } from '../returned.mjs'
import { renderMarkdownColumnHtml } from '../../../server/lib/build-markdown.mjs'
import { registerOption } from '../../../server/lib/passage-options-store.mjs'
import { findPassage, passageSpan } from '../../../shared/compare-text.mjs'
import { KATEX_SHRINK_TO_FIT_SCRIPT } from '../../../shared/katex-shrink-to-fit.mjs'
import { parse } from 'parse5'
import { buildNoteFileParts } from '../parts.mjs'
import { note, own, photo, plot } from './example.mjs'

const parts = withMath(await buildNoteFileParts())
const address = (bytes, type) => `data:${type};base64,${Buffer.from(bytes).toString('base64')}`
const pictures = new Map([['beds-by-light.svg', address(plot, 'image/svg+xml')], ['corner.png', address(photo, 'image/png')]])
const sent = outgoing(note, { id: 'k3f9-2mq8', own })
const file = writeNoteFile({ markdown: sent.markdown, pictures, parts })

test('what goes out has what a reader has a use for, and nothing that is only ours', () => {
  const { markdown } = sent
  assert.deepEqual([...sent.pictures], [['beds-by-light.svg', '/docs/garden/figures/Beds%20by%20light.svg?token=abc'], ['corner.png', 'files/corner.png']])
  assert.match(markdown, /^---\ntitle: How many beds to dig\nnote: k3f9-2mq8-[a-f\d]{6}\n---\n\n# How many beds to dig\n\nWe counted/)
  assert.match(markdown, /1\. Dig two more beds on the north side, as in `north\.md`\./)
  assert.match(markdown, /\[how shade was measured\]\(https:\/\/example\.org\/shade\) first, then \[the start\]\(#next\)/)
  assert.match(markdown, /# <!-- kept: it is code -->/)
  assert.match(markdown, /source\("~\/garden\/count\.R"\)/)
  assert.match(markdown, /The whole list is at \(a page in tlda\)\.\n$/)
  assert.doesNotMatch(file.replace(/base64,[^)"]*/g, ''), /ada\b|Ask Ada|fleet:|ts\.net|9f9f9f|token=|\/docs\/|project=/i)
  assert.deepEqual(leftOver(markdown), [])
  assert.deepEqual(leftOver('Ask fleet:0123abcd on mini.local, in /Users/ada/x.'), ['fleet:0123abcd', 'mini.local', '/Users/ada/x.'])
  assert.equal(idIn(markdown).id, 'k3f9-2mq8')
})

test('a note comes back out of its file as it went in, with its pictures, whatever an editor did to the line ends', () => {
  assert.ok(isNoteFile(file))
  for (const changed of [file, `\uFEFF${file.replace(/\n/g, '\r\n')}`]) {
    const read = readNoteFile(changed)
    assert.equal(read.markdown, sent.markdown)
    assert.deepEqual(read.which, idIn(sent.markdown))
    assert.deepEqual(read.pictures, pictures)
  }
})

test('a note about HTML can have a script in it, and the end of one', () => {
  const markdown = 'Write `<script>` and then\n\n```html\n<script>alert(1)</script>\n<\\/script> <!-- <script> -->\n```\n'
  const made = writeNoteFile({ markdown, parts })
  assert.equal(readNoteFile(made).markdown, markdown)
  assert.equal(made.split(/<\/script/i).length, 2)
  // Typed into the file by somebody who doesn't know that, it's still the whole note.
  const typed = made.replace('Write `', 'Write </script> or `')
  assert.equal(readNoteFile(typed).markdown, markdown.replace('Write `', 'Write </script> or `'))
})

test('the whole note is at the top, and the file is small', () => {
  assert.ok(file.indexOf('End of the note. -->') < 3500)
  const own = file.length - [...pictures.values()].join('').length
  assert.ok(own < 512 * 1024, `${Math.round(own / 1024)} KB`)
  console.log(`${Math.round(own / 1024)} KB with math, ${Math.round(writeNoteFile({ markdown: 'Hello.\n', parts }).length / 1024)} KB without`)
})

test('a picture that could not be read stops the download', () => {
  assert.throws(() => writeNoteFile({ markdown: sent.markdown, parts }), /The picture beds-by-light\.svg could not be put into the file/)
})

test('pictures on the web go into the file too, and one that cannot be read is its description', () => {
  const { markdown, pictures } = outgoing('See [![Passing](https://ci.example.org/a/badge.svg)](https://ci.example.org) and <img src="https://example.org/b.png" alt="a bed">.\n')
  assert.deepEqual([...pictures], [['badge.svg', 'https://ci.example.org/a/badge.svg'], ['b.png', 'https://example.org/b.png']])
  assert.equal(withoutPictures(markdown, new Set(['badge.svg', 'b.png'])), 'See [Passing](https://ci.example.org) and a bed.\n')
})

/** What could run on the page tlda makes of this Markdown. */
function runs(markdown) {
  const found = []
  const look = (node, inKatex) => {
    // KaTeX places its letters with styles and draws with SVG; anybody else's are somebody else's.
    inKatex ||= (node.attrs || []).some(({ name, value }) => name === 'class' && /^katex/.test(value))
    for (const { name, value } of node.attrs || []) if (/^on|^srcdoc$/.test(name) || (name === 'style' && !inKatex) || (/^(?:href|src|action|formaction|data|xlink:href)$/.test(name) && /^\s*(?:javascript|vbscript|data:text)/i.test(value))) found.push(`${node.nodeName} ${name}=${value}`.slice(0, 80))
    if (/^(?:script|iframe|object|embed|form|base|meta|link|style)$/.test(node.nodeName) || (/^(?:svg|math)$/.test(node.nodeName) && !inKatex)) found.push(node.nodeName)
    for (const child of node.content ? [node.content] : node.childNodes || []) look(child, inKatex)
  }
  const body = html => html.slice(html.indexOf('data-tlda-markdown>') + 19, html.lastIndexOf('</body>')).replace(KATEX_SHRINK_TO_FIT_SCRIPT, '').replace(/(<div class="tlda-mermaid-placeholder"[^>]*) style="min-height:\d+px"/g, '$1')
  look(parse(body(renderMarkdownColumnHtml({ source: markdown, title: 'x' }))))
  return found
}
const hostile = [
  '<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '<IMG SRC="a.png" OnError = "alert(1)">', 'a <b onclick="x()">b</b>', '<a href="javascript:alert(1)">x</a>',
  '<a href="java&#115;cript:alert(1)">x</a>', '<a href=" javascript:alert(1)">x</a>', '<iframe srcdoc="<script>x</script>"></iframe>', '<svg onload=alert(1)>', '<details ontoggle=alert(1) open>x</details>',
  '<img src="a.png"\nonerror="alert(1)">', '<div\n\n<img src=x onerror=alert(1)>\n', '`<script>` and <script>alert(1)</script> and `', '```\ncode\n```x\n<script>alert(1)</script>\n', '~~~\n```\n~~~\n<img src=x onerror=alert(1)>\n~~~\n```\n',
  '    ```\n<img src=x onerror=alert(1)>\n    ```\n', '- ```\n<img src=x onerror=alert(1)>\n```\n', '> ```\n<img src=x onerror=alert(1)>\n> ```\n', '\\`<img src=x onerror=alert(1)>\\`', '``<img src=x onerror=alert(1)>`',
  '<!-- --><img src=x onerror=alert(1)><!-- -->', '<!-->\n<img src=x onerror=alert(1)>\n-->', '<?x <img src=x onerror=alert(1)> ?>', '<style>*{}</style><link rel=stylesheet href=x><base href="//x"><meta http-equiv=refresh content="0">',
  '$<img src=x onerror=alert(1)>$', '$$\n\\href{javascript:alert(1)}{x}\n$$', '$\\htmlData{x=1}{<img src=x onerror=alert(1)>}$', '[x](javascript:alert(1))', '![x](x" onerror="alert(1))', '[^1]\n\n[^1]: <img src=x onerror=alert(1)>',
  '``` {.volatile}\n<img src=x onerror=alert(1)>\n```', '::: volatile\n```\n:::\n<img src=x onerror=alert(1)>\n```\n', '\\[<img src=x onerror=alert(1)>\\]', '<math><mtext></mtext><script>x</script></math>', '@a"onmouseover="alert(1)', 'texsync://file/a"onclick="x:1',
  '```mermaid\n</template><img src=x onerror=alert(1)>\n```', '# <img src=x onerror=alert(1)> {#a"onclick="x}', '<a title="`" href="#">`<img src=x onerror=alert(1)>`</a>', '\u{E010}0\u{E011} `<img src=x onerror=alert(1)>`', '<img src=x onerror=alert(1)//',
  '---\na: |\n  ```\n---\n<img src=x onerror=alert(1)>\n', '# a <img src=x {#x}onerror=alert(1)>', '# `{#x}<img src=x onerror=alert(1)>`',
]
test('nothing in a stranger’s note can run once it is a note here', () => {
  assert.deepEqual(runs('$$\nx\n$$'), [])
  const before = hostile.filter(markdown => runs(markdown).length)
  assert.ok(before.length > 20, `only ${before.length} of these do anything without it`)
  for (const markdown of [...hostile, hostile.join('\n\n'), ...hostile.flatMap(one => ['`', '```\n', '$', '<div>', '~~~\n> '].map(start => start + one))]) {
    assert.deepEqual(runs(incoming(markdown)), [], `${JSON.stringify(markdown)}\n${incoming(markdown)}`)
  }
})

test('an honest note comes in as it is', () => {
  assert.equal(incoming(sent.markdown), sent.markdown)
  for (const markdown of ['Where a < b and c<d, $x<y$.\n', 'Write `<script>` in `a.html`.\n', '<table><tr><td align="center">1</td></tr></table>\n', '<https://example.org/a> and <b>bold</b>\n', 'H<sub>2</sub>O<br>\n']) assert.equal(incoming(markdown), markdown)
  assert.equal(incoming('<div class="box" onclick="x()">\n\nWhere $x<y$ and `<b class="a">`.\n\n</div>\n'), '<div>\n\nWhere $x<y$ and `<b class="a">`.\n\n</div>\n')
})

test('what a friend changed comes back as changes to the note here, with what stayed behind and what was done since', () => {
  const back = sent.markdown.replace('ten beds', 'twelve beds').replace('Dig two more beds on', 'Dig three more beds on').replace('## Next', 'Water them in the evening.\n\n## Next').replace('| Shade | 2 | 2 |\n', '')
  const here = note.replace('which nobody expected', 'which only Ada expected').replace('## Next', 'Ours, since.\n\n## Next')
  const changed = returned({ here, was: note, start: sent.markdown, back })
  const next = changed.reduce((text, { before, after }) => { assert.equal(text.split(before).length, 2, before); return text.replace(before, () => after) }, here)
  assert.match(next, /twelve beds last summer\. \*Half shade did best\*, which only Ada expected/)
  assert.match(next, /Dig \[three more beds\]\(\/\?project=garden&item=beds\) on/)
  for (const kept of [/<!-- Ask Ada/, /Ours, since\./, /Water them in the evening\./]) assert.match(next, kept)
  assert.doesNotMatch(next, /\| Shade \|/)
  assert.equal(changed.length, 4)
  assert.deepEqual(changed.map(({ sent }) => Boolean(sent)), [true, false, false, false])
  assert.deepEqual(returned({ here, was: note, start: sent.markdown, back: sent.markdown }), [], 'what was only changed here is said to be the friend’s')
})

test('words that both have changed stay whole: as they are, as they came back, and as they were sent', () => {
  const back = sent.markdown.replace('*Half shade did best*', '*Half shade did best by far, says Bo,*')
  const here = note.replace('*Half shade did best*', '*Half shade was best of all*')
  assert.deepEqual(returned({ here, was: note, start: sent.markdown, back }).map(passage => Object.fromEntries(Object.entries(passage).map(([name, text]) => [name, /\*Half[^*]*\*/.exec(text)[0]]))),
    [{ before: '*Half shade was best of all*', after: '*Half shade did best by far, says Bo,*', sent: '*Half shade did best*' }])
  // Words put in before a link are before it.
  const list = 'Half shade did best, by [the list](/?project=beds), with five.\n', out = 'Half shade did best, by the list, with five.\n'
  assert.deepEqual(returned({ here: list, was: list, start: out, back: out.replace('best,', 'best by far, says my friend,') }).map(({ after }) => after), ['Half shade did best by far, says my friend, by [the list](/?project=beds), with five.'])
  // The first and the last paragraph, and one that is there twice.
  const twice = 'One.\n\nSame.\n\nTwo.\n\nSame.\n'
  for (const edited of ['New.\n\nOne.\n\nSame.\n\nTwo.\n\nSame.\n', 'Same.\n\nTwo.\n\nSame.\n', 'One.\n\nSame.\n\nTwo.\n\nOther.\n', 'One.\n\nSame.\n\nTwo.\n\nSame.\n\nNew.\n', 'Else.\n']) {
    assert.equal(returned({ here: twice, was: twice, start: twice, back: edited }).reduce((text, { before, after }) => { assert.equal(text.split(before).length, 2, `${before} in ${text}`); return text.replace(before, after) }, twice), edited)
  }
  assert.equal(inWords(changes(sent.markdown, sent.markdown.replace('in ten beds', 'in twelve beds').replace('*Half shade did best*', '*Sun did worst*').replace('## Next', 'Water them.\n\n## Next'))), '“ten” → “twelve”; “Half shade” → “Sun”; “best” → “worst”; and 1 more')
})

test('a line of code that is also somewhere as HTML stays the example it is', () => {
  const bad = '<img src="a.png" onclick="x()">'
  assert.equal(incoming(`Write \`${bad}\`:\n\n\`\`\`html\n${bad}\n\`\`\`\n\n${bad}\n`), `Write \`${bad}\`:\n\n\`\`\`html\n${bad}\n\`\`\`\n\n<img src="a.png">\n`)
})

test('a note that came back without the line that says which it is has it again, and its own title', () => {
  const now = '---\ntitle: Beds\nnote: abcd-efgh-012345\n---\n\nText.\n'
  assert.equal(cameBack('---\ntitle: More beds\n---\n\nText, changed.\n', now), '---\ntitle: More beds\nnote: abcd-efgh-012345\n---\n\nText, changed.\n')
  assert.equal(cameBack('Text, changed.', now), '---\ntitle: Beds\nnote: abcd-efgh-012345\n---\n\nText, changed.\n')
  assert.equal(cameBack(now, now), now)
})

/** Everything that came back taken in Edits, as somebody does there: each passage's newest wording put in its place. */
function taken(here, { was = here, back, slots = [] }) {
  const spans = slots.map(({ current_source }) => { const { offset, source } = passageSpan(here, findPassage(here, current_source, 'n.md'), 'n.md'); return [offset, offset + source.length] })
  const ids = returned({ here, was, start: was, back, spans, file: 'n.md' }).map(({ before, after }) => registerOption(slots, here, 'r1', { file: 'n.md', before, after, edited: false, author: 'returned:x', author_name: 'x', why: 'x' }).slot.slot_id)
  assert.equal(new Set(ids).size, ids.length, 'two changes are one passage in Edits')
  return ids.reduce((text, id) => {
    const slot = slots.find(({ slot_id }) => slot_id === id), option = slot.options.findLast(({ author, superseded_by }) => author === 'returned:x' && !superseded_by)
    const range = findPassage(text, slot.current_source, 'n.md')
    assert.ok(!range.error, `${slot.current_source} is ${range.error}`)
    const { offset, source } = passageSpan(text, range, 'n.md')
    return text.slice(0, offset) + option.source + text.slice(offset + source.length)
  }, here)
}
const sameText = (a, b) => assert.equal(a.trim().replace(/\n{3,}/g, '\n\n'), b.trim().replace(/\n{3,}/g, '\n\n'))

test('taking everything that came back in Edits makes the text that came back', () => {
  sameText(taken('One.\n\nTwo.\n\nThree.\n', { back: 'Two.\n' }), 'Two.')
  // The same words, for Edits.
  sameText(taken('Take care.\n\nIn between.\n\nTake  care.\n', { back: 'Take care.\n\nIn between.\n\nTake a lot of care.\n' }), 'Take care.\n\nIn between.\n\nTake a lot of care.')
  // A passage in Edits already that is over two paragraphs, both changed.
  const wide = []
  registerOption(wide, 'One.\n\nTwo.\n\nThree.\n', 'r1', { file: 'n.md', before: 'One.\n\nTwo.', after: 'Both.', edited: false, author: 'fleet:a', author_name: 'a', why: 'x' })
  sameText(taken('One.\n\nTwo.\n\nThree.\n', { slots: wide, back: 'First.\n\nSecond.\n\nThree.\n' }), 'First.\n\nSecond.\n\nThree.')
  // And many made up at random, half of them changed here as well, in other paragraphs.
  let seed = 7
  const random = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n }
  const pick = list => list[random(list.length)], few = ['One.', 'Two.', 'Two.', 'Three words here.', '$x$', '$x$'], many = ['One.', 'Two.', 'Two.', '- a\n- b', 'Three words here.', 'Three  words here.', '# A', '$x$', '> q']
  for (let n = 0; n < 1500; n++) {
    const some = n % 2 ? few : many, was = Array.from({ length: 1 + random(7) }, () => pick(some)), back = was.flatMap(block => [[block], [block], [block], [], [`${block} More.`], [block, `New ${random(50)}.`], [pick(some), block]][random(7)])
    if (!back.length) continue
    const text = list => `${list.join('\n\n')}\n`
    sameText(taken(text(was), { back: text(back) }), text(back))
    // Our own paragraph, of words that are nowhere else, stays.
    const mine = [...was], at = random(was.length + 1)
    mine.splice(at, 0, `Ours ${n}.`)
    const after = taken(text(mine), { was: text(was), back: text(back) })
    assert.ok(after.includes(`Ours ${n}.`), JSON.stringify({ was, mine, back, after }))
    sameText(after.replace(`Ours ${n}.`, '').trim(), text(back))
  }
})

test('which note it is can be told when somebody’s editor left the front matter out', () => {
  const cut = file.replace(/---\ntitle:[^]*?\n---\n\n/, '')
  assert.equal(idIn(readNoteFile(cut).markdown), null)
  assert.deepEqual(readNoteFile(cut).which, idIn(sent.markdown))
})

test('a picture goes out without what was written in it beside the picture', () => {
  const segment = (marker, text) => Buffer.concat([Buffer.from([0xff, marker, (text.length + 2) >> 8, (text.length + 2) & 255]), Buffer.from(text, 'latin1')])
  const exif = 'Exif\0\0MM\0*\0\0\0\b\0\x02\x01\x12\0\x03\0\0\0\x01\0\x06\0\0\x01\x0f\0\x02\0\0\0\x04Cam\0\0\0\0\0GPS 52.5 N'
  const scan = Buffer.from([0xff, 0xda, 0, 2, 1, 2, 0xff, 0, 3, 0xff, 0xd9])
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), segment(0xe0, 'JFIF\0'), segment(0xe1, exif), segment(0xe1, 'http://ns.adobe.com/xap/1.0/\0by Ada'), segment(0xe2, 'ICC_PROFILE\0colors'), segment(0xed, 'Ada'), segment(0xfe, 'Ada'), segment(0xdb, 'table'), scan, Buffer.from('a film Ada took')])
  const made = Buffer.from(bare(jpeg, 'image/jpeg')), text = made.toString('latin1')
  assert.doesNotMatch(text, /Ada|GPS|Cam/)
  for (const kept of ['JFIF', 'ICC_PROFILE\0colors', 'table', scan.toString('latin1')]) assert.ok(text.includes(kept), kept)
  assert.ok(text.startsWith('\xff\xd8\xff\xe1\0"Exif\0\0MM\0*\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x06\0\0\0\0\0\0\xff'), 'it isn’t the right way up any more')
  assert.deepEqual(Buffer.from(bare(made, 'image/jpeg')), made)
  const chunk = (name, data) => { const head = Buffer.alloc(8); head.writeUInt32BE(data.length); head.write(name, 4); return Buffer.concat([head, Buffer.from(data), Buffer.alloc(4)]) }
  const png = Buffer.concat([photo.subarray(0, 33), chunk('tEXt', 'Author\0Ada'), chunk('eXIf', 'Ada'), photo.subarray(33), Buffer.from('Ada')])
  assert.deepEqual(Buffer.from(bare(png, 'image/png')), photo)
  // Also one that is written into the Markdown itself.
  const inline = `![A bed](data:image/jpeg;base64,${jpeg.toString('base64')})\n`
  assert.equal(outgoing(inline).markdown, `![A bed](data:image/jpeg;base64,${made.toString('base64')})\n`)
  assert.equal(incoming(inline), outgoing(inline).markdown)
  assert.equal(incoming(inline, inline), inline, 'one of ours was changed')
  const example = `\`${inline.trim()}\`\n`
  assert.equal(incoming(example), example)
  const drawing = '<svg xmlns:sodipodi="s" sodipodi:docname="/home/ada/a.svg"><!-- Ada --><metadata>Ada</metadata><path d="M0 0"/></svg>'
  assert.equal(Buffer.from(bare(Buffer.from(drawing), 'image/svg+xml')).toString(), '<svg xmlns:sodipodi="s"><path d="M0 0"/></svg>')
  for (const [bytes, type] of [[plot, 'image/svg+xml'], ['not a picture', 'image/jpeg'], [Buffer.from([0xff, 0xd8, 0xff, 0xe1]), 'image/jpeg']]) assert.deepEqual(Buffer.from(bare(Buffer.from(bytes), type)), Buffer.from(bytes))
})

test('a drawing from somebody else only draws, or stays out of the project', () => {
  assert.ok(onlyDraws(plot))
  assert.ok(onlyDraws(`<?xml version="1.0"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><defs><style type='text/css'><![CDATA[ .a { fill: none } ]]></style></defs><use xlink:href="#a" x='1'/>a &lt; b</svg>`))
  for (const bad of ['<script>1</script>', '<script href="x"/>', '<g onload="1"/>', '<g ONLOAD = "1"/>', '<foreignObject><p>a</p></foreignObject>', '<a href="javascript:1"><path/></a>', '<use href="https://example.org/a.svg#b"/>', '<use href="&#106;avascript:1"/>',
    '<set attributeName="onclick" to="1"/>', '<path d=1 onclick=1>', '<svg:script>1</svg:script>', '<![CDATA[<script>1</script>]]>', '<style><![CDATA[a]]><script>1</script></style>', '<path <script>/>', '<!-- -- > <script>1</script> -->', '<?xml-stylesheet href="x"?>']) assert.equal(onlyDraws(`<svg>${bad}</svg>`), false, bad)
  assert.equal(onlyDraws('<!DOCTYPE svg [<!ENTITY a "<script>1</script>">]><svg>&a;</svg>'), false)
})

test('a picture that came back never takes the place of another one', () => {
  const [a, b] = [address(plot, 'image/svg+xml'), address(photo, 'image/png')], here = new Map([['a.svg', a], ['photos/q-01.png', b]])
  const known = (name, data) => here.get(name) === data
  const read = withTheirPictures('![x](a.svg) ![y](photos/q-01.png) ![z](../../up/new.html) `![w](a.svg)`', new Map([['a.svg', b], ['photos/q-01.png', b], ['../../up/new.html', a], ['unused.png', b], ['page.md', 'data:text/html;base64,aaaa']]), { known })
  const [x, z] = [...read.pictures.keys()]
  assert.match(x, /^a-[\da-f]{8}\.png$/)
  assert.match(z, /^up\/new-[\da-f]{8}\.svg$/)
  assert.equal(read.markdown, `![x](${x}) ![y](photos/q-01.png) ![z](${z}) \`![w](a.svg)\``)
  assert.deepEqual([...read.pictures.values()], [b, a])
  // Two first photos of two people, called the same, are two files; the same one again is the one that is there.
  const first = [a, b].map(data => [...withTheirPictures('![p](photos/n-01.svg)', new Map([['photos/n-01.svg', data]]), { known }).pictures.keys()][0])
  assert.notEqual(first[0].replace(/\.\w+$/, ''), first[1].replace(/\.\w+$/, ''))
  const again = withTheirPictures(read.markdown, read.pictures, { known: (name, data) => read.pictures.get(name) === data })
  assert.deepEqual([again.markdown, again.pictures.size], [read.markdown, 0])
  assert.deepEqual([...withTheirPictures(read.markdown, read.pictures, { known: () => false }).pictures.keys()], [x, z])
})
