// What a chat that logs in through `chatLogin` never reads, whatever else its
// binding allows: what agents ran, and students' work. Such a chat belongs to an
// outside service and can be talked into passing on what it has read.
// Both are told by what the record is, so there is no list to keep up. What
// somebody quoted in a message is a message, and stays readable.

export const isOutsideChat = binding => !!(binding?.chatSession || binding?.chatLogin)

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
const metadataOf = event => typeof event?.metadata === 'string' ? JSON.parse(event.metadata) : event?.metadata || {}

/** Records of an agent's commands, and finished views of a student's work. */
export function withheldFromOutsideChat(event, studentProject) {
  if (event.type === 'activity') return true
  const metadata = metadataOf(event)
  return metadata.type === 'mailbox_complete' && namesStudentWork(metadata, studentProject)
}
/** A file says nothing about where it came from, so it is withheld when its
 * message names a student's work anywhere, the text included. Withholding one too
 * many is fine here. */
export function attachmentWithheld(event, studentProject) {
  if (event.type === 'activity') return true
  const said = [...strings([event.text, metadataOf(event)])]
  return said.some(text => /submission-|classroom-drafts|(?::|%3a){2}student(?::|%3a){2}/i.test(text)) || namesStudentWork(said, studentProject)
}
