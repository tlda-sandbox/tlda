// agy's composer, read off a captured pane with ANSI already removed.

// AGY paints this empty-composer hint in SGR 90. The same words in a draft
// lack that styling and must remain visible to the input guard.
const AUTO_MODE_HINT = /^(\x1b\[94m>\x1b\[39m) \x1b\[90mAuto mode: edits & safe commands auto-approved \(shift\+tab to cycle\)\x1b\[39m$/gm

export function stripAgyComposerHint(styledPane) {
  return String(styledPane ?? '').replace(AUTO_MODE_HINT, '$1')
}

// agy's composer is the last `>`-led line plus its wrapped continuation,
// down to the rule beneath it; submitted text scrolls above it as
// `>`-led transcript, so the probe must be read off this region, not the
// whole pane (the muse rule, same reason).
export function agyComposerRegion(paneText) {
  const lines = String(paneText || '').split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!/^>/.test(lines[i])) continue
    const region = [lines[i]]
    for (let j = i + 1; j < lines.length && !/^\s*─{10,}/.test(lines[j]); j++) region.push(lines[j])
    return region.join('\n')
  }
  return null
}

const compact = text => String(text).replace(/\s+/g, '')
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const AGY_QUEUED_INBOX_RE = /^\s*▸\s+.*Check your inbox\s*\(\s*\)/i

export function agyComposerContent(region) {
  if (region === null || region === undefined) return null
  return String(region).replace(/^> ?/, '')
}

// Whether the composer holds this notice and nothing else. agy wraps a long
// line, so whitespace is not compared; every other character is. A person's
// draft, or a notice with anything added to it, does not match.
export function agyComposerHoldsExactly(region, text) {
  if (region === null || region === undefined || !text) return false
  const held = compact(agyComposerContent(region))
  return held !== '' && held === compact(text)
}

// Whether an agy composer holds one or more known doorbells joined together
// (as agy produces when Escape cancels a turn with multiple queued doorbells)
// and nothing else. Any single character not belonging to those doorbells --
// before, between, or after -- returns null so a person's draft is never
// mistaken for parked notices.
export function agyComposerDoorbellSequence(regionOrText, candidateTexts) {
  if (regionOrText === null || regionOrText === undefined || !Array.isArray(candidateTexts) || !candidateTexts.length) {
    return null
  }
  const held = compact(agyComposerContent(regionOrText))
  if (!held) return null
  // Deduplicate keeping latest occurrence first so newer notices win ties.
  const seen = new Set()
  const items = []
  for (let i = candidateTexts.length - 1; i >= 0; i--) {
    const text = candidateTexts[i]
    if (typeof text !== 'string' || !text) continue
    const key = compact(text)
    if (!key || seen.has(key)) continue
    seen.add(key)
    items.push({ text, key })
  }
  if (!items.length) return null
  const n = held.length
  const dp = Array(n + 1).fill(null)
  dp[0] = []
  for (let i = 0; i < n; i++) {
    if (!dp[i]) continue
    for (const item of items) {
      const end = i + item.key.length
      if (end <= n && !dp[end] && held.startsWith(item.key, i)) {
        dp[end] = [...dp[i], item.text]
      }
    }
  }
  return dp[n]
}

// True when a busy agy pane already shows a queued `Check your inbox()` item
// (`▸ 📬 Check your inbox()...`). Queueing a second doorbell behind an
// already-queued one only stacks duplicate turns (and dumps all of them into
// the composer on Escape).
export function agyHasQueuedInboxDoorbell(paneText) {
  const tail = String(paneText || '').replace(ANSI_RE, '').split('\n').slice(-20)
  return tail.some(line => AGY_QUEUED_INBOX_RE.test(line))
}

// Clear agy's composer, single-line or multi-line.
// Measured live on agy 1.6.4 (2026-12-28): C-u clears a single (including
// visually wrapped) line, but on a multi-line composer (e.g. stacked doorbells
// popped by Escape) C-u only deletes the current line and a second C-u is a
// no-op. Moving to the bottom line (`Down`) and repeating `C-e`, `C-u`,
// `BSpace` empties every line reliably from any cursor position.
export async function clearAgyComposer({
  sendKey,
  readEmpty,
  stacked = false,
  lineCount = 1,
  pollMs = 200,
  singleLinePolls = 6,
} = {}) {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  if (!stacked) {
    try { await sendKey('C-u') } catch { return false }
    for (let i = 0; i < singleLinePolls; i++) {
      await sleep(pollMs)
      const empty = await readEmpty()
      if (empty === true) return true
    }
    return false
  }
  const lines = Math.min(Math.max(Number(lineCount) || 1, 2), 24)
  try {
    for (let i = 0; i < lines; i++) await sendKey('Down')
    for (let round = 0; round < lines + 2; round++) {
      await sendKey('C-e')
      await sendKey('C-u')
      await sendKey('BSpace')
      await sleep(pollMs)
      const empty = await readEmpty()
      if (empty === true) return true
      if (empty === null) return false
    }
  } catch {
    return false
  }
  return (await readEmpty()) === true
}
