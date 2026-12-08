import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

test('Tldraw LoadingScreen preserves document title message and pins dark-mode typography against .tl-container', () => {
  const svgDoc = readFileSync(new URL('../src/SvgDocument.tsx', import.meta.url), 'utf8')
  assert.match(svgDoc, /Loading \$\{document\.title \|\| document\.name\}\.\.\./)
  assert.match(svgDoc, /<ReaderLoadingScreen message=\{loadingMessage\} \/>/)

  const appCss = readFileSync(new URL('../src/App.css', import.meta.url), 'utf8')
  const lsBlock = appCss.match(/\.LoadingScreen\s*\{[^}]*\}/s)?.[0] || ''
  assert.match(lsBlock, /font-size:\s*1rem/)
  assert.match(lsBlock, /color:\s*#222/)
  assert.match(appCss, /html\[data-theme="dark"\]\s+\.LoadingScreen\s*\{[^}]*color:\s*#c0c0d4/s)
})

test('AnnotationLayerCanvas disables tldraw default LoadingScreen on overlay layers', () => {
  const overlay = readFileSync(new URL('../src/classroom/AnnotationLayerCanvas.tsx', import.meta.url), 'utf8')
  const block = overlay.match(/const OVERLAY_COMPONENTS\s*=\s*\{[^}]*\}/s)?.[0] || ''
  assert.match(block, /LoadingScreen:\s*null/)
})
