import { fetchDocumentSvgPages, svgLoadGuard } from './svgPageFetchPolicy'

function equal(actual: unknown, expected: unknown, label: string) {
  if (actual !== expected) throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`)
}

for (const format of ['html', 'markdown', 'qmd', 'png', 'slides']) {
  let calls = 0
  const started = fetchDocumentSvgPages({}, { format }, () => { calls += 1 })
  equal(started, false, `${format} does not start SVG page fetch`)
  equal(calls, 0, `${format} never invokes SVG page fetch`)
}

for (const format of ['svg', 'latex']) {
  let calls = 0
  const started = fetchDocumentSvgPages({}, { format }, () => { calls += 1 })
  equal(started, true, `${format} starts SVG page fetch`)
  equal(calls, 1, `${format} invokes SVG page fetch once`)
}

const reader = { isDisposed: false }
const other = { isDisposed: false }
const initial = svgLoadGuard(reader, 'initial')
const unrelated = svgLoadGuard(other, 'reload')
equal(initial(), true, 'an unrelated reader leaves the initial fetch current')
const first = svgLoadGuard(reader, 'reload')
equal(initial(), false, 'late initial bytes cannot replace a reloaded page')
equal(first(), true, 'the current reload can render')
const second = svgLoadGuard(reader, 'reload')
equal(first(), false, 'a previous reload cannot commit a delayed layout or text layer')
equal(second(), true, 'the newest reload can finish')
reader.isDisposed = true
equal(second(), false, 'a disposed reader cannot write to the page store')
equal(unrelated(), true, 'another reader stays current')

console.log('SVG page fetch policy: PASS')
