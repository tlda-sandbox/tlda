import { appendToken } from './authToken'
import { savedVersionUrl } from './historyClock'
import { getPageFilename } from './stores/pageUrlStore'

/** An older version can be longer than the paper is now. Its later pages are the last document's. */
function pageFile(page: number): string | undefined {
  let last = ''
  for (let index = 0; index < page; index++) {
    const file = getPageFilename(index)
    if (file) { last = file; continue }
    const [, name, number] = /^(.*-page-)(\d+)\.svg$/.exec(last) ?? []
    return name && `${name}${Number(number) + page - index}.svg`
  }
  return last || undefined
}

const pages = new Map<string, Promise<string>>()

/**
 * The SVG of a page of the open paper, as a saved version had it. A version
 * never changes, so each page is fetched once; a failure is tried again.
 */
export function loadSavedVersionPage(projectName: string, version: string, page: number): Promise<string> {
  const file = pageFile(page)
  if (!file) return Promise.reject(new Error('the open paper has no such page'))
  const url = savedVersionUrl(projectName, version, file)
  let text = pages.get(url)
  if (!text) {
    text = fetch(appendToken(url)).then(response => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response.text()
    })
    pages.set(url, text)
    text.catch(() => pages.delete(url))
  }
  return text
}
