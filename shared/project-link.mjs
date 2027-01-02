// The address of a project in the app, and of a place in it:
//
//   /?project=<project>[&history=<version>][&edits=<1|slotId>][&page=<n>][&item=<label>[&target=<texBase>]]
//
// `history` opens that version beside the paper: the first characters of a
// build's hash, or one of the repository's Git tags. `edits` opens the Edits
// column beside the paper (and expands a named slot id when given). `page` is a
// page of the paper as it is now, and `item` one of its items by \label;
// `target` names the TeX target only when the label isn't the first target's.
//
// The app, chat and the agents' tools all write and read it here, so what one
// writes the others understand. Dependency-free.

// A label's colons stay as written: they are legal in a query and the link is
// read by people before it is clicked.
// Parentheses would end the Markdown link it is in.
const query = value => encodeURIComponent(value).replace(/%3A/gi, ':').replace(/[()]/g, sign => `%${sign.charCodeAt(0).toString(16)}`)

/** @param {{ project: string, history?: string | null, edits?: string | null, page?: number | null, item?: string | null, target?: string | null }} place */
export function projectLinkHref({ project, history = null, edits = null, page = null, item = null, target = null }) {
  return `/?${Object.entries({ project, history, edits, page, item, target }).filter(([, value]) => value).map(([name, value]) => `${name}=${query(value)}`).join('&')}`
}

/**
 * What an address's query names, or null when that is no project. `historyTime`
 * is in links from before December 28, 2026: the version's time in milliseconds,
 * which is looked up now.
 * @param {URLSearchParams} params
 */
export function readProjectLink(params) {
  const project = params.get('project') || ''
  if (!/^[A-Za-z0-9_-]+$/.test(project)) return null
  const page = Number(params.get('page')), time = Number(params.get('historyTime'))
  return {
    project, history: params.get('history') || null, edits: params.get('edits') || null,
    historyTime: Number.isFinite(time) && time > 0 ? time : null,
    page: Number.isSafeInteger(page) && page > 0 ? page : null, item: params.get('item') || null, target: params.get('target') || null,
  }
}

/** `paper@1a2b3c4` or `@1a2b3c4` as people write a version: its project, null for the one open, and its hash. Null for anything else. */
export function readProjectVersion(text) {
  const match = /^([a-z0-9][\w-]*)?@([0-9a-f]{7,40})$/i.exec(String(text || ''))
  return match ? { project: match[1] || null, history: match[2].toLowerCase() } : null
}

/** The Markdown link an agent writes in chat to open a version beside the paper. */
export const projectVersionMarkdownLink = ({ project, history }) => `[${project} at ${history}](${projectLinkHref({ project, history })})`
