import {
  chooseCropOutputMime,
  clampCropRect,
  computeCropOutputGeometry,
  cropSvgMarkup,
  DEFAULT_CROP_MAX_EDGE,
  MIN_CROP_FRACTION,
  normalizeRotation,
  rotateCropRectCW,
} from '../../../server/lib/classroom-crop.mjs'

let pdfjsModulePromise = null

function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

async function loadPdfjs(pdfjsBase) {
  if (!pdfjsModulePromise) {
    const base = new URL(pdfjsBase || '/classroom/notebook-assets/pdfjs/', window.location.origin).href
    pdfjsModulePromise = import(/* @vite-ignore */ `${base}pdf.min.mjs`).then(mod => {
      mod.GlobalWorkerOptions.workerSrc = `${base}pdf.worker.min.mjs`
      return { mod, base }
    }).catch(error => {
      pdfjsModulePromise = null
      throw error
    })
  }
  return pdfjsModulePromise
}

function el(tag, text = '', props = {}, doc = document) {
  const node = doc.createElement(tag)
  if (text) node.textContent = text
  return Object.assign(node, props)
}

function loadHtmlImage(src) {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.decoding = 'async'
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('The image could not be loaded for cropping.'))
    image.src = src
  })
}

function drawRotatedSource(ctx, source, sourceWidth, sourceHeight, rotate) {
  ctx.save()
  if (rotate === 90) {
    ctx.translate(sourceHeight, 0)
    ctx.rotate(Math.PI / 2)
  } else if (rotate === 180) {
    ctx.translate(sourceWidth, sourceHeight)
    ctx.rotate(Math.PI)
  } else if (rotate === 270) {
    ctx.translate(0, sourceWidth)
    ctx.rotate(-Math.PI / 2)
  }
  ctx.drawImage(source, 0, 0, sourceWidth, sourceHeight)
  ctx.restore()
}

export const CROP_MODAL_STYLES = `
.classroom-nb-crop-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2100;
  display: flex;
  flex-direction: column;
  height: 100dvh;
  width: 100vw;
  background: rgba(15, 23, 42, 0.94);
  color: #f8fafc;
  overscroll-behavior: contain;
  font-family: inherit;
}
.classroom-nb-crop-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding: 0.65rem 1rem;
  border-bottom: 1px solid rgba(255, 255, 255, 0.14);
  flex: 0 0 auto;
}
.classroom-nb-crop-title {
  margin: 0;
  font-size: 0.98rem;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.classroom-nb-crop-pdf-nav {
  display: inline-flex;
  align-items: center;
  gap: 0.45rem;
  font-size: 0.88rem;
}
.classroom-nb-crop-pdf-nav button,
.classroom-nb-crop-header .classroom-nb-crop-close {
  background: rgba(255, 255, 255, 0.12);
  color: #fff;
  border: 1px solid rgba(255, 255, 255, 0.22);
  border-radius: 0.35rem;
  min-width: 2.1rem;
  min-height: 2.1rem;
  padding: 0.2rem 0.55rem;
  cursor: pointer;
}
.classroom-nb-crop-pdf-nav button:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.classroom-nb-crop-stage {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
  overflow: hidden;
  user-select: none;
  -webkit-user-select: none;
  touch-action: none;
}
.classroom-nb-crop-frame {
  position: relative;
  display: inline-block;
  line-height: 0;
  overflow: hidden;
  box-shadow: 0 10px 36px rgba(0, 0, 0, 0.5);
  background: #ffffff;
  touch-action: none;
}
.classroom-nb-crop-canvas {
  display: block;
  width: 100%;
  height: 100%;
}
.classroom-nb-crop-box {
  position: absolute;
  box-sizing: border-box;
  border: 2px solid #ffffff;
  box-shadow: 0 0 0 9999px rgba(0, 0, 0, 0.56);
  cursor: move;
  touch-action: none;
}
.classroom-nb-crop-box:focus-visible {
  outline: 2px solid #38bdf8;
  outline-offset: 2px;
}
.classroom-nb-crop-grid {
  position: absolute;
  inset: 0;
  pointer-events: none;
  background:
    linear-gradient(to right, transparent 33.1%, rgba(255, 255, 255, 0.35) 33.1%, rgba(255, 255, 255, 0.35) 33.6%, transparent 33.6%, transparent 66.4%, rgba(255, 255, 255, 0.35) 66.4%, rgba(255, 255, 255, 0.35) 66.9%, transparent 66.9%),
    linear-gradient(to bottom, transparent 33.1%, rgba(255, 255, 255, 0.35) 33.1%, rgba(255, 255, 255, 0.35) 33.6%, transparent 33.6%, transparent 66.4%, rgba(255, 255, 255, 0.35) 66.4%, rgba(255, 255, 255, 0.35) 66.9%, transparent 66.9%);
}
.classroom-nb-crop-handle {
  position: absolute;
  touch-action: none;
  z-index: 2;
}
.classroom-nb-crop-handle::after {
  content: '';
  position: absolute;
  background: #ffffff;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.55);
}
/* 4 corners with 40x40 touch targets */
.classroom-nb-crop-handle[data-handle="nw"] { left: -20px; top: -20px; width: 40px; height: 40px; cursor: nwse-resize; }
.classroom-nb-crop-handle[data-handle="ne"] { right: -20px; top: -20px; width: 40px; height: 40px; cursor: nesw-resize; }
.classroom-nb-crop-handle[data-handle="sw"] { left: -20px; bottom: -20px; width: 40px; height: 40px; cursor: nesw-resize; }
.classroom-nb-crop-handle[data-handle="se"] { right: -20px; bottom: -20px; width: 40px; height: 40px; cursor: nwse-resize; }
.classroom-nb-crop-handle[data-handle="nw"]::after,
.classroom-nb-crop-handle[data-handle="ne"]::after,
.classroom-nb-crop-handle[data-handle="sw"]::after,
.classroom-nb-crop-handle[data-handle="se"]::after {
  width: 14px;
  height: 14px;
  border-radius: 2px;
  left: 13px;
  top: 13px;
}
/* 4 edge bars with wide touch targets */
.classroom-nb-crop-handle[data-handle="n"] { left: 20px; right: 20px; top: -16px; height: 32px; cursor: ns-resize; }
.classroom-nb-crop-handle[data-handle="s"] { left: 20px; right: 20px; bottom: -16px; height: 32px; cursor: ns-resize; }
.classroom-nb-crop-handle[data-handle="w"] { top: 20px; bottom: 20px; left: -16px; width: 32px; cursor: ew-resize; }
.classroom-nb-crop-handle[data-handle="e"] { top: 20px; bottom: 20px; right: -16px; width: 32px; cursor: ew-resize; }
.classroom-nb-crop-handle[data-handle="n"]::after,
.classroom-nb-crop-handle[data-handle="s"]::after {
  height: 4px;
  width: 32px;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  border-radius: 2px;
}
.classroom-nb-crop-handle[data-handle="w"]::after,
.classroom-nb-crop-handle[data-handle="e"]::after {
  width: 4px;
  height: 32px;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  border-radius: 2px;
}
.classroom-nb-crop-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem 0.75rem;
  padding: 0.65rem 1rem calc(0.65rem + env(safe-area-inset-bottom, 0px));
  border-top: 1px solid rgba(255, 255, 255, 0.14);
  flex: 0 0 auto;
}
.classroom-nb-crop-tools,
.classroom-nb-crop-actions {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem;
}
.classroom-nb-crop-footer button {
  min-height: 2.25rem;
  padding: 0.3rem 0.75rem;
  border-radius: 0.375rem;
  border: 1px solid rgba(255, 255, 255, 0.25);
  background: rgba(255, 255, 255, 0.12);
  color: #ffffff;
  font-size: 0.88rem;
  cursor: pointer;
}
.classroom-nb-crop-footer button:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.classroom-nb-crop-footer button.classroom-nb-crop-primary {
  background: #0d6efd;
  border-color: #0d6efd;
  color: #ffffff;
  font-weight: 500;
}
.classroom-nb-crop-status {
  flex: 1 1 10rem;
  text-align: center;
  font-size: 0.85rem;
  color: #cbd5e1;
  min-height: 1.2em;
}
.classroom-nb-crop-status[data-error="true"] {
  color: #fca5a5;
}
`

/**
 * Open the full-viewport crop modal for a library photo, plot (PNG or SVG), or PDF.
 *
 * `item` is the parent source library entry (`{ id, kind, mimeType, name, url }`).
 * Optional `initialMeta` pre-populates `{ rect, rotate, page }` for `Adjust crop`.
 * `onSave(payload, { insert })` persists the new cropped library item.
 */
export function openClassroomCropModal({
  item,
  title = null,
  initialMeta = null,
  pdfjsBase = '/classroom/notebook-assets/pdfjs/',
  host = document.body,
  onSave,
}) {
  const hostDoc = host?.ownerDocument || document
  const make = (tag, text = '', props = {}) => el(tag, text, props, hostDoc)
  const isPdf = item.kind === 'pdf'
  const isSvg = String(item.mimeType || '').toLowerCase() === 'image/svg+xml'
  const returnFocusTo = (hostDoc.activeElement || document.activeElement) instanceof HTMLElement
    ? (hostDoc.activeElement || document.activeElement)
    : null

  let rect = initialMeta?.rect ? clampCropRect(initialMeta.rect) : { x: 0, y: 0, w: 1, h: 1 }
  let rotate = normalizeRotation(initialMeta?.rotate) ?? 0
  let page = isPdf ? Math.max(1, Number(initialMeta?.page) || 1) : 1
  let totalPages = 1
  let pdfLoading = null
  let pdfDoc = null
  let sourceDrawable = null
  let sourceWidth = 0
  let sourceHeight = 0
  let originalSvgText = null
  let busy = false
  let closed = false

  const backdrop = make('div', '', { className: 'classroom-nb-crop-backdrop' })
  backdrop.setAttribute('role', 'dialog')
  backdrop.setAttribute('aria-modal', 'true')
  const headingText = title || (initialMeta ? `Adjust crop of ${item.name}` : `Crop ${item.name}`)
  const heading = make('h2', headingText, { className: 'classroom-nb-crop-title', id: `classroom-nb-crop-title-${item.id}` })
  backdrop.setAttribute('aria-labelledby', heading.id)

  const header = make('div', '', { className: 'classroom-nb-crop-header' })
  const pdfNav = make('div', '', { className: 'classroom-nb-crop-pdf-nav', hidden: !isPdf })
  const prevPageBtn = make('button', '‹ Prev', { type: 'button', disabled: true })
  prevPageBtn.setAttribute('aria-label', 'Previous PDF page')
  const pageLabel = make('span', 'Page 1')
  const nextPageBtn = make('button', 'Next ›', { type: 'button', disabled: true })
  nextPageBtn.setAttribute('aria-label', 'Next PDF page')
  pdfNav.append(prevPageBtn, pageLabel, nextPageBtn)

  const closeBtn = make('button', '×', { type: 'button', className: 'classroom-nb-crop-close', title: 'Close' })
  closeBtn.setAttribute('aria-label', 'Close cropper')
  header.append(heading, pdfNav, closeBtn)

  const stage = make('div', '', { className: 'classroom-nb-crop-stage' })
  const frame = make('div', '', { className: 'classroom-nb-crop-frame', hidden: true })
  const displayCanvas = make('canvas', '', { className: 'classroom-nb-crop-canvas' })
  const cropBox = make('div', '', { className: 'classroom-nb-crop-box', tabIndex: 0 })
  cropBox.setAttribute('role', 'region')
  cropBox.setAttribute('aria-label', 'Crop selection')
  const grid = make('div', '', { className: 'classroom-nb-crop-grid' })
  cropBox.append(grid)

  for (const handleName of ['nw', 'ne', 'sw', 'se', 'n', 's', 'e', 'w']) {
    const handle = make('div', '', { className: 'classroom-nb-crop-handle' })
    handle.dataset.handle = handleName
    cropBox.append(handle)
  }
  frame.append(displayCanvas, cropBox)
  stage.append(frame)

  const footer = make('div', '', { className: 'classroom-nb-crop-footer' })
  const tools = make('div', '', { className: 'classroom-nb-crop-tools' })
  const rotateBtn = make('button', 'Rotate 90°', { type: 'button' })
  const resetBtn = make('button', 'Reset', { type: 'button' })
  tools.append(rotateBtn, resetBtn)

  const status = make('output', 'Loading…', { className: 'classroom-nb-crop-status' })
  status.setAttribute('aria-live', 'polite')

  const actions = make('div', '', { className: 'classroom-nb-crop-actions' })
  const cancelBtn = make('button', 'Cancel', { type: 'button' })
  const saveBtn = make('button', 'Save crop', { type: 'button', disabled: true })
  const saveCopyBtn = make('button', 'Save & Copy Ref', {
    type: 'button',
    title: 'Save to Library & Copy Reference',
    disabled: true,
  })
  saveCopyBtn.dataset.action = 'save-copy-ref'
  saveCopyBtn.setAttribute('aria-label', 'Save to Library & Copy Reference')
  const saveInsertBtn = make('button', 'Save & insert', { type: 'button', className: 'classroom-nb-crop-primary', disabled: true })
  actions.append(cancelBtn, saveBtn, saveCopyBtn, saveInsertBtn)
  footer.append(tools, status, actions)

  backdrop.append(header, stage, footer)
  backdrop.addEventListener('pointerdown', event => event.stopPropagation())
  backdrop.addEventListener('wheel', event => event.stopPropagation())
  ;(host || document.body).append(backdrop)

  function setStatus(message, { error = false } = {}) {
    status.value = message
    status.dataset.error = error ? 'true' : 'false'
  }

  function setBusy(nextBusy) {
    busy = nextBusy
    const disabled = busy || !sourceDrawable
    rotateBtn.disabled = disabled
    resetBtn.disabled = disabled
    saveBtn.disabled = disabled
    saveCopyBtn.disabled = disabled
    saveInsertBtn.disabled = disabled
    prevPageBtn.disabled = busy || !isPdf || page <= 1
    nextPageBtn.disabled = busy || !isPdf || page >= totalPages
  }

  function updateCropBoxStyle() {
    cropBox.style.left = `${rect.x * 100}%`
    cropBox.style.top = `${rect.y * 100}%`
    cropBox.style.width = `${rect.w * 100}%`
    cropBox.style.height = `${rect.h * 100}%`
  }

  function renderStage() {
    if (!sourceDrawable || !sourceWidth || !sourceHeight) return
    const swapped = rotate === 90 || rotate === 270
    const rotW = swapped ? sourceHeight : sourceWidth
    const rotH = swapped ? sourceWidth : sourceHeight

    const stageRect = stage.getBoundingClientRect()
    const maxW = Math.max(120, stageRect.width - 32)
    const maxH = Math.max(120, stageRect.height - 32)
    const scale = Math.min(maxW / rotW, maxH / rotH, 1)
    const cssW = Math.max(80, Math.round(rotW * scale))
    const cssH = Math.max(80, Math.round(rotH * scale))
    const dpr = Math.min(window.devicePixelRatio || 1, 2)

    frame.style.width = `${cssW}px`
    frame.style.height = `${cssH}px`
    frame.hidden = false
    displayCanvas.width = Math.max(1, Math.round(cssW * dpr))
    displayCanvas.height = Math.max(1, Math.round(cssH * dpr))

    const ctx = displayCanvas.getContext('2d')
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, displayCanvas.width, displayCanvas.height)
    ctx.scale(displayCanvas.width / rotW, displayCanvas.height / rotH)
    drawRotatedSource(ctx, sourceDrawable, sourceWidth, sourceHeight, rotate)
    updateCropBoxStyle()
  }

  // Pointer drag/resize interaction on the crop box and its 8 handles
  let drag = null
  frame.addEventListener('pointerdown', event => {
    if (busy || !sourceDrawable) return
    const handleEl = event.target instanceof HTMLElement ? event.target.closest('.classroom-nb-crop-handle') : null
    const mode = handleEl?.dataset.handle || (event.target instanceof HTMLElement && event.target.closest('.classroom-nb-crop-box') ? 'move' : null)
    if (!mode) return
    event.preventDefault()
    const box = frame.getBoundingClientRect()
    if (!box.width || !box.height) return
    drag = {
      pointerId: event.pointerId,
      mode,
      startX: event.clientX,
      startY: event.clientY,
      frameW: box.width,
      frameH: box.height,
      startRect: { ...rect },
    }
    frame.setPointerCapture(event.pointerId)
  })

  frame.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.pointerId) return
    event.preventDefault()
    const dx = (event.clientX - drag.startX) / drag.frameW
    const dy = (event.clientY - drag.startY) / drag.frameH
    const s = drag.startRect
    let { x, y, w, h } = s
    const min = MIN_CROP_FRACTION

    if (drag.mode === 'move') {
      x = Math.min(Math.max(0, s.x + dx), 1 - s.w)
      y = Math.min(Math.max(0, s.y + dy), 1 - s.h)
    } else {
      if (drag.mode.includes('w')) {
        const nextX = Math.min(Math.max(0, s.x + dx), s.x + s.w - min)
        w = s.x + s.w - nextX
        x = nextX
      }
      if (drag.mode.includes('e')) {
        w = Math.min(Math.max(min, s.w + dx), 1 - s.x)
      }
      if (drag.mode.includes('n')) {
        const nextY = Math.min(Math.max(0, s.y + dy), s.y + s.h - min)
        h = s.y + s.h - nextY
        y = nextY
      }
      if (drag.mode.includes('s')) {
        h = Math.min(Math.max(min, s.h + dy), 1 - s.y)
      }
    }
    rect = clampCropRect({ x, y, w, h }, min)
    updateCropBoxStyle()
  })

  function endDrag(event) {
    if (!drag || event.pointerId !== drag.pointerId) return
    drag = null
    if (frame.hasPointerCapture(event.pointerId)) {
      frame.releasePointerCapture(event.pointerId)
    }
  }
  frame.addEventListener('pointerup', endDrag)
  frame.addEventListener('pointercancel', endDrag)

  cropBox.addEventListener('keydown', event => {
    const step = event.shiftKey ? 0.05 : 0.01
    if (event.key === 'ArrowLeft') { rect = clampCropRect({ ...rect, x: Math.max(0, rect.x - step) }); updateCropBoxStyle(); event.preventDefault() }
    else if (event.key === 'ArrowRight') { rect = clampCropRect({ ...rect, x: Math.min(1 - rect.w, rect.x + step) }); updateCropBoxStyle(); event.preventDefault() }
    else if (event.key === 'ArrowUp') { rect = clampCropRect({ ...rect, y: Math.max(0, rect.y - step) }); updateCropBoxStyle(); event.preventDefault() }
    else if (event.key === 'ArrowDown') { rect = clampCropRect({ ...rect, y: Math.min(1 - rect.h, rect.y + step) }); updateCropBoxStyle(); event.preventDefault() }
  })

  rotateBtn.addEventListener('click', () => {
    if (busy || !sourceDrawable) return
    rotate = (rotate + 90) % 360
    rect = rotateCropRectCW(rect)
    renderStage()
  })

  resetBtn.addEventListener('click', () => {
    if (busy || !sourceDrawable) return
    rotate = 0
    rect = { x: 0, y: 0, w: 1, h: 1 }
    renderStage()
  })

  async function renderPdfPage(targetPage, { keepRect = false } = {}) {
    if (!pdfDoc || closed) return
    setBusy(true)
    setStatus(`Rendering page ${targetPage} of ${totalPages}…`)
    try {
      const pdfPage = await pdfDoc.getPage(targetPage)
      const baseViewport = pdfPage.getViewport({ scale: 1 })
      const longest = Math.max(baseViewport.width, baseViewport.height, 1)
      // Render at high resolution (targeting 2400px long edge) for crisp scanned handwriting crops.
      const scale = Math.min(4, Math.max(1.5, DEFAULT_CROP_MAX_EDGE / longest))
      const viewport = pdfPage.getViewport({ scale })
      const offscreen = document.createElement('canvas')
      offscreen.width = Math.ceil(viewport.width)
      offscreen.height = Math.ceil(viewport.height)
      const ctx = offscreen.getContext('2d')
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, offscreen.width, offscreen.height)
      await pdfPage.render({ canvas: offscreen, canvasContext: ctx, viewport }).promise
      pdfPage.cleanup()
      if (closed) return
      page = targetPage
      sourceDrawable = offscreen
      sourceWidth = offscreen.width
      sourceHeight = offscreen.height
      if (!keepRect) {
        rect = { x: 0, y: 0, w: 1, h: 1 }
        rotate = 0
      }
      pageLabel.textContent = `Page ${page} of ${totalPages}`
      renderStage()
      setStatus('')
    } catch (error) {
      if (!closed) setStatus(error.message || 'Could not render this PDF page.', { error: true })
    } finally {
      if (!closed) setBusy(false)
    }
  }

  prevPageBtn.addEventListener('click', () => {
    if (page > 1 && !busy) void renderPdfPage(page - 1)
  })
  nextPageBtn.addEventListener('click', () => {
    if (page < totalPages && !busy) void renderPdfPage(page + 1)
  })

  async function produceCropPayload() {
    const cleanRect = clampCropRect(rect)
    const meta = {
      parentId: item.id,
      ...(isPdf ? { page } : {}),
      rect: cleanRect,
      ...(rotate ? { rotate } : {}),
      captureKind: isPdf ? 'pdf-region' : (isSvg ? 'plot' : 'photo-region'),
      editable: false,
      ...(item.name ? { sourceLabel: String(item.name).slice(0, 160) } : {}),
    }

    if (isSvg && originalSvgText) {
      const croppedSvg = cropSvgMarkup(originalSvgText, { rect: cleanRect, rotate })
      return {
        kind: 'plot',
        data: `data:image/svg+xml;base64,${utf8ToBase64(croppedSvg)}`,
        meta,
      }
    }

    const geom = computeCropOutputGeometry({
      sourceWidth,
      sourceHeight,
      rect: cleanRect,
      rotate,
      maxEdge: DEFAULT_CROP_MAX_EDGE,
    })

    // First draw full rotated source, then extract the cropped region cleanly.
    const rotatedCanvas = document.createElement('canvas')
    rotatedCanvas.width = geom.rotatedWidth
    rotatedCanvas.height = geom.rotatedHeight
    const rotCtx = rotatedCanvas.getContext('2d')
    const outputMime = chooseCropOutputMime({ sourceKind: item.kind, sourceMime: item.mimeType })
    if (outputMime === 'image/jpeg') {
      rotCtx.fillStyle = '#ffffff'
      rotCtx.fillRect(0, 0, rotatedCanvas.width, rotatedCanvas.height)
    }
    drawRotatedSource(rotCtx, sourceDrawable, sourceWidth, sourceHeight, geom.rotate)

    const outCanvas = document.createElement('canvas')
    outCanvas.width = geom.outWidth
    outCanvas.height = geom.outHeight
    const outCtx = outCanvas.getContext('2d')
    if (outputMime === 'image/jpeg') {
      outCtx.fillStyle = '#ffffff'
      outCtx.fillRect(0, 0, outCanvas.width, outCanvas.height)
    }
    outCtx.imageSmoothingEnabled = true
    outCtx.imageSmoothingQuality = 'high'
    outCtx.drawImage(rotatedCanvas, geom.sx, geom.sy, geom.sw, geom.sh, 0, 0, geom.outWidth, geom.outHeight)
    const data = outputMime === 'image/jpeg'
      ? outCanvas.toDataURL('image/jpeg', 0.90)
      : outCanvas.toDataURL('image/png')

    rotatedCanvas.width = rotatedCanvas.height = 0
    outCanvas.width = outCanvas.height = 0

    return {
      kind: item.kind === 'plot' ? 'plot' : 'photo',
      data,
      meta,
    }
  }

  async function commitSave({ insert = false, copyReference = false } = {}) {
    if (busy || !sourceDrawable) return
    setBusy(true)
    setStatus(insert ? 'Saving & inserting crop…' : copyReference ? 'Saving & copying reference…' : 'Saving crop…')
    try {
      const payload = await produceCropPayload()
      await onSave(payload, { insert, copyReference })
      close()
    } catch (error) {
      if (!closed) {
        setStatus(error.message || 'Could not save the crop.', { error: true })
        setBusy(false)
      }
    }
  }

  saveBtn.addEventListener('click', () => void commitSave({ insert: false, copyReference: false }))
  saveCopyBtn.addEventListener('click', () => void commitSave({ insert: false, copyReference: true }))
  saveInsertBtn.addEventListener('click', () => void commitSave({ insert: true, copyReference: false }))

  const resizeObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => { if (!closed && sourceDrawable) renderStage() })
    : null
  resizeObserver?.observe(stage)

  function onKeyDown(event) {
    if (event.key === 'Escape' && !busy) {
      event.preventDefault()
      close()
    }
  }
  hostDoc.addEventListener('keydown', onKeyDown)

  function close() {
    if (closed) return
    closed = true
    hostDoc.removeEventListener('keydown', onKeyDown)
    resizeObserver?.disconnect()
    backdrop.remove()
    if (pdfLoading) {
      void pdfLoading.destroy?.().catch(() => {})
      pdfLoading = null
    }
    pdfDoc = null
    returnFocusTo?.focus?.({ preventScroll: true })
  }

  closeBtn.addEventListener('click', () => { if (!busy) close() })
  cancelBtn.addEventListener('click', () => { if (!busy) close() })

  // Load source media
  void (async () => {
    setBusy(true)
    try {
      if (isPdf) {
        setStatus('Loading PDF…')
        const [{ mod, base }, response] = await Promise.all([
          loadPdfjs(pdfjsBase),
          fetch(item.url, { credentials: 'same-origin' }),
        ])
        if (!response.ok) throw new Error(`Could not load PDF (${response.status}).`)
        const bytes = new Uint8Array(await response.arrayBuffer())
        const loading = mod.getDocument({
          data: bytes,
          isOffscreenCanvasSupported: false,
          cMapUrl: `${base}cmaps/`,
          cMapPacked: true,
          standardFontDataUrl: `${base}standard_fonts/`,
          wasmUrl: `${base}wasm/`,
        })
        pdfLoading = loading
        pdfDoc = await loading.promise
        if (closed) {
          void loading.destroy?.().catch(() => {})
          pdfLoading = null
          pdfDoc = null
          return
        }
        totalPages = Math.max(1, pdfDoc.numPages || 1)
        const startPage = Math.min(Math.max(1, page), totalPages)
        await renderPdfPage(startPage, { keepRect: true })
        cropBox.focus({ preventScroll: true })
      } else {
        setStatus('Loading image…')
        if (isSvg) {
          const response = await fetch(item.url, { credentials: 'same-origin' })
          if (!response.ok) throw new Error(`Could not load SVG (${response.status}).`)
          originalSvgText = await response.text()
          const img = await loadHtmlImage(`data:image/svg+xml;base64,${utf8ToBase64(originalSvgText)}`)
          if (closed) return
          sourceDrawable = img
          sourceWidth = img.naturalWidth || 504
          sourceHeight = img.naturalHeight || 360
        } else {
          const img = await loadHtmlImage(item.url)
          if (closed) return
          sourceDrawable = img
          sourceWidth = img.naturalWidth || img.width
          sourceHeight = img.naturalHeight || img.height
        }
        renderStage()
        setStatus('')
        setBusy(false)
        cropBox.focus({ preventScroll: true })
      }
    } catch (error) {
      if (!closed) {
        setStatus(error.message || 'Could not open item for cropping.', { error: true })
        setBusy(false)
      }
    }
  })()

  return { close }
}
