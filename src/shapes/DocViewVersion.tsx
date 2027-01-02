import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { stopEventPropagation } from 'tldraw'
import { appendToken } from '../authToken'
import { savedVersionUrl } from '../historyClock'
import { PDF_HEIGHT } from '../layoutConstants'
import { getPageUrl } from '../stores/pageUrlStore'
import { scaleSvgPage, scopeSvgPageFonts } from '../svgPageSurface'
import '../document-pages/svgPageInk.css'
import './DocViewVersion.css'

/**
 * A doc view's body when it shows a page as a saved version had it. The live
 * page is on the canvas and the doc view looks at it there; an old one is on no
 * canvas, so this draws it. Reading only: its links go to places that may have
 * moved since.
 */
export function DocViewVersionBody({ projectName, version, page, yTop, title, width, height }: {
  projectName: string
  version: string
  /** 1-based, and how far down the page the top of the view is, in points. */
  page: number
  yTop: number
  title: string
  width: number
  height: number
}) {
  const scroller = useRef<HTMLDivElement>(null)
  const host = useRef<HTMLDivElement>(null)
  const [shape, setShape] = useState<number | null>(null)
  const [problem, setProblem] = useState('')
  const file = getPageUrl(page - 1)?.split('/').pop()

  useEffect(() => {
    const abort = new AbortController()
    const load = async () => {
      if (!file) throw new Error('the open paper has no such page')
      const response = await fetch(appendToken(savedVersionUrl(projectName, version, file)), { signal: abort.signal })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const parsed = new DOMParser().parseFromString(await response.text(), 'image/svg+xml')
      abort.signal.throwIfAborted()
      const svg = document.adoptNode(parsed.documentElement) as unknown as SVGSVGElement
      const [, , w, h] = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number)
      if (svg.localName !== 'svg' || !(w > 0 && h > 0)) throw new Error('it is not a page')
      scopeSvgPageFonts(svg)
      scaleSvgPage(svg)
      host.current?.replaceChildren(svg)
      setShape(h / w)
      setProblem('')
    }
    load().catch(error => {
      if (!abort.signal.aborted) setProblem(`Page ${page} of version ${version} could not be shown: ${error.message}.`)
    })
    return () => abort.abort()
  }, [projectName, version, file, page])

  const pageHeight = shape ? width * shape : 0
  const top = yTop / PDF_HEIGHT * pageHeight
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = top
  }, [top])

  return (
    <div ref={scroller} className="docview-version" style={{ height }} onWheel={stopEventPropagation}>
      {problem && <div role="alert" className="docview-version-problem">{problem}</div>}
      {/* A page shorter than the view still goes up as far as asked. */}
      <div className="docview-version-page" style={{ width, height: pageHeight, marginBottom: Math.max(0, top + height - pageHeight) }}>
        {title && <div className="paper-version-title" style={{ fontSize: width / 34 }}>{title}</div>}
        <div ref={host} className="svg-page-content" />
      </div>
    </div>
  )
}
