/**
 * Pure unified timeline resolver for `tlda-documentary/v1`.
 *
 * Reconciles the four distinct histories from #1171827 on one curated axis:
 *   1. Conversation (curated exchanges at t <= tSec)
 *   2. Saved manuscript/source revision (latest savedAtSec <= tSec)
 *   3. Visible TLDA build / page state (latest visibleAtSec <= tSec) — explicitly
 *      separate from saved source so build/render lag and unknown viewer states
 *      are represented honestly (#12627766)
 *   4. Presentation / camera state (latest tSec <= tSec, honoring explicit unknown)
 *
 * Also handles:
 *   - Curated <-> historical clock display & omitted intervals
 *   - Guided playback pauseBefore gates (for live talks before revealing a pivot)
 *   - Guided anchor capture & exact return after scrubbing or side-path detours
 *   - Deep-link hash/query encoding & decoding (`#m=<cueId>&t=<sec>&side=<id>&pane=<pane>`)
 */

export function clampTime(tSec, durationSec) {
  if (!Number.isFinite(tSec)) return 0
  if (!Number.isFinite(durationSec) || durationSec <= 0) return 0
  return Math.max(0, Math.min(durationSec, tSec))
}

export function formatClock(sec) {
  const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0))
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${m}:${String(r).padStart(2, '0')}`
}

export function activeSegmentAt(manifest, tSec) {
  const segs = manifest.timeline?.segments || []
  if (!segs.length) return null
  const t = clampTime(tSec, manifest.timeline.durationSec)
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]
    const isLast = i === segs.length - 1
    if (t >= seg.curatedStartSec && (t < seg.curatedEndSec || (isLast && t <= seg.curatedEndSec))) {
      return seg
    }
  }
  return segs[segs.length - 1]
}

export function activeCueAt(manifest, tSec) {
  const cues = manifest.cues || []
  if (!cues.length) return null
  const t = clampTime(tSec, manifest.timeline.durationSec)
  let chosen = cues[0]
  for (const cue of cues) {
    if (cue.tSec <= t + 1e-6) chosen = cue
    else break
  }
  return chosen
}

export function latestByTime(list, field, tSec) {
  let chosen = null
  for (const item of list || []) {
    if (item[field] <= tSec + 1e-6) chosen = item
    else break
  }
  return chosen
}

/**
 * Resolve every timeline track at curated time `tSec`.
 */
export function resolveStateAt(manifest, rawTSec) {
  const durationSec = manifest.timeline.durationSec
  const tSec = clampTime(rawTSec, durationSec)
  const segment = activeSegmentAt(manifest, tSec)
  const cue = activeCueAt(manifest, tSec)
  const cueIndex = cue ? manifest.cues.findIndex(c => c.id === cue.id) : -1

  const visibleMessages = (manifest.conversation || []).filter(m => m.tSec <= tSec + 1e-6)
  const latestMessage = visibleMessages.length ? visibleMessages[visibleMessages.length - 1] : null

  const savedSource = latestByTime(manifest.sourceRevisions, 'savedAtSec', tSec)
  const visibleBuild = latestByTime(manifest.builds, 'visibleAtSec', tSec)
  const camera = latestByTime(manifest.cameras, 'tSec', tSec)

  // Compute build/render lag: saved source has moved ahead of the currently visible
  // rendered build on the same manuscript (or a build for savedSource arrives later).
  const nextBuildForSaved = savedSource
    ? (manifest.builds || []).find(
      b => b.sourceRevisionId === savedSource.id && b.visibleAtSec > tSec + 1e-6,
    ) || null
    : null

  let buildLag = null
  if (
    savedSource &&
    visibleBuild &&
    visibleBuild.status !== 'unknown' &&
    visibleBuild.sourceRevisionId &&
    visibleBuild.sourceRevisionId !== savedSource.id
  ) {
    const sameManuscript = savedSource.manuscript === visibleBuild.manuscript
    if (sameManuscript || nextBuildForSaved) {
      buildLag = {
        active: true,
        savedRevisionLabel: savedSource.revisionLabel,
        visibleRevisionLabel: visibleBuild.revisionLabel,
        savedAtSec: savedSource.savedAtSec,
        rendersAtSec: nextBuildForSaved ? nextBuildForSaved.visibleAtSec : null,
        summary: nextBuildForSaved
          ? `Build lag: source saved (${savedSource.revisionLabel}), viewer still displays ${visibleBuild.revisionLabel} until ${formatClock(nextBuildForSaved.visibleAtSec)}.`
          : `Build lag: source saved (${savedSource.revisionLabel}), viewer still displays ${visibleBuild.revisionLabel}.`,
      }
    }
  } else if (savedSource && !visibleBuild && nextBuildForSaved) {
    buildLag = {
      active: true,
      savedRevisionLabel: savedSource.revisionLabel,
      visibleRevisionLabel: 'No prior build',
      savedAtSec: savedSource.savedAtSec,
      rendersAtSec: nextBuildForSaved.visibleAtSec,
      summary: `Source saved (${savedSource.revisionLabel}); initial build renders at ${formatClock(nextBuildForSaved.visibleAtSec)}.`,
    }
  }

  // Side paths surfaced at this cue
  const sidePathMap = new Map((manifest.sidePaths || []).map(sp => [sp.id, sp]))
  const cueSidePaths = (cue?.sidePathIds || []).map(id => sidePathMap.get(id)).filter(Boolean)

  // Historical clock label at this moment:
  // Omissions take priority; otherwise pick whichever of the active cue or latest
  // contemporaneous message occurred most recently (so a later draft cue after
  // the last chat message displays its own timestamp rather than the stale chat time).
  const latestDatedLabel = (() => {
    const cueLabel = cue?.historicalLabel || null
    const msgLabel = latestMessage?.historicalLabel || null
    if (cueLabel && msgLabel) {
      return cue.tSec >= latestMessage.tSec ? cueLabel : msgLabel
    }
    return cueLabel || msgLabel
  })()
  const historicalLabel =
    (segment?.kind === 'omission' ? segment.omittedDurationLabel || segment.label : null) ||
    latestDatedLabel ||
    segment?.historicalLabel ||
    manifest.dateLabel ||
    ''

  return {
    tSec,
    durationSec,
    segment,
    isOmission: segment?.kind === 'omission',
    cue,
    cueIndex,
    historicalLabel,
    visibleMessages,
    latestMessage,
    savedSource,
    visibleBuild,
    buildLag,
    camera,
    cueSidePaths,
  }
}

/**
 * Find the first `pauseBefore: true` cue strictly inside `(prevTSec, nextTSec]`
 * that has not already been cleared during this guided run.
 */
export function findPauseGate(manifest, prevTSec, nextTSec, clearedCueIds = new Set()) {
  if (nextTSec <= prevTSec) return null
  for (const cue of manifest.cues || []) {
    if (!cue.pauseBefore) continue
    if (clearedCueIds.has(cue.id)) continue
    if (cue.tSec > prevTSec + 1e-6 && cue.tSec <= nextTSec + 1e-6) {
      return cue
    }
  }
  return null
}

/**
 * Find all build-lag intervals across the timeline for scrubber & transcript markers.
 */
export function collectBuildLagIntervals(manifest) {
  const intervals = []
  const durationSec = manifest.timeline.durationSec
  for (const rev of manifest.sourceRevisions || []) {
    // Only a source revision whose FIRST rendered build arrives strictly after
    // `savedAtSec` has a true build/render lag (do not treat later page-change
    // snapshots of an already-rendered revision as lag).
    const firstRendered = (manifest.builds || []).find(
      b => b.sourceRevisionId === rev.id && b.status === 'rendered',
    )
    if (firstRendered && firstRendered.visibleAtSec > rev.savedAtSec + 1e-6) {
      intervals.push({
        sourceRevisionId: rev.id,
        revisionLabel: rev.revisionLabel,
        startSec: clampTime(rev.savedAtSec, durationSec),
        endSec: clampTime(firstRendered.visibleAtSec, durationSec),
        buildId: firstRendered.id,
      })
    }
  }
  return intervals
}

/**
 * Build ordered transcript entries unifying scenes, omissions, cues,
 * source-save / render-complete markers, contemporaneous messages, and side paths.
 */
export function buildTranscriptEntries(manifest) {
  const entries = []
  const cuesByTime = [...(manifest.cues || [])].sort((a, b) => a.tSec - b.tSec)
  const lagIntervals = collectBuildLagIntervals(manifest)

  for (const seg of manifest.timeline.segments || []) {
    if (seg.kind === 'omission') {
      entries.push({
        kind: 'omission',
        tSec: seg.curatedStartSec,
        order: 1,
        id: `omission-${seg.id}`,
        cueId: activeCueAt(manifest, seg.curatedStartSec)?.id || cuesByTime[0]?.id || '',
        label: seg.label,
        omittedDurationLabel: seg.omittedDurationLabel || '',
        historicalLabel: seg.historicalLabel || '',
        reason: seg.reason || '',
      })
    } else {
      entries.push({
        kind: 'scene-header',
        tSec: seg.curatedStartSec,
        order: 0,
        id: `scene-${seg.id}`,
        cueId: activeCueAt(manifest, seg.curatedStartSec)?.id || cuesByTime[0]?.id || '',
        label: seg.label,
        historicalLabel: seg.historicalLabel || '',
        speedLabel: seg.speedLabel || '',
      })
    }
  }

  for (const cue of cuesByTime) {
    entries.push({
      kind: 'cue',
      tSec: cue.tSec,
      order: 2,
      id: `cue-${cue.id}`,
      cueId: cue.id,
      title: cue.title,
      speaker: cue.speaker,
      text: cue.text,
      historicalLabel: cue.historicalLabel || '',
      pauseBefore: cue.pauseBefore,
      pauseLabel: cue.pauseLabel,
      sidePathIds: cue.sidePathIds || [],
    })
  }

  for (const msg of manifest.conversation || []) {
    const cue = activeCueAt(manifest, msg.tSec)
    entries.push({
      kind: 'message',
      tSec: msg.tSec,
      order: 3,
      id: `msg-${msg.id}`,
      cueId: cue?.id || '',
      speaker: msg.speaker,
      speakerRole: msg.speakerRole,
      to: msg.to,
      claimStatus: msg.claimStatus,
      msgKind: msg.kind,
      text: msg.text,
      formulas: msg.formulas || [],
      historicalLabel: msg.historicalLabel || '',
      isPivot: msg.isPivot,
    })
  }

  for (const lag of lagIntervals) {
    const rev = manifest.sourceRevisions.find(r => r.id === lag.sourceRevisionId)
    const build = manifest.builds.find(b => b.id === lag.buildId)
    entries.push({
      kind: 'lag-save',
      tSec: lag.startSec,
      order: 2.5,
      id: `save-${lag.sourceRevisionId}`,
      cueId: activeCueAt(manifest, lag.startSec)?.id || '',
      label: `Source saved (${rev?.revisionLabel || lag.sourceRevisionId}) — viewer still on prior build`,
      historicalLabel: rev?.savedHistoricalIso || '',
    })
    entries.push({
      kind: 'lag-render',
      tSec: lag.endSec,
      order: 2.5,
      id: `render-${lag.buildId}`,
      cueId: activeCueAt(manifest, lag.endSec)?.id || '',
      label: `Rendered build visible (${build?.revisionLabel || lag.buildId})`,
      historicalLabel: build?.visibleHistoricalIso || '',
    })
  }

  entries.sort((a, b) => (a.tSec - b.tSec) || (a.order - b.order))
  return entries
}

/**
 * Encode viewer state into a clean relative hash deep-link (`#m=...&t=...&side=...&pane=...`).
 * Hash fragments are 100% subpath-safe on any static host.
 */
export function encodeMomentHash({ cueId, tSec, sidePathId = null, focusPane = null }) {
  const params = new URLSearchParams()
  if (cueId) params.set('m', cueId)
  if (Number.isFinite(tSec)) params.set('t', String(Math.round(tSec * 10) / 10))
  if (sidePathId) params.set('side', sidePathId)
  if (focusPane && focusPane !== 'split') params.set('pane', focusPane)
  return `#${params.toString()}`
}

/**
 * Decode a URL hash or query string into a concrete `{ tSec, cueId, sidePathId, focusPane }` state.
 */
export function decodeMomentLocation(manifest, { hash = '', search = '' } = {}) {
  const rawHash = String(hash || '').replace(/^#/, '')
  const rawSearch = String(search || '').replace(/^\?/, '')
  const params = new URLSearchParams(rawHash || rawSearch)
  const searchParams = new URLSearchParams(rawSearch)

  const cueParam = params.get('m') || params.get('moment') || searchParams.get('m') || searchParams.get('moment')
  const tParam = params.get('t') ?? searchParams.get('t')
  const sideParam = params.get('side') || searchParams.get('side')
  const paneParam = params.get('pane') || searchParams.get('pane')

  const matchedCue = cueParam ? (manifest.cues || []).find(c => c.id === cueParam) || null : null
  const parsedT = tParam !== null && tParam !== '' && Number.isFinite(Number(tParam)) ? Number(tParam) : null

  let tSec = 0
  if (parsedT !== null) {
    tSec = clampTime(parsedT, manifest.timeline.durationSec)
  } else if (matchedCue) {
    tSec = matchedCue.tSec
  }

  const resolvedCue = activeCueAt(manifest, tSec)
  const matchedSide = sideParam && (manifest.sidePaths || []).some(sp => sp.id === sideParam) ? sideParam : null
  const validPane = ['split', 'paper', 'source', 'conversation'].includes(paneParam) ? paneParam : null

  return {
    hasExplicitTarget: Boolean(matchedCue || parsedT !== null || matchedSide),
    tSec,
    cueId: matchedCue?.id || resolvedCue?.id || null,
    sidePathId: matchedSide,
    focusPane: validPane || matchedCue?.focusPane || resolvedCue?.focusPane || 'split',
  }
}
