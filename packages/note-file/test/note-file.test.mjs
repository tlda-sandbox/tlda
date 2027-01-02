import test from 'node:test'
import assert from 'node:assert/strict'
import { isNoteFile, readNoteFile, toBase64, writeNoteFile } from '../file.mjs'
import { idIn, leftOver, outgoing, withoutPictures } from '../outgoing.mjs'
import { withMath } from '../fonts.mjs'
import { incoming } from '../incoming.mjs'
import { bringBack, passages } from '../returned.mjs'
import { renderMarkdownColumnHtml } from '../../../server/lib/build-markdown.mjs'
import { KATEX_SHRINK_TO_FIT_SCRIPT } from '../../../shared/katex-shrink-to-fit.mjs'
import { parse } from 'parse5'
import { buildNoteFileParts } from '../parts.mjs'
import { note, own, photo, plot } from './example.mjs'

const parts = withMath(await buildNoteFileParts())
const address = (bytes, type) => `data:${type};base64,${toBase64(new Uint8Array(Buffer.from(bytes)))}`
const pictures = new Map([['beds-by-light.svg', address(plot, 'image/svg+xml')], ['corner.png', address(photo, 'image/png')]])
const sent = outgoing(note, { id: 'k3f9-2mq8', own })
const file = writeNoteFile({ markdown: sent.markdown, pictures, parts })

test('what goes out has what a reader has a use for, and nothing that is only ours', () => {
  const { markdown } = sent
  assert.deepEqual([...sent.pictures], [['beds-by-light.svg', '/docs/garden/figures/Beds%20by%20light.svg?token=abc'], ['corner.png', 'files/corner.png']])
  assert.match(markdown, /^---\ntitle: How many beds to dig\nnote: k3f9-2mq8\n---\n\n# How many beds to dig\n\nWe counted/)
  assert.match(markdown, /1\. Dig two more beds on the north side, as in `north\.md`\./)
  assert.match(markdown, /\[how shade was measured\]\(https:\/\/example\.org\/shade\) first, then \[the start\]\(#next\)/)
  assert.match(markdown, /# <!-- kept: it is code -->/)
  assert.match(markdown, /source\("~\/garden\/count\.R"\)/)
  assert.match(markdown, /The whole list is at \(a page in tlda\)\.\n$/)
  assert.doesNotMatch(file.replace(/base64,[^)"]*/g, ''), /ada\b|Ask Ada|fleet:|ts\.net|9f9f9f|token=|\/docs\/|project=/i)
  assert.deepEqual(leftOver(markdown), [])
  assert.deepEqual(leftOver('Ask fleet:0123abcd on mini.local, in /Users/ada/x.'), ['fleet:0123abcd', 'mini.local', '/Users/ada/x.'])
  assert.equal(idIn(markdown), 'k3f9-2mq8')
})

test('a note comes back out of its file as it went in, with its pictures, whatever an editor did to the line ends', () => {
  assert.ok(isNoteFile(file))
  for (const changed of [file, `\uFEFF${file.replace(/\n/g, '\r\n')}`]) {
    const read = readNoteFile(changed)
    assert.equal(read.markdown, sent.markdown)
    assert.equal(read.start, sent.markdown)
    assert.deepEqual(read.pictures, pictures)
  }
})

test('a note about HTML can have a script in it, and the end of one', () => {
  const markdown = 'Write `<script>` and then\n\n```html\n<script>alert(1)</script>\n<\\/script> <!-- <script> -->\n```\n'
  const made = writeNoteFile({ markdown, parts })
  assert.equal(readNoteFile(made).markdown, markdown)
  assert.equal(made.split(/<\/script/i).length, 5)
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
  const here = note.replace('which nobody expected', 'which only Ada expected')
  const next = bringBack({ here, start: sent.markdown, back })
  assert.equal(next, here.replace('ten beds', 'twelve beds').replace('Dig [two more', 'Dig [three more').replace('## Next', 'Water them in the evening.\n\n## Next').replace('| Shade | 2 | 2 |\n', ''))
  assert.match(next, /<!-- Ask Ada/)
  assert.match(next, /only Ada expected/)
  const changed = passages(here, next)
  assert.equal(changed.length, 4)
  for (const { before } of changed) assert.equal(here.split(before).length, 2, before)
  assert.match(changed[2].after, /^<\/details>\n\nWater them in the evening\.$/)
  assert.deepEqual(passages(here, here), [])
  assert.equal(bringBack({ here, start: sent.markdown, back: sent.markdown }), here)
})
