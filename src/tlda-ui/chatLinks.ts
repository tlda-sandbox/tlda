/**
 * Links in chat: what a click on one asks for.
 *
 * This decides what was clicked and asks the frontend to open it. It never asks
 * which frontend it is in. The canvas and the index each supply the actions, so
 * a difference between them is written where it belongs, in theirs.
 *
 * Nothing in this folder imports from a frontend (bin/frontend-boundary-guard.mjs).
 */

import { parseCanonicalEventReference } from '../../shared/canonical-references.mjs'
import { parseDocPlace } from '../../shared/doc-place.mjs'

/** A link to a rendered page of some document. */
export const CHAT_DOC_LINK_SELECTOR = 'a.chat-link[data-doc-url]'

/** Everything in a message that names a file. */
export const CHAT_FILE_SELECTOR = '.ref-chip-doc, .md-file-card, .ref-chip[data-file-ref], .file-line-ref[data-file], .ref-chip[data-skill-ref]'

export type ChatPlaceLink = {
  element: HTMLAnchorElement
  /** As written in the message. */
  href: string
  /** The page itself at the link's place, whichever route the message used. */
  placeHref: string
  title: string
}

/**
 * The link stays a browser link; only a primary tap/drag opens its card. The
 * card shows `data-doc-url`, the rendered page, at the href's place: an app
 * route presents that same page, and a link with no place opens at its top.
 */
export function chatPlaceLink(target: HTMLElement): ChatPlaceLink | null {
  const element = target.closest<HTMLAnchorElement>(CHAT_DOC_LINK_SELECTOR)
  if (!element) return null
  const href = element.getAttribute('href') || ''
  const address = new URL(href, window.location.href)
  if (address.origin !== window.location.origin) return null
  const parsed = parseDocPlace(`${element.dataset.docUrl || ''}${address.hash}`)
  if (!parsed) return null
  // Cards focus at the first line of a range, using the same included-file
  // address as a search result. Keep the original build in the page URL.
  const placeHref = !parsed.place
    ? parsed.url
    : parsed.place.kind === 'line'
      ? `${parsed.url}#L${parsed.place.line}${parsed.place.file ? `@${parsed.place.file}` : ''}`
      : `${parsed.url}#${parsed.fragment}`
  return { element, href, placeHref, title: element.textContent?.trim() || href }
}

/** A task or a message named in a message. */
export function chatRecordReference(target: HTMLElement) {
  const element = target.closest<HTMLElement>('.ref-chip[data-token]')
  if (!element) return null
  const task = element.dataset.taskRef
  if (task) return { element, value: task, pillType: 'task' }
  const event = parseCanonicalEventReference(element.dataset.token)
  return event ? { element, value: event.canonical, pillType: 'msg' } : null
}

/**
 * What a frontend does for each kind of link. The ones that return a boolean
 * say whether the link was theirs to open; if not, the next kind is tried.
 * A frontend that does not open some kind leaves its action out.
 */
export type ChatLinkActions = {
  openPage(link: ChatPlaceLink): void
  /** A version of a project, written `paper@1a2b3c4` or `@1a2b3c4`. */
  openVersion(reference: string): boolean
  /** A link to a page, an item or a version of the project open here. */
  goToProjectPlace(link: HTMLAnchorElement): boolean
  /** False for a link that is not an outline, which then opens in a tab. Left out, both are the browser's. */
  openOutline(href: string): boolean
  showAnnotation(chip: HTMLElement): void
  openFile(target: HTMLElement): boolean
  /** Left out, a shared message does not take its click either. */
  openTask(taskId: string, element: HTMLElement): void
  openAgent(agentId: string): void
  /** The glyph on an agent's name that shows and changes its mode. */
  openAgentMode(agentId: string, glyph: HTMLElement): void
  /** "Theorem 4", "page 3" or a label, recognized in the text. */
  showReference(element: HTMLElement): boolean
}

/**
 * Follow whatever link is under `target`. Null when there is none; 'browser'
 * when the browser should open it from its own click.
 */
export function followLink(target: HTMLElement, actions: Partial<ChatLinkActions>): 'opened' | 'browser' | null {
  const place = actions.openPage ? chatPlaceLink(target) : null
  if (place && actions.openPage) {
    actions.openPage(place)
    return 'opened'
  }
  const anchor = target.closest<HTMLAnchorElement>('a[href]')
  if (anchor && actions.goToProjectPlace?.(anchor)) return 'opened'
  const link = target.closest<HTMLAnchorElement>('.chat-link')
  if (link?.href && actions.openOutline) {
    if (actions.openOutline(link.href)) return 'opened'
    // Safari can refuse a tab opened as the finger lifts. The browser's own
    // click on the link then opens it.
    return window.open(link.href, '_blank') ? 'opened' : 'browser'
  }
  const annotation = target.closest<HTMLElement>('.ref-chip-annotation')
  if (annotation && actions.showAnnotation) {
    actions.showAnnotation(annotation)
    return 'opened'
  }
  if (target.closest(CHAT_FILE_SELECTOR) && actions.openFile?.(target)) return 'opened'
  const record = chatRecordReference(target)
  if (record && actions.openTask) {
    // A shared message opens only when it is dragged out. Its click is still
    // taken, so nothing behind it responds.
    if (record.pillType === 'task') actions.openTask(record.value, record.element)
    return 'opened'
  }
  const version = target.closest<HTMLElement>('.ref-chip[data-commit-ref]')?.dataset.commitRef
  if (version && actions.openVersion?.(version)) return 'opened'
  const agentId = target.closest<HTMLElement>('.agent-nick[data-agent-id]')?.dataset.agentId
  if (agentId) {
    const glyph = target.closest<HTMLElement>('.agent-mode-glyph')
    if (glyph && actions.openAgentMode) {
      actions.openAgentMode(agentId, glyph)
      return 'opened'
    }
    if (!glyph && actions.openAgent) {
      actions.openAgent(agentId)
      return 'opened'
    }
  }
  const reference = target.closest<HTMLElement>('.doc-link')
  return reference && actions.showReference?.(reference) ? 'opened' : null
}
