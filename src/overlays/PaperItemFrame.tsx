import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { appendToken } from '../authToken'
import { projectLinkTarget } from '../fleet/reference-preview.mjs'
import { PAGE_GAP, TARGET_WIDTH } from '../layoutConstants'
import { fetchDocumentManifest } from '../loaders/documentFormatLoader'
import { hasHistoryClock, historyNow } from '../historyClock'
import type { DocConfig } from '../pageSource'
import { useProjectRecord } from '../pills/project-record'
import { handleSvgPageLinkClick, openPaperWebLink } from '../shapes/svgPageLinks'
import { fetchSourceMap, resolveMapReference, type Label } from '../sourceMap'
import { scaleSvgPage, scopeSvgPageFonts } from '../svgPageSurface'
import { SYNCTEX_VIEWBOX_OFFSET } from '../synctexAnchor'
import { dispatchManagedAnnotationViewerHide } from '../wm/annotation-viewer-surface'
import { addLinkHitAreas, paperPageLink, sealPaperPage } from './paperFramePage'

// In a history copy a paper is as it was on the day the clock is at.
const historyDay = new Intl.DateTimeFormat(undefined, { month: 'long', day: 'numeric' })

// No workspace, editor or sync connection inside the frame. The parent reads
// built pages with the reader's credentials. Only the item address and the
// reader's position go on the local card.
// WebKit runs no listener inside a frame without allow-scripts, not even the
// parent's own scroll and click handlers below. With allow-same-origin a page's
// script could then reach the app, so this policy is what keeps every script in
// a built page from running.
const framePolicy = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:"
const frameDocument = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${framePolicy}">
  <style>html{overscroll-behavior:contain;overflow-anchor:none;overflow-x:hidden}
  body{margin:0;font:14px system-ui;color:var(--text-bright)}section{position:absolute;width:100%}
  [role=alert]{position:sticky;top:0;padding:12px}</style>
  <body></body>`

// Checked on the loaded frame, before any page goes into it.
function hasFramePolicy(doc: Document | null) {
  const first = doc?.head.firstElementChild
  return first?.getAttribute('http-equiv') === 'Content-Security-Policy' && first.getAttribute('content') === framePolicy
}

type Page = { url: string; target: string; number: number; width: number; top: number; height: number }
type Paper = Awaited<ReturnType<typeof readPaper>>

// Measure both the stack and the reader's offset in page widths. A card and
// its preview seldom have the same width. The app's full layout loader would
// also replace the host paper's page URLs, macros and SyncTeX layout.
async function readPaper(config: DocConfig, build: string, item: string, target: string | null, signal: AbortSignal) {
  const targets = config.targets?.filter(t => t.pages > 0) ?? []
  const names = new Set(targets.map(t => t.texBase))
  if (!targets.length || (target && !names.has(target))) {
    throw new Error(`No built ${target || 'paper'} target in ${config.name}.`)
  }
  const version = `?t=${encodeURIComponent(build)}`
  const [manifest, { default: ink }] = await Promise.all([
    fetchDocumentManifest(config.basePath, signal, { fresh: true }),
    import('../document-pages/svgPageInk.css?raw'),
  ])
  const pages: Page[] = []
  let height = 0
  for (const { texBase, pages: count } of targets) {
    for (let number = 1; number <= count; number++) {
      const size = manifest.pages[pages.length]
      if (!size || !(size.width > 0 && size.height > 0)) throw new Error(`Missing page size for ${texBase} page ${number}.`)
      const url = `${config.basePath}${encodeURIComponent(texBase)}-page-${number}.svg${version}`
      pages.push({ url, target: texBase, number, width: size.width, top: height, height: size.height / size.width })
      height += size.height / size.width + PAGE_GAP / TARGET_WIDTH
    }
  }
  const position = (name: string, label: Label) => {
    const page = pages.find(p => p.target === name && p.number === label.page)
    if (!page) throw new Error(`${name} places ${label.label} on missing page ${label.page}.`)
    return page.top + ((label.yTop ?? 0) + SYNCTEX_VIEWBOX_OFFSET) / page.width
  }
  const labels = async (name: string) => {
    const url = `${config.basePath}${encodeURIComponent(name)}-source-map.json${version}`
    const map = await fetchSourceMap(url, signal).catch(error => {
      throw new Error(`Could not read the label map for ${name} (${error.message}).`)
    })
    return map.labels || []
  }
  for (const { texBase } of targets) {
    if (target && texBase !== target) continue
    const entries = await labels(texBase)
    const label = entries.find(l => l.label === item)
    if (!label) continue
    const anchor = position(texBase, label)
    // A compiled link may name another TeX target. Its map is needed only
    // when someone actually follows a link there.
    const follow = async (name: string, id: string, title: string) => {
      if (!names.has(name)) return null
      const found = resolveMapReference(name === texBase ? entries : await labels(name), id, title)
      return found ? position(name, found) : null
    }
    return { pages, height, anchor, follow, names, ink }
  }
  throw new Error(`The built ${target || config.name} paper has no label “${item}”.`)
}

function PaperPage({ page, paper }: { page: Page; paper: Paper }) {
  const host = useRef<HTMLElement>(null)
  useEffect(() => {
    const abort = new AbortController()
    const el = host.current!
    const load = async () => {
      const response = await fetch(appendToken(page.url), { signal: abort.signal })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const parsed = new DOMParser().parseFromString(await response.text(), 'image/svg+xml')
      abort.signal.throwIfAborted()
      if (parsed.documentElement.localName !== 'svg' || parsed.querySelector('parsererror')) throw new Error('Invalid SVG')
      sealPaperPage(parsed, paper.names, `${page.target} page ${page.number}`)
      const svg = el.ownerDocument.adoptNode(parsed.documentElement) as unknown as SVGSVGElement
      scopeSvgPageFonts(svg)
      scaleSvgPage(svg)
      el.replaceChildren(svg)
      addLinkHitAreas(svg)
    }
    void load().catch(error => {
      if (abort.signal.aborted) return
      const alert = el.ownerDocument.createElement('div')
      alert.setAttribute('role', 'alert')
      alert.textContent = `Could not load ${page.target} page ${page.number} (${error.message}).`
      el.replaceChildren(alert)
    })
    return () => abort.abort()
  }, [page, paper.names])
  return <section ref={host} className="svg-page-content" data-target={page.target} data-page={page.number}
    style={{ top: `${page.top / paper.height * 100}%`, aspectRatio: `1 / ${page.height}` }} />
}

type FrameProps = {
  href: string
  width: number
  height: number
  onPin?: () => void
  offsetRef?: RefObject<number | null>
  initialOffset?: number
  drawing?: boolean
}

export function PaperItemFrame(props: FrameProps) {
  const link = projectLinkTarget(props.href, window.location.href)
  if (!link?.item) return <div role="alert">This card has no paper item address.</div>
  return <LivePaper {...props} project={link.project} item={link.item} target={link.target} />
}

function LivePaper({ project, item, target, width, height, onPin, offsetRef, initialOffset, drawing }:
  FrameProps & { project: string; item: string; target: string | null }) {
  const [problem, setProblem] = useState<string | null>(null)
  const record = useProjectRecord(project, setProblem)
  // lastBuild is also written when a build starts. Keep the completed paper
  // mounted until its successor is ready, including across identical polls.
  const build = record?.lastBuildSuccess || record?.builtSaves?.[0]?.shadowVersion ||
    (record?.buildStatus === 'success' ? record.lastBuild : null)
  const config = useMemo(() => record, [project, build, !!record])
  const [paper, setPaper] = useState<Paper | null>(null)
  const [failure, setFailure] = useState('')
  const [doc, setDoc] = useState<Document | null>(null)
  const [unprotected, setUnprotected] = useState(false)
  const [visible, setVisible] = useState<Page[]>([])
  const localOffset = useRef<number | null>(initialOffset ?? null)
  const offset = offsetRef ?? localOffset
  useLayoutEffect(() => () => { if (offsetRef) offsetRef.current = null }, [offsetRef])

  // The iframe has its own cascade. Update ink in place when the reader
  // changes palette, without replacing the document or losing its scroll.
  useLayoutEffect(() => {
    if (!doc) return
    const root = doc.documentElement
    const apply = () => {
      const theme = getComputedStyle(document.body)
      root.dataset.theme = document.documentElement.dataset.theme ?? 'light'
      for (const name of ['--text-bright', '--tlda-canvas-background']) {
        root.style.setProperty(name, theme.getPropertyValue(name))
      }
    }
    apply()
    const observer = new MutationObserver(apply)
    observer.observe(document.documentElement, { attributeFilter: ['data-theme'] })
    observer.observe(document.body, { attributeFilter: ['class'] })
    return () => observer.disconnect()
  }, [doc])

  useEffect(() => {
    if (!config) return
    const abort = new AbortController()
    void readPaper(config, build || '', item, target, abort.signal).then(next => {
      if (abort.signal.aborted) return
      setFailure('')
      setPaper(next)
    }, error => {
      if (abort.signal.aborted) return
      setFailure(error.message)
      setPaper(null)
    })
    return () => abort.abort()
  }, [config, build, item, target])

  useLayoutEffect(() => {
    if (!doc || !paper) return
    const root = doc.documentElement
    const unit = root.clientWidth
    if (!unit) return
    const scroll = () => {
      const top = root.scrollTop / unit
      offset.current = top - paper.anchor
      const bottom = top + root.clientHeight / unit
      const pages = paper.pages.filter(p => p.top + 2 * p.height > top && p.top - p.height < bottom)
      setVisible(old => old.length === pages.length && old[0] === pages[0] ? old : pages)
    }
    const start = (paper.anchor + (offset.current ?? -root.clientHeight / (3 * unit))) * unit
    if (Math.abs(root.scrollTop - start) > 1) root.scrollTop = start
    scroll()
    doc.addEventListener('scroll', scroll)
    return () => doc.removeEventListener('scroll', scroll)
  }, [doc, paper, width, height, offset])

  useEffect(() => {
    if (!doc) return
    let active = true
    const click = (event: MouseEvent | KeyboardEvent) => {
      event.preventDefault()
      if (onPin) { onPin(); return }
      const target = event.target as Element | null
      const page = target?.closest?.('section')?.dataset.target
      const link = paperPageLink(target)
      if (!page || !paper || !link) return
      // The app's own link handling, given the link this group stands for.
      const press = { target: link, metaKey: event.metaKey, preventDefault() {}, stopPropagation() {} } as unknown as MouseEvent
      handleSvgPageLinkClick(press, (id, title, name = page) => {
        void paper.follow(name, id, title).then(position => {
          if (!active) return
          if (position == null) { setFailure(`No destination for ${title} in ${name}.`); return }
          setFailure('')
          doc.documentElement.scrollTop = position * doc.documentElement.clientWidth - doc.documentElement.clientHeight / 3
        }, error => { if (active) setFailure(error.message) })
        return true
      }, openPaperWebLink)
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && onPin) dispatchManagedAnnotationViewerHide()
      if (e.key === 'Enter' && paperPageLink(e.target as Element | null)) click(e)
    }
    // The canvas card stops bubbling events at the portal's body.
    doc.addEventListener('click', click, true)
    doc.addEventListener('keydown', key)
    return () => {
      active = false
      doc.removeEventListener('click', click, true)
      doc.removeEventListener('keydown', key)
    }
  }, [doc, paper, onPin])

  const error = (unprotected && `${project} was not opened: the preview frame loaded without its content policy.`) || problem || failure
  return <div style={{ width, height, color: 'var(--text)' }}>
    <div style={{ font: '12px/24px system-ui', textAlign: 'center', paddingInline: 28, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', opacity: 'var(--ui-tone-rest)' }}>
      {project} · {hasHistoryClock ? historyDay.format(historyNow()) : 'Live'} · Read-only
    </div>
    {(error || !paper) && <div role={error ? 'alert' : 'status'}
      style={{ position: 'absolute', inset: '32px 16px auto', padding: 8, zIndex: 1, background: 'var(--tlda-canvas-background)' }}>
      {error || `Opening ${item}…`}
    </div>}
    <iframe title={`${project} · ${item}`} sandbox="allow-same-origin allow-scripts" srcDoc={frameDocument}
      onLoad={e => {
        const loaded = e.currentTarget.contentDocument
        const safe = hasFramePolicy(loaded)
        setUnprotected(!safe)
        setDoc(safe ? loaded : null)
      }}
      style={{ display: 'block', border: 0, width, height: Math.max(1, height - 24), pointerEvents: drawing ? 'none' : 'auto' }} />
    {doc && paper && createPortal(
      <main style={{ position: 'relative', aspectRatio: `1 / ${paper.height}` }}>
        <style>{paper.ink}</style>
        {visible.map(page => <PaperPage key={`${page.target}:${page.number}`} page={page} paper={paper} />)}
      </main>, doc.body)}
  </div>
}
