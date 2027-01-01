import { decodeEmbeddedQmdText } from '../core/standalone-notebook.mjs'
import { element } from './icons.mjs'

/** Where a posted homework is done and handed in, by the class server and homework its own source names. */
export function homeworkPlace() {
  const source = document.querySelector('script[type="application/x-quarto-qmd"]')
  const header = /^\s*---[ \t]*\r?\n([\s\S]*?)\r?\n---/.exec(source ? decodeEmbeddedQmdText(source.textContent) : '')?.[1] || ''
  const field = name => new RegExp(`^${name}[ \\t]*:[ \\t]*(["']?)(.+?)\\1[ \\t]*$`, 'm').exec(header)?.[2]
  const id = field('tlda-classroom-assignment')
  try {
    const { origin, protocol } = new URL(field('tlda-classroom-server'))
    return id && /^https?:$/.test(protocol) ? { server: origin, id: encodeURIComponent(id) } : null
  } catch { return null }
}

/**
 * Whether that server has this homework. Once it has said so it is remembered,
 * so that the posted page does not take answers while the server is away.
 */
export async function hasPlace({ server, id }) {
  const key = `tlda-homework-place:${server}/${id}`
  try {
    const { status } = await fetch(`${server}/api/classroom/assignments/${id}/place`, { credentials: 'omit', signal: AbortSignal.timeout(5000) })
    if (status === 204) { try { localStorage.setItem(key, '1') } catch { /* asked again next time */ } return true }
    if (status === 404) return false
  } catch { /* not answering */ }
  try { return localStorage.getItem(key) === '1' } catch { return false }
}

/**
 * The posted page, to read: no answer boxes, and a button to the homework
 * itself. Answers typed here before are still this browser's; say so, and give them.
 */
export async function showPlace({ server, id }, adapter) {
  const boxes = [...document.querySelectorAll('[id^="ans-"].callout-answer')]
  const draft = await adapter.openDraft(() => {}).catch(() => null)
  const bar = element('div', { className: 'nb-ui nb-place' },
    element('a', { className: 'nb-button nb-text-button nb-hand-in', href: `${server}/classroom/assignments/${id}/draft`, target: '_top' }, 'Do this homework'))
  if (draft?.hasLocalEdits) {
    const notice = element('span', { role: 'status' }, 'You typed answers on this page before. They’re still in this browser, and aren’t handed in. ')
    const download = element('button', { type: 'button', className: 'nb-button nb-text-button nb-hand-in' }, 'Download them')
    download.addEventListener('click', () => void adapter.downloadZip(draft.document).catch(error => { notice.textContent = `They could not be downloaded. ${error.message} ` }))
    bar.append(element('p', {}, notice, download))
  }
  const title = document.querySelector('#title-block-header')
  if (title) title.after(bar)
  else (document.querySelector('.callout-exercise') || boxes[0]).before(bar)
  for (const box of boxes) box.hidden = true
}
