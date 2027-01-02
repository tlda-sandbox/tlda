import test from 'node:test'
import assert from 'node:assert/strict'
import { paperLeanMarkdown } from './paper-lean.mjs'
import { printedAtPlaces as printedAtPlacesForTest } from './paper-lean.mjs'

const row = (key, extra) => ({ key, target: 'main', label: key, kind: 'claim', envName: 'Theorem', number: key, page: 1, file: 'main.tex', line: 1,
  clip: { page: 1, yTop: 0, yBottom: 10 }, lean: { pairing: 'none', blocks: [], fields: [], leanOnly: [], hiddenFields: [] }, ...extra })

const record = {
  revision: 'a'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], reached: 5,
  rows: [
    row('A', { via: 'body', depth: 0, parent: null, line: 1, lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [],
      blocks: [{ kind: 'theorem', name: 'thmA', path: 'checks/A.lean', startLine: 7, part: null, source: '', declaration: null,
        check: { status: 'checked', statement: 'True', assumes: [] } }] } }),
    row('S', { via: 'statement', depth: 1, parent: 'A', kind: 'assumption', envName: 'Assumption', line: 5 }),
    row('P', { target: 'companion', via: 'proof', depth: 1, parent: 'A', envName: 'Lemma', page: 9, clip: { page: 9, yTop: 0, yBottom: 5 }, line: 50 }),
    row('Q', { via: 'statement', depth: 2, parent: 'P', envName: 'Lemma', page: 9, clip: { page: 9, yTop: 6, yBottom: 9 }, line: 60 }),
    { key: 'S', via: 'lean', depth: 2, parent: 'P', repeat: true },
    row('U', { via: 'unreached', depth: 0, parent: null }),
  ],
}

test('what only a proof uses is listed under the result whose proof uses it, always shown', () => {
  const text = paperLeanMarkdown(record)
  // The block, to its own closing tag: items inside are divs of their own.
  const start = text.indexOf('<div class="lean-unfolded lean-proof-uses">')
  assert.ok(start >= 0)
  let depth = 0, end = start
  for (const tag of text.slice(start).matchAll(/<div\b|<\/div>/g)) {
    depth += tag[0] === '</div>' ? -1 : 1
    if (!depth) { end = start + tag.index; break }
  }
  const details = text.slice(start, end)
  assert.match(details, /<p class="lean-unfolded-label">Used in the proof of Theorem A · 2 items<\/p>/)
  assert.match(details, /### <span id="lean-label-P" data-lean-label="P" data-lean-target="companion"><\/span>Lemma P · p\. 9 · used in proof/)
  assert.match(details, /### <span id="lean-label-Q" data-lean-label="Q" data-lean-target="main"><\/span>Lemma Q · p\. 9 · used in proof/)
  // A statement dependency stays on its own page, outside the fold.
  assert.ok(!details.includes('Assumption S'))
  assert.match(text, /### <span id="lean-label-S" data-lean-label="S" data-lean-target="main"><\/span>Assumption S/)
  // A second label on a statement is an anchor of the same heading.
  assert.match(paperLeanMarkdown({ ...record, rows: record.rows.map(r => r.key === 'S' && !r.repeat ? { ...r, aliases: ['S2'] } : r) }),
    /### <span id="lean-label-S" data-lean-label="S" data-lean-target="main"><\/span><span id="lean-label-S2" data-lean-label="S2" data-lean-target="main"><\/span>Assumption S/)
  // Nothing a body result does not reach is listed.
  assert.ok(!text.includes('Theorem U'))
  assert.match(text, /2 items used only in proofs are listed under the result whose proof uses them/)
})

test("a section's height before it renders counts everything it shows: nothing is folded", async () => {
  const { estimateSectionHeight } = await import('./paper-lean.mjs')
  const shown = estimateSectionHeight('## p. 1\n\n### Theorem 1\n\n```lean\na\nb\n```\n')
  const withUses = estimateSectionHeight('## p. 1\n\n### Theorem 1\n\n```lean\na\nb\n```\n<div class="lean-unfolded">\n<p class="lean-unfolded-label">Used in the proof</p>\n\n' + '### Lemma\n\ntext\n'.repeat(50) + '</div>\n')
  assert.ok(shown < 400)
  assert.ok(withUses > shown + 50 * 40, 'the fifty lemmas listed under it count')
})

test('Lean is drawn as the app draws Lean, flat and coloured, with its file:line as quiet text, never a link', () => {
  const text = paperLeanMarkdown(record)
  assert.match(text, /<pre style="[^"]*background: transparent[^"]*"><code class="language-lean"><span class="line"[^>]*>/)
  assert.ok(!text.includes('```'))
  assert.match(text, /\*\*thmA\*\* · theorem · <span style="color: #6a737d; font-size: 0\.85em;">checks\/A\.lean:7<\/span>/)
  assert.ok(!text.includes('data-lean-file'), 'no Lean location opens a file')
})

test('HTML-coloured Lean lines do not inflate estimateSectionHeight through span markup', async () => {
  const { estimateSectionHeight } = await import('./paper-lean.mjs')
  const colouredLine = '<span class="line" data-source-line="10">' + '<span style="color:#C0607A">∀</span><span style="color:#222222"> x </span>'.repeat(12) + '</span>'
  const md = ['<main>', '', '## p. 17', '', '### Theorem 3.1', '', `<pre><code>${colouredLine}`, ...Array(9).fill(colouredLine), '</code></pre>', '', '</main>'].join('\n')
  const height = estimateSectionHeight(md)
  // 10 lines of Lean code (~200px) plus heading (~84px) plus base (~60px) should stay well under 500px;
  // counting raw HTML markup as wrapped prose previously returned > 2000px.
  assert.ok(height > 200 && height < 500, `expected height in (200, 500), got ${height}`)
})

test("a section is wrapped in <main>, so its page reports the content's height", async () => {
  const { paperLeanSections } = await import('./paper-lean.mjs')
  for (const section of paperLeanSections(record)) assert.match(section.markdown, /^<main>\n\n[\s\S]*\n\n<\/main>$/)
})

test('each Lean line carries the data-source-line of its own line in the section', async () => {
  const { paperLeanSections } = await import('./paper-lean.mjs')
  const [section] = paperLeanSections(record)
  const lines = section.markdown.split('\n')
  const anchored = lines.map((line, i) => [line, i + 1]).filter(([line]) => line.includes('<span class="line"'))
  assert.ok(anchored.length > 0)
  for (const [line, number] of anchored) assert.match(line, new RegExp(`<span class="line" data-source-line="${number}"`))
})

test('bundled structures fold inline, long Lean wraps, prefixes shorten, boilerplate dims, external hypotheses surface, and unbacked equations compact', async () => {
  const { paperLeanSections, shortenLeanNamespaces } = await import('./paper-lean.mjs')
  assert.equal(
    shortenLeanNamespaces('Demo.Checks.Foo → Demo.Sub.Bar → Mathlib.Baz', 'Demo'),
    'Foo → Bar → Mathlib.Baz',
  )
  assert.equal(
    shortenLeanNamespaces('Demo.A.Same → Demo.B.Same', 'Demo'),
    'A.Same → B.Same',
  )
  const richRecord = {
    revision: 'b'.repeat(40),
    targets: [{ target: 'main', root: 'main.tex' }],
    reached: 3,
    rows: [
      row('eq:one', { kind: 'equation', envName: 'Eq.', number: '3.14', page: 23, line: 10, clip: { page: 23, yTop: 10, yBottom: 20 } }),
      row('eq:two', { kind: 'equation', envName: 'Eq.', number: '3.15', page: 23, line: 20, clip: { page: 23, yTop: 25, yBottom: 35 } }),
      row('cor:two-way', {
        via: 'body', depth: 0, parent: null, envName: 'Corollary', number: '3.3', page: 23, line: 30,
        clip: { page: 23, yTop: 40, yBottom: 80 },
        lean: {
          pairing: 'paired',
          fields: [],
          hiddenFields: [{ structure: 'TwoWayRow', field: 'mV', comment: 'Lean convention (not printed)' }],
          leanOnly: [{ name: 'MeasurableSelection', role: 'hypothesis', path: 'checks/Hypotheses.lean', line: 1146, doc: 'Kuratowski-Ryll-Nardzewski' }],
          blocks: [
            {
              kind: 'theorem', name: 'corollary32', path: 'checks/Corollaries.lean', startLine: 35, part: null, source: '', declaration: null,
              check: {
                status: 'checked', name: 'PanelRevision.Checks.corollary32', assumes: [],
                statement: '∀ {Ω : ℕ → Type u_1} [inst : MeasurableSpace (Ω 0)]\n  (M : PanelRevision.Checks.TwoWayRow), PanelRevision.Checks.MeasurableSelection → True',
              },
            },
            {
              kind: 'structure', name: 'TwoWayRow', path: 'checks/Hypotheses.lean', startLine: 919, part: null, source: '',
              declaration: {
                line: 919,
                text: 'structure TwoWayRow where\n  -- ---- \\ref{cor:two-way} (b) ----\n  -- > $1/C \\le |\\psi| \\le C$\n  ψ : ℝ\n  mV : Measurable V -- Lean convention (not printed)',
              },
              fields: [{ name: 'ψ' }, { name: 'mV' }],
            },
          ],
        },
      }),
    ],
  }
  const [section] = paperLeanSections(richRecord)
  const md = section.markdown
  // Unbacked equations are compacted into one quiet line with anchors preserved.
  assert.match(md, /No separate Lean block: <span id="lean-label-eq-one" data-lean-label="eq:one" data-lean-target="main">Eq\. \(3\.14\)<\/span>, <span id="lean-label-eq-two" data-lean-label="eq:two" data-lean-target="main">Eq\. \(3\.15\)<\/span>/)
  assert.ok(!md.includes('### <span id="lean-label-eq-one"'))
  // External hypothesis surfaced with its place and docstring on hover. With
  // no declaration index it has no definition on the canvas, so it is text.
  assert.match(md, /assumed in Lean, not proved:.*<span title="Kuratowski-Ryll-Nardzewski \(checks\/Hypotheses\.lean:1146\)"[^>]*>MeasurableSelection<\/span>/)
  // A hypothesis marked as a Lean convention is listed quietly, never as unproved.
  const conventionRecord = { ...richRecord, rows: richRecord.rows.map(r => r.lean?.leanOnly?.length ? { ...r, lean: { ...r.lean, leanOnly: r.lean.leanOnly.map(h => ({ ...h, role: 'convention' })) } } : r) }
  const conventionMd = paperLeanSections(conventionRecord)[0].markdown
  assert.match(conventionMd, /Lean conventions, not assumptions:.*MeasurableSelection/)
  assert.doesNotMatch(conventionMd, /assumed in Lean, not proved/)
  // A hypothesis the statement prints shows its words. Words from elsewhere in the
  // paper show where they are, and keep a warning as a quote not found does.
  const said = extra => paperLeanSections({ ...richRecord, rows: richRecord.rows.map(r => r.lean?.leanOnly?.length ? { ...r, lean: { ...r.lean, leanOnly: r.lean.leanOnly.map(h => ({ ...h, ...extra })) } } : r) })[0].markdown
  const statedMd = said({ role: 'printed', printed: [{ words: 'a < b' }] })
  assert.match(statedMd, /MeasurableSelection<\/span>, the paper states it: “a &lt; b”/)
  assert.match(said({ role: 'elsewhere', printed: [{ words: 'fair draws', elsewhere: { file: 'main.tex', line: 4 } }] }),
    /⚠ not in this statement; the paper says elsewhere:<\/span>.*MeasurableSelection<\/span>, “fair draws” \(main\.tex:4\)/)
  assert.match(said({ printed: [{ words: 'a < b' }], unquoted: { uses: 2, quotes: 1 } }), /assumed in Lean, not proved:.*MeasurableSelection<\/span> \(Lean assumes it of 2 things, and its quotes are for 1: “a &lt; b”\)/)
  assert.doesNotMatch(statedMd, /assumed in Lean, not proved/)
  // TeX in the words is Markdown's to typeset: no HTML escape inside it, and no tag either.
  assert.match(said({ role: 'printed', printed: [{ words: '$a<b>c$ & <i>' }] }), /“\$a\\lt b\\gt c\$ &amp; &lt;i&gt;”/)
  const strongerMd = said({ role: 'stronger', printed: [{ words: 'a < b' }], adds: ['b < c'] })
  assert.match(strongerMd, /⚠ Lean assumes more than the paper states:<\/span>.*MeasurableSelection<\/span>, “a &lt; b”; Lean adds: b &lt; c/)
  assert.doesNotMatch(strongerMd, /assumed in Lean, not proved/)
  assert.match(said({ notPrinted: ['a < b'] }), /assumed in Lean, not proved:.*MeasurableSelection<\/span> \(the Lean quotes words the paper doesn't state here or in its running text: “a &lt; b”\)/)
  // Wrapped Lean code, shortened prefixes with full-name hover tooltips, hover-revealed boilerplate lines.
  assert.match(md, /white-space: pre-wrap; overflow-wrap: anywhere;/)
  assert.match(md, /<span class="lean-ns" title="PanelRevision\.Checks\.TwoWayRow">TwoWayRow<\/span>/)
  assert.match(md, /<span class="line lean-bp" data-source-line="\d+" title="Lean typeclass \/ implicit-variable plumbing \(hover to read clearly\)">.*MeasurableSpace/)
  // Bundled structure shown inline with raw TeX quote lines stripped and Lean convention field hover-dimmed.
  assert.match(md, /<p class="lean-unfolded-label"><strong>TwoWayRow<\/strong> · bundled hypotheses · 2 fields<\/p>/)
  assert.ok(!md.includes('-- > $1/C'))
  assert.match(md, /<span class="line lean-bp" data-source-line="\d+" title="Lean convention not printed in the paper \(hover to read clearly\)">.*mV/)
  // Hidden Lean conventions listed under their own label.
  assert.match(md, /<p class="lean-unfolded-label">1 Lean convention not printed in paper<\/p>/)
})

test('claims link to Uses on the same and other pages and render authored signatures with their kernel types shown', async () => {
  const { paperLeanSections, authoredTheoremSignature } = await import('./paper-lean.mjs')
  const declText = [
    '/-- Linear representation for the positive-part dual estimator. -/',
    'theorem theorem31 (x : ℝ) (_odds : 0 < x) : -- (a)',
    '    let _ : True := by',
    '      trivial',
    '    -- > printed equation',
    '    0 < x := by',
    '  exact _odds',
  ].join('\n')
  const sig = authoredTheoremSignature(declText)
  assert.match(sig, /theorem theorem31 \(x : ℝ\) \(_odds : 0 < x\) : -- \(a\)/)
  assert.ok(!sig.includes('exact _odds'), 'proof body stripped')
  assert.ok(!sig.includes('-- > printed equation'), 'raw quote lines stripped')

  const multiPage = {
    revision: 'c'.repeat(40),
    targets: [{ target: 'main', root: 'main.tex' }],
    reached: 3,
    rows: [
      row('thm:main', {
        via: 'body', depth: 0, parent: null, envName: 'Theorem', number: '3.1', page: 17, line: 100,
        clip: { page: 17, yTop: 10, yBottom: 60 },
        lean: {
          pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [],
          blocks: [{
            kind: 'theorem', name: 'theorem31', path: 'checks/Main.lean', startLine: 40, part: null, source: '',
            declaration: { line: 39, text: declText },
            check: { status: 'checked', name: 'Demo.Checks.theorem31', statement: 'have x := ⋯;\nTrue', assumes: [] },
          }],
        },
      }),
      row('as:dgp', {
        via: 'statement', depth: 1, parent: 'thm:main', kind: 'assumption', envName: 'Assumption', number: '2.2', page: 8, line: 20,
        clip: { page: 8, yTop: 10, yBottom: 40 },
        lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [{ kind: 'structure', name: 'OutcomeRow', path: 'checks/H.lean', startLine: 10, source: '', declaration: { line: 10, text: 'structure OutcomeRow where\n  x : Nat' }, fields: [] }] },
      }),
      row('as:local', {
        via: 'lean', depth: 1, parent: 'thm:main', kind: 'assumption', envName: 'Assumption', number: '3.2', page: 17, line: 130,
        clip: { page: 17, yTop: 90, yBottom: 130 },
        lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [] },
      }),
    ],
  }
  const sections = paperLeanSections(multiPage)
  const p17 = sections.find(s => s.page === 17)
  assert.ok(p17)
  assert.match(p17.markdown, /data-lean-jump-label="as:dgp" data-lean-jump-target="main" data-lean-jump-page="8" data-lean-from="Theorem 3\.1"[^>]*>Assumption 2\.2 · p\. 8<\/span>/)
  assert.match(p17.markdown, /data-lean-jump-label="as:local" data-lean-jump-target="main" data-lean-jump-page="17" data-lean-from="Theorem 3\.1"[^>]*>Assumption 3\.2<\/span>/)
  assert.match(p17.markdown, /<p class="lean-doc">Linear representation for the positive-part dual estimator\.<\/p>/)
  // Authored signature appears up front (with `let _ :` dimmed) and kernel type folds cleanly underneath.
  assert.match(p17.markdown, /class="line lean-bp" data-source-line="\d+" title="Lean instance \/ probability-measure wiring \(hover to read clearly\)"/)
  assert.match(p17.markdown, /<p class="lean-unfolded-label">Kernel-elaborated type<\/p>/)
  assert.match(p17.markdown, /class="line lean-bp" data-source-line="\d+" title="Lean proof-term witness abbreviated by the pretty-printer \(hover to read clearly\)"/)
})

test('a theorem\'s edges are told as its mapping story under its statement, and summed once for the paper', () => {
  const withEdges = edges => ({ ...record, rows: record.rows.map(r => r.key === 'A' ? { ...r, cites: ['S'], lean: { ...r.lean, edges } } : r) })
  const unmeasured = paperLeanMarkdown(withEdges({ measured: false }))
  assert.match(unmeasured, /Lean's side not measured/)
  assert.match(unmeasured, /Edges, for 1 mapped theorem, against what each statement cites: 0 agree, 0 differ unexplained, 1 not measured\./)
  const differ = paperLeanMarkdown(withEdges({ measured: true, agree: [], paperOnly: ['S'], leanOnly: ['Q'], unmapped: [], truncated: false }))
  assert.match(differ, /<tr data-lk="lk1"><td><span[^>]*data-lean-jump-label="S"[^>]*>Assumption S<\/span><\/td><td class="lean-map-lean">(?:(?!<\/td>).)*<\/td><td class="differ">≠ cited; Lean's statement neither assumes nor concludes it<\/td><td class="lean-accept"><\/td><\/tr>/)
  assert.match(differ, /Lemma Q[^]*≠ Lean's statement assumes it; not cited/)
  assert.match(differ, /main:has\(\[data-lk="lk1"\]:hover\) \[data-lk="lk1"\]/)
  assert.doesNotMatch(differ, /match the paper/)
  assert.match(differ, /0 agree, 1 differ unexplained \(Theorem A\), 0 not measured/)
  const match = paperLeanMarkdown(withEdges({ measured: true, agree: ['S'], paperOnly: [], leanOnly: [], unmapped: [], truncated: false }))
  assert.match(match, /<td class="agree">↔ cited, and Lean's statement assumes it<\/td>/)
  assert.match(match, /1 agree, 0 differ unexplained, 0 not measured/)
  // An item cited through another says which; one Lean does not assume is quiet.
  const through = paperLeanMarkdown(withEdges({ measured: true, agree: ['S'], paperOnly: [], leanOnly: [], unmapped: [], viaUnused: ['Q'], via: { S: 'P', Q: 'P' }, truncated: false }))
  assert.match(through, /Assumption S<\/span><span class="quiet"> via Lemma P<\/span>/)
  assert.match(through, /Lemma Q · p\. 9<\/span><span class="quiet"> via Lemma P<\/span><\/td><td class="lean-map-lean">[^]*?<td class="quiet">cited only via that item; Lean's statement does not name these on their own \(that item's Lean may carry them\)<\/td>/)
  assert.match(through, /1 agree, 0 differ unexplained/)
  // A difference the Lean explains is told with its reason and counted apart.
  const explained = paperLeanMarkdown(withEdges({ measured: true, agree: [], paperOnly: [], leanOnly: [], unmapped: [], explained: { S: 'Lean is more general here' }, truncated: false }))
  assert.match(explained, /<td class="explained">≈ differs, explained: Lean is more general here<\/td>/)
  assert.match(explained, /0 agree, 1 differ with a reason in the Lean, 0 differ unexplained, 0 not measured/)
  // An object Lean's statement uses without a citation is told quietly and is not a difference.
  const asObject = { ...withEdges({ measured: true, agree: [], paperOnly: [], leanOnly: ['S'], unmapped: [], truncated: false }) }
  asObject.rows = asObject.rows.map(r => r.key === 'S' ? { ...r, kind: 'equation', envName: 'Eq.' } : r)
  const object = paperLeanMarkdown(asObject)
  assert.match(object, /<td class="quiet">Lean's statement assumes this object; not cited<\/td>/)
  assert.match(object, /1 agree, 0 differ unexplained, 0 not measured/)
  // No theorem with edges: no summary line and no mapping table.
  assert.doesNotMatch(paperLeanMarkdown(record), /Edges, for|class="lean-map"/)
})

test('a result Lean states that no body result reaches is shown beside its page and counted', () => {
  const lean = record.rows[0].lean
  const withStandalone = { ...record, rows: record.rows.map(r => r.key === 'U'
    ? { ...r, envName: 'Proposition', page: 3, clip: { page: 3, yTop: 0, yBottom: 5 }, lean: { ...lean, edges: { measured: false } } }
    : r.key === 'A' ? { ...r, lean: { ...r.lean, edges: { measured: false } } } : r) }
  const text = paperLeanMarkdown(withStandalone)
  assert.match(text, /## p\. 3[^]*Proposition U · p\. 3 · outside the main theorems’ closure/)
  assert.match(text, /Edges, for 2 mapped theorems/)
  // Without a theorem block it stays out, as before.
  assert.doesNotMatch(paperLeanMarkdown(record), /Lemma U|outside the main theorems’ closure/)
})

test('an item paired with Lean that nothing cites, such as an equation, is shown beside its page', () => {
  const lean = record.rows[0].lean
  const block = { ...lean.blocks[0], kind: 'def', name: 'estimator', qualified: 'P.estimator' }
  const withEquation = { ...record, rows: record.rows.map(r => r.key === 'U'
    ? { ...r, kind: 'equation', envName: 'Eq.', page: 3, clip: { page: 3, yTop: 0, yBottom: 5 }, lean: { ...lean, pairing: 'paired', blocks: [block], edges: null } }
    : r) }
  assert.match(paperLeanMarkdown(withEquation), /## p\. 3[^]*Eq\. \(U\) · p\. 3 · outside the main theorems’ closure/)
  // Unpaired, it stays out.
  const unpaired = { ...withEquation, rows: withEquation.rows.map(r => r.key === 'U' ? { ...r, lean: { ...r.lean, pairing: 'none', blocks: [] } } : r) }
  assert.doesNotMatch(paperLeanMarkdown(unpaired), /Eq\. \(U\)/)
})

test('an equation nothing cites, with only a theorem about it, shows that theorem with its own status and added assumptions', () => {
  const doc = 'The identity on one sample. Beyond the page, it assumes that the average is finite.'
  const text = `/-- ${doc} -/\ntheorem identity (finite : Finite average) : a = b := proof`
  const column = (check, extra = {}, rowExtra = {}) => paperLeanMarkdown({ ...record, rows: record.rows.map(r => r.key === 'U'
    ? { ...r, kind: 'equation', envName: null, number: 'S4', page: 3, clip: { page: 3, yTop: 0, yBottom: 5 }, ...rowExtra,
      lean: { pairing: 'kind-mismatch', fields: [], leanOnly: [], hiddenFields: [], edges: null, blocks: [{ kind: 'theorem', name: 'identity', qualified: 'P.identity',
        path: 'checks/I.lean', startLine: 3, part: null, source: text, declaration: { line: 4, text }, check, ...extra }] } } : r) })
  const item = md => /<div class="lean-item">\n\n### [^\n]*Eq\. \(S4\)[^]*?\n<\/div>/.exec(md)?.[0] || ''
  const plain = md => item(md).replace(/<[^>]+>/g, '')
  const checked = { status: 'checked', statement: 'a = b', assumes: [] }
  const shown = plain(column(checked))
  assert.match(shown, /outside the main theorems’ closure[^]*\*\*Lean result about it: P\.identity\*\*\n[^]*identity[^\n]*theorem · checks\/I\.lean:3\n\n\*\*✓ checked\*\*/)
  assert.doesNotMatch(shown, /kind mismatch/)
  // What the theorem adds to the printed equation is visible whatever its check says.
  for (const check of [checked, { status: 'partial', statement: 'a = b', assumes: ['someAxiom'] }, { status: 'stale', statement: 'OLD', assumes: [] }, { status: 'stale', assumes: [] }, { status: 'not-checked', assumes: [] }]) {
    const text = plain(column(check))
    assert.match(text, /Beyond the page, it assumes that the average is finite/, check.status)
    assert.match(text, /\(finite : Finite average\)/, check.status)
  }
  assert.match(plain(column({ status: 'partial', statement: 'a = b', assumes: ['someAxiom'] })), /◐ partial[^]*assumes someAxiom/)
  // The check never vouches for an equation the paper has since changed.
  const changed = plain(column(checked, { print: { status: 'differs', changes: [] } }))
  assert.match(changed, /✓ Lean checked · ⚠ the printed statement changed/)
  assert.doesNotMatch(changed, /✓ checked/)
  // A remark in the same position, and an equation a proof reaches, are as before.
  assert.equal(item(column(checked, {}, { kind: 'remark', envName: 'Eq.', number: '(S4)' })), '')
})

test('an equation with a theorem of its own is shown where it is printed, and the proof that uses it points there', async () => {
  const { paperLeanSections } = await import('./paper-lean.mjs')
  const { paperLeanCorrespondence } = await import('../../shared/paper-lean-correspondence.mjs')
  const tex = String.raw`\begin{equation}\label{eq:plain} x = x \end{equation}
\begin{equation}\label{eq:side} a = b \end{equation}
\begin{equation}\label{eq:stated} c = d \end{equation}
\begin{corollary}\label{cor:five} It holds. \end{corollary}
\begin{proof} By \eqref{eq:plain}, \eqref{eq:side} and \eqref{eq:stated}. \end{proof}
`
  const lean = String.raw`-- ---- \ref{eq:side} ----
-- > a = b
theorem side_identity : 1 = 1 := rfl
-- ---- \ref{eq:stated} ----
-- > c = d
-- proved by: stated_holds
def Stated : Prop := 2 = 2
-- ---- \ref{cor:five} ----
-- > It holds.
theorem five : True := trivial
`
  const { rows, reached } = paperLeanCorrespondence({ targets: [{ target: 'main', root: 'main.tex', read: () => tex, body: true }], companions: [{ file: 'checks/G.lean', content: lean }] })
  const pages = { 'eq:plain': 11, 'eq:side': 11, 'eq:stated': 11, 'cor:five': 15 }
  for (const row of rows) if (!row.repeat) { row.page = pages[row.label]; row.clip = { page: row.page, yTop: 0, yBottom: 5 }; if (row.kind === 'equation') row.number = { 'eq:plain': '15', 'eq:side': '17', 'eq:stated': '18' }[row.label] }
  assert.deepEqual(rows.filter(r => r.kind === 'equation').map(r => r.via), ['proof', 'proof', 'proof'], 'only the proof cites them')
  const sections = paperLeanSections({ revision: 'a'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], rows, reached })
  const plain = page => sections.find(s => s.page === page).markdown.replace(/<[^>]+>/g, '')
  assert.match(plain(11), /Eq\. \(17\) · p\. 11 · used in the proof of [^\n]*[^]*side_identity[^]*theorem side_identity/)
  assert.match(plain(11), /Eq\. \(18\)[^]*def Stated/)
  assert.match(plain(15), /Used in the proof of [^\n]* · 3 items[^]*Eq\. \(17\) · p\. 11/)
  assert.doesNotMatch(plain(15), /theorem side_identity|def Stated/, 'shown once, where it stands')
  for (const page of [11, 15]) assert.doesNotMatch(plain(page), /kind mismatch/)
  // The one without Lean stays in the list under the proof only.
  assert.doesNotMatch(plain(11), /\(15\)/); assert.match(plain(15), /Eq\. \(15\)[^]*no Lean counterpart/)
  const anchors = sections.flatMap(s => [...s.markdown.matchAll(/<span id="(lean-label-[^"]+)"/g)].map(m => m[1]))
  assert.equal(new Set(anchors).size, anchors.length, 'each label has one place')
})

test('a result of the body is shown at its own page, also when an earlier proof uses it, and that proof points there', async () => {
  const { paperLeanSections } = await import('./paper-lean.mjs')
  const { paperLeanCorrespondence } = await import('../../shared/paper-lean-correspondence.mjs')
  const tex = String.raw`\begin{proposition}\label{prop:early} Early. \end{proposition}
\begin{proof} By Proposition~\ref{prop:late} and \eqref{eq:aside}. \end{proof}
\begin{equation}\label{eq:aside} x = x \end{equation}
\begin{assumption}\label{as:late} Assumed. \end{assumption}
\begin{proposition}\label{prop:late} Late, under Assumption~\ref{as:late}. \end{proposition}
\begin{proof} By Lemma~\ref{lem:deep}. \end{proof}
\appendix
\begin{lemma}\label{lem:deep} Deep. \end{lemma}
`
  const lean = ['prop:early', 'prop:late', 'lem:deep'].map(l => `-- ---- \\ref{${l}} ----\n-- > It holds.\ntheorem ${l.replace(':', '_')} : True := trivial\n`).join('')
  const { rows, reached } = paperLeanCorrespondence({ targets: [{ target: 'main', root: 'main.tex', read: () => tex, body: true }], companions: [{ file: 'checks/G.lean', content: lean }] })
  const pages = { 'prop:early': 22, 'eq:aside': 23, 'as:late': 24, 'prop:late': 24, 'lem:deep': 40 }
  for (const row of rows) if (!row.repeat) { row.page = pages[row.label]; row.clip = { page: row.page, yTop: 0, yBottom: 5 } }
  const sections = paperLeanSections({ revision: 'a'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], rows, reached })
  const plain = page => sections.find(s => s.page === page)?.markdown.replace(/<[^>]+>/g, '') ?? ''
  assert.match(plain(24), /theorem prop_late[^]*Used in the proof of [^\n]* · 1 items[^]*theorem lem_deep/, 'with what its own proof uses')
  assert.doesNotMatch(plain(22), /theorem prop_late|theorem lem_deep/)
  const fold = sections.find(s => s.page === 22).markdown.split('lean-proof-uses')[1]
  assert.match(fold, /2 items[^]*data-lean-jump-label="prop:late"/, 'the earlier proof points to it')
  const anchors = sections.flatMap(s => [...s.markdown.matchAll(/<span id="(lean-label-[^"]+)"/g)].map(m => m[1]))
  assert.equal(new Set(anchors).size, anchors.length, 'each label has one place')
})

test("a project identifier in a block's Lean opens its declaration's card and goes to its definition", async () => {
  const { paperLeanSections, estimateSectionHeight } = await import('./paper-lean.mjs')
  const { leanDeclarationIndex } = await import('../../shared/lean-identifiers.mjs')
  const MarkdownIt = (await import('markdown-it')).default
  const proofs = 'namespace P.S64\n\nstructure Population (n : ℕ) where\n  law : Fin n → ℝ\n\nend P.S64\n'
  const objects = 'namespace P.S64\nstructure Restated.Population (n : ℕ) where\n  law : Fin n → ℝ\nend P.S64\n'
  const body = [
    'open P.S64',
    'namespace P.Body',
    '/-- The potential outcomes. -/',
    'structure PotentialOutcomes where',
    '  y : ℝ',
    '/-- 𝒢 := σ(X). -/',
    'abbrev sigmaG (X : ℕ → ℝ) : ℕ := 0',
    '-- ---- \\ref{as:dgp} ----',
    '/-- Assumption 2.2: one row `s` of unit laws. -/',
    'structure DGP (s : Population n) (po : PotentialOutcomes) where',
    '  g : ℕ := sigmaG (fun k => s.law k)  -- uses Population, sigmaG',
    'end P.Body',
    '',
  ].join('\n')
  const leanIndex = leanDeclarationIndex([
    { file: 'checks/Proofs/S64.lean', content: proofs },
    { file: 'checks/Objects.lean', content: objects },
    { file: 'checks/Body.lean', content: body },
  ])
  const lines = body.split('\n')
  const at = text => lines.findIndex(line => line.includes(text)) + 1
  const block = (name, from, to, kind = 'structure') => ({ kind, name, qualified: `P.Body.${name}`, path: 'checks/Body.lean', startLine: from, endLine: to, part: null,
    source: lines.slice(from - 1, to).join('\n'), declaration: { line: from, text: lines.slice(from - 1, to).join('\n') }, check: null, fields: [] })
  const dgpRecord = {
    revision: 'b'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], reached: 3,
    rows: [
      row('T', { via: 'body', depth: 0, parent: null, line: 1 }),
      row('as:dgp', { via: 'statement', depth: 1, parent: 'T', kind: 'assumption', envName: 'Assumption', number: '2.2', line: 5,
        lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [block('DGP', at('-- ---- '), at('end P.Body') - 1)] } }),
      row('as:po', { via: 'statement', depth: 1, parent: 'T', kind: 'assumption', envName: 'Assumption', number: '2.1', line: 3,
        lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [block('PotentialOutcomes', at('/-- The potential'), at('  y : ℝ'))] } }),
    ],
  }
  const plain = paperLeanSections(dgpRecord)
  const section = paperLeanSections(dgpRecord, { leanIndex }).find(s => s.page === 1)
  const md = section.markdown
  const dgp = md.slice(md.indexOf('data-lean-label="as:dgp"'), md.indexOf('<template'))
  // The proofs' Population, read through the reader's restatement: its entry
  // in the column's Lean definitions, on the canvas.
  assert.match(dgp, /<span class="lean-def" data-lean-def="P\.S64\.Restated\.Population" data-lean-jump-label="lean:P\.S64\.Restated\.Population" data-lean-jump-target="main" data-lean-jump-page="" data-lean-from="Assumption 2\.2">Population<\/span>/)
  // A declaration the column states goes to its item there.
  assert.match(dgp, /<span class="lean-def" data-lean-def="P\.Body\.PotentialOutcomes" data-lean-jump-label="as:po" data-lean-jump-target="main" data-lean-jump-page="1" data-lean-from="Assumption 2\.2">PotentialOutcomes<\/span>/)
  assert.match(dgp, /data-lean-def="P\.Body\.sigmaG" data-lean-jump-label="lean:P\.Body\.sigmaG" data-lean-jump-target="main"[^>]*>sigmaG</)
  assert.ok(!md.includes('data-lean-file'), 'no name opens a file')
  // Not its own name, a bound variable, a field accessed through one, or a comment's words.
  assert.ok(!/data-lean-def="P\.Body\.DGP"/.test(dgp))
  assert.ok(!/data-lean-def="[^"]*">(s|s\.law|k)</.test(dgp))
  assert.equal([...dgp.matchAll(/data-lean-def="P\.Body\.sigmaG"/g)].length, 1)
  // One card per declaration, at the end of the section, with where the
  // proofs' original is and how the two are paired.
  assert.equal([...md.matchAll(/<template data-lean-def-card="P\.S64\.Restated\.Population">/g)].length, 1)
  const card = md.slice(md.indexOf('<template data-lean-def-card="P.S64.Restated.Population">'), md.indexOf('</template>', md.indexOf('<template data-lean-def-card="P.S64.Restated.Population">')))
  assert.match(card, /structure<\/span> <strong title="P\.S64\.Restated\.Population">Restated\.Population<\/strong> · <span style="color: #6a737d;">checks\/Objects\.lean:2<\/span>/)
  assert.match(card, /restatement of <span title="P\.S64\.Population">S64\.Population<\/span> · <span style="color: #6a737d;">checks\/Proofs\/S64\.lean:3<\/span> · matched by its <code>Restated\.<\/code> name/)
  assert.ok(!/\n\n/.test(card), 'a card is one HTML block')
  const poCard = md.slice(md.indexOf('<template data-lean-def-card="P.Body.PotentialOutcomes">'))
  assert.match(poCard, /In Paper ⇄ Lean as <span role="button" tabindex="0" data-lean-jump-label="as:po"[^>]*>Assumption 2\.1<\/span>/)
  assert.match(poCard, /The potential outcomes\./)
  // A card's Lean is not a line of the section, and the cards take no height.
  assert.ok(!/data-source-line/.test(md.slice(md.indexOf('<template'))))
  assert.equal(estimateSectionHeight(md), estimateSectionHeight(plain[0].markdown))
  // Without the project's declarations, the column is as it was.
  assert.ok(!plain[0].markdown.includes('data-lean-def'))
  // The section's Markdown renderer passes the marks and cards through.
  const html = new MarkdownIt({ html: true }).render(md)
  assert.match(html, /<template data-lean-def-card="P\.S64\.Restated\.Population">\n<div/)
  assert.match(html, /<span class="lean-def" data-lean-def="P\.Body\.sigmaG"/)
  assert.ok(!html.includes('&lt;template'))
})

// A name whose definition no paper item states still opens on the canvas.
// Every name the column links opens on the canvas, through the DocView like
// any column link, and never in an editor. The variable lines Lean adds to a
// declaration are shown with it.
test('every name the column links has its definition drawn on the canvas, with the variables Lean adds to it', async () => {
  const { paperLeanSections } = await import('./paper-lean.mjs')
  const { leanDeclarationIndex } = await import('../../shared/lean-identifiers.mjs')
  const body = [
    'namespace P.Body',
    'variable {n : ℕ}',
    '  (X : Fin n → ℝ)',
    '/-- The first helper. -/',
    'def helperA : ℕ := helperB',
    'def helperB : ℕ := 1',
    '-- ---- \\ref{as:x} ----',
    'structure Spec where',
    '  v : ℕ := helperA',
    'end P.Body',
    'def outside : ℕ := 0',
    '',
  ].join('\n')
  const leanIndex = leanDeclarationIndex([{ file: 'checks/Body.lean', content: body }])
  const lines = body.split('\n')
  const at = text => lines.findIndex(line => line.includes(text)) + 1
  const spec = { kind: 'structure', name: 'Spec', qualified: 'P.Body.Spec', path: 'checks/Body.lean', startLine: at('-- ----'), endLine: at('  v :'), part: null,
    source: lines.slice(at('-- ----') - 1, at('  v :')).join('\n'), declaration: { line: at('structure Spec'), text: lines.slice(at('structure Spec') - 1, at('  v :')).join('\n') }, check: null, fields: [] }
  const sections = paperLeanSections({
    revision: 'c'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], reached: 2,
    rows: [
      row('T', { via: 'body', depth: 0, parent: null }),
      row('as:x', { via: 'statement', depth: 1, parent: 'T', kind: 'assumption', envName: 'Assumption', number: '1',
        lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [spec] } }),
    ],
  }, { leanIndex })
  assert.equal(sections.length, 2)
  const [page, definitions] = sections
  // The item shows the variables in force above its Lean.
  const item = page.markdown.slice(page.markdown.indexOf('data-lean-label="as:x"'), page.markdown.indexOf('</main>'))
  assert.ok(item.indexOf('class="lean-vars"') < item.indexOf('>Spec<'))
  assert.match(item.replace(/<span[^>]*data-lean-bound[^>]*>([^<]*)<\/span>/g, '$1'), /class="lean-vars"[^]*variable[^]*\{n : ℕ\}[^]*\(X : Fin n → ℝ\)/)
  // A local is a click that shows where it is bound (as VS Code goes to a
  // variable's binder): the variables' own names and their uses.
  assert.match(item, /<span class="lean-def" data-lean-bound="n">n<\/span>/)
  assert.match(item, /<span class="lean-def" data-lean-bound="X">X<\/span>/)
  assert.ok(!/data-lean-bound="[^"]*" data-lean-jump-label/.test(item), 'a local opens nothing in the DocView')
  assert.match(item, /data-lean-def="P\.Body\.helperA" data-lean-jump-label="lean:P\.Body\.helperA" data-lean-jump-target="main"/)
  // The preamble follows the paper's pages, so each page's Lean stays level
  // with its page; each definition is anchored as a column item is, and it
  // includes what a definition names in turn; nothing unnamed.
  assert.equal(definitions.page, null)
  assert.equal(definitions.name, 'main-preamble')
  assert.match(definitions.markdown, /## Preamble/)
  const md = definitions.markdown
  const a = md.indexOf('<span id="lean-label-lean-P-Body-helperA" data-lean-label="lean:P.Body.helperA" data-lean-target="main"></span>')
  const b = md.indexOf('<span id="lean-label-lean-P-Body-helperB" data-lean-label="lean:P.Body.helperB" data-lean-target="main"></span>')
  assert.ok(a > 0 && b > a, 'both helpers, in file order')
  assert.ok(!md.includes('outside'))
  assert.match(md.slice(a, b), /The first helper\./)
  assert.match(md.slice(a, b), /class="lean-vars"/)
  assert.match(md.slice(a, b), /data-lean-def="P\.Body\.helperB" data-lean-jump-label="lean:P\.Body\.helperB"/)
  assert.ok(!md.includes('class="lean-item"'), 'a definition is not a paper item')
  assert.ok(!md.includes('data-lean-file'))
  // The column's listing finds each entry as a jump target.
  const entries = [...md.matchAll(/<span id="lean-label-[^"]+" data-lean-label="([^"]+)"(?: data-lean-target="([^"]+)")?>/g)].map(m => m[1])
  assert.deepEqual(entries, ['lean:P.Body.helperA', 'lean:P.Body.helperB'])
  // Without the project's declarations there is nothing to place.
  assert.equal(paperLeanSections({ revision: 'c'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], reached: 2,
    rows: [row('T', { via: 'body', depth: 0, parent: null })] }).length, 1)
})

// Main preambles and local preambles: what a main result reaches heads the
// column; what only one supplement result reaches is folded just above that
// result; what several supplement results share and no main result reaches
// goes in the main preamble under its own heading.
test('a supplement result has a local preamble of what only it names; main and shared names head the column', async () => {
  const { paperLeanSections } = await import('./paper-lean.mjs')
  const { leanDeclarationIndex } = await import('../../shared/lean-identifiers.mjs')
  const body = [
    'namespace P',
    'def mainHelper : ℕ := deepHelper',
    'def deepHelper : ℕ := 1',
    'def suppOnly : ℕ := 2',
    'def suppShared : ℕ := 3',
    'structure MainA where',
    '  v : ℕ := mainHelper',
    'structure SuppB where',
    '  v : ℕ := suppOnly + suppShared',
    'structure SuppC where',
    '  v : ℕ := suppShared',
    'end P',
    '',
  ].join('\n')
  const leanIndex = leanDeclarationIndex([{ file: 'checks/B.lean', content: body }])
  const lines = body.split('\n')
  const at = text => lines.findIndex(line => line.includes(text)) + 1
  const block = name => ({ kind: 'structure', name, qualified: `P.${name}`, path: 'checks/B.lean', startLine: at(`structure ${name}`), endLine: at(`structure ${name}`) + 1, part: null,
    source: lines.slice(at(`structure ${name}`) - 1, at(`structure ${name}`) + 1).join('\n'), declaration: { line: at(`structure ${name}`), text: lines.slice(at(`structure ${name}`) - 1, at(`structure ${name}`) + 1).join('\n') }, check: null, fields: [] })
  const item = (key, target, name, extra = {}) => row(key, { target, kind: 'assumption', envName: 'Assumption', number: key, via: 'statement', depth: 1, parent: 'T',
    lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [block(name)] }, ...extra })
  const sections = paperLeanSections({
    revision: 'd'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }, { target: 'supp', root: 'supp.tex' }], reached: 4,
    rows: [row('T', { via: 'body', depth: 0, parent: null }), item('a', 'main', 'MainA'), item('b', 'supp', 'SuppB'), item('c', 'supp', 'SuppC')],
  }, { leanIndex })
  const names = md => [...md.matchAll(/data-lean-label="lean:P\.([^"]+)" data-lean-target/g)].map(m => m[1])
  const preamble = sections.at(-1)
  const pages = sections.slice(0, -1)
  const shared = preamble.markdown.indexOf('## Shared by supplement results')
  assert.deepEqual(names(preamble.markdown.slice(0, shared)), ['mainHelper', 'deepHelper'], 'a main result and what it reaches in turn')
  assert.deepEqual(names(preamble.markdown.slice(shared)), ['suppShared'])
  const supp = pages.find(s => s.target === 'supp').markdown
  assert.deepEqual(names(supp), ['suppOnly'])
  const fold = supp.indexOf('<div class="lean-unfolded lean-preamble">')
  assert.ok(fold >= 0 && fold < supp.indexOf('data-lean-label="b"'), 'just above the result')
  assert.match(supp, /Preamble · 1 definition only Assumption b uses/)
  assert.ok(!/data-lean-label="lean:/.test(pages.find(s => s.target === 'main').markdown), 'a main result has no local preamble')
  // Every link has its target somewhere in the column.
  const all = sections.map(s => s.markdown).join('\n')
  const targets = new Set([...all.matchAll(/data-lean-label="([^"]+)"/g)].map(m => m[1]))
  for (const m of all.matchAll(/data-lean-jump-label="([^"]+)"/g)) assert.ok(targets.has(m[1]), m[1])
})

// A proved-by def states the claim in its body, so the column shows it whole,
// with the theorem that proves it; a block that holds several declarations
// (part (a) as a def beside the structure for (b) and (c)) shows them all.
test('a proved-by claim shows its whole def and its proof; a block of several declarations shows every one', () => {
  const claim = row('C', { via: 'body', depth: 0, parent: null, lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [{
    kind: 'theorem', provedBy: true, name: 'Corollary33', path: 'checks/C.lean', startLine: 1, part: null, source: '', declarations: ['Corollary33'],
    declaration: { line: 3, text: '/-- **Corollary 3.3**, as one statement. -/\ndef Corollary33 (K : ℕ) : Prop :=\n  TwoWayStatement K\n\n/-! ## Corollary 3.4 -/\n-- printed: Suppose' },
    check: { status: 'checked', statement: '∀ (K : ℕ), TwoWayStatement K', provedBy: 'P.Bridge.twoWay', assumes: [] } }] } })
  const assumption = row('as:dgp', { kind: 'assumption', envName: 'Assumption', number: '2.2', via: 'statement', depth: 1, parent: 'C', lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [{
    kind: 'def', name: 'sampleLaw', path: 'checks/M.lean', startLine: 1, part: null, declarations: ['sampleLaw', 'DGP'],
    source: '-- ---- \\ref{as:dgp} ----\n-- > (a) i.n.i.d.\nabbrev sampleLaw : ℕ := 0\n\nstructure DGP where\n  ind : True',
    declaration: { line: 3, text: 'abbrev sampleLaw : ℕ := 0' }, check: null }] } })
  const md = paperLeanMarkdown({ revision: 'e'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], reached: 2, rows: [claim, assumption] })
  assert.match(md, /proved by Bridge\.twoWay/)
  const c = md.slice(md.indexOf('data-lean-label="C"'), md.indexOf('data-lean-label="as:dgp"'))
  assert.match(c, />  TwoWayStatement K</, 'the def body, not just its signature')
  const code = c.slice(c.indexOf('<pre'), c.indexOf('<div class="lean-unfolded'))
  assert.ok(!/Corollary 3\.3\*\*|Corollary 3\.4|printed:/.test(code), 'neither its docstring nor the comments after it')
  const a = md.slice(md.indexOf('data-lean-label="as:dgp"'))
  assert.match(a, />sampleLaw</)
  assert.match(a, />DGP</)
  assert.match(a, /ind : True/)
})

// `(row n).μ.ε` used to link to nothing: names come from what Lean resolved
// them to (the build's `.ilean`, carried by the check record), each component
// of a field access on its own.
test("with Lean's references, a field reached through a dot links to the declaration Lean chose", async () => {
  const { paperLeanSections } = await import('./paper-lean.mjs')
  const { leanDeclarationIndex } = await import('../../shared/lean-identifiers.mjs')
  const model = [
    'namespace P',
    'structure ControlMean where',
    '  ε : ℕ',
    'structure Row where',
    '  μ : ControlMean',
    '-- ---- \\ref{as:x} ----',
    'def Bound (row : Row) : Prop :=',
    '  row.μ.ε ≤ 1',
    'end P',
    '',
  ].join('\n')
  const leanIndex = leanDeclarationIndex([{ file: 'checks/Model.lean', content: model }])
  const lines = model.split('\n')
  const at = text => lines.findIndex(line => line.includes(text)) + 1
  const use = (text, name) => { const line = at('row.μ.ε'); const col = lines[line - 1].indexOf(text, lines[line - 1].indexOf('row.') + 3); return [line, col, col + text.length, name] }
  const leanRefs = new Map([['checks/Model.lean', { names: ['P.Row.μ', 'P.ControlMean.ε'], at: [use('μ', 0), use('ε', 1)] }]])
  const block = { kind: 'def', name: 'Bound', qualified: 'P.Bound', path: 'checks/Model.lean', startLine: at('-- ----'), endLine: at('  row.μ.ε'), part: null, declarations: ['Bound'],
    source: lines.slice(at('-- ----') - 1, at('  row.μ.ε')).join('\n'), declaration: { line: at('def Bound'), text: lines.slice(at('def Bound') - 1, at('  row.μ.ε')).join('\n') }, check: null }
  const record = { revision: 'f'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], reached: 2,
    rows: [row('T', { via: 'body', depth: 0, parent: null }), row('as:x', { kind: 'assumption', envName: 'Assumption', number: '1', via: 'statement', depth: 1, parent: 'T',
      lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [block] } })] }
  const line = sections => sections.map(s => s.markdown).join('\n').split('\n').find(l => l.includes('≤') && l.includes('row'))
  const lean = line(paperLeanSections(record, { leanIndex, leanRefs }))
  assert.match(lean, /<span class="lean-def" data-lean-def="P\.Row\.μ"[^>]*>μ<\/span>\.<span class="lean-def" data-lean-def="P\.ControlMean\.ε"[^>]*>ε<\/span>/)
  // A field is read in its structure: its link goes to the structure's entry,
  // and the field has no preamble entry of its own, which would only repeat
  // its definition.
  assert.match(lean, /data-lean-def="P\.ControlMean\.ε" data-lean-jump-label="lean:P\.ControlMean"/)
  const all = paperLeanSections(record, { leanIndex, leanRefs }).map(s => s.markdown).join('\n')
  assert.ok(all.includes('data-lean-label="lean:P.ControlMean"'))
  assert.ok(!all.includes('data-lean-label="lean:P.ControlMean.ε"'))
  assert.ok(!all.includes('data-lean-label="lean:P.Row.μ"'))
  // Reading the text alone, the path is read through the binder's type to
  // its last field, and no component is Lean's: the counterfactual.
  const textual = line(paperLeanSections(record, { leanIndex }))
  assert.doesNotMatch(textual, /data-lean-def="P\.Row\.μ"/)
  assert.match(textual, /data-lean-def="P\.ControlMean\.ε"[^>]*>row\.μ\.ε</)
})

test('"proved by" and "argument" open their declarations, each drawn with its proof shown', async () => {
  const { paperLeanSections } = await import('./paper-lean.mjs')
  const { leanDeclarationIndex } = await import('../../shared/lean-identifiers.mjs')
  const body = [
    'namespace P',
    '-- ---- \\ref{thm:main} ----',
    '-- proved by: mainHolds',
    '-- argument: deepArgument',
    'def mainClaim : Prop := True',
    'theorem deepArgument : True := by',
    '  trivial',
    'theorem mainHolds : mainClaim := by',
    '  exact deepArgument',
    'end P',
    '',
  ].join('\n')
  const leanIndex = leanDeclarationIndex([{ file: 'checks/Main.lean', content: body }])
  const lines = body.split('\n')
  const claim = { kind: 'theorem', provedBy: true, name: 'mainClaim', qualified: 'P.mainClaim', path: 'checks/Main.lean', startLine: 2, endLine: 5, part: null,
    source: lines.slice(1, 5).join('\n'), declaration: { line: 5, text: lines[4] }, check: { status: 'checked', provedBy: 'P.mainHolds', assumes: [] }, fields: [] }
  const record = { revision: 'b'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], reached: 1,
    rows: [row('thm:main', { via: 'body', depth: 0, parent: null, line: 1, lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [claim] } })] }
  const md = paperLeanSections(record, { leanIndex }).map(s => s.markdown).join('\n')
  assert.match(md, /proved by <span role="button" tabindex="0" class="lean-def" data-lean-jump-label="lean:P\.mainHolds"/)
  assert.match(md, /argument: <span role="button" tabindex="0" class="lean-def" data-lean-jump-label="lean:P\.deepArgument"/)
  // Each is drawn in the preamble with its proof, shown.
  assert.match(md, /data-lean-label="lean:P\.mainHolds"[^]*?<div class="lean-unfolded lean-proof">\n<p class="lean-unfolded-label">Proof · 2 lines · checks\/Main\.lean:8<\/p>[^]*?exact deepArgument/)
  assert.match(md, /data-lean-label="lean:P\.deepArgument"[^]*?<div class="lean-unfolded lean-proof">\n<p class="lean-unfolded-label">Proof · 2 lines/)
})

test('two proved definitions on one remark each show their own statement, status and proof', async () => {
  const { createHash } = await import('node:crypto')
  const { paperLeanCorrespondence } = await import('../../shared/paper-lean-correspondence.mjs')
  const { paperLeanSections } = await import('./paper-lean.mjs')
  const { leanDeclarationIndex } = await import('../../shared/lean-identifiers.mjs')
  const label = 'rem:pair'
  const tex = [
    '\\begin{lemma}\\label{lem:main}A result.\\end{lemma}',
    '\\begin{proof}Use \\ref{rem:pair}.\\end{proof}',
    '\\begin{remark}\\label{rem:pair}Two results.\\end{remark}',
  ].join('\n')
  const file = 'checks/Pair.lean'
  const content = [
    'namespace P',
    'def Counts : Prop := True',
    '-- ---- \\ref{rem:pair} ----',
    '-- > Two results.',
    '-- proved by: weightsProof',
    'def weights : Prop :=',
    '  Counts → True',
    '-- ---- \\ref{rem:pair} ----',
    '-- > Two results.',
    '-- proved by: remainderProof',
    'def remainder : Prop :=',
    '  Counts → 1 = 1',
    'end P',
  ].join('\n')
  const companions = [{ file, content }, { file: 'checks/Proof.lean', content: [
    'namespace P', 'theorem weightsProof : weights := fun _ => trivial',
    'theorem remainderProof : remainder := fun _ => rfl', 'end P',
  ].join('\n') }]
  const targets = [{ target: 'main', root: 'main.tex', read: () => tex, body: true }]
  const leanIndex = leanDeclarationIndex(companions)
  const weights = { label, name: 'P.weights', provedBy: 'P.weightsProof', statement: 'Counts → True' }
  const remainder = { label, name: 'P.remainder', provedBy: 'P.remainderProof', statement: 'Counts → 1 = 1', sorry: true }
  const render = endpoints => {
    const records = new Map()
    if (endpoints) records.set(file, JSON.stringify({ version: 1, toolchain: 'leanprover/lean4:v4.36.0', file,
      sha256: createHash('sha256').update(content).digest('hex'), ok: true, endpoints }))
    const { rows, reached } = paperLeanCorrespondence({ targets, companions, records })
    const remark = rows.find(r => !r.repeat && r.label === label)
    assert.equal(remark.via, 'proof')
    assert.equal(remark.lean.pairing, 'paired')
    const md = paperLeanSections({ revision: 'a'.repeat(40), targets, rows, reached }, { leanIndex }).map(s => s.markdown).join('\n')
    assert.doesNotMatch(md, /kind mismatch|assumed in Lean, not proved/)
    assert.match(md, /Lean hypothesis:[^]*?Counts/)
    const first = md.indexOf('**weights**')
    const second = md.indexOf('**remainder**')
    assert.ok(first >= 0 && second > first)
    return [md.slice(first, second), md.slice(second).split('</div>')[0]]
  }
  for (const item of render()) assert.match(item, /○ not checked/)
  const [one, two] = render([remainder, weights])
  assert.match(one, /✓ checked[^]*proved by [^]*data-lean-jump-label="lean:P\.weightsProof"/)
  assert.doesNotMatch(one, /◐ partial|remainderProof/)
  assert.match(two, /◐ partial[^]*proved by [^]*data-lean-jump-label="lean:P\.remainderProof"/)
  assert.doesNotMatch(two, /✓ checked|weightsProof/)
  const [missing, only] = render([remainder])
  assert.match(missing, /○ not checked/)
  assert.doesNotMatch(missing, /remainderProof|◐ partial/)
  assert.match(only, /◐ partial/)
  const ordinary = paperLeanCorrespondence({ targets, companions: [
    { file, content: '-- ---- \\ref{rem:pair} ----\ntheorem about : True := trivial\n' },
  ] })
  assert.equal(ordinary.rows.find(r => r.label === label).lean.pairing, 'kind-mismatch')
})

test('a definition opened from the column shows its notation, each meaning linked through field access', async () => {
  const { paperLeanSections } = await import('./paper-lean.mjs')
  const { leanDeclarationIndex } = await import('../../shared/lean-identifiers.mjs')
  const body = [
    'namespace P',
    'structure Fits where',
    '  μtilde : ℕ → ℝ',
    'def Fits.Δ (t : Fits) (k : ℕ) : ℝ := t.μtilde k',
    'structure Row where',
    '  fit : Fits',
    'variable (model : Row)',
    'local notation "Δ" => model.fit.Δ',
    'local notation "μ̃" => model.fit.μtilde',
    'def residualSum : ℝ := Δ 0 + μ̃ 1',
    '-- ---- \\ref{thm:main} ----',
    'theorem mainClaim : residualSum model = residualSum model := rfl',
    'end P',
    '',
  ].join('\n')
  const leanIndex = leanDeclarationIndex([{ file: 'checks/Main.lean', content: body }])
  const lines = body.split('\n')
  const claim = { kind: 'theorem', name: 'mainClaim', qualified: 'P.mainClaim', path: 'checks/Main.lean', startLine: 11, endLine: 12, part: null,
    source: lines.slice(10, 12).join('\n'), declaration: { line: 12, text: lines[11] }, check: null, fields: [] }
  const record = { revision: 'b'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], reached: 1,
    rows: [row('thm:main', { via: 'body', depth: 0, parent: null, line: 1, lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [claim] } })] }
  const md = paperLeanSections(record, { leanIndex }).map(s => s.markdown).join('\n')
  const entry = md.slice(md.indexOf('data-lean-label="lean:P.residualSum"'))
  const notation = entry.slice(entry.indexOf('notation in force'))
  const box = notation.slice(0, notation.indexOf('</div>'))
  assert.match(box, /data-lean-def="P\.Fits\.Δ"[^>]*>model\.fit\.Δ</, 'a declaration in the field\'s structure namespace')
  assert.match(box, /data-lean-def="P\.Fits\.μtilde"[^>]*>model\.fit\.μtilde</, 'a field of a field')
})

test("a block of several declarations shows the notation any of them uses", async () => {
  const { paperLeanSections } = await import('./paper-lean.mjs')
  const { leanDeclarationIndex } = await import('../../shared/lean-identifiers.mjs')
  const body = [
    'namespace P',
    'def historyValues (k : ℕ) : ℝ := k',
    'local notation "π" => (1 : ℝ)',
    'local postfix:max "(X)" => historyValues',
    '-- ---- \\ref{eq:two} ----',
    'def first : ℝ := π',
    'def second : ℝ := π(X)',
    'end P',
    '',
  ].join('\n')
  const leanIndex = leanDeclarationIndex([{ file: 'checks/Main.lean', content: body }])
  const lines = body.split('\n')
  const block = { kind: 'def', name: 'first', qualified: 'P.first', declarations: ['first', 'second'], path: 'checks/Main.lean', startLine: 5, endLine: 7, part: null,
    source: lines.slice(4, 7).join('\n'), declaration: { line: 6, text: lines[5] }, check: null, fields: [] }
  const record = { revision: 'b'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], reached: 1,
    rows: [row('eq:two', { via: 'body', depth: 0, parent: null, line: 1, kind: 'equation', envName: null, number: '1',
      lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [block] } })] }
  const md = paperLeanSections(record, { leanIndex }).map(s => s.markdown).join('\n')
  const notation = md.slice(md.indexOf('notation in force'))
  const box = notation.slice(0, notation.indexOf('</div>'))
  assert.match(box, /postfix/, 'the second declaration\'s notation is shown')
  assert.match(box, /data-lean-def="P\.historyValues"/)
})

test('a notation symbol in a declaration goes where its meaning goes', async () => {
  const { paperLeanSections } = await import('./paper-lean.mjs')
  const { leanDeclarationIndex } = await import('../../shared/lean-identifiers.mjs')
  const body = [
    'namespace P',
    'def forecastResidual : ℝ := 1',
    'local notation "Δ" => forecastResidual',
    '-- ---- \\ref{eq:sum} ----',
    'def contributions : ℝ := Δ + Δ',
    'end P',
    '',
  ].join('\n')
  const leanIndex = leanDeclarationIndex([{ file: 'checks/Main.lean', content: body }])
  const lines = body.split('\n')
  const block = { kind: 'def', name: 'contributions', qualified: 'P.contributions', path: 'checks/Main.lean', startLine: 4, endLine: 5, part: null,
    source: lines.slice(3, 5).join('\n'), declaration: { line: 5, text: lines[4] }, check: null, fields: [] }
  const record = { revision: 'b'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], reached: 1,
    rows: [row('eq:sum', { via: 'body', depth: 0, parent: null, line: 1, kind: 'equation', envName: null, number: '1',
      lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [block] } })] }
  const md = paperLeanSections(record, { leanIndex }).map(s => s.markdown).join('\n')
  const code = md.slice(md.indexOf('contributions</span>'))
  assert.match(code, /data-lean-def="P\.forecastResidual"[^>]*>Δ</)
})

test('a postfix notation symbol at its use links to what it stands for', async () => {
  const { paperLeanSections } = await import('./paper-lean.mjs')
  const { leanDeclarationIndex } = await import('../../shared/lean-identifiers.mjs')
  const body = [
    'namespace P',
    'abbrev Outcome := ℝ',
    'def historyValues (k : ℕ) : Outcome := k',
    'local postfix:max "(X)" => historyValues',
    '-- ---- \\ref{eq:res} ----',
    'def residual (k j : ℕ) : ℝ := P.historyValues k + k(X) + j(X)',
    'end P',
    '',
  ].join('\n')
  const leanIndex = leanDeclarationIndex([{ file: 'checks/Main.lean', content: body }])
  const lines = body.split('\n')
  const block = { kind: 'def', name: 'residual', qualified: 'P.residual', path: 'checks/Main.lean', startLine: 5, endLine: 6, part: null,
    source: lines.slice(4, 6).join('\n'), declaration: { line: 6, text: lines[5] }, check: null, fields: [] }
  const record = { revision: 'b'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], reached: 1,
    rows: [row('eq:res', { via: 'body', depth: 0, parent: null, line: 1, kind: 'equation', envName: null, number: '1',
      lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [block] } })] }
  const md = paperLeanSections(record, { leanIndex }).map(s => s.markdown).join('\n')
  const code = md.slice(md.indexOf('residual</span>'))
  assert.match(code, /data-lean-def="P\.historyValues"[^>]*>\(X\)</)
  const first = lines[5].indexOf('(X)'), last = lines[5].lastIndexOf('(X)')
  const leanRefs = new Map([['checks/Main.lean', { names: [], at: [], notations: [
    { line: 6, start: first, end: first + 3, expansion: 'historyValues k', type: 'ℝ', elaboratedType: 'Outcome', head: 'P.historyValues' },
    { line: 6, start: last, end: last + 3, expansion: 'historyValues j', type: 'ℝ', head: 'P.historyValues' },
  ] }]])
  const measured = paperLeanSections(record, { leanIndex, leanRefs }).map(s => s.markdown).join('\n')
  assert.match(measured, /data-lean-def="P\.historyValues"[^>]+data-lean-notation="\(X\) : Outcome \(= ℝ\) := historyValues k"[^]*?\(X\)<\/span>[^]*?data-lean-notation="\(X\) : ℝ := historyValues j"/)
  assert.equal([...measured.matchAll(/data-lean-notation=/g)].length, 2)
})

test('a declaration shows its recorded alias body immediately beneath its signature', async () => {
  const { paperLeanSections } = await import('./paper-lean.mjs')
  const { leanDeclarationIndex } = await import('../../shared/lean-identifiers.mjs')
  const lines = [
    'namespace P',
    'abbrev common (f : Nat → Nat) : Nat → Nat → Nat := fun _ => f',
    'abbrev historyValues (f : Nat → Nat) := common f',
    '-- ---- \\ref{eq:res} ----',
    'def residual (f : Nat → Nat) := historyValues f 0 1',
    'end P',
  ]
  const path = 'checks/Main.lean'
  const leanIndex = leanDeclarationIndex([{ file: path, content: lines.join('\n') }])
  const block = { kind: 'def', name: 'residual', qualified: 'P.residual', path, startLine: 4, endLine: 5, part: null,
    source: lines.slice(3, 5).join('\n'), declaration: { line: 5, text: lines[4] }, check: null, fields: [] }
  const record = { revision: 'b'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], reached: 1,
    rows: [row('eq:res', { via: 'body', depth: 0, parent: null, line: 1, kind: 'equation', envName: null, number: '1',
      lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [block] } })] }
  const aliasBodies = { 'P.historyValues': 'fun (_ : Nat) (z : Nat) => f z' }
  const leanRefs = new Map([[path, { aliasBodies }]])
  const preamble = paperLeanSections(record, { leanIndex, leanRefs }).find(section => section.name === 'main-preamble').markdown
  assert.match(preamble, /data-lean-label="lean:P\.historyValues"[^]*?<\/pre>\n\n<div class="lean-alias-body">/)
  assert.match(preamble.replace(/<[^>]*>/g, ''), /Unfolds to\s*fun \(_ : Nat\) \(z : Nat\) =&gt; f z/)
  const withoutBodies = paperLeanSections(record, { leanIndex }).find(section => section.name === 'main-preamble').markdown
  assert.doesNotMatch(withoutBodies, /class="lean-alias-body"/)
})

// Two files as a reader's companion has them: a scoped mixfix notation in
// one, and in the other a `D` that means something different in each section.
const scopedNotationFiles = () => {
  const reader = [
    'namespace Proj.Reader',
    '/-- the function f at every unit -/',
    'abbrev repeatAcrossUnits {n : ℕ} {Ω : Type*} (f : Ω → ℝ) : Fin n → Ω → ℝ := fun _ z => f z',
    'scoped notation:max "repeat " n:max f:max => @repeatAcrossUnits n _ f',
    'end Proj.Reader',
    '',
  ].join('\n')
  const paper = [
    'import Reader',
    'namespace Proj.Paper',
    'open scoped Proj.Reader',
    'structure PO where',
    '  D : ℕ → ℝ',
    'structure Model where',
    '  po : PO',
    'variable {n : ℕ}',
    'section One',
    'variable (model : Model)',
    'local notation "D" => repeat n model.po.D',
    '-- ---- \\ref{eq:one} ----',
    'def first : Fin n → ℕ → ℝ := D',
    'end One',
    'section Two',
    'variable (po : PO) (sample : ℕ → ℕ)',
    'local notation "D" => po.D ∘ sample',
    '-- ---- \\ref{eq:two} ----',
    'def second : ℕ → ℝ := D',
    'end Two',
    'end Proj.Paper',
    '',
  ].join('\n')
  return { reader, paper }
}

const columnOf = async (files, blocks) => {
  const { paperLeanSections } = await import('./paper-lean.mjs')
  const { leanDeclarationIndex } = await import('../../shared/lean-identifiers.mjs')
  const leanIndex = leanDeclarationIndex(files)
  const record = { revision: 'b'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], reached: blocks.length,
    rows: blocks.map(([label, block], i) => row(label, { via: 'body', depth: 0, parent: null, line: i + 1, kind: 'equation', envName: null, number: String(i + 1),
      lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [block] } })) }
  return paperLeanSections(record, { leanIndex }).map(s => s.markdown).join('\n')
}

const blockAt = (path, content, name, qualified, header) => {
  const lines = content.split('\n')
  return { kind: 'def', name, qualified, path, startLine: header, endLine: header + 1, part: null,
    source: lines.slice(header - 1, header + 1).join('\n'), declaration: { line: header + 1, text: lines[header] }, check: null, fields: [] }
}

// One item's part of the column: from its anchor to the next item's.
const itemOf = (md, label) => {
  const from = md.indexOf(`data-lean-label="${label}"`)
  const next = md.indexOf('data-lean-label="', from + 1)
  return md.slice(from, next < 0 ? undefined : next)
}

test('a scoped mixfix notation from another file links where it is used, and each section\'s D goes to its own meaning', async () => {
  const { reader, paper } = scopedNotationFiles()
  const md = await columnOf([{ file: 'checks/Reader.lean', content: reader }, { file: 'checks/Paper.lean', content: paper }], [
    ['eq:one', blockAt('checks/Paper.lean', paper, 'first', 'Proj.Paper.first', 12)],
    ['eq:two', blockAt('checks/Paper.lean', paper, 'second', 'Proj.Paper.second', 18)],
  ])
  const one = itemOf(md, 'eq:one'), two = itemOf(md, 'eq:two')
  const boxOf = item => item.slice(item.indexOf('notation in force'), item.indexOf('</div>', item.indexOf('notation in force')))
  const text = html => html.replace(/<[^>]*>/g, '').replaceAll('&gt;', '>')
  // Section One: the whole local binding above the declaration, every name in it linked.
  assert.match(text(boxOf(one)), /local notation "D" => repeat n model\.po\.D/)
  assert.match(boxOf(one), /data-lean-def="Proj\.Reader\.repeatAcrossUnits"[^>]*>repeatAcrossUnits</, 'the other file\'s notation, its names read there')
  assert.match(boxOf(one), /data-lean-def="Proj\.Reader\.repeatAcrossUnits"[^>]*>repeat</, 'the keyword of a scoped notation from another file')
  assert.match(boxOf(one), /data-lean-def="Proj\.Paper\.PO\.D"[^>]*>model\.po\.D</, 'a field path through the section\'s variable')
  assert.doesNotMatch(boxOf(one), /∘ sample/, 'the other section\'s D is not in force here')
  // Section One's D opens what it stands for: repeat, the scoped notation's function.
  assert.match(one, /data-lean-def="Proj\.Reader\.repeatAcrossUnits"[^>]*>D</)
  // Section Two: its own D.
  assert.match(text(boxOf(two)), /local notation "D" => po\.D ∘ sample/)
  assert.match(boxOf(two), /data-lean-def="Proj\.Paper\.PO\.D"[^>]*>po\.D</)
  assert.doesNotMatch(boxOf(two), /repeat/)
  assert.match(two, /data-lean-def="Proj\.Paper\.PO\.D"[^>]*>D</)
  assert.doesNotMatch(two, /repeatAcrossUnits"[^>]*>D</)
})

test('a postfix notation written in another notation goes where that one goes, through nested aliases', async () => {
  const { reader } = scopedNotationFiles()
  const paper = [
    'import Reader',
    'namespace Proj.Reader',
    'def common (f : ℕ → ℝ) : ℕ → ℕ → ℝ := fun _ => f',
    'def historyValues (f : ℕ → ℝ) := common f',
    'variable {n : ℕ}',
    'local notation:max f:max "(X)" => repeat n f',
    'local notation "μ̃" => historyValues',
    '-- ---- \\ref{eq:x} ----',
    'def residual (g : ℕ → ℝ) := g(X) + μ̃ g 0 0',
    'end Proj.Reader',
    '',
  ].join('\n')
  const md = await columnOf([{ file: 'checks/Reader.lean', content: reader }, { file: 'checks/Paper.lean', content: paper }], [
    ['eq:x', blockAt('checks/Paper.lean', paper, 'residual', 'Proj.Reader.residual', 8)],
  ])
  const code = md.slice(md.indexOf('residual</span>'))
  assert.match(code, /data-lean-def="Proj\.Reader\.repeatAcrossUnits"[^>]*>\(X\)</, '(X) is repeat n f: it goes where repeat goes')
  assert.match(code, /data-lean-def="Proj\.Reader\.historyValues"[^>]*>μ̃</)
  // The alias's own entry links the alias it is written in.
  const entry = itemOf(md, 'lean:Proj.Reader.historyValues')
  assert.match(entry, /data-lean-def="Proj\.Reader\.common"[^>]*>common</)
})

test("a field path through a declaration's own binder links by the binder's type", async () => {
  const content = [
    'namespace P',
    'structure Units where',
    '  law : ℕ → ℝ',
    'structure Fits where',
    '  μtilde : ℕ → ℝ',
    '  F : Type',
    'section Assignment',
    'set_option hygiene false',
    'local notation "P" => u.law',
    'set_option hygiene true',
    '-- ---- \\ref{as:dgp} ----',
    'structure DGP (u : Units) where',
    '  π : ℕ → ℝ',
    '  bounded : ∀ i, P i ≤ π i',
    'end Assignment',
    '-- ---- \\ref{eq:fit} ----',
    'def residual (t : Fits) (f : t.F) (k : ℕ) : ℝ := t.μtilde k',
    '-- ---- \\ref{eq:two} ----',
    'def clash (k : ℕ) : ℝ := (fun (t : Fits) => t.μtilde k) ⟨id, ℕ⟩ + (fun (t : Units) => t.law k) ⟨id⟩',
    'end P',
    '',
  ].join('\n')
  const file = 'checks/Main.lean'
  const lines = content.split('\n')
  const block = (name, header, last) => ({ kind: name === 'DGP' ? 'structure' : 'def', name, qualified: `P.${name}`, path: file, startLine: header, endLine: last, part: null,
    source: lines.slice(header - 1, last).join('\n'), declaration: { line: header + 1, text: lines.slice(header, last).join('\n') }, check: null, fields: [] })
  const md = await columnOf([{ file, content }], [['as:dgp', block('DGP', 11, 14)], ['eq:fit', block('residual', 16, 17)], ['eq:two', block('clash', 18, 19)]])
  const dgp = itemOf(md, 'as:dgp'), fit = itemOf(md, 'eq:fit'), two = itemOf(md, 'eq:two')
  // The notation's `u` is the structure's own parameter.
  assert.match(dgp, /data-lean-def="P\.Units\.law"[^>]*>u\.law</)
  // A binder of the declaration, in its body and in another binder's type.
  assert.match(fit, /data-lean-def="P\.Fits\.μtilde"[^>]*>t\.μtilde</)
  assert.match(fit, /data-lean-def="P\.Fits\.F"[^>]*>t\.F</)
  // One name bound at two types is neither.
  assert.doesNotMatch(two, /data-lean-def="[^"]*"[^>]*>t\.(μtilde|law)</)
})

test('a field path after an application links by the function\'s result type', async () => {
  const content = [
    'namespace P',
    'structure Units where',
    '  law : ℕ → ℝ',
    'structure Row (n : ℕ) where',
    '  u : Units',
    'variable (row : ∀ n, Row n)',
    'local notation "P" => (row n).u.law',
    '-- ---- \\ref{eq:p} ----',
    'def total (n : ℕ) : ℝ := P 0 + (row (n + 1)).u.law 1',
    '-- ---- \\ref{eq:q} ----',
    'def mixed (n : ℕ) (other : ℕ → Row n) : ℝ := (row n).u.law 0 + (other n).u.law 0',
    '-- ---- \\ref{eq:r} ----',
    'def shadow (u : ℕ) : ℝ := (row u).u.law 0',
    'end P',
    '',
  ].join('\n')
  const file = 'checks/Main.lean'
  const lines = content.split('\n')
  const block = (name, header) => ({ kind: 'def', name, qualified: `P.${name}`, path: file, startLine: header, endLine: header + 1, part: null,
    source: lines.slice(header - 1, header + 1).join('\n'), declaration: { line: header + 1, text: lines[header] }, check: null, fields: [] })
  const md = await columnOf([{ file, content }], [['eq:p', block('total', 8)], ['eq:q', block('mixed', 10)], ['eq:r', block('shadow', 12)]])
  const p = itemOf(md, 'eq:p'), q = itemOf(md, 'eq:q')
  // `u` is bound here as a number; after `(row u).` the path is still Row's.
  assert.match(itemOf(md, 'eq:r'), /data-lean-def="P\.Units\.law"[^>]*>u\.law</)
  // In the notation box: `(row n).u.law`, read through `row : ∀ n, Row n`.
  assert.match(p, /data-lean-def="P\.Units\.law"[^>]*>u\.law</)
  // Two different functions applied before the same path: neither is guessed.
  assert.doesNotMatch(q, /data-lean-def="[^"]*"[^>]*>u\.law</)
})

test('a notation whose meaning is a lambda goes where the lambda\'s body goes', async () => {
  const content = [
    'namespace P',
    'structure Units where',
    '  law : ℕ → ℝ',
    'def Units.sampleLaw (u : Units) : ℕ → ℝ := u.law',
    'structure Row (n : ℕ) where',
    '  u : Units',
    'variable (row : ∀ n, Row n)',
    'local notation "Pr" => (fun n => (row n).u.sampleLaw)',
    'local notation "L" => fun k => λ j => (row k).u.law j',
    '-- ---- \\ref{eq:pr} ----',
    'def chance (n : ℕ) : ℝ := Pr n 0 + L n 1',
    'end P',
    '',
  ].join('\n')
  const file = 'checks/Main.lean'
  const lines = content.split('\n')
  const block = { kind: 'def', name: 'chance', qualified: 'P.chance', path: file, startLine: 10, endLine: 11, part: null,
    source: lines.slice(9, 11).join('\n'), declaration: { line: 11, text: lines[10] }, check: null, fields: [] }
  const md = await columnOf([{ file, content }], [['eq:pr', block]])
  const item = itemOf(md, 'eq:pr')
  const code = item.slice(item.indexOf('chance</span>'))
  assert.match(code, /data-lean-def="P\.Units\.sampleLaw"[^>]*>Pr</)
  assert.match(code, /data-lean-def="P\.Units\.law"[^>]*>L</)
  // The whole binding is in the box, its path linked.
  const box = item.slice(item.indexOf('notation in force'), item.indexOf('</div>', item.indexOf('notation in force')))
  assert.match(box.replace(/<[^>]*>/g, '').replaceAll('&gt;', '>'), /local notation "Pr" => \(fun n => \(row n\)\.u\.sampleLaw\)/)
  assert.match(box, /data-lean-def="P\.Units\.sampleLaw"[^>]*>u\.sampleLaw</)
})

test("a notation use's card sits on its symbol, never on a closing bracket; an application's on its head name", async () => {
  const { paperLeanSections } = await import('./paper-lean.mjs')
  const { leanDeclarationIndex } = await import('../../shared/lean-identifiers.mjs')
  const content = [
    'namespace P',
    'def empirical (f : ℕ → ℝ) : ℝ := f 0',
    'def poissonRow (n : ℕ) : ℕ → ℝ := fun _ => n',
    'local notation "P̂[" f "]" => empirical f',
    '-- ---- \\ref{eq:e} ----',
    'def nominal (n : ℕ) : ℝ := P̂[ (poissonRow n) ]',
    'end P',
    '',
  ].join('\n')
  const file = 'checks/Main.lean'
  const lines = content.split('\n')
  const line = lines[5]
  const col = text => line.indexOf(text)
  // What Lean's notation probe records: a row per atom of each macro use.
  const notations = [
    { line: 6, start: col('P̂['), end: col('P̂[') + 'P̂['.length, expansion: 'empirical (poissonRow n)', type: 'ℝ', head: 'P.empirical' },
    { line: 6, start: line.lastIndexOf(']'), end: line.lastIndexOf(']') + 1, expansion: 'empirical (poissonRow n)', type: 'ℝ', head: 'P.empirical' },
    { line: 6, start: col('(poissonRow'), end: col('(poissonRow') + 1, expansion: 'poissonRow n', type: 'ℕ → ℝ', head: 'P.poissonRow' },
    { line: 6, start: col('n) ]') + 1, end: col('n) ]') + 2, expansion: 'poissonRow n', type: 'ℕ → ℝ', head: 'P.poissonRow' },
  ]
  const leanIndex = leanDeclarationIndex([{ file, content }])
  const block = { kind: 'def', name: 'nominal', qualified: 'P.nominal', path: file, startLine: 5, endLine: 6, part: null,
    source: lines.slice(4, 6).join('\n'), declaration: { line: 6, text: line }, check: null, fields: [] }
  const record = { revision: 'b'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], reached: 1,
    rows: [row('eq:e', { via: 'body', depth: 0, parent: null, line: 1, kind: 'equation', envName: null, number: '1',
      lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [block] } })] }
  const md = paperLeanSections(record, { leanIndex, leanRefs: new Map([[file, { names: [], at: [], notations }]]) }).map(s => s.markdown).join('\n')
  const code = md.slice(md.indexOf('nominal</span>'))
  const cards = [...code.matchAll(/data-lean-notation="([^"]*)"[^>]*>((?:<[^>]*>)*)([^<]*)</g)].map(m => [m[3], m[1]])
  assert.deepEqual(cards, [
    ['P̂[', 'P̂[ : ℝ := empirical (poissonRow n)'],
    ['poissonRow', 'poissonRow : ℕ → ℝ := poissonRow n'],
  ])
})

test('a block edited after its Lean check shows the Lean as it now reads, and says so', async () => {
  const { paperLeanSections } = await import('./paper-lean.mjs')
  const body = ['namespace P', '-- ---- \\ref{thm:main} ----', 'theorem mainClaim : 2 = 2 := rfl', 'end P', ''].join('\n')
  const lines = body.split('\n')
  const claim = { kind: 'theorem', name: 'mainClaim', qualified: 'P.mainClaim', path: 'checks/Main.lean', startLine: 2, endLine: 3, part: null,
    source: lines.slice(1, 3).join('\n'), declaration: { line: 3, text: lines[2] },
    check: { status: 'stale', statement: 'OLD_STATEMENT : 1 = 1', checkedAt: '2026-12-11T07:00:00.000Z', assumes: [] }, fields: [] }
  const record = { revision: 'b'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], reached: 1,
    rows: [row('thm:main', { via: 'body', depth: 0, parent: null, line: 1, lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [claim] } })] }
  const md = paperLeanSections(record).map(s => s.markdown).join('\n')
  assert.doesNotMatch(md, /OLD_STATEMENT/, 'the statement from before the edit is not shown')
  assert.match(md, /Edited after its last Lean check \(last checked 2026-12-11 07:00 UTC\)/)
  assert.match(md, /mainClaim/)
})

test('a definition entry says which paper item it is printed as, linked when the column shows that item', async () => {
  const { paperLeanSections } = await import('./paper-lean.mjs')
  const { leanDeclarationIndex } = await import('../../shared/lean-identifiers.mjs')
  const content = [
    'namespace P',
    '-- ---- \\ref{eq:loss} ----',
    'def forecastLoss (k : ℕ) : ℝ := k',
    'def fittedMean (k : ℕ) : ℝ := k',
    '-- ---- \\ref{eq:mean} ----',
    'def meanTarget (k : ℕ) : ℝ := k',
    'def meanHelper (k : ℕ) : ℝ := k',
    '-- ---- \\ref{thm:main} ----',
    'theorem main : forecastLoss 0 + fittedMean 0 = meanTarget 0 + meanHelper 0 := rfl',
    'end P',
    '',
  ].join('\n')
  const file = 'checks/Main.lean'
  const lines = content.split('\n')
  const leanIndex = leanDeclarationIndex([{ file, content }])
  const block = (name, names, header, last, kind = 'def') => ({ kind, name, qualified: `P.${name}`, declarations: names, path: file, startLine: header, endLine: last, part: null,
    source: lines.slice(header - 1, last).join('\n'), declaration: { line: header + 1, text: lines[header] }, check: null, fields: [] })
  const lean = blocks => ({ pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks })
  const record = { revision: 'b'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], reached: 2,
    rows: [
      row('thm:main', { via: 'body', depth: 0, parent: null, line: 1, page: 3, clip: { page: 3, yTop: 0, yBottom: 1 }, lean: lean([block('main', ['main'], 8, 9, 'theorem')]) }),
      row('eq:mean', { via: 'statement', depth: 1, parent: 'thm:main', kind: 'equation', envName: null, number: '2.1', page: 5, clip: { page: 5, yTop: 0, yBottom: 1 }, lean: lean([block('meanTarget', ['meanTarget', 'meanHelper'], 5, 7)]) }),
      // Printed in the appendix, which no result the column shows reaches.
      row('eq:loss', { via: 'unreached', depth: 0, parent: null, kind: 'equation', envName: null, number: 'A.3', page: 44, clip: { page: 44, yTop: 0, yBottom: 1 }, lean: { ...lean([block('forecastLoss', ['forecastLoss', 'fittedMean'], 2, 4)]), pairing: 'empty-header' } }),
    ] }
  const md = paperLeanSections(record, { leanIndex }).map(s => s.markdown).join('\n')
  const entry = name => itemOf(md, `lean:P.${name}`)
  // Both declarations of (A.3)'s block, though the column does not show (A.3).
  for (const name of ['forecastLoss', 'fittedMean']) {
    assert.match(entry(name), /class="lean-printed"[^>]*>printed as <span role="button"[^>]* data-paper-label="eq:loss" data-paper-target="main" data-paper-name="Eq\. \(A\.3\)" data-paper-page="44"[^>]*>Eq\. \(A\.3\) · p\. 44<\/span>/)
    assert.doesNotMatch(/<p class="lean-printed"[^]*?<\/p>/.exec(entry(name))[0], /data-lean-jump-label/, 'not a column jump: the column has no entry for it')
  }
  // A declaration beside (2.1)'s own, which the column shows: a link to it.
  assert.match(entry('meanHelper'), /class="lean-printed"[^>]*>printed as <span role="button"[^>]*data-lean-jump-label="eq:mean"[^>]*>Eq\. \(2\.1\) · p\. 5<\/span>/)
})

// A pairing is the TeX a block's `-- >` quotes beside the Lean under them. A
// Lean check compares the Lean with its record only, so when the paper's
// statement changes and the Lean does not, the check still reads ✓: the
// column says the pairing is stale, and shows what changed.
test('a ✓ never vouches for a pairing whose printed statement changed since the Lean quoted it', async () => {
  const { createHash } = await import('node:crypto')
  const { paperLeanCorrespondence } = await import('../../shared/paper-lean-correspondence.mjs')
  const lean = (quote, quoted = true) => `-- ---- \\ref{lem:sym} ----
${quoted ? `-- > ${quote}\n` : ''}theorem sym : True := trivial
`
  const quote = 'For every assignment $a$, the statistic is symmetric in $a$.'
  const column = (printed, companion) => {
    const files = { 'main.tex': `\\documentclass{article}\n\\begin{document}\n\\begin{lemma}\\label{lem:sym}\n${printed}\n\\end{lemma}\n\\end{document}\n` }
    const content = companion
    const record = JSON.stringify({ version: 1, toolchain: 'leanprover/lean4:v4.36.0', file: 'checks/Sym.lean', sha256: createHash('sha256').update(content).digest('hex'),
      ok: true, checkedAt: '2026-12-01T00:00:00Z', endpoints: [{ label: 'lem:sym', name: 'sym', statement: 'True', axioms: [], sorry: false }] })
    const { rows, reached } = paperLeanCorrespondence({
      targets: [{ target: 'main', root: 'main.tex', read: file => files[file] ?? null, theoremMap: { 'lem:sym': { envName: 'Lemma', number: '1', page: 1 } }, body: true }],
      companions: [{ file: 'checks/Sym.lean', content }], records: new Map([['checks/Sym.lean', record]]),
    })
    const block = rows.find(r => r.label === 'lem:sym').lean.blocks.find(b => b.kind === 'theorem')
    assert.equal(block.check.status, 'checked', 'the Lean and its record agree: Lean checked it')
    return { block, md: paperLeanMarkdown({ revision: 'c'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], reached, rows }) }
  }
  // The print as the Lean quoted it: a plain ✓.
  const same = column(quote, lean(quote))
  assert.match(same.md, /\*\*✓ checked\*\*/)
  assert.doesNotMatch(same.md, /⚠ the printed statement changed|no longer found|not compared with the print/)

  // The paper changed a word; the Lean and its record did not.
  const changed = column('For every assignment $a$, the statistic is antisymmetric in $a$.', lean(quote))
  assert.doesNotMatch(changed.md, /\*\*✓ checked\*\*/)
  assert.match(changed.md, /✓ Lean checked · ⚠ the printed statement changed since this Lean quoted it/)
  assert.match(changed.md, /Lean quoted \(checks\/Sym\.lean:2\): <code>[^<]*<mark[^>]*>symmetric<\/mark>/)
  assert.match(changed.md, /the paper now prints \(line 4\): <code>[^<]*<mark[^>]*>antisymmetric<\/mark>/)

  // Rewritten past recognising: the quote is no longer found.
  const rewritten = column('For every finite family of assignments $\\mathcal A$, the statistic is invariant under relabelling.', lean(quote))
  assert.doesNotMatch(rewritten.md, /\*\*✓ checked\*\*/)
  assert.match(rewritten.md, /✓ Lean checked · ⚠ the quoted print is no longer found/)
  assert.match(rewritten.md, /not found in what \\label\{lem:sym\} prints now/)

  // No quotes: nothing compares the pairing with the print; the check stands.
  const commentary = column(quote, lean(quote, false))
  assert.match(commentary.md, /\*\*✓ checked\*\*/)
  assert.match(commentary.md, /pairing not compared with the print/)
  // What the build recorded of each pairing.
  assert.deepEqual([same, changed, rewritten, commentary].map(c => c.block.print?.status), ['matched', 'differs', 'unplaced', 'commentary'])
})

test('an author\'s `-- printed at:` source line is found whether written as the repository path or as the root reads it', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(tmpdir(), 'printed-at-'))
  writeFileSync(join(dir, 'main-lookup.json'), JSON.stringify({ meta: { texFile: 'main.tex' }, lines: { 'appendix.tex:163': { page: 50, y: 300 } } }))
  writeFileSync(join(dir, 'main-source-map.json'), JSON.stringify({ labels: [] }))
  const place = printedAtPlacesForTest(dir, [{ target: 'main', root: 'revision/main.tex' }])
  assert.deepEqual(place({ file: 'appendix.tex', sourceLine: 163 }), { target: 'main', page: 50, y: 372 })
  assert.deepEqual(place({ file: 'revision/sections/appendix.tex', sourceLine: 163 }), { target: 'main', page: 50, y: 372 })
})

// Nothing in the column folds: what was a fold (a result's local preamble, a
// proof, the kernel type, what only a proof uses) is a labelled block, in
// the page as served.
test('the column folds nothing: no <details> or <summary>, and preamble definitions and proofs are in the page as served', async () => {
  const { paperLeanSections } = await import('./paper-lean.mjs')
  const { leanDeclarationIndex } = await import('../../shared/lean-identifiers.mjs')
  const { renderMarkdownColumnHtml } = await import('./build-markdown.mjs')
  const body = [
    'namespace P',
    'def suppOnly : ℕ := 2',
    'structure SuppB where',
    '  v : ℕ := suppOnly',
    '-- ---- \\ref{thm:main} ----',
    '-- proved by: mainHolds',
    'def mainClaim : Prop := True',
    'theorem mainHolds : mainClaim := by',
    '  exact trivialArgumentStep',
    'theorem trivialArgumentStep : True := trivial',
    'end P',
    '',
  ].join('\n')
  const leanIndex = leanDeclarationIndex([{ file: 'checks/B.lean', content: body }])
  const lines = body.split('\n')
  const at = text => lines.findIndex(line => line.includes(text)) + 1
  const supp = { kind: 'structure', name: 'SuppB', qualified: 'P.SuppB', path: 'checks/B.lean', startLine: at('structure SuppB'), endLine: at('structure SuppB') + 1, part: null,
    source: lines.slice(at('structure SuppB') - 1, at('structure SuppB') + 1).join('\n'), declaration: { line: at('structure SuppB'), text: lines.slice(at('structure SuppB') - 1, at('structure SuppB') + 1).join('\n') }, check: null, fields: [] }
  const claim = { kind: 'theorem', provedBy: true, name: 'mainClaim', qualified: 'P.mainClaim', path: 'checks/B.lean', startLine: at('\\ref{thm:main}'), endLine: at('def mainClaim'), part: null,
    source: lines.slice(at('\\ref{thm:main}') - 1, at('def mainClaim')).join('\n'), declaration: { line: at('def mainClaim'), text: lines[at('def mainClaim') - 1] },
    check: { status: 'checked', provedBy: 'P.mainHolds', assumes: [], statement: 'True' }, fields: [] }
  const sections = paperLeanSections({
    revision: 'e'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }, { target: 'supp', root: 'supp.tex' }], reached: 3,
    rows: [
      row('thm:main', { via: 'body', depth: 0, parent: null, lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [claim] } }),
      row('b', { target: 'supp', kind: 'assumption', envName: 'Assumption', number: 'b', via: 'statement', depth: 1, parent: 'thm:main',
        lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [supp] } }),
      row('P', { via: 'proof', depth: 1, parent: 'thm:main', envName: 'Lemma', line: 50 }),
    ],
  }, { leanIndex })
  const served = sections.map(section => renderMarkdownColumnHtml({ source: section.markdown, title: section.name || `${section.target} p. ${section.page}` }))
  for (const html of served) assert.doesNotMatch(html, /<details|<summary/, 'nothing folds')
  const all = served.join('\n')
  // A result's local preamble: its definition, in the page.
  assert.match(all, /Preamble · 1 definition only Assumption b uses/)
  assert.match(all, /data-lean-label="lean:P\.suppOnly"/)
  // What proves the claim, drawn with its proof, in the page.
  assert.match(all, /Proof · 2 lines/)
  assert.match(all, /trivialArgumentStep/)
  // What only a proof uses, listed under the result.
  assert.match(all, /Used in the proof of Theorem thm:main · 1 items/)
})

// Nested reading: a name in a definition's card opens that name's
// definition, as the same name does in the column. A card drew its Lean as
// plain text, so `treatedK` inside `Dperm`'s card could not be followed.
test("a definition card's Lean links each name it uses, as the column's entries do", async () => {
  const { paperLeanSections } = await import('./paper-lean.mjs')
  const { leanDeclarationIndex } = await import('../../shared/lean-identifiers.mjs')
  const body = [
    'namespace P',
    'def treatedK : ℕ := 3',
    'def Dperm : ℕ := treatedK + 1',
    '-- ---- \\ref{eq:est} ----',
    'def estimator : ℕ := Dperm * 2',
    'end P',
    '',
  ].join('\n')
  const leanIndex = leanDeclarationIndex([{ file: 'checks/E.lean', content: body }])
  const lines = body.split('\n')
  const at = text => lines.findIndex(line => line.includes(text)) + 1
  const estimator = { kind: 'def', name: 'estimator', qualified: 'P.estimator', path: 'checks/E.lean', startLine: at('\\ref{eq:est}'), endLine: at('def estimator'), part: null,
    source: lines.slice(at('\\ref{eq:est}') - 1, at('def estimator')).join('\n'), declaration: { line: at('def estimator'), text: lines[at('def estimator') - 1] }, check: null, fields: [] }
  const md = paperLeanSections({
    revision: 'f'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], reached: 1,
    rows: [row('eq:est', { via: 'body', depth: 0, parent: null, kind: 'equation', envName: '', lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [estimator] } })],
  }, { leanIndex }).map(s => s.markdown).join('\n')
  const card = name => md.match(new RegExp(`<template data-lean-def-card="${name.replace('.', '\\.')}">[^]*?</template>`))?.[0] || ''
  // The column's entry links Dperm.
  assert.match(md, /data-lean-def="P\.Dperm" data-lean-jump-label="lean:P\.Dperm"/)
  // Dperm's card links treatedK with the same element the column uses.
  const dperm = card('P.Dperm')
  assert.ok(dperm, 'Dperm has a card')
  assert.match(dperm, /<span class="lean-def" data-lean-def="P\.treatedK" data-lean-jump-label="lean:P\.treatedK"[^>]*>treatedK<\/span>/)
  // And treatedK, first linked in a card, has its own card to open.
  assert.ok(card('P.treatedK'), 'treatedK has a card')
  // And a click on it lands on an entry in the column.
  assert.match(md, /data-lean-label="lean:P\.treatedK"/)
})

// `\ref{label}` in a Lean comment is the paper item it names, as a chip that
// opens the item's entry, so a corollary's Lean can point at the theorem it
// leans on. Code is never read for it; an unknown label stays as written.
test('a \\ref{label} in a Lean comment is a chip to that item; an unknown label is marked; code is untouched', async () => {
  const { paperLeanSections } = await import('./paper-lean.mjs')
  const { leanDeclarationIndex } = await import('../../shared/lean-identifiers.mjs')
  const body = [
    'namespace P',
    '-- ---- \\ref{cor:interval} ----',
    '-- uses the interval of \\ref{th:bootstrap}, not \\ref{th:nowhere}',
    'theorem corInterval : True := trivial',
    'def refName : String := "\\\\ref{th:bootstrap}"',
    'end P',
    '',
  ].join('\n')
  const leanIndex = leanDeclarationIndex([{ file: 'checks/C.lean', content: body }])
  const lines = body.split('\n')
  const at = text => lines.findIndex(line => line.includes(text)) + 1
  const block = { kind: 'theorem', name: 'corInterval', qualified: 'P.corInterval', path: 'checks/C.lean', startLine: at('\\ref{cor:interval}'), endLine: at('def refName'), part: null,
    source: lines.slice(at('\\ref{cor:interval}') - 1, at('def refName')).join('\n'), declarations: ['corInterval', 'refName'],
    declaration: null, check: null, fields: [] }
  const md = paperLeanSections({
    revision: 'a'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], reached: 2,
    rows: [
      row('cor:interval', { label: 'cor:interval', number: '3.3', envName: 'Corollary', via: 'body', depth: 0, parent: null, page: 19, clip: { page: 19, yTop: 0, yBottom: 10 },
        lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [block] } }),
      row('th:bootstrap', { label: 'th:bootstrap', number: '3.2', envName: 'Theorem', via: 'body', depth: 0, parent: null, page: 18, clip: { page: 18, yTop: 0, yBottom: 10 } }),
    ],
  }, { leanIndex }).map(s => s.markdown).join('\n')
  const comment = md.split('\n').find(line => line.includes('uses the interval of')) || ''
  assert.match(comment, /<span class="lean-use-chip" role="button" tabindex="0" style="font-style: normal;" data-lean-jump-label="th:bootstrap" data-lean-jump-target="main" data-lean-jump-page="18" data-lean-from="[^"]*"[^>]*>Theorem 3\.2<\/span>/)
  assert.match(comment, /<span style="color: #9a5b00; font-style: normal;" title="not a label in this paper">\\ref\{th:nowhere\}<\/span>/)
  // In code (a string here), `\ref` is left as written.
  const code = md.split('\n').find(line => line.includes('refName')) || ''
  assert.doesNotMatch(code, /lean-use-chip|data-lean-jump-label="th:bootstrap"/)
})

// This should be no worse than VS Code: a Mathlib or Lean name opens its
// library declaration, as go-to-definition does: the check record's `library`
// carries it from the library's own source.
test('a library name Lean resolved links to its library entry after the preamble', async () => {
  const { paperLeanSections } = await import('./paper-lean.mjs')
  const { leanDeclarationIndex } = await import('../../shared/lean-identifiers.mjs')
  const model = [
    'namespace P',
    '-- ---- \\ref{as:x} ----',
    'def Law (Ω : Type) [MeasurableSpace Ω] : Type := ProbabilityMeasure Ω',
    'end P',
    '',
  ].join('\n')
  const leanIndex = leanDeclarationIndex([{ file: 'checks/Model.lean', content: model }])
  const lines = model.split('\n')
  const at = text => lines.findIndex(line => line.includes(text)) + 1
  const line = at('def Law')
  const col = lines[line - 1].indexOf('ProbabilityMeasure')
  const card = { module: 'Mathlib.MeasureTheory.Measure.ProbabilityMeasure', path: 'mathlib/Mathlib/MeasureTheory/Measure/ProbabilityMeasure.lean', line: 102,
    keyword: 'def', signature: 'def ProbabilityMeasure (Ω : Type*) [MeasurableSpace Ω] : Type _ :=\n  { μ : Measure Ω // IsProbabilityMeasure μ }', doc: 'Probability measures.' }
  const libraryReferences = { names: ['MeasureTheory.ProbabilityMeasure'], modules: [card.module], at: [[line, col, col + 'ProbabilityMeasure'.length, 0]] }
  const block = { kind: 'def', name: 'Law', qualified: 'P.Law', path: 'checks/Model.lean', startLine: at('-- ----'), endLine: line, part: null, declarations: ['Law'],
    source: lines.slice(at('-- ----') - 1, line).join('\n'), declaration: { line, text: lines[line - 1] }, check: null }
  const record = { revision: 'f'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], reached: 2,
    rows: [row('T', { via: 'body', depth: 0, parent: null }), row('as:x', { kind: 'assumption', envName: 'Assumption', number: '1', via: 'statement', depth: 1, parent: 'T',
      lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [block] } })] }
  const read = refs => paperLeanSections(record, { leanIndex, leanRefs: new Map([['checks/Model.lean', refs]]) }).map(s => s.markdown).join('\n')
  const all = read({ names: [], at: [], libraryReferences, library: { 'MeasureTheory.ProbabilityMeasure': card } })
  assert.match(all, /data-lean-def="MeasureTheory\.ProbabilityMeasure" data-lean-jump-label="lean:MeasureTheory\.ProbabilityMeasure" data-lean-jump-target="main"[^>]*>ProbabilityMeasure</)
  // Its entry: anchored as a preamble entry is, with the library's own text.
  const entry = all.slice(all.indexOf('## Mathlib and Lean'))
  assert.match(entry, /<span id="lean-label-lean-MeasureTheory-ProbabilityMeasure" data-lean-label="lean:MeasureTheory\.ProbabilityMeasure" data-lean-target="main"><\/span>/)
  assert.match(entry, /Mathlib\.MeasureTheory\.Measure\.ProbabilityMeasure · mathlib\/Mathlib\/MeasureTheory\/Measure\/ProbabilityMeasure\.lean:102/)
  assert.match(entry, /Probability measures\./)
  assert.match(entry, /IsProbabilityMeasure/)
  // Without the declaration's card, the name stays text: the counterfactual.
  const without = read({ names: [], at: [], libraryReferences })
  assert.doesNotMatch(without, /data-lean-def="MeasureTheory\.ProbabilityMeasure"/)
  assert.ok(!without.includes('## Mathlib and Lean'))
})

test("an excerpt carries the type of each term Lean elaborated on its lines, placed where the excerpt draws them", async () => {
  const { paperLeanSections } = await import('./paper-lean.mjs')
  const { leanDeclarationIndex } = await import('../../shared/lean-identifiers.mjs')
  const model = [
    'namespace P',
    'structure Row where',
    '  μ : ℕ',
    '-- ---- \\ref{as:x} ----',
    'theorem bound (row : ℕ → P.Row) (n : ℕ) :',
    '    (row n).μ ≤ 1 := by',
    '  sorry',
    'end P',
    '',
  ].join('\n')
  const lines = model.split('\n')
  const at = text => lines.findIndex(line => line.includes(text)) + 1
  const span = (lineText, text, shown) => { const line = at(lineText); const col = lines[line - 1].indexOf(text); return [line, col, line, col + text.length, shown] }
  const texts = ['row : ℕ → P.Row', 'P.Row : Type', '⋯ : P.Row', 'n : ℕ', '⋯ : Prop', '⋯ : (row n).μ ≤ 1']
  const terms = { texts, at: [
    span('theorem bound', 'row', 0), span('theorem bound', 'P.Row', 1),
    span('(row n).μ', '(row n).μ ≤ 1', 4), span('(row n).μ', 'row n', 2), span('(row n).μ', 'row', 0), span('(row n).μ', 'n', 3),
    // The proof, which the excerpt does not show, and a term running into it.
    [at('(row n).μ'), lines[at('(row n).μ') - 1].indexOf('by'), at('sorry'), 7, 5], span('sorry', 'sorry', 5),
  ] }
  const leanIndex = leanDeclarationIndex([{ file: 'checks/Model.lean', content: model }])
  const block = { kind: 'theorem', name: 'bound', qualified: 'P.bound', path: 'checks/Model.lean', startLine: at('-- ----'), endLine: at('sorry'), part: null, declarations: ['bound'],
    source: lines.slice(at('-- ----') - 1, at('sorry')).join('\n'), declaration: { line: at('theorem bound'), text: lines.slice(at('theorem bound') - 1, at('sorry')).join('\n') },
    // Checked, so the item shows the authored statement and, apart, Lean's printing of it.
    check: { status: 'checked', name: 'P.bound', statement: '∀ (row : ℕ → P.Row) (n : ℕ),\n    (row n).μ ≤ 1', assumes: [] } }
  const record = { revision: 'f'.repeat(40), targets: [{ target: 'main', root: 'main.tex' }], reached: 1,
    rows: [row('as:x', { via: 'body', depth: 0, parent: null, lean: { pairing: 'paired', fields: [], leanOnly: [], hiddenFields: [], blocks: [block] } })] }
  const read = refs => paperLeanSections(record, { leanIndex, leanRefs: new Map([['checks/Model.lean', refs]]) }).map(s => s.markdown).join('\n')
  // The block names its terms by key; the section holds them once, as an HTML block of their own.
  const placed = html => {
    const pre = [...html.matchAll(/<pre[^>]*>[^]*?<\/pre>/g)].map(m => m[0]).find(block => block.includes('theorem') && block.includes('data-lean-terms'))
    const key = /data-lean-terms="([^"]*)"/.exec(pre || '')?.[1]
    const table = key && new RegExp(`\\n\\n<template data-lean-terms-of="${key}">\\n(.*)\\n</template>\\n`).exec(html)?.[1]
    return table ? { terms: JSON.parse(table.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')), pre } : null
  }
  const { terms: shown, pre } = placed(read({ names: [], at: [], terms }))
  // The excerpt as drawn: its lines' text, with the root namespace shortened.
  const drawn = pre.replace(/<[^>]*>/g, '').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&').split('\n')
  const text = ([line, start, endLine, end]) => line === endLine ? drawn[line].slice(start, end) : null
  const byText = Object.fromEntries(shown.at.map(row => [text(row), shown.texts[row[4]]]))
  // `P.Row` is drawn as `Row`, so the terms after it on the line sit two columns left; its own type names it as drawn.
  assert.ok(drawn[0].includes('(row : ℕ → Row)'))
  assert.deepEqual(byText, { row: 'row : ℕ → Row', Row: 'Row : Type', '(row n).μ ≤ 1': '⋯ : Prop', 'row n': '⋯ : Row', n: 'n : ℕ' })
  // The statement's last line is cut at its `:=`: its terms are placed, the proof's are not.
  assert.equal(drawn[1].trim(), '(row n).μ ≤ 1')
  assert.equal(shown.at.length, 6)
  // Lean's printing of the statement is not the file: it carries no terms, though a line of it reads as the file's.
  const html = read({ names: [], at: [], terms })
  assert.equal([...html.matchAll(/data-lean-terms=/g)].length, 1)
  assert.equal([...html.matchAll(/data-lean-terms-of=/g)].length, 1)
  assert.ok(html.replace(/<[^>]*>/g, '').includes('∀ (row : ℕ → Row) (n : ℕ),'))
  // No terms, no attribute: a record without them draws as before.
  assert.equal(placed(read({ names: [], at: [] })), null)
  assert.ok(!read({ names: [], at: [] }).includes('data-lean-terms'))
})

test('quotedHtml escapes prose HTML around $$...$$ display math and escaped \\$ signs without mis-pairing delimiters', async () => {
  const { quotedHtml } = await import('./paper-lean.mjs')
  assert.equal(
    quotedHtml('$$a < b$$ and <script>alert(1)</script> and $$c > d$$'),
    '$$a \\lt  b$$ and &lt;script&gt;alert(1)&lt;/script&gt; and $$c \\gt  d$$',
  )
  assert.equal(
    quotedHtml('costs \\$5 < \\$10 & <b>bold</b> with $x < y$'),
    'costs \\$5 &lt; \\$10 &amp; &lt;b&gt;bold&lt;/b&gt; with $x \\lt  y$',
  )
})

