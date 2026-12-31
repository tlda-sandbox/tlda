import { discoverHomeworkQuestions, mountHomeworkNotebook } from './notebook-core'
import { createTldaClassroomAdapter } from '../../../packages/tlda-notebook/src/runtime/tlda-classroom-adapter.mjs'
import { createLocalStandaloneAdapter } from '../../../packages/tlda-notebook/src/runtime/local-standalone-adapter.mjs'

export {
  discoverHomeworkQuestions,
  mountHomeworkNotebook,
  createTldaClassroomAdapter,
  createLocalStandaloneAdapter,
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

function bootstrapNotebook() {
  if (document.documentElement?.dataset?.tldaClassroomNotebookMounted === 'true') return
  const scriptEl = document.querySelector('script[data-api-base]')
    || document.currentScript
    || document.querySelector('script[data-hw-notebook]')
    || [...document.scripts].find(s => /(?:^|\/)classroom-notebook\.js(?:[?#]|$)/.test(s.src || ''))
  if (scriptEl?.hasAttribute('data-manual-mount')) return

  const questions = discoverHomeworkQuestions(document)
  if (!questions.length) return
  if (document.documentElement) document.documentElement.dataset.tldaClassroomNotebookMounted = 'true'

  const apiBase = (scriptEl?.getAttribute('data-api-base') || '').replace(/\/+$/, '')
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
    editableScope: 'answers-only',
        notebookId: `instructor-preview:${assignmentId || location.pathname}`,
        documentTitle: document.title || '',
        questions,
      })
      mountHomeworkNotebook({ adapter, questions, phone, pdfjsBase })
      return
    }
    const adapter = createTldaClassroomAdapter({ apiBase, assignmentId, submitUrl })
    mountHomeworkNotebook({ adapter, questions, phone, pdfjsBase })
    return
  }

  // Standalone plain Quarto / GitHub Pages mode: no backend required.
  const adapter = createLocalStandaloneAdapter({
    editableScope: 'answers-only',
    notebookId: scriptEl?.getAttribute('data-notebook-id') || '',
    qmdUrl: scriptEl?.getAttribute('data-qmd-url') || '',
    handoutUrl: scriptEl?.getAttribute('data-handout-url') || '',
    rContext: document.getElementById('tlda-deck-r-context')?.textContent || '',
    documentTitle: document.title || '',
    questions,
  })
  mountHomeworkNotebook({ adapter, questions, phone, pdfjsBase })
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrapNotebook, { once: true })
} else {
  bootstrapNotebook()
}
