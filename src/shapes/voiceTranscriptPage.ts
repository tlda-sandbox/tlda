import { voiceTranscriptUrl } from '../../shared/voice-transcript.mjs'
import type { ReaderPage } from '../document-pages/readerHost'
import { SPATIAL_MAP_ZOOM } from '../spatialDocumentWorld'
import { onVoiceTranscriptSignal } from '../useYjsSync'

// Keep the normal Markdown reader, its line anchors and its selection alive.
// A frame can miss a signal between the original request and attachment.
export function attachVoiceTranscript(page: ReaderPage, doc: Document, project: string) {
  const { editor, shapeId } = page
  const controller = new AbortController()
  const { signal } = controller
  const url = voiceTranscriptUrl(project)
  const lines = doc.querySelectorAll('body > [data-source-end-line]')
  let last = Number(lines[lines.length - 1]?.getAttribute('data-source-end-line') || 0)

  async function refresh() {
    if (document.hidden) return
    try {
      const response = await fetch(url + '?render=1&after=' + last, { signal })
      if (!response.ok) throw new Error('HTTP ' + response.status)
      if (response.status === 204) return
      const source = new DOMParser().parseFromString(await response.text(), 'text/html')
      if (signal.aborted || editor.isDisposed) return
      const additions = Array.from(source.querySelectorAll('body > p[data-source-end-line]'))
        .filter(p => Number(p.getAttribute('data-source-end-line')) > last)
      if (!additions.length) return

      const box = editor.getShapePageBounds(shapeId)
      const view = editor.getViewportPageBounds()
      const camera = editor.getCamera()
      const bottom = box && box.y + doc.body.offsetHeight
      const follow = box && bottom && camera.z > SPATIAL_MAP_ZOOM && !editor.inputs.getIsPointing() &&
        editor.getCameraState() !== 'moving' && doc.getSelection()?.isCollapsed && !document.hidden &&
        !document.querySelector('.highlight-voice-card') &&
        box.x < view.center.x && box.maxX > view.center.x &&
        bottom > view.y && bottom <= view.maxY + 20 / camera.z

      doc.body.append(...additions)
      last = Number(additions[additions.length - 1].getAttribute('data-source-end-line'))
      if (follow) {
        const overflow = box.y + doc.body.offsetHeight - view.maxY
        if (overflow > 0) editor.setCamera({ ...camera, y: camera.y - overflow })
      }
    } catch (error) {
      if (!signal.aborted) console.error('Voice transcript refresh failed', project, new Date().toISOString(), error)
    }
  }

  const unsubscribe = onVoiceTranscriptSignal(change => {
    if (change.project === project) void refresh()
  })
  document.addEventListener('visibilitychange', refresh, { signal })
  window.addEventListener('online', refresh, { signal })
  void refresh()
  return () => { controller.abort(); unsubscribe() }
}
