/**
 * Quiet, subpath-safe static browser runtime for Explorable TLDA Documentary.
 *
 * Zero TLDA server, account, or external CDN dependency. Loads strictly from
 * `./data/documentary.json` and local `./vendor/` + `./assets/` relative URLs.
 */

import {
  buildTranscriptEntries,
  clampTime,
  collectBuildLagIntervals,
  decodeMomentLocation,
  encodeMomentHash,
  findPauseGate,
  formatClock,
  resolveStateAt,
} from './timeline.mjs'
import { escapeHtml, renderFormulaBlock, renderRichText } from './render-math.mjs'

function relUrl(relPath) {
  return new URL(`./${String(relPath || '').replace(/^\.\//, '')}`, document.baseURI).href
}

function claimBadge(status, kind) {
  if (kind === 'retrospective' || status === 'retrospective') {
    return '<span class="doc-tag doc-tag--retro">Retrospective</span>'
  }
  if (status === 'proposed') return '<span class="doc-tag doc-tag--proposed">Proposed</span>'
  if (status === 'verified') return '<span class="doc-tag doc-tag--verified">Verified</span>'
  if (status === 'open') return '<span class="doc-tag doc-tag--open">Open question</span>'
  return ''
}

function sideKindLabel(kind) {
  switch (kind) {
    case 'derivation': return 'Derivation'
    case 'branch': return 'Branch'
    case 'artifact': return 'Context'
    case 'coda': return 'Coda'
    case 'notebook':
    case 'notebook-link': return 'Notebook'
    default: return 'Side path'
  }
}

async function boot() {
  const root = document.getElementById('doc-root')
  if (!root) return

  let manifest
  try {
    const res = await fetch(relUrl('data/documentary.json'))
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    manifest = await res.json()
  } catch (err) {
    root.innerHTML = `<div class="doc-error">Could not load documentary data (${escapeHtml(err?.message || err)}).</div>`
    return
  }

  const durationSec = manifest.timeline.durationSec
  const lagIntervals = collectBuildLagIntervals(manifest)
  const transcriptEntries = buildTranscriptEntries(manifest)
  const sidePathMap = new Map((manifest.sidePaths || []).map(sp => [sp.id, sp]))
  const sourceRevMap = new Map((manifest.sourceRevisions || []).map(r => [r.id, r]))
  const buildMap = new Map((manifest.builds || []).map(b => [b.id, b]))

  // Theme init (persisted quietly in localStorage, defaults to quiet paper light)
  const themeBtn = document.getElementById('btn-theme')
  const applyTheme = dark => {
    document.documentElement.classList.toggle('doc-theme-dark', dark)
    if (themeBtn) {
      themeBtn.setAttribute('aria-pressed', dark ? 'true' : 'false')
      themeBtn.textContent = dark ? 'Light' : 'Dark'
    }
    try {
      localStorage.setItem('tlda-doc-theme', dark ? 'dark' : 'light')
    } catch {
      /* ignore disabled storage in private or sandboxed browsing */
    }
  }
  const savedTheme = (() => { try { return localStorage.getItem('tlda-doc-theme') } catch { return null } })()
  applyTheme(savedTheme === 'dark')
  themeBtn?.addEventListener('click', () => {
    applyTheme(!document.documentElement.classList.contains('doc-theme-dark'))
  })

  // Optional author-supplied audio
  const audioEl = manifest.audio?.src ? document.createElement('audio') : null
  if (audioEl) {
    audioEl.src = relUrl(manifest.audio.src)
    audioEl.preload = 'metadata'
    audioEl.setAttribute('data-testid', 'doc-audio')
    document.body.appendChild(audioEl)
  }

  // Initial URL deep link state
  function anchorFromDecoded(decoded) {
    const cue = decoded.cueId
      ? manifest.cues.find(c => c.id === decoded.cueId)
      : resolveStateAt(manifest, decoded.tSec).cue
    return {
      tSec: decoded.sidePathId ? (cue?.tSec ?? decoded.tSec) : decoded.tSec,
      cueId: cue?.id || decoded.cueId || manifest.cues[0]?.id || null,
      focusPane: decoded.focusPane || cue?.focusPane || 'split',
    }
  }

  const initialLoc = decodeMomentLocation(manifest, {
    hash: window.location.hash,
    search: window.location.search,
  })

  const appState = {
    tSec: initialLoc.tSec,
    playing: false,
    speed: 1,
    focusPane: initialLoc.focusPane || 'split',
    activeSidePathId: initialLoc.sidePathId || null,
    transcriptOpen: false,
    pendingPauseCueId: null,
    clearedPauseCues: new Set(),
    // Guided anchor captures exact guided moment/view before any scrub, transcript jump, or side path
    guidedAnchor: anchorFromDecoded(initialLoc),
    offGuidedTrack: Boolean(initialLoc.sidePathId),
    userScrolledConversation: false,
    lastRenderedMsgCount: -1,
    lastHashWritten: '',
  }

  // Build stable DOM shell once (UI stillness: zero layout teardown during scrub/play)
  root.className = 'doc-main'
  root.innerHTML = `
    ${manifest.disclaimer ? `<div class="doc-disclaimer" role="note">${escapeHtml(manifest.disclaimer)}</div>` : ''}

    <section class="doc-narration-band" aria-label="Guided narration">
      <div class="doc-narration-meta">
        <div class="doc-narration-kicker">
          <span class="doc-cue-index" id="cue-index"></span>
          <span class="doc-cue-title" id="cue-title"></span>
          <span class="doc-historical-pill" id="historical-clock" data-testid="historical-clock"></span>
          <span class="doc-omission-pill" id="omission-badge" hidden></span>
        </div>
        <div class="doc-narration-actions">
          <button type="button" id="btn-return-guided" class="doc-return-pill" data-testid="return-guided" hidden title="Return to exact guided moment and view (R)"></button>
        </div>
      </div>
      <div class="doc-pause-gate" id="pause-gate" data-testid="pause-gate" hidden>
        <div class="doc-pause-gate-body">
          <span class="doc-pause-gate-tag">Paused before reveal</span>
          <span class="doc-pause-gate-prompt" id="pause-gate-prompt"></span>
        </div>
        <button type="button" id="btn-pause-continue" class="doc-btn doc-btn--primary" data-testid="pause-continue">Reveal &amp; continue →</button>
      </div>
      <div class="doc-narration-text" id="cue-text" data-testid="cue-text"></div>
      <div class="doc-narration-footer">
        <div class="doc-sidepath-bar" id="sidepath-bar" aria-label="Side paths at this moment"></div>
        <div class="doc-pane-switch" role="tablist" aria-label="Focus view">
          <button type="button" class="doc-pane-tab" data-pane="split" role="tab">Split</button>
          <button type="button" class="doc-pane-tab" data-pane="conversation" role="tab">Conversation</button>
          <button type="button" class="doc-pane-tab" data-pane="paper" role="tab">Visible Page</button>
          <button type="button" class="doc-pane-tab" data-pane="source" role="tab">Saved Source</button>
        </div>
      </div>
    </section>

    <div class="doc-workspace-wrap" id="doc-workspace-wrap" data-sidepath-open="false">
      <div class="doc-workspace" id="doc-workspace" data-focus-pane="split">
        <section class="doc-pane doc-pane--conversation" id="pane-conversation" aria-label="Contemporaneous conversation">
          <header class="doc-pane-header">
            <span class="doc-pane-label">Conversation</span>
            <span class="doc-pane-sub" id="conv-sub"></span>
          </header>
          <div class="doc-pane-body" id="conv-list" data-testid="conversation-list"></div>
        </section>

        <section class="doc-pane doc-pane--paper" id="pane-paper" aria-label="Visible build in TLDA">
          <header class="doc-pane-header">
            <span class="doc-pane-label">Visible in TLDA</span>
            <span class="doc-pane-sub" id="build-sub" data-testid="visible-build-label"></span>
          </header>
          <div class="doc-lag-banner" id="build-lag-banner" data-testid="build-lag-banner" hidden></div>
          <div class="doc-pane-body" id="build-body" data-testid="visible-build-body"></div>
          <footer class="doc-camera-strip" id="camera-strip" data-testid="camera-status"></footer>
        </section>

        <section class="doc-pane doc-pane--source" id="pane-source" aria-label="Saved source revision">
          <header class="doc-pane-header">
            <span class="doc-pane-label">Saved Source</span>
            <span class="doc-pane-sub" id="source-sub" data-testid="saved-source-label"></span>
          </header>
          <div class="doc-pane-body" id="source-body" data-testid="saved-source-body"></div>
        </section>
      </div>

      <aside class="doc-sidepath-drawer" id="sidepath-drawer" data-testid="sidepath-drawer" aria-label="Side path" hidden>
        <header class="doc-drawer-header">
          <div>
            <span class="doc-drawer-kicker" id="sp-kicker"></span>
            <h2 class="doc-drawer-title" id="sp-title"></h2>
          </div>
          <div class="doc-drawer-actions">
            <button type="button" id="btn-sp-return" class="doc-btn doc-btn--primary" data-testid="sidepath-return">↩ Return to guided moment</button>
            <button type="button" id="btn-sp-close" class="doc-btn" aria-label="Close side path">×</button>
          </div>
        </header>
        <div class="doc-drawer-body" id="sp-body"></div>
      </aside>

      <aside class="doc-transcript-drawer" id="transcript-drawer" data-testid="transcript-drawer" aria-label="Readable transcript" hidden>
        <header class="doc-drawer-header">
          <div>
            <span class="doc-drawer-kicker">Readable Transcript · Deep Links</span>
            <h2 class="doc-drawer-title">${escapeHtml(manifest.title)}</h2>
          </div>
          <button type="button" id="btn-transcript-close" class="doc-btn" aria-label="Close transcript">×</button>
        </header>
        <div class="doc-drawer-body" id="transcript-list" data-testid="transcript-list"></div>
      </aside>
    </div>

    <footer class="doc-transport" aria-label="Curated timeline controls">
      <div class="doc-transport-row">
        <div class="doc-transport-buttons">
          <button type="button" id="btn-prev" class="doc-btn" title="Previous moment (←)" aria-label="Previous moment">‹</button>
          <button type="button" id="btn-play" class="doc-btn doc-btn--primary" data-testid="btn-play" title="Play / Pause (Space)">Play</button>
          <button type="button" id="btn-next" class="doc-btn" title="Next moment (→)" aria-label="Next moment">›</button>
          <button type="button" id="btn-speed" class="doc-btn" data-testid="btn-speed" title="Playback speed">1×</button>
        </div>
        <div class="doc-time-readout">
          <span id="curated-clock" data-testid="curated-clock">0:00 / ${formatClock(durationSec)}</span>
          <span class="doc-segment-label" id="segment-label"></span>
          ${audioEl ? '<span class="doc-audio-badge">Audio linked</span>' : '<span class="doc-audio-badge doc-audio-badge--muted">Guided cue clock</span>'}
        </div>
      </div>

      <div class="doc-scrubber-wrap">
        <div class="doc-scrubber-track" id="scrubber-track" data-testid="scrubber-track" role="slider" tabindex="0"
          aria-label="Curated documentary timeline" aria-valuemin="0" aria-valuemax="${durationSec}" aria-valuenow="0">
          <div class="doc-scrubber-segments" id="scrubber-segments"></div>
          <div class="doc-scrubber-lags" id="scrubber-lags"></div>
          <div class="doc-scrubber-cues" id="scrubber-cues"></div>
          <div class="doc-scrubber-anchor" id="scrubber-anchor" hidden title="Saved guided moment"></div>
          <div class="doc-scrubber-fill" id="scrubber-fill"></div>
          <div class="doc-scrubber-thumb" id="scrubber-thumb"></div>
        </div>
      </div>
    </footer>
  `

  // Cache DOM refs
  const els = {
    cueIndex: document.getElementById('cue-index'),
    cueTitle: document.getElementById('cue-title'),
    cueText: document.getElementById('cue-text'),
    historicalClock: document.getElementById('historical-clock'),
    omissionBadge: document.getElementById('omission-badge'),
    returnBtn: document.getElementById('btn-return-guided'),
    pauseGate: document.getElementById('pause-gate'),
    pauseGatePrompt: document.getElementById('pause-gate-prompt'),
    pauseContinueBtn: document.getElementById('btn-pause-continue'),
    sidepathBar: document.getElementById('sidepath-bar'),
    workspaceWrap: document.getElementById('doc-workspace-wrap'),
    workspace: document.getElementById('doc-workspace'),
    convSub: document.getElementById('conv-sub'),
    convList: document.getElementById('conv-list'),
    buildSub: document.getElementById('build-sub'),
    buildLagBanner: document.getElementById('build-lag-banner'),
    buildBody: document.getElementById('build-body'),
    cameraStrip: document.getElementById('camera-strip'),
    sourceSub: document.getElementById('source-sub'),
    sourceBody: document.getElementById('source-body'),
    spDrawer: document.getElementById('sidepath-drawer'),
    spKicker: document.getElementById('sp-kicker'),
    spTitle: document.getElementById('sp-title'),
    spBody: document.getElementById('sp-body'),
    spReturn: document.getElementById('btn-sp-return'),
    spClose: document.getElementById('btn-sp-close'),
    transcriptBtn: document.getElementById('btn-transcript'),
    transcriptDrawer: document.getElementById('transcript-drawer'),
    transcriptClose: document.getElementById('btn-transcript-close'),
    transcriptList: document.getElementById('transcript-list'),
    btnPrev: document.getElementById('btn-prev'),
    btnPlay: document.getElementById('btn-play'),
    btnNext: document.getElementById('btn-next'),
    btnSpeed: document.getElementById('btn-speed'),
    curatedClock: document.getElementById('curated-clock'),
    segmentLabel: document.getElementById('segment-label'),
    scrubberTrack: document.getElementById('scrubber-track'),
    scrubberSegments: document.getElementById('scrubber-segments'),
    scrubberLags: document.getElementById('scrubber-lags'),
    scrubberCues: document.getElementById('scrubber-cues'),
    scrubberAnchor: document.getElementById('scrubber-anchor'),
    scrubberFill: document.getElementById('scrubber-fill'),
    scrubberThumb: document.getElementById('scrubber-thumb'),
    paneTabs: [...document.querySelectorAll('.doc-pane-tab')],
  }

  // Render static timeline track segments, build-lag bars, and cue markers once
  els.scrubberSegments.innerHTML = manifest.timeline.segments.map(seg => {
    const left = (seg.curatedStartSec / durationSec) * 100
    const width = ((seg.curatedEndSec - seg.curatedStartSec) / durationSec) * 100
    const cls = seg.kind === 'omission' ? 'doc-seg doc-seg--omission' : 'doc-seg doc-seg--scene'
    const tip = seg.kind === 'omission'
      ? `${seg.label} (${seg.omittedDurationLabel || 'omitted'})`
      : `${seg.label}${seg.historicalLabel ? ` · ${seg.historicalLabel}` : ''}`
    return `<div class="${cls}" style="left:${left}%;width:${width}%" title="${escapeHtml(tip)}"></div>`
  }).join('')

  els.scrubberLags.innerHTML = lagIntervals.map(lag => {
    const left = (lag.startSec / durationSec) * 100
    const width = Math.max(0.8, ((lag.endSec - lag.startSec) / durationSec) * 100)
    return `<div class="doc-lag-seg" style="left:${left}%;width:${width}%" title="${escapeHtml(`Build lag: ${lag.revisionLabel} saved at ${formatClock(lag.startSec)}, rendered at ${formatClock(lag.endSec)}`)}"></div>`
  }).join('')

  els.scrubberCues.innerHTML = manifest.cues.map(cue => {
    const left = (cue.tSec / durationSec) * 100
    const cls = cue.pauseBefore ? 'doc-cue-dot doc-cue-dot--pause' : 'doc-cue-dot'
    const tip = `${formatClock(cue.tSec)} · ${cue.title}${cue.pauseBefore ? ' (pause before reveal)' : ''}`
    return `<button type="button" class="${cls}" data-cue-dot="${escapeHtml(cue.id)}" style="left:${left}%" title="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}"></button>`
  }).join('')

  // Render full readable transcript once with direct subpath-safe hash deep links
  els.transcriptList.innerHTML = transcriptEntries.map(entry => {
    const href = encodeMomentHash({ cueId: entry.cueId, tSec: entry.tSec })
    if (entry.kind === 'scene-header') {
      return `
        <div class="doc-tr-scene" data-tr-t="${entry.tSec}">
          <a class="doc-tr-link" href="${escapeHtml(href)}" data-tr-jump-t="${entry.tSec}" data-tr-cue="${escapeHtml(entry.cueId)}">
            <span class="doc-tr-time">${formatClock(entry.tSec)}</span>
            <strong>${escapeHtml(entry.label)}</strong>
            ${entry.historicalLabel ? `<span class="doc-tr-hist">${escapeHtml(entry.historicalLabel)}</span>` : ''}
          </a>
        </div>`
    }
    if (entry.kind === 'omission') {
      return `
        <div class="doc-tr-omission" data-tr-t="${entry.tSec}">
          <a class="doc-tr-link" href="${escapeHtml(href)}" data-tr-jump-t="${entry.tSec}" data-tr-cue="${escapeHtml(entry.cueId)}">
            <span class="doc-tr-omission-tag">Omitted · ${escapeHtml(entry.omittedDurationLabel || entry.label)}</span>
            <span class="doc-tr-omission-reason">${escapeHtml(entry.reason)}</span>
          </a>
        </div>`
    }
    if (entry.kind === 'lag-save' || entry.kind === 'lag-render') {
      return `
        <div class="doc-tr-marker doc-tr-marker--${entry.kind}" data-tr-t="${entry.tSec}">
          <a class="doc-tr-link" href="${escapeHtml(href)}" data-tr-jump-t="${entry.tSec}" data-tr-cue="${escapeHtml(entry.cueId)}">
            <span class="doc-tr-time">${formatClock(entry.tSec)}</span>
            <span>${escapeHtml(entry.label)}</span>
          </a>
        </div>`
    }
    if (entry.kind === 'cue') {
      const spHtml = (entry.sidePathIds || []).map(spId => {
        const sp = sidePathMap.get(spId)
        if (!sp) return ''
        const spHref = encodeMomentHash({ cueId: entry.cueId, tSec: entry.tSec, sidePathId: sp.id })
        return `<a class="doc-tr-side-link" href="${escapeHtml(spHref)}" data-tr-side="${escapeHtml(sp.id)}" data-tr-cue="${escapeHtml(entry.cueId)}" data-tr-jump-t="${entry.tSec}">↳ ${escapeHtml(sp.title)}</a>`
      }).join('')
      return `
        <article class="doc-tr-cue" data-tr-cue-card="${escapeHtml(entry.cueId)}" data-tr-t="${entry.tSec}">
          <div class="doc-tr-cue-head">
            <a class="doc-tr-link" href="${escapeHtml(href)}" data-tr-jump-t="${entry.tSec}" data-tr-cue="${escapeHtml(entry.cueId)}">
              <span class="doc-tr-time">${formatClock(entry.tSec)}</span>
              <span class="doc-tr-cue-title">${escapeHtml(entry.title)}</span>
            </a>
            ${entry.historicalLabel ? `<span class="doc-tr-hist">${escapeHtml(entry.historicalLabel)}</span>` : ''}
            ${entry.pauseBefore ? '<span class="doc-tag doc-tag--pause">Pause before reveal</span>' : ''}
          </div>
          <div class="doc-tr-prose">${renderRichText(entry.text)}</div>
          ${spHtml ? `<div class="doc-tr-sides">${spHtml}</div>` : ''}
        </article>`
    }
    // Contemporaneous conversation message
    const formulaHtml = (entry.formulas || []).map(f => renderFormulaBlock(f)).join('')
    return `
      <div class="doc-tr-msg${entry.isPivot ? ' is-pivot' : ''}" data-tr-t="${entry.tSec}">
        <a class="doc-tr-msg-head" href="${escapeHtml(href)}" data-tr-jump-t="${entry.tSec}" data-tr-cue="${escapeHtml(entry.cueId)}">
          <span class="doc-tr-time">${formatClock(entry.tSec)}</span>
          <span class="doc-speaker doc-speaker--${escapeHtml(entry.speakerRole)}">${escapeHtml(entry.speaker)}</span>
          ${entry.to ? `<span class="doc-to">→ ${escapeHtml(entry.to)}</span>` : ''}
          ${claimBadge(entry.claimStatus, entry.msgKind)}
          ${entry.historicalLabel ? `<span class="doc-tr-hist">${escapeHtml(entry.historicalLabel)}</span>` : ''}
        </a>
        <div class="doc-tr-msg-text">${renderRichText(entry.text)}${formulaHtml}</div>
      </div>`
  }).join('')

  // Track manual scroll on conversation list to respect UI stillness
  els.convList.addEventListener('scroll', () => {
    const distFromBottom = els.convList.scrollHeight - els.convList.scrollTop - els.convList.clientHeight
    appState.userScrolledConversation = distFromBottom > 36
  })
  // The pause banner takes height from this panel; keep its last message in view.
  new ResizeObserver(() => {
    if (!appState.userScrolledConversation) els.convList.scrollTop = els.convList.scrollHeight
  }).observe(els.convList)

  function captureGuidedAnchorIfOnTrack() {
    if (appState.offGuidedTrack) return
    const st = resolveStateAt(manifest, appState.tSec)
    appState.guidedAnchor = {
      tSec: appState.tSec,
      cueId: st.cue?.id || null,
      focusPane: appState.focusPane,
    }
  }

  function enterOffTrack(reason = 'explore') {
    captureGuidedAnchorIfOnTrack()
    appState.offGuidedTrack = true
    if (reason !== 'guided') pausePlayback()
  }

  function syncUrlHash(state) {
    const nextHash = encodeMomentHash({
      cueId: state.cue?.id || null,
      tSec: appState.tSec,
      sidePathId: appState.activeSidePathId,
      focusPane: appState.focusPane,
    })
    if (nextHash !== appState.lastHashWritten && window.location.hash !== nextHash) {
      appState.lastHashWritten = nextHash
      try {
        window.history.replaceState(null, '', nextHash)
      } catch {
        window.location.hash = nextHash
      }
    }
  }

  function renderSidePathDrawer() {
    const sp = appState.activeSidePathId ? sidePathMap.get(appState.activeSidePathId) : null
    if (!sp) {
      els.spDrawer.hidden = true
      if (els.workspaceWrap) els.workspaceWrap.dataset.sidepathOpen = 'false'
      return
    }
    els.spDrawer.hidden = false
    if (els.workspaceWrap) els.workspaceWrap.dataset.sidepathOpen = 'true'
    els.spKicker.textContent = `${sideKindLabel(sp.kind)}${sp.historicalLabel ? ` · ${sp.historicalLabel}` : ''}`
    els.spTitle.textContent = sp.title

    const parts = []
    if (sp.claimStatus) {
      parts.push(`<div class="doc-sp-meta">${claimBadge(sp.claimStatus, sp.kind)}</div>`)
    }
    if (sp.bodyMarkdown) {
      parts.push(`<div class="doc-prose">${renderRichText(sp.bodyMarkdown)}</div>`)
    }
    for (const f of sp.formulas || []) {
      parts.push(renderFormulaBlock(f))
    }
    if (sp.assetSrc) {
      parts.push(`<figure class="doc-figure"><img src="${escapeHtml(relUrl(sp.assetSrc))}" alt="${escapeHtml(sp.title)}"></figure>`)
    }
    if (sp.messages?.length) {
      parts.push(`<div class="doc-sp-section"><h3>Curated exchange</h3>${sp.messages.map(renderMessageCard).join('')}</div>`)
    }
    if (sp.sourceRevisionId && sourceRevMap.has(sp.sourceRevisionId)) {
      const rev = sourceRevMap.get(sp.sourceRevisionId)
      parts.push(`<div class="doc-sp-section"><h3>Source snapshot · ${escapeHtml(rev.revisionLabel)}</h3>${renderSourceCard(rev)}</div>`)
    }
    if (sp.buildId && buildMap.has(sp.buildId)) {
      const b = buildMap.get(sp.buildId)
      parts.push(`<div class="doc-sp-section"><h3>Visible page snapshot · ${escapeHtml(b.revisionLabel)}</h3>${renderBuildCard(b)}</div>`)
    }
    if (sp.externalLink?.href) {
      parts.push(`
        <div class="doc-external-card">
          <a class="doc-external-link" href="${escapeHtml(sp.externalLink.href)}" target="_blank" rel="noopener noreferrer">
            ${escapeHtml(sp.externalLink.label || 'Open linked edition')} ↗
          </a>
          ${sp.externalLink.note ? `<p class="doc-external-note">${escapeHtml(sp.externalLink.note)}</p>` : ''}
        </div>`)
    }
    els.spBody.innerHTML = parts.join('')
  }

  function renderMessageCard(m) {
    const formulas = (m.formulas || []).map(f => renderFormulaBlock(f)).join('')
    return `
      <article class="doc-msg doc-msg--${escapeHtml(m.speakerRole)}${m.isPivot ? ' doc-msg--pivot' : ''}" data-msg-id="${escapeHtml(m.id)}">
        <div class="doc-msg-head">
          <span class="doc-speaker doc-speaker--${escapeHtml(m.speakerRole)}">${escapeHtml(m.speaker)}</span>
          ${m.to ? `<span class="doc-to">→ ${escapeHtml(m.to)}</span>` : ''}
          ${claimBadge(m.claimStatus, m.kind)}
          ${m.historicalLabel ? `<span class="doc-msg-time">${escapeHtml(m.historicalLabel)}</span>` : ''}
        </div>
        <div class="doc-msg-body">${renderRichText(m.text)}${formulas}</div>
      </article>`
  }

  function renderSourceCard(rev) {
    if (!rev) {
      return '<div class="doc-empty-card">No saved manuscript revision is anchored before this moment.</div>'
    }
    if (rev.status === 'unknown' || rev.status === 'not-yet-written') {
      return `
        <div class="doc-unknown-card" data-testid="unknown-source-card">
          <div class="doc-unknown-title">${escapeHtml(rev.title)}</div>
          <p>${escapeHtml(rev.unknownReason || rev.summary || 'Source state not recorded at this moment.')}</p>
        </div>`
    }
    const diffHtml = rev.diffLines?.length
      ? `<div class="doc-diff" aria-label="Revision diff">${rev.diffLines.map(line => {
        const prefix = line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '
        return `<div class="doc-diff-line doc-diff-line--${escapeHtml(line.kind)}"><span class="doc-diff-mark">${prefix}</span><code>${escapeHtml(line.text)}</code></div>`
      }).join('')}</div>`
      : ''
    const excerptHtml = rev.latexExcerpt
      ? `<pre class="doc-source-pre"><code>${escapeHtml(rev.latexExcerpt)}</code></pre>`
      : ''
    const renderedPreview = rev.latexExcerpt && /\$|\\\[/.test(rev.latexExcerpt)
      ? `<div class="doc-source-math-preview"><span class="doc-mini-label">Rendered excerpt</span>${renderRichText(rev.latexExcerpt.replace(/\\paragraph\{([^}]+)\}/g, '**$1** ').replace(/\\section\{([^}]+)\}/g, '**$1**').replace(/\\subsection\{([^}]+)\}/g, '**$1**'))}</div>`
      : ''
    return `
      <div class="doc-card-meta">
        <span class="doc-manuscript-badge">${escapeHtml(rev.manuscript)}</span>
        ${rev.file ? `<span class="doc-file-pill">${escapeHtml(rev.file)}${rev.lineRange ? ` · ${escapeHtml(rev.lineRange)}` : ''}</span>` : ''}
        <span class="doc-tag doc-tag--source">${escapeHtml(rev.status)}</span>
      </div>
      <h3 class="doc-card-title">${escapeHtml(rev.title)}</h3>
      ${rev.summary ? `<div class="doc-prose">${renderRichText(rev.summary)}</div>` : ''}
      ${diffHtml}
      ${excerptHtml}
      ${renderedPreview}
    `
  }

  function renderBuildCard(build) {
    if (!build) {
      return `
        <div class="doc-unknown-card" data-testid="unknown-build-card">
          <div class="doc-unknown-title">Visible build unrecorded</div>
          <p>No rendered TLDA page is recorded at this moment.</p>
        </div>`
    }
    if (build.status === 'unknown') {
      return `
        <div class="doc-unknown-card" data-testid="unknown-build-card">
          <div class="doc-card-meta">
            <span class="doc-manuscript-badge">${escapeHtml(build.manuscript)}</span>
            ${build.pageLabel ? `<span class="doc-file-pill">${escapeHtml(build.pageLabel)}</span>` : ''}
            <span class="doc-tag doc-tag--unknown">Viewer unrecorded</span>
          </div>
          <div class="doc-unknown-title">${escapeHtml(build.title)}</div>
          <p class="doc-unknown-reason">${escapeHtml(build.unknownReason)}</p>
          ${build.bodyMarkdown ? `<div class="doc-prose doc-prose--muted">${renderRichText(build.bodyMarkdown)}</div>` : ''}
        </div>`
    }
    const formulasHtml = (build.formulas || []).map(f => renderFormulaBlock(f)).join('')
    const assetHtml = build.assetSrc
      ? `<figure class="doc-figure"><img src="${escapeHtml(relUrl(build.assetSrc))}" alt="${escapeHtml(build.title)}">${build.caption ? `<figcaption>${escapeHtml(build.caption)}</figcaption>` : ''}</figure>`
      : (build.caption ? `<p class="doc-caption">${escapeHtml(build.caption)}</p>` : '')
    const annHtml = build.annotations?.length
      ? `<div class="doc-annotations">${build.annotations.map(a => `
        <div class="doc-ann doc-ann--${escapeHtml(a.kind)}">
          <span class="doc-ann-label">${escapeHtml(a.label)}</span>
          ${a.excerpt ? `<blockquote class="doc-ann-excerpt">${renderRichText(a.excerpt)}</blockquote>` : ''}
          ${a.comment ? `<div class="doc-ann-comment">${renderRichText(a.comment)}</div>` : ''}
        </div>`).join('')}</div>`
      : ''
    return `
      <div class="doc-card-meta">
        <span class="doc-manuscript-badge">${escapeHtml(build.manuscript)}</span>
        ${build.pageLabel ? `<span class="doc-file-pill">${escapeHtml(build.pageLabel)}</span>` : ''}
        <span class="doc-tag doc-tag--${escapeHtml(build.status)}">${escapeHtml(build.status)}</span>
      </div>
      <h3 class="doc-card-title">${escapeHtml(build.title)}</h3>
      ${build.bodyMarkdown ? `<div class="doc-prose">${renderRichText(build.bodyMarkdown)}</div>` : ''}
      ${formulasHtml}
      ${assetHtml}
      ${annHtml}
    `
  }

  let lastBuildKey = ''
  let lastSourceKey = ''
  let lastCueKey = ''

  function render() {
    const state = resolveStateAt(manifest, appState.tSec)
    const cue = state.cue

    // Narration band
    if (cue) {
      els.cueIndex.textContent = `${state.cueIndex + 1} / ${manifest.cues.length}`
      els.cueTitle.textContent = cue.title
      if (lastCueKey !== `${cue.id}:${appState.activeSidePathId || ''}`) {
        els.cueText.innerHTML = renderRichText(cue.text)
        // Side path pills anchored at this cue
        els.sidepathBar.innerHTML = state.cueSidePaths.map(sp => {
          const active = appState.activeSidePathId === sp.id
          return `<button type="button" class="doc-side-pill${active ? ' is-active' : ''}" data-open-side="${escapeHtml(sp.id)}" title="${escapeHtml(sp.teaser || sp.title)}">
            <span class="doc-side-pill-kind">${escapeHtml(sideKindLabel(sp.kind))}</span>
            <span>${escapeHtml(sp.title)}</span>
          </button>`
        }).join('')
        lastCueKey = `${cue.id}:${appState.activeSidePathId || ''}`
      }
    }

    els.historicalClock.textContent = state.historicalLabel || ''
    if (state.isOmission && state.segment) {
      els.omissionBadge.hidden = false
      els.omissionBadge.textContent = `Omitted · ${state.segment.omittedDurationLabel || state.segment.label}`
      els.omissionBadge.title = state.segment.reason || ''
    } else {
      els.omissionBadge.hidden = true
    }

    // Pause-before-reveal prompt
    const pendingPauseCue = appState.pendingPauseCueId
      ? manifest.cues.find(c => c.id === appState.pendingPauseCueId)
      : null
    if (pendingPauseCue) {
      els.pauseGate.hidden = false
      els.pauseGatePrompt.textContent = pendingPauseCue.pauseLabel || `Paused before "${pendingPauseCue.title}"`
      els.pauseContinueBtn.textContent = `Reveal "${pendingPauseCue.title}" →`
    } else {
      els.pauseGate.hidden = true
    }

    // Exact return pill
    if (appState.offGuidedTrack && appState.guidedAnchor) {
      const anchorCue = manifest.cues.find(c => c.id === appState.guidedAnchor.cueId)
      els.returnBtn.hidden = false
      els.returnBtn.textContent = `↩ Return to guided moment (${formatClock(appState.guidedAnchor.tSec)}${anchorCue ? ` · ${anchorCue.title}` : ''})`
      els.scrubberAnchor.hidden = false
      els.scrubberAnchor.style.left = `${(appState.guidedAnchor.tSec / durationSec) * 100}%`
    } else {
      els.returnBtn.hidden = true
      els.scrubberAnchor.hidden = true
    }

    // Focus pane styling
    els.workspace.setAttribute('data-focus-pane', appState.focusPane)
    for (const tab of els.paneTabs) {
      const isSelected = tab.dataset.pane === appState.focusPane
      tab.setAttribute('aria-selected', isSelected ? 'true' : 'false')
      tab.classList.toggle('is-active', isSelected)
    }

    // Conversation pane (only rewrite when visible message count changes to keep scroll still!)
    els.convSub.textContent = `${state.visibleMessages.length} / ${manifest.conversation.length} curated turns`
    if (state.visibleMessages.length !== appState.lastRenderedMsgCount) {
      els.convList.innerHTML = state.visibleMessages.length
        ? state.visibleMessages.map(renderMessageCard).join('')
        : '<div class="doc-empty-card">No curated conversation turns before this timestamp.</div>'
      appState.lastRenderedMsgCount = state.visibleMessages.length
      if (!appState.userScrolledConversation) {
        els.convList.scrollTop = els.convList.scrollHeight
      }
    }

    // Visible Build pane + explicit Build Lag banner + Camera strip
    const b = state.visibleBuild
    els.buildSub.textContent = b ? `${b.revisionLabel}${b.pageLabel ? ` · ${b.pageLabel}` : ''}` : 'Unrecorded'
    if (state.buildLag?.active) {
      els.buildLagBanner.hidden = false
      const jumpBtn = state.buildLag.rendersAtSec != null
        ? `<button type="button" class="doc-inline-link" data-jump-render="${state.buildLag.rendersAtSec}">Jump to render (${formatClock(state.buildLag.rendersAtSec)}) →</button>`
        : ''
      els.buildLagBanner.innerHTML = `<span>${escapeHtml(state.buildLag.summary)}</span>${jumpBtn}`
    } else {
      els.buildLagBanner.hidden = true
      els.buildLagBanner.innerHTML = ''
    }

    const buildKey = b ? `${b.id}:${b.status}` : 'none'
    if (buildKey !== lastBuildKey) {
      els.buildBody.innerHTML = renderBuildCard(b)
      lastBuildKey = buildKey
    }

    const cam = state.camera
    if (!cam || cam.status === 'unknown') {
      els.cameraStrip.className = 'doc-camera-strip doc-camera-strip--unknown'
      els.cameraStrip.textContent = `Camera / viewport: unrecorded — ${cam?.unknownReason || 'Original viewport state was not archived.'}`
    } else {
      els.cameraStrip.className = 'doc-camera-strip'
      els.cameraStrip.textContent = `Camera (${cam.status}): ${cam.regionLabel || cam.focusPane}`
    }

    // Saved Source pane
    const rev = state.savedSource
    els.sourceSub.textContent = rev ? rev.revisionLabel : 'None saved'
    const sourceKey = rev ? rev.id : 'none'
    if (sourceKey !== lastSourceKey) {
      els.sourceBody.innerHTML = renderSourceCard(rev)
      lastSourceKey = sourceKey
    }

    // Side path drawer
    renderSidePathDrawer()

    // Scrubber & clocks
    const pct = (appState.tSec / durationSec) * 100
    els.scrubberFill.style.width = `${pct}%`
    els.scrubberThumb.style.left = `${pct}%`
    els.scrubberTrack.setAttribute('aria-valuenow', String(Math.round(appState.tSec)))
    els.curatedClock.textContent = `${formatClock(appState.tSec)} / ${formatClock(durationSec)}`
    els.segmentLabel.textContent = state.segment ? state.segment.label : ''
    els.btnPlay.textContent = appState.playing ? 'Pause' : 'Play'
    els.btnSpeed.textContent = `${appState.speed}×`

    // Highlight active cue in scrubber & transcript
    for (const dot of els.scrubberCues.querySelectorAll('.doc-cue-dot')) {
      dot.classList.toggle('is-active', dot.dataset.cueDot === cue?.id)
    }
    for (const card of els.transcriptList.querySelectorAll('.doc-tr-cue')) {
      card.classList.toggle('is-current', card.dataset.trCueCard === cue?.id)
    }

    syncUrlHash(state)
  }

  // Playback engine (guided clock OR synced <audio>)
  let rafId = null
  let lastFrameMs = null

  function pausePlayback() {
    appState.playing = false
    if (rafId !== null) {
      cancelAnimationFrame(rafId)
      rafId = null
    }
    lastFrameMs = null
    if (audioEl && !audioEl.paused) {
      audioEl.pause()
    }
  }

  function advanceTo(nextTSec, { fromGuidedClock = false } = {}) {
    const prevTSec = appState.tSec
    const clamped = clampTime(nextTSec, durationSec)

    if (fromGuidedClock) {
      const gate = findPauseGate(manifest, prevTSec, clamped, appState.clearedPauseCues)
      if (gate) {
        // Pause just BEFORE the reveal moment so the pivot message is genuinely held back!
        appState.tSec = Math.max(0, gate.tSec - 0.05)
        appState.pendingPauseCueId = gate.id
        pausePlayback()
        const st = resolveStateAt(manifest, appState.tSec)
        if (!appState.offGuidedTrack) {
          appState.guidedAnchor = { tSec: appState.tSec, cueId: st.cue?.id || null, focusPane: appState.focusPane }
        }
        render()
        return
      }
    }

    appState.tSec = clamped
    if (fromGuidedClock && !appState.offGuidedTrack) {
      const st = resolveStateAt(manifest, appState.tSec)
      if (st.cue?.focusPane) appState.focusPane = st.cue.focusPane
      appState.guidedAnchor = {
        tSec: appState.tSec,
        cueId: st.cue?.id || null,
        focusPane: appState.focusPane,
      }
    }
    if (clamped >= durationSec) {
      pausePlayback()
    }
    render()
  }

  function tick(nowMs) {
    if (!appState.playing) return
    if (audioEl && Number.isFinite(audioEl.currentTime)) {
      advanceTo(audioEl.currentTime, { fromGuidedClock: true })
    } else {
      if (lastFrameMs === null) lastFrameMs = nowMs
      const dtSec = Math.min(0.25, Math.max(0, (nowMs - lastFrameMs) / 1000)) * appState.speed
      lastFrameMs = nowMs
      advanceTo(appState.tSec + dtSec, { fromGuidedClock: true })
    }
    if (appState.playing) {
      rafId = requestAnimationFrame(tick)
    }
  }

  function startPlayback() {
    // At a pauseBefore gate, Play reveals and keeps going. The Reveal button only reveals.
    if (appState.pendingPauseCueId) revealPendingPause()
    if (appState.tSec >= durationSec - 0.05) {
      appState.tSec = 0
      appState.clearedPauseCues.clear()
    }
    appState.activeSidePathId = null
    appState.offGuidedTrack = false
    appState.playing = true
    lastFrameMs = null
    if (audioEl) {
      audioEl.playbackRate = appState.speed
      audioEl.currentTime = appState.tSec
      audioEl.play().catch(() => {})
    }
    render()
    rafId = requestAnimationFrame(tick)
  }

  function revealPendingPause() {
    const cue = manifest.cues.find(c => c.id === appState.pendingPauseCueId)
    appState.pendingPauseCueId = null
    if (cue) {
      appState.clearedPauseCues.add(cue.id)
      appState.tSec = cue.tSec
      appState.focusPane = cue.focusPane || appState.focusPane
      appState.guidedAnchor = { tSec: cue.tSec, cueId: cue.id, focusPane: appState.focusPane }
      appState.offGuidedTrack = false
      if (audioEl) audioEl.currentTime = cue.tSec
    }
    render()
  }

  function stepGuidedCue(delta) {
    pausePlayback()
    const st = resolveStateAt(manifest, appState.tSec)
    const curIdx = Math.max(0, st.cueIndex)
    const nextIdx = Math.max(0, Math.min(manifest.cues.length - 1, curIdx + delta))
    const target = manifest.cues[nextIdx]
    if (!target) return

    // Stepping forward onto an uncleared pauseBefore cue pauses right before reveal
    if (delta > 0 && target.pauseBefore && !appState.clearedPauseCues.has(target.id)) {
      appState.tSec = Math.max(0, target.tSec - 0.05)
      appState.pendingPauseCueId = target.id
      appState.activeSidePathId = null
      appState.offGuidedTrack = false
      appState.guidedAnchor = { tSec: appState.tSec, cueId: resolveStateAt(manifest, appState.tSec).cue?.id || null, focusPane: appState.focusPane }
      render()
      return
    }

    appState.pendingPauseCueId = null
    appState.activeSidePathId = null
    appState.offGuidedTrack = false
    appState.tSec = target.tSec
    appState.focusPane = target.focusPane || 'split'
    appState.guidedAnchor = { tSec: target.tSec, cueId: target.id, focusPane: appState.focusPane }
    if (audioEl) audioEl.currentTime = target.tSec
    render()
  }

  function returnToGuidedMoment() {
    if (!appState.guidedAnchor) return
    pausePlayback()
    appState.activeSidePathId = null
    appState.pendingPauseCueId = null
    appState.tSec = appState.guidedAnchor.tSec
    appState.focusPane = appState.guidedAnchor.focusPane || 'split'
    appState.offGuidedTrack = false
    appState.userScrolledConversation = false
    if (audioEl) audioEl.currentTime = appState.tSec
    render()
  }

  function openSidePath(sidePathId) {
    if (!sidePathMap.has(sidePathId)) return
    enterOffTrack('sidepath')
    appState.activeSidePathId = sidePathId
    render()
  }

  function scrubToTime(targetSec, { asOffTrack = true, focusPane = null } = {}) {
    if (asOffTrack) enterOffTrack('scrub')
    else pausePlayback()
    appState.pendingPauseCueId = null
    appState.activeSidePathId = null
    appState.tSec = clampTime(targetSec, durationSec)
    if (focusPane) appState.focusPane = focusPane
    if (audioEl) audioEl.currentTime = appState.tSec
    render()
  }

  // Event wiring
  els.btnPlay.addEventListener('click', () => {
    if (appState.playing) { pausePlayback(); render() }
    else startPlayback()
  })
  els.btnPrev.addEventListener('click', () => stepGuidedCue(-1))
  els.btnNext.addEventListener('click', () => stepGuidedCue(1))
  els.pauseContinueBtn.addEventListener('click', () => revealPendingPause())
  els.returnBtn.addEventListener('click', () => returnToGuidedMoment())
  els.spReturn.addEventListener('click', () => returnToGuidedMoment())
  els.spClose.addEventListener('click', () => {
    appState.activeSidePathId = null
    render()
  })

  const SPEEDS = [1, 1.5, 2]
  els.btnSpeed.addEventListener('click', () => {
    const next = SPEEDS[(SPEEDS.indexOf(appState.speed) + 1) % SPEEDS.length]
    appState.speed = next
    if (audioEl) audioEl.playbackRate = next
    render()
  })

  // Pane tabs
  for (const tab of els.paneTabs) {
    tab.addEventListener('click', () => {
      const pane = tab.dataset.pane
      if (!pane || pane === appState.focusPane) return
      captureGuidedAnchorIfOnTrack()
      appState.focusPane = pane
      appState.offGuidedTrack = true
      render()
    })
  }

  // Side-path pills & jump-to-render button
  els.sidepathBar.addEventListener('click', event => {
    const btn = event.target instanceof Element ? event.target.closest('[data-open-side]') : null
    if (!btn) return
    openSidePath(btn.getAttribute('data-open-side'))
  })
  els.buildLagBanner.addEventListener('click', event => {
    const btn = event.target instanceof Element ? event.target.closest('[data-jump-render]') : null
    if (!btn) return
    const targetSec = Number(btn.getAttribute('data-jump-render'))
    if (Number.isFinite(targetSec)) scrubToTime(targetSec, { asOffTrack: true })
  })

  // Cue dot activation via mouse click, keyboard Enter/Space, or programmatic click()
  els.scrubberCues.addEventListener('click', event => {
    const dot = event.target instanceof Element ? event.target.closest('[data-cue-dot]') : null
    if (!dot) return
    event.stopPropagation()
    const cue = manifest.cues.find(c => c.id === dot.getAttribute('data-cue-dot'))
    if (cue) scrubToTime(cue.tSec, { asOffTrack: true })
  })

  // Scrubber pointer/touch dragging
  function timeFromClientX(clientX) {
    const rect = els.scrubberTrack.getBoundingClientRect()
    if (!rect.width) return appState.tSec
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    return ratio * durationSec
  }
  let draggingScrubber = false
  els.scrubberTrack.addEventListener('pointerdown', event => {
    const dot = event.target instanceof Element ? event.target.closest('[data-cue-dot]') : null
    if (dot) return
    draggingScrubber = true
    els.scrubberTrack.setPointerCapture?.(event.pointerId)
    scrubToTime(timeFromClientX(event.clientX), { asOffTrack: true })
  })
  els.scrubberTrack.addEventListener('pointermove', event => {
    if (!draggingScrubber) return
    scrubToTime(timeFromClientX(event.clientX), { asOffTrack: true })
  })
  const stopDrag = () => { draggingScrubber = false }
  els.scrubberTrack.addEventListener('pointerup', stopDrag)
  els.scrubberTrack.addEventListener('pointercancel', stopDrag)

  // Transcript drawer & deep-link clicks
  function setTranscriptOpen(open) {
    appState.transcriptOpen = open
    els.transcriptDrawer.hidden = !open
    els.transcriptBtn?.setAttribute('aria-expanded', open ? 'true' : 'false')
  }
  els.transcriptBtn?.addEventListener('click', () => setTranscriptOpen(!appState.transcriptOpen))
  els.transcriptClose.addEventListener('click', () => setTranscriptOpen(false))

  els.transcriptList.addEventListener('click', event => {
    const sideLink = event.target instanceof Element ? event.target.closest('[data-tr-side]') : null
    if (sideLink) {
      event.preventDefault()
      const t = Number(sideLink.getAttribute('data-tr-jump-t'))
      if (Number.isFinite(t)) scrubToTime(t, { asOffTrack: true })
      openSidePath(sideLink.getAttribute('data-tr-side'))
      setTranscriptOpen(false)
      return
    }
    const link = event.target instanceof Element ? event.target.closest('[data-tr-jump-t]') : null
    if (!link) return
    event.preventDefault()
    const t = Number(link.getAttribute('data-tr-jump-t'))
    if (Number.isFinite(t)) {
      scrubToTime(t, { asOffTrack: true })
      setTranscriptOpen(false)
    }
  })

  // Direct hash navigation / browser back-forward
  window.addEventListener('hashchange', () => {
    if (window.location.hash === appState.lastHashWritten) return
    const decoded = decodeMomentLocation(manifest, { hash: window.location.hash, search: window.location.search })
    pausePlayback()
    appState.tSec = decoded.tSec
    appState.focusPane = decoded.focusPane || 'split'
    appState.activeSidePathId = decoded.sidePathId || null
    appState.pendingPauseCueId = null
    appState.guidedAnchor = anchorFromDecoded(decoded)
    appState.offGuidedTrack = Boolean(decoded.sidePathId)
    appState.userScrolledConversation = false
    if (audioEl) audioEl.currentTime = appState.tSec
    render()
  })

  // Keyboard shortcuts (Space, Left/Right, R, T, Escape)
  window.addEventListener('keydown', event => {
    const tag = event.target instanceof Element ? event.target.tagName : ''
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
    if (event.metaKey || event.ctrlKey || event.altKey) return

    if (event.key === ' ') {
      event.preventDefault()
      if (appState.playing) { pausePlayback(); render() }
      else startPlayback()
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      if (event.shiftKey) scrubToTime(appState.tSec + 5, { asOffTrack: true })
      else stepGuidedCue(1)
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault()
      if (event.shiftKey) scrubToTime(appState.tSec - 5, { asOffTrack: true })
      else stepGuidedCue(-1)
    } else if (event.key === 'r' || event.key === 'R') {
      if (appState.offGuidedTrack) {
        event.preventDefault()
        returnToGuidedMoment()
      }
    } else if (event.key === 't' || event.key === 'T') {
      event.preventDefault()
      setTranscriptOpen(!appState.transcriptOpen)
    } else if (event.key === 'Escape') {
      if (appState.activeSidePathId) {
        returnToGuidedMoment()
      } else if (appState.transcriptOpen) {
        setTranscriptOpen(false)
      }
    }
  })

  // Expose tiny read-only test handle for Playwright / verification without leaking internals
  window.__tldaDocumentary = {
    getState: () => ({
      tSec: appState.tSec,
      playing: appState.playing,
      focusPane: appState.focusPane,
      activeSidePathId: appState.activeSidePathId,
      offGuidedTrack: appState.offGuidedTrack,
      pendingPauseCueId: appState.pendingPauseCueId,
      guidedAnchor: { ...appState.guidedAnchor },
      resolved: resolveStateAt(manifest, appState.tSec),
    }),
    seek: t => scrubToTime(t, { asOffTrack: true }),
    step: delta => stepGuidedCue(delta),
    returnToGuided: () => returnToGuidedMoment(),
    revealPause: () => revealPendingPause(),
  }

  // Wait briefly if KaTeX defer script is still initializing, then render cleanly
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', render, { once: true })
  } else {
    render()
  }
}

boot()
