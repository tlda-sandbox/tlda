// Markdown for the chat cards the browser draws from event metadata.
//
// `FleetChatShape`'s `rawItems` branches on an event and emits a card whose
// content comes out of `metadata`, not out of `text`. A thread read formats
// `text`, so those fields were absent from it: the server writes a build card's
// text as the single line `Build <hash> — <doc>` (`unified-server.mjs`, the
// `build-card` branch) and puts the errors, warnings, summary, lint findings
// and source list in metadata, where nothing downstream of the browser read
// them.
//
// This lives beside `chat-render.mjs` and `activity-render.mjs` deliberately.
// The HTML and the Markdown have to say the same thing, and the way that stops
// being true is the two emitters sitting in different parts of the tree. Field
// order follows the browser body order -- failure, last good, errors, warnings,
// summary, lint, sources -- so a reader comparing the two surfaces is comparing
// the same sequence, with recorded-but-undrawn fields after it.
//
// Nothing here truncates. The caller owns any budget it has (a tool reply caps
// itself; a file export does not), and a cap applied here would be invisible to
// both.
//
// Scope: build, plan, kill-session and interrupt -- the four `rawItems`
// branches whose content is metadata the text does not carry. The activity
// branch has its own renderer and its own formatter and is not handled here.
import { buildFailureRetentionText } from './build-failure-retention.mjs'

const bullet = (value) => `- ${String(value).replace(/\n/g, '\n  ')}`

// `errors`, `warnings` and `lintFindings` are written by several producers and
// each has carried both shapes -- an object with a message and a bare string.
// The browser reads `e.message || String(e)`; so does this.
const messageOf = (entry) => {
  if (entry == null) return ''
  if (typeof entry === 'string') return entry
  return String(entry.message ?? entry.text ?? JSON.stringify(entry))
}

const placeOf = (entry) => {
  // TeX names the file by its place in the build's own temporary copy.
  const file = String(entry?.file ?? '').replace(/^\/.*?\/source\//, '')
  const place = [file, entry?.line].filter(part => part != null && part !== '').join(':')
  return !place ? '' : file ? `${place}: ` : `line ${place}: `
}

// What an agent reads in inbox() and thread(): one line when nothing is wrong,
// and otherwise what is wrong and where.
function buildResultBrief(metadata) {
  const {
    name, hash, lintFindings = [], mirrorFailed, buildFailed, buildCancelled, katexError,
    runtimeError, runtimeErrorKind, errors = [], warnings = [],
    lastBuildSuccess, lastMirrorSuccess, unresolved, documents = [],
  } = metadata

  const failure = buildFailed || mirrorFailed || katexError || runtimeError
  const pages = documents.map(doc => `[${doc.name}](/docs/${encodeURIComponent(name)}/${encodeURIComponent(doc.name)}.pdf) ${doc.pages}`)

  // Nothing wrong is said in words, or the reader goes and asks. The source list
  // and the per-section line counts are left out: they were most of the card.
  let title = `Build \`${hash}\` — ${name}`
  if (buildCancelled) title = `Build cancelled — ${name}`
  else if (buildFailed) title = `Build failed — ${name}`
  else if (katexError) title = `Math failed to render — ${name}`
  else if (runtimeError) title = `${runtimeErrorKind === 'capability' ? 'Document capability failed' : 'Runtime error'} — ${name}`
  // Cards from before `unresolved` was recorded cannot claim there were none.
  const clean = !failure && !buildCancelled && !errors.length && !warnings.length && Array.isArray(unresolved) && !unresolved.length
  const lines = [[`**🔨 ${title}**`, clean ? 'no errors' : '', failure || buildCancelled ? '' : pages.length ? `pages in the reader: ${pages.join(', ')}` : ''].filter(Boolean).join(' · ')]

  if (failure) lines.push('', failure)
  if (buildFailed) lines.push('', buildFailureRetentionText(lastBuildSuccess))
  if (errors.length) lines.push('', 'Errors:', ...errors.map(e => bullet(placeOf(e) + messageOf(e))))
  if (unresolved?.length) {
    const more = unresolved.length - 10
    lines.push('', `Unresolved, printed as question marks: ${unresolved.slice(0, 10).join(', ')}${more > 0 ? ` and ${more} more` : ''}`)
  }
  if (warnings.length) lines.push('', 'Warnings:', ...warnings.map(w => bullet(placeOf(w) + messageOf(w))))
  if (lintFindings.length) lines.push('', 'Lint findings:', ...lintFindings.map(f => bullet(messageOf(f))))
  // `lastBuildSuccess` reaches the retention sentence above only when the build
  // itself failed; on a mirror, math or runtime failure it is said here.
  if (failure && lastBuildSuccess && !buildFailed) lines.push('', `Last successful build: ${lastBuildSuccess}`)
  if (mirrorFailed && lastMirrorSuccess) lines.push('', `Last mirror success: ${lastMirrorSuccess}`)

  return lines.join('\n')
}

function buildResultMarkdown(metadata) {
  const {
    name, hash, summary, lintFindings = [], mirrorFailed, buildFailed, buildCancelled, katexError,
    runtimeError, runtimeErrorKind, errors = [], warnings = [],
    buildFiles, lastBuildSuccess, lastMirrorSuccess,
  } = metadata

  const title = buildCancelled
    ? `Build cancelled — ${name}`
    : buildFailed
    ? `Build failed — ${name}`
    : katexError
    ? `Math failed to render — ${name}`
    : runtimeError
    ? `${runtimeErrorKind === 'capability' ? 'Document capability failed' : 'Runtime error'} — ${name}`
    : `Build \`${hash}\` — ${name}`

  const lines = [`**🔨 ${title}**`]

  // The counts sit on the header because in the browser the header is the whole
  // card until somebody opens it, so a count that appears only once the body is
  // open cannot help a reader decide whether to open it.
  const badges = []
  if (lintFindings.length) badges.push(`${lintFindings.length} finding${lintFindings.length === 1 ? '' : 's'}`)
  if (warnings.length) badges.push(`${warnings.length} warning${warnings.length === 1 ? '' : 's'}`)
  if (badges.length) lines.push(`  _${badges.join(' · ')}_`)

  const failure = buildFailed || mirrorFailed || katexError || runtimeError
  if (failure) lines.push('', failure)
  if (buildFailed) lines.push('', buildFailureRetentionText(lastBuildSuccess))

  if (errors.length) lines.push('', 'Errors:', ...errors.map(e => bullet(messageOf(e))))
  if (warnings.length) lines.push('', 'Warnings:', ...warnings.map(w => bullet(messageOf(w))))
  if (summary) lines.push('', summary)
  if (lintFindings.length) lines.push('', 'Lint findings:', ...lintFindings.map(f => bullet(messageOf(f))))

  // Whole paths, where the card shows basenames. The card answers "is this a
  // build of the thing I just changed" for someone who knows the project; an
  // export is read by someone who does not, and the path is recorded.
  const sourceFiles = Array.isArray(buildFiles) ? buildFiles : []
  if (sourceFiles.length) {
    lines.push('', `From ${sourceFiles.length} source file${sourceFiles.length === 1 ? '' : 's'}:`, ...sourceFiles.map(bullet))
  }
  // Recorded on the card and not drawn by it, so preserved rather than dropped.
  // `lastBuildSuccess` reaches the retention sentence above only when the build
  // itself failed, so on a mirror, math or runtime failure a recorded last-good
  // timestamp has nowhere else to appear.
  if (lastBuildSuccess && !buildFailed) lines.push('', `Last successful build: ${lastBuildSuccess}`)
  if (lastMirrorSuccess) lines.push('', `Last mirror success: ${lastMirrorSuccess}`)

  return lines.join('\n')
}

// A plan's body is the message text, so the caller prints it. What the card
// adds is who the plan is from, which answer it has had, and the three choices
// standing against it.
//
// The response is DERIVED, not stored: there is no `_planResponse` on the
// record. `convert-chat-event.mjs` builds it for the browser out of the fields
// that are recorded -- `rejectedAt`, `approvedAt` and `mode` -- and the same
// three fields are read here, so both surfaces answer from the record rather
// than from each other.
function planApprovalMarkdown(metadata, { fromLabel }) {
  const response = metadata?.rejectedAt
    ? 'rejected'
    : metadata?.approvedAt
    ? (metadata?.mode === 'supervised' ? 'supervised' : 'approved')
    : ''
  const who = metadata?.agentLabel || fromLabel
  const state = response ? ` — ${response}` : ' — awaiting an answer'
  // The buttons are controls and cannot be worked from a transcript, but their
  // labels are part of what is on the screen: they say what the choices ARE,
  // which is not recoverable from the plan text.
  return [
    `**📋 Plan from ${who}${state}**`,
    '  _choices: ✓ Auto · ✓ Supervised · ✗_',
  ].join('\n')
}

/**
 * The card an event draws in chat, or null when it draws none.
 *
 * Shape is `{ markdown, textIsRedundant }`. The recorded text is kept beside the
 * card unless it is byte-for-byte the card itself, which is the only form of
 * redundancy that can be established without deciding what the text means. A
 * card is a reconstruction from metadata; the text is what was recorded. Where
 * they disagree, both are reported and the reader resolves it.
 *
 * Returning null rather than an empty string is the other half of the contract:
 * the caller can tell "this event has no card" from "this event has a card that
 * came out blank", and only the second is a defect worth seeing.
 *
 * `fromLabel` and `recipientLabels` are passed in because naming an agent is
 * the caller's job -- a thread read holds the name each id carried at send
 * time, and resolving it here would reach for the present roster and print
 * today's names onto old rows.
 */
export function chatCardMarkdown(event, metadata, { fromLabel = '', recipientLabels = [], brief = false } = {}) {
  const meta = metadata || {}
  const type = event?.type || ''

  let markdown = null
  if (meta.type === 'build_result') {
    markdown = brief ? buildResultBrief(meta) : buildResultMarkdown(meta)
  } else if (type === 'plan_approval' || event?._evType === 'plan_approval') {
    markdown = planApprovalMarkdown(meta, { fromLabel: fromLabel || event?.from || 'an agent' })
  } else if (type === 'kill-session') {
    const by = meta.requested_by ? ` by ${fromLabel || meta.requested_by}` : ''
    markdown = `**⚡ Session killed: ${recipientLabels[0] || event?.recipients?.[0] || 'unknown'}${by}**`
  } else if (type === 'interrupt') {
    markdown = `**⏸ Interrupted: ${recipientLabels[0] || event?.recipients?.[0] || 'unknown'}**`
  }
  if (markdown == null) return null

  const text = String(event?.text ?? '').trim()
  // The server words a build's text as the card's title, or its failure under
  // one. Any other text says something the card does not, and is kept.
  const failure = meta.buildFailed || meta.mirrorFailed || meta.katexError
  const repeatsTitle = brief && meta.type === 'build_result'
    && (text === `Build ${meta.hash} — ${meta.name}` || text === `Build cancelled — ${meta.name}`
      || (!!failure && text.includes(`— ${meta.name}`) && text.endsWith(`: ${failure}`)))
  return { markdown, textIsRedundant: !text || text === markdown || repeatsTitle }
}
