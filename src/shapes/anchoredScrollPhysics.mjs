/**
 * Standalone, framework-agnostic scroll physics for an anchored message list
 * ("sheet of paper behind a fixed window"):
 *
 *   - Things strictly above the window grow/shrink upward (away from the eyes).
 *   - Things strictly below the window grow/shrink downward (away from the eyes).
 *   - Inside a tall row straddling the window's top edge, growth/shrink is
 *     measured against the exact visible sub-block at the window top — even
 *     when net outer row height is unchanged (+80px above / -80px below).
 *   - Only the reader's hand (scroll/touch/momentum) or an explicit tail jump
 *     moves the window.
 *   - Every measurement uses one consistent unscaled CSS-pixel coordinate
 *     system (normalizing `getBoundingClientRect()` under CSS transform zoom).
 *
 * Zero app-specific imports so this module can be reused in any standalone
 * read-quiet anchored list component.
 */

export const DEFAULT_INPUT_ATTRIBUTION_MS = 500
export const DEFAULT_MOMENTUM_CONTINUATION_MS = 180

export const DEFAULT_SUBBLOCK_CONFIG = Object.freeze({
  topContainerSelectors: Object.freeze(['.activity-detail-inner', '.tool-pretty-thread']),
  nestedContainerRules: Object.freeze([
    Object.freeze({ hostClass: 'tool-run-card', childSelector: '.tool-run-body', tag: 'tool-run-body' }),
    Object.freeze({ hostClass: 'semantic-operation-body', childSelector: '.tool-pretty-thread', tag: 'tool-pretty-thread' }),
    Object.freeze({ hostClass: 'semantic-chat-operation', childSelector: '.tool-pretty-thread', tag: 'tool-pretty-thread' }),
    Object.freeze({ hostClass: 'pretty-more-rows', childSelector: null, tag: 'pretty-more-rows' }),
  ]),
  ownerLineContainerTag: 'tool-run-body',
  ownerLineClass: 'tool-line',
})

/**
 * Detect the CSS-to-viewport transform scale factor (`viewportPx / cssPx`) for
 * an element inside a potentially zoomed ancestor transform. Returns `null`
 * when layout box dimensions are unavailable (e.g. unmocked jsdom elements).
 */
export function detectCssScale(el) {
  if (!el || typeof el.getBoundingClientRect !== 'function') return null
  const offsetH = el.offsetHeight
  if (Number.isFinite(offsetH) && offsetH > 0) {
    const rectH = el.getBoundingClientRect().height
    if (Number.isFinite(rectH) && rectH > 0) return rectH / offsetH
  }
  const offsetW = el.offsetWidth
  if (Number.isFinite(offsetW) && offsetW > 0) {
    const rectW = el.getBoundingClientRect().width
    if (Number.isFinite(rectW) && rectW > 0) return rectW / offsetW
  }
  return null
}

export function measureCssScale(el) {
  return detectCssScale(el) ?? 1
}

/**
 * Convert an already-measured row `DOMRect` height into unscaled CSS pixels
 * without forcing an additional `getBoundingClientRect()` call on the row.
 */
export function cssHeightFromRowRect(row, rowRect, scrollerScale) {
  const rectH = rowRect?.height
  if (!Number.isFinite(rectH) || rectH <= 0) return 0
  if (Number.isFinite(scrollerScale) && scrollerScale > 0) {
    return rectH / scrollerScale
  }
  const offsetW = row?.offsetWidth
  if (Number.isFinite(offsetW) && offsetW > 0 && Number.isFinite(rowRect.width) && rowRect.width > 0) {
    return rectH / (rowRect.width / offsetW)
  }
  const offsetH = row?.offsetHeight
  if (Number.isFinite(offsetH) && offsetH > 0 && Math.abs(rectH - offsetH) > 1) {
    return offsetH
  }
  return rectH
}

/**
 * The 3-case row-height compensation law ("sheet of paper behind a fixed window"):
 *   1. Row strictly above viewport top (`rowTop + previousHeight <= modelTop + eps`):
 *      grows/shrinks upward -> shift `modelTop` by full `nextHeight - previousHeight`.
 *   2. Row starts at or below viewport top (`rowTop >= modelTop - eps`):
 *      grows/shrinks downward -> shift `modelTop` by 0.
 *   3. Single straddling row (`rowTop < modelTop - eps < rowTop + previousHeight`):
 *      shift `modelTop` by ONLY `straddleDelta`, the exact CSS-px amount the
 *      visible sub-block at the viewport top moved inside the row — evaluated
 *      independently of net outer height so zero-net-height internal shifts
 *      (+80px above / -80px below) still hold the painted content completely still.
 */
export function classifyRowHeightDelta({
  rowTop,
  previousHeight,
  nextHeight,
  modelTop,
  pressed = false,
  straddleDelta = 0,
  eps = 0.5,
}) {
  if (pressed) return 0
  const delta = nextHeight - previousHeight
  const rowBottom = rowTop + previousHeight
  if (rowBottom <= modelTop + eps) {
    return Number.isFinite(delta) && Math.abs(delta) > eps ? delta : 0
  }
  if (rowTop >= modelTop - eps) return 0
  return Number.isFinite(straddleDelta) && Math.abs(straddleDelta) > eps ? straddleDelta : 0
}

/**
 * Determine whether a native scroll event belongs to the reader's hand rather
 * than a browser layout clamp. Tracks touch-held independently of pointer-held
 * (iOS fires `pointercancel` as soon as native touch scrolling begins) and
 * keeps continuous momentum glides attributed across frames.
 *
 * @param {object} params
 * @param {number} params.now
 * @param {boolean} [params.pointerHeld]
 * @param {boolean} [params.touchHeld]
 * @param {number | null} [params.lastWheelAt]
 * @param {number | null} [params.lastTouchAt]
 * @param {number | null} [params.lastKeyAt]
 * @param {number | null} [params.lastPointerMoveAt]
 * @param {number} [params.lastUserScrollAt]
 * @param {number} [params.inputWindowMs]
 * @param {number} [params.momentumWindowMs]
 */
export function isScrollInputAttributed({
  now,
  pointerHeld = false,
  touchHeld = false,
  lastWheelAt = null,
  lastTouchAt = null,
  lastKeyAt = null,
  lastPointerMoveAt = null,
  lastUserScrollAt = 0,
  inputWindowMs = DEFAULT_INPUT_ATTRIBUTION_MS,
  momentumWindowMs = DEFAULT_MOMENTUM_CONTINUATION_MS,
}) {
  const recent = (at) => typeof at === 'number' && Number.isFinite(at) && now - at < inputWindowMs
  const fromMomentum = typeof lastUserScrollAt === 'number' && lastUserScrollAt > 0 && now - lastUserScrollAt < momentumWindowMs
  return pointerHeld === true
    || touchHeld === true
    || recent(lastWheelAt)
    || recent(lastTouchAt)
    || recent(lastKeyAt)
    || recent(lastPointerMoveAt)
    || fromMomentum
}

/**
 * Clamp a gesture's target modelTop without jumping when `previousTop` sits
 * above a shrunk `tailTop` (e.g. after off-tail content below the reader shrank).
 * Upward gestures clamp only at 0; downward gestures clamp at `tailTop`.
 */
export function clampScrollGestureTop({ previousTop, delta, tailTop, gestureUp }) {
  const raw = previousTop + delta
  if (gestureUp) return Math.max(0, raw)
  return Math.max(0, Math.min(raw, tailTop))
}

/**
 * Decide whether an off-tail viewport resize (e.g. composer or mobile URL bar
 * resize) is allowed to clamp `modelTop` down to `nextTailTop`.
 * Never clamp against an estimated total when the real tail row is unmounted,
 * and never clamp while the reader's finger or momentum owns the scroller.
 */
export function shouldClampOffTailViewportResize({ nextTailTop, tailRendered, inputActive }) {
  if (nextTailTop <= 0) return true
  return tailRendered === true && inputActive !== true
}

function escapeAttrValue(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function directSubBlockIdentity(el) {
  const ds = el?.dataset
  if (!ds) return null
  if (ds.toolId) return { kind: 'tool', attr: 'data-tool-id', value: ds.toolId, id: `tool:${ds.toolId}` }
  if (ds.semanticKey) return { kind: 'sem', attr: 'data-semantic-key', value: ds.semanticKey, id: `sem:${ds.semanticKey}` }
  if (ds.blockId) return { kind: 'blk', attr: 'data-block-id', value: ds.blockId, id: `blk:${ds.blockId}` }
  if (ds.foldId) return { kind: 'fold', attr: 'data-fold-id', value: ds.foldId, id: `fold:${ds.foldId}` }
  if (ds.cardId) return { kind: 'card', attr: 'data-card-id', value: ds.cardId, id: `card:${ds.cardId}` }
  if (ds.line) return { kind: 'line', attr: 'data-line', value: ds.line, id: `line:${ds.line}` }
  return null
}

function subBlockIdentityForChild(el, children, index, containerTag, config) {
  const direct = directSubBlockIdentity(el)
  if (direct) return direct
  if (containerTag === config.ownerLineContainerTag && config.ownerLineClass) {
    let offset = 0
    for (let i = index - 1; i >= 0; i--) {
      offset++
      const prev = children[i]
      if (prev.classList?.contains(config.ownerLineClass)) {
        const owner = directSubBlockIdentity(prev)
        if (owner) {
          return {
            kind: 'after',
            ownerAttr: owner.attr,
            ownerValue: owner.value,
            siblingOffset: offset,
            id: `after:${owner.id}:${offset}`,
          }
        }
        break
      }
    }
  }
  return { kind: 'pos', containerTag, index, id: `pos:${containerTag}:${index}` }
}

function topLevelSubBlockContainer(row, config = DEFAULT_SUBBLOCK_CONFIG) {
  for (const selector of config.topContainerSelectors) {
    const el = row.querySelector?.(selector)
    if (el && el.children.length > 0) {
      return { el, tag: selector.replace(/^\./, '') }
    }
  }
  const first = row.firstElementChild
  if (first && first.children.length > 1) {
    return { el: first, tag: 'row-body' }
  }
  if (row.children.length > 1) {
    return { el: row, tag: 'row' }
  }
  return null
}

function nestedSubBlockContainer(block, config = DEFAULT_SUBBLOCK_CONFIG) {
  if (!block || typeof block.querySelector !== 'function') return null
  for (const rule of config.nestedContainerRules) {
    if (!block.classList?.contains(rule.hostClass)) continue
    const target = rule.childSelector
      ? (block.querySelector(`:scope > ${rule.childSelector}`) ?? block.querySelector(rule.childSelector))
      : block
    if (target && target.children.length > 0) return { el: target, tag: rule.tag }
  }
  return null
}

// An ordinary message is plain rendered markdown: its blocks carry no
// identifiers. These tags stack vertically, so they can be searched by position.
const MESSAGE_BLOCK_TAGS = new Set(['P', 'DIV', 'UL', 'OL', 'LI', 'DL', 'DT', 'DD', 'PRE', 'BLOCKQUOTE', 'TABLE', 'THEAD',
  'TBODY', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'FIGURE', 'IMG', 'HR', 'DETAILS', 'SECTION'])

function messageBlocksIn(el) {
  return el.tagName === 'TR' || el.tagName === 'PRE' ? [] : Array.from(el.children).filter(child => MESSAGE_BLOCK_TAGS.has(child.tagName))
}

/**
 * Pure DOM structure check (zero layout reads) for whether a row has
 * sub-blocks worth tracking across a straddle.
 */
export function rowHasTrackableSubBlocks(row, config = DEFAULT_SUBBLOCK_CONFIG) {
  return topLevelSubBlockContainer(row, config) !== null || !!row.querySelector?.('p, li, pre, tr, h1, h2, h3, h4, h5, h6, img')
}

/**
 * The smallest block of an ordinary message at `offsetInRow`, then the next
 * two below it. Each entry keeps the element itself. A late resize leaves it
 * in place, and a redraw leaves it detached with its text still readable, so
 * nothing but positions is read here, on the scroll path.
 */
function captureMessageBlocks(row, offsetInRow, scale) {
  const rowRect = row.getBoundingClientRect()
  if (!Number.isFinite(rowRect.height) || rowRect.height <= 0) return null
  const levels = []
  for (let el = row, depth = 0; depth < 10; depth++) {
    const blocks = messageBlocksIn(el)
    const hit = findCoveringChildIndex(blocks, rowRect.top, offsetInRow, scale)
    if (!hit) break
    levels.push({ blocks, hit })
    el = blocks[hit.index]
  }
  if (levels.length === 0) return null
  const entryFor = (el, box) => ({ kind: 'message', el, topInRow: box.top, bottomInRow: box.bottom })
  const deepest = levels[levels.length - 1]
  const entries = [entryFor(deepest.blocks[deepest.hit.index], deepest.hit.box)]
  for (let d = levels.length - 1; d >= 0 && entries.length < 3; d--) {
    const { blocks, hit } = levels[d]
    for (let i = hit.index + 1; i < blocks.length && entries.length < 3; i++) {
      const box = measureChildBoxInRow(blocks[i], rowRect.top, scale)
      if (box.height > 0.5) entries.push(entryFor(blocks[i], box))
    }
  }
  return entries
}

// The same block after a redraw: same kind, same content, and only one of it.
function locateMessageBlock(row, { el }) {
  if (row.contains(el)) return el
  const text = el.textContent
  const same = Array.from(row.querySelectorAll(el.tagName)).filter(candidate => (text
    ? candidate.textContent === text
    : el.tagName === 'IMG' && candidate.getAttribute('src') === el.getAttribute('src')))
  return same.length === 1 ? same[0] : null
}

function measureChildBoxInRow(child, rowRectTop, scale) {
  const rect = child.getBoundingClientRect()
  const height = rect.height / scale
  return {
    top: (rect.top - rowRectTop) / scale,
    bottom: (rect.bottom - rowRectTop) / scale,
    height,
  }
}

/**
 * Binary-search visible children in vertical flow to locate the child covering
 * `offsetInRow` (or the first visible child whose bottom exceeds `offsetInRow`).
 * Skips zero-height / `display:none` siblings cleanly.
 */
function findCoveringChildIndex(children, rowRectTop, offsetInRow, scale) {
  const n = children.length
  if (n === 0) return null
  const cache = new Map()
  const boxOf = (i) => {
    let b = cache.get(i)
    if (!b) {
      b = measureChildBoxInRow(children[i], rowRectTop, scale)
      cache.set(i, b)
    }
    return b
  }
  const nearestVisible = (mid, lo, hi) => {
    if (boxOf(mid).height > 0.5) return mid
    for (let d = 1; mid - d >= lo || mid + d <= hi; d++) {
      if (mid + d <= hi && boxOf(mid + d).height > 0.5) return mid + d
      if (mid - d >= lo && boxOf(mid - d).height > 0.5) return mid - d
    }
    return -1
  }
  let lo = 0
  let hi = n - 1
  let candidate = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const vis = nearestVisible(mid, lo, hi)
    if (vis < 0) break
    const box = boxOf(vis)
    if (box.bottom <= offsetInRow + 0.5) {
      lo = vis + 1
    } else if (box.top > offsetInRow + 0.5) {
      candidate = vis
      hi = vis - 1
    } else {
      return { index: vis, box }
    }
  }
  if (candidate >= 0) return { index: candidate, box: boxOf(candidate) }
  for (let i = n - 1; i >= 0; i--) {
    const box = boxOf(i)
    if (box.height > 0.5) return { index: i, box }
  }
  return null
}

/**
 * Capture a lightweight ordered chain of visible sub-block anchors at
 * `offsetInRow = modelTop - rowTop` inside the single straddling row.
 * Returns `null` if the row has no measurable visible sub-blocks.
 */
export function captureStraddleSubBlockAnchor(row, offsetInRow, scale = 1, config = DEFAULT_SUBBLOCK_CONFIG) {
  if (!row || !Number.isFinite(offsetInRow) || offsetInRow <= 0) return null
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1
  const topContainer = topLevelSubBlockContainer(row, config)
  if (!topContainer) return captureMessageBlocks(row, offsetInRow, safeScale)
  const rowRect = row.getBoundingClientRect()
  if (!Number.isFinite(rowRect.height) || rowRect.height <= 0) return null

  const entries = []
  const seen = new Set()
  const pushEntry = (el, children, index, containerTag, box) => {
    const ident = subBlockIdentityForChild(el, children, index, containerTag, config)
    if (!ident || seen.has(ident.id)) return
    seen.add(ident.id)
    entries.push({ ...ident, topInRow: box.top, bottomInRow: box.bottom })
  }

  const chain = []
  let container = topContainer
  for (let depth = 0; depth < 3 && container; depth++) {
    const children = container.el.children
    const hit = findCoveringChildIndex(children, rowRect.top, offsetInRow, safeScale)
    if (!hit) break
    chain.push({ container, children, hit })
    const next = nestedSubBlockContainer(children[hit.index], config)
    if (!next) break
    container = next
  }
  if (chain.length === 0) return null

  const deepest = chain[chain.length - 1]
  pushEntry(deepest.children[deepest.hit.index], deepest.children, deepest.hit.index, deepest.container.tag, deepest.hit.box)
  let addedSiblings = 0
  for (let i = deepest.hit.index + 1; i < deepest.children.length && addedSiblings < 2; i++) {
    const sib = deepest.children[i]
    const box = measureChildBoxInRow(sib, rowRect.top, safeScale)
    if (box.height > 0.5) {
      pushEntry(sib, deepest.children, i, deepest.container.tag, box)
      addedSiblings++
    }
  }
  for (let d = chain.length - 2; d >= 0; d--) {
    const level = chain[d]
    pushEntry(level.children[level.hit.index], level.children, level.hit.index, level.container.tag, level.hit.box)
  }
  return entries.length > 0 ? entries : null
}

function isPassage(entry) {
  return entry?.attr === 'data-block-id' || entry?.attr === 'data-tool-id'
}

function attributeSelector(entry) {
  return `[${entry.attr}="${escapeAttrValue(entry.value)}"]`
}

function uniqueTopLevel(matches) {
  if (matches.length !== 1) return null
  // A result can quote an activity after the original has left the slice.
  const match = matches[0]
  return match.closest('.pretty-thread-activity, .tool-pretty-thread, .semantic-operation-body:not(.task-call-operation), .tool-pretty-result:not(.tool-line)') ? null : match
}

// One slice query. A node may carry both identifiers, so count each
// independently and distinguish absence from an ambiguous or quoted match.
function passageMatches(slice, entries) {
  const nodes = Array.from(slice.querySelectorAll(entries.map(attributeSelector).join(',')))
  return entries.map(entry => {
    const matches = entries.length === 1 ? nodes : nodes.filter(node => node.getAttribute(entry.attr) === entry.value)
    return { entry, count: matches.length, element: uniqueTopLevel(matches) }
  })
}

// Only consider the visible boxes already measured at the viewport edge.
export function captureVisiblePassages(slice, row, entries, offsetInRow, viewportHeight) {
  if (!slice || !entries || !(viewportHeight > 0)) return null
  const visible = entries.filter(entry => isPassage(entry)
    && entry.bottomInRow > offsetInRow && entry.topInRow < offsetInRow + viewportHeight)
  if (!visible.length) return null
  const [first, second] = passageMatches(slice, visible.slice(0, 2))
  if (!row.contains(first.element)) return null
  if (second && row.contains(second.element)
    && !first.element.contains(second.element) && !second.element.contains(first.element)) {
    return [first.entry, second.entry]
  }
  return [first.entry]
}

export function resolveRekeyedPassage(slice, entries) {
  if (!slice || !entries.length) return null
  const [first, second] = passageMatches(slice, entries)
  const match = first.count === 0 ? second : first
  return match?.element ? match : null
}

function locateSubBlockElement(row, entry) {
  if (!row || !entry) return null
  if (entry.kind === 'message') return locateMessageBlock(row, entry)
  if (entry.attr && entry.value != null) {
    const selector = attributeSelector(entry)
    return entry.held ? uniqueTopLevel(row.querySelectorAll(selector)) : row.querySelector(selector)
  }
  if (entry.kind === 'after' && entry.ownerAttr && entry.ownerValue != null) {
    const owner = row.querySelector(`[${entry.ownerAttr}="${escapeAttrValue(entry.ownerValue)}"]`)
    if (!owner) return null
    let cur = owner
    for (let i = 0; i < entry.siblingOffset && cur; i++) cur = cur.nextElementSibling
    return cur
  }
  if (entry.kind === 'pos') {
    let containerEl = null
    if (entry.containerTag === 'row-body') containerEl = row.firstElementChild
    else if (entry.containerTag === 'row') containerEl = row
    else containerEl = row.querySelector(`.${entry.containerTag}`)
    return containerEl?.children?.[entry.index] ?? null
  }
  return null
}

/**
 * Given a previously captured straddle anchor list and the row's current DOM
 * (after mutation/resize), return the displacement in CSS pixels or null if
 * no anchored sub-block survived. Across a rekey the passage must be unique
 * within the slice. Carry that match forward at its newly measured position.
 *
 * @param {Element | null} row
 * @param {Array<any> | null} entries
 * @param {number} [scale]
 * @param {DOMRect | null} [preReadRowRect]
 * @param {{entry: any, element: Element} | null} [rekeyedPassage] Unique match already located in the slice.
 */
export function resolveStraddleSubBlock(row, entries, scale = 1, preReadRowRect = null, rekeyedPassage = null) {
  if (!row || !Array.isArray(entries) || entries.length === 0) return null
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1
  const rowRect = preReadRowRect ?? row.getBoundingClientRect()
  if (!Number.isFinite(rowRect.height) || rowRect.height <= 0) return null
  for (const entry of rekeyedPassage ? [rekeyedPassage.entry] : entries) {
    const hold = !!rekeyedPassage || entry.held
    const el = rekeyedPassage?.element ?? locateSubBlockElement(row, entry)
    if (!el || (rekeyedPassage && !row.contains(el))) continue
    const rect = el.getBoundingClientRect()
    if (!Number.isFinite(rect.height) || rect.height <= 0.5) continue
    const newTopInRow = (rect.top - rowRect.top) / safeScale
    if (Number.isFinite(newTopInRow)) return {
      delta: newTopInRow - entry.topInRow,
      passage: hold ? {
        ...entry, held: true, topInRow: newTopInRow, bottomInRow: (rect.bottom - rowRect.top) / safeScale,
      } : null,
    }
  }
  return null
}
