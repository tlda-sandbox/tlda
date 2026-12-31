// What a chat that logs in through `chatLogin` never reads, whatever else its
// binding allows: what agents ran, students' work, and any project that is not
// on its binding's `chatProjects`. Such a chat belongs to an outside service and
// can be talked into passing on what it has read. A new project is not on the
// list, and without a list there are none. What somebody quoted in a message is
// a message, and stays readable.

export const isOutsideChat = binding => !!(binding?.chatSession || binding?.chatLogin)

/** Is this project on the chat's list? */
export const listedForChat = (binding, project) => Array.isArray(binding?.chatProjects) && binding.chatProjects.includes(project)

// A project's folder holds more than the paper: working notes, what was tried,
// reviews, letters, handovers. Notes are often declared as documents of a paper's project
// too, so in a project with a TeX document only that is the paper. A project
// without one is what it declares, uploads aside. Beside those, a chat gets TeX,
// bibliographies, styles, figures, built PDFs and Lean.
const PAPER_FILE = /\.(?:tex|bib|bst|bbl|cls|sty|lean|svg|pdf|png|jpe?g)$/i
const WORKING_FOLDER = /(?:^|\/)(?:\.[^/]*|scratch|history|hand-?overs?|notes|drafts|audits?|reviews?)(?:\/|$)/i
const LETTER = /(?:^|\/)(?:[^/]*[-_ ])?(?:letters?|referees?|rebuttal)(?:[-_ .][^/]*)?$/i
const UPLOADED = /(?:^|\/)\d{13}-[^/]*$/
const stem = file => file.replace(/\.[^./]+$/, '')
export function paperFileForChat(file, documentRoots) {
  if (typeof file !== 'string' || !file) return false
  const name = file.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '')
  if (WORKING_FOLDER.test(name) || LETTER.test(name) || UPLOADED.test(name)) return false
  if (PAPER_FILE.test(name)) return true
  const roots = (Array.isArray(documentRoots) ? documentRoots : []).map(root => typeof root === 'string' ? root : root?.path).filter(Boolean)
  if (roots.some(root => /\.tex$/i.test(root))) return false
  // A page is named after the document it was rendered from.
  return roots.some(root => root === name || (/\.html$/i.test(name) && stem(root) === stem(name)))
}
/** A source file, or a rendered page by the document it came from. */
export const paperPageForChat = (page, documentRoots) => {
  const source = typeof page?.source === 'string' ? page.source : page?.source?.file
  return paperFileForChat(source || page?.file, documentRoots)
}

/** Is this project a hand-in, or the folder that holds Classroom's drafts? Every
 * hand-in is named with this prefix when it is made; the store knows the older
 * ones too. A failed lookup throws, and the caller then refuses. */
export const studentProjects = store => name => {
  const plain = String(name).normalize('NFC').toLowerCase()
  return plain.startsWith('submission-') || plain === 'classroom-drafts' || plain.includes('::student::') || !!store.submissionDocumentOwner(name)
}

// Every string a record carries beside its text.
function* strings(value) {
  if (typeof value === 'string') yield value
  else if (value && typeof value === 'object') for (const inner of Object.values(value)) yield* strings(inner)
}
const namesStudentWork = (value, studentProject) => {
  for (const text of strings(value)) {
    let plain = text
    try { plain = decodeURIComponent(text) } catch { /* not encoded */ }
    if (plain.split(/[/?&=#\s"'<>@]+/).some(part => part && studentProject(part))) return true
  }
  return false
}
// The projects a link or a record points at.
const PROJECT_LINK = /(?:\/docs\/|\/api\/projects\/|[?&]project=)([^/?&#\s"'<>)\]]+)/gi
function* projectsPointedAt(value) {
  for (const text of strings(value)) {
    for (const [, name] of text.matchAll(PROJECT_LINK)) {
      try { yield decodeURIComponent(name) } catch { yield name }
    }
  }
}
const metadataOf = event => typeof event?.metadata === 'string' ? JSON.parse(event.metadata) : event?.metadata || {}

/** Records of an agent's commands, and finished views of a project the chat may
 * not read. A view that does not say which project it is of is withheld. */
export function withheldFromOutsideChat(event, studentProject, binding) {
  if (event.type === 'activity') return true
  const metadata = metadataOf(event)
  if (metadata.type !== 'mailbox_complete') return false
  if (metadata.mailbox_kind === 'document-view' && !listedForChat(binding, metadata.detail?.project)) return true
  return namesStudentWork(metadata, studentProject)
}
/** A file says nothing about where it came from, so it is withheld when its
 * message names a student's work anywhere, the text included, or was written in
 * or points at a project that is not on the chat's list. Withholding one too
 * many is fine here. */
export function attachmentWithheld(event, studentProject, binding) {
  if (event.type === 'activity') return true
  const metadata = metadataOf(event), said = [...strings([event.text, metadata])]
  if (metadata.context?.project && !listedForChat(binding, metadata.context.project)) return true
  for (const project of projectsPointedAt(said)) if (!listedForChat(binding, project)) return true
  return said.some(text => /submission-|classroom-drafts|(?::|%3a){2}student(?::|%3a){2}/i.test(text)) || namesStudentWork(said, studentProject)
}
