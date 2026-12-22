import { atom, react, type Editor, type TLEventInfo, type TLShapeId } from 'tldraw'
import { voiceTranscriptUrl } from '../../shared/voice-transcript.mjs'
import { cameraKeyOf, setCameraForApp } from '../appCameraMoves'
import type { ReaderPage } from '../document-pages/readerHost'
import { htmlIframeElements, onHtmlIframeLoaded } from '../htmlIframeRegistry'
import { SPATIAL_MAP_ZOOM } from '../spatialDocumentWorld'
import { onVoiceTranscriptSignal } from '../useYjsSync'
import { suppressFleetHudCameraTracking } from '../wm/fleet-hud-state'

type TranscriptMode = 'passive' | 'off' | 'follow'
type TranscriptAction = 'end' | 'follow'
type ActiveNavigation = {
  project: string
  shapeId: TLShapeId
  cancel: () => void
  followAppend: () => void
}

function createNavigation() {
  return {
    project: null as string | null,
    mode: atom<TranscriptMode>('voice transcript follow', 'passive'),
    active: null as ActiveNavigation | null,
  }
}
const navigations = new WeakMap<Editor, ReturnType<typeof createNavigation>>()

function navigationFor(editor: Editor) {
  let navigation = navigations.get(editor)
  if (!navigation) {
    navigation = createNavigation()
    navigations.set(editor, navigation)
  }
  return navigation
}

export function isFollowingVoiceTranscript(editor: Editor, project: string | undefined) {
  const navigation = navigationFor(editor)
  return navigation.mode.get() === 'follow' && navigation.active?.project === project
}

export function stopVoiceTranscriptFollow(editor: Editor) {
  navigationFor(editor).active?.cancel()
}

function lastSpeechBottom(doc: Document, box: { y: number; w: number }, frame: HTMLIFrameElement) {
  let last = doc.body.lastElementChild
  while (last && !last.matches('p[data-source-end-line]')) last = last.previousElementSibling
  if (!last) return null
  // Frame-local CSS pixels are document coordinates. The canvas zoom has
  // already been removed by measuring inside the iframe.
  return box.y + (last.getBoundingClientRect().bottom + (doc.defaultView?.scrollY ?? 0)) * box.w / frame.clientWidth
}

function transcriptFrame(editor: Editor, project: string, shapeId: TLShapeId) {
  const frame = htmlIframeElements.get(shapeId)
  const doc = frame?.contentDocument
  if (!frame?.isConnected || frame.clientWidth <= 0 || !doc?.body?.hasAttribute('data-tlda-markdown') ||
      new URL(doc.URL).pathname !== voiceTranscriptUrl(project) || !editor.getShape(shapeId)) return null
  return { frame, doc }
}

function readerIsAvailable(editor: Editor, doc: Document) {
  return !document.hidden && !editor.inputs.getIsPointing() && doc.getSelection()?.isCollapsed &&
    !document.querySelector('.highlight-voice-card')
}

function moveTranscriptCamera(editor: Editor, camera: ReturnType<Editor['getCamera']>, overflow: number) {
  suppressFleetHudCameraTracking()
  setCameraForApp(editor, { ...camera, y: camera.y - overflow })
}

/** Start after Project has placed or opened the column. */
export function navigateVoiceTranscript(editor: Editor, project: string, shapeId: TLShapeId, action: TranscriptAction) {
  const navigation = navigationFor(editor)
  const following = action === 'follow' || isFollowingVoiceTranscript(editor, project)
  navigation.active?.cancel()
  const pageId = editor.getCurrentPageId()
  const selection = editor.getSelectedShapeIds().join(',')
  let expectedCamera = cameraKeyOf(editor.getCamera())
  let movingForTranscript = false
  let pending: 'initial' | 'append' | null = 'initial'
  let landingQueued = false
  let stopWatch: (() => void) | undefined
  let stopFrame: (() => void) | undefined

  const release = () => {
    if (navigation.active !== active) return
    navigation.active = null
    stopWatch?.()
    stopFrame?.()
    editor.off('before-event', onInput)
    editor.off('dispose', cancel)
  }
  const cancel = () => {
    if (navigation.active !== active) return
    release()
    navigation.mode.set('off')
  }
  const onInput = (event: TLEventInfo) => {
    if (event.type === 'wheel' || event.type === 'pinch' ||
        (event.type === 'pointer' && event.name === 'pointer_down' && event.target === 'shape' && event.shape.type === 'highlight')) cancel()
  }

  const moveWhenReady = (afterLayout = false) => {
    if (navigation.active !== active) return
    const camera = editor.getCamera()
    const box = editor.getShapePageBounds(shapeId)
    const cameraMoving = editor.getCameraState() === 'moving'
    const selected = editor.getSelectedShapeIds()
    if (movingForTranscript) return
    if (editor.isDisposed || editor.getCurrentPageId() !== pageId || !box ||
        cameraKeyOf(camera) !== expectedCamera || selected.join(',') !== selection) {
      cancel()
      return
    }
    if (!pending || cameraMoving || camera.z <= SPATIAL_MAP_ZOOM) return
    const ready = transcriptFrame(editor, project, shapeId)
    if (!ready) return
    if (!readerIsAvailable(editor, ready.doc)) {
      if (pending === 'initial') cancel()
      else pending = null
      return
    }
    const view = editor.getViewportPageBounds()
    if (view.center.x <= box.x || view.center.x >= box.maxX) {
      cancel()
      return
    }
    const bottom = lastSpeechBottom(ready.doc, box, ready.frame)
    // The frame can finish loading before its height report reaches the
    // canvas. Landing early can cull the still-short shape under the reader.
    if (bottom !== null && bottom > box.maxY + 1) return
    // A height report can wake this watcher before the same handler finishes
    // updating the camera constraints and restoring its incoming camera.
    if (!afterLayout) {
      if (!landingQueued) {
        landingQueued = true
        queueMicrotask(() => {
          landingQueued = false
          moveWhenReady(true)
        })
      }
      return
    }
    const initial = pending === 'initial'
    pending = null
    if (bottom !== null && (bottom > view.maxY || (initial && bottom <= view.y))) {
      movingForTranscript = true
      try {
        moveTranscriptCamera(editor, camera, bottom - view.maxY)
        expectedCamera = cameraKeyOf(editor.getCamera())
      } finally {
        movingForTranscript = false
      }
    }
    if (!following) release()
  }

  const active: ActiveNavigation = {
    project, shapeId, cancel,
    followAppend: () => {
      if (pending === null) pending = 'append'
      moveWhenReady()
    },
  }
  navigation.active = active
  navigation.project = project
  navigation.mode.set(following ? 'follow' : 'off')
  editor.on('before-event', onInput)
  editor.on('dispose', cancel)
  stopFrame = onHtmlIframeLoaded((id, frame) => {
    if (id !== shapeId) return
    const doc = frame.contentDocument
    if (doc && new URL(doc.URL).pathname === voiceTranscriptUrl(project) && !doc.body?.hasAttribute('data-tlda-markdown')) {
      cancel()
    } else moveWhenReady()
  })
  stopWatch = react('voice transcript navigation', () => moveWhenReady())
  if (navigation.active !== active) stopWatch()
}

// Keep the normal Markdown reader, its line anchors and its selection alive.
// A frame can miss a signal between the original request and attachment.
export function attachVoiceTranscript(page: ReaderPage, doc: Document, project: string) {
  const { editor, shapeId } = page
  const controller = new AbortController()
  const { signal } = controller
  const url = voiceTranscriptUrl(project)
  const lines = doc.querySelectorAll('body > [data-source-end-line]')
  let last = Number(lines[lines.length - 1]?.getAttribute('data-source-end-line') || 0)

  function releaseForInteraction() {
    const navigation = navigationFor(editor).active
    if (navigation?.shapeId === shapeId && htmlIframeElements.get(shapeId)?.contentDocument === doc) navigation.cancel()
  }
  doc.addEventListener('selectionchange', () => {
    if (doc.getSelection()?.isCollapsed === false) releaseForInteraction()
  }, { signal })
  const releaseForLink = (event: Event) => {
    if ((event.target as Element | null)?.closest?.('a')) releaseForInteraction()
  }
  doc.addEventListener('pointerdown', releaseForLink, { signal, capture: true })
  doc.addEventListener('click', releaseForLink, { signal, capture: true })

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
      const navigation = navigationFor(editor)
      const mode = navigation.project === project ? navigation.mode.get() : 'passive'
      const bottom = box && box.y + doc.body.offsetHeight
      const follow = mode === 'passive' && box && bottom && camera.z > SPATIAL_MAP_ZOOM &&
        editor.getCameraState() !== 'moving' && readerIsAvailable(editor, doc) &&
        box.x < view.center.x && box.maxX > view.center.x &&
        bottom > view.y && bottom <= view.maxY + 20 / camera.z

      doc.body.append(...additions)
      last = Number(additions[additions.length - 1].getAttribute('data-source-end-line'))
      if (follow) {
        const overflow = box.y + doc.body.offsetHeight - view.maxY
        if (overflow > 0) editor.setCamera({ ...camera, y: camera.y - overflow })
      }
      if (mode === 'follow' && navigation.active?.shapeId === shapeId &&
          htmlIframeElements.get(shapeId)?.contentDocument === doc && readerIsAvailable(editor, doc)) {
        navigation.active.followAppend()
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
