// What the files will give the grader, for the student to look at in the page's
// own place: each answer as it stands in the hand-in, with the pictures that are
// in it. Nothing is loaded for it that the page does not have.
import { settle } from './hand-in.mjs'

const TYPES = { svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif', gif: 'image/gif', pdf: 'application/pdf' }
const plain = path => { try { return decodeURI(path) } catch { return path } }

/** Point each picture and PDF in `answer` at what `find` has for its path. */
function fill(answer, find, urls) {
  for (const node of answer.querySelectorAll('img[src], embed[src]')) {
    const path = node.getAttribute('src'), found = /^(?:data|blob|https?):/i.test(path) ? null : find(plain(path))
    if (!found) continue
    if (typeof found !== 'string') urls.push(URL.createObjectURL(new Blob([found], { type: TYPES[path.split('.').pop().toLowerCase()] || '' })))
    node.setAttribute('src', typeof found === 'string' ? found : urls.at(-1))
  }
  answer.classList.add('tlda-hand-in', 'nb-reviewed')
  return answer
}

/** The answers in a hand-in that has been built: question → element, and the addresses made for them. */
export function answersIn({ files, pagePath }, questions) {
  const folder = pagePath.slice(0, pagePath.lastIndexOf('/') + 1), urls = []
  const page = new DOMParser().parseFromString(new TextDecoder().decode(files[pagePath]), 'text/html')
  const answers = new Map(questions.map(id => [id, fill(document.importNode(page.querySelector(`#${CSS.escape(`ans-${id}`)} .tlda-hand-in`), true), path => files[folder + path], urls)]))
  return { answers, urls }
}

/** The same from what this device has, when the class server cannot be asked. `found` is the rendered answers. */
export function answersHere(found, pictures) {
  const urls = []
  const copy = path => {
    if (pictures.has(path)) return new TextEncoder().encode(pictures.get(path))
    const shown = [...document.querySelectorAll('img[data-nb-image]')].find(image => image.dataset.nbImage === path && image.complete && image.naturalWidth)
    if (!shown) return null
    const canvas = Object.assign(document.createElement('canvas'), { width: shown.naturalWidth, height: shown.naturalHeight })
    try { canvas.getContext('2d').drawImage(shown, 0, 0); return canvas.toDataURL() } catch { return null }
  }
  return { answers: new Map([...found].map(([id, answer]) => [id, fill(settle(answer), copy, urls)])), urls }
}
