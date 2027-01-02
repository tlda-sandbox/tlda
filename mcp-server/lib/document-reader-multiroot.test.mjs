// ref/label reads resolve through the root that defines the label. Fails on
// main, where ref reads the primary source map only.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createDocumentReader } from './document-reader.mjs'

const PROJECT = 'two-root-paper'
const manuscriptSource = Array.from({ length: 40 }, (_, i) => `manuscript line ${i + 1}`)
manuscriptSource[19] = '\\label{thm:main} main theorem'
const appendixSource = Array.from({ length: 180 }, (_, i) => `appendix line ${i + 1}`)
appendixSource[173] = '\\label{lem:placebo} placebo lemma'

function readerFor({ targets, mainFile = 'manuscript.tex', files = null, pages = null }) {
  const sources = {
    'manuscript.tex': manuscriptSource.join('\n'),
    'appendix_e.tex': appendixSource.join('\n'),
    'supplementary_appendix.tex': '\\documentclass{article}\n\\input{appendix_e}\n',
    'revision/manuscript.tex': manuscriptSource.join('\n'),
    'revision/appendix_folder/appendix_e.tex': appendixSource.join('\n'),
  }
  const maps = {
    'manuscript-source-map.json': {
      labels: [{ label: 'thm:main', type: 'thm', number: '1', page: 2, title: 'Main' }],
      ...(pages?.manuscript ? { pages: pages.manuscript } : {}),
    },
    'supplementary_appendix-source-map.json': {
      labels: [{ label: 'lem:placebo', type: 'lem', number: 'S7.1', page: 2, title: 'Placebo' }],
      ...(pages?.supplementary_appendix ? { pages: pages.supplementary_appendix } : {}),
    },
  }
  const serverFetch = async (url, options) => {
    if (url === `/api/projects/${PROJECT}`) {
      return { mainFile, documentRoots: [mainFile], ...(targets ? { targets } : {}) }
    }
    if (url === `/api/projects/${PROJECT}/files`) return { files: files ?? Object.keys(sources) }
    const mapMatch = /^\/docs\/[^/]+\/(.+)$/.exec(url)
    if (mapMatch && maps[mapMatch[1]]) return maps[mapMatch[1]]
    const srcMatch = /^\/api\/projects\/[^/]+\/source\/(.+)$/.exec(url)
    if (srcMatch) {
      assert.equal(options?.raw, true)
      const source = sources[decodeURIComponent(srcMatch[1])]
      return source ? new Response(source) : Response.json({ error: 'not found' }, { status: 404 })
    }
    const error = new Error(`HTTP 404 for ${url}`)
    error.status = 404
    throw error
  }
  return createDocumentReader({ serverFetch })
}

const twoTargets = [
  { texBase: 'manuscript', mainFile: 'manuscript.tex', pages: 3 },
  { texBase: 'supplementary_appendix', mainFile: 'supplementary_appendix.tex', pages: 5 },
]

test('an appendix label resolves to the appendix file and line', async () => {
  const reader = readerFor({ targets: twoTargets })
  const result = await reader.readSource({ project: PROJECT, ref: 'lem:placebo' })
  assert.equal(result.isError, undefined)
  assert.match(result.content[0].text, /two-root-paper\/appendix_e\.tex \(ref "lem:placebo" → S7\.1 @ appendix_e\.tex:174\)/)
})

test('a manuscript label still resolves', async () => {
  const reader = readerFor({ targets: twoTargets })
  const result = await reader.readSource({ project: PROJECT, ref: 'thm:main' })
  assert.equal(result.isError, undefined)
  assert.match(result.content[0].text, /two-root-paper\/manuscript\.tex \(ref "thm:main" → 1 @ manuscript\.tex:20\)/)
})

test('an unknown ref names every source map checked', async () => {
  const reader = readerFor({ targets: twoTargets })
  const result = await reader.readSource({ project: PROJECT, ref: 'thm:nope' })
  assert.equal(result.isError, true)
  assert.equal(result.content[0].text,
    'read_project: ref "thm:nope" not found in two-root-paper\'s source maps (checked manuscript, supplementary_appendix).')
})

test('without recorded targets ref keeps the single-map behavior', async () => {
  const reader = readerFor({ targets: null })
  const hit = await reader.readSource({ project: PROJECT, ref: 'thm:main' })
  assert.equal(hit.isError, undefined)
  const miss = await reader.readSource({ project: PROJECT, ref: 'thm:nope' })
  assert.equal(miss.content[0].text, 'read_project: ref "thm:nope" not found in two-root-paper\'s source map.')
})

test('a label in a subdirectory input resolves via the maps page index', async () => {
  // The live paper: sources under revision/, inputs under
  // revision/appendix_folder/, and /files lists none of them.
  const reader = readerFor({
    mainFile: 'revision/manuscript.tex',
    targets: [
      { texBase: 'manuscript', mainFile: 'revision/manuscript.tex', pages: 3 },
      { texBase: 'supplementary_appendix', mainFile: 'revision/supplementary_appendix.tex', pages: 5 },
    ],
    files: [],
    pages: {
      manuscript: { 2: [{ y: 1, file: 'revision/manuscript.tex', line: 20 }] },
      supplementary_appendix: { 2: [{ y: 1, file: 'revision/appendix_folder/appendix_e.tex', line: 174 }] },
    },
  })
  const result = await reader.readSource({ project: PROJECT, ref: 'lem:placebo' })
  assert.equal(result.isError, undefined)
  assert.match(result.content[0].text, /revision\/appendix_folder\/appendix_e\.tex \(ref "lem:placebo" → S7\.1 @ revision\/appendix_folder\/appendix_e\.tex:174\)/)
  assert.match(result.content[0].text, /\n174: \\label\{lem:placebo\} placebo lemma\n/)
})

test('ref prefixes 1-based line numbers on startLine/endLine reads while preserving raw structuredContent', async () => {
  const reader = createDocumentReader({
    serverFetch: async (url, opts) => {
      if (url === `/api/projects/${PROJECT}`) return { mainFile: 'manuscript.tex', documentRoots: ['manuscript.tex'] }
      if (url === `/api/projects/${PROJECT}/source/manuscript.tex`) {
        const text = manuscriptSource.join('\n')
        return opts?.raw ? new Response(text, { headers: { 'X-TLDA-Source-Revision': 'a'.repeat(40) } }) : text
      }
      throw Object.assign(new Error(`HTTP 404 for ${url}`), { status: 404 })
    },
  })
  const result = await reader.readSource({ project: PROJECT, startLine: 9, endLine: 11 }, { withIdentity: true })
  assert.equal(result.isError, undefined)
  assert.match(result.content[0].text, /\n 9: manuscript line 9\n10: manuscript line 10\n11: manuscript line 11\n/)
  assert.equal(result.structuredContent.content, 'manuscript line 9\nmanuscript line 10\nmanuscript line 11')
})

test('multi-target labels resolving to the same (file, line) deduplicate cleanly while distinct locations stay ambiguous', async () => {
  const sharedEntry = { label: 'thm:main', type: 'thm', number: '1', page: 2, title: 'Main' }
  const sources = {
    'manuscript.tex': manuscriptSource.join('\n'),
    'response_letter.tex': '\\documentclass{article}\n\\externaldocument{manuscript}\n',
    'other.tex': 'line 1\n\\label{lem:dup} other lemma\n',
  }
  const maps = {
    'manuscript-source-map.json': {
      labels: [sharedEntry, { label: 'lem:dup', type: 'lem', number: '1', page: 1 }],
      pages: { 1: [{ y: 1, file: 'manuscript.tex', line: 2 }], 2: [{ y: 1, file: 'manuscript.tex', line: 20 }] },
    },
    'response_letter-source-map.json': {
      labels: [sharedEntry, { label: 'lem:dup', type: 'lem', number: 'R.1', page: 1 }],
      pages: { 1: [{ y: 1, file: 'manuscript.tex', line: 20 }, { y: 2, file: 'other.tex', line: 2 }] },
    },
  }
  const targets = [
    { texBase: 'manuscript', mainFile: 'manuscript.tex', pages: 3 },
    { texBase: 'response_letter', mainFile: 'response_letter.tex', pages: 2 },
  ]
  const reader = createDocumentReader({
    serverFetch: async (url, opts) => {
      if (url === `/api/projects/${PROJECT}`) return { mainFile: 'manuscript.tex', documentRoots: ['manuscript.tex'], targets }
      if (url === `/api/projects/${PROJECT}/files`) return { files: Object.keys(sources) }
      const mapMatch = /^\/docs\/[^/]+\/(.+)$/.exec(url)
      if (mapMatch && maps[mapMatch[1]]) return maps[mapMatch[1]]
      const srcMatch = /^\/api\/projects\/[^/]+\/source\/(.+)$/.exec(url)
      if (srcMatch && sources[decodeURIComponent(srcMatch[1])]) {
        const text = sources[decodeURIComponent(srcMatch[1])]
        return opts?.raw ? new Response(text, { headers: { 'X-TLDA-Source-Revision': 'a'.repeat(40) } }) : text
      }
      throw Object.assign(new Error(`HTTP 404 for ${url}`), { status: 404 })
    },
  })

  // Same (file, line) across both targets (manuscript.tex:20): deduplicates cleanly.
  const deduped = await reader.readSource({ project: PROJECT, ref: 'thm:main', lines: 5 })
  assert.equal(deduped.isError, undefined, deduped.content[0].text)
  assert.match(deduped.content[0].text, /ref "thm:main" → 1 @ manuscript\.tex:20/)
  assert.match(deduped.content[0].text, /\n20: \\label\{thm:main\} main theorem\n/)

  // Distinct (file, line) declarations across targets: still rejects as ambiguous.
  sources['manuscript.tex'] = '\\label{lem:dup} manuscript lemma\n' + manuscriptSource.slice(1).join('\n')
  const ambiguous = await reader.readSource({ project: PROJECT, ref: 'lem:dup' })
  assert.equal(ambiguous.isError, true)
  assert.match(ambiguous.content[0].text, /ambiguous compiled label "lem:dup"/)
})
