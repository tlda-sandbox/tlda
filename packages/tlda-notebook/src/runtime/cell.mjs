// One chunk on the page. Quarto's own element stays; its code is redrawn with
// the notebook's line numbers so that opening it for editing moves nothing.

import { highlightHtml } from '../core/highlight.mjs'
import { element, icon, iconButton, setIcon } from './icons.mjs'

const CODE = '.code-copy-outer-scaffold, div.sourceCode, .code-with-filename'

/** Long text output scrolls in its own window, with a button to either end. */
export function scrollWindow(content) {
  const view = element('div', { className: 'nb-scroll', role: 'region', 'aria-label': 'Output' }, content)
  const label = element('span')
  const more = element('button', { type: 'button', className: 'nb-button nb-scroll-end', hidden: true }, label, icon('chevronDown'))
  const atEnd = () => view.scrollHeight - view.clientHeight - view.scrollTop <= 2
  const update = () => {
    const long = view.clientHeight > 0 && view.scrollHeight - view.clientHeight > 2
    view.tabIndex = long ? 0 : -1
    more.hidden = !long
    const text = atEnd() ? 'Scroll to top' : 'Scroll to bottom'
    if (label.textContent === text) return
    label.textContent = text
    setIcon(more, atEnd() ? 'chevronUp' : 'chevronDown')
  }
  more.addEventListener('click', () => view.scrollTo({ top: atEnd() ? 0 : view.scrollHeight, behavior: 'instant' }))
  view.addEventListener('scroll', update)
  const sizes = new ResizeObserver(update)
  sizes.observe(view)
  sizes.observe(content)
  return element('div', { className: 'nb-scroll-frame' }, view, more)
}

/** `still` is for a page that others have drawn on: what is changed here is only in this tab, and the chunk keeps its height. */
export function createCell({ block, existing = null, locked, actions, still = false }) {
  const root = existing || element('div', { className: 'cell' })
  root.classList.add('nb-cell')
  root.toggleAttribute('data-locked', locked)
  const code = element('div', { className: 'nb-code' })
  const output = element('div', { className: 'nb-output' })
  const bar = element('div', { className: 'nb-cell-bar nb-ui', role: 'toolbar', 'aria-label': 'Chunk' })
  const note = element('div', { className: 'nb-output-note nb-ui', hidden: true })
  const here = still ? element('div', { className: 'nb-here nb-ui', hidden: true }, 'Only in this tab') : null
  const originals = existing ? [...root.querySelectorAll(CODE)].filter(node => !node.parentElement.closest(CODE)) : []
  // Quarto alternates code and output when a chunk prints more than once.
  // That layout is kept until the chunk is opened or run.
  const interleaved = originals.length > 1
  let current = block
  let editor = null
  let openFoot = null
  let codeShown = existing ? originals.length > 0 : true
  let outputCode = existing && !locked ? block.code : null
  let settled = !interleaved

  const home = originals[0]?.closest('details') || null
  function settle() {
    if (settled) return
    settled = true
    for (const node of originals) node.remove()
    arrange()
  }
  function arrange() {
    const outputs = [...root.children].filter(node => node !== code && node !== output && node !== bar && node !== here && node !== note && node !== home && !originals.includes(node))
    if (home) home.append(code)
    else root.prepend(code)
    output.append(...outputs)
    root.append(note, output)
    for (const node of originals) node.remove()
  }
  const fromPage = Boolean(existing) && ([...root.children].some(node => node !== code && !originals.includes(node) && node !== home) || interleaved)
  if (settled) arrange()
  root.prepend(bar)
  if (here) bar.before(here)

  const run = current.runnable
    ? iconButton('play', 'Run', () => actions.run(api))
    : null
  const stop = iconButton('stop', 'Stop', () => actions.stop(), { className: 'nb-danger' })
  stop.hidden = true
  const above = current.runnable ? iconButton('playAbove', 'Run the chunks above', () => actions.runAbove(api)) : null
  if (above) above.hidden = true
  const show = iconButton('code', 'Show code', () => { settle(); codeShown = !codeShown; draw() })
  const split = iconButton('split', 'Split at the cursor', () => actions.split(api))
  const up = iconButton('mergeUp', 'Merge with the chunk above', () => actions.merge(api, -1))
  const down = iconButton('mergeDown', 'Merge with the chunk below', () => actions.merge(api, 1))
  const remove = iconButton('close', 'Delete chunk', () => actions.remove(api))
  bar.append(...[run, stop, above, show, split, up, down, remove].filter(Boolean))

  const began = block.code
  /** Opened or run, the chunk, its code and its result stay where they were: longer code lies over what is below while it is written, and scrolls after that. */
  function hold() {
    if (!still || root.classList.contains('nb-still') || !root.offsetHeight) return settle()
    const { height } = root.getBoundingClientRect()
    settle()
    root.style.height = `${height}px`
    if (code.offsetHeight) root.style.setProperty('--nb-code-height', `${code.getBoundingClientRect().height}px`)
    // Without a result on the page there is no room for one, so it lies over what is below.
    if (!output.childNodes.length) root.classList.add('nb-result-over')
    root.classList.add('nb-still')
  }

  function draw() {
    const language = current.engine
    if (settled) code.hidden = !codeShown
    if (!editor) code.innerHTML = `<pre><code>${highlightHtml(current.code, language)}</code></pre>`
    root.classList.toggle('nb-code-hidden', !codeShown)
    show.hidden = originals.length > 0 || !existing || locked
    show.setAttribute('aria-pressed', String(codeShown))
    for (const button of [split, up, down, remove]) button.hidden = locked
    if (!locked) {
      split.hidden = !current.runnable || !codeShown
      split.disabled = !editor
      const { above: canAbove, below: canBelow } = actions.merges(api)
      up.hidden = !canAbove
      down.hidden = !canBelow
    }
    if (run && locked) run.hidden = !codeShown
    mark()
  }

  function mark(text = editor ? editor.text : current.code) {
    const stale = outputCode !== null && output.childNodes.length > 0 && text.trim() !== outputCode.trim()
    root.classList.toggle('nb-stale', stale)
    if (here) here.hidden = text === began
    note.hidden = !(stale && !current.runnable)
    if (!note.hidden) note.textContent = `Saved output from before this edit. ${engineName(language())} does not run in the browser.`
  }
  const language = () => current.engine

  function replaceOutput(nodes, from) {
    hold()
    output.replaceChildren(...nodes)
    outputCode = from
    mark()
  }

  const api = {
    element: root,
    code,
    get block() { return current },
    get text() { return editor ? editor.text : current.code },
    get editing() { return editor },
    /** The page came with output for this chunk. */
    fromPage,
    get hasOutput() { return output.childNodes.length > 0 },
    /** Says that there is no result here, so one from another device is welcome. */
    get waiting() { return Boolean(output.querySelector('[data-nb-waiting]')) },
    wait(message) {
      const line = element('p', { className: 'nb-output-note' }, message)
      line.dataset.nbWaiting = ''
      replaceOutput([line], current.code)
    },
    clear() { replaceOutput([], null) },
    locked,
    update(next) { current = next; draw() },
    redraw: draw,
    /** `foot` is a line of its own between the code and its output. */
    openEditor(create, foot = null) {
      hold()
      codeShown = true
      code.hidden = false
      root.classList.remove('nb-code-hidden')
      code.replaceChildren()
      code.classList.add('nb-code-open')
      root.classList.add('nb-open')
      editor = create(code)
      openFoot = foot
      if (foot) code.after(foot)
      split.disabled = false
      return editor
    },
    closeEditor() {
      editor?.destroy()
      editor = null
      openFoot?.remove()
      openFoot = null
      code.classList.remove('nb-code-open')
      root.classList.remove('nb-open')
      draw()
    },
    changed: text => mark(text),
    setRunning(state) {
      root.toggleAttribute('data-running', state === 'running')
      root.toggleAttribute('data-queued', state === 'queued')
      if (!run) return
      run.disabled = Boolean(state)
      run.setAttribute('aria-label', state === 'running' ? 'Running' : state === 'queued' ? 'Waiting to run' : 'Run')
      stop.hidden = state !== 'running'
      run.hidden = state === 'running'
      for (const button of [up, down, remove]) button.disabled = Boolean(state)
      split.disabled = Boolean(state) || !editor
    },
    showResults(nodes, from, { needsAbove = false } = {}) {
      if (above) above.hidden = !needsAbove
      replaceOutput(nodes, from)
    },
    /** Output made elsewhere and shipped with the page, for code no browser runs. */
    publish(nodes) {
      settle()
      replaceOutput(nodes, current.code)
    },
  }
  draw()
  return api
}

export function engineName(engine) {
  return { r: 'R', webr: 'R', julia: 'Julia', python: 'Python', ojs: 'Observable', sql: 'SQL', bash: 'Bash' }[engine] || engine
}
