// A chat link to an item of a paper by its \label:
// `/?project=<project>&item=<label>[&target=<texBase>]`. A plain click moves
// the reader to the item's printed place and brings its Lean declaration level
// with it (src/shapes/fleet-chat-markdown-open.ts openProjectPageLink).
// `target` names the TeX target only when the label is not the first
// target's. Dependency-free: imported by the MCP reader and the client.
import { REF_TYPES } from './doc-refs.mjs'

// A label's colons stay as written: they are legal in a query and the
// link is read by people before it is clicked.
const query = value => encodeURIComponent(value).replace(/%3A/gi, ':')

/** @param {{ project: string, label: string, target?: string | null }} item */
export function paperItemHref({ project, label, target = null }) {
  return `/?project=${query(project)}&item=${query(label)}${target ? `&target=${query(target)}` : ''}`
}

/** What the paper prints for a source-map label: "Proposition S7.1",
 * "(3.11)" for an equation, the label itself when it has no number. */
export function paperItemName({ label, type, number }) {
  if (!number) return label
  if (type === 'eq') return `(${number})`
  const row = REF_TYPES.find(entry => entry.types.includes(type))
  const word = row?.envType || (row?.names[0] === 'section' || row?.names[0] === 'appendix' ? 'Section' : null)
  return word ? `${word[0].toUpperCase()}${word.slice(1)} ${number}` : number
}

/** The Markdown link an agent writes in chat. */
export function paperItemMarkdownLink(entry) {
  return `[${paperItemName(entry)}](${paperItemHref(entry)})`
}
