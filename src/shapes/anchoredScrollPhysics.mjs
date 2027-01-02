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
 * Whether an upward scroll is the browser taking the list back from the bottom
 * while the reader still pushes down. Safari on an iPad does this: within a few
 * milliseconds of a downward wheel at the very end, the list glides up to some
 * earlier position and stays there. Only the hand may leave the bottom, so the
 * last input decides: a wheel up, a key, a finger or a held pointer since that
 * wheel makes the scroll the reader's. The glide outlasts the wheel, so each
 * scroll of it carries the verdict to the next.
 *
 * @param {object} params
 * @param {number} params.now
 * @param {{ at: number, deltaX: number, deltaY: number } | null} [params.wheel]
 * @param {number | null} [params.lastTouchAt]
 * @param {number | null} [params.lastKeyAt]
 * @param {boolean} [params.touchHeld]
 * @param {boolean} [params.pointerHeld]
 * @param {number | null} [params.lastReboundAt]
 * @param {number} params.wheelWindowMs
 * @param {number} [params.continuationMs]
 */
export function isReboundFromBottom({
  now,
  wheel = null,
  lastTouchAt = null,
  lastKeyAt = null,
  touchHeld = false,
  pointerHeld = false,
  lastReboundAt = null,
  wheelWindowMs,
  continuationMs = DEFAULT_MOMENTUM_CONTINUATION_MS,
}) {
  if (!wheel || !(wheel.deltaY > 0) || Math.abs(wheel.deltaX) > wheel.deltaY) return false
  if (touchHeld || pointerHeld) return false
  if ((lastTouchAt ?? 0) > wheel.at || (lastKeyAt ?? 0) > wheel.at) return false
  return now - wheel.at < wheelWindowMs
    || (lastReboundAt !== null && lastReboundAt >= wheel.at && now - lastReboundAt < continuationMs)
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

/**
 * Pure DOM structure check (zero layout reads) for whether a row has a
 * passage worth tracking across a straddle.
 */
export function rowHasTrackableSubBlocks(row, config = DEFAULT_SUBBLOCK_CONFIG) {
  return topLevelSubBlockContainer(row, config) !== null || !!row.querySelector?.('.chat-line')
}

// An ordinary message is running text with some blocks in it, and none of it
// carries an identifier, so its passage is a position in the text. Controls
// that float beside the text or appear on their own are not part of it.
const NOT_MESSAGE_TEXT = 'button, .semantic-operation-expanded-shell, .drag-handle'
// Look a little below the edge too, for when the line at the edge is rewritten.
const SECOND_PASSAGE_BELOW_PX = 200
const PASSAGE_CHARS = 60

function textBox(node, start, end) {
  const range = node.ownerDocument.createRange()
  range.setStart(node, start)
  range.setEnd(node, end)
  return range.getBoundingClientRect?.() ?? null
}

// First of `count` boxes, in reading order, that ends below `edge`. Boxes with
// no height (hidden, or empty) are stepped over.
function firstEndingBelow(count, boxAt, edge) {
  let lo = 0
  let hi = count - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    let at = mid
    let box = boxAt(at)
    while (!(box?.height > 0) && at < hi) box = boxAt(++at)
    if (!(box?.height > 0)) hi = mid - 1
    else if (box.bottom > edge) {
      found = at
      hi = mid - 1
    } else lo = at + 1
  }
  return found
}

// The first character of the line of message text at `edge` (viewport px), or
// of the next line when the edge falls in the space between two blocks.
function messageTextAt(el, edge) {
  const nodes = Array.from(el.childNodes).filter(node => node.nodeType === 3
    ? /\S/.test(node.data) : node.nodeType === 1 && !node.matches(NOT_MESSAGE_TEXT))
  const boxAt = i => nodes[i].nodeType === 3 ? textBox(nodes[i], 0, nodes[i].length) : nodes[i].getBoundingClientRect()
  const first = firstEndingBelow(nodes.length, boxAt, edge)
  for (let i = first; i >= 0 && i < nodes.length; i++) {
    const node = nodes[i]
    if (node.nodeType !== 3) {
      const inside = messageTextAt(node, edge)
      if (inside) return inside
      continue
    }
    // The box of the first n characters only ever reaches further down.
    const offset = firstEndingBelow(node.length, n => textBox(node, 0, n + 1), edge)
    if (offset >= 0) return { node, offset }
  }
  return null
}

function captureMessagePassages(row, offsetInRow, scale) {
  const line = row.querySelector('.chat-line')
  const rowRect = row.getBoundingClientRect()
  if (!line || !(rowRect.height > 0)) return null
  const entries = []
  for (const below of [0, SECOND_PASSAGE_BELOW_PX]) {
    const at = messageTextAt(line, rowRect.top + (offsetInRow + below) * scale + 0.5)
    const box = at && textBox(at.node, at.offset, at.offset + 1)
    if (!(box?.height > 0) || entries.some(entry => entry.node === at.node && entry.offset === at.offset)) continue
    entries.push({ kind: 'message', ...at, line, topInRow: (box.top - rowRect.top) / scale, bottomInRow: (box.bottom - rowRect.top) / scale })
  }
  return entries.length > 0 ? entries : null
}

function textPositionIn(root, index) {
  const walker = root.ownerDocument.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */)
  while (walker.nextNode()) {
    if (index < walker.currentNode.length) return { node: walker.currentNode, offset: index }
    index -= walker.currentNode.length
  }
  return null
}

/**
 * Where the passage is now. A late resize leaves its text in place. A redraw
 * detaches the old line with its text intact: if everything up to the passage,
 * or everything from it on, is unchanged, its place is certain. A short ending
 * such as "Yes." proves nothing. Then, and otherwise, its words must appear
 * exactly once in both. Null rather than a guess.
 */
function messagePassageBox(row, { node, offset, line }) {
  if (row.contains(node)) return offset < node.length ? textBox(node, offset, offset + 1) : null
  const nextLine = row.querySelector('.chat-line')
  if (!nextLine || !line.contains(node)) return null
  // An edit adds its version after the words, so compare only the words.
  const body = line.querySelector('.message-body')
  const nextBody = body?.contains(node) ? nextLine.querySelector('.message-body') : null
  const from = nextBody ? body : line
  const next = nextBody ?? nextLine
  let index = offset
  const walker = from.ownerDocument.createTreeWalker(from, 4 /* NodeFilter.SHOW_TEXT */)
  while (walker.nextNode() && walker.currentNode !== node) index += walker.currentNode.length
  const before = from.textContent
  const after = next.textContent
  const words = before.slice(index, index + PASSAGE_CHARS)
  let at = -1
  if (after.startsWith(before.slice(0, index + words.length))) at = index
  else if (before.length - index >= PASSAGE_CHARS && after.endsWith(before.slice(index))) at = after.length - (before.length - index)
  else if (words.trim().length > 0 && after.indexOf(words) === after.lastIndexOf(words)
    && before.indexOf(words) === before.lastIndexOf(words)) at = after.indexOf(words)
  const found = at < 0 ? null : textPositionIn(next, at)
  return found && textBox(found.node, found.offset, found.offset + 1)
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
  if (!topContainer) return captureMessagePassages(row, offsetInRow, safeScale)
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
    let rect
    if (entry.kind === 'message') rect = messagePassageBox(row, entry)
    else {
      const el = rekeyedPassage?.element ?? locateSubBlockElement(row, entry)
      if (!el || (rekeyedPassage && !row.contains(el))) continue
      rect = el.getBoundingClientRect()
    }
    if (!rect || !Number.isFinite(rect.height) || rect.height <= 0.5) continue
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
