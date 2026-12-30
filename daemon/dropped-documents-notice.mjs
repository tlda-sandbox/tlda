// Persistent deduplication for daemon "not in the revision" / excluded-files
// notices (Row 5).
//
// Each project's last-notified excluded file set (after excluding local
// guidance files such as AGENTS.md, CLAUDE.md, .agents/, .claude/) is persisted
// on disk so daemon restarts with unchanged excluded files emit zero notices,
// while any real change to the excluded file set emits cleanly.

import fs from 'node:fs'
import path from 'node:path'
import { describeDropped, filterNoticeableDropped } from '../shared/dropped-documents.mjs'

function loadState(statePath, log) {
  if (!statePath || !fs.existsSync(statePath)) return { schema: 1, projects: {} }
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    if (parsed && typeof parsed === 'object' && parsed.projects && typeof parsed.projects === 'object') {
      return { schema: 1, projects: { ...parsed.projects } }
    }
  } catch (error) {
    log?.(`dropped-documents notice state unreadable at ${statePath}; starting fresh: ${error?.message || error}`)
  }
  return { schema: 1, projects: {} }
}

function saveState(statePath, state, log) {
  if (!statePath) return
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true })
    const tmp = `${statePath}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, statePath)
  } catch (error) {
    log?.(`dropped-documents notice state save failed at ${statePath}: ${error?.message || error}`)
  }
}

export function createDroppedDocumentsNoticeGate({
  statePath = null,
  now = Date.now,
  log = () => {},
} = {}) {
  const state = loadState(statePath, log)

  function evaluate(project, dropped = []) {
    const key = String(project || '')
    if (!key) return { emit: false, files: [], message: '', reason: 'missing-project' }

    const files = filterNoticeableDropped(dropped)
    if (files.length === 0) {
      if (Object.hasOwn(state.projects, key)) {
        delete state.projects[key]
        saveState(statePath, state, log)
      }
      return { emit: false, files: [], message: '', reason: 'no-noticeable-files' }
    }

    const signature = JSON.stringify(files)
    const previous = state.projects[key]
    if (previous?.signature === signature) {
      return { emit: false, files, message: '', reason: 'unchanged' }
    }

    const message = describeDropped(files)
    if (!message) {
      return { emit: false, files: [], message: '', reason: 'empty-message' }
    }

    state.projects[key] = {
      signature,
      files,
      updatedAt: new Date(now()).toISOString(),
    }
    saveState(statePath, state, log)
    return { emit: true, files, message, reason: previous ? 'changed' : 'initial' }
  }

  function clear(project) {
    const key = String(project || '')
    if (!key || !Object.hasOwn(state.projects, key)) return false
    delete state.projects[key]
    saveState(statePath, state, log)
    return true
  }

  return {
    evaluate,
    clear,
    snapshot: () => structuredClone(state.projects),
  }
}
