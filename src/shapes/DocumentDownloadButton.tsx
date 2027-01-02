import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { stopEventPropagation } from 'tldraw'
import { useToasts } from './shapeToasts'
import { DownloadIcon } from '../DownloadIcon'
import { appendToken } from '../authToken'
import { displayedMarkdownSource, documentDownloadTarget } from './document-download.mjs'
import { buildStandaloneHtml, downloadBlob, printStandaloneHtml, standaloneFilename } from './standaloneHtmlExport'
import { makeNoteFile } from './noteFileExport'
import './document-download.css'

export type PdfDownloadTarget = {
  project: string
  texBase: string
  label: string
  revision?: string
}

type DownloadOption = {
  id: string
  action: 'source' | 'note-file' | 'standalone-html' | 'print-pdf' | 'compiled-pdf'
  label: string
  run: () => Promise<void>
}

export type DownloadTargetInput = {
  url?: string
  source?: string
  project?: string
  outputFile?: string
  markdownColumn?: Record<string, unknown>
  visibleFrame?: () => HTMLIFrameElement | null
  unavailable?: string
  pdfTargets?: PdfDownloadTarget[]
  sourceHint?: 'markdown' | 'latex' | 'html' | 'pdf'
}

type DownloadProps = DownloadTargetInput & {
  resolveTarget?: () => DownloadTargetInput
  variant?: 'corner' | 'panel'
  label?: string
  title?: string
}

function readableFrameDocument(visibleFrame?: () => HTMLIFrameElement | null): Document | null {
  try {
    const doc = visibleFrame?.()?.contentDocument ?? null
    if (!doc?.body || !doc.body.childNodes.length) return null
    return doc
  } catch {
    return null
  }
}

function sourceOptionLabel({
  source,
  url,
  markdownColumn,
  pdfTargets,
  reader,
  sourceHint,
}: {
  source: string
  url: string
  markdownColumn?: Record<string, unknown>
  pdfTargets?: PdfDownloadTarget[]
  reader: Document | null
  sourceHint?: 'markdown' | 'latex' | 'html' | 'pdf'
}): string {
  if (sourceHint === 'markdown') return 'Markdown (.md)'
  if (sourceHint === 'latex') return 'Source (.tex)'
  if (sourceHint === 'pdf') return 'PDF (.pdf)'
  if (markdownColumn?.temporaryMarkdownColumn === true) return 'Markdown (.md)'
  if (reader?.head?.querySelector('meta[name="tlda-markdown-source"]')) return 'Markdown (.md)'
  if (/\.(?:md|markdown)(?:$|[?#&])/i.test(source) || /\.(?:md|markdown)(?:$|[?#&])/i.test(url) || /[?&]render=markdown\b/i.test(url)) {
    return 'Markdown (.md)'
  }
  if ((pdfTargets?.length ?? 0) > 0 || /\.tex(?:$|[?#&])/i.test(source)) return 'Source (.tex)'
  if (/\.qmd(?:$|[?#&])/i.test(source)) return 'Source (.qmd)'
  if (/\.pdf(?:$|[?#&])/i.test(source) || /\.pdf(?:$|[?#&])/i.test(url)) return 'PDF (.pdf)'
  return 'Source file'
}

export function DocumentDownloadButton({
  url = '',
  source = '',
  project = '',
  outputFile = '',
  markdownColumn,
  visibleFrame,
  unavailable = '',
  pdfTargets,
  resolveTarget,
  variant = 'corner',
  label = 'Download',
  title,
  sourceHint,
}: DownloadProps) {
  const [busy, setBusy] = useState('')
  const [errorText, setErrorText] = useState('')
  const [open, setOpen] = useState(false)
  const [options, setOptions] = useState<DownloadOption[]>([])
  const [panelMenuPos, setPanelMenuPos] = useState<{ bottom: number; left: number } | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const { addToast } = useToasts()

  const currentTarget = useCallback((): Required<Pick<DownloadTargetInput, 'url' | 'source' | 'project' | 'outputFile' | 'unavailable'>> & Omit<DownloadTargetInput, 'url' | 'source' | 'project' | 'outputFile' | 'unavailable'> => {
    const resolved = resolveTarget?.()
    return {
      url: resolved?.url ?? url,
      source: resolved?.source ?? source,
      project: resolved?.project ?? project,
      outputFile: resolved?.outputFile ?? outputFile,
      markdownColumn: resolved?.markdownColumn ?? markdownColumn,
      visibleFrame: resolved?.visibleFrame ?? visibleFrame,
      unavailable: resolved?.unavailable ?? unavailable,
      pdfTargets: resolved?.pdfTargets ?? pdfTargets,
      sourceHint: resolved?.sourceHint ?? sourceHint,
    }
  }, [resolveTarget, url, source, project, outputFile, markdownColumn, visibleFrame, unavailable, pdfTargets, sourceHint])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node
      if (!rootRef.current?.contains(target) && !menuRef.current?.contains(target)) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const reportError = useCallback((error: unknown) => {
    const message = error instanceof Error ? error.message : 'The document could not be downloaded.'
    setErrorText(message)
    addToast({ title: message, severity: 'error' })
  }, [addToast])

  const readSource = useCallback(async (t: ReturnType<typeof currentTarget>) => {
    if (t.unavailable) throw new Error(t.unavailable)
    const reader = t.visibleFrame?.()?.contentDocument
    const displayed = t.visibleFrame ? displayedMarkdownSource(reader) : undefined
    const target = await documentDownloadTarget(
      { url: t.url, source: t.source, project: t.project, outputFile: t.outputFile, markdownColumn: t.markdownColumn, displayed },
      window.location.href,
      href => fetch(appendToken(String(href))),
    )
    const requested = new URL(t.url, window.location.href)
    if (!displayed && t.visibleFrame && requested.pathname.startsWith('/docs/') && /\.(md|markdown)$/i.test(target.filename)) {
      const loaded = reader && new URL(reader.URL)
      if (!loaded || loaded.origin !== requested.origin || loaded.pathname !== requested.pathname) {
        throw new Error('The requested Markdown page is not the page currently displayed.')
      }
    }
    const response = await fetch(appendToken(target.href))
    if (!response.ok) {
      const detail = await response.json().then(body => body?.error || body?.detail).catch(() => null)
      throw new Error(detail || `Download failed (${response.status}).`)
    }
    const blob = await response.blob()
    if ('sha256' in target && target.sha256) {
      if (!crypto.subtle) throw new Error('A secure connection is required to verify this Markdown download.')
      const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
      const digest = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('')
      if (digest !== target.sha256) throw new Error('The source bytes have changed since this Markdown was displayed. Reload it before downloading.')
      if (reader !== t.visibleFrame?.()?.contentDocument) throw new Error('The displayed page changed during the download. Download the current page again.')
    }
    return { blob, filename: target.filename, href: target.href }
  }, [])

  const downloadSource = useCallback(async (t: ReturnType<typeof currentTarget>) => {
    const { blob, filename } = await readSource(t)
    downloadBlob(blob, filename)
  }, [readSource])

  // The note as one file, to change by hand and to open anywhere.
  const downloadNote = useCallback(async (t: ReturnType<typeof currentTarget>) => {
    const { blob, filename, href } = await readSource(t)
    const { file, left } = await makeNoteFile({ note: await blob.text(), from: href, shownAt: readableFrameDocument(t.visibleFrame)?.baseURI || href })
    downloadBlob(new Blob([file], { type: 'text/html;charset=utf-8' }), `${filename.replace(/^\d{13}-/, '').replace(/\.(md|markdown)$/i, '')}.md.html`)
    if (left.length) addToast({ title: `The note still says ${left.slice(0, 3).join(', ')}${left.length > 3 ? ` and ${left.length - 3} more` : ''}, which only means something here.`, severity: 'warning' })
  }, [readSource, addToast])

  const downloadCompiledPdf = useCallback(async ({ project: targetProject, texBase }: PdfDownloadTarget) => {
    const getDisplayed = () => currentTarget().pdfTargets?.find(target => target.project === targetProject && target.texBase === texBase)
    const deadline = Date.now() + 5000
    let displayed = getDisplayed()
    while (displayed && !displayed.revision && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 125))
      displayed = getDisplayed()
    }
    if (!displayed) throw new Error('The paper changed while Download was waiting. Open it to download its PDF.')
    const base = `/docs/${encodeURIComponent(targetProject)}`
    const file = `${encodeURIComponent(texBase)}.pdf`
    const href = displayed.revision
      ? `${base}/history/shadow-${encodeURIComponent(displayed.revision)}/${file}`
      : `${base}/${file}?saved=latest`
    const response = await fetch(appendToken(href))
    if (!response.ok) {
      const detail = await response.json().then(body => body?.detail || body?.error).catch(() => null)
      throw new Error(detail || `${response.status} ${response.statusText}`)
    }
    const blob = await response.blob()
    const saved = new URL(response.url).searchParams.get('saved')
    const savedDate = saved && Number.isFinite(Number(saved))
      ? new Date(Number(saved)).toISOString().slice(0, 10)
      : null
    downloadBlob(blob, savedDate ? `${texBase}-saved-${savedDate}.pdf` : `${texBase}.pdf`)
  }, [currentTarget])

  const exportRenderedHtml = useCallback(async (t: ReturnType<typeof currentTarget>, mode: 'download' | 'print') => {
    const reader = readableFrameDocument(t.visibleFrame)
    if (!reader) throw new Error('The rendered page is not ready to export yet.')
    const html = await buildStandaloneHtml(reader)
    if (mode === 'print') {
      await printStandaloneHtml(html)
      return
    }
    const columnName = typeof t.markdownColumn?.sourceFileName === 'string'
      ? t.markdownColumn.sourceFileName
      : typeof t.markdownColumn?.materializedProjectPath === 'string'
        ? t.markdownColumn.materializedProjectPath
        : ''
    const filename = standaloneFilename([columnName, t.source, t.url, t.outputFile, reader.title, t.project], 'html')
    downloadBlob(new Blob([html], { type: 'text/html;charset=utf-8' }), filename)
  }, [])

  const buildOptions = useCallback((t: ReturnType<typeof currentTarget>): DownloadOption[] => {
    const next: DownloadOption[] = []
    for (const target of t.pdfTargets ?? []) {
      next.push({
        id: `pdf:${target.texBase}`,
        action: 'compiled-pdf',
        label: target.label,
        run: () => downloadCompiledPdf(target),
      })
    }
    const reader = readableFrameDocument(t.visibleFrame)
    const sourceLabel = sourceOptionLabel({
      source: t.source,
      url: t.url,
      markdownColumn: t.markdownColumn,
      pdfTargets: t.pdfTargets,
      reader,
      sourceHint: t.sourceHint,
    })
    const isNote = Boolean(t.url || t.project) && sourceLabel === 'Markdown (.md)'
    if (isNote) next.unshift({ id: 'note-file', action: 'note-file', label: 'One file, editable (.md.html)', run: () => downloadNote(t) })
    if (reader) {
      if (!isNote) next.push({
        id: 'standalone-html',
        action: 'standalone-html',
        label: 'Standalone HTML (.html)',
        run: () => exportRenderedHtml(t, 'download'),
      })
      next.push({
        id: 'print-pdf',
        action: 'print-pdf',
        label: 'PDF (Print / Save as PDF)',
        run: () => exportRenderedHtml(t, 'print'),
      })
    }
    if (t.url || t.project) {
      next.push({
        id: 'source',
        action: 'source',
        label: sourceLabel,
        run: () => downloadSource(t),
      })
    }
    return next
  }, [downloadCompiledPdf, exportRenderedHtml, downloadSource, downloadNote])

  const executeOption = useCallback(async (option: DownloadOption) => {
    if (busy) return
    setOpen(false)
    setBusy(option.id)
    setErrorText('')
    try {
      await option.run()
    } catch (error) {
      reportError(error)
    } finally {
      setBusy('')
    }
  }, [busy, reportError])

  if (!url && !project && !(pdfTargets?.length) && !resolveTarget) return null

  const handleTriggerClick = () => {
    if (busy) return
    const t = currentTarget()
    if (t.unavailable) {
      reportError(new Error(t.unavailable))
      return
    }
    if (open) {
      setOpen(false)
      return
    }
    const currentOptions = buildOptions(t)
    if (currentOptions.length <= 1) {
      if (currentOptions[0]) void executeOption(currentOptions[0])
      return
    }
    if (variant === 'panel' && rootRef.current) {
      const rect = rootRef.current.getBoundingClientRect()
      const menuWidth = 196
      setPanelMenuPos({
        bottom: Math.max(8, window.innerHeight - rect.top + 4),
        left: Math.max(8, Math.min(rect.left, window.innerWidth - menuWidth - 8)),
      })
    }
    setOptions(currentOptions)
    setOpen(true)
  }

  const buttonTitle = errorText || title || 'Download document'

  if (variant === 'panel') {
    return (
      <div
        ref={rootRef}
        className="document-download-panel-wrap"
        data-open={open ? 'true' : undefined}
        onPointerDown={stopEventPropagation}
        onPointerUp={stopEventPropagation}
      >
        <button
          type="button"
          className={`toc-diff-hint toc-state-control document-download-panel-btn${errorText ? ' toc-state-control--error' : ''}`}
          title={buttonTitle}
          aria-label="Download document"
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={busy !== ''}
          onClick={event => { stopEventPropagation(event); handleTriggerClick() }}
        >
          <span className="toc-live-glyph-icon" aria-hidden="true">
            <DownloadIcon />
          </span>
          <span className="toc-state-control-label">
            {busy ? 'Preparing…' : errorText ? 'Download failed' : label}
          </span>
        </button>
        {open && panelMenuPos && createPortal(
          <div
            ref={menuRef}
            className="document-download-menu document-download-menu--up document-download-menu--portal"
            role="menu"
            aria-label="Download formats"
            style={{ position: 'fixed', top: 'auto', right: 'auto', bottom: panelMenuPos.bottom, left: panelMenuPos.left, zIndex: 10000 }}
            onPointerDown={stopEventPropagation}
            onPointerUp={stopEventPropagation}
          >
            {options.map(option => (
              <button
                key={option.id}
                type="button"
                role="menuitem"
                className="document-download-menu-item"
                data-download-action={option.action}
                onClick={event => { stopEventPropagation(event); void executeOption(option) }}
              >
                {option.label}
              </button>
            ))}
          </div>,
          document.body,
        )}
      </div>
    )
  }

  return (
    <div
      ref={rootRef}
      className="document-download-wrap"
      data-open={open ? 'true' : undefined}
      onPointerDown={stopEventPropagation}
      onPointerUp={stopEventPropagation}
    >
      <button
        type="button"
        className="document-download-button"
        title={buttonTitle}
        aria-label="Download document"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={busy !== ''}
        onClick={event => { stopEventPropagation(event); handleTriggerClick() }}
      >
        <DownloadIcon />
      </button>
      {open && (
        <div className="document-download-menu" role="menu" aria-label="Download formats">
          {options.map(option => (
            <button
              key={option.id}
              type="button"
              role="menuitem"
              className="document-download-menu-item"
              data-download-action={option.action}
              onClick={event => { stopEventPropagation(event); void executeOption(option) }}
            >
              {option.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
