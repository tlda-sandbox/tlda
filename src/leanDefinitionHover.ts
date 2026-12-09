/**
 * The card a Paper ⇄ Lean section shows for a project identifier on hover.
 *
 * The section marks each identifier that names one of the project's own
 * declarations `data-lean-def="<qualified name>"` and carries that
 * declaration's card as `<template data-lean-def-card="...">`
 * (server/lib/paper-lean.mjs). The card is drawn in the app's own document,
 * fixed over the canvas, so a section's frame never clips it and nothing in
 * the section moves when it opens. Clicking the identifier itself is the
 * section's ordinary link (paperLeanJump.ts): to the column's item, or to the
 * declaration's entry in the column's Lean definitions.
 */

const SHOW_DELAY_MS = 220
const HIDE_DELAY_MS = 180
const GAP = 6
const MARGIN = 8

const CARD_STYLE: Record<string, string> = {
  position: 'fixed',
  'z-index': '10050',
  'box-sizing': 'border-box',
  'max-width': 'min(560px, calc(100vw - 16px))',
  'max-height': '46vh',
  overflow: 'auto',
  padding: '10px 12px',
  'border-radius': '6px',
  border: '1px solid rgba(100,116,139,0.28)',
  background: '#ffffff',
  color: '#24292f',
  'box-shadow': '0 6px 24px rgba(15,23,42,0.16)',
  font: '13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  visibility: 'hidden',
}

/** Where an element inside a frame is drawn in the app's own viewport. */
export function frameRectOnScreen(frame: HTMLIFrameElement, local: { left: number; top: number; width: number; height: number }) {
  const outer = frame.getBoundingClientRect()
  const scale = frame.offsetWidth ? outer.width / frame.offsetWidth : 1
  const left = outer.left + local.left * scale
  const top = outer.top + local.top * scale
  return { left, top, width: local.width * scale, height: local.height * scale, bottom: top + local.height * scale }
}

/** The card's top-left: below the identifier, or above it when only that
 *  fits, and kept inside the viewport. */
export function placeCard(anchor: { left: number; top: number; bottom: number }, card: { width: number; height: number }, viewport: { width: number; height: number }) {
  const below = anchor.bottom + GAP
  const above = anchor.top - GAP - card.height
  const top = below + card.height <= viewport.height - MARGIN || above < MARGIN ? below : above
  const left = Math.max(MARGIN, Math.min(anchor.left, viewport.width - MARGIN - card.width))
  return { left, top: Math.max(MARGIN, top) }
}

export function attachLeanDefinitionHover(
  doc: Document,
  frame: HTMLIFrameElement,
  wireCard: (card: HTMLElement) => () => void,
): () => void {
  const host = frame.ownerDocument
  const view = host.defaultView
  if (!view || !doc.querySelector('[data-lean-def]')) return () => {}
  let card: HTMLDivElement | null = null
  let unwire: (() => void) | undefined
  let shown: HTMLElement | null = null
  // An identifier just pressed (its link followed) shows no card again until
  // the pointer leaves it.
  let pressed: HTMLElement | null = null
  let showTimer: number | undefined
  let hideTimer: number | undefined

  const clearTimers = () => {
    view.clearTimeout(showTimer)
    view.clearTimeout(hideTimer)
    showTimer = hideTimer = undefined
  }
  const hide = () => {
    clearTimers()
    shown = null
    if (card) card.style.display = 'none'
  }
  const ensureCard = () => {
    if (card) return card
    card = host.createElement('div')
    card.className = 'lean-def-card'
    card.setAttribute('role', 'tooltip')
    for (const [property, value] of Object.entries(CARD_STYLE)) card.style.setProperty(property, value)
    card.addEventListener('pointerenter', () => { view.clearTimeout(hideTimer); hideTimer = undefined })
    card.addEventListener('pointerleave', () => scheduleHide())
    // A link in the card is followed, and the card has done its job. Capture,
    // and before the links are wired: their handler stops the click.
    card.addEventListener('click', () => view.setTimeout(hide, 0), true)
    host.body.appendChild(card)
    unwire = wireCard(card)
    return card
  }
  const show = (token: HTMLElement) => {
    const name = token.dataset.leanDef
    const template = name ? doc.querySelector<HTMLTemplateElement>(`template[data-lean-def-card="${CSS.escape(name)}"]`) : null
    if (!template || !token.isConnected) return
    const el = ensureCard()
    el.replaceChildren(host.importNode(template.content, true))
    el.style.display = 'block'
    el.style.visibility = 'hidden'
    el.style.left = '0px'
    el.style.top = '0px'
    const anchor = frameRectOnScreen(frame, token.getBoundingClientRect())
    const box = el.getBoundingClientRect()
    const at = placeCard(anchor, box, { width: view.innerWidth, height: view.innerHeight })
    el.style.left = `${Math.round(at.left)}px`
    el.style.top = `${Math.round(at.top)}px`
    el.style.visibility = 'visible'
    shown = token
  }
  const scheduleHide = () => {
    view.clearTimeout(hideTimer)
    hideTimer = view.setTimeout(hide, HIDE_DELAY_MS)
  }
  const tokenOf = (target: EventTarget | null) =>
    (target as Element | null)?.closest?.<HTMLElement>('[data-lean-def]') ?? null

  const onOver = (event: PointerEvent) => {
    const token = tokenOf(event.target)
    if (!token || token === pressed) return
    view.clearTimeout(hideTimer)
    hideTimer = undefined
    if (token === shown) return
    view.clearTimeout(showTimer)
    // Moving from one identifier to the next while a card is open swaps it at once.
    if (shown) show(token)
    else showTimer = view.setTimeout(() => show(token), SHOW_DELAY_MS)
  }
  const onOut = (event: PointerEvent) => {
    const from = tokenOf(event.target)
    if (!from || tokenOf(event.relatedTarget) === from) return
    if (from === pressed) pressed = null
    view.clearTimeout(showTimer)
    showTimer = undefined
    if (shown) scheduleHide()
  }
  const onHostPointerDown = (event: PointerEvent) => {
    if (card && card.contains(event.target as Node)) return
    hide()
  }
  const onHostWheel = (event: WheelEvent) => {
    if (card && card.contains(event.target as Node)) return
    hide()
  }
  const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') hide() }
  const onPress = (event: PointerEvent) => {
    pressed = tokenOf(event.target)
    hide()
  }

  doc.addEventListener('pointerover', onOver)
  doc.addEventListener('pointerout', onOut)
  doc.addEventListener('pointerdown', onPress, true)
  doc.addEventListener('wheel', hide, { capture: true, passive: true })
  doc.addEventListener('keydown', onKey)
  host.addEventListener('pointerdown', onHostPointerDown, true)
  host.addEventListener('wheel', onHostWheel, { capture: true, passive: true })
  host.addEventListener('keydown', onKey)
  return () => {
    clearTimers()
    doc.removeEventListener('pointerover', onOver)
    doc.removeEventListener('pointerout', onOut)
    doc.removeEventListener('pointerdown', onPress, true)
    doc.removeEventListener('wheel', hide, true)
    doc.removeEventListener('keydown', onKey)
    host.removeEventListener('pointerdown', onHostPointerDown, true)
    host.removeEventListener('wheel', onHostWheel, true)
    host.removeEventListener('keydown', onKey)
    unwire?.()
    card?.remove()
    card = null
  }
}
