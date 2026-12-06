// Shared floating-collapse controller for chat logs and search results.
//
// Each scroller owns one controller that observes only currently-open folds
// (gated by pure class checks, zero layout reads), reads every visible open
// fold in one rAF pass, and writes all `top` updates together at the end.
// All rect math divides by `measureCssScale(scroller)` so placement stays
// centered in the gutter at any tldraw canvas zoom, and `AnchoredChatList`
// calls `scheduleFloatingCollapseForScroller` whenever `slice.style.transform`
// moves rows without firing a native `scroll` event.
import { measureCssScale } from './anchoredScrollPhysics.mjs'
import { computeFloatingCollapseTop } from './chatViewportAnchor.mjs'

export function foldScroller(host) {
  return host?.closest?.('.fleet-chat-log, .fleet-search-results') || null
}

export function isFoldControlOpen(host, shell) {
  if (shell.classList.contains('thread-shell')) return shell.classList.contains('thread-middle-open')
  const kind = shell.dataset.foldKind || (shell.classList.contains('lc-collapse-shell') ? 'delegate' : '')
  if (kind === 'activity-prose') return !host.classList.contains('collapsed')
  if (kind === 'reasoning') return !host.classList.contains('activity-reasoning-folded')
  if (kind === 'tool-line') return host.classList.contains('tool-line-expanded')
  if (kind === 'delegate') return host.classList.contains('lc-open')
  if (kind === 'build') return host.classList.contains('build-result-expanded')
  if (kind === 'code') return !host.querySelector(':scope > .code-collapsed')
  return true
}

function shellForElement(el) {
  if (!el || typeof el.closest !== 'function') return null
  if (el.classList?.contains('semantic-operation-expanded-shell')) return el
  return el.querySelector?.(':scope > .fold-collapse-shell, :scope > .lc-collapse-shell') || null
}

function hostForShell(shell) {
  if (!shell) return null
  if (shell.classList.contains('thread-shell')) {
    return shell.closest?.('.semantic-operation-body') || shell.parentElement || shell
  }
  return shell.parentElement || shell
}

const floatingControllersByScroller = new WeakMap()
const entryByShell = new WeakMap()
const pendingPlacementControllers = new Set()
let placementFrame = 0

export function flushFloatingCollapsePlacements() {
  placementFrame = 0
  const queued = [...pendingPlacementControllers]
  pendingPlacementControllers.clear()
  const writes = []
  for (const controller of queued) {
    if (controller.active.size === 0 || !controller.scroller.isConnected) continue
    const scale = measureCssScale(controller.scroller)
    const scrollerRect = controller.scroller.getBoundingClientRect()
    for (const entry of [...controller.active]) {
      if (!entry.btn.isConnected || !entry.isOpen()) {
        controller.deactivate(entry)
        continue
      }
      const shellRect = entry.shell.getBoundingClientRect()
      const rawPainted = entry.btn.getBoundingClientRect().height
      const paintedHeight = rawPainted > 0 ? rawPainted : entry.btn.offsetWidth * scale
      const top = computeFloatingCollapseTop({
        scrollerTop: scrollerRect.top,
        scrollerHeight: scrollerRect.height,
        shellTop: shellRect.top,
        shellHeight: shellRect.height,
        paintedHeight,
        buttonOffsetHeight: entry.btn.offsetHeight,
        scale,
      })
      if (top != null && entry.btn.style.top !== top) writes.push([entry.btn, top])
    }
  }
  for (const [btn, top] of writes) btn.style.top = top
}

function cancelPlacementFrameIfIdle() {
  if (pendingPlacementControllers.size === 0 && placementFrame) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(placementFrame)
    placementFrame = 0
  }
}

function queueControllerPlacement(controller) {
  if (controller.active.size === 0) return
  pendingPlacementControllers.add(controller)
  if (!placementFrame) placementFrame = requestAnimationFrame(flushFloatingCollapsePlacements)
}

function detachEntryFromCurrentController(entry) {
  const prev = entry.controller
  if (!prev) return
  prev.deactivate(entry)
  if (prev.entries.get(entry.shell) === entry) prev.entries.delete(entry.shell)
  prev.teardownIfEmpty()
  entry.controller = null
}

function attachEntryToScroller(entry, scroller) {
  if (!scroller) return null
  const controller = getFloatingCollapseController(scroller)
  if (entry.controller && entry.controller !== controller) {
    detachEntryFromCurrentController(entry)
  }
  entry.controller = controller
  controller.entries.set(entry.shell, entry)
  return controller
}

function getFloatingCollapseController(scroller) {
  const existing = floatingControllersByScroller.get(scroller)
  if (existing) return existing
  const controller = {
    scroller,
    entries: new Map(),
    active: new Set(),
    observer: null,
    listening: false,
    clickBound: false,
    schedule: () => queueControllerPlacement(controller),
    onClick: (event) => {
      // Walk up through every enclosing fold/thread inside this scroller so
      // toggling an inner fold also re-places any outer open thread's Collapse
      // control after the card height changes.
      let node = event.target && typeof event.target.closest === 'function' ? event.target : null
      const synced = new Set()
      while (node && node !== scroller) {
        const fold = node.closest('.fold-collapsible, .lifecycle-card, .thread-shell')
        if (!fold || !scroller.contains(fold)) break
        const shell = fold.classList.contains('thread-shell')
          ? fold
          : fold.querySelector(':scope > .fold-collapse-shell, :scope > .lc-collapse-shell')
        if (shell && !synced.has(shell)) {
          synced.add(shell)
          const entry = controller.entries.get(shell)
          if (entry) controller.sync(entry)
        }
        node = fold.parentElement
      }
    },
    deactivate: (entry) => {
      if (!controller.active.delete(entry)) return
      controller.observer?.unobserve(entry.shell)
      if (controller.active.size === 0) {
        controller.observer?.disconnect()
        controller.observer = null
        if (controller.listening) {
          scroller.removeEventListener('scroll', controller.schedule)
          controller.listening = false
        }
        pendingPlacementControllers.delete(controller)
        cancelPlacementFrameIfIdle()
      }
    },
    sync: (entry) => {
      if (entry.btn.isConnected && entry.isOpen()) {
        if (!controller.active.has(entry)) {
          controller.active.add(entry)
          if (!controller.listening) {
            scroller.addEventListener('scroll', controller.schedule, { passive: true })
            controller.listening = true
          }
          if (!controller.observer && typeof ResizeObserver !== 'undefined') {
            controller.observer = new ResizeObserver(controller.schedule)
            controller.observer.observe(scroller)
          }
          controller.observer?.observe(entry.shell)
        }
        queueControllerPlacement(controller)
      } else {
        controller.deactivate(entry)
      }
    },
    teardownIfEmpty: () => {
      if (controller.entries.size > 0) return
      controller.observer?.disconnect()
      controller.observer = null
      if (controller.listening) {
        scroller.removeEventListener('scroll', controller.schedule)
        controller.listening = false
      }
      if (controller.clickBound) {
        scroller.removeEventListener('click', controller.onClick)
        controller.clickBound = false
      }
      pendingPlacementControllers.delete(controller)
      cancelPlacementFrameIfIdle()
      floatingControllersByScroller.delete(scroller)
    },
  }
  scroller.addEventListener('click', controller.onClick, { passive: true })
  controller.clickBound = true
  floatingControllersByScroller.set(scroller, controller)
  return controller
}

export function scheduleFloatingCollapseForScroller(scroller) {
  if (!scroller) return
  const controller = floatingControllersByScroller.get(scroller)
  if (controller) controller.schedule()
}

function syncShell(shell) {
  if (!shell || !shell.isConnected) return
  const scroller = foldScroller(shell)
  if (!scroller) return
  let entry = entryByShell.get(shell)
  if (entry && (!entry.btn.isConnected || !shell.contains(entry.btn))) {
    detachEntryFromCurrentController(entry)
    entryByShell.delete(shell)
    entry = null
  }
  if (!entry) {
    const btn = shell.querySelector(':scope > .semantic-operation-collapse')
    if (!btn) return
    const host = hostForShell(shell)
    entry = {
      host,
      shell,
      btn,
      controller: null,
      isOpen: () => isFoldControlOpen(host, shell),
    }
    entryByShell.set(shell, entry)
  }
  const controller = attachEntryToScroller(entry, scroller)
  if (controller) controller.sync(entry)
}

export function syncFloatingCollapseFor(el) {
  if (!el || typeof el.closest !== 'function') return
  const shell = shellForElement(el)
  if (shell) syncShell(shell)
  // Opening or closing a nested fold changes enclosing thread/fold geometry.
  let ancestor = (shell || el).parentElement
  while (ancestor) {
    const enclosing = ancestor.closest?.('.fold-collapsible, .lifecycle-card, .thread-shell')
    if (!enclosing) break
    const enclosingShell = shellForElement(enclosing)
    if (enclosingShell && enclosingShell !== shell) syncShell(enclosingShell)
    ancestor = enclosing.parentElement
  }
}

// Re-syncs every floating-collapse shell inside `root` (plus `root` itself if
// it is a fold or thread shell). Used when retained cards re-attach via
// `slot.replaceWith(body)`, when an outer activity fold expands to reveal a
// nested open thread, or when a thread middle expands to reveal inner folds.
export function syncFloatingCollapseTree(root) {
  if (!root || typeof root.querySelectorAll !== 'function') return
  syncFloatingCollapseFor(root)
  root.querySelectorAll('.thread-shell, .fold-collapse-shell, .lc-collapse-shell').forEach(shell => {
    syncShell(shell)
  })
}

export function registerFloatingCollapse(host, btn) {
  const shell = btn?.closest?.('.semantic-operation-expanded-shell')
  if (!shell) return () => {}
  const prev = entryByShell.get(shell)
  if (prev) detachEntryFromCurrentController(prev)
  const entry = {
    host,
    shell,
    btn,
    controller: null,
    isOpen: () => isFoldControlOpen(host, shell),
  }
  entryByShell.set(shell, entry)
  const scroller = foldScroller(host) || foldScroller(shell)
  if (scroller) {
    const controller = attachEntryToScroller(entry, scroller)
    controller?.sync(entry)
  }
  return () => {
    detachEntryFromCurrentController(entry)
    if (entryByShell.get(shell) === entry) entryByShell.delete(shell)
  }
}

// Test-only inspection helper so unit tests can verify active/registered state
// without reaching into private WeakMaps.
export function getFloatingCollapseStateForTest(scroller) {
  const controller = floatingControllersByScroller.get(scroller)
  if (!controller) return null
  return {
    entriesCount: controller.entries.size,
    activeCount: controller.active.size,
    listening: controller.listening,
    hasPendingPlacement: pendingPlacementControllers.has(controller),
  }
}
