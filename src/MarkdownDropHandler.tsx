/**
 * MarkdownDropHandler — handles dropping .md/.markdown files onto the canvas,
 * and notes that were downloaded as one file (.md.html).
 *
 * Materializes the file into the current project and opens it in a fleet
 * doc-view at the drop position.
 */
import { useEffect } from 'react'
import type { TLViewportId } from 'tldraw'
import { useEditor } from 'tldraw'
import { appendToken } from './authToken'
import { DATABASE_HTTP } from './activeConfig'
import { useToasts } from './shapes/shapeToasts'
import { createMarkdownDocviewFromContent } from './shapes/FleetPillShape'
import { materializeMarkdownChip } from './shapes/markdown-chip-materialize'
import { fleetInteractionFrame, fleetPointerPagePoint } from './wm/fleet-interaction-frame'

// A second download of the same note is `name.md (1).html`, or `name.md 2.html`.
const NOTE_FILE = /\.md(?:[ (]+\d+\)?)?\.html?$/i

/** The Markdown of a dropped file. The server takes a note's file apart, and has its pictures. */
async function markdownIn(file: File): Promise<string> {
  if (!NOTE_FILE.test(file.name)) return file.text()
  const base = DATABASE_HTTP.replace(/\/+$/, '')
  const form = new FormData()
  form.append('file', file, file.name)
  const stored = await fetch(appendToken(`${base}/api/upload`), { method: 'POST', body: form })
  const { url, name, error } = await stored.json().catch(() => ({}))
  if (!stored.ok || !/\.md$/.test(name || '')) throw new Error(error || 'This page is not a note that was downloaded from tlda.')
  const note = await fetch(appendToken(`${base}${url}`))
  if (!note.ok) throw new Error(`The note could not be read back (HTTP ${note.status}).`)
  return note.text()
}

function isMarkdownFile(file: File): boolean {
  return file.name.endsWith('.md') || file.name.endsWith('.markdown') || NOTE_FILE.test(file.name)
}

function fileNameToProjectName(filename: string): string {
  // Strip extension
  const base = filename.replace(NOTE_FILE, '').replace(/\.(md|markdown)$/i, '')
  // Lowercase, replace non-alphanumeric with '-'
  let name = base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  // Ensure starts with letter or digit
  if (!/^[a-z0-9]/.test(name)) {
    name = 'scratch-' + name
  }
  return name
}

function dropViewportId(target: EventTarget | null): TLViewportId | undefined {
  const el = target instanceof HTMLElement ? target : null
  const viewportHost = el?.closest('[data-viewport-id]') as HTMLElement | null
  return viewportHost?.dataset.viewportId as TLViewportId | undefined
}

export function MarkdownDropHandler() {
  const editor = useEditor()
  const { addToast } = useToasts()

  useEffect(() => {
    function handleDragOver(e: DragEvent) {
      // If over a fleet-chat shape, let it handle the dragover.
      if ((e.target as HTMLElement | null)?.closest('.fleet-chat-shape')) return
      // Can't access filenames during dragover (browser security).
      // Allow any file drop and filter to .md in handleDrop.
      const items = e.dataTransfer?.items
      if (!items) return
      for (let i = 0; i < items.length; i++) {
        if (items[i].kind === 'file') {
          e.preventDefault()
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
          return
        }
      }
    }

    function handleDrop(e: DragEvent) {
      // If the drop target is inside a fleet-chat shape, let the shape's own
      // capture handler deal with it — don't create an inline-doc.
      if ((e.target as HTMLElement | null)?.closest('.fleet-chat-shape')) return

      const files = e.dataTransfer?.files
      if (!files || files.length === 0) return

      const mdFiles: File[] = []
      for (let i = 0; i < files.length; i++) {
        if (isMarkdownFile(files[i])) mdFiles.push(files[i])
      }
      if (mdFiles.length === 0) return

      e.preventDefault()
      e.stopPropagation()

      for (const file of mdFiles) {
        const name = fileNameToProjectName(file.name)
        const title = file.name.replace(NOTE_FILE, '').replace(/\.(md|markdown)$/i, '') || name
        const sourceName = NOTE_FILE.test(file.name) ? `${title}.md` : file.name
        const screenPoint = { x: e.clientX, y: e.clientY }
        // The drop's own frame, resolved once. `dropViewportId` reads the
        // viewport off the DOM host the file landed on; the frame turns that
        // into the layer through the WM registry, and carries both to everything
        // downstream so the un-projection at the far end uses the same camera
        // this projection did.
        const frame = fleetInteractionFrame(editor, dropViewportId(e.target))
        const pagePoint = fleetPointerPagePoint(editor, frame, screenPoint)

        void (async () => {
          const markdown = await markdownIn(file)
          const projectName = new URLSearchParams(window.location.search).get('project')
          const materialized = await materializeMarkdownChip({ markdown, title, sourcePath: sourceName })
          if (!materialized.ok || !materialized.outputFile || !projectName) {
            console.warn('[MarkdownDropHandler] markdown materialize failed:', materialized.error || 'no open project')
            return
          }
          const url = `/docs/${projectName}/${materialized.outputFile}?t=${Date.now()}`
          await createMarkdownDocviewFromContent(editor, pagePoint, title, markdown, {
            materializedDoc: projectName,
            materializedFile: materialized.outputFile,
            sourceFileName: sourceName,
            sourceProjectName: name,
          }, url)
        })().catch(error => {
          console.warn(`[MarkdownDropHandler] ${file.name}:`, error)
          addToast({ title: `${file.name} could not be opened. ${error.message}`, severity: 'error' })
        })
      }
    }

    document.addEventListener('dragover', handleDragOver, true)
    document.addEventListener('drop', handleDrop, true)
    return () => {
      document.removeEventListener('dragover', handleDragOver, true)
      document.removeEventListener('drop', handleDrop, true)
    }
  }, [editor, addToast])

  return null
}
