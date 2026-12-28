// A chat link to an item of a paper by its \label:
// `/?project=<project>&item=<label>[&target=<texBase>]`. A plain click moves
// the reader to the item's printed place and brings its Lean declaration level
// with it (src/shapes/fleet-chat-markdown-open.ts openProjectPageLink).
// `target` names the TeX target only when the label is not the first
// target's. Dependency-free: imported by the MCP reader and the client.
import { REF_TYPES } from './doc-refs.mjs'
import { projectLinkHref } from './project-link.mjs'

/** @param {{ project: string, label: string, target?: string | null, history?: string | null }} item */
export function paperItemHref({ project, label, target = null, history = null }) {
  return projectLinkHref({ project, history, item: label, target })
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
