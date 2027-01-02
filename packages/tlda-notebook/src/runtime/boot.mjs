// Starts the notebook on whatever page loaded this script: an ordinary `.qmd`
// rendered with the extension, a posted homework, or a signed-in class draft.

import { decodeEmbeddedQmdText, isTldaWorkspaceIframe } from '../core/standalone-notebook.mjs'
import { createLocalStandaloneAdapter } from './local-standalone-adapter.mjs'
import { createTldaClassroomAdapter } from './tlda-classroom-adapter.mjs'
import { classIsOn, homeworkPlace, showPlace } from './homework-place.mjs'
import { addStyles, mountNotebook } from './notebook.mjs'

export { mountNotebook, createLocalStandaloneAdapter, createTldaClassroomAdapter, decodeEmbeddedQmdText }

function findScript() {
  return document.querySelector('script[data-api-base]')
    || document.querySelector('script[data-tlda-notebook]')
    || document.querySelector('script[data-hw-notebook]')
    || document.currentScript
    || [...document.scripts].find(script => /(?:^|\/)(?:tlda-notebook|classroom-notebook)\.js(?:[?#]|$)/.test(script.src || ''))
    || null
}

/** The editors live beside this script and load the first time someone reaches for one. */
function editorLoader(script) {
  let loading = null
  return () => loading ??= new Promise((resolve, reject) => {
    if (window.TldaNotebookEditor) { resolve(window.TldaNotebookEditor); return }
    const own = script?.src || document.baseURI
    const src = script?.dataset.editorSrc ? new URL(script.dataset.editorSrc, document.baseURI).href : own.replace(/([^/?#]+)\.js(?=[?#]|$)/, '$1-editor.js')
    const tag = Object.assign(document.createElement('script'), { src })
    tag.addEventListener('load', () => resolve(window.TldaNotebookEditor), { once: true })
    tag.addEventListener('error', () => { loading = null; reject(new Error(`The editor did not load from ${src}.`)) }, { once: true })
    document.head.append(tag)
  })
}

function pdfjsBase(script, signedIn) {
  if (script?.dataset.pdfjsBase) return script.dataset.pdfjsBase
  if (signedIn) return '/classroom/notebook-assets/pdfjs/'
  if (script?.hasAttribute('data-tlda-notebook') && !script.hasAttribute('data-pdfjs-bundled')) return ''
  return script?.src ? new URL('assets/pdfjs/', script.src).href : ''
}

export async function start() {
  const root = document.documentElement
  if (root.dataset.tldaNotebook) return null
  const script = findScript()
  if (script?.hasAttribute('data-manual-mount')) return null
  const answers = document.querySelector('[id^="ans-"].callout-answer')
  const homework = script?.dataset.editableScope === 'answers-only' || script?.dataset.editableScope !== 'document' && (script?.hasAttribute('data-hw-notebook') || Boolean(answers))
  if (homework && !answers) return null
  // On tlda's canvas the project's source is the text, and a second draft kept
  // by the page would shadow it. So there the text is only read, and a chunk
  // that somebody changes and runs is changed in their tab and nowhere else.
  const inProject = !homework && isTldaWorkspaceIframe(window)
  root.dataset.tldaNotebook = 'starting'

  const apiBase = (script?.dataset.apiBase || '').replace(/\/+$/, '')
  const assignmentId = script?.dataset.assignment || ''
  const preview = Boolean(apiBase) && (script.dataset.role || 'student') !== 'student'
  const signedIn = Boolean(apiBase) && !preview
  const adapter = signedIn
    ? createTldaClassroomAdapter({ apiBase, assignmentId, reader: script.dataset.reader || '' })
    : createLocalStandaloneAdapter({
      notebookId: preview ? `instructor-preview:${assignmentId || location.pathname}` : script?.dataset.notebookId || '',
      qmdUrl: script?.dataset.qmdUrl || '',
      qmdFilename: script?.dataset.qmdFilename || '',
      handoutUrl: script?.dataset.handoutUrl || '',
      repository: homework || preview ? undefined : script?.dataset.repository || '',
      rContext: document.getElementById('tlda-deck-r-context')?.textContent || '',
      documentTitle: document.title || '',
      editableScope: homework ? 'answers-only' : 'document',
      ...(inProject ? { indexedDbFactory: null, localStorageImpl: null } : {}),
      questions: [...document.querySelectorAll('[id^="ans-"].callout-answer')].map(template => ({
        id: template.id.slice(4), template, question: document.getElementById(template.id.slice(4)),
      })),
    })
  if (inProject) Object.assign(adapter.capabilities, { text: false, keeps: false })
  const place = homework && !apiBase ? homeworkPlace() : null
  if (place && classIsOn(place)) {
    addStyles(document)
    await showPlace(place, adapter)
    root.dataset.tldaNotebook = 'posted'
    return null
  }
  const notebook = await mountNotebook({
    adapter,
    loadEditor: editorLoader(script),
    lockedByDefault: homework || script?.dataset.locked === 'true',
    phone: new URL(location.href).searchParams.has('phone'),
    pdfjsBase: pdfjsBase(script, signedIn),
    notice: preview ? 'Instructor preview. Edits stay in this browser; sign in as a student to save and hand in.' : '',
  })
  root.dataset.tldaNotebook = 'ready'
  window.tldaNotebook = notebook
  return notebook
}

const run = () => void start().catch(error => {
  document.documentElement.dataset.tldaNotebook = 'failed'
  console.error('The notebook did not start.', error)
})
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run, { once: true })
else run()
