import {
  discoverHomeworkQuestions,
  discoverNotebookSections,
  mountHomeworkNotebook,
  mountNotebook,
} from './notebook-core.mjs'
import { createLocalStandaloneAdapter } from './local-standalone-adapter.mjs'
import { isTldaWorkspaceIframe } from '../core/standalone-notebook.mjs'

export {
  discoverHomeworkQuestions,
  discoverNotebookSections,
  mountHomeworkNotebook,
  mountNotebook,
  createLocalStandaloneAdapter,
  isTldaWorkspaceIframe,
}

function findNotebookScript(doc = document) {
  return doc.currentScript
    || doc.querySelector('script[data-tlda-notebook]')
    || doc.querySelector('script[data-hw-notebook]')
    || [...doc.scripts].find(s => /(?:^|\/)(?:tlda-notebook|classroom-notebook)\.js(?:[?#]|$)/.test(s.src || ''))
    || null
}

function resolvePdfjsBase(scriptEl) {
  const explicit = scriptEl?.getAttribute('data-pdfjs-base')
  if (explicit) return explicit
  if (scriptEl?.hasAttribute('data-pdfjs-bundled') && scriptEl?.src) {
    try {
      return new URL('assets/pdfjs/', scriptEl.src).href
    } catch {
      return './assets/pdfjs/'
    }
  }
  return ''
}

export function bootstrapStandaloneNotebook({ doc = document, win = window } = {}) {
  if (doc.documentElement?.dataset?.tldaClassroomNotebookMounted === 'true') return null
  if (doc.documentElement?.dataset?.tldaNotebookMounted === 'true') return null
  const scriptEl = findNotebookScript(doc)
  if (scriptEl?.hasAttribute('data-manual-mount')) return null

  const hostAdapter = win.__tldaNotebookHostAdapter
  if (typeof hostAdapter === 'function') {
    if (doc.documentElement) {
      doc.documentElement.dataset.tldaNotebookMounted = 'true'
      doc.documentElement.dataset.tldaClassroomNotebookMounted = 'true'
    }
    return hostAdapter({
      document: doc,
      window: win,
      scriptEl,
      discoverNotebookSections,
      discoverHomeworkQuestions,
      mountNotebook,
      createLocalStandaloneAdapter,
    })
  }

  // Suppress standalone IndexedDB `.qmd` draft shadowing when hosted inside a
  // TLDA authoring workspace iframe unless explicitly opted in.
  if (isTldaWorkspaceIframe(win) && !scriptEl?.hasAttribute('data-tlda-notebook-allow-in-workspace')) {
    if (doc.documentElement) {
      doc.documentElement.dataset.tldaNotebookSuppressed = 'tlda-workspace'
    }
    return null
  }

  const requestedScope = scriptEl?.getAttribute('data-editable-scope')
    || (scriptEl?.hasAttribute('data-hw-notebook') ? 'answers-only' : 'auto')
  const sections = discoverNotebookSections(doc, { editableScope: requestedScope })
  if (!sections.length) return null

  if (doc.documentElement) {
    doc.documentElement.dataset.tldaNotebookMounted = 'true'
    doc.documentElement.dataset.tldaClassroomNotebookMounted = 'true'
  }

  const effectiveScope = sections.length === 1 && sections[0].scope === 'document' ? 'document' : 'answers-only'
  const phone = new URL(win.location.href).searchParams.has('phone')
  const pdfjsBase = resolvePdfjsBase(scriptEl)

  const adapter = createLocalStandaloneAdapter({
    notebookId: scriptEl?.getAttribute('data-notebook-id') || '',
    qmdUrl: scriptEl?.getAttribute('data-qmd-url') || '',
    qmdFilename: scriptEl?.getAttribute('data-qmd-filename') || '',
    handoutUrl: scriptEl?.getAttribute('data-handout-url') || '',
    rContext: doc.getElementById('tlda-deck-r-context')?.textContent || '',
    documentTitle: doc.title || '',
    editableScope: effectiveScope,
    questions: sections,
  })

  const instance = mountNotebook({
    adapter,
    editableScope: effectiveScope,
    sections,
    phone,
    pdfjsBase,
  })
  if (instance) win.__tldaNotebookInstance = instance
  return instance
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => bootstrapStandaloneNotebook(), { once: true })
  } else {
    bootstrapStandaloneNotebook()
  }
}
