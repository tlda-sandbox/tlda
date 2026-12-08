import fs from 'node:fs'
import path from 'node:path'
import { filterMarkdown, selectMarkdown } from '../shared/markdown-selector.mjs'

export const MODEL_GUIDANCE_FILE = 'model-guidance.md'

export const MODEL_TAGS = Object.freeze([
  'opus', 'fable', 'sonnet', 'haiku',
  'astra', 'sol', 'luna',
  'gemini', 'neon', 'carbon', 'hydrogen',
  'wonder', 'wonderful',
])

const HARNESS_SUBDIRS = new Set(['claude', 'codex', 'muse', 'agy', 'goose'])

/**
 * Map a model alias or resolved canonical model id (e.g. `opus`, `opus-agy`,
 * `claude-opus-5-5`, `astra62`, `gpt-6.2-astra`, `fable52`, `sol61`, `neon`,
 * `gemini-4-neon`, `wonder`, `muse-wonder-1.0`, `wonderful`,
 * `muse-wonder-full-1.0`) to the active `.tag` names used in `model-guidance.md`.
 */
export function modelTagsForModel(model) {
  const raw = String(model || '').trim().toLowerCase()
  if (!raw) return []

  if (raw === 'opus' || raw === 'opus-agy' || /(?:^|[-/])opus(?:$|[-._0-9])/.test(raw)) return ['opus']
  if (/^astra/.test(raw) || /(?:^|[-/])astra(?:$|[-._0-9])/.test(raw)) return ['astra']
  if (/^fable/.test(raw) || /(?:^|[-/])fable(?:$|[-._0-9])/.test(raw)) return ['fable']
  if (/^sonnet/.test(raw) || /(?:^|[-/])sonnet(?:$|[-._0-9])/.test(raw)) return ['sonnet']
  if (/^haiku/.test(raw) || /(?:^|[-/])haiku(?:$|[-._0-9])/.test(raw)) return ['haiku']
  if (/^sol(?:$|[0-9-])/.test(raw) || /(?:^|[-/])sol(?:$|[-._0-9])/.test(raw)) return ['sol']
  if (/^luna/.test(raw) || /(?:^|[-/])luna(?:$|[-._0-9])/.test(raw)) return ['luna']
  if (raw === 'neon' || /(?:^|[-/])neon(?:$|[-._0-9])/.test(raw)) return ['gemini', 'neon']
  if (raw === 'carbon' || /(?:^|[-/])carbon(?:$|[-._0-9])/.test(raw)) return ['gemini', 'carbon']
  if (raw === 'hydrogen' || /(?:^|[-/])hydrogen(?:$|[-._0-9])/.test(raw)) return ['gemini', 'hydrogen']
  if (raw === 'wonderful' || /(?:^|[-/])wonder-?full?(?:$|[-._0-9])/.test(raw)) return ['wonderful']
  if (raw === 'wonder' || /(?:^|[-/])wonder(?:$|[-._0-9])/.test(raw)) return ['wonder']
  return []
}

export function stripModelMarkers(body) {
  const tagAlt = MODEL_TAGS.join('|')
  return String(body ?? '')
    .replace(new RegExp(`^::: \\{(?:\\s*\\.(?:${tagAlt}))+\\s*\\}\\n([\\s\\S]*?)^:::(?:\\n|$)`, 'gm'), '$1')
    .replace(new RegExp(` \\{(?:\\s*\\.(?:${tagAlt}))+\\s*\\}$`, 'gm'), '')
    .trim()
}

export function selectModelGuidance(modelGuidanceText, activeModelTags = []) {
  const rawTags = typeof activeModelTags === 'string'
    ? modelTagsForModel(activeModelTags)
    : (activeModelTags || [])
  const tags = [...new Set(
    rawTags
      .map(t => String(t).replace(/^\./, '').trim())
      .filter(t => MODEL_TAGS.includes(t)),
  )]
  if (!tags.length || !String(modelGuidanceText ?? '').trim()) return ''
  const activeSelector = `:is(${tags.map(t => `.${t}`).join(', ')})`
  const selected = selectMarkdown(modelGuidanceText, activeSelector)
  if (selected.error || !selected.body) return ''
  let body = selected.body
  const inactive = MODEL_TAGS.filter(t => !tags.includes(t))
  if (inactive.length) {
    const inactiveOnly = `:is(${inactive.map(t => `.${t}`).join(', ')}):not(${activeSelector})`
    const pruned = filterMarkdown(body, { drop: inactiveOnly })
    if (!pruned.error) body = pruned.body
  }
  return stripModelMarkers(body)
}

export function resolveModelGuidanceFile(agentConfigDir) {
  if (!agentConfigDir) return null
  const dir = path.resolve(String(agentConfigDir))
  const base = path.basename(dir).toLowerCase()
  const laneRoot = HARNESS_SUBDIRS.has(base) ? path.dirname(dir) : dir
  const candidates = [
    path.join(dir, MODEL_GUIDANCE_FILE),
    laneRoot && path.join(laneRoot, MODEL_GUIDANCE_FILE),
  ].filter(Boolean)
  for (const candidate of candidates) {
    const stat = fs.statSync(candidate, { throwIfNoEntry: false })
    if (stat?.isFile()) return candidate
  }
  return null
}

export function loadModelGuidance({ agentConfigDir = null, model = null } = {}) {
  const tags = modelTagsForModel(model)
  if (!tags.length) return ''
  const file = resolveModelGuidanceFile(agentConfigDir)
  if (!file) return ''
  try {
    return selectModelGuidance(fs.readFileSync(file, 'utf8'), tags)
  } catch {
    return ''
  }
}
