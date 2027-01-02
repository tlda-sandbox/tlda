// A photo at full size over the page: pinch, scroll or double tap to look
// closer, drag to move about. It shows the saved photo and changes nothing.

import { element, iconButton } from './icons.mjs'

const CLOSEST = 8
const between = (low, value, high) => Math.max(low, Math.min(high, value))

export function openPhotoView({ host, src, alt = '', onEdit = null, onClose = null }) {
  const doc = host.ownerDocument
  const win = doc.defaultView
  const image = element('img', { doc, src, alt, draggable: false })
  const stage = element('div', { doc, className: 'nb-photo-stage' }, image)
  const close = () => {
    if (!view.isConnected) return
    view.remove()
    win.removeEventListener('keydown', onKey, true)
    onClose?.()
  }
  const shut = iconButton('close', 'Close photo', close, { doc })
  const tools = element('div', { doc, className: 'nb-photo-tools' },
    onEdit && iconButton('code', 'Edit this photo’s line', () => { close(); onEdit() }, { doc }), shut)
  const view = element('div', { doc, className: 'nb-photo-view nb-ui', role: 'dialog', 'aria-modal': 'true', 'aria-label': alt || 'Photo' }, stage, tools)

  let scale = 1
  let x = 0
  let y = 0
  // Grow about a point, and never let the photo be dragged off the screen.
  function move(next, at, by = { x: 0, y: 0 }) {
    const box = stage.getBoundingClientRect()
    const centre = { x: at.x - box.left - box.width / 2, y: at.y - box.top - box.height / 2 }
    const to = between(1, next, CLOSEST)
    x = centre.x - (centre.x - x) * to / scale + by.x
    y = centre.y - (centre.y - y) * to / scale + by.y
    scale = to
    const spare = (size, room) => Math.max(0, (size * scale - room) / 2)
    x = between(-spare(image.offsetWidth, box.width), x, spare(image.offsetWidth, box.width))
    y = between(-spare(image.offsetHeight, box.height), y, spare(image.offsetHeight, box.height))
    image.style.transform = `translate(${x}px, ${y}px) scale(${scale})`
  }

  const fingers = new Map()
  const middle = () => {
    const [a, b = a] = fingers.values()
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, apart: Math.hypot(a.x - b.x, a.y - b.y) }
  }
  let moved = false
  let tapped = null
  stage.addEventListener('pointerdown', event => {
    stage.setPointerCapture(event.pointerId)
    if (!fingers.size) moved = false
    fingers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (fingers.size > 1) moved = true
  })
  stage.addEventListener('pointermove', event => {
    const from = fingers.get(event.pointerId)
    if (!from) return
    if (!moved && Math.hypot(event.clientX - from.x, event.clientY - from.y) < 6) return
    moved = true
    const before = middle()
    fingers.set(event.pointerId, { x: event.clientX, y: event.clientY })
    const now = middle()
    move(before.apart ? scale * now.apart / before.apart : scale, before, { x: now.x - before.x, y: now.y - before.y })
  })
  const lift = event => {
    if (!fingers.delete(event.pointerId) || fingers.size || moved || event.type !== 'pointerup') return
    const again = tapped && event.timeStamp - tapped.at < 350 && Math.hypot(event.clientX - tapped.x, event.clientY - tapped.y) < 30
    tapped = again ? null : { at: event.timeStamp, x: event.clientX, y: event.clientY }
    if (again) move(scale > 1 ? 1 : 3, { x: event.clientX, y: event.clientY })
  }
  stage.addEventListener('pointerup', lift)
  stage.addEventListener('pointercancel', lift)
  // A tap beside the photo puts it away.
  stage.addEventListener('click', event => {
    const box = image.getBoundingClientRect()
    if (!moved && (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom)) close()
  })
  view.addEventListener('wheel', event => {
    event.preventDefault()
    event.stopPropagation()
    move(scale * Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.002)), { x: event.clientX, y: event.clientY })
  }, { passive: false })
  function onKey(event) {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close() }
    else if (event.key === 'Tab') {
      event.preventDefault()
      const stops = [...tools.children]
      stops[(stops.indexOf(doc.activeElement) + (event.shiftKey ? stops.length - 1 : 1)) % stops.length].focus()
    }
  }
  win.addEventListener('keydown', onKey, true)
  host.append(view)
  shut.focus({ preventScroll: true })
  return { close }
}
