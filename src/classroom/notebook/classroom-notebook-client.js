import {
  discoverHomeworkQuestions,
  discoverNotebookSections,
  mountHomeworkNotebook,
  mountNotebook,
} from '../../../packages/tlda-notebook/src/runtime/notebook-core.mjs'
import { createLocalStandaloneAdapter } from '../../../packages/tlda-notebook/src/runtime/local-standalone-adapter.mjs'
import { isTldaWorkspaceIframe } from '../../../packages/tlda-notebook/src/runtime/tlda-notebook-standalone.mjs'
import { getActiveMacros } from '../../katexMacros'
import { createTldaClassroomAdapter } from './tlda-classroom-adapter'

export {
  discoverHomeworkQuestions,
  discoverNotebookSections,
  mountHomeworkNotebook,
  mountNotebook,
  createTldaClassroomAdapter,
  createLocalStandaloneAdapter,
  isTldaWorkspaceIframe,
}

function resolveDefaultPdfjsBase(scriptEl, hasApiBase) {
  const explicit = scriptEl?.getAttribute('data-pdfjs-base')
  if (explicit) return explicit
  if (hasApiBase) return '/classroom/notebook-assets/pdfjs/'
  if (scriptEl?.src) {
    try {
      return new URL('assets/pdfjs/', scriptEl.src).href
    } catch {
      /* fall through to relative default when script URL cannot be parsed */
    }
  }
  return './assets/pdfjs/'
}

function bootstrapClassroomNotebook() {
  if (document.documentElement?.dataset?.tldaClassroomNotebookMounted === 'true') return
  const scriptEl = document.querySelector('script[data-api-base]')
    || document.currentScript
    || document.querySelector('script[data-hw-notebook]')
    || [...document.scripts].find(s => /(?:^|\/)classroom-notebook\.js(?:[?#]|$)/.test(s.src || ''))
  if (scriptEl?.hasAttribute('data-manual-mount')) return

  const apiBase = (scriptEl?.getAttribute('data-api-base') || '').replace(/\/+$/, '')
  const hostAdapter = typeof window !== 'undefined' ? window.__tldaNotebookHostAdapter : null

  if (typeof hostAdapter === 'function' && !apiBase) {
    if (document.documentElement) document.documentElement.dataset.tldaClassroomNotebookMounted = 'true'
    hostAdapter({
      document,
      window,
      scriptEl,
      discoverNotebookSections,
      discoverHomeworkQuestions,
      mountNotebook,
      createLocalStandaloneAdapter,
    })
    return
  }

  // Suppress standalone IndexedDB shadowing when hosted inside a TLDA authoring
  // workspace iframe (while keeping ClassroomApp's overlay-hosted iframes active).
  if (!apiBase && isTldaWorkspaceIframe(window)) {
    if (document.documentElement) document.documentElement.dataset.tldaNotebookSuppressed = 'tlda-workspace'
    return
  }

  const questions = discoverHomeworkQuestions(document)
  if (!questions.length) return
  if (document.documentElement) document.documentElement.dataset.tldaClassroomNotebookMounted = 'true'

  const assignmentId = scriptEl?.getAttribute('data-assignment') || ''
  const submitUrl = scriptEl?.getAttribute('data-submit-url') || ''
  const viewerRole = scriptEl?.getAttribute('data-role') || 'student'
  const phone = new URL(location.href).searchParams.has('phone')
  const pdfjsBase = resolveDefaultPdfjsBase(scriptEl, Boolean(apiBase))

  if (apiBase) {
    if (viewerRole !== 'student') {
      const firstAnchor = questions[0].question || questions[0].template
      const notice = document.createElement('section')
      notice.className = 'classroom-nb-toolbar'
      const text = document.createElement('span')
      text.textContent = 'Instructor preview — edits stay in this browser; sign in as a student to save and hand in.'
      notice.append(text)
      firstAnchor.before(notice)
      const adapter = createLocalStandaloneAdapter({
        notebookId: `instructor-preview:${assignmentId || location.pathname}`,
        documentTitle: document.title || '',
        editableScope: 'answers-only',
        questions,
      })
      mountHomeworkNotebook({ adapter, editableScope: 'answers-only', questions, phone, pdfjsBase, katexMacros: getActiveMacros })
      return
    }
    const adapter = createTldaClassroomAdapter({ apiBase, assignmentId, submitUrl })
    mountHomeworkNotebook({ adapter, editableScope: 'answers-only', questions, phone, pdfjsBase, katexMacros: getActiveMacros })
    return
  }

  // Standalone hw-notebook Quarto / GitHub Pages mode: no backend required.
  const adapter = createLocalStandaloneAdapter({
    notebookId: scriptEl?.getAttribute('data-notebook-id') || '',
    qmdUrl: scriptEl?.getAttribute('data-qmd-url') || '',
    handoutUrl: scriptEl?.getAttribute('data-handout-url') || '',
    rContext: document.getElementById('tlda-deck-r-context')?.textContent || '',
    documentTitle: document.title || '',
    editableScope: 'answers-only',
    questions,
  })
  mountHomeworkNotebook({ adapter, editableScope: 'answers-only', questions, phone, pdfjsBase, katexMacros: getActiveMacros })
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrapClassroomNotebook, { once: true })
} else {
  bootstrapClassroomNotebook()
}
