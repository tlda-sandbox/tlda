import { spawnSync } from 'node:child_process'
import { basename } from 'node:path'

// Narrow rules are for feature-local changes. Everything else, including
// shared startup, CSS, services, storage and the check runner, takes all checks.
const rules = [
  [/^(?:docs\/.+|README|tests\/release-checks\/README)\.md$/, ''],
  [/^src\/voice(?:Transitions|-indicator|BackendProbe)?\.(?:mjs|ts)$/, 'voice'],
  [/^src\/shapes\/(?:agent-panel-filter(?:-reader)?|useAgentPanelFilter|FleetAgentDirectoryRow|fleet-agent-panel-order|fleet-agent-filter-choices)\.[^.]+$/, 'agents'],
  [/^src\/shapes\/(?:FleetAgentsShape|FleetAgentDirectoryModel|AgentPanelFilterPicker)\.[^.]+$/, 'agents actions panels layout'],
  [/^src\/shapes\/(?:ChatComposer|ComposerField|voiceTranscriptPage)\.[^.]+$/, 'voice actions panels'],
  [/^src\/overlays\/fleet-hud-wheel\.ts$/, 'actions scroll'],
  [/^src\/shapes\/(?:chatGestureFollowIntent|chatScrollIntent|chatScrollDetectors|chatViewportAnchor|chatVirtuosoIndex)\.mjs$/, 'actions cards'],
  [/^src\/shapes\/(?:ConversationalChatChrome|floatingCollapseController|anchoredScrollPhysics)\.[^.]+$/, 'actions cards layout scroll'],
  [/^src\/overlays\/ShadowHistoryOverlay\.tsx$/, 'history reading'],
  [/^src\/(?:MessageList|shapes\/FleetChatShape)\.tsx$/, 'actions cards panels layout voice front scroll'],
  [/^src\/fleet\/(?:chat-card-markdown|chat-render|chat-image-retry)\.mjs$/, 'cards actions links'],
  [/^src\/shapes\/(?:svgPageLinks|useNoteLinks|LeanReadingLinks)\.[^.]+$/, 'links reading lean'],
  [/^src\/shapes\/DocVersionShape\.tsx$/, 'history reading links'],
  [/^src\/(?:anchorCluster|highlightStroke|noteSourceAnchor|synctexAnchor|htmlSourceAnchors)\.ts$/, 'marks reading history'],
  [/^src\/shapes\/PiecewiseStrokes\.tsx$/, 'marks reading'],
  [/^src\/notebook-index\/(?:NotebookIndex|NotebookCompare|notebookData|compare|main)\.[^.]+$/, 'notebook front links'],
  [/^src\/classroom\/(?:ClassroomSettings|ClassroomIdentityBadge|ClassroomNavigation|GradebookWorkspace|StudentWork)\.[^.]+$/, 'classroom settings'],
]

// Registration in a document or a HUD is different from editing the
// container itself. Keep each exception scoped to one imported module.
const consumers = {
  FleetAgentsShape: {
    'src/SvgDocument.tsx': 'agents layout panels',
    'src/shapes/FleetSearchShape.tsx': 'agents actions panels',
    'src/shapes/FleetInboxShape.tsx': 'agents actions panels',
    'src/shapes/FleetChatShape.tsx': 'agents actions panels front',
  },
  FleetChatShape: {
    'src/SvgDocument.tsx': 'layout panels',
    'src/overlays/FleetHUD.tsx': 'actions panels scroll',
    'src/shapes/FleetSearchShape.tsx': 'actions cards',
    'src/fleet/StandaloneChatPanel.tsx': 'front',
    'src/shapes/MiniChatShape.tsx': 'actions panels',
  },
  ShadowHistoryOverlay: { 'src/SvgDocument.tsx': 'history reading' },
  useNoteLinks: {
    'src/shapes/MathNoteShape.tsx': 'links reading',
    'src/shapes/FleetInboxShape.tsx': 'links actions panels',
  },
}

const required = ['chat', 'end', 'writing']
const full = (checks, reason) => ({ checks, reasons: ['Full suite because ' + reason] })

export function chooseChecks(files, all, imported = new Map()) {
  const selected = new Set(required)
  const reasons = ['Always run ' + required.join(', ')]
  for (const file of files) {
    const source = file.replace(/\.(?:test|spec)\./, '.')
    const match = rules.find(([pattern]) => pattern.test(source))
    if (!match) return full(all, file + ' has no narrow rule')
    if (match[1]) for (const name of match[1].split(' ')) selected.add(name)
    reasons.push(file + (match[1] ? ' adds ' + match[1] : ' is documentation'))
  }
  for (const [file, checks] of imported) {
    for (const name of checks.split(' ')) selected.add(name)
    reasons.push(file + ' imports the changed module and adds ' + checks)
  }
  for (const name of selected) {
    if (!all.includes(name)) return full(all, 'the candidate has no ' + name + ' check')
  }
  return { checks: all.filter(name => selected.has(name)), reasons }
}

export function affectedChecks(repo, base, candidate, all) {
  const git = (args, allowEmpty = false) => {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
    if (allowEmpty && result.status === 1) return ''
    if (result.status !== 0) throw new Error(result.error?.message || result.stderr.trim() || 'Git comparison failed')
    return result.stdout
  }
  if (!base) return full(all, 'the last verified release is unknown')
  try {
    const from = git(['rev-parse', '--verify', '--end-of-options', base + '^{commit}']).trim()
    // A rename is both the loss of the old path and the arrival of the new one.
    const files = git(['diff', '--name-only', '--no-renames', '-z', from, candidate, '--']).split('\0').filter(Boolean)
    const plan = chooseChecks(files, all)
    if (!files.length || plan.checks === all) return plan
    // Include direct consumers on both sides. Search module names (including
    // extensionless imports) conservatively, so ambiguous matches add work.
    const modules = files.filter(file => !file.endsWith('.md'))
    if (!modules.length) return plan
    const names = [...new Set(modules.map(file => basename(file).split('.')[0]))]
    if (names.length > 50 || names.some(name => !/^[A-Za-z0-9_-]+$/.test(name))) return full(all, 'the import scope is uncertain')
    const imported = new Map()
    const edges = names.length === 1 ? consumers[names[0]] : null
    const patterns = names.flatMap(name => {
      if (!edges) return ["/" + name + "'", '/' + name + '"', '/' + name + '.', "'" + name + "'", '"' + name + '"']
      const specifiers = ['', '.ts', '.tsx', '.mjs', '.js', '.jsx', '.mts'].map(ext => '/' + name + ext)
      return ["'" + name + "'", '"' + name + '"', ...specifiers.flatMap(file => [file + "'", file + '"', file + '`', file + '?'])]
    })
      .flatMap(text => ['-e', text])
    const paths = new Set(files)
    for (const sha of [from, candidate]) {
      const matches = git(['grep', '--threads=1', '-IlzF', ...patterns, sha, '--', 'src', 'shared', 'server', 'daemon', 'packages'], true)
      for (const match of matches.split('\0').filter(Boolean)) {
        const file = match.slice(sha.length + 1)
        if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)) continue
        if (edges?.[file] && !paths.has(file)) imported.set(file, edges[file])
        else paths.add(file)
      }
    }
    const result = chooseChecks(paths, all, imported)
    if (paths.size > files.length) result.reasons.unshift('Including consumers of ' + files.join(', '))
    return result
  } catch (error) {
    return full(all, 'the comparison with ' + base + ' failed (' + error.message + ')')
  }
}

// A repeated browser cannot stand in for a missing one.
export function incompleteCases(expected, results) {
  const key = ({ check, screen, settings, run }) => [check, screen, settings, run].join('/')
  const missing = new Set(expected.map(key))
  const errors = []
  for (const result of results) {
    const name = key(result)
    if (!missing.delete(name)) errors.push('Unexpected or repeated case ' + name)
    if (result.error || !result.steps?.length) errors.push(name + ' ' + (result.error || 'no steps'))
  }
  return [...errors, ...[...missing].map(name => 'Missing case ' + name)]
}

export function compareSelection(results, selected) {
  const missed = []
  for (const row of results) {
    if (selected.includes(row.check)) continue
    const label = row.check + '/' + row.screen + ' '
    if (row.error || !row.steps?.length) missed.push(label + (row.error || 'no steps'))
    else for (const step of row.steps) if (!step.ok && !step.knownFault) missed.push(label + step.name)
  }
  return missed
}
