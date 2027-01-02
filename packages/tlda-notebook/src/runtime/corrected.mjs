import { element } from './icons.mjs'

const list = names => new Intl.ListFormat('en').format(names)

/**
 * Say what was corrected in the homework after this student began it: once at
 * the top, and under the title of each exercise it is about. The question is
 * already the corrected one on this page; their answer, and code they were given
 * to start from, stay as they were, so for those it links to the posted page.
 * Looking at it once is enough, on this device.
 */
export function sayCorrected({ corrected, body, bar, remember, show }) {
  if (!corrected) return
  const key = `tlda-classroom-corrected:${remember}`
  try { if (localStorage.getItem(key) === corrected.version) return } catch { /* it is said again next time */ }
  const seen = () => { try { localStorage.setItem(key, corrected.version) } catch { /* said again next time */ } }
  const day = new Date(corrected.at).toLocaleDateString('en-US', { month: 'long', day: 'numeric' })
  const exercises = corrected.exercises.map(({ id, box }) => {
    const callout = body.querySelector(`#${CSS.escape(id)}`)
    // Quarto writes an exercise's number above its callout's own, empty, title.
    const title = callout?.querySelector('.theorem-title')
    return { id, box, callout, title: title?.closest('p') || callout?.querySelector('.callout-header'), number: /[\d.]*\d/.exec(title?.textContent || '')?.[0] }
  })
  const numbers = exercises.map(({ number }) => number).filter(Boolean)
  const named = [
    ...(numbers.length ? [`${numbers.length > 1 ? 'Exercises' : 'Exercise'} ${list(numbers)}`] : []),
    ...corrected.sections.map(section => section ? `the text in ${section}` : 'the introduction'),
    ...corrected.code.map(section => section ? `the code in ${section}` : 'the code at the start'),
    ...corrected.data.map(path => `the data in ${path.split('/').pop()}`),
  ]
  // An exercise with no number on this page is still said to have changed.
  const what = named.length && numbers.length === exercises.length ? list(named) : 'this homework'
  const old = [corrected.code.length && 'code', corrected.data.length && 'data'].filter(Boolean).join(' and ')
  const many = numbers.length + named.length - (numbers.length ? 1 : 0) > 1 && what !== 'this homework'
  const posted = (words, id = '') => {
    const address = new URL(location.href)
    address.search = '?posted=1'
    address.hash = id
    return element('a', { href: address.href, target: '_blank', rel: 'noopener', onclick: seen }, words)
  }
  const [first] = exercises
  const look = first?.callout && !first.box
    ? element('button', { type: 'button', className: 'nb-button nb-text-button', onclick: () => { seen(); show(first.callout, { start: true }) } }, 'See it')
    : posted('See it as posted', first?.id)
  bar.before(element('p', { className: 'nb-ui nb-corrected' }, `${what[0].toUpperCase()}${what.slice(1)} ${many ? 'were' : 'was'} corrected on ${day}, after you started. ${old ? `Yours still runs the old ${old}. ` : ''}`, look))
  for (const { id, box, title } of exercises) {
    title?.after(element('p', { className: 'nb-ui nb-corrected' }, `Corrected on ${day}, after you started.`,
      ...(box ? [' What you were given to start from changed, too. ', posted('See it as posted', id)] : [])))
  }
}
