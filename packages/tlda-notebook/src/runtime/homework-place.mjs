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
 * Whether the class has gone over to that server. The publisher decides, and
 * says so on every page's App link: a server that does not answer is
 * as likely to be down for ten minutes as not to be up yet, and a page that took
 * answers in the meantime would leave a student with two halves of a homework.
 */
export function classIsOn({ server }) {
  const named = document.querySelector('a.presentation-mode-switch')?.dataset.classroomServer
  try { return new URL(named).origin === server } catch { return false }
}

/**
 * The posted page, to read: no answer boxes, and a button to the homework
 * itself. Answers typed here before are still this browser's; say so, and give them.
 */
export async function showPlace({ server, id }, adapter) {
  const boxes = [...document.querySelectorAll('[id^="ans-"].callout-answer')]
  const draft = await adapter.openDraft(() => {}).catch(() => null)
  const button = { type: 'button', className: 'nb-button nb-text-button nb-hand-in' }
  const line = (words, label) => {
    const said = element('span', { role: 'status' }, `${words} `)
    const download = element('button', { ...button, onclick: () => void adapter.downloadZip(draft?.document || '').catch(error => { said.textContent = `That could not be downloaded. ${error.message} ` }) }, label)
    return element('p', {}, said, download)
  }
  const bar = element('div', { className: 'nb-ui nb-place' },
    element('a', { ...button, type: null, href: `${server}/classroom/assignments/${id}/draft`, target: '_top' }, 'Do this homework'))
  if (draft?.hasLocalEdits) bar.append(line('You typed answers on this page before. They’re still in this browser, and aren’t handed in.', 'Download them'))
  const title = document.querySelector('#title-block-header')
  if (title) title.after(bar)
  else (document.querySelector('.callout-exercise') || boxes[0]).before(bar)
  for (const box of boxes) box.hidden = true

  const answered = await fetch(`${server}/api/classroom/assignments/${id}/place`, { credentials: 'omit', signal: AbortSignal.timeout(8000) })
    .then(response => response.ok, () => false)
  if (!answered) bar.firstChild.after(line('The class server isn’t answering. Your work there is safe. Try again in a few minutes.', 'Download the homework'))
}
