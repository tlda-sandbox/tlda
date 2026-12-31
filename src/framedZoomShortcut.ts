import type { Editor } from 'tldraw'

const TEXT_EDITOR = 'input, textarea, select, .cm-editor, .CodeMirror, .monaco-editor, [role="textbox"], [role="searchbox"]'

function capturesTyping(event: Event, doc: Document): boolean {
  return doc.designMode === 'on' || event.composedPath().some(target => {
    const element = target as HTMLElement
    return element.isContentEditable || element.matches?.(TEXT_EDITOR)
  })
}

/** A click can put keyboard focus inside the page while its wheel still goes to the canvas. */
export function attachFramedZoomShortcut(editor: Editor, doc: Document): () => void {
  const frameWindow = doc.defaultView
  const canvasDocument = editor.getContainer().ownerDocument
  const canvasWindow = canvasDocument.defaultView
  if (!frameWindow || !canvasWindow || frameWindow === canvasWindow) return () => {}

  let heldHere = false
  const forward = (target: EventTarget, type: 'keydown' | 'keyup') => {
    target.dispatchEvent(new canvasWindow.KeyboardEvent(type, {
      key: 'z', code: 'KeyZ', bubbles: true, cancelable: true,
    }))
  }
  const release = () => {
    if (!heldHere) return
    heldHere = false
    // The Zoom tool listens for the release on the window, even when the
    // canvas element itself has lost DOM focus.
    forward(canvasWindow, 'keyup')
  }
  const keydown = (event: KeyboardEvent) => {
    if (!event.isTrusted || event.defaultPrevented || event.repeat || event.isComposing
      || event.key.toLowerCase() !== 'z' || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey
      || capturesTyping(event, doc)) return

    release()
    if (editor.isIn('zoom')) return
    // Use the canvas's shortcut so it applies the reader's normal preferences
    // and input restrictions, without moving focus out of the document.
    forward(canvasDocument.body, 'keydown')
    heldHere = editor.isIn('zoom')
    if (heldHere) event.preventDefault()
  }
  const keyup = (event: KeyboardEvent) => {
    // End this hold also if a modifier was pressed after Z went down.
    if (event.isTrusted && (event.code === 'KeyZ' || event.key.toLowerCase() === 'z')) release()
  }
  const focusin = (event: Event) => {
    if (heldHere && capturesTyping(event, doc)) release()
  }

  doc.addEventListener('keydown', keydown)
  doc.addEventListener('keyup', keyup, true)
  doc.addEventListener('focusin', focusin)
  frameWindow.addEventListener('blur', release)
  frameWindow.addEventListener('pagehide', release)
  return () => {
    release()
    doc.removeEventListener('keydown', keydown)
    doc.removeEventListener('keyup', keyup, true)
    doc.removeEventListener('focusin', focusin)
    frameWindow.removeEventListener('blur', release)
    frameWindow.removeEventListener('pagehide', release)
  }
}
