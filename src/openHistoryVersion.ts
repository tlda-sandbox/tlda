import type { Editor, TLShapeId } from 'tldraw'
import { findVersion, type ShadowVersion } from './historyStore'
import { log } from './logger'

type AppWindow = Window & { __tldraw_editor__?: Editor; __shadowScrubVersion?: (version: ShadowVersion | null) => void }

const showOnCanvas = (message: string) => {
  const editor = (window as AppWindow).__tldraw_editor__
  if (editor) void import('./document-pages/navigateToast').then(({ showNavigateToast }) => showNavigateToast(editor, 'shape:none' as TLShapeId, message))
}

let latest = 0

/**
 * Open a version beside the paper, as a link names it (shared/project-link.mjs):
 * the start of its hash or a Git tag. One that can't be found says so.
 */
export function openHistoryVersion(project: string, { history, historyTime }: { history: string | null; historyTime?: number | null }, showError: (message: string) => void = showOnCanvas) {
  if (!history) return
  const mine = ++latest
  // An old link has the time beside the whole hash, and needs no lookup.
  const version = historyTime && /^[0-9a-f]{40}$/i.test(history) ? Promise.resolve({ hash: history, timestamp: historyTime }) : findVersion(project, history)
  version.then(
    found => { if (mine === latest) (window as AppWindow).__shadowScrubVersion?.(found) },
    error => { log.error('history', String(error?.message ?? error)); showError(error instanceof Error ? error.message : String(error)) },
  )
}
