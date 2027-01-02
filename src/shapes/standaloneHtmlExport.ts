import { appendToken } from '../authToken'
import { DATABASE_HTTP } from '../activeConfig'
import { DEFAULT_PRINT_MIN_SCALE, fitKatexDisplayEquations } from '../../shared/katex-shrink-to-fit.mjs'

let cachedInlineKatexCss: string | null = null

const STANDALONE_EXPORT_CSS = `
:root { color-scheme: light; }
html, body {
  background: #ffffff !important;
  color: #1f2328 !important;
}
body {
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
  font-size: 15px;
  line-height: 1.6;
  max-width: 760px !important;
  margin: 0 auto !important;
  padding: 40px 28px 64px !important;
  box-sizing: border-box;
}
img, svg { max-width: 100%; height: auto; }
pre {
  background: #f6f8fa;
  border-radius: 6px;
  padding: 12px 14px;
  overflow-x: auto;
}
table { border-collapse: collapse; width: 100%; }
th, td { border: 1px solid #d0d7de; padding: 6px 10px; text-align: left; }
th { background: #f6f8fa; }
.doc-link {
  color: inherit !important;
  border-bottom: none !important;
  cursor: default !important;
  text-decoration: none !important;
}
.katex-display { overflow-x: auto; overflow-y: hidden; }
.katex .frac-line, .katex .overline .overline-line, .katex .underline .underline-line, .katex .rule { border-bottom-width: max(0.04em, 1px) !important; }
html[data-tlda-print-measure] body {
  max-width: none !important;
  margin: 0 !important;
  padding: 0 !important;
  font-size: 11pt;
}
@media print {
  @page { margin: 0.75in; }
  html, body {
    background: #ffffff !important;
    color: #000000 !important;
  }
  body {
    max-width: none !important;
    margin: 0 !important;
    padding: 0 !important;
    font-size: 11pt;
  }
  .katex-display { overflow: visible; }
  h1, h2, h3, h4 { break-after: avoid; page-break-after: avoid; }
  pre, blockquote, table, figure, svg, .katex-display {
    break-inside: avoid;
    page-break-inside: avoid;
  }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; }
}
`.trim()

/** Derive a clean filename `<stem>.<ext>` for an exported document. */
export function standaloneFilename(candidates: Array<string | undefined | null>, ext: 'html' | 'pdf'): string {
  for (const raw of candidates) {
    const trimmed = String(raw || '').trim()
    if (!trimmed) continue
    let base = trimmed
    try {
      if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith('/')) {
        const parsed = new URL(trimmed, 'http://tlda.local')
        const pathParam = parsed.searchParams.get('path')
        base = pathParam || parsed.pathname
      }
    } catch { /* use raw */ }
    const leaf = base.split(/[\\/]/).filter(Boolean).pop() || ''
    const stem = leaf.replace(/\.(?:md|markdown|qmd|html?|tex|pdf)$/i, '').replace(/[^\w.\- ]+/g, '-').replace(/\s+/g, '-').replace(/^-+|-+$/g, '')
    if (stem && stem !== 'index') return `${stem}.${ext}`
  }
  return `document.${ext}`
}

export async function fetchInlineKatexCss(fetcher: typeof fetch = fetch): Promise<string> {
  if (cachedInlineKatexCss !== null) return cachedInlineKatexCss
  const base = DATABASE_HTTP ? DATABASE_HTTP.replace(/\/+$/, '') : ''
  const url = appendToken(`${base}/api/katex-inline.css`)
  const response = await fetcher(url)
  if (!response.ok) {
    throw new Error(`Could not load embedded KaTeX styles (HTTP ${response.status}).`)
  }
  const css = await response.text()
  if (!css.includes('data:font/woff2;base64,')) {
    throw new Error('Embedded KaTeX stylesheet is missing inline font data.')
  }
  cachedInlineKatexCss = css
  return css
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

async function inlineLocalImages(root: Element, baseUrl: string, fetcher: typeof fetch): Promise<void> {
  const images = Array.from(root.querySelectorAll('img[src]'))
  const baseOrigin = (() => {
    try { return new URL(baseUrl).origin } catch { return '' }
  })()
  await Promise.all(images.map(async img => {
    const rawSrc = img.getAttribute('src') || ''
    if (!rawSrc || /^data:/i.test(rawSrc)) return
    let resolved: URL
    try { resolved = new URL(rawSrc, baseUrl) } catch { return }
    img.setAttribute('src', resolved.href)
    if (baseOrigin && resolved.origin !== baseOrigin) return
    try {
      const response = await fetcher(appendToken(resolved.href))
      if (!response.ok) return
      const contentType = (response.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim()
      const bytes = new Uint8Array(await response.arrayBuffer())
      img.setAttribute('src', `data:${contentType};base64,${bytesToBase64(bytes)}`)
    } catch {
      // Keep resolved URL if image cannot be fetched.
    }
  }))
}

/**
 * Snapshot a rendered HTML/Markdown document into a single self-contained HTML
 * file with embedded KaTeX fonts, inlined local images, preserved Mermaid SVGs,
 * zero scripts, and clean screen + print typography.
 */
export async function buildStandaloneHtml(
  doc: Document,
  options: {
    katexCss?: string
    fetcher?: typeof fetch
    baseUrl?: string
  } = {},
): Promise<string> {
  const fetcher = options.fetcher ?? fetch
  const baseUrl = options.baseUrl || doc.URL || (typeof window !== 'undefined' ? window.location.href : 'http://tlda.local/')
  const clone = doc.documentElement.cloneNode(true) as HTMLElement

  // Ensure Mermaid placeholders never export as blank 360px canvas-reservation
  // gaps when snapshotted from inside the live app iframe (where tldraw shapes
  // paint on the parent canvas rather than inside the iframe DOM).
  for (const placeholder of Array.from(clone.querySelectorAll('.tlda-mermaid-placeholder'))) {
    const style = (placeholder as { style?: CSSStyleDeclaration }).style
    if (style?.minHeight) style.minHeight = ''
    if (placeholder.querySelector('svg')) continue
    const tpl = placeholder.querySelector('template[data-tlda-mermaid-source]') as HTMLTemplateElement | null
    const source = ((tpl?.content && tpl.content.textContent) || tpl?.textContent || '').trim()
    if (!source) continue
    const pre = doc.createElement('pre')
    pre.className = 'tlda-mermaid-fallback'
    pre.setAttribute('style', 'margin:0;padding:12px 14px;border:1px solid rgba(127,127,127,0.28);border-radius:6px;background:rgba(127,127,127,0.06);overflow-x:auto;font-size:0.85em;line-height:1.45;')
    const code = doc.createElement('code')
    code.textContent = source
    pre.appendChild(code)
    placeholder.appendChild(pre)
  }

  // Strip internal tlda scripts, volatile overlays, and internal source fingerprints.
  for (const el of clone.querySelectorAll('script, noscript, meta[name="tlda-markdown-source"], template[data-tlda-mermaid-source], .task-doc-tools, .presentation-mode-switch, [data-tlda-transient]')) {
    el.remove()
  }

  // Strip screen-measured KaTeX shrink state so exported HTML/PDF fits cleanly
  // at its own viewport or print page width. Avoid `instanceof HTMLElement`
  // because `doc` typically comes from a rendered iframe realm.
  for (const display of clone.querySelectorAll('.katex-display')) {
    display.removeAttribute('data-tlda-fit-width')
    const katex = display.querySelector(':scope > .katex') || display.querySelector('.katex')
    const style = (katex as { style?: CSSStyleDeclaration } | null)?.style
    if (style?.fontSize) style.fontSize = ''
  }

  // Detect KaTeX usage before stripping external KaTeX <link> stylesheets.
  const katexLinks = Array.from(clone.querySelectorAll('link[rel="stylesheet"]')).filter(link => {
    const href = link.getAttribute('href') || ''
    return /katex/i.test(href)
  })
  const usesKatex = katexLinks.length > 0 || clone.querySelector('.katex, .katex-display') !== null
  for (const link of katexLinks) link.remove()

  // Remove dark-mode attributes so exported readings default to clean light paper.
  clone.removeAttribute('data-theme')
  clone.classList.remove('dark', 'tlda-dark')

  // Neutralize internal texsync:// links so exported readers never click dead custom-scheme URLs.
  for (const anchor of clone.querySelectorAll('a[href^="texsync://"]')) {
    anchor.removeAttribute('href')
  }

  await inlineLocalImages(clone, baseUrl, fetcher)

  let head = clone.querySelector('head')
  if (!head) {
    head = doc.createElement('head')
    clone.prepend(head)
  }
  if (!head.querySelector('meta[charset]')) {
    const meta = doc.createElement('meta')
    meta.setAttribute('charset', 'utf-8')
    head.prepend(meta)
  }

  if (usesKatex) {
    const katexCss = options.katexCss ?? await fetchInlineKatexCss(fetcher)
    const style = doc.createElement('style')
    style.setAttribute('data-tlda-katex-inline', '')
    style.textContent = katexCss
    head.appendChild(style)
  }

  const exportStyle = doc.createElement('style')
  exportStyle.setAttribute('data-tlda-standalone-export', '')
  exportStyle.textContent = STANDALONE_EXPORT_CSS
  head.appendChild(exportStyle)

  return `<!DOCTYPE html>\n${clone.outerHTML}`
}

export function downloadBlob(blob: Blob, filename: string): void {
  const objectUrl = URL.createObjectURL(blob)
  const link = window.document.createElement('a')
  link.href = objectUrl
  link.download = filename
  window.document.body.appendChild(link)
  link.click()
  link.remove()
  // Safari abandons the download if the object URL disappears in the same task.
  requestAnimationFrame(() => URL.revokeObjectURL(objectUrl))
}

/**
 * Open a hidden print iframe with the self-contained HTML, wait for fonts, and
 * invoke native browser Print (Save as PDF).
 */
export function printStandaloneHtml(html: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const frame = window.document.createElement('iframe')
    frame.setAttribute('aria-hidden', 'true')
    frame.style.position = 'fixed'
    frame.style.left = '-10000px'
    frame.style.top = '0'
    // Match the @page { margin: 0.75in } US Letter printable width (8.5in - 1.5in = 7in)
    // so wide display math can measure and shrink to fit the page before print.
    frame.style.width = '7in'
    frame.style.height = '1px'
    frame.style.visibility = 'hidden'
    frame.style.border = '0'
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      window.clearTimeout(fallbackTimer)
      frame.remove()
    }
    const fallbackTimer = window.setTimeout(cleanup, 60_000)
    frame.onload = () => {
      const win = frame.contentWindow
      if (!win) {
        cleanup()
        reject(new Error('Could not open print preview frame.'))
        return
      }
      const runPrint = () => {
        try {
          if (win.document) {
            win.document.documentElement?.setAttribute('data-tlda-print-measure', '')
            try {
              fitKatexDisplayEquations(win.document, { minScale: DEFAULT_PRINT_MIN_SCALE, force: true })
            } finally {
              win.document.documentElement?.removeAttribute('data-tlda-print-measure')
            }
          }
          win.addEventListener('afterprint', cleanup, { once: true })
          win.focus()
          win.print()
          resolve()
        } catch (error) {
          cleanup()
          reject(error instanceof Error ? error : new Error('Print dialog failed to open.'))
        }
      }
      const fontsReady = win.document?.fonts?.ready
      if (fontsReady && typeof fontsReady.then === 'function') {
        void fontsReady.then(runPrint, runPrint)
      } else {
        runPrint()
      }
    }
    frame.srcdoc = html
    window.document.body.appendChild(frame)
  })
}
