/**
 * Strict allowlist validator and normalizer for `tlda-documentary/v1` manifests.
 *
 * Security & privacy invariant:
 *   - Only explicitly listed fields are copied into the normalized output
 *     (unknown/extra properties such as raw logs, hidden reasoning, or inline
 *     evidence keys are dropped or rejected).
 *   - Local paths, worktree paths, private tailnet hosts, and raw-log dumps are
 *     rejected at compile time unless strictly separated from exported content.
 */

export const SCHEMA_VERSION = 'tlda-documentary/v1'

const VALID_SEGMENT_KINDS = new Set(['scene', 'omission'])
const VALID_FOCUS_PANES = new Set(['split', 'paper', 'source', 'conversation'])
const VALID_SPEAKER_ROLES = new Set(['human', 'agent', 'narrator'])
const VALID_MSG_KINDS = new Set(['paraphrase', 'excerpt', 'proposal', 'retrospective', 'note'])
const VALID_CLAIM_STATUS = new Set(['proposed', 'verified', 'open', 'retrospective'])
const VALID_SOURCE_STATUS = new Set(['saved', 'draft', 'proposal', 'not-yet-written', 'unknown'])
const VALID_BUILD_STATUS = new Set(['rendered', 'building', 'failed', 'unknown'])
const VALID_CAMERA_STATUS = new Set(['recorded', 'curated', 'unknown'])
const VALID_SIDE_KINDS = new Set(['branch', 'derivation', 'artifact', 'coda', 'notebook', 'notebook-link'])
const VALID_ANNOTATION_KINDS = new Set(['highlight', 'note', 'voice-note'])
const VALID_DIFF_KINDS = new Set(['ctx', 'add', 'del'])

const FORBIDDEN_TOP_KEYS = new Set([
  'rawLogs',
  'rawTranscript',
  'rawEvents',
  'hiddenReasoning',
  'thinking',
  'evidenceKey',
  'privateEvidence',
  'fullHistory',
  'databaseDump',
])

const FORBIDDEN_TEXT_PATTERNS = [
  { label: 'local macOS home path', re: /\/Users\/[A-Za-z0-9._-]+\// },
  { label: 'local Linux home path', re: /\/home\/[A-Za-z0-9._-]+\// },
  { label: 'private tailnet host', re: /\.ts\.net\b/i },
  { label: 'localhost URL', re: /https?:\/\/(?:localhost|127\.0\.0\.1)\b/i },
  { label: 'worktrees path', re: /\/worktrees\/[A-Za-z0-9._-]+/ },
  { label: 'internal fleet API path', re: /\/api\/(?:projects|fleet|playbacks)\// },
]

function asString(v, fallback = null) {
  if (typeof v === 'string') {
    const trimmed = v.trim()
    return trimmed.length ? trimmed : fallback
  }
  return fallback
}

function asNonEmptyString(v, field, errors) {
  if (typeof v !== 'string' || !v.trim()) {
    errors.push(`${field} must be a non-empty string`)
    return ''
  }
  return v.trim()
}

function asFiniteNumber(v, field, errors) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    errors.push(`${field} must be a finite number`)
    return 0
  }
  return v
}

function asEnum(v, allowed, fallback, field, errors) {
  if (v === undefined || v === null) return fallback
  if (typeof v === 'string' && allowed.has(v)) return v
  errors.push(`${field} must be one of [${[...allowed].join(', ')}], got ${JSON.stringify(v)}`)
  return fallback
}

function validateRelativeAssetPath(assetPath, field, errors) {
  if (assetPath === null || assetPath === undefined || assetPath === '') return null
  if (typeof assetPath !== 'string') {
    errors.push(`${field} must be a relative path string`)
    return null
  }
  const clean = assetPath.trim()
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(clean) || clean.startsWith('/') || clean.includes('..') || clean.includes('\\')) {
    errors.push(`${field} must be a safe relative path under the manifest directory (got ${JSON.stringify(clean)})`)
    return null
  }
  return clean.replace(/^\.\//, '')
}

function validateExternalLink(raw, field, errors) {
  if (raw === null || raw === undefined || raw === '') return null
  if (typeof raw === 'string') {
    const href = raw.trim()
    if (!/^https:\/\/[^\s]+$/i.test(href)) {
      errors.push(`${field} must be an https:// URL (got ${JSON.stringify(href)})`)
      return null
    }
    return { label: 'Open linked edition', href, note: null }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const href = asNonEmptyString(raw.href, `${field}.href`, errors)
    if (href && !/^https:\/\/[^\s]+$/i.test(href)) {
      errors.push(`${field}.href must be an https:// URL`)
      return null
    }
    return {
      label: asString(raw.label, 'Open external link'),
      href,
      note: asString(raw.note, null),
    }
  }
  errors.push(`${field} must be a URL string or { label, href, note } object`)
  return null
}

function scanForForbiddenContent(value, path, errors) {
  if (typeof value === 'string') {
    for (const { label, re } of FORBIDDEN_TEXT_PATTERNS) {
      if (re.test(value)) {
        errors.push(`Forbidden ${label} found in ${path}`)
      }
    }
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => scanForForbiddenContent(item, `${path}[${i}]`, errors))
    return
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_TOP_KEYS.has(k)) {
        errors.push(`Forbidden non-allowlisted field "${k}" found at ${path}.${k}`)
      }
      scanForForbiddenContent(v, `${path}.${k}`, errors)
    }
  }
}

function normalizeMessage(raw, index, durationSec, errors, prefix = 'conversation') {
  const field = `${prefix}[${index}]`
  if (!raw || typeof raw !== 'object') {
    errors.push(`${field} must be an object`)
    return null
  }
  const id = asNonEmptyString(raw.id, `${field}.id`, errors)
  const tSec = asFiniteNumber(raw.tSec, `${field}.tSec`, errors)
  if (tSec < 0 || tSec > durationSec) {
    errors.push(`${field}.tSec (${tSec}) must be within [0, ${durationSec}]`)
  }
  const formulas = Array.isArray(raw.formulas)
    ? raw.formulas.filter(f => typeof f === 'string' && f.trim()).map(f => f.trim())
    : []
  return {
    id,
    tSec,
    historicalIso: asString(raw.historicalIso, null),
    historicalLabel: asString(raw.historicalLabel, null),
    speaker: asNonEmptyString(raw.speaker, `${field}.speaker`, errors),
    speakerRole: asEnum(raw.speakerRole, VALID_SPEAKER_ROLES, 'human', `${field}.speakerRole`, errors),
    to: asString(raw.to, null),
    kind: asEnum(raw.kind, VALID_MSG_KINDS, 'paraphrase', `${field}.kind`, errors),
    claimStatus: asEnum(raw.claimStatus, VALID_CLAIM_STATUS, 'open', `${field}.claimStatus`, errors),
    text: asNonEmptyString(raw.text, `${field}.text`, errors),
    formulas,
    isPivot: Boolean(raw.isPivot),
  }
}

/**
 * Validate and normalize an authored `tlda-documentary/v1` manifest.
 * Returns `{ ok, errors, manifest, assetPaths }`.
 * Drops any unallowlisted extra properties and hard-fails on privacy violations.
 */
export function validateAndNormalizeManifest(raw) {
  const errors = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['Manifest root must be a JSON object'], manifest: null, assetPaths: [] }
  }

  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_TOP_KEYS.has(key)) {
      errors.push(`Forbidden top-level field "${key}" must be kept out of manifest.json (store private evidence in a separate sibling evidence-key file)`)
    }
  }

  if (raw.schema !== SCHEMA_VERSION) {
    errors.push(`schema must be "${SCHEMA_VERSION}", got ${JSON.stringify(raw.schema)}`)
  }

  const assetSet = new Set()
  const trackAsset = rel => {
    if (rel) assetSet.add(rel)
    return rel
  }

  const id = asNonEmptyString(raw.id, 'id', errors)
  const title = asNonEmptyString(raw.title, 'title', errors)
  const subtitle = asString(raw.subtitle, null)
  const author = asString(raw.author, null)
  const dateLabel = asString(raw.dateLabel, null)
  const visibility = asString(raw.visibility, 'private-prototype')
  const disclaimer = asString(raw.disclaimer, null)

  let audio = null
  if (raw.audio !== null && raw.audio !== undefined) {
    if (typeof raw.audio !== 'object' || Array.isArray(raw.audio)) {
      errors.push('audio must be null or an object { src, durationSec? }')
    } else {
      const src = trackAsset(validateRelativeAssetPath(raw.audio.src, 'audio.src', errors))
      const durationSec = raw.audio.durationSec != null ? asFiniteNumber(raw.audio.durationSec, 'audio.durationSec', errors) : null
      if (src) audio = { src, durationSec }
    }
  }

  // Timeline
  const rawTimeline = raw.timeline
  if (!rawTimeline || typeof rawTimeline !== 'object') {
    errors.push('timeline is required')
  }
  const durationSec = rawTimeline ? asFiniteNumber(rawTimeline.durationSec, 'timeline.durationSec', errors) : 0
  if (durationSec <= 0) errors.push('timeline.durationSec must be > 0')

  const segments = []
  const rawSegments = Array.isArray(rawTimeline?.segments) ? rawTimeline.segments : []
  if (!rawSegments.length) errors.push('timeline.segments must contain at least one segment')
  for (let i = 0; i < rawSegments.length; i++) {
    const s = rawSegments[i]
    const f = `timeline.segments[${i}]`
    if (!s || typeof s !== 'object') { errors.push(`${f} must be an object`); continue }
    const segId = asNonEmptyString(s.id, `${f}.id`, errors)
    const kind = asEnum(s.kind, VALID_SEGMENT_KINDS, 'scene', `${f}.kind`, errors)
    const curatedStartSec = asFiniteNumber(s.curatedStartSec, `${f}.curatedStartSec`, errors)
    const curatedEndSec = asFiniteNumber(s.curatedEndSec, `${f}.curatedEndSec`, errors)
    if (curatedStartSec < 0 || curatedEndSec <= curatedStartSec || curatedEndSec > durationSec) {
      errors.push(`${f} curated bounds [${curatedStartSec}, ${curatedEndSec}] invalid for duration ${durationSec}`)
    }
    segments.push({
      id: segId,
      kind,
      label: asNonEmptyString(s.label, `${f}.label`, errors),
      curatedStartSec,
      curatedEndSec,
      historicalStartIso: asString(s.historicalStartIso, null),
      historicalEndIso: asString(s.historicalEndIso, null),
      historicalLabel: asString(s.historicalLabel, null),
      speedLabel: asString(s.speedLabel, null),
      omittedDurationLabel: asString(s.omittedDurationLabel, null),
      reason: asString(s.reason, null),
    })
  }
  segments.sort((a, b) => a.curatedStartSec - b.curatedStartSec)

  // Cues
  const cues = []
  const cueIds = new Set()
  const rawCues = Array.isArray(raw.cues) ? raw.cues : []
  if (!rawCues.length) errors.push('cues must contain at least one guided cue')
  for (let i = 0; i < rawCues.length; i++) {
    const c = rawCues[i]
    const f = `cues[${i}]`
    if (!c || typeof c !== 'object') { errors.push(`${f} must be an object`); continue }
    const cueId = asNonEmptyString(c.id, `${f}.id`, errors)
    if (cueIds.has(cueId)) errors.push(`Duplicate cue id "${cueId}"`)
    cueIds.add(cueId)
    const tSec = asFiniteNumber(c.tSec, `${f}.tSec`, errors)
    const endSec = c.endSec != null ? asFiniteNumber(c.endSec, `${f}.endSec`, errors) : null
    if (tSec < 0 || tSec > durationSec) errors.push(`${f}.tSec (${tSec}) out of [0, ${durationSec}]`)
    cues.push({
      id: cueId,
      tSec,
      endSec,
      title: asNonEmptyString(c.title, `${f}.title`, errors),
      historicalIso: asString(c.historicalIso, null),
      historicalLabel: asString(c.historicalLabel, null),
      speaker: asString(c.speaker, 'Narrator'),
      text: asNonEmptyString(c.text, `${f}.text`, errors),
      focusPane: asEnum(c.focusPane, VALID_FOCUS_PANES, 'split', `${f}.focusPane`, errors),
      pauseBefore: Boolean(c.pauseBefore),
      pauseLabel: asString(c.pauseLabel, null),
      sidePathIds: Array.isArray(c.sidePathIds) ? c.sidePathIds.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()) : [],
      // Note: opaque evidenceRef is deliberately stripped from public export unless safe opaque token;
      // keeping only non-locator id or omitting it ensures no private message ID leaks.
    })
  }
  cues.sort((a, b) => a.tSec - b.tSec)

  // Fill implicit endSec from next cue / duration
  for (let i = 0; i < cues.length; i++) {
    if (cues[i].endSec === null) {
      cues[i].endSec = i + 1 < cues.length ? cues[i + 1].tSec : durationSec
    }
  }

  // History 1: Conversation
  const conversation = []
  const rawConv = Array.isArray(raw.conversation) ? raw.conversation : []
  for (let i = 0; i < rawConv.length; i++) {
    const m = normalizeMessage(rawConv[i], i, durationSec, errors, 'conversation')
    if (m) conversation.push(m)
  }
  conversation.sort((a, b) => a.tSec - b.tSec)

  // History 2: Source revisions
  const sourceRevisions = []
  const sourceRevIds = new Set()
  const rawSources = Array.isArray(raw.sourceRevisions) ? raw.sourceRevisions : []
  for (let i = 0; i < rawSources.length; i++) {
    const r = rawSources[i]
    const f = `sourceRevisions[${i}]`
    if (!r || typeof r !== 'object') { errors.push(`${f} must be an object`); continue }
    const revId = asNonEmptyString(r.id, `${f}.id`, errors)
    sourceRevIds.add(revId)
    const savedAtSec = asFiniteNumber(r.savedAtSec, `${f}.savedAtSec`, errors)
    const status = asEnum(r.status, VALID_SOURCE_STATUS, 'saved', `${f}.status`, errors)
    const diffLines = Array.isArray(r.diffLines)
      ? r.diffLines
        .filter(d => d && typeof d === 'object' && typeof d.text === 'string')
        .map((d, j) => ({
          kind: asEnum(d.kind, VALID_DIFF_KINDS, 'ctx', `${f}.diffLines[${j}].kind`, errors),
          text: d.text,
        }))
      : []
    sourceRevisions.push({
      id: revId,
      savedAtSec,
      savedHistoricalIso: asString(r.savedHistoricalIso, null),
      manuscript: asNonEmptyString(r.manuscript, `${f}.manuscript`, errors),
      revisionLabel: asNonEmptyString(r.revisionLabel, `${f}.revisionLabel`, errors),
      file: asString(r.file, null),
      lineRange: asString(r.lineRange, null),
      title: asNonEmptyString(r.title, `${f}.title`, errors),
      status,
      summary: asString(r.summary, null),
      latexExcerpt: typeof r.latexExcerpt === 'string' && r.latexExcerpt.trim() ? r.latexExcerpt : null,
      diffLines,
      unknownReason: asString(r.unknownReason, null),
    })
  }
  sourceRevisions.sort((a, b) => a.savedAtSec - b.savedAtSec)

  // History 3: Visible builds
  const builds = []
  const buildIds = new Set()
  const rawBuilds = Array.isArray(raw.builds) ? raw.builds : []
  for (let i = 0; i < rawBuilds.length; i++) {
    const b = rawBuilds[i]
    const f = `builds[${i}]`
    if (!b || typeof b !== 'object') { errors.push(`${f} must be an object`); continue }
    const bId = asNonEmptyString(b.id, `${f}.id`, errors)
    buildIds.add(bId)
    const visibleAtSec = asFiniteNumber(b.visibleAtSec, `${f}.visibleAtSec`, errors)
    const status = asEnum(b.status, VALID_BUILD_STATUS, 'rendered', `${f}.status`, errors)
    const sourceRevisionId = asString(b.sourceRevisionId, null)
    if (sourceRevisionId && !sourceRevIds.has(sourceRevisionId)) {
      errors.push(`${f}.sourceRevisionId "${sourceRevisionId}" does not match any sourceRevisions[].id`)
    }
    const unknownReason = asString(b.unknownReason, null)
    if (status === 'unknown' && !unknownReason) {
      errors.push(`${f}.unknownReason is required when status === "unknown"`)
    }
    const annotations = Array.isArray(b.annotations)
      ? b.annotations
        .filter(a => a && typeof a === 'object')
        .map((a, j) => ({
          kind: asEnum(a.kind, VALID_ANNOTATION_KINDS, 'note', `${f}.annotations[${j}].kind`, errors),
          label: asString(a.label, 'Annotation'),
          excerpt: asString(a.excerpt, null),
          comment: asString(a.comment, null),
        }))
      : []
    const formulas = Array.isArray(b.formulas)
      ? b.formulas.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim())
      : []
    const assetSrc = trackAsset(validateRelativeAssetPath(b.assetSrc, `${f}.assetSrc`, errors))
    builds.push({
      id: bId,
      visibleAtSec,
      visibleHistoricalIso: asString(b.visibleHistoricalIso, null),
      sourceRevisionId,
      manuscript: asNonEmptyString(b.manuscript, `${f}.manuscript`, errors),
      revisionLabel: asNonEmptyString(b.revisionLabel, `${f}.revisionLabel`, errors),
      pageLabel: asString(b.pageLabel, null),
      status,
      unknownReason,
      title: asNonEmptyString(b.title, `${f}.title`, errors),
      bodyMarkdown: asString(b.bodyMarkdown, null),
      formulas,
      assetSrc,
      caption: asString(b.caption, null),
      annotations,
    })
  }
  builds.sort((a, b) => a.visibleAtSec - b.visibleAtSec)

  // History 4: Cameras
  const cameras = []
  const rawCameras = Array.isArray(raw.cameras) ? raw.cameras : []
  for (let i = 0; i < rawCameras.length; i++) {
    const cam = rawCameras[i]
    const f = `cameras[${i}]`
    if (!cam || typeof cam !== 'object') { errors.push(`${f} must be an object`); continue }
    const camId = asNonEmptyString(cam.id, `${f}.id`, errors)
    const tSec = asFiniteNumber(cam.tSec, `${f}.tSec`, errors)
    const status = asEnum(cam.status, VALID_CAMERA_STATUS, 'unknown', `${f}.status`, errors)
    const unknownReason = asString(cam.unknownReason, null)
    if (status === 'unknown' && !unknownReason) {
      errors.push(`${f}.unknownReason is required when status === "unknown"`)
    }
    cameras.push({
      id: camId,
      tSec,
      status,
      unknownReason,
      focusPane: asEnum(cam.focusPane, VALID_FOCUS_PANES, 'split', `${f}.focusPane`, errors),
      regionLabel: asString(cam.regionLabel, null),
    })
  }
  cameras.sort((a, b) => a.tSec - b.tSec)

  // Side paths
  const sidePaths = []
  const sidePathIds = new Set()
  const rawSides = Array.isArray(raw.sidePaths) ? raw.sidePaths : []
  for (let i = 0; i < rawSides.length; i++) {
    const sp = rawSides[i]
    const f = `sidePaths[${i}]`
    if (!sp || typeof sp !== 'object') { errors.push(`${f} must be an object`); continue }
    const spId = asNonEmptyString(sp.id, `${f}.id`, errors)
    if (sidePathIds.has(spId)) errors.push(`Duplicate sidePath id "${spId}"`)
    sidePathIds.add(spId)
    const anchorCueId = asNonEmptyString(sp.anchorCueId, `${f}.anchorCueId`, errors)
    if (anchorCueId && !cueIds.has(anchorCueId)) {
      errors.push(`${f}.anchorCueId "${anchorCueId}" does not match any cues[].id`)
    }
    const sourceRevisionId = asString(sp.sourceRevisionId, null)
    if (sourceRevisionId && !sourceRevIds.has(sourceRevisionId)) {
      errors.push(`${f}.sourceRevisionId "${sourceRevisionId}" does not match any sourceRevisions[].id`)
    }
    const buildId = asString(sp.buildId, null)
    if (buildId && !buildIds.has(buildId)) {
      errors.push(`${f}.buildId "${buildId}" does not match any builds[].id`)
    }
    const formulas = Array.isArray(sp.formulas)
      ? sp.formulas.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim())
      : []
    const messages = Array.isArray(sp.messages)
      ? sp.messages.map((m, j) => normalizeMessage(m, j, durationSec, errors, `${f}.messages`)).filter(Boolean)
      : []
    const assetSrc = trackAsset(validateRelativeAssetPath(sp.assetSrc, `${f}.assetSrc`, errors))
    sidePaths.push({
      id: spId,
      title: asNonEmptyString(sp.title, `${f}.title`, errors),
      teaser: asString(sp.teaser, null),
      kind: asEnum(sp.kind, VALID_SIDE_KINDS, 'branch', `${f}.kind`, errors),
      anchorCueId,
      historicalLabel: asString(sp.historicalLabel, null),
      claimStatus: asEnum(sp.claimStatus, VALID_CLAIM_STATUS, 'open', `${f}.claimStatus`, errors),
      bodyMarkdown: asString(sp.bodyMarkdown, null),
      formulas,
      messages,
      sourceRevisionId,
      buildId,
      assetSrc,
      externalLink: validateExternalLink(sp.externalLink, `${f}.externalLink`, errors),
    })
  }

  // Validate cue sidePathIds references
  for (const cue of cues) {
    for (const spId of cue.sidePathIds) {
      if (!sidePathIds.has(spId)) {
        errors.push(`cues[${cue.id}].sidePathIds references unknown sidePath "${spId}"`)
      }
    }
  }

  const normalized = {
    schema: SCHEMA_VERSION,
    id,
    title,
    subtitle,
    author,
    dateLabel,
    visibility,
    disclaimer,
    audio,
    timeline: {
      durationSec,
      segments,
    },
    cues,
    conversation,
    sourceRevisions,
    builds,
    cameras,
    sidePaths,
  }

  // Scan the normalized allowlisted artifact for forbidden local paths / private hosts
  scanForForbiddenContent(normalized, 'manifest', errors)

  return {
    ok: errors.length === 0,
    errors,
    manifest: errors.length === 0 ? normalized : null,
    assetPaths: [...assetSet],
  }
}
