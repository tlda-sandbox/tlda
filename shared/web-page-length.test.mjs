import assert from 'node:assert/strict'
import test from 'node:test'
import { webPageLength, webPageLengthMarkdown } from './web-page-length.mjs'

const page = `<body><nav>menu words</nav><main><h1 class="title">The Title</h1><p>One two <em>thr</em>ee.</p>
<section><h2>First <span class="math inline">\\(x\\)</span></h2><p>four five</p><p>six</p><span class="math display">\\[a+b\\]</span>
<section><h3>Inner</h3><pre><code>a <- 1\n\nb <- 2\n</code></pre><img src="f.svg"><script>not words</script></section></section>
<section><h2>Second</h2><p>it’s seven – eight</p></section></main><footer>foot words</footer></body>`

test('a web page is measured by section, with what is not prose counted apart', () => {
  const { sections, ...total } = webPageLength(page)
  // Title 2, "One two three." 3, "First x" 2, four five six 3, Inner 1, Second 1, "it’s seven eight" 3.
  assert.deepEqual(total, { words: 15, equations: 1, figures: 1, codeLines: 2 })
  assert.deepEqual(sections.map(s => [s.title, s.level, s.words, s.equations, s.figures, s.codeLines]), [
    ['First \\(x\\)', 2, 6, 1, 1, 2], ['Inner', 3, 1, 0, 1, 2], ['Second', 2, 4, 0, 0, 0],
  ])
})

test('the report says there are no printed pages and how the minutes were got', () => {
  const report = webPageLengthMarkdown({ project: 'p', file: 'a.html', length: { words: 1010, equations: 0, figures: 1, codeLines: 0, sections: [] } })
  assert.match(report, /1010 words, about 5 min to read; 1 figure\. It is a web page, so it has no printed pages/)
  assert.match(report, /200 a minute/)
})
